#!/usr/bin/env node
/**
 * 注入采纳台账（inject-ledger）—— 离线扫会话日志，统计「注入到底有没有被采纳」（2026-11-23 建）
 *
 * ============================================================================
 * ■ 为什么要这个工具
 *   这个系统每轮往上下文里塞【联想触发】/【工具注入】/【往事注入】提示块，但**没有台账**：
 *   哪条注入之后真的做了对应动作、哪条纯属噪音，全靠印象 ⇒ 调词表 / 调预算就是在瞎调。
 *   本工具把「注入 → 后 3 步工具调用」的对应关系一条条数出来，产出采纳率表。
 *
 * ■ 口径（关键，别改着玩 —— 改了数字就不能跨天比）
 *   ① **注入块** = 会话日志 `user/message` 正文里，**以渲染器原样格式开头的那一行**：
 *        `（联想触发 · 看到「…」）`      ← bank/cue-render.mjs formatCueNote 的头行
 *        `**工具注入**：你刚提到「…」`   ← bank/tool-cues.mjs renderCues 的头行
 *        `**往事注入**：你刚提到「…」`   ← 同上
 *      之所以不做「含『联想触发』就算」的字面匹配：**实测会假阳性** —— 开场注入的
 *      【全局偏好】正文里就有「触发联想时只说一句」这句（2026-11-23 用探针在
 *      session-57e732be 上验证过），字面匹配会把整个 7.5KB 偏好块当成一条注入。
 *      也顺带挡掉用户自己写的 prompt（如给子代理的任务书里 `- 【工具注入】提到…` 那种说明行）。
 *   ② **步** = 一条 `type === 'assistant/message'`；工具调用取 `data.message.content` 里
 *      `type === 'tool-call'` 的 `name + " " + arguments`（arguments 是 JSON **字符串**）。
 *   ③ **采纳** = 该注入之后 **3 步内**任意工具调用的 `name+arguments` 里，出现该注入的
 *      **锚点**（见下）。窗口不足（会话在该注入后剩 <3 步）就按剩下的算；剩 0 步 ⇒ 不可判定。
 *   ④ **锚点** = 注入正文里能指示「动作」的**具体标识符**：带扩展名的文件名（`degenerate-scan.mjs`）、
 *      带斜杠的路径（`bank/slope-detect.mjs`、`E:\7-Zip\7z.exe`）、带 `-`/`_` 的长词
 *      （`frag-detect`、`EMPTY_RESPONSE`）、驼峰长词（`quickCue`）。
 *      **泛词一律不算锚点**（`node`、`pwsh`、`E:\2`、`_dsh_memory`、`cli.mjs`… —— 这些几乎每条命令都带，
 *      拿它们判定等于把采纳率钉在 100%）。⇒ 见 STOP 表。
 *   ⑤ **无锚点的注入不计入分母**（工具注入只有中文说明时就会这样），单独计数报出来，
 *      免得「判不了」被悄悄算成「没采纳」。
 *   ⑥ 一条注入带多个触发词时（联想触发常见），每个词各记一次出现；**采纳跟着整块走**
 *      （块被采纳 ⇒ 该块的每个词都记采纳）—— 这是本工具的**已知偏差**，因为渲染时
 *      正文只给 p 最高的那条，拆不出「哪个词促成的」。要看块级真相就加 `--detail`。
 *
 * ■ 用法
 *   node _dsh_memory/tools/inject-ledger.mjs                     # 全库（实测 224 会话 / 2686 块 / 约 21 秒）
 *   node _dsh_memory/tools/inject-ledger.mjs --since 2026-11-01  # 只看该日期之后的注入（本地时区 +08:00）
 *   node _dsh_memory/tools/inject-ledger.mjs --limit 5           # 只扫最近 5 个会话（先跑小的看口径）
 *   node _dsh_memory/tools/inject-ledger.mjs --session 9b3ffab3  # 只扫目录名含该串的会话（单会话调试）
 *   node _dsh_memory/tools/inject-ledger.mjs --min 1             # 触发词行不折叠（默认只列 ≥2 次的）
 *   node _dsh_memory/tools/inject-ledger.mjs --detail            # 附每条注入的判定明细
 *   node _dsh_memory/tools/inject-ledger.mjs --out x.md          # 另存 markdown（默认只打 stdout）
 *
 * ⚠️ 会话日志是**多帧 zstd**：必须用 bank 的 `decompressAll`（普通解压只拿到 1 行）。
 *    这里直接 import bank.mjs 的导出，而不是自己再抄一份 —— 同族教训见 degenerate-scan.mjs 头注释。
 * ============================================================================
 */
