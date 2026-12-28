import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openSession } from './session.mjs';
import { recall } from '../search.mjs';

const doc = (id, token, meta = {}, text = 'example') => ({
  id, page: 'data.md', title: id, kind: 'page', text, tokens: [token], meta,
});
const options = { withGlobal: false, k: 10, minScore: 0 };
function fixture(t, docs, backend) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-cache-'));
  fs.mkdirSync(path.join(dir, 'pages'));
  const put = (name, obj) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f + '.new', typeof obj === 'string' ? obj : JSON.stringify(obj));
    fs.utimesSync(f + '.new', 1700000000, 1700000000);
    fs.renameSync(f + '.new', f);
  };
  put('index.json', { docs });
  const session = openSession(dir, { backend });
  t.after(async () => { await session.close(); fs.rmSync(dir, { recursive: true }); });
  async function check(q) {
    const result = await session.recall(q, options);
    assert.deepEqual(result, recall(dir, q, options));
    return result.hits;
  }
  return { dir, put, check, session };
}

test('两个同名文档库并发、浅拷贝污染、同时间同大小替换、损坏及关闭', async t => {
  const a = fixture(t, [doc('one', 'alpha')]);
  const b = fixture(t, [doc('two', 'alpha')]);
  const [first, second] = await Promise.all([a.check('alpha'), b.check('alpha')]);
  assert.equal(first[0].id, 'one');
  assert.equal(second[0].id, 'two');
  first[0].tokens[0] = 'broken';
  first[0].meta.revoked = true;
  assert.equal((await a.check('alpha'))[0].id, 'one');
  a.put('index.json', { docs: [doc('new', 'alpha')] });
  assert.equal((await a.check('alpha'))[0].id, 'new');
  assert.equal(a.session.stats().loads, 2);
  a.put('index.json', '{');
  await assert.rejects(a.check('alpha'), SyntaxError);
  fs.unlinkSync(path.join(a.dir, 'index.json'));
  await assert.rejects(a.check('alpha'), /索引不存在/);
  a.put('index.json', { docs: [doc('new', 'alpha', { revoked: true })] });
  assert.deepEqual(await a.check('alpha'), []);
  await assert.rejects(b.session.recall('alpha', { touch: true }), /只读/);
  await assert.rejects(b.session.recall('alpha', { withGlobal: true }), /单库/);
  await b.session.close();
  await assert.rejects(b.check('alpha'), /关闭/);
});

test('权限过滤、历史标签、精确时间和上海跨日过期，含正文注释与联想', async t => {
  const now = Date.parse('2026-12-28T15:59:58Z');
  const saved = Date.now;
  t.after(() => { Date.now = saved; });
  Date.now = () => now;
  const { check, put } = fixture(t, [
    doc('seed', 'alpha'), doc('limited', 'bravo', { expires: new Date(now + 1000).toISOString() }),
    doc('dated', 'delta', { expires: '2026-12-28' }),
    doc('inline', 'charlie', {}, 'sample <!-- x:2026-12-28 -->'),
    doc('ignored', 'echo', { scope: 'once' }), doc('gone', 'foxtrot', { revoked: true }),
  ]);
  put('cooccur.json', { seed: { limited: 5, inline: 4, ignored: 6, gone: 7 } });
  assert.deepEqual((await check('alpha')).map(h => h.id), ['seed', 'limited', 'inline']);
  Date.now = () => now + 1000;
  assert.deepEqual((await check('alpha')).map(h => h.id), ['seed', 'inline']);
  assert.equal((await check('delta')).length, 1);
  Date.now = () => now + 2000;
  assert.deepEqual((await check('alpha')).map(h => h.id), ['seed']);
  for (const q of ['bravo', 'charlie', 'delta', 'echo', 'foxtrot']) {
    assert.equal((await check(q)).length, 0);
    assert.equal((await check('以前 ' + q))[0]?.historyOnly, true);
  }
});

test('词表同时间替换、共现重复 id 先到先得、气氛和访问记录实时重读', async t => {
  const { put, check } = fixture(t, [
    doc('seed', 'alpha'), doc('duplicate', 'beta', {}, 'first'),
    doc('duplicate', 'gamma', {}, 'second'), { ...doc('past', 'past'), page: 'events.md' },
  ]);
  for (const name of ['synonyms.json', 'pages/aliases.md']) {
    const set = word => put(name, name.endsWith('md') ? '- local | ' + word : { groups: [['local', word]] });
    set('alpha');
    assert.equal((await check('local'))[0].id, 'seed');
    set('gamma');
    assert.equal((await check('local'))[0].text, 'second');
    put(name, '');
  }
  put('cooccur.json', { seed: { duplicate: 2 } });
  const before = await check('alpha');
  assert.equal(before[1].text, 'first');
  put('cooccur.json', {});
  put('mood.json', { current: { themes: ['seed'], intensity: 1 } });
  const after = await check('alpha');
  assert.equal(after.length, 1);
  assert.equal(after[0].score, before[0].score);
  assert.ok(after[0].rank > after[0].score);
  const score = (await check('past'))[0].score;
  put('access.json', { past: 1000000000000 });
  assert.ok((await check('past'))[0].score < score);
});

test('等待候选时撤回，丢掉旧索引的答案', async t => {
  let first = true;
  const backend = {
    reset() {},
    async lookup(plan) {
      if (first) {
        first = false;
        put('index.json', { docs: [doc('new', 'alpha', { revoked: true })] });
      }
      return plan.table.lookup(plan);
    },
  };
  const { check, session, put } = fixture(t, [doc('old', 'alpha')], backend);
  assert.equal((await check('alpha')).length, 0);
  assert.equal(session.stats().retries, 1);
});
