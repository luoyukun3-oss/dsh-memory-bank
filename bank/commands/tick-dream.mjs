// ============================================================================
// Memory Bank · commands/tick-dream —— tick 的「⑧ 联想收件箱」段（2026-11-21 按域拆出）
//
// ■ 为什么单独拆出来
//   这段有 70 行、四道门槛、三段修正史，是 tick 里唯一「决策型」的段落
//   （其余段基本是「调用一个函数 + 记一行摘要」）。它塞在 runTickCommand 里，
//   把主函数顶到 215 行、超过 210 的可读性护栏，而职责明显是独立的。
//   先例：⑩ 周期维护 2026-11-09 按同一理由拆到 tick-maintain.mjs。
//
// ■ 对外零变化
//   tick 的输出文本、门槛数值、执行顺序全都不动。唯一接口变化：
//   `quick` 由 tick 传进来（原来是 runTickCommand 的闭包变量）。
//
// ■ 三次修正史（别重复踩）
//   2026-11-01 用户令「改成实时链接 + 定时全库扫描」—— 修「收件箱好几天不进新」的根因：
//     实测默认档 farList 恒 0：1046 组原始对 → 枢纽页/索引条目过滤后 kept=40
//     → 这 40 组**全部** dayGap ∈ {0,2}（同日/相邻）⇒ 默认档一组不进，收件箱自 10-18 起只剩 1 条。
//     ⇒ 改成吃 near 档（= kept 全集），但只把高重叠的送进收件箱（当时的绝对门槛 0.4），
//       否则 40 组低价值同日对会重演 10-18「61 组全判 no」那场。报告仍打印全量，便于人眼看池子。
//   2026-11-17 再修（主人报「好多天没收到关联请求，只有我手动填进去过」）：
//     实测 near 档 40 组里 overlap 最高只有 0.364，>= 0.4 的一组都没有 ⇒ 11-01 那个 0.4 门槛
//     等于把全部门外锁死，收件箱自 10-18 后一条没进（105 条里 97 条 firstSeen 都是 10-18）。
//     ⇒ 绝对门槛改成「按分数取前 N + 极低地板」：地板只挡纯噪音，取前 N 保证每天有量。
//     同日对（gap=0）占 37/40，但它们是「同一天写进两个页的同一件事的不同侧面」，
//     恰恰最该建边，不能按 dayGap 过滤（实测 gap>=2 只有 3 组、最高 overlap 仅 0.174）。
//   2026-11-19 三修（主人在审出一批「全否」后令「修复」）——**上面 11-17 那句「恰恰最该建边」被证伪**：
//     它与 `bank/dream.mjs:158`、`tools/rel-apply.mjs:24` 的口径**直接冲突**（那两处都写同日对
//     「同一查询会同时命中两端 ⇒ 建边收益≈0，要占名额就留跨主题的边」）。
//     本轮实测（直调 `search()` 读返回 doc id，不看渲染文本）：
//       ① 19:30 那批 4 条候选**全部**两端同命中且分列返回第 1/2 位 ⇒ 建边收益为 0，全否；
//       ② 历史 11 条已建边里，k=5 尺度下仍有 **8 条** B 端不在前 5（边确实能补位）⇒ 边本身有用，
//          问题不在「该不该建边」，而在**入箱时把 dayGap≈0 当成了「该建边」的证据**。
//     ⇒ 三处收口：
//       ① **不再用 dayGap 当正向理由**（注释与逻辑同时改，避免下一轮又被这句误导）；
//       ② **按「同命中的风险」分层**：跨日的**全收**（天然稀缺），同日/相邻（dayGap<=2）的
//          要过 overlap 门槛才收 —— 既不重现 11-01「far 档恒 0 ⇒ 空箱」（near 仍在池子里），
//          也不再让低质量同日落点霸屏；
//       ③ **inbox.md 一律不入箱**：`search.mjs:120` 在打分阶段就 `continue` 掉它，它永远进不了 top，
//          以它为端点的 rel 边**收益严格为 0**（本轮 C 查出、我复核源码属实）。
// ============================================================================
import path from 'node:path';
import { day } from '../bank.mjs';
import { findDreamPairs, formatDreamReport } from '../dream.mjs';
import { ingestCandidates } from '../dream-inbox.mjs';
import { writeDaySplit } from './day-split.mjs';

/** 绝对地板：只挡纯噪音，不当作质量门槛（2026-11-17 定的） */
const INBOX_FLOOR = 0.15;