import fs from 'node:fs';
import path from 'node:path';
import { decompressAll } from '../bank/bank.mjs';
import { transcriptHomes } from '../bank/core-transcript.mjs';

// ---------------------------------------------------------------- 参数
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const val = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt;
};
const SINCE = val('since', null);
const LIMIT = Number(val('limit', 0)) || 0;
const MIN = Number(val('min', 2)) || 0;    // 触发词行最少出现几次才上表（n=1 的行噪声太大，默认折叠）
const SESSION = val('session', null);      // 只扫目录名含该串的会话（调试单个会话用）
const DETAIL = flag('detail');
/** `--explain` 打开判定审计：每条采样的注入后面附「命中锚点在窗口正文里的上下文」，
 *  让人能一眼看出「这是真的照做了」还是「词凑巧撞上了」。 */
const EXPLAIN = flag('explain');
const EXPLAIN_CTX = flag('explain') ? 90 : 0;
const OUT = val('out', null);
const WINDOW = 3;           // 判定窗口：注入之后看几步
const MAX_BLOCK = 900;      // 单块最多取多少字（防「边界没认出来」时把后文全吃进锚点）

/** 注入头行：三种渲染器格式共用一条正则（必须有 `：/·/·` 跟在标记后面，
 *  这才排得掉正文里「【工具注入】提到…」这种说明句）。 */
const HEAD_RE = /^\s*(?:[-*>]\s*)?[（(【]?\s*\*{0,2}(联想触发|工具注入|往事注入)\*{0,2}\s*[】)）]?\s*[：:·・]/;

// ---------------------------------------------------------------- 锚点：停用词
/** 环境通用 / 泛词：出现在几乎每条命令里，拿它当锚点＝把采纳率钉到 100%。 */
const STOP = new Set([
  // 壳与解释器
  'node', 'nodejs', 'pwsh', 'powershell', 'python', 'python3', 'cmd', 'bash', 'shell', 'exe', 'msi',
  // 本仓库固定路径/文件名（几乎每条命令都带）
  'e:/2', 'e:/2/_dsh_memory', '_dsh_memory', 'dsh', 'harness', 'cli.mjs', 'bank.mjs', 'core.mjs',
  'config-keys', 'package.json', 'settings.yaml', 'pnpm-lock', 'readme.md', 'agents.md',
  // 本仓库到处都有的结构词
  'assistant/message', 'tool/result', 'tool/call', 'tool-call', 'user/message', 'step/start', 'step/end',
  'turn/start', 'turn/end', 'assistant/attempt', 'llm/retry', 'jsonl', 'zstd', 'json', 'utf-8', 'utf8',
  // PowerShell 常用 cmdlet / 参数
  'select-object', 'get-childitem', 'get-content', 'format-table', 'out-file', 'write-host',
  'convertto-json', 'sort-object', 'where-object', 'invoke-webrequest', 'remove-item', 'copy-item',
  'select-first', 'select-string', 'measure-object', 'foreach-object', 'get-process',
  // 泛英文词
  'console.log', 'function', 'return', 'string', 'number', 'boolean', 'object', 'array', 'value',
  'usage', 'output', 'input', 'tokens', 'provider', 'content', 'source', 'message', 'server',
  'compare', 'windows', 'powershell.exe', 'false', 'true', 'null', 'undefined', 'async', 'await',
  'import', 'export', 'const', 'length', 'query', 'search', 'filter', 'error', 'warning',
]);

const norm = (s) => String(s).toLowerCase().replace(/\\/g, '/');

/** 从一段正文里抽锚点（具体的、能指示动作的标识符）。 */
function anchorsOf(text) {
  const toks = new Set();
  const re = /[A-Za-z0-9][A-Za-z0-9_.\-\\/:]*/g;
  for (const m of String(text || '').matchAll(re)) {
    let t = m[0].replace(/[.:]+$/, '');            // 句末标点别混进来
    if (t.length < 5) continue;
    const low = norm(t);
    if (STOP.has(low)) continue;
    if (/^\d+$/.test(t)) continue;                 // 纯数字（行号、日期）
    // 「具体」判据：含 . _ - / : 任一个，或驼峰，或 >=8 位纯字母数字
    const specific = /[._\-/:]/.test(t) || /[a-z][A-Z]/.test(t) || t.length >= 8;
    if (!specific) continue;
    toks.add(t);
  }
  return [...toks];
}

