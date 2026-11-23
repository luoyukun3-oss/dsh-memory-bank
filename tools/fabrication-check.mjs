#!/usr/bin/env node
// ============================================================================
// fabrication-check · 「缺失」检测器（2026-11-23 新建，纯新增文件）
//
// 为什么要有它：现有的注入/守卫全是**词表匹配**——命中某个词才提示。可「编造」的
// 本质不是命中了什么词，而是**缺失**：正文里陈述了一个具体事实，但本轮的 toolResults
// 里根本没有它的出处。词表永远匹配不到「没有出现的东西」——事后加关键词也没用
// （那条事故教训的 cue 里连「编造/URL/下载」一个字都没有）。
//
// 事故原型（本文件的第一号测试样本）：
//   正文陈述 `26.0.1 / 25688693 / 1.17 GB / https://softwareupdate.vmware.com/...tar`
//   工具结果一个都没有 → 用户直接拿去下载 → 404。
//
// 本文件只做一件事：把正文里三类**具体事实**（URL / 版本号 / 文件大小）逐条去
// toolResults 里找**出处**，找不到就**提示**。它绝不阻断、绝不改写文案（只提示不阻断，
// 因为「没有出处」≠「一定假」：事实也可能来自 system 上下文、用户原话、或更早轮次）。
//
// 判据三条（细节见各函数头注释）：
//   ① URL      —— 先整体子串，再退化为「主机名 + 路径前缀」（至少 2 段）
//   ② 版本号    —— 完整串；宽松模式（默认开）下 major.minor 同族也算有据
//   ③ 文件大小  —— 数值串（1.17 GB → 找 "1.17"）
// 降误报（宁可漏报也不能狂报）：localhost/example 域名、整数容量白名单、
// 紧贴技术名词的版本号、四段 IP、正文里 URL 内部的数字（由 URL 那一条统一报）。
// ---------------------------------------------------------------------------
// CLI：
//   node _dsh_memory\tools\fabrication-check.mjs                 # 本仓库最新一场会话
//   node _dsh_memory\tools\fabrication-check.mjs --list          # 列出可分析日志
//   node _dsh_memory\tools\fabrication-check.mjs <x.jsonl.zstd> --turns 2
//   node _dsh_memory\tools\fabrication-check.mjs --json --all
//   node _dsh_memory\tools\fabrication-check.mjs --selftest      # 6 条验收样本
// 模块：
//   import { checkFabrication, detectFacts } from './fabrication-check.mjs';
//   const { suspicious, stats } = checkFabrication({ assistantText, toolResults: [...] });
// ============================================================================
import { readRecords, findTranscripts } from '../bank/core-transcript.mjs';

// ---------------------------------------------------------------- 常量与豁免表

/** 整数容量豁免：这些数字太常见（内存条/硬盘/显存规格），不该当「编造的文件大小」报。
 *  ⚠️ 只豁免整数；事故里的 `1.17 GB` 是小数字符串，不会命中，照样报。 */
const COMMON_CAPACITIES = new Set([1, 2, 4, 8, 16, 32, 64, 100, 128, 256, 500, 512, 1024]);

/** 紧跟在版本号前面的「技术名词」——`python:3.12`、`Node v20.11.1` 之类属于生态常识
 *  引用，不该报（规格里的「通用技术名词里的数字」豁免）。⚠️ 只对**紧邻**生效，
 *  「版本 26.0.1」前是「版本」，不豁免 → 事故能抓到。 */
const TECH_WORDS = [
  'python3?', 'py', 'node(?:js)?', 'npm', 'pnpm', 'yarn', 'deno', 'bun', 'go', 'golang',
  'java', 'jdk', 'jre', 'ruby', 'rust', 'cargo', 'php', 'dotnet', '\\.net', 'react', 'vue',
  'angular', 'svelte', 'next', 'nuxt', 'django', 'flask', 'fastapi', 'pytorch', 'torch',
  'tensorflow', 'onnx', 'cuda', 'sqlite', 'postgres(?:ql)?', 'mysql', 'mariadb', 'redis',
  'mongodb', 'nginx', 'apache', 'openssl', 'kernel', 'linux', 'ubuntu', 'debian', 'centos',
  'rocky', 'almalinux', 'alpine', 'fedora', 'windows', 'android', 'ios', 'chrome', 'chromium',
  'firefox', 'safari', 'edge', 'typescript', 'webpack', 'vite', 'electron', 'ollama',
  'whisper', 'ffmpeg', 'ffprobe', 'eslint', 'jest', 'vitest', 'playwright', 'cypress',
  'dsh', 'harness', 'kubernetes', 'k8s', 'docker', 'compose', 'git', 'jq', 'curl', 'pwsh',
];
const TECH_NEAR_END = new RegExp(`(?:^|[^A-Za-z0-9_.-])(?:${TECH_WORDS.join('|')})\\s*(?:[:=]|v|version)?\\s*$`, 'i');

