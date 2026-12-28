import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectGraph } from './graph.mjs';
import { makeReviewMap, locate } from './review.mjs';
import { buildProgram } from './statistics.mjs';
import { report } from './pipeline.mjs';

function tempBank(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-inspect-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const put = (file, value) => fs.writeFileSync(path.join(dir, file), JSON.stringify(value));
  const sample = (id, page, meta) =>
    ({ id, page, meta, kind: 'page', title: 'private-title', text: 'private-body-' + id, tokens: ['private-token'] });
  const docs = [
    sample('s', 'source.md', { rel: [{ page: 'target.md', key: 'private-title' }, { page: 'old.md', key: 'old' }] }),
    sample('a', 'target.md'), sample('b', 'target.md'), sample('old', 'old.md', { revoked: true }),
    sample('d', 'target.md'), sample('d', 'target.md'), sample('closed', 'archive.md'),
  ];
  put('index.json', { docs });
  put('cooccur.json', { s: { a: 8, b: 1, d: 9, old: 5 }, a: { s: 10 } });
  return { dir, put, docs };
}

test('共现去重、排除失效和歧义目标，无数据库写入，匿名定位防串库', t => {
  const { dir, docs, put } = tempBank(t);
  const graph = inspectGraph(dir);
  assert.equal(graph.summary.invalid, 1);
  assert.equal(graph.summary.duplicateIds, 1);
  assert.equal(graph.summary.ambiguous, 1);
  assert.equal(graph.summary.unresolved, 1);
  assert.equal(graph.summary.isolated, 1);
  assert.deepEqual(graph.links, [{ a: 1, b: 2, n: 10 }]);
  assert(!fs.existsSync(path.join(dir, 'memory.db')));
  const map = makeReviewMap(dir, graph);
  assert(!JSON.stringify({ graph, map }).includes('private-'));
  assert.equal(locate(dir, map, [2])[0].key, 'a');
  assert.throws(() => locate(os.tmpdir(), map, [2]));
  docs[1].text = 'changed';
  put('index.json', { docs });
  assert.equal(locate(dir, map, [2])[0].page, undefined);
  assert.throws(() => makeReviewMap(dir, graph));
});

test('R 数据白名单只传有限数字。无题目、标题、路径或外部表达式', () => {
  const row = { id: 1, score: 0.86, eligible: 1, label: 0, split: 1, text: 'sensitive-probe' };
  const ev = { threshold: 1.25, rows: [row] };
  const program = buildProgram(ev);
  assert(!program.includes(row.text));
  assert(!program.includes(process.cwd()));
  for (const x of [NaN, Infinity, '3', 'system("x")']) {
    assert.throws(() => buildProgram({ ...ev, rows: [{ ...row, score: x }] }), /数值/);
  }
});

test('输出目录不能落在源库里。报告失败也应清理输入副本', async t => {
  const { dir, put } = tempBank(t);
  await assert.rejects(report(dir, path.join(dir, 'new'), {}), /之外/);
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-failure-'));
  t.after(() => fs.rmSync(target, { recursive: true }));
  const out = path.join(target, 'out');
  put('index.json', { docs: [] });
  await assert.rejects(report(dir, out, {}), /非空索引/);
  assert.deepEqual(fs.readdirSync(out), []);
  assert.ok(fs.existsSync(path.join(dir, 'index.json')));
});
