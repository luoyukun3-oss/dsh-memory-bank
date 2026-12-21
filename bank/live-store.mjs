// 实时状态按仓库和线程存储。只在下一次活动时写新文件，旧文件留给正常的过期清理。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { BANK, readJson, writeJson } from './core.mjs';
import { acquireFileLock } from './safe-write.mjs';
import { threadKey, workspaceKey } from './session-context.mjs';
import { cleanCodexPrompt } from './transcript-messages.mjs';
import { memoryStatus } from './memory-validity.mjs';

export const MEM_ROOT = BANK;
const TTL_LIST_MIN = 120;
const MSG_CHARS = 60;
const FILES_KEEP = 6;
const MESSAGE_TTL_MS = 30 * 60000;

// 短问题接续只认最近的用户消息。开场和工具事件刷新会话时间，不延长消息寿命。
function recentMessage(value, at, now) {
  if (!Number.isFinite(at) || at > now || now - at > MESSAGE_TTL_MS) return '';
  const text = cleanCodexPrompt(value);
  // 先检查完整文本，避免截断后丢掉末尾的“仅限本次”或撤销标记。
  return memoryStatus({ text }, now) ? '' : text.slice(0, MSG_CHARS);
}

/** 判断 hook 跑在哪个壳里。**优先看 `DSH_HOME`**（旧壳有值；官方版 hook 环境里它被 scrub 成空），
 *  `execPath` 只作兜底 —— 因为 hooks 统一走 node-run.cmd、它优先选官方 runtime 的 node.exe，
 *  按 execPath 判会把旧壳误记成 official（2026-09-30/10-04 两次实测，详见 procedures.md）。 */
function shellOf(execPath = process.execPath) {
  const home = String(process.env.DSH_HOME || '');
  if (/dsh-desktop/i.test(home)) return 'dsh-desktop';
  if (home) return 'custom-profile';
  const p = String(execPath || '');
  if (/DeepSeek Harness/i.test(p)) return 'official';
  if (/DSH Desktop/i.test(p)) return 'dsh-desktop';
  return 'unknown';
}

// 文件名不直接包含路径或外部 ID。波浪号不属于合法 ID，确保新旧文件不重名。
function recordName(workspace, id) {
  const identity = JSON.stringify([workspace, id]);
  return 'live~' + createHash('sha256').update(identity).digest('hex') + '.json';
}

function readRecord(dir, name, now) {
  try {
    const file = path.join(dir, name);
    if (!fs.lstatSync(file).isFile()) return null;
    const item = readJson(file);
    const id = threadKey(item?.sessionId);
    if (!id || (item.lastSeenAt !== undefined && !Number.isFinite(item.lastSeenAt))) return null;
    const workspace = workspaceKey(item.cwd);
    const key = recordName(workspace, id);
    const legacy = name !== key;
    if (legacy && threadKey(name.slice(0, -5)) !== id) return null;
    // 老记录可能还带附件清单或敏感内容，先清洗再截断。
    item.userMsgAt ??= item.lastSeenAt;
    item.userMsg = recentMessage(item.userMsg, item.userMsgAt, now);
    item.files = Array.isArray(item.files) ? item.files.slice(0, FILES_KEEP) : [];
    return { file, key, id, workspace, legacy, item };
  } catch { return null; }
}

function* records(root, names, now = Date.now()) {
  try {
    const dir = path.join(root, 'live');
    for (const name of names ?? fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const record = readRecord(dir, name, now);
      if (record) yield record;
    }
  } catch { /* 目录不存在或不可读时返回空列表 */ }
}

// 两种旧文件和新文件可能同时存在。最后活动相同时优先新格式。
function newest(previous, current) {
  if (!previous) return current;
  const difference = (current.item.lastSeenAt || 0) - (previous.item.lastSeenAt || 0);
  return difference > 0 || (difference === 0 && !current.legacy) ? current : previous;
}

