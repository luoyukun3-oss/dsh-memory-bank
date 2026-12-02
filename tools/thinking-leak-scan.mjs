#!/usr/bin/env node
// ============================================================================
// thinking-leak-scan —— 扫会话日志里「思考被写进正文」的泄漏
//
// 背景（2026-12-02）：模型偶尔不走 reasoning 通道，把整段思考连同
//   <thought> / <thinking> 标签一起塞进正文 text 块。界面上看起来就是
//   一大段重复的思考。两种标签都见过，所以两个都要查。
//
// 用法：
//   node thinking-leak-scan.mjs            # 扫全部会话，只列有命中的
//   node thinking-leak-scan.mjs --all      # 连没命中的会话也列（统计用）
//   node thinking-leak-scan.mjs --file <path>
//
// 判据（区别「真泄漏」与「引用讨论」）：
//   · text 块里出现标签，且标签前一个字符是反引号 `  -> 引用讨论，不算
//   · 其余一律算泄漏（包括我在正文里手写标签字面解释它）
//   样本里还会标出该条是否同时带有 reasoning 块（= 思考重复输出）
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';
import { readRecords } from '../bank/core-transcript.mjs';

const OPEN_THOUGHT = '<' + 'thought' + '>';
const CLOSE_THOUGHT = '</' + 'thought' + '>';
const OPEN_THINK = '<' + 'thinking' + '>';
const CLOSE_THINK = '</' + 'thinking' + '>';
const TAGS = [OPEN_THOUGHT, CLOSE_THOUGHT, OPEN_THINK, CLOSE_THINK];

const args = process.argv.slice(2);
const optFile = args.includes('--file') ? args[args.indexOf('--file') + 1] : '';
const showAll = args.includes('--all');

function sessionsRoot() {
  const home = process.env.USERPROFILE || 'C:\\Users\\admin';
  return path.join(home, '.dsh', 'sessions');
}

function collect(dir) {
  const out = [];
  const walk = (d) => {
    let es = [];
    try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.jsonl.zstd')) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** 返回 { leaks, quoted, samples } */
function scanFile(file) {
  const recs = readRecords(file);
  let leaks = 0, quoted = 0;
  const samples = [];
  recs.forEach((r, i) => {
    if ((r.type || r.kind) !== 'assistant/message') return;
    const content = r.data?.message?.content || [];
    const hasReasoning = content.some((c) => c && c.type === 'reasoning');
    for (const c of content) {
      if (!c || c.type !== 'text' || typeof c.text !== 'string') continue;
      const t = c.text;
      for (const tag of TAGS) {
        let p = t.indexOf(tag);
        while (p !== -1) {
          const isQuoted = t.slice(Math.max(0, p - 1), p) === '`';
          if (isQuoted) quoted++;
          else {
            leaks++;
            if (samples.length < 3) {
              samples.push({ i, hasReasoning, at: p, head: t.slice(0, 90) });
            }
          }
          p = t.indexOf(tag, p + 1);
        }
      }
    }
  });
  return { leaks, quoted, samples, total: recs.length };
}

const files = optFile ? [optFile] : collect(sessionsRoot());
console.log('扫描 ' + files.length + ' 个会话日志...\n');

const rows = [];
for (const f of files) {
  let res;
  try { res = scanFile(f); } catch { continue; }
  if (!res.leaks && !showAll) continue;
  rows.push({
    session: path.basename(path.dirname(f)).slice(0, 34),
    mtime: fs.statSync(f).mtime,
    ...res,
  });
}

rows.sort((a, b) => b.leaks - a.leaks || b.mtime - a.mtime);
let sumLeak = 0, sumQuoted = 0, hitSessions = 0;
for (const r of rows) {
  if (r.leaks) hitSessions++;
  sumLeak += r.leaks;
  sumQuoted += r.quoted;
}
console.log('会话'.padEnd(36) + '泄漏  引用  记录数');
console.log('-'.repeat(62));
for (const r of rows.slice(0, 30)) {
  console.log(r.session.padEnd(36) + String(r.leaks).padStart(4) + String(r.quoted).padStart(6) + String(r.total).padStart(8));
}
console.log('-'.repeat(62));
console.log('有泄漏的会话 ' + hitSessions + ' 个 / 扫描 ' + files.length + ' 个');
console.log('泄漏总数 ' + sumLeak + ' 处，引用讨论 ' + sumQuoted + ' 处');

const worst = rows[0];
if (worst && worst.samples.length) {
  console.log('\n最严重会话 ' + worst.session + ' 的样本：');
  for (const s of worst.samples) {
    console.log('  #' + s.i + ' 有reasoning=' + s.hasReasoning + ' 标签位置=' + s.at);
    console.log('     ' + JSON.stringify(s.head));
  }
}
