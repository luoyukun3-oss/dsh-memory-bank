// 交接候选只来自已核对仓库归属的来源。缓存只存活动时间和最终摘要，不复制各线程正文。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readJson } from './core.mjs';
import { readHandoffRecords } from './core-transcript.mjs';
import { threadKey, workspaceKey } from './session-context.mjs';
import { pickTurns } from './handoff-turns.mjs';

const PARSER_VERSION = 4;
const SCAN_LIMIT = 10;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function candidate(source) {
  const label = source.sessionId || source.dirName;
  const safeLabel = /^[\w.-]{1,120}$/.test(label) ? label : '已识别会话';
  try {
    const st = fs.statSync(source.file, { bigint: true });
    const stamp = digest([
      PARSER_VERSION, source.kind, source.file, source.dirName, source.sessionId,
      String(st.dev), String(st.ino), String(st.size), String(st.mtimeNs), String(st.ctimeNs),
    ]);
    return { source, stamp, label: safeLabel };
  } catch {
    return { source, stamp: null, label: safeLabel };
  }
}

/** 常见情况只读最近的 10 份日志。已摄入会话还按活动时间补选，防止备份触碰时间挤掉有效会话。 */
export function handoffPlan(sources, options, previous, dir) {
  const { cwd, id, resume } = options;
  const eligible = sources.filter(t => {
    if (t.conflict && t.kind === 'dsh') return false;
    const sid = threadKey(t.sessionId);
    return sid && (!id || (sid === id) === resume);
  });
  const pool = new Set(eligible.slice(0, SCAN_LIMIT));
  if (eligible.length > SCAN_LIMIT) {
    const known = readJson(path.join(dir, 'bank.json'), {})?.sessions || {};
    const last = t => Number(known[t.sourceKey || t.dirName]?.lastActivity) || 0;
    const active = eligible.filter(t => last(t) > 0);
    active.sort((a, b) => last(b) - last(a));
    for (const t of active.slice(0, SCAN_LIMIT)) pool.add(t);
  }
  const rows = [...pool].map(candidate);
  const scope = { ...options, cwd: workspaceKey(cwd), version: PARSER_VERSION };
  const sig = rows.every(t => t.stamp) ? digest([scope, rows.map(t => t.stamp)]) : null;
  return { rows, sig, previous: previous.activity || {} };
}

function byTime(a, b) {
  return b.at - a.at || a.label.localeCompare(b.label) || a.source.file.localeCompare(b.source.file);
}

/** 第四份及以后同样参与比较。未改动且早于已知最佳候选的文件不必重复解压。 */
export function selectHandoff(plan, limit) {
  const skipped = [];
  const activity = {};
  let best = null;
  let failed = false;
  const ranked = plan.rows.map(row => ({ ...row, at: row.stamp && plan.previous[row.stamp] }));
  ranked.sort((a, b) => (b.at ?? Infinity) - (a.at ?? Infinity) || byTime(a, b));
  for (const row of ranked) {
    const { source, label, stamp } = row;
    if (stamp && Number.isFinite(row.at) && (row.at === 0 || (best && byTime(row, best) >= 0))) {
      activity[stamp] = row.at;
      continue;
    }
    try {
      const { records, partial } = readHandoffRecords(source.file);
      const turns = pickTurns(records, limit);
      const at = turns.at(-1)?.at || 0;
      if (at <= 0 || !Number.isFinite(new Date(at).getTime())) {
        skipped.push(`${label}(无有效轮次)`);
        if (partial) failed = true;
      } else {
        const item = { source, label, turns, at, partial };
        if (!best || byTime(item, best) < 0) best = item;
      }
      if (stamp) activity[stamp] = at;
    } catch (e) {
      skipped.push(`${label}(读取失败 ${e.code || '记录不完整'})`);
      failed = true;
    }
  }
  return { best, skipped, failed, activity };
}
