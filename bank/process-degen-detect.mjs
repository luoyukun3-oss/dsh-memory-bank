// 过程退化多信号检测（2026-11-21 建）—— 供 `cli sweep` ⑤ 段补齐「有产出但过程已烂」那一半。
// ============================================================
// 为什么需要它（判据哲学，主人 2026-11-21 定，优先于本文件其它一切）：
//   主人原话：「在标签泄露和纯正文无思考的情况下也有退化，只不过我们说的可能不是一种，
//   **我认为只要在过程就是退化**，你似乎认为坡底才是退化」。
//   ⇒ 退化 = **过程质量下降**，不要求最终结果坏掉。
//   ⇒ 禁止用「这个会话最后完成任务了 / 判 completed / 出错 0」来否定退化。
//     我第一版就是这么错的：把 `ddc8f7eb t14`（63 步 / 50 步双稀薄）判成"正常批量作业"，
//     理由是它最后解完了 180 道题 —— 拿结果给过程开绿灯，正是主人批的那种偏差。
//   ⇒ 也因此**不做「筛掉合法批量操作」这类收窄**：要全部记录 + 分级，不是筛掉让人不悦的。
//
// 与既有四个判据的分工（都不删，本文件只补盲区）：
//   · degenerate-audit.mjs 的 hits(A 空消息) / slope / fragment(B 自促词) / guard —— 保留原样；
//   · 本文件补 **C 标签泄漏** 与 **D 思考链消失拐点** 两型，并把 A/B/E/无思考步收进同一份报告，
//     让「一次看全会话的过程健康度」成为可能（原先要跑四个工具拼结果）。
//
// 五型信号（全部实测标定，见各常量注释；口径：410 会话 / 31932 步，2026-11-21）：
//   A empty  思考>0 且 正文 0 且 无工具            ⇒ 95 次 / 6 会话（坡底；等价既有空消息判据）
//   B repeat 自促词复读 ≥10（复用 frag-detect）      ⇒ 379 步 / 14 会话
//   C leak   正文里出现 <thinking> / </thinking>    ⇒ 24 步 / 9 会话
//   D knee   思考 ≥300 字 → 连 ≥5 步 <60 字 → 30 步内未恢复 ⇒ 19 个 / 13 会话（约 3%）
//   E thin   连 ≥10 步「思考<60 且 正文<60 且有工具」 ⇒ 17 处
//   （另有 noThink 无思考步，见下，单列不混进 A~E）
//
// ⚠️ 踩过的坑，别再犯：
//   ① **别拿 repeatRatio 当判据**：反例 t39/s38 的 4-gram repeatRatio=0.294，正正好好夹在
//      两个正例（0.226 / 0.357）中间 —— 它分不开，当时白测一轮。
//   ② **别按单步快照判「退化」**：D 型 138 个拐点里 110 个（80%）后面自己恢复了，属正常波动；
//      只有「不恢复」才算退化。序列判据不能用单步布尔代替。
//   ③ **分叉会话会重复计数**：4dc40cde/72f2383c/7c805fa3/e2fa00c5 是同一份会话的副本，
//      原本报 28 个拐点，去重后只剩 19 个。调用方要用 `kneeKey()` 去重。
// ============================================================

import { fragmentOf, SELF_ORDER } from './frag-metrics.mjs';
import { isFragmentHit } from './frag-detect.mjs';

/** 拐点前的「充分思考」下限（字）。取 300 是因为实测有思考会话的平均思考率 79.2%、
 *  单步思考中位数远高于此，300 能排除「短句思考」误当支点。 */