/** 同日/相邻对的**质量门槛**（2026-11-19 三修）：降权（×0.5）实测只把同日占比从 8/8 压到 7/8，
 *  因为池子里跨日只有 2 条（near=33 / far=2），名额大头注定还是同日对 ⇒ 降权治标不治本。
 *  改看 overlap 分布：near 档里 **12 条 overlap 只有 10%**（纯噪音）、20% 的 5 条 —— 门槛卡在这里才有意义。
 *  实测三档（当前池子）：0.15⇒8条(同日6)｜0.25⇒7条(同日5)｜0.25+TOP5⇒5条(同日3)。
 *  取 0.25 + TOP_N=5：跨日的全收（它们天然稀缺），同日只收质量够的 ⇒ 每天少烧几个子代理审垃圾。 */
const NEAR_MIN_OVERLAP = 0.25;

const INBOX_TOP_N_FINAL = 5;

/** 兜底（防重现 2026-11-01「空箱」）：某天合格候选不足 2 条时，放宽到 0.20 补到 2 条 ——
 *  宁可偶尔审一条次优的，也不要连续几天一条都没有（那是主人 11-17 抱怨过的形态）。 */
const INBOX_MIN_KEEP = 2;

/**
 * 跑「⑧ 联想收件箱」：做梦配对 → 按同命中风险分层入箱 → 按天页。
 *
 * @param {object} ctx
 * @param {string} ctx.dir 仓库目录
 * @param {Function} ctx.log 打印函数
 * @param {(name:string, fn:Function) => any} ctx.step tick 的计时+失败隔离包装（原样透传）
 * @param {(flag:string, dflt?:any) => any} ctx.opt `--flag` 取值函数
 * @param {boolean} ctx.quick quick 模式：做梦/收件箱/按天页都是「每天一次」尺度的事，每轮跑纯属浪费
 */
export function runDreamInbox({ dir, log, step, opt, quick }) {
  if (quick) return;                    // 每天一次尺度的事，quick 不跑
  if (opt('no-dream')) return;          // `--no-dream` 显式关掉

  const dr = step('dream', () => findDreamPairs(dir, { limit: Number.MAX_SAFE_INTEGER, near: true }));
  if (!dr) return;

  for (const line of formatDreamReport({ ...dr, candidates: dr.candidates.slice(0, 20) })) log(line);

  // 门槛只在**入箱**这一步生效，不动报告（报告要能看到被门槛挡掉的池子大小）
  const pool = (dr.candidates || [])
    .filter((c) => (c.overlap ?? 0) >= INBOX_FLOOR)
    .filter((c) => c.pageA !== 'inbox.md' && c.pageB !== 'inbox.md');   // inbox 永不进 top ⇒ 建边收益为 0

  const isNear = (c) => c.dayGap !== null && c.dayGap <= 2;
  const byOverlap = (a, b) => (b.overlap ?? 0) - (a.overlap ?? 0);

  const far = pool.filter((c) => !isNear(c)).sort(byOverlap);          // 跨日：全收（稀缺）
  const nearOk = pool.filter((c) => isNear(c) && (c.overlap ?? 0) >= NEAR_MIN_OVERLAP).sort(byOverlap);
  let high = [...far, ...nearOk].slice(0, INBOX_TOP_N_FINAL);

  if (high.length < INBOX_MIN_KEEP) {                                   // 兜底：别空箱
    const relaxed = pool.filter((c) => isNear(c) && (c.overlap ?? 0) >= 0.20).sort(byOverlap);
    high = [...far, ...relaxed].slice(0, INBOX_MIN_KEEP);
  }

  const drInbox = { ...dr, candidates: high };
  const di = step('inbox', () => ingestCandidates(dir, drInbox)) || { pending: 0 };

  if (dr.candidates && dr.candidates.length) {
    log('⑧ 入箱门槛：跨日全收 + 同日需 overlap >=' + NEAR_MIN_OVERLAP + '（不足 ' + INBOX_MIN_KEEP
      + ' 条时放宽到 0.20）、排除 inbox 端点 ⇒ ' + high.length + '/' + dr.candidates.length + ' 组进收件箱');
  }

  // 按天索引页（2026-10-18）：每天自动生成/覆盖当天那页
  step('day-split', () => { writeDaySplit(dir, day(), log); return {}; });

  if (di.pending) {
    log('⑧ 联想收件箱：待审 ' + di.pending + ' 条（新增 ' + di.added + '、刷新 ' + di.refreshed
      + (di.dropped ? '、降级 ' + di.dropped : '') + (di.killed ? '、已否决跳过 ' + di.killed : '') + '）'
      + '｜→ `cli dream-inbox list`｜文件 ' + path.join(dir, 'dream-inbox.md'));
  }
}