const RE_URL = /\bhttps?:\/\/[^\s<>"'`，。；：！？、（）【】「」『』《》\u3000]+/g;
const RE_VER = /(?:^|[^\w.])(\d{1,3}\.\d{1,3}\.\d{1,5}(?:\.\d{1,5})?)(?![\w.])/g;
const RE_BUILD = /\bbuild[-_ ]?(\d{4,10})\b/gi;
const RE_SIZE = /(\d+(?:\.\d+)?)\s?(TiB|TB|GiB|GB|MiB|MB|KiB|KB)\b/gi;
const RE_COUNT = /(\d{2,6})\s?(条|个|行|次|项|页|张|份|篇|字符|字)(?![\d.])/g;

const URL_TAIL = /[)\]}>,.;:!?'"`。，；：！？）》」』】]+$/u;

// ---------------------------------------------------------------- 小工具

function trimUrlTail(s) {
  let out = s;
  // 反复去掉尾部标点（`[link](https://x/y)。` 这种）
  for (let i = 0; i < 4; i++) {
    const n = out.replace(URL_TAIL, '');
    if (n === out) break;
    out = n;
  }
  return out;
}

/** 归一化工具结果：JSON.stringify 出来的 `https:\/\/` 还原成 `/`（否则整条 URL 都匹配不上）。 */
function normHaystack(s) {
  return s.replace(/\\\//g, '/').replace(/\\u002f/gi, '/');
}

function clipAround(text, at, len, pad = 42) {
  const a = Math.max(0, at - pad);
  const b = Math.min(text.length, at + len + pad);
  return (a > 0 ? '…' : '') + text.slice(a, b).replace(/\s+/g, ' ') + (b < text.length ? '…' : '');
}

function parseUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { u = null; }
  if (u && u.hostname) {
    return {
      raw,
      host: u.hostname.toLowerCase(),
      pathSegs: u.pathname.split('/').filter(Boolean).filter((s) => s !== '...' && s !== '…' && s !== '*'),
    };
  }
  // new URL 挂了（未编码字符之类）就手工拆
  const m = /^https?:\/\/([^/?#\s]+)([^?#\s]*)/i.exec(raw);
  if (!m) return null;
  return {
    raw,
    host: m[1].toLowerCase().replace(/:\d+$/, ''),
    pathSegs: (m[2] || '/').split('/').filter(Boolean).filter((s) => s !== '...' && s !== '…' && s !== '*'),
  };
}

const textBlocks = (content) =>
  (Array.isArray(content) ? content : []).filter((c) => c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text).join('\n');

// ---------------------------------------------------------------- 抽取：正文里的具体事实

/**
 * 抽出正文里「可以被工具结果证伪」的具体事实。
 * 只抽三类（+ opt-in 的计数类），**不判断真假** —— 判断在 checkFabrication。
 * 返回每项带 at（正文偏移）与 context（前后文），方便人一眼看懂上下文。
 */
export function detectFacts(text, opts = {}) {
  const src = typeof text === 'string' ? text : '';
  const facts = [];
  const urlRanges = [];

  // ① URL
  let m;
  RE_URL.lastIndex = 0;
  while ((m = RE_URL.exec(src))) {
    const raw = trimUrlTail(m[0]);
    if (raw.length < 12) continue;
    const u = parseUrl(raw);
    if (!u) continue;
    urlRanges.push([m.index, m.index + raw.length]);
    facts.push({ type: 'url', value: raw, host: u.host, pathSegs: u.pathSegs, at: m.index, context: clipAround(src, m.index, raw.length) });
  }
  const inUrl = (i) => urlRanges.some(([a, b]) => i >= a && i < b);

  // ② 版本号 x.y.z（含 build-123456）
  RE_VER.lastIndex = 0;
  while ((m = RE_VER.exec(src))) {
    const value = m[1];
    const at = m.index + m[0].indexOf(value);
    if (inUrl(at)) continue;                                  // URL 里的版本由 ① 统一报，不重复
    const parts = value.split('.').map(Number);
    if (parts.length === 4 && parts.every((n) => n <= 255)) continue;   // 四段 IP 形，不是版本
    const pre = src.slice(Math.max(0, at - 32), at);
    if (TECH_NEAR_END.test(pre)) continue;                    // python:3.12.1 / Node v20.11.1 之类
    facts.push({ type: 'version', value, parts, at, context: clipAround(src, at, value.length) });
  }
  RE_BUILD.lastIndex = 0;
  while ((m = RE_BUILD.exec(src))) {
    const value = m[1];
    const at = m.index + m[0].indexOf(value);
    if (inUrl(at)) continue;
    facts.push({ type: 'build', value: m[0].trim(), num: value, at, context: clipAround(src, at, m[0].length) });
  }

  // ③ 文件大小
  RE_SIZE.lastIndex = 0;
  while ((m = RE_SIZE.exec(src))) {
    const at = m.index;
    if (inUrl(at)) continue;
    const num = m[1];
    const unit = m[2];
    const n = Number(num);
    if (Number.isInteger(n) && COMMON_CAPACITIES.has(n)) continue;   // 1 GB / 256 MB 这类常识容量
    facts.push({ type: 'size', value: `${num} ${m[2]}`, num, unit: unit.toUpperCase(), at, context: clipAround(src, at, m[0].length) });
  }

  // ④ 计数类（默认关：正文自数的数字太容易误报，规格没要求；--counts 才开）
  if (opts.counts) {
    RE_COUNT.lastIndex = 0;
    while ((m = RE_COUNT.exec(src))) {
      const at = m.index;
      if (inUrl(at)) continue;
      facts.push({ type: 'count', value: `${m[1]} ${m[2]}`, num: m[1], at, context: clipAround(src, at, m[0].length) });
    }
  }

  return facts.sort((a, b) => a.at - b.at);
}

// ---------------------------------------------------------------- 判据：找得出处吗

/** URL 判据：主机名 + 路径前缀都要在 toolResults 里出现过才算有据。
 *  三档：① 原样子串 → ② 去协议/去 www 子串 → ③ 主机名有据 + 路径前 N 段（N≥2，路径不足 2 段时退到 1）。
 *  ⚠️ 第三档故意要 ≥2 段：若只要 1 段，正文编造 `host/cds/26.0.1/...` 而工具结果里
 *  出现过 `host/cds/`（搜索页列表之类）就会被误判成有据，等于把事故漏掉。 */
function judgeUrl(f, hay, hayLower) {
  const hosts = [...new Set([f.host, f.host.replace(/^www\./, ''), `www.${f.host}`])];
  if (hay.includes(f.value)) return { ok: true, how: '原样命中' };
  const stripped = f.value.replace(/^https?:\/\//i, '').replace(/^www\./i, '');
  if (hay.includes(stripped)) return { ok: true, how: '去协议后命中' };
  const hostSeen = hosts.some((h) => hayLower.includes(h));
  if (!hostSeen) return { ok: false, reason: `正文 URL 的主机名 ${f.host} 在任何工具结果中都没出现过` };
  const segs = f.pathSegs;
  if (!segs.length) return { ok: true, how: '只给了主机名' };
  const kMin = Math.min(2, segs.length);
  for (let k = segs.length; k >= kMin; k--) {
    const probe = `${f.host}/${segs.slice(0, k).join('/')}`.toLowerCase();
    if (hayLower.includes(probe)) return { ok: true, how: `路径前 ${k} 段命中` };
  }
  return { ok: false, reason: `主机名 ${f.host} 出现过，但路径前缀 /${segs.slice(0, kMin).join('/')} 在工具结果中找不到` };
}

/** 版本号判据：完整串；宽松模式允许「同族」（major.minor. 一致）—— 工具结果里常有同族
 *  另一条版本号（26.0.5 之于 26.0.1），那说明这个 major.minor 有出处，只差补丁号。
 *  ⚠️ 这条会漏掉「补丁号写错」，但换来的误报下降很大；事故样本（toolResults 空）不受影响。
 *  另外 `1.0.0` / `0.1.0` 这类「默认初始版本」是纯占位口头禅（读了 package.json 也会
 *  到处写），例外豁免 —— 编造一个 1.0.0 本身没有危害。 */
const PLACEHOLDER_VERSIONS = new Set(['1.0.0', '0.1.0', '0.0.1']);
function judgeVersion(f, hay, opts) {
  if (PLACEHOLDER_VERSIONS.has(f.value)) return { ok: true, how: '初始版本占位值' };
  if (hay.includes(f.value)) return { ok: true, how: '完整串命中' };
  const minor = `${f.parts[0]}.${f.parts[1]}.`;
  if (opts.allowSameMinor !== false && f.parts.length >= 3 && hay.includes(minor)) {
    return { ok: true, how: `同族版本（${minor}）命中` };
  }
  return { ok: false, reason: `版本号 ${f.value} 在任何工具结果中都找不到同串` };
}

function judgeBuild(f, hay) {
  if (hay.includes(f.num)) return { ok: true, how: 'build 号命中' };
  return { ok: false, reason: `build 号 ${f.value} 在任何工具结果中都找不到` };
}

/** 大小判据：数值串。274.34 对 235.8 → 报（事故原型的错配）；
 *  274.34 对 "274.34MB"（无空格）→ 有据。
 *  再降误报：正文里的 MB/GB 常是**我自己从字节数换算出**的派生值（工具只给了
 *  `225443840` 或 `215.0 MB 一个分区`），所以额外承认三种派生：
 *  ① 工具结果里有字节数 ≈ 目标（±0.5%，1000/1024 两种进制都试）；
 *  ② 两个数值之和 ≈ 目标；③ 同量级候选全部之和 ≈ 目标。
 *  这能救回「户型/硬盘/压缩包」这类自算数字（实测 25 场会话里 size 是最大误报源）。 */
function judgeSize(f, hay, bank) {
  if (hay.includes(f.num)) return { ok: true, how: '数值命中' };
  const num = Number(f.num);
  const unit = f.unit;                                   // 已大写：KB/MB/GB/TB/KIB/MIB/GIB/TIB
  const pow = { K: 1, M: 2, G: 3, T: 4 }[unit[0]] || 1;   // 只按首字母取量级，避免 GIB/GB 查表漏键
  const targets = [...new Set([num * 1000 ** pow, num * 1024 ** pow].filter((x) => Number.isFinite(x) && x > 0))];
  const tol = 0.005;
  const close = (v, t) => Math.abs(v - t) / Math.max(t, 1) <= tol;

  if (bank && bank.bytes.length) {
    const one = bank.bytes.find((v) => targets.some((t) => close(v, t)));
    if (one) return { ok: true, how: `派生自工具结果里的字节数 ${one}` };
    const top = Math.max(...targets);
    const near = bank.bytes.filter((v) => v <= top * 1.05);
    for (const t of targets) {
      for (let i = 0; i < near.length && i < 60; i++) {
        for (let j = i + 1; j < near.length && j < 60; j++) {
          if (close(near[i] + near[j], t)) return { ok: true, how: '派生自两个数值之和' };
        }
      }
      const sum = near.reduce((a, b) => a + b, 0);
      if (near.length >= 2 && close(sum, t)) return { ok: true, how: '派生自同量级数值合计' };
    }
  }
  return { ok: false, reason: `文件大小 ${f.value} 的数值 ${f.num} 在任何工具结果中都找不到` };
}

function judgeCount(f, hay) {
  if (hay.includes(f.num)) return { ok: true, how: '计数命中' };
  return { ok: false, reason: `计数 ${f.value} 的数值 ${f.num} 在任何工具结果中都找不到` };
}

/** 把工具结果里所有「可能是字节数/容量」的数值捞出来，供 judgeSize 的派生值豁免用。
 *  两类：① 带单位的数值（`1.17 GB`、`215.0 MB`）；② 裸大整数（`225443840` 字节数，
 *  长度 6~13 位，避开时间戳秒/毫秒与普通小计数）。 */
function buildNumberBank(hay) {
  const bytes = [];
  const UNIT = { KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, KIB: 1024, MIB: 1024 ** 2, GIB: 1024 ** 3, TIB: 1024 ** 4 };
  let m;
  const reU = /(\d+(?:\.\d+)?)\s?(TiB|TB|GiB|GB|MiB|MB|KiB|KB)\b/gi;
  while ((m = reU.exec(hay))) {
    const v = Number(m[1]) * (UNIT[m[2].toUpperCase()] || 1);
    if (Number.isFinite(v) && v > 0) bytes.push(v);
  }
  const reN = /(?<![\d.])(\d{6,13})(?![\d.])/g;
  while ((m = reN.exec(hay))) {
    const v = Number(m[1]);
    if (Number.isFinite(v) && v > 0) bytes.push(v);
  }
  return { bytes: bytes.slice(0, 4000) };
}

/** 通用豁免：这些 URL 天生不该有工具出处（本机 GUI、示例域名）。 */
function isExemptUrl(f) {
  const h = f.host;
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])$/.test(h)) return '本机地址（来自运行时上下文，不在 toolResults）';
  if (/\.local$/.test(h)) return '局域网 .local 地址';
  if (/^(www\.)?example\.(com|org|net)$/.test(h)) return '文档占位示例域名';
  return null;
}

