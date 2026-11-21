// ============================================================================
// Memory Bank · process-degen-fullscan —— 过程退化的「全库慢速通道」（2026-11-21 建）
//
// 为什么需要它：`cli sweep` 的 ⑤ 段只扫「**本仓库 + 48 小时内 + 最多 4 个文件**」
//   （`DEGEN_WINDOW_H` / `DEGEN_MAX_FILES`，理由写在 config-keys.mjs：sweep 每 30 分钟跑一次、要快）。
//   ⇒ 历史退化**故意看不见**。这条慢速通道补的就是那一半：全库、全时段、每天跑一次。
//   主人 2026-11-21 拍板走方案③（tick 里加慢速通道，sweep 保持快），不调宽 sweep 的参数。
//
// 判据本体不在这里 —— 这里只负责「遍历 + 去重 + 汇总 + 落盘」，判定逻辑全在
//   `process-degen-detect.mjs`（单步）与 `process-degen-seq.mjs`（序列）。**别在这儿写判据**
//   （否则两处口径迟早漂移，sweep 与全库的结论会打架）。
//
// ⚠️ 两个必须去重的地方（都踩过）：
//   ① 同一会话目录可能有 `session.v3`/`session.v4` 多份日志 ⇒ 只取 mtime 最新的那份；
//   ② 分叉会话（4dc40cde / 72f2383c / 7c805fa3 / e2fa00c5 是同一份对话的副本）会让
//      「思考链断点」这类拐点重复计数（实测 28 → 去重后 19）。调用方拿 `kneeKey` 自己拼 Set。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { decompressAll, transcriptHomes } from './core-transcript.mjs';
import { detectProcessDegen, kneeKey } from './process-degen-detect.mjs';

/** 从会话目录名里取 uuid 前 8 位当会话 id（目录名可能是 `session-<uuid>` 或裸 `<uuid>`）。 */
function sidOf(dir) {
  const m = path.basename(dir).match(/[0-9a-f]{8}-[0-9a-f]{4}/);
  return m ? m[0].slice(0, 8) : path.basename(dir).slice(0, 10);
}

/** 列出所有会话日志，**按目录去重**（同目录多份只留 mtime 最新的）。 */
function listSessions() {
  const roots = transcriptHomes().map((h) => path.join(h, 'sessions')).filter((d) => fs.existsSync(d));
  const byDir = new Map();
  const walk = (d) => {
    let es = [];
    try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.jsonl.zstd')) {
        const dir = path.dirname(p);
        let mtime = 0;
        try { mtime = fs.statSync(p).mtimeMs; } catch { continue; }
        const prev = byDir.get(dir);
        if (!prev || mtime > prev.mtime) byDir.set(dir, { file: p, mtime });
      }
    }
  };
  for (const r of roots) walk(r);
  return { roots, files: [...byDir.values()].map((v) => v.file) };
}

/**
 * 全库扫一遍过程退化。
 * @param {{log?:(s:string)=>void}} [opt]
 * @returns {{ok:boolean, at:number, sessions:number, files:number, roots:string[],
 *            signals:object, byGrade:object, knees:number, sessionsWithGrade:Array, errors:number}}
 */
export function fullScanProcessDegen(opt = {}) {
  const { roots, files } = listSessions();
  const sum = { empty: 0, repeat: 0, leak: 0, knee: 0, reGoal: 0, noThink: 0 };
  const sess = { empty: new Set(), repeat: new Set(), leak: new Set(), knee: new Set(), reGoal: new Set(), noThink: new Set() };
  const byGrade = { L3: 0, L2: 0, L1: 0 };
  const kneeSet = new Set();
  const withGrade = [];
  let errors = 0;

  for (const file of files) {
    let text;
    try { text = decompressAll(fs.readFileSync(file)).toString('utf8'); } catch { errors++; continue; }
    const recs = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { recs.push(JSON.parse(line)); } catch { /* 坏行跳过，别让一行坏掉整场 */ }
    }
    if (!recs.length) continue;
    const sid = sidOf(path.dirname(file));
    let r;
    try { r = detectProcessDegen(recs); } catch { errors++; continue; }
    for (const k of Object.keys(sum)) {
      sum[k] += r.signals[k]?.count || 0;
      if (r.signals[k]?.count) sess[k].add(sid);
    }
    for (const h of r.signals.knee.hits) kneeSet.add(kneeKey(sid, h));
    if (r.grade) {
      byGrade[r.grade]++;
      withGrade.push({ sid, grade: r.grade, thinkRate: r.thinkRate, steps: r.steps,
        leak: r.signals.leak.count, knee: r.signals.knee.count,
        reGoal: r.signals.reGoal.count, noThink: r.signals.noThink.count });
    }
  }

  // 按严重度排序（L3 最前），同级里按命中数降序 —— 让"先看哪个"一眼可见
  const RANK = { L3: 0, L2: 1, L1: 2 };
  withGrade.sort((a, b) => (RANK[a.grade] ?? 9) - (RANK[b.grade] ?? 9)
    || (b.knee + b.leak + b.reGoal) - (a.knee + a.leak + a.reGoal));

  return {
    ok: true, at: Date.now(), sessions: new Set(files.map((f) => path.dirname(f))).size,
    files: files.length, roots, errors,
    signals: sum, byGrade,
    knees: kneeSet.size,
    sessionsWithGrade: withGrade,
  };
}

/**
 * 一行摘要（给 tick 的汇总行用，必须短）。
 * @param {{skipped?:boolean, reason?:string} & ReturnType<typeof fullScanProcessDegen>} r
 * @returns {string}
 */
export function formatFullScan(r) {
  if (!r || r.skipped) return '全库过程退化：跳过（' + ((r && r.reason) || '未跑') + '）';
  const g = r.byGrade;
  const bad = g.L3 + g.L2 + g.L1;
  if (!bad) return `全库过程退化：✅ ${r.sessions} 会话 / ${r.files} 文件，0 可疑`;
  return `全库过程退化：⚠️ ${bad} 会话（L3 ${g.L3}/L2 ${g.L2}/L1 ${g.L1}）｜`
    + `泄漏 ${r.signals.leak}、断点 ${r.knees}、绕圈 ${r.signals.reGoal}、无思考 ${r.signals.noThink}`
    + (r.errors ? `｜${r.errors} 个文件读坏` : '');
}