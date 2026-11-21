// 思维链监控 · 轮中提醒（2026-11-21 新增）—— 由 dsh-memory-bank-live 在 assistant/message 后 spawn
// ============================================================================
// ## 判据不是拍的：三条全经过全库回放（195 个会话文件 / 16566 步 / 10749 步带思考）
//
// 起点是现成的 `frag-detect.mjs`（坡面二型/三型，已标定）。但拿它直接上**会误报**：
//   回放结果：`isFragmentHit` 命中 21 步，其中
//     · 命中步本步正文 **98 字**、工具 **1.0 个**
//     · 未命中步正文 **132 字**、工具 1.1 个     ⇒ 两者几乎一样！
//     · 命中步**后 3 步**正文 423 字 > 未命中 180 字 ⇒ 命中之后产出反而更多
//   即：「做」x10 这类自促词复读，在中文思维链里**是我的口癖，不是退化**。
//   真退化的本质（lessons 09-18）是「只想想、不吐东西」⇒ **正文产出才是那一刀**。
//
// 按「正文产出」重新分组（自促词复读 ≥10 的 23 步）：
//   正文 0 字：6 步   ← 真退化候选，全在已知坏会话
//   正文 1~50 字：5 步
//   正文 51~200 字：9 步 ← 看着在正常干活（turn 39 那批，实测是在改代码）
//   正文 201+ 字：3 步
//   ⇒ 加「正文 ≤ textMax」这一刀，两组分得干净。
//
// ## 判据（三条同时成立）
//  ① 自促词（SELF_ORDER）复读 ≥ SELF_REPEAT_MIN(10)   —— 复用已标定阈值
//  ② 思考长度 ≥ FRAG_MIN_CHARS(400)                  —— 复用已标定阈值
//  ③ **本步正文产出 ≤ textMax(20 字)**               —— 本次新增，标定见上
// ⚠️ 阈值 ①② 一律从 config-keys.mjs / frag-metrics.mjs 取，本文件**不写字面量**。
// ⚠️ ③ 的 20 字是本轮回放定的（6 步全中、9 步正常干活全排除），不是抄来的。
//
// ## 为什么能当「轮中提醒」
// 时序实测（同一会话 144 条 assistant/message）：**140 条后面还有同 turn 的 step/start**
// （97%）；全库 21 个退化步更是 **21/21 = 100%** 后面还有步 ⇒ 判定完来得及在当轮提醒。
// 代价实测：`fragmentOf` 单条 **0.048ms**，可在事件回调里同步跑，无需子进程。
//
// 输入：stdin JSON `{ text, textLen, turn, step }`（插件已经把 reasoning 拼好）
// 输出：命中时 `{"hookSpecificOutput":{"hookEventName":"CotWatch","additionalContext":"..."}}`
//       未命中静默退出
// ============================================================================
import { fragmentOf, SELF_ORDER } from '../frag-metrics.mjs';
import { FRAG_MIN_CHARS, SELF_REPEAT_MIN } from '../config-keys.mjs';
import { readPayload } from './payload.mjs';

/** 本步正文产出 ≤ 此值算「没吐东西」。回放标定：6 步真退化全 ≤0 字，9 步正常干活全 ≥118 字
 *  ⇒ 取 20 留一点余量（正常干活那批离 118 还远，不会被误伤）。 */
const TEXT_MAX = 20;

let out = '';
try {
  const p = readPayload();
  const reason = String(p.text ?? '');
  const textLen = Number(p.textLen ?? 0);
  if (reason.length >= FRAG_MIN_CHARS) {
    const m = fragmentOf(reason);
    const selfRepeat = SELF_ORDER.has(m.top) && m.repeat >= SELF_REPEAT_MIN;
    if (selfRepeat && textLen <= TEXT_MAX) {
      out = JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'CotWatch',
          additionalContext: [
            '【思维链监控 · 轮中提醒】',
            `刚那一步的思考里「${m.top}」重复了 ${m.repeat} 次（思考 ${m.chars} 字），而正文只吐了 ${textLen} 字。`,
            '这是推理退化的指纹：**脑子在空转，界面看着还在干活**（lessons 09-18：757 个「好」那步同时有 613 字正文，所以别等「看起来卡住」才警觉）。',
            '现在做三件事，别再想：',
            '① **立刻产出可见动作** —— 写正文或调工具，任选其一立刻做（心里再念一遍「我这就输出」不算，那句话本身就是病灶）。',
            '② 若真没内容可写，**写一句最短的话**也行 —— 绝不允许「没有正文也没有工具调用」。',
            '③ 本轮已经出现这个级别的复读 ⇒ 收尾时主动提醒主人**开新会话**（换会话是唯一有效处方，改配置治不了）。',
          ].join('\n'),
        },
      });
    }
  }
} catch { /* 判据出错时不注入 —— 监控是加分项，永远不该打断主流程 */ }

if (out) process.stdout.write(out, () => process.exit(0));
else process.exit(0);
