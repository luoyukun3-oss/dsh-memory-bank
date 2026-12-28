// 在独立进程里跑，固定计分时间，交错排列方法，屏蔽不同查询本身的耗时差异。
import assert from 'node:assert/strict';
import { recall, search } from '../search.mjs';
import { buildSearchContext } from '../search-context.mjs';
import { finishRecall } from '../search-recall.mjs';
import { questions } from './cases.mjs';
import { recallOnce } from '../search-once.mjs';
import { openSession } from './session.mjs';
import { rustBackend } from './rust-worker.mjs';
import { fingerprint, digest, hookOptions } from './evaluate.mjs';

export function quantiles(arr) {
  const a = [...arr].sort((x, y) => x - y);
  const n = a.length;
  const round = x => Number(x.toFixed(3));
  return { n, median: round((a[(n - 1) >> 1] + a[n >> 1]) / 2), p95: round(a[Math.ceil(n * 0.95) - 1]) };
}

export async function benchmark(dir, { rust, original, rounds = 3, now = Date.now() } = {}) {
  if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 50) throw new RangeError('rounds');
  const inputs = fingerprint(dir);
  const js = openSession(dir);
  const native = rust && openSession(dir, { backend: rustBackend(rust, { verify: false }) });
  const pre = buildSearchContext(dir);
  const methods = {
    ...(original ? { original } : {}),
    scan: q => recall(dir, q, hookOptions),
    once: q => recallOnce(dir, q, hookOptions),
    preloaded: q => finishRecall(dir, q, search(dir, q, 12, pre), hookOptions),
    indexed: q => js.recall(q, hookOptions),
    ...(rust ? { rust: q => native.recall(q, hookOptions) } : {}),
  };
  const names = Object.keys(methods);
  const ids = questions.map(({ query }, i) => query.length >= 4 ? i : -1).filter(i => i !== -1);
  const rows = [], expected = new Map(), warmup = {};
  const clock = Date.now;
  Date.now = () => now;
  try {
    async function measure(key, i) {
      const start = performance.now();
      const result = await methods[key](questions[i].query, hookOptions);
      const ms = performance.now() - start;
      const hash = digest(JSON.stringify(result));
      if (!expected.has(i)) expected.set(i, hash);
      assert.equal(hash, expected.get(i), key + ' 输出不一致，样本 ' + (i + 1));
      return Number(ms.toFixed(4));
    }
    for (const key of names) warmup[key] = await measure(key, ids[0]);
    for (let r = 0; r < rounds; r++) {
      const order = r % 2 === 0 ? ids : [...ids].reverse();
      for (const [j, i] of order.entries()) {
        const times = {};
        for (let a = 0; a < names.length; a++) {
          const key = names[(j + r + a) % names.length];
          times[key] = await measure(key, i);
        }
        rows.push({ round: r + 1, id: i + 1, ...times });
      }
    }
    assert.deepEqual(fingerprint(dir), inputs, '输入已改变');
    const stats = { js: js.stats(), rust: native?.stats() };
    if (native) assert.equal(stats.rust.fallbacks, 0, '实测发生回退，不能算作 Rust 成绩');
    const summary = Object.fromEntries(names.map(k => [k, quantiles(rows.map(r => r[k]))]));
    return { version: 1, now, fingerprint: inputs, unique: ids.length, rounds, stats, warmup, summary, rows };
  } finally {
    Date.now = clock;
    await js.close();
    await native?.close();
  }
}
