import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import test from 'node:test';
import { openSession } from './session.mjs';
import { rustBackend } from './rust-worker.mjs';
import { recall } from '../search.mjs';

const opts = { withGlobal: false, minScore: 0, k: 5 };
const document = id => ({ id, page: 'example.md', kind: 'page', title: 'alpha', tokens: ['alpha', 'alpha'] });
const fixture = (t, backend) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-rust-'));
  const write = docs => fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ docs }));
  write([document('one')]);
  const session = openSession(dir, { backend });
  t.after(async () => { await session.close(); fs.rmSync(dir, { recursive: true }); });
  async function check(q = 'alpha') {
    const got = await session.recall(q, opts);
    assert.deepEqual(got, recall(dir, q, opts));
    return got.hits;
  }
  return { session, write, check };
};

const fake = `
  const rl = require('node:readline').createInterface({input: process.stdin});
  rl.on('line', line => {
    if (line.includes('alpha')) process.exit(2);
    const {op, slot, v, id} = JSON.parse(line);
    const emit = result => console.log(JSON.stringify({v, slot, id, result}));
    if (op === 'init') return emit([1,1]);
    __REPLY__
  });
`;
for (const [name, reply, expected] of [
  ['超时', 'return', 'WORKER_TIMEOUT'],
  ['退出', 'process.exit(0)', 'WORKER_EXIT'],
  ['版本漂移', 'console.log(JSON.stringify({v:0, id, slot, result:[]}))', 'PROTOCOL_MISMATCH'],
  ['序号错乱', 'console.log(JSON.stringify({v, id:0, slot, result:[]}))', 'PROTOCOL_MISMATCH'],
  ['行号越界', 'emit([[1,1,1]])', 'INVALID_ROW'],
  ['格式损坏', 'console.log("{")', 'INVALID_JSON'],
  ['输出过长', 'console.log("x".repeat(4096))', 'RESPONSE_SIZE'],
  ['合法形状但漏掉结果', 'emit([])', 'PARITY'],
]) {
  test(name + '后回退且不连续拉起', async t => {
    const backend = rustBackend(process.execPath, {
      args: ['-e', fake.replace('__REPLY__', reply)], verify: true, timeout: 250,
    });
    const { session, check } = fixture(t, backend);
    assert.equal((await check())[0].id, 'one');
    assert.equal(session.stats().fault, expected);
    await check();
    assert.equal(session.stats().fault, 'COOLDOWN');
    assert.equal(session.stats().fallbacks, 2);
  });
}

test('文件不存在仍可查询', async t => {
  const { session, check } = fixture(t, rustBackend(path.join(os.tmpdir(), 'bank-absent-1234.exe')));
  await check();
  assert.equal(session.stats().js, 1);
  assert.equal(session.stats().fallbacks, 1);
});

test('真实 Rust 子进程，元页交替、串行并发、索引变更', { skip: !process.env.BANK_RUST }, async t => {
  const { session, write, check } = fixture(t, rustBackend(process.env.BANK_RUST, { verify: true }));
  await Promise.all([check(), check('alias alpha'), check('no_such_word')]);
  write([document('renewed'), { ...document('meta'), page: 'aliases.md', tokens: ['alias'] }]);
  assert.equal((await check())[0].id, 'renewed');
  assert.equal((await check('alias'))[0].id, 'meta');
  assert.equal(session.stats().rust, 5);
  assert.equal(session.stats().loads, 2);
  assert.equal(session.stats().fallbacks, 0);
});
