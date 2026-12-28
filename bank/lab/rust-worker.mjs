import { spawn } from 'node:child_process';
import path from 'node:path';

const protocol = 1;
const failure = code => Object.assign(new Error(code), { code });

// 单请求串行通道。失败时一定销毁进程，迟到回复不能占用下一个请求的序号。
function channel(exe, args) {
  if (!path.isAbsolute(exe)) throw failure('ABSOLUTE_PATH_REQUIRED');
  const child = spawn(exe, args, {
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, shell: false,
  });
  let pending, fault, sequence = 0;
  const closed = new Promise(resolve => child.once('close', resolve));
  function stop(err) {
    fault ??= err;
    pending?.reject(fault);
    pending = null;
    child.stdin.destroy();
    if (child.exitCode === null && !child.killed) child.kill();
  }
  child.once('error', stop);
  child.stdin.on('error', stop);
  child.stdout.on('error', stop);
  child.once('close', () => stop(failure('WORKER_EXIT')));
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    if (!pending) return stop(failure('UNEXPECTED_DATA'));
    pending.buffer += chunk;
    const { buffer, limit, id, slot } = pending;
    if (buffer.length > limit) return stop(failure('RESPONSE_SIZE'));
    if (!buffer.includes('\n')) return;
    let answer;
    try { answer = JSON.parse(buffer); }
    catch { return stop(failure('INVALID_JSON')); }
    if (answer?.v !== protocol || answer.id !== id || answer.slot !== slot) {
      return stop(failure('PROTOCOL_MISMATCH'));
    }
    pending.resolve(answer.result);
    pending = null;
  });
  async function send(message, timeout, limit) {
    if (fault) throw fault;
    if (pending) throw failure('WORKER_BUSY');
    const id = ++sequence;
    const data = JSON.stringify({ v: protocol, id, ...message }) + '\n';
    const timer = setTimeout(() => stop(failure('WORKER_TIMEOUT')), timeout);
    try {
      return await new Promise((resolve, reject) => {
        pending = { resolve, reject, limit, id, slot: message.slot, buffer: '' };
        child.stdin.write(data);
      });
    } finally { clearTimeout(timer); }
  }
  return { send, async close() { stop(failure('CLOSED')); await closed; } };
}

function encode(table) {
  const dict = new Map();
  let max = 1;
  const docs = table.docs.map(doc => {
    const tokens = doc.tokens || [];
    max = Math.max(max, tokens.length);
    return tokens.map(token => {
      if (!dict.has(token)) dict.set(token, dict.size);
      return dict.get(token);
    });
  });
  const factors = Array.from({ length: max + 1 }, (_, i) => i ? 1 + Math.log(i) : 0);
  return { docs, factors, dict };
}

function validate(rows, { table, qt }) {
  let last = -1;
  if (!Array.isArray(rows) || rows.length > table.N) throw failure('INVALID_ROWS');
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 3) throw failure('INVALID_ROW');
    const [pos, score, covered] = row;
    if (!Number.isSafeInteger(pos) || pos <= last || pos >= table.N ||
        !Number.isFinite(score) || score <= 0 ||
        !Number.isSafeInteger(covered) || covered < 0 || covered > qt.length) throw failure('INVALID_ROW');
    last = pos;
  }
}

// Rust 只收到本表的数字编号、权重和扩展标志。每张表独立编码，没有明文、路径或持久索引。
export function rustBackend(exe, { args = [], timeout = 1500, startup = 8000,
  verify = false, cooldown = 30000 } = {}) {
  let worker, slots = [], resumeAt = 0;
  async function reset() {
    const old = worker;
    worker = null;
    slots = [];
    await old?.close();
  }

  async function match(plan) {
    const { table, qt, ext, wantMeta } = plan;
    const slot = Number(wantMeta);
    worker ??= channel(exe, args);
    if (slots[slot]?.table !== table) {
      const { docs, factors, dict } = encode(table);
      const sizes = await worker.send({ slot, op: 'init', docs, factors }, startup, 256);
      if (sizes?.[0] !== table.N || sizes?.[1] !== table.df.size) throw failure('INDEX_MISMATCH');
      slots[slot] = { table, dict };
    }
    const { dict } = slots[slot];
    const terms = [];
    for (const [i, token] of qt.concat(ext).entries()) {
      if (!dict.has(token)) continue;
      const expand = i >= qt.length;
      const weight = (expand ? 0.45 : 1) * Math.log(1 + table.N / table.df.get(token));
      terms.push([dict.get(token), weight, expand]);
    }
    const rows = await worker.send({ slot, op: 'match', terms }, timeout, 256 + table.N * 64);
    validate(rows, plan);
    if (verify && JSON.stringify(rows) !== JSON.stringify(table.lookup(plan))) throw failure('PARITY');
    return rows;
  }

  return {
    reset,
    async lookup(plan) {
      if (performance.now() < resumeAt) throw failure('COOLDOWN');
      try { return await match(plan); }
      catch (err) { resumeAt = performance.now() + cooldown; throw err; }
    },
  };
}