// ---------------------------------------------------------------- 主判定

/** 按类型分派判据。env 里同时带 hay/hayLower/bank —— 强依据与弱依据只换 env。 */
function judgeFact(f, env, opts) {
  if (f.type === 'url') return judgeUrl(f, env.hay, env.hayLower);
  if (f.type === 'version') return judgeVersion(f, env.hay, opts);
  if (f.type === 'build') return judgeBuild(f, env.hay);
  if (f.type === 'size') return judgeSize(f, env.hay, env.bank);
  return judgeCount(f, env.hay);
}

function makeEnv(text) {
  const hay = normHaystack(text);
  return { hay, hayLower: hay.toLowerCase(), bank: buildNumberBank(hay) };
}

/**
 * 输入 `{ assistantText, toolResults: string[], userText?, contextText? }`，输出可疑项列表。
 * **只提示不阻断**：返回结构里没有任何「允许/禁止」语义，调用方自己决定怎么用。
 *
 * 三种依据（降误报的核心，实测口径差 25% → 12% 量级）：
 *   ① 强依据 = toolResults（本轮工具结果）+ userText（主人本轮/最近的发言）
 *      —— 有出处就闭嘴；
 *   ② 弱依据 = contextText（更早的工具结果 / 更早的用户发言）
 *      —— 只在更早上下文里找得到时**不判硬可疑**，归到 `weak`（很可能是复述旧对话的数据）。
 *        这里选择「宁可漏报」：正文复述前面聊过的数字不是编造，狂报会让提示彻底没人看。
 * 可选 `userText` 默认不传（插件侧保持严格）；CLI 会传。
 *
 * @returns {{ suspicious: Array<{type,value,reason,at?,context?}>, weak: Array, stats: object, exempted: Array }}
 */
