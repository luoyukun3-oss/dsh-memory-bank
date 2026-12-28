// 只读评测。无页面重建、访问增量或会话扩展，落盘结果不含查询、正文和文件名。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { recall } from '../search.mjs';
import { INJECT_MIN_SCORE } from '../config-keys.mjs';
import { CASES } from '../eval-cases.mjs';
import { questions } from './cases.mjs';

export const hookOptions = Object.freeze({ k: 4, budget: 1100, touch: false, withGlobal: false });
export const files = ['index.json', 'access.json', 'mood.json', 'mood-config.json',
  'cooccur.json', 'synonyms.json', 'pages/aliases.md'];
export const digest = data => createHash('sha256').update(data).digest('hex');

export function fingerprint(dir) {
  return files.map(f => {
    try { return digest(fs.readFileSync(path.join(dir, f))); }
    catch (err) { if (err.code !== 'ENOENT' || f === 'index.json') throw err; return null; }
  });
}

export function confusion(rows, threshold) {
  const count = (label, fired) => rows.filter(r => r.label === label &&
    (fired === undefined || Boolean(r.eligible && r.score >= threshold) === fired)).length;
  return { relevant: count(1), triggered: count(1, true), unrelated: count(0), falseTriggers: count(0, true) };
}

function contamination(docs, query) {
  // 短句的自然复现不能当作泄题。只统计逐字出现，不能推断因果。
  if (query.trim().length < 4) return null;
  let copies = 0;
  for (const d of docs) if (d.kind === 'page' &&
    [d.title, d.text].some(s => String(s || '').includes(query))) copies++;
  return copies;
}

export async function evaluate(dir, run = (q, opts) => recall(dir, q, opts)) {
  const start = fingerprint(dir);
  const { docs } = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
  assert(Array.isArray(docs) && docs.length, '需要非空索引');
  assert.equal(new Set(questions.map(d => d.query)).size, questions.length);
  const rows = [], targets = [], hashes = [];
  for (const { split, label, query } of questions) {
    const result = await run(query, hookOptions);
    const score = Math.max(0, ...result.hits.map(h => h.score));
    assert(Number.isFinite(score));
    hashes.push(digest(JSON.stringify(result)));
    rows.push({ id: rows.length + 1, split, label, eligible: Number(query.trim().length >= 4),
      score, copies: contamination(docs, query), chars: result.text.length });
  }
  for (const [query, page] of CASES) {
    const result = await run(query, { ...hookOptions, k: 5, budget: 1500 });
    const { hits } = result;
    hashes.push(digest(JSON.stringify(result)));
    targets.push({ id: targets.length + 1, expected: Boolean(page),
      position: page ? hits.findIndex(h => h.page === page) + 1 : null,
      noise: hits[0]?.page === 'inbox.md' || (hits[0]?.page === 'aliases.md' && page !== 'aliases.md'),
      copies: contamination(docs, query) });
  }
  assert.deepEqual(fingerprint(dir), start, '评测期间输入改变，结果不可比较');
  const threshold = INJECT_MIN_SCORE;
  const splits = [0, 1].map(i => confusion(rows.filter(r => r.split === i), threshold));
  const pages = { count: targets.filter(t => t.expected).length,
    top1: targets.filter(t => t.position === 1).length, top5: targets.filter(t => t.position > 0).length,
    noise: targets.filter(t => t.noise).length };
  return { version: 1, when: Date.now(), threshold, documents: docs.length, fingerprint: start,
    suite: digest(JSON.stringify([questions, CASES])), splits, pages, rows, targets, hashes };
}
