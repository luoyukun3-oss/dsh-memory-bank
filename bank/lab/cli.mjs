// 本地实验入口。无监听端口、无后台服务、无自动部署。
import path from 'node:path';
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline';
import { openSession } from './session.mjs';
import { rustBackend } from './rust-worker.mjs';
import { locate } from './review.mjs';

const options = Object.fromEntries(['dir', 'out', 'rust', 'webr', 'rscript', 'rounds', 'samples', 'map']
  .map(key => [key, { type: 'string' }]));
const { values, positionals: [cmd, ...ids] } = parseArgs({ options, allowPositionals: true });
const help = [
  'node bank/lab/cli.mjs check --dir <仓库目录> [--rust <程序>]',
  'node bank/lab/cli.mjs journal-check --dir <仓库目录>',
  'node bank/lab/cli.mjs serve --dir <仓库目录> [--rust <程序>]',
  'node bank/lab/cli.mjs report --dir <仓库目录> --out <新目录> [--rust <程序>] [--webr <安装目录> | --rscript <程序>]',
  'node bank/lab/cli.mjs review --dir <仓库目录> --map <review-map.json> <序号...>',
].join('\n');
const print = data => console.log(JSON.stringify(data));

async function serve(dir, rust) {
  const backend = rust ? rustBackend(rust, { verify: true }) : null;
  const session = openSession(dir, { backend });
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      try {
        const request = JSON.parse(line);
        if (request?.stats === true) { print(session.stats()); continue; }
        const { query, k = 4, budget = 1100 } = request;
        if (typeof query !== 'string' || !Number.isInteger(k) || k < 1 || k > 100 ||
            !Number.isInteger(budget) || budget < 1 || budget > 50000) throw new Error();
        const { hits, text } = await session.recall(query, { k, budget });
        print({ text, hits: hits.map(({ id, score, rank, historyOnly }) => ({ id, score, rank, historyOnly })) });
      } catch { print({ error: '查询失败，请核对输入和索引' }); }
    }
  } finally { lines.close(); await session.close(); }
}

async function main() {
  if (!cmd || cmd === 'help') return console.log(help);
  if (!values.dir) throw new Error(help);
  const dir = fs.realpathSync(values.dir);
  const rust = values.rust ? path.resolve(values.rust) : undefined;
  if (cmd === 'journal-check') {
    const { planJournalIds } = await import('./journal-ids.mjs');
    const { cwd } = JSON.parse(fs.readFileSync(path.join(dir, 'bank.json'), 'utf8'));
    if (!cwd || !path.isAbsolute(cwd)) throw new Error('仓库缺少工作目录');
    return print(planJournalIds(dir, { cwd }));
  }
  if (cmd === 'serve') return serve(dir, rust);
  if (cmd === 'review' && values.map && ids.length && ids.every(id => /^[1-9]\d*$/.test(id))) {
    return print(locate(dir, JSON.parse(fs.readFileSync(values.map, 'utf8')), ids.map(Number)));
  }
  const { report, check } = await import('./pipeline.mjs');
  if (cmd === 'check') {
    const { evaluation, stats } = await check(dir, { rust });
    const { splits, pages, documents, threshold, hashes } = evaluation;
    return print({ splits, pages, documents, threshold, compared: hashes.length, stats });
  }
  if (cmd === 'report' && values.out && !(values.webr && values.rscript)) {
    return print(await report(dir, values.out, { rust, webr: values.webr, rscript: values.rscript,
      rounds: Number(values.rounds ?? 3), samples: Number(values.samples ?? 12) }));
  }
  throw new Error(help);
}

main().catch(err => { console.error(err.message); process.exitCode = 1; });