export function readLiveThread(root = MEM_ROOT, sessionId, cwd) {
  const id = threadKey(sessionId);
  const workspace = workspaceKey(cwd);
  if (!id || (cwd != null && !workspace)) return null;
  // 钩子都传 cwd，只需读取固定的几个候选。旧调用方没传时，同名且跨仓库则拒绝猜测。
  let names;
  if (workspace) {
    names = [recordName(workspace, id), id + '.json'];
    if (/^[0-9a-f-]{36}$/.test(id)) names.push('session-' + id + '.json');
  }
  let latest;
  const now = Date.now();
  for (const record of records(root, names, now)) {
    if (record.id !== id || (workspace && record.workspace !== workspace)) continue;
    const seen = record.item.lastSeenAt;
    if (!Number.isFinite(seen) || seen > now || now - seen > TTL_LIST_MIN * 60000) continue;
    if (latest && latest.workspace !== record.workspace) return null;
    latest = newest(latest, record);
  }
  return latest?.item ?? null;
}

export function touchLive(root = MEM_ROOT, patch = {}) {
  let lock;
  try {
    const id = threadKey(patch.sessionId);
    const workspace = workspaceKey(patch.cwd);
    if (!id || !workspace) return false;
    const file = path.join(root, 'live', recordName(workspace, id));
    // 开场与提问钩子会并行触发。锁住整个合并过程，避免一个窗口清空另一个的内容。
    lock = acquireFileLock(file, { timeoutMs: 250 });
    if (!lock) return false;
    const cur = readLiveThread(root, id, patch.cwd) || {};
    const now = Date.now();
    const added = (patch.files || []).map(p => ({ path: String(p), at: now }));
    const next = {
      ...cur, ...patch, sessionId: id,
      shell: patch.shell || shellOf(),
      startedAt: cur.startedAt || now,
      lastSeenAt: now,
      files: [...added, ...(cur.files || [])].slice(0, FILES_KEEP),
    };
    delete next.root;
    next.userMsgAt = Object.hasOwn(patch, 'userMsg') ? now : cur.userMsgAt;
    next.userMsg = recentMessage(next.userMsg, next.userMsgAt, now);
    writeJson(file, next);
    return true;
  } catch { return false; }
  finally { lock?.release(); }
}

export function readLive(root = MEM_ROOT, opts = {}) {
  const workspace = workspaceKey(opts.cwd);
  if (opts.cwd != null && !workspace) return [];
  const now = opts.now ?? Date.now();
  const limitMs = (opts.listMin ?? TTL_LIST_MIN) * 60000;
  const latest = new Map();
  for (const record of records(root, undefined, now)) {
    if (workspace && workspace !== record.workspace) continue;
    const seen = record.item.lastSeenAt;
    if (!Number.isFinite(seen) || seen > now || now - seen > limitMs) continue;
    latest.set(record.key, newest(latest.get(record.key), record));
  }
  return Array.from(latest.values(), r => r.item).sort((a, b) => b.lastSeenAt - a.lastSeenAt);
}

export function pruneLive(root = MEM_ROOT, opts = {}) {
  const now = opts.now ?? Date.now();
  const limitMs = (opts.listMin ?? TTL_LIST_MIN) * 60000;
  const expired = item => Number.isFinite(item?.lastSeenAt) && now - item.lastSeenAt > limitMs;
  let removed = 0;
  for (const { file, item } of records(root)) {
    if (!expired(item)) continue;
    let lock;
    try {
      lock = acquireFileLock(file, { timeoutMs: 10 });
      if (!lock) continue;
      const current = readRecord(path.dirname(file), path.basename(file), now);
      if (!expired(current?.item)) continue;
      fs.unlinkSync(file);
      removed++;
    } catch { /* 文件已消失或正在被使用，留给下一轮清理 */ }
    finally { lock?.release(); }
  }
  return removed;
}