// ---------------------------------------------------------------- 注入块切分
/** 一行是不是注入头 → 返回类型。 */
const headType = (line) => {
  const m = line.match(HEAD_RE);
  return m ? m[1] : null;
};

/** 把一条 user/message 的正文切成若干注入块。 */
function extractBlocks(text) {
  const lines = String(text || '').split(/\r?\n/);
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const type = headType(lines[i]);
    if (!type) continue;
    const body = [lines[i]];
    let chars = lines[i].length;
    for (let j = i + 1; j < lines.length; j++) {
      const L = lines[j];
      if (headType(L)) break;                                   // 下一条注入
      if (/<\/?system-reminder>/.test(L)) break;                // system-reminder 边界
      body.push(L);
      chars += L.length;
      // 渲染器的收尾行 —— 它属于本块，收下就停（后面是别的段落了）
      if (/自动带出|按词表自动递过来|这就是按词表/.test(L)) { i = j; break; }
      if (chars > MAX_BLOCK) break;
      // 兜底边界：空行之后的「【xxx】」若不是 cue 的页路牌（【页名.md｜…】），就当新段落
      if (!L.trim() && j + 1 < lines.length) {
        const nxt = lines[j + 1].trim();
        if (/^【/.test(nxt) && !/^【[^｜|]{1,24}\.(md|json|mjs)｜/.test(nxt)) { i = j; break; }
      }
    }
    blocks.push({ type, text: body.join('\n').trim() });
  }
  return blocks;
}

/** 从块里取触发词（联想触发可能多个）。 */
function triggersOf(block) {
  const head = block.text.split('\n')[0];
  const out = [];
  const re = block.type === '联想触发' ? /看到\s*[「『]([^」』]+)[」』]/g : /你刚提到\s*[「『]([^」』]+)[」』]/g;
  for (const m of head.matchAll(re)) out.push(m[1].trim());
  return [...new Set(out.filter(Boolean))];
}

/** 从块里取来源（页名 / 工具名 / 出处）。 */
function sourceOf(block) {
  if (block.type === '联想触发') {
    const m = /^【([^｜|】]+)[｜|]/m.exec(block.text);
    return m ? m[1].trim() : '-';
  }
  if (block.type === '工具注入') {
    const m = /本机有\s*([^，,。\n]+)/.exec(block.text);
    return m ? m[1].trim().slice(0, 40) : '-';
  }
  const m = /（出处：([^）\n]+)）/.exec(block.text) || /\(出处：([^)\n]+)\)/.exec(block.text);
  return m ? m[1].trim().slice(0, 60) : '-';
}

// ---------------------------------------------------------------- 扫单个会话
const localTime = (ms) => (ms ? new Date(ms + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) : '-');

function scanSession(file, label) {
  const text = decompressAll(fs.readFileSync(file)).toString('utf8');
  const recs = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { recs.push(JSON.parse(line)); } catch { /* 坏行跳过 */ }
  }
  const steps = [];       // 每条 assistant/message 的「工具调用文本」
  const raw = [];         // 每条注入：{ type, text, triggers, anchors, time, atStep, src }
  for (const r of recs) {
    if (r.type === 'assistant/message') {
      const content = r.data?.message?.content || [];
      const calls = content.filter((c) => c && c.type === 'tool-call');
      steps.push({
        turn: r.data?.turn, step: r.data?.step, time: r.time,
        names: calls.map((c) => c.name),
        text: calls.map((c) => `${c.name} ${c.arguments ?? ''}`).join('\n'),
      });
      continue;
    }
    if (r.type !== 'user/message') continue;
    const body = (r.data?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    if (!body || !/联想触发|工具注入|往事注入/.test(body)) continue;      // 快速筛
    for (const b of extractBlocks(body)) {
      raw.push({
        ...b,
        triggers: triggersOf(b),
        anchors: anchorsOf(b.text),
        src: sourceOf(b),
        source: r.data?.source?.kind || '?',
        time: r.time,
        atStep: steps.length,          // 之后从 steps[atStep] 开始看
      });
    }
  }
  // 判定
  for (const b of raw) {
    const win = steps.slice(b.atStep, b.atStep + WINDOW);
    b.window = win.length;
    b.winNames = win.flatMap((s) => s.names);
    const hayRaw = norm(win.map((s) => s.text).join('\n'));
    const hay = hayRaw;
    b.hit = null;
    if (b.anchors.length && win.length) {
      for (const a of b.anchors) {
        const idx = hay.indexOf(norm(a));
        if (idx >= 0) { b.hit = a; b.ctx = hayRaw.slice(Math.max(0, idx - EXPLAIN_CTX), idx + a.length + EXPLAIN_CTX); break; }
      }
    }
    // 基线对照：同样的锚点，落在**另一处**时间窗（确定性伪随机起点，避开真实窗口）
    if (b.anchors.length && steps.length > WINDOW) {
      let start = (b.atStep * 7 + 13) % Math.max(1, steps.length - WINDOW);
      if (Math.abs(start - b.atStep) < WINDOW + 2) start = (start + 17) % Math.max(1, steps.length - WINDOW);
      const chay = norm(steps.slice(start, start + WINDOW).map((s) => s.text).join('\n'));
      b.ctrlHit = b.anchors.find((a) => chay.includes(norm(a))) || null;
    } else {
      b.ctrlHit = null;
    }
  }
  const times = recs.map((r) => r.time).filter(Boolean);
  return { label, file, raw, steps: steps.length, t0: Math.min(...times), t1: Math.max(...times) };
}

