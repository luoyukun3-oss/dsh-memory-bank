// 独立进程端到端首查。计入 Node 启动和退出，Rust 模式也计入匹配进程启停。
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { digest, fingerprint, hookOptions } from './evaluate.mjs';
import { quantiles } from './benchmark.mjs';
import { questions } from './cases.mjs';

const here = fileURLToPath(import.meta.url);
async function once(dir, mode, id, when, rust) {
  Date.now = () => Number(when);
  const q = questions[Number(id)].query;
  if (mode === 'once') {
    const { recallOnce } = await import('../search-once.mjs');
    return recallOnce(dir, q, hookOptions);
  }
  if (mode === 'scan') {
    const { recall } = await import('../search.mjs');
    return recall(dir, q, hookOptions);
  }
  const { openSession } = await import('./session.mjs');
  const { rustBackend } = await import('./rust-worker.mjs');
  const runner = openSession(dir, { backend: mode === 'rust' ? rustBackend(rust) : null });
  try {
    const output = await runner.recall(q, hookOptions);
    assert.equal(runner.stats().fallbacks, 0);
    return output;
  } finally { await runner.close(); }
}

export function coldStart(dir, { rust, now = Date.now(), samples = 12 } = {}) {
  const before = fingerprint(dir);
  const names = ['scan', 'once', 'indexed', ...(rust ? ['rust'] : [])];
  const ids = questions.flatMap(({ query }, i) => query.trim().length >= 4 ? [i] : []);
  if (!Number.isInteger(samples) || samples < 1 || samples > ids.length) throw new Error('首查样本量无效');
  const rows = [];
  for (let j = 0; j < samples; j++) {
    const id = ids[Math.floor(j * ids.length / samples)];
    const row = { id: id + 1 };
    let expected;
    for (let k = 0; k < names.length; k++) {
      const name = names[(j + k) % names.length];
      const start = performance.now();
      const proc = spawnSync(process.execPath, [here, dir, name, String(id), String(now), rust || ''],
        { windowsHide: true, encoding: 'utf8', timeout: 30000 });
      row[name] = Number((performance.now() - start).toFixed(3));
      if (proc.status !== 0) throw proc.error || new Error(proc.stderr);
      assert(/^[0-9a-f]{64}$/.test(proc.stdout.trim()));
      expected ??= proc.stdout;
      assert.equal(expected, proc.stdout);
    }
    rows.push(row);
  }
  assert.deepEqual(fingerprint(dir), before);
  return { now, fingerprint: before, rows,
    summary: Object.fromEntries(names.map(key => [key, quantiles(rows.map(row => row[key]))])) };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  console.log(digest(JSON.stringify(await once(...process.argv.slice(2)))));
}
