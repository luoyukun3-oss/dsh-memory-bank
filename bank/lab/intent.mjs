// 用真实的开关、联想词表和分数评估单轮问题。不模拟同会话上一轮、实时状态或宿主渲染。
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { needsRecall } from '../hooks/prompt-intent.mjs';
import { nearNoteOf } from '../hooks/prompt-recall.mjs';
import { INJECT_MIN_SCORE } from '../config-keys.mjs';
import { buildCueTable, matchCues } from '../cue.mjs';
import { questions } from './cases.mjs';
import { extraCases } from './intent-cases.mjs';
import { fingerprint, digest, hookOptions } from './evaluate.mjs';
import { openSession } from './session.mjs';

export function totals(rows, split) {
  const group = rows.filter(r => r.split === split);
  const positives = group.filter(r => r.label);
  const negatives = group.filter(r => !r.label);
  const count = (list, fn) => list.filter(fn).length;
  const before = r => r.strong;
  const after = r => r.allowed && r.strong;
  return {
    positive: positives.length, before: count(positives, before), after: count(positives, after),
    blocked: count(positives, r => r.eligible && !r.allowed),
    negative: negatives.length, falseBefore: count(negatives, before), falseAfter: count(negatives, after),
    nearBefore: count(negatives, r => r.near), nearAfter: count(negatives, r => r.allowed && r.near),
    cue: count(negatives, r => r.cue),
    anyBefore: count(negatives, r => r.cue || r.strong || r.near),
    anyAfter: count(negatives, r => r.cue || r.allowed && (r.strong || r.near)),
    copies: count(group, r => r.copies > 0),
  };
}

export async function evaluateIntent(dir, now = Date.now()) {
  const all = [...questions, ...extraCases];
  assert.equal(new Set(all.map(q => q.query)).size, all.length);
  const start = fingerprint(dir);
  const { docs } = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
  const cues = buildCueTable(docs, now);
  const session = openSession(dir);
  const rows = [];
  const original = Date.now;
  // 只供独立的离线进程使用，所有引擎在同一时刻判断有效性。
  Date.now = () => now;
  try {
    for (const { label, query, split } of all) {
      const { hits, text } = await session.recall(query, hookOptions);
      const eligible = query.trim().length >= 4;
      const allowed = eligible && needsRecall(query);
      const strong = eligible && !!text && hits.some(h => h.score >= INJECT_MIN_SCORE);
      const near = eligible && !strong && !!nearNoteOf(hits);
      const cue = eligible && matchCues(cues, query, 'prompt').length > 0;
      const copies = eligible ? docs.filter(d => d.kind === 'page' &&
        [d.title, d.text].some(s => String(s || '').includes(query))).length : 0;
      rows.push({ id: rows.length + 1, split, label, eligible: +eligible, allowed: +allowed,
        strong: +strong, near: +near, cue: +cue, copies });
    }
    assert.deepEqual(fingerprint(dir), start, '评估期间输入发生变更');
    return { now, fingerprint: start, suite: digest(JSON.stringify(all)), threshold: INJECT_MIN_SCORE,
      rows, groups: [0, 1, 2].map(i => totals(rows, i)) };
  } finally { Date.now = original; await session.close(); }
}
