// 报告只接收筛选过的数值。标题、正文、提问和路径均不进入页面。
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { digest } from './evaluate.mjs';

function numeric(value) {
  if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return;
  if (typeof value !== 'object') throw new Error('面板拒收文本或无效数字');
  for (const [name, child] of Object.entries(value)) {
    if (!/^[a-zA-Z0-9_]+$/.test(name)) throw new Error('面板字段不合法');
    numeric(child);
  }
}

export function dashboard({ evaluation, analysis, benchmark, cold, graph, entry = null }) {
  const e = evaluation, a = analysis, g = graph;
  assert.deepEqual(benchmark.fingerprint, e.fingerprint);
  assert.deepEqual(cold.fingerprint, e.fingerprint);
  assert.equal(g.input, e.fingerprint[0]);
  assert.equal(g.fingerprints[1], e.fingerprint[4] ?? digest('{}'));
  assert.equal(a.threshold, e.threshold);
  assert.equal(e.when, g.now);
  assert.equal(e.when, benchmark.now);
  assert.equal(e.when, cold.now);
  assert.equal(a.clusters.length, g.nodes.length);
  const groups = new Map(), membership = new Map();
  for (const [id, group, size] of a.clusters) {
    membership.set(id, group);
    if (group > 0) groups.set(group, size);
  }
  const intents = e.intent?.groups ?? [];
  assert.equal(a.gates?.length ?? 0, intents.length);
  const reason = ['missing', 'self', 'meta', 'inactive', 'ambiguous'];
  const data = {
    intents, entry,
    when: e.when, documents: e.documents, threshold: e.threshold,
    pages: e.pages, rows: e.rows.map(r => [r.id, r.split, r.label, r.eligible, r.score, r.copies]),
    chosen: a.chosen, margin: a.margin, guard: a.guard, candidateMargin: a.candidateMargin,
    warm: benchmark.summary, cold: cold.summary, paired: a.paired,
    fallback: benchmark.stats.rust?.fallbacks ?? null,
    unique: benchmark.unique, rounds: benchmark.rounds,
    summary: g.summary, groups: groups.size, anomalies: a.anomalies.length,
    clusters: [...groups].sort((x, y) => y[1] - x[1] || x[0] - y[0]).slice(0, 8),
    suggestions: g.suggestions.map(x => [x.a, x.b, x.shared, x.overlap, x.days, x.co,
      membership.get(x.a), membership.get(x.b)]),
    issues: g.issues.map(x => [x.id, x.relation, x.matches, reason.indexOf(x.reason)]),
    growth: a.decay.filter(([, r]) => r === 0.995 || r === 0.998),
  };
  numeric(data);
  const template = fs.readFileSync(new URL('report.html', import.meta.url), 'utf8');
  const script = fs.readFileSync(new URL('report.js', import.meta.url), 'utf8');
  return template.replace('/*DATA*/', () => JSON.stringify(data)).replace('/*SCRIPT*/', () => script);
}