export const RICH_REASON_MIN = 300;
/** 「稀薄思考」上限（字）：低于它视为该步没在想。60 是回放里能把正例全部框住、又不误伤的上界。 */
export const THIN_REASON_MAX = 60;
/** 拐点判定：支点之后要连续这么多步稀薄，才算思考链断了（防单步抖动）。 */
export const KNEE_RUN = 5;
/** 恢复窗口：断掉之后往后看这么多步，期间若有 ≥RICH 的思考 ⇒ 判为正常波动，不报。 */
export const RECOVER_WINDOW = 30;
/** E 型「双稀薄连续」步数阈值。 */
export const THIN_RUN = 10;
/** noThink 型：正文 ≥ 此长度才算「有实质产出」（否则是空转，归 A 型范畴）。 */
export const NO_THINK_TEXT_MIN = 200;
/** 会话思考率低于此 ⇒ 更可能是「简单任务本来就不思考」而非退化。实测全库只有 11/376 会话
 *  从不用思考（2.9%），故这个闸只该挡掉极少数，不该当挡箭牌。 */
export const SIMPLE_TASK_RATE = 0.2;
/** 会话思考率高于此 ⇒ 「平时几乎每步都在想」，此时突然不思考最可疑。 */
export const USUAL_THINK_RATE = 0.8;

/** 正文里是否混入了思考通道的标签（C 型）。实测 24 步，含「只有开标签没内容」的形态。 */
const LEAK_RE = /<\/?thinking>/i;
/** 标签泄漏的严重度：有产出但通道混淆 ⇒ L2（不是坡底，但格式已坏）。 */

/**
 * 单步摘要（纯函数）。
 * @param {any} rec 一条 `assistant/message` 记录
 * @returns {{turn:number, step:number, rLen:number, tLen:number, tools:string[], text:string, leak:boolean}}
 */
function stepOf(rec) {
  const blocks = Array.isArray(rec.data?.message?.content) ? rec.data.message.content : [];
  const text = blocks.filter((b) => b.type === 'text').map((b) => b.text || '').join('').trim();
  const reasoning = blocks.filter((b) => b.type === 'reasoning').map((b) => b.text || '').join('');
  const tools = blocks.filter((b) => b.type === 'tool-call').map((b) => b.toolName || b.name || '?');
  return {
    turn: rec.data?.turn, step: rec.data?.step,
    rLen: reasoning.length, tLen: text.length, tools: tools.map(String),
    text, reasoning, leak: LEAK_RE.test(text),
  };
}

/**
 * D 型拐点去重键 —— 分叉会话（同一份对话的多个副本）会产生完全相同的拐点，
 * 调用方拿它拼 Set 去重。实测 28 → 19。
 */
export function kneeKey(session, k) {
  return `${k.from > 0 ? 'R' : 'r'}${k.turn}/${k.step}/${k.from}`;
}

/**
 * 扫一个会话的记录，出五型信号 + 分级。
 * @param {any[]} recs 按时间顺序的会话记录（含 `assistant/message` 等）
 * @param {object} [cfg] 覆盖任一常量
 * @returns {{signals:object, thinkRate:number, grade:string|null, steps:number}}
 */
