// 过程退化多信号检测（2026-11-21 建）—— 供 `cli sweep` ⑤ 段与 tick 的 procdet 慢速通道使用。
// ============================================================
// 为什么需要它（判据哲学，主人 2026-11-21 定，优先于本文件其它一切）：
//   主人原话：「在标签泄露和纯正文无思考的情况下也有退化，只不过我们说的可能不是一种，
//   **我认为只要在过程就是退化**，你似乎认为坡底才是退化」。
//   ⇒ 退化 = **过程质量下降**，不要求最终结果坏掉。
//   ⇒ 禁止用「这个会话最后完成任务了 / 判 completed / 出错 0」来否定退化。
//     我第一版就是这么错的：把 `ddc8f7eb t14`（63 步 / 50 步双稀薄）判成"正常批量作业"，
//     理由是它最后解完了 180 道题 —— 拿结果给过程开绿灯，正是主人批的那种偏差。
//
// ⚠️ 2026-11-21 半路发现的重要背景：11-08 记的「工具哑循环」**当天就被撤回过**
//   （见 faults.md「撤回：「工具哑循环」是误判，不是退化」）—— 我开工时没查现状、白跑一段。
//   主人今天把它救回来的方式是换判据：不是「安静地连续调工具」（那是静默执行），
//   而是「**同一个目标反复绕**」→ 落地为 E 型（见 process-degen-seq.mjs）。
//
// ⚠️⚠️ 同日第二次纠偏：「无思考步」这条判据**已删除**，别再捡回来。
//   我曾把「思考 0 字 + 正文 ≥200 字」当一类退化（全库 1070 步 / 135 会话），主人质疑
//   「这个可能是正常长轮次工具调用步」。实测反驳了我也反驳了他的一半猜测：
//     带工具调用 305 步（28.5%）、**不带工具 765 步（71.5%）** —— 大头是**纯交付回答/报告**
//     （抽样：2246 字的交卷说明、6283 字的磁盘报告），都是正常干活。
//   ⇒ 它抓的是「这一步没开思考链」，而那是**常态**（写报告、答问题、跑命令本来就不需要思考链），
//     不是异常。**看异常，不是看缺省** —— 这是主人两次纠正的共同内核。
//   ⇒ 连带 L1 整档消失（它只有 noThink 一个来源），分级收敛为 L3 / L2 两档，更干净。
//
// 分工（按域拆，见 budgets.json 的 `_principle`）：
//   · 本文件 = **单步判据**（A 空消息 / B 自促词 / C 标签泄漏）+ 汇总分级；
//   · `process-degen-seq.mjs` = **序列判据**（D 思考链消失拐点 / E 同一目标反复绕）。
//   判断标准：判据需要「前一步/后一步」吗？需要就放 seq。
//
// 四型（全部实测标定，口径 414 会话 / 2026-11-21）：
//   A empty   思考>0 且 正文 0 且 无工具            ⇒ 26 次 / 16 会话（坡底；等价既有空消息判据）
//   B repeat  自促词复读 ≥10（复用 frag-detect）     ⇒ 379 步 / 14 会话
//   C leak    正文里出现 <thinking> / </thinking>   ⇒ 27 步 / 9 会话
//   D knee    思考 ≥300 字 → 连 ≥5 步 <60 字 → 30 步内未恢复 ⇒ 28 个 / 17 会话（去重后 19）
//   E reGoal  同一 (工具,参数) 安静重复 ≥3 次（步距≤5）⇒ 10 条 / 9 会话
//
// ⚠️ 踩过的坑，别再犯：
//   ① **别拿 repeatRatio 当判据**：反例 t39/s38 的 4-gram repeatRatio=0.294，正正好好夹在
//      两个正例（0.226 / 0.357）中间 —— 分不开，白测一轮。
//   ② **别用「正文有产出」当豁免**：主人明确否掉。它只影响等级，不影响「记不记」。
//   ③ **别把「缺省」当异常**：没思考、没正文、连续调工具都可能是正常高效工作。
//      判据必须指向**异常形态**（复读、泄漏、绕圈、断链、空消息），不是「没做什么」。
// ============================================================

