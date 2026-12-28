import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPromptClient } from '../hooks/prompt-client.mjs';

const hooksDir = fileURLToPath(new URL('../hooks/', import.meta.url));
const payload = { cwd: process.cwd(), prompt: 'example' };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function mock(t, handle, options = {}) {
  const children = [];
  function launch() {
    const child = new EventEmitter();
    child.exitCode = null;
    child.kill = () => { child.killed = true; queueMicrotask(() => child.emit('exit', 0)); };
    child.send = message => queueMicrotask(() => handle(message, reply =>
      child.emit('message', { ...message, loads: 1, ...reply }), child));
    children.push(child);
    return child;
  }
  const client = createPromptClient({ nodePath: process.execPath, hooksDir, timeoutMs: 1000, launch, ...options });
  t.after(client.close);
  return { client, children };
}

function echo(msg, reply) {
  if (msg.op === 'prompt') reply({ state: 'ready', text: 'ok' });
  else reply({ state: msg.op === 'prime' ? 'primed' : 'done' });
}

test('确认后登记，预热复用，另一个仓库必须换进程', async t => {
  const { client, children } = mock(t, echo);
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-other-'));
  t.after(() => fs.rmdirSync(other));
  assert.equal(await client.query(payload), 'ok');
  assert.equal(await client.prime(payload.cwd), true);
  assert.equal(await client.prime(other), null);
  assert.equal(await client.query({ ...payload, cwd: other }), 'ok');
  assert.equal(children.length, 2);
  assert(children[0].killed);
  assert.equal(client.stats().primes, 1);
  client.close();
  assert(children[1].killed);
  assert.equal(await client.query(payload), null);
});

test('超时和并发不串回答，超时后降级，迟到答复被忽略', async t => {
  let late;
  const { client, children } = mock(t, (msg, reply) => { late = reply; });
  const delayed = client.query(payload);
  assert.equal(await client.query(payload), null);
  assert.equal(await delayed, null);
  late({ state: 'ready', text: 'stale' });
  assert.equal(await client.query(payload), null);
  assert.deepEqual([client.stats().failed, client.stats().busy, children.length], [1, 1, 1]);
});

test('版本不符、序号错误、空结果或进程断开时退回单次脚本', async t => {
  for (const response of [{ v: 0 }, { id: 100 }, { text: '' }, { state: 'error' }, null]) {
    const { client } = mock(t, (msg, reply, child) => {
      if (!response) return child.emit('disconnect');
      reply({ state: 'ready', text: 'wrong', ...response });
    });
    assert.equal(await client.query(payload), null);
    assert.equal(client.stats().failed, 1);
  }
});

test('提交后断开不重复执行，闲置后释放子进程', async t => {
  const { client } = mock(t, (msg, reply, child) => {
    if (msg.op === 'commit') return child.emit('disconnect');
    echo(msg, reply);
  });
  assert.equal(await client.query(payload), 'ok');
  const second = mock(t, echo, { idleMs: 20 });
  await second.client.query(payload);
  await wait(60);
  assert.equal(second.client.stats().alive, false);
});

test('依赖变更后换进程。处理中途改版时不确认旧回答', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-client-source-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const hooksDir = path.join(dir, 'hooks');
  const file = path.join(dir, 'helper.mjs');
  fs.mkdirSync(hooksDir);
  fs.writeFileSync(path.join(hooksDir, 'user-prompt.mjs'), "import './indirect.mjs';");
  fs.writeFileSync(path.join(hooksDir, 'indirect.mjs'), "export { x } from '../helper.mjs';");
  fs.writeFileSync(file, 'export const x = 0;');
  let change = false, committed = 0;
  const { client, children } = mock(t, (msg, reply) => {
    if (msg.op === 'prompt' && change) fs.appendFileSync(file, '\n');
    if (msg.op === 'commit') committed++;
    echo(msg, reply);
  }, { hooksDir });
  assert.equal(await client.query(payload), 'ok');
  fs.appendFileSync(file, '\n');
  assert.equal(await client.query(payload), 'ok');
  assert.equal(children.length, 2);
  assert(children[0].killed);
  change = true;
  assert.equal(await client.query(payload), null);
  assert.equal(committed, 2);
  assert(children[1].killed);
});
