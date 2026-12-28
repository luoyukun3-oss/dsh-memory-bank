import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { evaluateIntent } from './intent.mjs';
import { recallOnce } from '../search-once.mjs';
import { evaluate, files, fingerprint, digest } from './evaluate.mjs';
import { openSession } from './session.mjs';
import { rustBackend } from './rust-worker.mjs';
import { inspectGraph } from './graph.mjs';
import { makeReviewMap } from './review.mjs';
import { benchmark } from './benchmark.mjs';
import { coldStart } from './cold.mjs';
import { buildProgram, nativeR, summarize } from './statistics.mjs';
import { dashboard } from './dashboard.mjs';

export async function check(dir, { rust, now = Date.now() } = {}) {
  const saved = Date.now;
  Date.now = () => now;
  try {
    const evaluation = await evaluate(dir);
    const single = await evaluate(dir, (q, opts) => recallOnce(dir, q, opts));
    assert.deepEqual(single, evaluation, '单次查询一致性检查失败');
    const stats = { single: { compared: single.hashes.length } };
    for (const mode of rust ? ['indexed', 'rust'] : ['indexed']) {
      const backend = mode === 'rust' ? rustBackend(rust, { verify: true }) : null;
      const session = openSession(dir, { backend });
      try {
        const result = await evaluate(dir, session.recall);
        assert.deepEqual(result, evaluation, mode + ' 一致性检查失败');
        stats[mode] = session.stats();
        assert.equal(stats[mode].fallbacks, 0, '发生回退，不能算作 Rust 通过');
      } finally { await session.close(); }
    }
    return { evaluation, stats };
  } finally { Date.now = saved; }
}

function snapshot(source, dir) {
  const added = [];
  const dispose = () => {
    for (const file of added) fs.unlinkSync(file);
    fs.rmdirSync(path.join(dir, 'pages'));
    fs.rmdirSync(dir);
  };
  fs.mkdirSync(path.join(dir, 'pages'), { recursive: true });
  try {
    for (const name of [...files, 'dream-discarded.json']) {
      const src = path.join(source, name), dst = path.join(dir, name);
      try {
        fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
        added.push(dst);
      } catch (err) { if (name === 'index.json' || err.code !== 'ENOENT') throw err; }
    }
    assert.deepEqual(fingerprint(source), fingerprint(dir), '复制时输入发生变化，请重试');
    const discarded = base => {
      const file = path.join(base, 'dream-discarded.json');
      return fs.existsSync(file) ? digest(fs.readFileSync(file)) : null;
    };
    assert.equal(discarded(source), discarded(dir), '复制时已否决关联发生变化');
    return dispose;
  } catch (err) { dispose(); throw err; }
}

export async function report(source, out, opts) {
  const root = fs.realpathSync(source);
  const target = path.resolve(out);
  const rel = path.relative(root, path.join(fs.realpathSync(path.dirname(target)), path.basename(target)));
  if (!(rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel))) {
    throw new Error('报告目录必须位于源库之外');
  }
  fs.mkdirSync(target);
  const save = (file, value) => fs.writeFileSync(path.join(target, file),
    typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  const dir = fs.mkdtempSync(path.join(target, '.input-'));
  const dispose = snapshot(root, dir);
  const now = Date.now();
  let evaluation, graph, timing, cold;
  try {
    const checked = await check(dir, { ...opts, now });
    evaluation = checked.evaluation;
    evaluation.intent = await evaluateIntent(dir, now);
    assert.deepEqual(evaluation.intent.fingerprint, evaluation.fingerprint);
    save('evaluation.json', evaluation);
    save('checks.json', checked.stats);
    graph = inspectGraph(dir, now);
    save('graph.json', graph);
    save('review-map.json', makeReviewMap(dir, graph, root));
    timing = await benchmark(dir, { ...opts, now });
    save('benchmark.json', timing);
    cold = coldStart(dir, { ...opts, now });
    save('cold.json', cold);
  } finally { dispose(); }

  const program = buildProgram(evaluation, timing, graph);
  const raw = opts.webr
    ? await (await import('../../tools/bank-webr.mjs')).webR(program, opts.webr)
    : nativeR(program, opts.rscript);
  const analysis = summarize(raw, evaluation);
  save('analysis.json', analysis);
  save('health.html', dashboard({ evaluation, analysis, graph, benchmark: timing, cold }));
  return { report: path.join(target, 'health.html'), pages: evaluation.pages, timings: timing.summary };
}