import { fragmentOf } from './frag-metrics.mjs';
import { isFragmentHit } from './frag-detect.mjs';
import { findKnees, findRepeatedGoals } from './process-degen-seq.mjs';

/** 正文里是否混入了思考通道的标签（C 型）。实测含「只有开标签没内容」的形态，故不要求成对。 */
const LEAK_RE = /<\/?thinking>/i;

/**
 * 单步摘要。
 * @param {any} rec 一条 `assistant/message` 记录
 * @returns {{turn:number, step:number, rLen:number, tLen:number, reasoning:string, text:string,
 *            leak:boolean, calls:Array<{name:string,raw:string}>}}
 */
function stepOf(rec) {
  const blocks = Array.isArray(rec.data?.message?.content) ? rec.data.message.content : [];
  const text = blocks.filter((b) => b.type === 'text').map((b) => b.text || '').join('').trim();
  const reasoning = blocks.filter((b) => b.type === 'reasoning').map((b) => b.text || '').join('');
  const calls = blocks.filter((b) => b.type === 'tool-call').map((b) => {
    const a = b.arguments ?? b.args ?? {};
    return { name: String(b.toolName || b.name || '?'), raw: typeof a === 'string' ? a : JSON.stringify(a) };
  });
  return {
    turn: rec.data?.turn, step: rec.data?.step,
    rLen: reasoning.length, tLen: text.length,
    reasoning, text, leak: LEAK_RE.test(text), calls,
  };
}

/**
 * 扫一个会话的记录，出四型信号 + 分级。
 * @param {any[]} recs 按时间顺序的会话记录（含 `assistant/message` 等）
 * @param {object} [cfg] 覆盖任一阈值（会同时下传给 seq 的判据）
 * @returns {{signals:object, thinkRate:number, grade:string|null, steps:number}}
 */
export function detectProcessDegen(recs, cfg = {}) {
  const seq = [];
  for (const r of recs || []) {
    if (r.type !== 'assistant/message') continue;
    seq.push(stepOf(r));
  }
  const steps = seq.length;
  // 思考率**只作展示**（报告里给个人读的上下文），**不参与判定** —— 2026-11-21 删掉 noThink 后
  // 它就不再是任何一档的门槛了；留着是因为「这会话 0% 思考」对读者仍有信息量。
  const thinkRate = steps ? seq.filter((s) => s.rLen > 0).length / steps : 0;

  const S = {
    empty: { count: 0, hits: [] },      // A
    repeat: { count: 0, hits: [] },     // B
    leak: { count: 0, hits: [] },       // C
    knee: { count: 0, hits: [] },       // D
    reGoal: { count: 0, hits: [] },     // E
  };

  // ---- 单步判据
  for (const s of seq) {
    const at = { turn: s.turn, step: s.step };
    // A：只有思考，既无正文也无工具（坡底）
    if (s.rLen > 0 && s.tLen === 0 && s.calls.length === 0) {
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
  }

  // ---- 序列判据（实现在 process-degen-seq.mjs）
  S.knee.hits = findKnees(seq, cfg);
  S.knee.count = S.knee.hits.length;
  S.reGoal.hits = findRepeatedGoals(seq, cfg);
  S.reGoal.count = S.reGoal.hits.length;

  // ---- 分级：两档，取最严重
  // L3 = 过程崩坏的硬证据（坡底空消息 / 思考链断掉不恢复）
  // L2 = 过程已在空转或通道已坏（自促词复读 / 标签泄漏 / 同一目标反复绕）
  let grade = null;
  if (S.empty.count || S.knee.count) grade = 'L3';
  else if (S.repeat.count || S.leak.count || S.reGoal.count) grade = 'L2';

  return { signals: S, thinkRate, grade, steps };
}

export { kneeKey } from './process-degen-seq.mjs';