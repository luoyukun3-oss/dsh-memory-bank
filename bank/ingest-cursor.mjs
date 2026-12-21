// 摄入分成只读计划与提交。游标的单位是“规范化后的记录”，解析版本变化会使旧数字失效。
import fs from 'node:fs';
import { headLine } from './transcript-reader.mjs';
import { matchesDshSession } from './transcript-sources.mjs';
import { sameWorkspace } from './session-context.mjs';
import path from 'node:path';
import { fingerprintOf as digest } from './safe-write.mjs';
import { nowIso, readRecords, transcriptKey, writeJson } from './core.mjs';

const CODEX_VERSION = 2;

export function readOptional(file, fallback = '') {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

// 仅文件不存在才使用默认值。JSON 截断、权限不足时不可把旧库当成空库覆盖。
export function loadMap(dir, name) {
  const data = JSON.parse(readOptional(path.join(dir, name), '{}'));
  if (!isMap(data)) throw new Error(name + ' 的根节点不是对象');
  return data;
}

function isMap(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

export function loadCursors(dir) {
  const meta = loadMap(dir, 'bank.json');
  const state = loadMap(dir, 'state.json');
  if (!isMap(meta.sessions)) meta.sessions = {};
  for (const field of ['offsets', 'stamps', 'ingestVersions', 'ingestSources']) {
    if (!isMap(state[field])) state[field] = {};
  }
  const cursor = { dir, state, meta, changes: [] };
  recoverCounts(cursor);
  return cursor;
}

function fingerprintOf(file) {
  const info = fs.statSync(file);
  return info.size + ':' + info.mtimeMs;
}

// 自动扫描在截取最近五条之前应用同一规则，防止多个历史版本挤掉正常会话。
export function deferDshVersion(source, explicit) {
  if (source.kind === 'dsh' && source.conflict) {
    const qualified = source.sourceId && source.dirName + '~' + source.sourceId;
    return !explicit || !qualified || source.sourceKey !== qualified;
  }
  if (!explicit || source.sourceId || !source.file.endsWith('.jsonl.zstd')) return false;
  return fs.readdirSync(path.dirname(source.file)).filter(name => name.endsWith('.jsonl.zstd')).length > 1;
}

export function prepareSource(source, { state, meta }, { full, explicit }) {
  const { file } = source;
  const base = source.dirName || transcriptKey(file);
  if (deferDshVersion(source, explicit)) return { deferred: true, key: source.sourceKey || base };
  const stamp = fingerprintOf(file);
  const owner = state.ingestSources[base];
  // 同名的另一个文件移走后，仍沿用上次已确认的独立键。
  const qualified = source.sourceId && base + '~' + source.sourceId;
  let key = source.sourceKey || base;
  if (qualified && Object.hasOwn(state.offsets, qualified)) key = qualified;
  else if (source.sourceId && owner === source.sourceId) key = base;
  else if (source.conflict && (Object.hasOwn(state.offsets, base) || Object.hasOwn(meta.sessions, base))) {
    // DSH 的多个版本可能共享同一段历史。旧库只有目录游标，不能把每个版本都当新会话重灌。
    // 原指纹还能匹配时沿用它，否则列入核对清单，保留全部原文件和游标。
    if (!owner && state.stamps[base] === stamp) key = base;
    else if (!owner || source.kind === 'dsh') return { deferred: true, key };
  } else if (qualified && owner && owner !== source.sourceId) {
    // 原来源已经移走，只剩一份从未见过的同名文件，也不能借用原游标。
    if (source.kind === 'dsh') return { deferred: true, key: qualified };
    key = qualified;
  }
  if (!key || Object.hasOwn(Object.prototype, key)) throw new Error('会话键不可用');
  const codex = source.kind === 'codex' || /^rollout-.*\.jsonl(\.zst)?$/i.test(path.basename(file));
  const previous = state.offsets[key] ?? meta.sessions[key]?.records ?? 0;
  if (explicit && codex) {
    const header = JSON.parse(headLine(file));
    const info = header.payload;
    if (header.type !== 'session_meta' || !info?.cwd || (meta.cwd && !sameWorkspace(info.cwd, meta.cwd))
      || info.source?.subagent || (info.thread_source && info.thread_source !== 'user')) {
      throw Error('定向摄入的日志不属于本仓库用户会话');
    }
  }
  if (!Number.isSafeInteger(previous) || previous < 0) throw new Error('游标格式错误');
  const migrate = codex && previous > 0 && state.ingestVersions[key] !== CODEX_VERSION;
  // 自动扫描只处理文件有变化的会话。指定 --transcript 时允许定向升级一份未变化的旧游标。
  const bindLegacy = source.conflict && !owner && key === base;
  if (!full && !bindLegacy && !(explicit && migrate) && state.stamps[key] === stamp) return null;

  const records = readRecords(file);
  if (!codex) {
    const target = meta.cwd || source.cwd;
    if (!target || (source.cwd && !sameWorkspace(source.cwd, target))
        || !matchesDshSession(records[0], target, base)) throw Error('DSH 会话归属不符');
  }
  if (stamp !== fingerprintOf(file)) throw new Error('读取时日志发生变化');
  const expired = previous > records.length;
  const replay = full || migrate || expired;
  const start = replay ? 0 : previous;
  const lastActivity = Number(meta.sessions[key]?.lastActivity || 0);
  return { key, stamp, codex, records, start, expired, migrate, replay, previous, lastActivity, sourceId: source.sourceId };
}

// 只有流水、收件箱、索引都处理完成的会话才能进入本次提交。
export function acceptSource(cursor, { key, stamp, codex, records, sourceId }) {
  const change = { key, stamp, codex, sourceId, records: records.length,
    ingestedAt: nowIso(), lastActivity: records.at(-1)?.time || null };
  cursor.changes.push(change);
  applyChange(cursor, change);
}

function applyChange({ state, meta }, { key, stamp, codex, sourceId, records, ingestedAt, lastActivity }) {
  state.offsets[key] = records;
  state.stamps[key] = stamp;
  if (codex) state.ingestVersions[key] = CODEX_VERSION;
  if (sourceId) state.ingestSources[key] = sourceId;
  meta.sessions[key] = { records, ingestedAt, lastActivity };
}

// 共现是累加值。先保存本批的目标摘要，进程若在计数落盘后退出，下次只需补交本批游标。
// 只记录会话键、偏移与时间，重试不回写其他模块的字段，也不复制聊天正文。
const receipt = dir => path.join(dir, 'state', 'ingest-counts-pending.json');

function recoverCounts(cursor) {
  const { dir } = cursor;
  const raw = readOptional(receipt(dir), null);
  if (raw === null) return;
  const { expected, changes } = JSON.parse(raw);
  if (digest(readOptional(path.join(dir, 'cooccur.json'))) === expected) {
    for (const change of changes) applyChange(cursor, change);
    commitCursors(cursor);
  }
  fs.unlinkSync(receipt(dir));
}

export function commitCursors({ dir, state, meta, changes }, counts) {
  if (counts) {
    writeJson(receipt(dir), { expected: digest(JSON.stringify(counts, null, 2)), changes });
    writeJson(path.join(dir, 'cooccur.json'), counts);
  }
  meta.lastIngestAt = nowIso();
  writeJson(path.join(dir, 'bank.json'), meta);
  writeJson(path.join(dir, 'state.json'), state);
  if (counts) fs.unlinkSync(receipt(dir));
}