// ---------------------------------------------------------------- 收集会话文件
const roots = transcriptHomes().map((h) => path.join(h, 'sessions')).filter((d) => fs.existsSync(d));
function walk(dir, acc = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }   // 目录被删/没权限就跳过，别整轮崩
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, acc);
    else if (e.name.endsWith('.zstd')) {
      try { const st = fs.statSync(p); acc.push({ file: p, dir: path.dirname(p), mtime: st.mtimeMs, size: st.size }); } catch { /* 正在被写/已删 */ }
    }
  }
  return acc;
}
const all = roots.flatMap((r) => walk(r));
// 同一会话目录可能有 v3/v4 两份日志 ⇒ 每目录只取最新那份（与 calib2 口径一致）
const perDir = new Map();
for (const f of all) {
  const prev = perDir.get(f.dir);
  if (!prev || f.mtime > prev.mtime) perDir.set(f.dir, f);
}
let files = [...perDir.values()].sort((a, b) => b.mtime - a.mtime);
const cutoff = SINCE ? Date.parse(`${SINCE}T00:00:00+08:00`) : 0;
if (SINCE) {
  if (Number.isNaN(cutoff)) { console.error(`!! --since ${SINCE} 不是合法日期（要 YYYY-MM-DD）`); process.exit(2); }
  // 文件 mtime 粗筛：日志 mtime 一定不早于其中最后一条记录，但可能比注入晚一天以上，
  // 所以留 1 天余量；注入本身的时间在 scanSession 里还会精确筛一次。
  files = files.filter((f) => f.mtime >= cutoff - 86400000);
}
if (LIMIT) files = files.slice(0, LIMIT);
if (SESSION) files = files.filter((f) => path.basename(f.dir).includes(SESSION));

// ---------------------------------------------------------------- 跑
const sessions = [];
for (const f of files) {
  let r;
  try { r = scanSession(f.file, path.basename(f.dir)); } catch (e) { console.error(`!! 跳过 ${f.file}: ${e.message}`); continue; }
  const kept = r.raw.filter((b) => !cutoff || b.time >= cutoff);
  if (!kept.length) continue;
  r.raw = kept;
  sessions.push(r);
}

