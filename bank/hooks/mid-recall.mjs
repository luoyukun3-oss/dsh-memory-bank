// 轮中补召回（2026-11-21 新增）—— 由 dsh-memory-bank-live 插件在 tool/result 后 spawn
// ============================================================================
// ## 为什么需要它
//
// `user-prompt.mjs` 只在**每轮 step 1** 注入一次（插件按 turn 去重）。实测一个轮次可以
// 跑 **53 步**（会话 20bfbd51 的 turn 1），后面 52 步全靠模型记着开头那坨东西 ⇒
// 「长轮次里我会忘」有机制级解释：不是记忆库失效，是注入只在轮首。
//
// 官方 `@deepseek-ai/dsh-schedule` 的 `notify()` 用 `agent.inject(...)`，
// 而 `inject` = `send(msg, 'next-step', false)` ⇒ **进队列但不唤醒**，
// 下一个**步边界**就被 claim 进模型请求。这就是「轮中注入」的机制。
// 本脚本是那个机制在记忆银行上的落地：插件在 `tool/result` 提交后判定并 spawn 我，
// 结果在下一个 `agent/pre-step` 里注入。
//
// ## 为什么**不复用** user-prompt.mjs
//
// 它会调 `touchLive({ userMsg: payload.prompt })`，把 prompt 写进 `_dsh_memory/live/`
// 的「别的会话在干什么」——工具输出当 userMsg 写进去会**污染其它会话的开场注入**
// （那里会显示成「主人在说 <一段 JSON 工具结果>」）。这是硬伤，不能靠加参数绕过。
//
// ## 为什么不直接复用 post-tool.mjs
//
// 它的判据（`output` 模式的 cue 联想，df ≤ CUE_DF_MAX_OUTPUT=5%）**正是这里要的**，
// 且已用 500 条真实 tool/result 回放标定过 —— 所以本脚本**照抄那套判据**（单一真相源
// 仍是 config-keys.mjs 与 cue.mjs，这里只调用不重写阈值）。
// 差别只有两处：
//   ① 它走 PostToolUse hook 桥接（本壳已无该包 ⇒ 那条通道整条断了，实测 232 个插件里
//      没有 mem-bank-hooks entry）；本脚本由插件直接 spawn，通道自己接。
//   ② 它只做 cue 联想；本脚本可选地再做一次**主召回**（默认关，见下）。
//
// ## 主召回为什么默认关
//
// `INJECT_MIN_SCORE=1.2` 是用**提问**（几十字）标定的；拿 3000 字工具结果当 query，
// 词多 ⇒ 命中面天然变大，**这个场景没有回放过**。未经标定的默认值 = 猜。
// 所以 `recall` 开关默认 false，要开得先按 post-tool 的做法回放 500 条真实 tool/result。
//
// 输入：stdin JSON `{ cwd, session_id, text, turn, step, recall? }`
// 输出：命中时 `{"hookSpecificOutput":{"hookEventName":"MidStepRecall","additionalContext":"..."}}`
//       未命中则**静默退出、零输出**（轮中每步都可能跑，废话的代价是复利）
// ============================================================================
import path from 'node:path';
import { slugOf, repoDir, recall, readJson } from '../bank.mjs';
import { sessionContext, sameWorkspace } from '../session-context.mjs';
import { INJECT_MIN_SCORE } from '../config-keys.mjs';
import { formatCueNote, loadCueTable, matchCues } from '../cue.mjs';
import { readPayload } from './payload.mjs';

/** 扫描上限：超长输出（几 MB 日志）没必要全扫，前 4 万字足够覆盖「我实际会读的部分」。
 *  与 post-tool.mjs 的 SCAN_MAX 同值 —— 那套 cue 判据就是在 4 万字窗口上标定的。 */
const SCAN_MAX = 40000;

/** 自指抑制：输出里出现 `<!-- cue:` ⇒ 我在读**记忆库原文**，触发词就写在那条注释里，
 *  等于「用词表触发词表」（post-tool.mjs 2026-10-18 实测的纯自指噪声）。判据照抄。 */
const SELF_REF = /<!--\s*cue:/;

let out = '';
try {
  const payload = readPayload();
  const text = String(payload.text ?? '').slice(0, SCAN_MAX);
  if (text.length >= 4 && !SELF_REF.test(text)) {
    // 轮内工具结果必须由插件明确指定仓库和线程，不从父进程猜测。
    const { cwd, sessionId } = sessionContext(payload, {});
    const dir = repoDir(slugOf(cwd));
    const owner = readJson(path.join(dir, 'bank.json'))?.cwd;
    if (!sessionId || !sameWorkspace(owner, cwd)) throw Error('缺少已核对的会话归属');

    // ── ① cue 联想（默认开，已标定）────────────────────────────────────────
    const table = loadCueTable(dir, null);
    const cueNote = formatCueNote(matchCues(table, text, 'output'));

    // ── ② 主召回（默认关，未标定 —— 见文件头）──────────────────────────────
    let recallNote = '';
    if (payload.recall === true) {
      try {
        const { hits, text: body } = recall(dir, text, {
          k: 3, budget: 800, touch: false, withGlobal: false,
        });
        if (hits.some((h) => h.score >= INJECT_MIN_SCORE) && body) {
          recallNote = `（轮中召回 · 读到的东西命中记忆库）\n${body}`;
        }
      } catch { /* 召回失败不拖累联想 */ }
    }

    const parts = [recallNote, cueNote].filter(Boolean);
    if (parts.length) {
      out = JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'MidStepRecall',
          additionalContext: `${parts.join('\n\n')}\n（这条是轮中自动带出的：你刚读到的内容里有触发词。无关就忽略。）`,
        },
      });
    }
  }
} catch { /* 判据出错时不注入 —— 轮中联想是加分项，永远不该打断主流程 */ }

// 不能 write 后立刻 exit（管道下会被截断）；未命中则静默退出
if (out) process.stdout.write(out, () => process.exit(0));
else process.exit(0);
