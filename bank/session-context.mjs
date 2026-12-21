// 统一 SessionStart、UserPromptSubmit 和 PostToolUse 的会话身份。
// 身份由仓库与线程决定。窗口、账号、模型和日志写入时间都不能替代线程 ID。
import fs from 'node:fs';
import path from 'node:path';

const UUID = '[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}';
const ROLLOUT_ID = new RegExp('^rollout-.+?(' + UUID + ')\\.jsonl(?:\\.zst)?$', 'i');
const THREAD_ID = new RegExp('^(?:session-)?(' + UUID + ')$', 'i');

export function threadKey(value) {
  if (typeof value !== 'string') return '';
  const id = value.trim();
  if (!/^[\w-][\w.-]{0,179}$/.test(id)) return '';
  return id.match(THREAD_ID)?.[1].toLowerCase() ?? id;
}

export function workspaceKey(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return '';
  let resolved = path.resolve(cwd);
  try { resolved = fs.realpathSync.native(resolved); } catch { /* 仅按已知绝对路径比对 */ }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function sameWorkspace(left, right) {
  const first = workspaceKey(left);
  return Boolean(first && first === workspaceKey(right));
}

// 拒绝把缺失的 cwd 默认为某个个人仓库。缺失 ID 时仍可读仓库知识，跳过私人会话。
export function sessionContext(payload = {}, env = process.env) {
  const raw = payload.cwd || env.CLAUDE_PROJECT_DIR;
  if (typeof raw !== 'string' || !path.isAbsolute(raw)) throw Error('未提供可识别的仓库目录');
  const cwd = path.resolve(raw);
  const filename = path.basename(String(payload.transcript_path || ''));
  const rolloutId = filename.match(ROLLOUT_ID)?.[1];
  const ids = [payload.session_id, payload.thread_id, payload.sessionId, rolloutId]
    .filter(Boolean).map(threadKey);
  const consistent = ids.every(id => id && id === ids[0]);
  const sessionId = consistent ? (ids[0] || '') : '';
  const resume = ['resume', 'compact'].includes(payload.source) || payload.resume === true;
  return { cwd, sessionId, resume };
}

// 在会话列表和短问题接续两处都检查仓库，防止读到同 ID 的其他项目或不明来源。
export function inScope(item, cwd) {
  return Boolean(threadKey(item?.sessionId) && (!cwd || sameWorkspace(item.cwd, cwd)));
}

export function nextVisibleSessions(records, { cwd, selfId }) {
  const self = threadKey(selfId);
  const seen = new Set([self]);
  return records.filter(record => {
    const key = threadKey(record.sessionId);
    if (seen.has(key) || !inScope(record, cwd)) return false;
    seen.add(key);
    return true;
  });
}
