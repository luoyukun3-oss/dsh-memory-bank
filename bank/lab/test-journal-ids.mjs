import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { zh } from '../core.mjs';
import { commitIndex } from '../index-guard.mjs';
import { verifyIndex } from '../index-schema.mjs';
import { digest } from './evaluate.mjs';
import { applyJournalIds, planJournalIds } from './journal-ids.mjs';
import { inspectGraph } from './graph.mjs';

function sample(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-id-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const millis = 1795077811008;
  const id = 'journal/session-sample/' + millis;
  const row = text => ({ id, kind: 'journal', title: '用户 ' + zh(new Date(millis)),
    text, page: 'journal/test.md', tokens: [text] });
  const file = path.join(dir, 'index.json');
  const docs = [row('left'), row('right')];
  const lookup = () => ['left', 'right'];
  commitIndex(dir, { docs });
  const backup = fs.readFileSync(file);
  const options = { lookup, expected: digest(backup), backup };
  return { dir, file, row, id, docs, lookup, backup, options };
}

test('预演不写。只改后续 id，顺序、文本、版本保留，再次运行没有改动', t => {
  const { dir, file, id, docs, lookup, backup, options } = sample(t);
  const plan = planJournalIds(dir, { lookup });
  assert.equal(plan.verified, 1);
  assert.deepEqual(fs.readFileSync(file), backup);
  const done = applyJournalIds(dir, options);
  const updated = fs.readFileSync(file);
  assert.equal(done.after, digest(updated));
  assert.deepEqual(JSON.parse(updated).docs, [docs[0], { ...docs[1], id: id + '~2' }]);
  assert(verifyIndex(dir).ok);
  assert.equal(planJournalIds(dir, { lookup }).changes, 0);
  assert.equal(applyJournalIds(dir, { lookup, backup: updated, expected: done.after }).changes, 0);
  assert.deepEqual(fs.readdirSync(dir), ['index.json']);
});

test('两份同文仍保留。外部引用、后缀占用、来源缺失和顺序不符均放弃写入', t => {
  const { dir, id, docs, lookup, file, options } = sample(t);
  for (const name of ['access.json', 'cooccur.json']) {
    const ref = path.join(dir, name);
    fs.writeFileSync(ref, JSON.stringify({ other: { [id]: 9 } }));
    assert.equal(planJournalIds(dir, { lookup }).blocked[0].reason, 'referenced');
    assert.throws(() => applyJournalIds(dir, options), /无法确认/);
    fs.unlinkSync(ref);
  }
  for (const rows of [[], ['right', 'left'], ['left']]) {
    assert.throws(() => applyJournalIds(dir, { ...options, lookup: () => rows }), /无法确认/);
  }
  assert.deepEqual(fs.readFileSync(file), options.backup);
  commitIndex(dir, { docs: [...docs, { ...docs[0], id: id + '~2' }] });
  assert.equal(planJournalIds(dir, { lookup }).blocked[0].reason, 'occupied');
  commitIndex(dir, { docs: [docs[0], docs[0]] });
  const forTwins = { lookup: () => ['left', 'left'], backup: fs.readFileSync(file) };
  assert.equal(applyJournalIds(dir, { ...forTwins, expected: digest(forTwins.backup) }).equalText, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).docs.map(d => d.text), ['left', 'left']);
});

test('拒绝过期计划、错误备份及并发写入。失败后释放锁', t => {
  const { dir, docs, file, options, lookup } = sample(t);
  assert.throws(() => applyJournalIds(dir, { ...options, backup: Buffer.from('bad') }), /备份/);
  const race = () => { commitIndex(dir, { docs, version: 2 }); return lookup(); };
  assert.throws(() => applyJournalIds(dir, { ...options, lookup: race }), /发生变化/);
  assert.throws(() => applyJournalIds(dir, options), /预演后/);
  assert.equal(JSON.parse(fs.readFileSync(file)).version, 2);
  assert.deepEqual(fs.readdirSync(dir), ['index.json']);
});

test('引用分别识别自引、别名页、无效、缺失和歧义。仅唯一有效目标算作边', t => {
  const { dir } = sample(t);
  const doc = (id, page, text, meta) => ({ id, kind: 'page', page, text, meta, tokens: [] });
  const rel = ['self', 'meta', 'old', 'none', 'twin', 'ok'].map((key, i) =>
    ({ key, page: i === 1 ? 'aliases.md' : 'source.md' }));
  const docs = [doc('s', 'source.md', 'self', { rel }), doc('a', 'aliases.md', 'meta'),
    doc('o', 'source.md', 'old', { revoked: true }), doc('b', 'source.md', 'twin'),
    doc('c', 'source.md', 'twin'), doc('d', 'source.md', 'ok')];
  commitIndex(dir, { docs });
  const { issues, summary } = inspectGraph(dir);
  assert.deepEqual(issues.map(x => x.reason), ['self', 'meta', 'inactive', 'missing', 'ambiguous']);
  assert.equal(summary.resolved, 1);
  assert.equal(summary.unresolved, 4);
});