// ---------------------------------------------------------------- 汇总
const rows = new Map();       // key = 类型|触发词 → 计数
const srcRows = new Map();    // key = 来源页|类型
const typeRows = new Map();   // 类型
const add = (map, key, obj, ok) => {
  const cur = map.get(key) || { ...obj, n: 0, ok: 0, noAnchor: 0, noWindow: 0, ctrl: 0 };
  cur.n++;
  if (ok === 'no-anchor') cur.noAnchor++;
  else if (ok === 'no-window') cur.noWindow++;
  else { cur.judged = (cur.judged || 0) + 1; if (ok) cur.ok++; if (obj.ctrl !== undefined) cur.ctrl += obj.ctrl; }
  map.set(key, cur);
};
let judgedAll = 0, okAll = 0, ctrlAll = 0, judgedCtrlAll = 0, noAnchorAll = 0, noWindowAll = 0;
const bySession = [];
for (const s of sessions) {
  let sok = 0, sj = 0;
  for (const b of s.raw) {
    const judged = b.anchors.length && b.window > 0;
    const ok = judged ? !!b.hit : null;
    const trigs = b.triggers.length ? b.triggers : ['（未取到触发词）'];
    if (judged) {
      sj++; judgedAll++;
      if (ok) { sok++; okAll++; }
      if (b.ctrlHit) { ctrlAll++; }
      judgedCtrlAll++;
    } else if (!b.anchors.length) noAnchorAll++; else noWindowAll++;
    for (const t of trigs) add(rows, `${b.type}|${t}`, { type: b.type, trig: t, src: b.src }, judged ? ok : (b.anchors.length ? 'no-window' : 'no-anchor'));
    const st = judged ? ok : (b.anchors.length ? 'no-window' : 'no-anchor');
    add(srcRows, `${b.src}|${b.type}`, { src: b.src, type: b.type, ctrl: judged ? (b.ctrlHit ? 1 : 0) : 0 }, st);
    add(typeRows, b.type, { type: b.type, ctrl: judged ? (b.ctrlHit ? 1 : 0) : 0 }, st);
  }
  bySession.push({ label: s.label, ok: sok, judged: sj, steps: s.steps, t0: s.t0, t1: s.t1, blocks: s.raw.length });
}

const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : '-');
const sortRows = [...rows.values()].sort((a, b) => (b.n - a.n) || ((b.ok / (b.judged || 1)) - (a.ok / (a.judged || 1))));
const shownRows = sortRows.filter((r) => (r.judged || 0) >= MIN);
const folded = sortRows.length - shownRows.length;

const L = [];
L.push('# 注入采纳台账（inject-ledger）');
L.push('');
L.push(`- 生成时间：${localTime(Date.now())}（+08:00）`);
L.push(`- 扫描根：${roots.join('  |  ') || '（没找到）'}`);
L.push(`- 会话文件：${files.length} 个（每会话目录取最新日志；共 ${all.length} 份日志）`);
L.push(`- 命中注入块的会话：${sessions.length} 个｜注入块 ${sessions.reduce((a, s) => a + s.raw.length, 0)} 个`);
L.push(`- ${SINCE ? `--since ${SINCE}（只算该日之后的注入）` : '时间范围：全库'}${LIMIT ? `｜--limit ${LIMIT}（只扫最近 ${LIMIT} 个会话）` : ''}`);
L.push('');
L.push('## 1. 采纳率表（按注入类型 + 触发词）');
L.push('');
L.push('| 注入类型 | 触发词 | 出现次数 | 采纳次数 | 采纳率 |');
L.push('|---|---|---:|---:|---:|');
for (const r of shownRows) {
  const den = r.judged || 0;
  L.push(`| ${r.type} | ${r.trig.replace(/\|/g, '\\|')} | ${den} | ${r.ok} | ${pct(r.ok, den)} |`);
}
L.push('');
L.push(`> 只列出现 ≥ ${MIN} 次的触发词（低于此数的 ${folded} 条行已折叠，用 --min 1 看全部；折叠的数不在本表里，别对总和）。`);
L.push(`> 分母 = **可判定**条数（有锚点 + 窗口非空）。无锚点 ${noAnchorAll} 条、窗口为 0 ${noWindowAll} 条**未计入**。`);
L.push('');
L.push('## 2. 按注入类型汇总');
L.push('');
L.push('| 注入类型 | 可判定条数 | 采纳 | 采纳率 | 随机窗口命中率（基线） | 差值 |');
L.push('|---|---:|---:|---:|---:|---:|');
for (const r of [...typeRows.values()].sort((a, b) => b.n - a.n)) {
  const den = r.judged || 0;
  L.push(`| ${r.type} | ${den} | ${r.ok} | ${pct(r.ok, den)} | ${pct(r.ctrl, den)} | ${den ? `${((r.ok / den - r.ctrl / den) * 100).toFixed(1)}pt` : '-'} |`);
}
L.push('');
L.push(`> 基线口径：同一批锚点丢进该会话**另一处**的 3 步窗口（确定性伪随机起点），看是否命中 —— 它代表「不做这条注入也常常会撞上」。差值 > 0 才算注入真带来动作。全库合计 ${pct(ctrlAll, judgedCtrlAll)}。`);
L.push('');
L.push('## 3. 按来源页');
L.push('');
L.push('| 来源页 | 注入类型 | 可判定条数 | 采纳 | 采纳率 |');
L.push('|---|---|---:|---:|---:|');
for (const r of [...srcRows.values()].sort((a, b) => (b.judged || 0) - (a.judged || 0)).slice(0, 40)) {
  const den = r.judged || 0;
  L.push(`| ${r.src.replace(/\|/g, '\\|')} | ${r.type} | ${den} | ${r.ok} | ${pct(r.ok, den)} |`);
}
L.push('');
L.push('## 4. 按会话');
L.push('');
L.push('| 会话 | 步数 | 注入块 | 可判定 | 采纳 | 采纳率 | 时间范围 |');
L.push('|---|---:|---:|---:|---:|---:|---|');
for (const s of bySession.sort((a, b) => b.judged - a.judged)) {
  L.push(`| ${s.label} | ${s.steps} | ${s.blocks} | ${s.judged} | ${s.ok} | ${pct(s.ok, s.judged)} | ${localTime(s.t0)} ~ ${localTime(s.t1)} |`);
}

