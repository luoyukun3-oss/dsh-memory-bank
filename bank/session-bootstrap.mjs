// 开场、压缩续接和 CLI 预览共用一条只读交接路径。禁止以某个后台快照冒充指定的会话。
import { bootstrapText } from './bootstrap.mjs';
import { INJECT_BUDGET } from './config-keys.mjs';
import { cutText } from './core.mjs';
import { writeHandoff } from './handoff.mjs';
import { liveText, MEM_ROOT } from './live.mjs';

export function selectedHandoff(dir, { cwd, sessionId, resume = false }, warn = () => {}) {
  if (!cwd || !sessionId) return '';
  try {
    const result = writeHandoff(dir, { cwd, sessionId, resume, write: false });
    if (result.ok) return result.text;
    if (result.partial) warn(result.reason);
  } catch (err) {
    warn('读取交接失败，仍可使用仓库知识。' + (err.code || ''));
  }
  return '';
}

export function sessionBootstrap(dir, scope, {
  budget = INJECT_BUDGET, root = MEM_ROOT, warn,
} = {}) {
  const { cwd, sessionId, resume } = scope;
  if (!Number.isFinite(budget) || budget < 24) return '';
  const handoffText = selectedHandoff(dir, scope, warn);
  const live = sessionId ? liveText(root, { selfId: sessionId, cwd }) : '';
  const available = Math.max(0, budget - (live ? live.length + 2 : 0));
  const summary = bootstrapText(dir, { budget: available, handoffText, resume });
  const joined = [summary, live].filter(Boolean).join('\n\n');
  // cutText 追加截断标记，预留空间避免总预算溢出。
  return joined.length <= budget ? joined : cutText(joined, Math.max(0, budget - 24));
}
