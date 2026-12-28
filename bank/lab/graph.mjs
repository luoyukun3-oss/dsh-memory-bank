// 只读扫描。所有对外编号均为本次索引的 1 起始行序号，换一份索引必须重新生成。
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { memoryStatus } from '../memory-validity.mjs';
import { findDreamPairs } from '../dream.mjs';
import { META_PAGES, ARCHIVED_PAGES } from '../core.mjs';
import { digest } from './evaluate.mjs';

function input(dir, name, fallback) {
  try { return fs.readFileSync(path.join(dir, name), 'utf8'); }
  catch (err) { if (err.code !== 'ENOENT' || !fallback) throw err; return fallback; }
}
function sources(dir) {
  return [input(dir, 'index.json'), input(dir, 'cooccur.json', '{}'), input(dir, 'dream-discarded.json', '{}')];
}
const key = (a, b) => [Math.min(a, b), Math.max(a, b)].join('/');

export function inspectGraph(dir, now = Date.now()) {
  const data = sources(dir);
  const fingerprints = data.map(digest);
  const { docs } = JSON.parse(data[0]);
  const co = JSON.parse(data[1]);
  JSON.parse(data[2]); // 弃用记录损坏时停报，避免把已否决候选重新推荐。
  const counts = new Map(), groups = new Map(), active = new Map(), pageDocs = new Map();
  for (const d of docs) counts.set(d.id, (counts.get(d.id) || 0) + 1);
  const duplicates = [...counts.values()].filter(n => n > 1);
  const summary = { total: docs.length, duplicateIds: duplicates.length,
    duplicateExtra: duplicates.reduce((s, n) => s + n - 1, 0),
    pages: 0, invalid: 0, excluded: 0, ambiguous: 0, unresolved: 0, resolved: 0,
    self: 0, meta: 0, inactive: 0, missing: 0 };
  const nodes = [], issues = [];
  for (const [pos, d] of docs.entries()) {
    if (d.kind !== 'page') continue;
    const id = pos + 1;
    summary.pages++;
    if (!pageDocs.has(d.page)) pageDocs.set(d.page, []);
    pageDocs.get(d.page).push(d);
    if (memoryStatus(d, now)) { summary.invalid++; continue; }
    if (!d.id || counts.get(d.id) !== 1 || d.page === 'inbox.md' ||
      ARCHIVED_PAGES.has(d.page) || META_PAGES.has(d.page) || /#0$/.test(d.id)) {
      summary.excluded++;
      continue;
    }
    if (!groups.has(d.page)) groups.set(d.page, groups.size + 1);
    const node = { id, group: groups.get(d.page), degree: 0, weight: 0, coverage: 0 };
    nodes.push(node);
    active.set(d.id, node);
  }

  // 明确关系单独体检。指向多条时不把任意一条当成经过人工确认的边。
  const known = new Set();
  for (const d of docs) {
    const src = active.get(d.id);
    if (!src) continue;
    for (const [i, rel] of (d.meta?.rel || []).entries()) {
      const all = (pageDocs.get(rel.page) || []).filter(t => rel.key &&
        [t.title, t.text].some(text => String(text || '').includes(rel.key)));
      const other = all.filter(t => t !== d);
      const matches = other.filter(t => active.has(t.id));
      if (matches.length !== 1) {
        let reason;
        if (matches.length > 1 || other.some(t => counts.get(t.id) > 1)) reason = 'ambiguous';
        else if (!all.length) reason = 'missing';
        else if (!other.length) reason = 'self';
        else if (META_PAGES.has(rel.page)) reason = 'meta';
        else reason = 'inactive';
        summary[reason]++;
        if (reason !== 'ambiguous') summary.unresolved++;
        issues.push({ id: src.id, relation: i + 1, matches: matches.length, reason });
      } else {
        summary.resolved++;
        src.coverage++;
        known.add(key(src.id, active.get(matches[0].id).id));
      }
    }
  }

  // 双向查询记账只取较大值。共现次数不是事实可信度。
  const edges = new Map();
  for (const [from, neighbors] of Object.entries(co)) {
    const src = active.get(from);
    if (!src) continue;
    for (const [to, n] of Object.entries(neighbors)) {
      const dest = active.get(to);
      if (!dest || dest === src || !Number.isSafeInteger(n) || n < 2) continue;
      const k = key(src.id, dest.id);
      if (edges.get(k)?.n >= n) continue;
      edges.set(k, { a: Math.min(src.id, dest.id), b: Math.max(src.id, dest.id), n });
    }
  }
  const byNum = new Map(nodes.map(n => [n.id, n]));
  const links = [...edges.values()].sort((a, b) => a.a - b.a || a.b - b.b);
  for (const edge of links) for (const id of [edge.a, edge.b]) {
    byNum.get(id).degree++;
    byNum.get(id).weight += edge.n;
  }
  const pairs = findDreamPairs(dir, { limit: Number.MAX_SAFE_INTEGER, includeEvents: false });
  const suggestions = [];
  for (const pair of pairs.candidates) {
    const a = active.get(pair.a)?.id, b = active.get(pair.b)?.id;
    if (!a || !b || a === b || known.has(key(a, b))) continue;
    suggestions.push({ a, b, shared: pair.shared, overlap: pair.overlap, days: pair.dayGap,
      co: edges.get(key(a, b))?.n || 0 });
  }
  assert.deepEqual(sources(dir).map(digest), fingerprints, '分析期间索引或关联数据改变');
  return { input: fingerprints[0], fingerprints, now, summary: { ...summary,
    included: nodes.length, isolated: nodes.filter(n => !n.degree).length,
    pairs: links.length, beforeReview: pairs.all, suggested: suggestions.length },
  nodes, links, issues, suggestions };
}