if (DETAIL) {
  L.push('');
  L.push('## 5. 明细（--detail）');
  L.push('');
  for (const s of sessions) {
    const j = s.raw.filter((b) => b.anchors.length && b.window > 0);
    if (!j.length) continue;
    L.push(`### ${s.label}`);
    L.push('');
    L.push('| 时间 | 类型 | 触发词 | 锚点(前4) | 判定 | 命中的锚点 | 后3步工具 |');
    L.push('|---|---|---|---|---|---|---|');
    for (const b of j) {
      const mark = b.hit ? '✅' : '—';
      L.push(`| ${localTime(b.time).slice(5)} | ${b.type} | ${(b.triggers.join('/') || '-').replace(/\|/g, '\\|')} | ${b.anchors.slice(0, 4).join(' ').slice(0, 70)} | ${mark} | ${b.hit || ''} | ${[...new Set(b.winNames)].join(',').slice(0, 40)} |`);
    }
    L.push('');
  }
}
if (EXPLAIN) {
  L.push('');
  L.push('## 5. 判定审计（--explain）');
  L.push('');
  L.push('看的是「命中锚点在后续窗口正文里的上下文」—— 能一眼分辨「真照做了」与「词凑巧撞上」。');
  L.push('');
  let shown = 0;
  for (const s of sessions) {
    const j = s.raw.filter((b) => b.anchors.length && b.window > 0);
    if (!j.length) continue;
    const sample = [...j.filter((b) => b.hit).slice(0, 3), ...j.filter((b) => !b.hit).slice(0, 2)];
    if (!sample.length) continue;
    L.push(`### ${s.label}`);
    L.push('');
    for (const b of sample) {
      if (shown >= 14) break;
      shown++;
      const head = b.text.split('\n')[0].replace(/\s+/g, ' ').slice(0, 110);
      L.push(`- **${b.type}**｜${localTime(b.time)}｜触发词 ${b.triggers.join('/') || '-'}｜锚点 ${b.anchors.slice(0, 6).join(' ')}`);
      L.push(`  - 注入原样：${head}`);
      if (b.hit) {
        L.push(`  - ✅ 命中 \`${b.hit}\`，窗口里长这样：「…${String(b.ctx || '').replace(/\s+/g, ' ').trim()}…」`);
      } else {
        L.push(`  - — 未命中；后 3 步工具：${[...new Set(b.winNames)].join(', ') || '（没有工具调用）'}`);
      }
    }
    L.push('');
    if (shown >= 14) break;
  }
}
L.push('');
L.push('## 备注（读数字前先读这几条）');
L.push('');
L.push('1. **采纳 ≠ 有用**。这里判的是「后 3 步有没有出现注入里的具体标识符」，无法区分「注入促成」与「本来就要做」。看第 2 节的基线差值。');
L.push('2. **一条注入多触发词**时采纳跟着整块走（见文件头 ⑥），所以同一块里几个词的采纳率会相同 —— 这是已知偏差。');
L.push('3. **锚点停用表**（STOP）把 `node`/`pwsh`/`_dsh_memory`/`cli.mjs` 这类环境通用词排除了；要改口径就改那一张表，别在判定里加特例。');
L.push('4. 只扫 `user/message`（注入就是挂在这上面的，来源 `plugin:dsh-memory-bank-live`）；`tool/result` 里出现的同名字样**不算**注入。');
L.push('5. 会话目录有 v3/v4 两份日志时只取最新那份，避免同一段对话被数两遍。');

const md = L.join('\n');
if (OUT) fs.writeFileSync(OUT, md, 'utf8');
console.log(md);