export function detectProcessDegen(recs, cfg = {}) {
  const C = {
    rich: RICH_REASON_MIN, thin: THIN_REASON_MAX, kneeRun: KNEE_RUN, recover: RECOVER_WINDOW,
    thinRun: THIN_RUN, noThinkText: NO_THINK_TEXT_MIN, ...cfg,
  };
  const seq = [];
  for (const r of recs || []) {
    if (r.type !== 'assistant/message') continue;
    seq.push(stepOf(r));
  }
  const steps = seq.length;
  const thinkRate = steps ? seq.filter((s) => s.rLen > 0).length / steps : 0;

  const S = {
    empty: { count: 0, hits: [] },      // A
    repeat: { count: 0, hits: [] },     // B
    leak: { count: 0, hits: [] },       // C
    knee: { count: 0, hits: [] },       // D
    thin: { count: 0, hits: [] },       // E
    noThink: { count: 0, hits: [] },    // 无思考步（单列，不计入 A~E）
  };

  // ---- 单步判据：A / B / C / noThink
  for (const s of seq) {
    const at = { turn: s.turn, step: s.step };
    // A：只有思考，既无正文也无工具（坡底）
    if (s.rLen > 0 && s.tLen === 0 && s.tools.length === 0) {
      S.empty.count++; S.empty.hits.push({ ...at, rLen: s.rLen });
    }
    // B：自促词复读（口径与 frag-detect 完全同源，不另立标准）
    if (s.reasoning) {
      const m = fragmentOf(s.reasoning);
      if (isFragmentHit(m)) {
        S.repeat.count++;
        S.repeat.hits.push({ ...at, top: m.top, repeat: m.repeat, rLen: s.rLen, tLen: s.tLen });
      }
    }
    // C：标签泄漏
    if (s.leak) {
      const inner = s.text.match(/<thinking>([\s\S]*?)<\/thinking>/i);
      S.leak.count++;
      S.leak.hits.push({ ...at, tLen: s.tLen, leaked: inner ? inner[1].length : 0 });
    }
    // noThink：完全不思考但写了长正文（主人明确记入退化；简单任务例外用 thinkRate 分级）
    if (s.rLen === 0 && s.tLen >= C.noThinkText) {
      S.noThink.count++;
      S.noThink.hits.push({ ...at, tLen: s.tLen });
    }
  }

  // ---- 序列判据 E：双稀薄 + 有工具，连续 N 步
  let run = [];
  const flushThin = () => {
    if (run.length >= C.thinRun) {
      S.thin.count++;
      S.thin.hits.push({
        from: { turn: run[0].turn, step: run[0].step },
        to: { turn: run[run.length - 1].turn, step: run[run.length - 1].step },
        runLen: run.length,
        tools: [...new Set(run.flatMap((s) => s.tools))].join(','),
      });
    }
    run = [];
  };
  for (const s of seq) {
    if (s.rLen < C.thin && s.tLen < C.thin && s.tools.length > 0) run.push(s);
    else flushThin();
  }
  flushThin();

  // ---- 序列判据 D：思考链消失拐点，且不恢复
  for (let i = 0; i + C.kneeRun < seq.length; i++) {
    if (seq[i].rLen < C.rich) continue;
    let broken = true;
    for (let k = 1; k <= C.kneeRun; k++) if (seq[i + k].rLen >= C.thin) { broken = false; break; }
    if (!broken) continue;
    // 往后看恢复窗口：期间出现过充分思考 ⇒ 正常波动
    const later = seq.slice(i + 1 + C.kneeRun, i + 1 + C.kneeRun + C.recover);
    const recovered = later.some((x) => x.rLen >= C.rich);
    if (!recovered) {
      S.knee.count++;
      S.knee.hits.push({
        turn: seq[i].turn, step: seq[i].step,
        from: seq[i].rLen, to: seq[i + C.kneeRun].rLen, recovered: false,
      });
    }
    i += C.kneeRun;
  }

  // ---- 分级：取最严重那一档
  // L3 = 过程崩坏的硬证据（坡底空消息 / 思考链断掉不恢复）
  // L2 = 过程已在空转或通道已坏（自促词复读 / 标签泄漏 / 双稀薄连续）
  // L1 = 无思考步；且仅当该会话平时是思考的（>SIMPLE_TASK_RATE）才配 L1，
  //      <SIMPLE_TASK_RATE 归"疑似简单任务"，不升等级但仍如实列出
  let grade = null;
  if (S.empty.count || S.knee.count) grade = 'L3';
  else if (S.repeat.count || S.leak.count || S.thin.count) grade = 'L2';
  else if (S.noThink.count && thinkRate >= SIMPLE_TASK_RATE) grade = 'L1';
  // 平时几乎每步都思考的会话，突然冒出无思考步 ⇒ 提到 L2（实测 217+201 步落在 60~80% 档）
  if (grade === 'L1' && thinkRate >= USUAL_THINK_RATE) grade = 'L2';

  return { signals: S, thinkRate, grade, steps };
}