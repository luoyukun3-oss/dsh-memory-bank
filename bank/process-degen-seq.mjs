// ============================================================================
// Memory Bank · process-degen-seq —— 过程退化的**序列判据**（2026-11-21 按域拆出）
//
// 为什么拆：`process-degen-detect.mjs` 加完 E 型后实测 211/200（106%，超限）。
//   按 budgets.json 的 `_principle`「只许瘦不许胖：超限先按域拆、不准压行宽硬塞」处理。
//
// 分工（拆分的**唯一**依据，不是按行数硬切）：
//   · 本文件 = **跨步的判据**：要按顺序看一串 step 才能判的（D 拐点 / E 同一目标反复绕）；
//   · `process-degen-detect.mjs` = **单步的判据**（A 空消息 / B 自促词 / C 标签泄漏 / noThink）+ 分级汇总。
//   ⇒ 判断标准很简单：**判据需要"前一步/后一步"吗？** 需要就放这里。
//
// ⚠️ 两个判据都是**被实测纠正过**的，别看它们简单就顺手改：
//   · D 拐点：初版用「首次出现重复」当信号，实测 ctx 43k 就首次命中、纯属正常排查 ⇒
//     改成「思考从充分(≥300字)突然断到稀薄(<60字)且**之后不恢复**」；138 个拐点里 110 个
//     会自己恢复（正常波动），只有 28 个不恢复 ⇒ 必须带恢复窗口，否则八成是噪声。
//   · E 重复绕：初版用「连续 ≥10 步思考+正文都稀薄」= 17 处，实测**全是单调推进**
//     （8a8bc62d t7 的 27 步在查 ⑥⑨⑦⑩ 不同检查项，参数去重率 100%）⇒ 那种是正经批量排查。
//     主人 2026-11-21 给的判据是「看是不是**同一个目标反复绕**」，故改为同一 (工具,参数) 重复。
// ============================================================================

/** 拐点前的「充分思考」下限（字）。实测有思考会话平均思考率 79.2%，300 能排除短思考误当支点。 */
export const RICH_REASON_MIN = 300;
/** 「稀薄思考」上限（字）：低于它视为该步没在想。 */
export const THIN_REASON_MAX = 60;
/** 拐点判定：支点之后要连续这么多步稀薄才算断链（防单步抖动）。 */
export const KNEE_RUN = 5;
/** 恢复窗口：断掉之后往后看这么多步，期间出现 ≥RICH 的思考 ⇒ 正常波动，不报。 */
export const RECOVER_WINDOW = 30;
/** E 型阈值：同一 (工具,参数) 被**安静地**重复这么多次才算空转。 */
export const REPEAT_GOAL_MIN = 3;
/** 重复之间的最大步距：超过它就不算「同一段里反复绕」，而是不同时段的正常重复。
 *  ⚠️ 这条是 2026-11-21 补的：没有它时 `plugin_manager ×3` 跨了 14 个 turn、
 *  `read_image ×3` 跨了 44 个 turn（截图监控）都被误报成空转。 */
export const REPEAT_GOAL_GAP = 5;

/** 轮询类工具：参数为空或固定，等待任务时**本来就该反复调**（实测 list_agents×17 全是这类噪声）。 */
const POLL_TOOLS = /^(list_agents|wait_agent|job_output|job_list|schedule_list|team_task_list|cordis_inspect_|beauticode_status|list_subagent_models)/;

/** D 型拐点去重键 —— 分叉会话（同一对话的多个副本）会产生相同拐点，调用方拿它拼 Set 去重（实测 28→19）。 */
export function kneeKey(session, k) {
  return `R${k.turn}/${k.step}/${k.from}`;
}

/**
 * D 型：思考链消失拐点，且不恢复。
 * @param {Array<{turn:number,step:number,rLen:number,tLen:number}>} seq 按时间顺序的步
 * @param {object} [cfg] 覆盖 rich/thin/kneeRun/recover
 * @returns {Array<{turn:number,step:number,from:number,to:number,recovered:boolean}>}
 */
export function findKnees(seq, cfg = {}) {
  const C = { rich: RICH_REASON_MIN, thin: THIN_REASON_MAX, kneeRun: KNEE_RUN, recover: RECOVER_WINDOW, ...cfg };
  const hits = [];
  for (let i = 0; i + C.kneeRun < seq.length; i++) {
    if (seq[i].rLen < C.rich) continue;                      // 必须从「有充分思考」起跳
    let broken = true;
    for (let k = 1; k <= C.kneeRun; k++) if (seq[i + k].rLen >= C.thin) { broken = false; break; }
    if (!broken) continue;
    const later = seq.slice(i + 1 + C.kneeRun, i + 1 + C.kneeRun + C.recover);
    if (later.some((x) => x.rLen >= C.rich)) continue;       // 恢复了 ⇒ 正常波动，不报
    hits.push({ turn: seq[i].turn, step: seq[i].step, from: seq[i].rLen, to: seq[i + C.kneeRun].rLen, recovered: false });
    i += C.kneeRun;
  }
  return hits;
}

/**
 * E 型：同一目标被反复访问（"反过来绕同一个圈"），且重复的那些步**都没思考也没正文**。
 * @param {Array<{turn:number,step:number,rLen:number,tLen:number,calls:Array<{name,raw}>}>} seq
 * @param {object} [cfg] 覆盖 thin/repeatGoalMin/gap
 * @returns {Array<{tool:string, raw:string, repeat:number, from:object, to:object}>}
 */
export function findRepeatedGoals(seq, cfg = {}) {
  const C = { thin: THIN_REASON_MAX, repeatGoalMin: REPEAT_GOAL_MIN, gap: REPEAT_GOAL_GAP, ...cfg };
  const byKey = new Map();
  // 按 (工具,参数) 归组，且**同一 step 内的并行调用只算一次**（并行读两个文件不是重复）
  for (const [idx, s] of seq.entries()) {
    const seenThisStep = new Set();
    for (const c of s.calls || []) {
      if (POLL_TOOLS.test(c.name)) continue;
      const k = `${c.name}\u0000${c.raw}`;
      if (seenThisStep.has(k)) continue;
      seenThisStep.add(k);
      if (!byKey.has(k)) byKey.set(k, { name: c.name, raw: c.raw, at: [] });
      byKey.get(k).at.push({ idx, turn: s.turn, step: s.step, rLen: s.rLen, tLen: s.tLen });
    }
  }
  const hits = [];
  for (const rec of byKey.values()) {
    // 只保留「安静」的重复（无思考无正文），再按步距切段：相邻两处距离 > gap 就断开
    const quiet = rec.at.filter((x) => x.rLen < C.thin && x.tLen < C.thin);
    let chain = [];
    const flush = () => {
      if (chain.length >= C.repeatGoalMin) {
        hits.push({
          tool: rec.name, raw: String(rec.raw).slice(0, 80), repeat: chain.length,
          from: { turn: chain[0].turn, step: chain[0].step },
          to: { turn: chain[chain.length - 1].turn, step: chain[chain.length - 1].step },
        });
      }
      chain = [];
    };
    for (const x of quiet) {
      if (chain.length && x.idx - chain[chain.length - 1].idx > C.gap) flush();
      chain.push(x);
    }
    flush();
  }
  return hits;
}