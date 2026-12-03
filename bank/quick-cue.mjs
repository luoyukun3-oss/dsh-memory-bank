// ============================================================================
// Memory Bank · 轮中「快判据」（2026-11-21 建）
//
// ■ 为什么要把判据从 cot-watch.mjs 里拆出来
//   主人 2026-11-21 追问：「能否在步数走得很快的前提下，注入跟上，而不是落后几步」。
//   实测过的时序：`session/event` 触发 → spawn 子进程（实测 p50 **101.7ms**，
//   8 次基准 97/101/101/101/102/106/108/108）→ 回填槽 → 下一个 `agent/pre-step` 才注入。
//   一旦连续几步都是「调个工具就回来」（50~100ms/步），子进程还没回来，
//   槽里就是 `pending` 状态 ⇒ 插件只能跳过 ⇒ **落后 2~3 步**，提醒到得太晚就没用了。
//
// ■ 解法：把「纯文本匹配」这类**零 I/O、实测 0.005ms/次**（1000 次平均）的判据，
//   放到**事件回调里同步跑**。不 spawn、不等，判完立刻填槽 ⇒ 下一个步边界（往往 50ms 后）
//   就注入出去 ⇒ 落后从「2~3 步」压到「1 步」，也就是「下一步一定能看到」。
//   ⚠️ spawn 慢的**不是查数据**（`fragmentOf` 单条 0.048ms），是**进程启动**
//      （V8 初始化 + 模块图加载 + 退出回收）—— 所以能不同进程就不同进程。
//
// ■ 这里放哪些判据（阈值与词表仍在 bank/ 侧，单一真相源）
//   ① 工具 / 往事注入（`tool-cues.json` + `tool-cues.mjs`）
//      主人原话：「提到过备份就想起来 git 版本工具，解压就想起来本系统内有 7z」
//      + 「也不仅是工具注入，毕竟之前做过的事情也可以作为注入」。
//   ② 思考链标签泄漏（`<thinking>` 写进正文）
//   慢判据（推理退化 `fragmentOf`、轮中中断统计）**不在这里** —— 它们要 import 更多模块、
//   且需要整轮累积，继续走 `hooks/cot-watch.mjs` 的 spawn 路径。
//   两套判据**互不覆盖**：快判据填 `quickSlots`，慢判据填 `cotSlots`（插件侧分槽）。
// ============================================================================
import { matchCues, renderCues } from './tool-cues.mjs';

/** 判据 ②：思考链标签。只认这对（与 cot-watch.mjs 的 COT_TAGS 同值 —— 两处必须一致）。 */
const COT_TAGS = ['<thinking>', '</thinking>'];

/** 剥掉 ``` 围栏块与行内代码，用于「标签是否在自然语言流里」的判定。 */
function stripCode(t) {
  return String(t || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ');
}

/**
 * 跑一轮快判据。**同步、纯计算、不抛**。
 *
 * @param {{reason?:string, text?:string}} input 这一步的思考与正文
 * @param {{usedToolIds?:string[]}} opts `usedToolIds` = 本轮已经提醒过的工具/往事 id
 * @returns {{text:string, ids:string[]}|null} 命中返回注入文本与 id 列表；否则 null
 */
export function quickCue(input, opts = {}) {
  const reason = String(input?.reason ?? '');
  const text = String(input?.text ?? '');
  if (!reason && !text) return null;

  const parts = [];
  const ids = [];

  // ── 判据 ① 工具 / 往事注入 ──────────────────────────────────────────────
  // 词表命中就给路牌：本机有这工具 / 这件事之前做过、结论是什么。
  // 工具优先于往事（前者是「缺的能力」，后者是「已有的结论」），所以 matchCues 先查工具。
  try {
    const res = matchCues(`${reason}\n${text}`, { excludeIds: opts.usedToolIds || [] });
    const cueText = renderCues(res);
    if (cueText) {
      parts.push(cueText);
      ids.push(...res.ids);
    }
  } catch { /* 词表坏了就不提醒，绝不打断 */ }

  // ── 判据 ② 思考链标签泄漏 ───────────────────────────────────────────────
  //
  // ⚠️ 2026-12-03 主人反馈改写：「这个文本里出现了错误格式但是没有出现正确格式，
  //    比如怎么走正确的思维通道，一直这样暗示反而会污染上下文」。
  //    原文案的毛病：① 只给否定（"不要再输出任何标签"）、不给正解；
  //    ② **它自己把标签字面复述进上下文** ⇒ 每注入一次就等于再提一次那个格式，
  //       越提醒越强化（"别想大象"效应）；
  //    ③ "主动说明一次"会诱导我写一段道歉，道歉本身也是正文污染。
  //    现在改成：说清**正确形态**（思考走 reasoning、正文只写结论），
  //    且**不再写出任何标签字面**，也明确说"不必道歉"。
  try {
    const plain = stripCode(text);
    const leaked = COT_TAGS.filter((t) => plain.includes(t));
    if (leaked.length && !(opts.usedToolIds || []).includes('cot-tag-leak')) {
      parts.push([
        '**这一步把「想」和「说」混在了一起**：正文里出现了只该留在思考通道里的内容。',
        '正确形态：思考走 reasoning 通道（主人看不见），正文只写结论 / 证据 / 下一步。',
        '现在直接给结论就行，不必复述任何标记符号，也不必为格式道歉。',
      ].join('\n'));
      ids.push('cot-tag-leak');
    }
  } catch { /* 同上 */ }

  if (!parts.length) return null;
  return { text: parts.join('\n\n'), ids };
}