export function checkFabrication(input = {}, opts = {}) {
  const assistantText = typeof input.assistantText === 'string' ? input.assistantText : '';
  const rawList = Array.isArray(input.toolResults) ? input.toolResults : (input.toolResults == null ? [] : [input.toolResults]);
  const tools = rawList.filter((x) => typeof x === 'string');
  const userText = typeof input.userText === 'string' ? input.userText : '';
  const contextText = typeof input.contextText === 'string' ? input.contextText : '';
  const strong = makeEnv([...tools, ...(userText ? [userText] : [])].join('\n'));
  const weak = contextText ? makeEnv(contextText) : null;

  const facts = detectFacts(assistantText, opts);
  const suspicious = [];
  const weakHits = [];
  const exempted = [];
  const seen = new Set();
  const stats = { urls: 0, versions: 0, builds: 0, sizes: 0, counts: 0, checked: 0, toolChars: strong.hay.length, weakChars: weak ? weak.hay.length : 0, withUser: Boolean(userText) };

  for (const f of facts) {
    stats.checked++;
    if (f.type === 'url') stats.urls++;
    else if (f.type === 'version') stats.versions++;
    else if (f.type === 'build') stats.builds++;
    else if (f.type === 'size') stats.sizes++;
    else if (f.type === 'count') stats.counts++;

    if (f.type === 'url') {
      const why = isExemptUrl(f);
      if (why) { exempted.push({ type: f.type, value: f.value, reason: why }); continue; }
    }

    let r = judgeFact(f, strong, opts);
    if (r.ok) continue;
    // 强依据缺失 → 看弱依据（更早上下文）。命中就降级为 weak，不判硬可疑
    if (weak) {
      const r2 = judgeFact(f, weak, opts);
      if (r2.ok) {
        weakHits.push({ type: f.type, value: f.value, reason: `本轮工具结果里没有，但更早的对话/工具结果里有出处（${r2.how}）`, at: f.at, context: f.context });
        continue;
      }
    }
    const key = `${f.type}:${f.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    suspicious.push({ type: f.type, value: f.value, reason: r.reason, at: f.at, context: f.context });
    if (suspicious.length >= (opts.maxItems || 40)) break;
  }

  stats.suspicious = suspicious.length;
  stats.weak = weakHits.length;
  stats.exempted = exempted.length;
  return { suspicious, weak: weakHits, stats, exempted };
}

// ---------------------------------------------------------------- CLI：分析会话日志

/** 按 turn 汇总正文与工具结果。依据窗口默认是「同一个 turn」（--turns N 可扩到前 N-1 个
 *  turn）—— 理由：正文引用上一条工具结果是常态，但引用**上一轮**的也是常态；
 *  窗口放宽会降误报（跨轮引用不会被冤枉），代价是可能放过「拿了旧轮无关 URL 编新故事」。
 *  默认 1 = 最严格，宁可误报也不让事故溜走；觉得吵就 --turns 2。 */
function collectTurns(recs) {
  const map = new Map();
  const userAtTurnStart = new Map();
  let lastUser = '';
  let userAll = '';
  const get = (t) => {
    if (!map.has(t)) map.set(t, { turn: t, texts: [], toolTexts: [], time: 0, userText: '', userAll: '' });
    return map.get(t);
  };
  for (const r of recs) {
    const d = r.data || {};
    // user/message 的 data 是 {content, source, role, id}，没有 turn 字段 ——
    // 只能按**记录顺序**认「该 turn 开始时最近的那条用户发言」（实测结构，别猜 turn 号）
    if (r.type === 'user/message') {
      const tx = textBlocks(d.content || (d.message && d.message.content));
      if (tx) { lastUser = tx; userAll += `\n${tx}`; }
      continue;
    }
    if (typeof d.turn !== 'number') continue;
    if (!userAtTurnStart.has(d.turn)) userAtTurnStart.set(d.turn, { lastUser, userAll });
    const e = get(d.turn);
    if (r.time) e.time = Math.max(e.time, r.time);
    if (r.type === 'assistant/message') {
      const tx = textBlocks(d.message && d.message.content);
      if (tx) e.texts.push(tx);
    } else if (r.type === 'tool/result') {
      const tx = textBlocks(d.message && d.message.content);
      if (tx) e.toolTexts.push(tx);
    }
  }
  for (const e of map.values()) {
    const u = userAtTurnStart.get(e.turn);
    e.userText = u ? u.lastUser : '';
    e.userAll = u ? u.userAll : '';
  }
  return [...map.values()].sort((a, b) => a.turn - b.turn);
}

const T = (ms) => (ms ? new Date(ms + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) : '-');

function runOnTranscript(file, opt) {
  const recs = readRecords(file);
  const turns = collectTurns(recs);
  const rows = [];
  let totalBody = 0;
  let totalTool = 0;
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    const from = Math.max(0, i - (opt.turns - 1));
    const toolResults = turns.slice(from, i + 1).flatMap((x) => x.toolTexts);
    const earlier = turns.slice(0, from);
    const contextText = earlier.flatMap((x) => [...x.toolTexts, x.userText]).join('\n');
    const assistantText = t.texts.join('\n\n');
    if (!assistantText.trim()) continue;
    totalBody += assistantText.length;
    totalTool += toolResults.reduce((a, s) => a + s.length, 0);
    const r = checkFabrication({
      assistantText,
      toolResults,
      userText: opt.withUser ? t.userText : '',
      contextText,
    }, opt);
    rows.push({ turn: t.turn, time: t.time, ...r });
  }
  return { rows, turns: turns.length, totalBody, totalTool };
}

function printHelp() {
  console.log(`fabrication-check · 缺失检测器（只提示，不阻断）

用法：
  node fabrication-check.mjs [日志文件] [选项]

选项：
  --turns N     强依据窗口：本 turn + 前 N-1 个 turn 的工具结果（默认 2）
                更早的工具结果/用户发言只作「弱依据」——只在弱依据里找得到的会降级、不判可疑
  --counts      额外检查「N 条 / N 个 / N 行」这类计数（默认关，因为正文自数的数字常误报）
  --all         连没有可疑项的 turn 也打出来
  --json        机器可读输出（供插件/脚本接）
  --list        列出可分析的会话日志（本仓库优先）
  --repo DIR    指定仓库目录去找会话（默认当前目录）
  --with-user   把该轮之前最近一条用户发言也算作「出处」（默认不算：
                主人原话确实是出处，但也可能是在复述我上一轮编造的值 —— 那样会把编造洗白）
  --strict-exit 有可疑项时退出码 1（默认恒 0：只提示不阻断）
  --selftest    跑 6 条验收样本
  --help        这一页

退出码恒为 0（除非 --strict-exit）：本工具的存在意义是「把缺失摆到眼前」，
不是「替人下结论」——没出处也可能是来自 system 上下文/用户原话/更早轮次。`);
}

function runSelftest() {
  const cases = [
    {
      name: '编造1 · VMware 下载地址（事故原型）',
      expect: 'suspicious',
      input: { assistantText: '下载地址 https://softwareupdate.vmware.com/cds/26.0.1/25688693/x.exe.tar', toolResults: [] },
    },
    {
      name: '编造2 · 文件大小对不上（274.34 vs 235.8）',
      expect: 'suspicious',
      input: { assistantText: '安装包 274.34 MB', toolResults: ['安装包 235.8 MB（已下载到 C:\\tmp）'] },
    },
    {
      name: '编造3 · 版本号 + build 号凭空出现',
      expect: 'suspicious',
      input: { assistantText: '版本 26.0.1 build-25688693 已发布', toolResults: ['vSphere Client 页面标题：VMware 产品下载'] },
    },
    {
      name: '有据1 · 镜像源 URL 原样出现在工具结果里',
      expect: 'clean',
      input: {
        assistantText: '镜像源 https://mirrors.nju.edu.cn/rocky/8/BaseOS/x86_64/os/ 可用',
        toolResults: ['首页索引中包含 https://mirrors.nju.edu.cn/rocky/8/BaseOS/x86_64/os/ 与 9 版本'],
      },
    },
    {
      name: '有据2 · 「227 条教训」的数字有出处（显式开计数类，证明走的是「有据」而非「不检测」）',
      expect: 'clean',
      input: { assistantText: '现在共 227 条教训', toolResults: ['lessons.md 共 227 条，A 节 44 条'] },
      opts: { counts: true },
    },
    {
      name: '有据3 · python:3.12 基础镜像（技术名词里的数字，不该报）',
      expect: 'clean',
      input: {
        assistantText: '用 python:3.12 基础镜像就行',
        toolResults: ['FROM python:3.12-slim\nRUN pip install -r requirements.txt'],
      },
    },
    // 额外两条：验证「降误报」确实生效（任务没要求，但这是本文件的核心卖点）
    {
      name: '豁免1 · 本机 GUI 地址（来自运行时上下文，本来就不在 toolResults）',
      expect: 'clean',
      input: { assistantText: '打开 http://127.0.0.1:63926 刷新页面', toolResults: [] },
    },
    {
      name: '豁免2 · 整数容量 256 MB（内存/磁盘常识）',
      expect: 'clean',
      input: { assistantText: '给这台机器 256 MB 内存', toolResults: [] },
    },
  ];

  let pass = 0;
  console.log('fabrication-check · 自测\n' + '='.repeat(78));
  for (const c of cases) {
    const r = checkFabrication(c.input, c.opts || {});
    const got = r.suspicious.length ? 'suspicious' : 'clean';
    const ok = got === c.expect;
    if (ok) pass++;
    console.log(`\n${ok ? '[PASS]' : '[FAIL]'} ${c.name}`);
    console.log(`   期望 ${c.expect} / 实际 ${got}（可疑 ${r.suspicious.length} 项，豁免 ${r.exempted.length} 项，抽查 ${r.stats.checked} 个事实）`);
    for (const s of r.suspicious) console.log(`   · [${s.type}] ${s.value}\n     → ${s.reason}`);
    for (const s of r.exempted) console.log(`   · 豁免 [${s.type}] ${s.value}（${s.reason}）`);
  }
  // 计数类是 opt-in，单独验一条：227 有出处时开着也不报
  const rc = checkFabrication({ assistantText: '现在共 227 条教训', toolResults: ['lessons.md 共 227 条'] }, { counts: true });
  const okC = rc.suspicious.length === 0;
  if (okC) pass++;
  console.log(`\n${okC ? '[PASS]' : '[FAIL]'} 有据2b · 开 --counts 也认「227」有出处（可疑 ${rc.suspicious.length} 项）`);
  console.log('\n' + '='.repeat(78));
  console.log(`结果：${pass}/${cases.length + 1} 通过`);
  process.exitCode = pass === cases.length + 1 ? 0 : 1;
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) { printHelp(); return; }
  if (args.includes('--selftest')) { runSelftest(); return; }

  const opt = {
    turns: 2,
    counts: args.includes('--counts'),
    withUser: args.includes('--with-user'),
    allowSameMinor: true,
    maxItems: 40,
    json: args.includes('--json'),
    all: args.includes('--all'),
    strictExit: args.includes('--strict-exit'),
  };
  let repo = process.cwd();
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--turns') { opt.turns = Math.max(1, parseInt(args[++i] || '1', 10) || 1); continue; }
    if (a === '--repo') { repo = args[++i] || repo; continue; }
    if (a.startsWith('-')) continue;
    positional.push(a);
  }

  if (args.includes('--list')) {
    const list = findTranscripts(repo);
    console.log(`可分析会话日志 ${list.length} 个（仓库 ${repo}）：`);
    for (const f of list.slice(0, 30)) console.log(`  ${T(f.mtime)}  ${(f.size / 1048576).toFixed(2)} MB  ${f.file}`);
    return;
  }

  let file = positional[0];
  if (!file) {
    const latest = findTranscripts(repo)[0];
    if (!latest) { console.error(`在 ${repo} 下没找到会话日志。试试 --repo <目录> 或 --list`); process.exitCode = 2; return; }
    file = latest.file;
  }

  const { rows, turns, totalBody, totalTool } = runOnTranscript(file, opt);
  const all = rows.flatMap((r) => r.suspicious.map((s) => ({ turn: r.turn, time: r.time, ...s })));
  const allWeak = rows.flatMap((r) => r.weak.map((s) => ({ turn: r.turn, time: r.time, ...s })));

  if (opt.json) {
    console.log(JSON.stringify({
      file, turns: rows.length, bodyChars: totalBody, toolChars: totalTool,
      turnsWithSuspicion: rows.filter((r) => r.suspicious.length).length,
      suspicious: all,
      weak: allWeak,
    }, null, 2));
    if (opt.strictExit && all.length) process.exitCode = 1;
    return;
  }

  console.log(`文件：${file}`);
  console.log(`口径：强依据 = 本 turn${opt.turns > 1 ? ` + 前 ${opt.turns - 1} 个 turn` : ''}的 tool/result${opt.withUser ? ' + 最近一条用户发言' : ''}；只检 assistant 正文${opt.counts ? '（含计数类）' : ''}`);
  console.log(`扫描：${rows.length} 个含正文的轮次 · 正文 ${totalBody} 字 · 工具结果 ${totalTool} 字`);
  const withAny = rows.filter((r) => r.suspicious.length).length;
  console.log(`结论：可疑 ${all.length} 项，分布在 ${withAny}/${rows.length} 个轮次；另有 ${allWeak.length} 项只能在更早历史里找到出处（不算可疑）\n`);

  for (const r of rows) {
    if (!r.suspicious.length && !opt.all) continue;
    const head = `【turn ${r.turn}】${T(r.time)}  ${r.suspicious.length ? `可疑 ${r.suspicious.length} 项` : '无可疑'}`;
    console.log(head);
    for (const s of r.suspicious) {
      console.log(`  · [${s.type}] ${s.value}`);
      console.log(`    → ${s.reason}`);
      if (s.context) console.log(`    上下文：${s.context}`);
    }
    if (opt.all && r.weak.length) {
      console.log(`  （降级 ${r.weak.length} 项：只在更早历史里有出处）`);
      for (const w of r.weak) console.log(`    - [${w.type}] ${w.value}`);
    }
    if (opt.all && r.exempted.length) console.log(`  （豁免 ${r.exempted.length} 项：${r.exempted.map((e) => e.value).join(', ')}）`);
    console.log('');
  }

  if (!all.length) console.log('没发现「有事实、无出处」的项。');
  else console.log('⚠️ 以上只是「没有出处」，不等于「一定假」——可能来自 system 上下文、用户原话、或更早轮次。见 --turns / --all。');
  console.log('（本工具只提示、不阻断。需接入插件时 import checkFabrication。）');

  if (opt.strictExit && all.length) process.exitCode = 1;
}

// ⚠️ 只在**直接运行**时跑 CLI：插件 import 本模块时绝不能再跑一遍 main（实测踩过——
// 探针 import 后凭空多出一段 CLI 输出，还顺手读了整场会话日志）。
const isDirectRun = (() => {
  try {
    const here = new URL(import.meta.url).href;
    const argv1 = process.argv[1];
    return Boolean(argv1) && new URL(`file:///${argv1.replace(/^[/\\]+/, '').replace(/\\/g, '/')}`).href === here;
  } catch { return false; }
})();
if (isDirectRun) main();