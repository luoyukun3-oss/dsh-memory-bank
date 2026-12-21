// 会话发现层依次确认根目录、仓库归属、物理文件与会话键。先去重再按时间排序。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { headLine } from './transcript-reader.mjs';
import { workspaceKey, threadKey } from './session-context.mjs';

const isCodexFile = name => /^rollout-.+\.jsonl(?:\.zst)?$/i.test(name);
const normalize = p => process.platform === 'win32' ? p.toLowerCase() : p;

/** 兼容已存的游标。自动发现的文件请使用条目的 sourceKey，避免同名不同文件共用一个游标。 */
export function transcriptKey(file) {
  const base = path.basename(String(file || ''));
  if (isCodexFile(base)) return base.replace(/\.zst$/i, '').replace(/\.jsonl$/i, '');
  return path.basename(path.dirname(String(file || '')));
}

function physicalHomes(paths) {
  const homes = new Map();
  for (const p of paths) {
    if (!p) continue;
    try {
      const real = fs.realpathSync.native(path.resolve(p));
      if (fs.statSync(real).isDirectory()) homes.set(normalize(real), real);
    } catch { /* 不存在、尚未挂载或无权读取 */ }
  }
  return [...homes.values()];
}

export function transcriptHomes(extra = []) {
  const { DSH_HOME, APPDATA, USERPROFILE } = process.env;
  return physicalHomes([
    DSH_HOME,
    APPDATA && path.join(APPDATA, 'dsh-desktop', 'harness'),
    USERPROFILE && path.join(USERPROFILE, '.dsh'),
    ...(extra || []),
  ]);
}

function* walk(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(file);
    else if (entry.isFile()) yield file;
  }
}

// 以卷号和文件号识别一个物理文件。路径指纹只用于给同名文件分配稳定的不同游标。
function identify(file) {
  const st = fs.statSync(file, { bigint: true });
  const real = normalize(fs.realpathSync.native(file));
  const fileId = st.ino ? st.dev + ':' + st.ino : real;
  return { st, real, fileId };
}

function addSource(sources, file, kind, sessionId, cwd, info = identify(file)) {
  const { st, real, fileId } = info;
  if (sources.has(fileId)) return;
  const key = transcriptKey(file);
  const sourceId = createHash('sha256').update(real).digest('hex').slice(0, 24);
  sources.set(fileId, {
    file, kind, sessionId: sessionId || key, cwd, dirName: key,
    size: Number(st.size), mtime: Number(st.mtimeNs) / 1e6,
    sourceKey: key, sourceId,
  });
}

function resolveCollisions(sources) {
  const counts = new Map();
  for (const { dirName } of sources.values()) counts.set(dirName, (counts.get(dirName) || 0) + 1);
  for (const source of sources.values()) {
    if (counts.get(source.dirName) === 1) continue;
    source.conflict = true;
    source.sourceKey = source.dirName + '~' + source.sourceId;
  }
  return [...sources.values()].sort((a, b) => b.mtime - a.mtime || a.file.localeCompare(b.file));
}

// 可选的诊断对象累加数字，不携带文件内容、路径或账号信息。
function skipped(stats, reason) {
  if (stats) stats[reason] = (stats[reason] || 0) + 1;
}

function collectCodex(sources, cwd, stats) {
  const want = workspaceKey(cwd);
  if (cwd && !want) return;
  const { CODEX_HOME, USERPROFILE, HOME } = process.env;
  const profile = USERPROFILE || (HOME && os.homedir());
  const homes = physicalHomes([CODEX_HOME, profile && path.join(profile, '.codex')]);
  for (const home of homes) {
    for (const file of walk(path.join(home, 'sessions'))) {
      if (!isCodexFile(path.basename(file))) continue;
      try {
        const info = identify(file);
        if (sources.has(info.fileId)) {
          skipped(stats, 'duplicateFiles');
          continue;
        }
        const first = JSON.parse(headLine(file));
        const meta = first?.payload;
        if (first?.type !== 'session_meta' || !meta) {
          skipped(stats, 'unknownMetadata');
          continue;
        }
        if (meta.thread_source && meta.thread_source !== 'user') continue;
        if (meta.source?.subagent) continue;
        const repo = workspaceKey(meta.cwd);
        if (!repo) {
          skipped(stats, 'unknownWorkspace');
          continue;
        }
        if (want && repo !== want) continue;
        const id = typeof meta.id === 'string' ? meta.id.trim() : '';
        addSource(sources, file, 'codex', id, meta.cwd, info);
      } catch { skipped(stats, 'unreadableHeader'); }
    }
  }
}

export function findCodexRollouts(cwd, stats) {
  const sources = new Map();
  collectCodex(sources, cwd, stats);
  return resolveCollisions(sources);
}

// DSH 的仓库目录是 sessions/--E-2--/<sessionId>/，不能在 sessionId 中搜仓库名。
function dshFolder(cwd) {
  const slug = cwd.replace(/[:\\/]+/g, '-').replace(/^-+|-+$/g, '');
  return normalize('--' + slug + '--');
}

// 目录名只用于缩小候选。真实工作区、线程和子任务归属以日志首条记录为准。
export function matchesDshSession(header, cwd, id) {
  if (header?.type !== 'session' || header.delegationDepth > 0 || header.parentSession) return false;
  const actual = workspaceKey(header.cwd);
  if (!actual || actual !== workspaceKey(cwd)) return false;
  return Boolean(threadKey(id) && threadKey(header.id) === threadKey(id));
}

function* sessionFiles(root, target) {
  if (!target) {
    yield* walk(root);
    return;
  }
  // 续聊只枚举会话目录名，匹配后才打开文件。仍须核对日志头和物理文件身份。
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.isDirectory() && threadKey(entry.name) === target) yield* walk(path.join(root, entry.name));
  }
}

export function findTranscripts(cwd, extraHomes, stats, { resumeId = '' } = {}) {
  const repo = workspaceKey(cwd);
  if (!repo) return [];
  const sources = new Map();
  const names = new Set([dshFolder(path.resolve(cwd)), dshFolder(repo)]);
  for (const home of transcriptHomes(extraHomes)) {
    const root = path.join(home, 'sessions');
    let folders;
    try { folders = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const folder of folders) {
      if (!folder.isDirectory() || !names.has(normalize(folder.name))) continue;
      for (const file of sessionFiles(path.join(root, folder.name), threadKey(resumeId))) {
        if (!file.endsWith('.jsonl.zstd')) continue;
        const rel = path.relative(root, file).split(path.sep);
        if (rel.length !== 3) continue;
        try {
          const header = JSON.parse(headLine(file));
          if (!matchesDshSession(header, cwd, rel[1])) {
            const child = header.delegationDepth > 0 || header.parentSession;
            skipped(stats, child ? 'childSession' : 'unverifiedDsh');
            continue;
          }
          addSource(sources, file, 'dsh', header.id, header.cwd);
        } catch { skipped(stats, 'unreadableHeader'); }
      }
    }
  }
  collectCodex(sources, cwd, stats);
  return resolveCollisions(sources);
}
