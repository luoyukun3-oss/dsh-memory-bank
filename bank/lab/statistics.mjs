// 一个数值入口同时支持 Rscript 和外部 WebR 适配器，R 不接触真实库。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { confusion } from './evaluate.mjs';
import { SAFE } from '../hook-threshold.mjs';

const code = file => fs.readFileSync(new URL(file, import.meta.url), 'utf8');
const vector = values => {
  if (!values.length) return 'numeric(0)';
  if (!values.every(Number.isFinite)) throw new TypeError('R 仅接收有限数值');
  // 限制 Rscript 标准输入的单行长度。数值向量可以跨行。
  const blocks = [];
  for (let i = 0; i < values.length; i += 60) blocks.push(values.slice(i, i + 60).join(','));
  return 'c(' + blocks.join(',\n') + ')';
};
const frame = (items, fields) => 'data.frame(' +
  fields.map(k => k + '=' + vector(items.map(r => r[k]))).join(',') + ')';
const matrix = (xs, size) => {
  assert.equal(xs.length % size, 0);
  return Array.from({ length: xs.length / size }, (_, i) => xs.slice(i * size, (i + 1) * size));
};

export function buildProgram(evaluation, benchmark, graph) {
  const data = evaluation.rows.map(row => ({ ...row, copies: row.copies ?? 0 }));
  const commands = [
    'out <- character(0)',
    'emit <- function(key, x) { stopifnot(all(is.finite(x))); out <<- c(out, paste(c(key, sprintf("%.17g", x)), collapse=",")) }',
    'rows <- ' + frame(data, ['id', 'label', 'split', 'eligible', 'score', 'copies']),
    'current <- ' + vector([evaluation.threshold]),
  ];
  if (evaluation.intent) {
    const intent = evaluation.intent;
    assert.deepEqual(intent.fingerprint, evaluation.fingerprint);
    assert.equal(intent.threshold, evaluation.threshold);
    assert.equal(intent.now, evaluation.when);
    commands.push('intent <- ' + frame(intent.rows, [
      'label', 'split', 'eligible', 'allowed', 'strong', 'near', 'cue', 'copies',
    ]));
  }
  if (benchmark?.stats?.rust) {
    assert.deepEqual(benchmark.fingerprint, evaluation.fingerprint);
    assert.equal(benchmark.stats.rust.fallbacks, 0);
    commands.push('bench <- ' + frame(benchmark.rows, ['id', 'indexed', 'rust']));
  }
  commands.push(code('quality.R'));
  if (graph) {
    assert.equal(graph.input, evaluation.fingerprint[0]);
    commands.push('nodes <- ' + frame(graph.nodes, ['id', 'group', 'degree', 'weight', 'coverage']),
      'links <- ' + frame(graph.links, ['a', 'b', 'n']), code('graph.R'));
  }
  commands.push('result <- paste(out, collapse="\\n")');
  return commands.join('\n') + '\n';
}

export function nativeR(program, executable = 'Rscript') {
  const job = spawnSync(executable, ['--vanilla', '-'], {
    input: program + 'cat(R.version.string, result, sep="\\n")\n',
    timeout: 120000, windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  if (job.error) throw job.error;
  if (job.status !== 0) throw new Error(job.stderr || 'Rscript 执行错误');
  const [version, ...lines] = job.stdout.trim().split(/\r?\n/);
  return { version, output: lines.join('\n') };
}

export function summarize({ version, output }, evaluation) {
  const values = {};
  for (const line of output.trim().split(/\r?\n/)) {
    const [key, ...nums] = line.split(',');
    assert(/^[a-zA-Z]+$/.test(key) && !Object.hasOwn(values, key));
    values[key] = nums.map(Number);
    assert(values[key].every(Number.isFinite));
  }
  const { rows, threshold } = evaluation;
  const [chosen] = values.chosen;
  for (const [i, key] of ['training', 'validation'].entries()) {
    const group = rows.filter(r => r.split === i);
    const ref = [threshold, chosen].flatMap(t => Object.values(confusion(group, t)));
    assert.deepEqual(values[key], ref, key);
  }
  if (evaluation.intent) {
    const fields = ['positive', 'before', 'after', 'blocked', 'negative', 'falseBefore', 'falseAfter',
      'nearBefore', 'nearAfter', 'cue', 'anyBefore', 'anyAfter', 'copies'];
    const expected = evaluation.intent.groups.flatMap(group => fields.map(key => group[key]));
    assert.deepEqual(values.gates, expected, 'R 与 Node 的意图统计不一致');
  }
  const negatives = rows.filter(r => r.split === 0 && !r.label);
  const floor = Math.max(...negatives.map(r => r.score));
  const margin = score => floor ? score / floor : null;
  const eligible = chosen >= SAFE.MIN_MARGIN * floor &&
    values.training[5] >= values.training[4] * SAFE.MIN_RELATED_FIRED_RATIO;
  return { version, threshold, chosen, gates: values.gates ? matrix(values.gates, 13) : [],
    margin: margin(threshold), candidateMargin: margin(chosen),
    guard: SAFE.MIN_MARGIN, eligible, training: matrix(values.training, 4),
    validation: matrix(values.validation, 4), withoutCopies: values.withoutCopies,
    lengthGate: values.lengthGate, grid: matrix(values.grid, 5), decay: matrix(values.decay, 3),
    importance: matrix(values.importance, 3), paired: values.paired ?? null,
    clusters: values.clusters ? matrix(values.clusters, 3) : [],
    anomalies: values.anomalies || [], crossing: values.crossing || [] };
}
