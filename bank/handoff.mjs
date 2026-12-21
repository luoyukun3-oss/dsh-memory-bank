// 交接入口。日志发现、候选比较、轮次整理分层，滚动快照不进入索引。
import path from 'node:path';
import { findTranscripts, readJson, readText, writeText, writeJson } from './core.mjs';
import { HANDOFF_CHARS, HANDOFF_TURNS } from './config-keys.mjs';
import { threadKey, workspaceKey } from './session-context.mjs';
import { selectHandoff, handoffPlan } from './handoff-selection.mjs';
import { formatHandoff } from './handoff-turns.mjs';
export { pickTurns, formatHandoff, isThinMine, oneLine } from './handoff-turns.mjs';

function empty(reason, partial = false) {
  return { ok: false, text: '', label: '', partial, reason };
}

/** 只读开场传 write:false。新会话排除自身，续聊只接受明确指定的线程。
 *  后台没拿到线程 ID 时保留全部候选资格，不用修改时间猜当前会话。 */
export function writeHandoff(dir, {
  cwd, sessionId = '', resume = false, limit = HANDOFF_TURNS, chars = HANDOFF_CHARS,
  write = true, force = false,
} = {}) {
  const id = threadKey(sessionId);
  if (sessionId && !id) return empty('无法识别线程标识');
  if (resume && !id) return empty('续聊缺少线程标识');
  const repo = cwd || readJson(path.join(dir, 'bank.json'), {})?.cwd;
  if (!workspaceKey(repo)) return empty('未指定仓库目录');
  const file = path.join(dir, 'pages', 'handoff.md');
  const stampPath = path.join(dir, 'state', 'handoff-stamp.json');
  const previous = force ? {} : readJson(stampPath, {}) || {};
  let plan;
  try {
    const sources = findTranscripts(repo, [], undefined, { resumeId: resume ? id : '' });
    const options = { cwd: repo, id, resume, limit, chars };
    plan = handoffPlan(sources, options, previous, dir);
  } catch (e) {
    return empty(`查找会话日志失败（${e.code || '不可读'}）`, true);
  }
  if (!plan.rows.length) return empty(resume ? '未找到指定的续聊线程' : '没有可交接的其他会话');

  // 缓存与页面必须同时匹配。并发写入、损坏或失效时只重算，不把别的线程交给当前会话。
  if (plan.sig && previous.sig === plan.sig && previous.text && readText(file) === previous.text) {
    return {
      ok: true, file, skipped: true, reused: true, turns: previous.turns, chars: previous.chars,
      fileChars: previous.text.length, text: previous.text, label: previous.label,
      chosenAt: previous.chosenAt, partial: previous.partial, reason: '交接来源未变化',
    };
  }
  const { best, skipped, failed, activity } = selectHandoff(plan, limit);
  if (!best) return empty(`没有可交接的轮次（检查了 ${plan.rows.length} 份日志）`, failed);
  const partial = failed || best.partial;
  // 开场还要展示标题、来源时间、线程和截断提示。先去掉最旧的整轮，防止开场从末尾截掉最新要求。
  const bodyBudget = Math.min(chars, Math.max(120, HANDOFF_CHARS - best.label.length - 155));
  const rendered = formatHandoff(best.turns, { limit, chars: bodyBudget, label: best.label, partial, resume });
  const result = {
    ok: true, label: best.label, chosenAt: best.at, turns: rendered.turns,
    chars: rendered.rowChars, text: rendered.text, partial,
    reason: partial ? '仅有部分记录' : '',
  };
  if (write) {
    // 部分尾读仍可显示最近的完整轮次。保留上一份完整交接，避免半行或异常覆盖唯一副本。
    const old = partial ? readText(file) : '';
    if (old && !old.split('\n', 3)[2]?.includes('仅有部分记录')) {
      writeText(path.join(dir, 'state', 'handoff-previous.md'), old);
    }
    if (!old || old !== result.text) writeText(file, result.text);
    if (!failed && plan.sig) {
      try {
        writeJson(stampPath, { ...result, sig: plan.sig, activity, at: Date.now() });
      } catch { /* 页面已原子写入，缓存失败时下轮重算。 */ }
    }
  }
  return { ...result, file, fileChars: result.text.length, scanned: plan.rows.length, skipped };
}
