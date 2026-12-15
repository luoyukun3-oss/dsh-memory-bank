// ============================================================================
// Memory Bank · core-transcript —— 会话日志读取（2026-11-09 从 core.mjs 按域拆出）
//   为什么拆：core.mjs 实测 509/510 行（100%，下一条改动就爆）。按预算表的规矩
//   「超限先按域拆分，别压缩行宽硬塞」—— 本文件装**会话日志这一件事**：
//   多帧 zstd 解压 / 逐行解析 / 日志落点探测 / 按仓库筛会话。
//   ⚠️ 对外**零变化**：core.mjs 用 `export { ... } from "./core-transcript.mjs"` 原样转发，
//      所有 `from "./core.mjs"` 的调用点一个字都不用改。
//   只依赖 node 标准库（fs / path / zlib），不 import core.mjs（避免循环依赖）。
// ============================================================================
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

// ---------------------------------------------------------------- 会话日志读取
export const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

export function decompressAll(buffer) {
  const marks = [];
  let i = buffer.indexOf(MAGIC);
  while (i !== -1) { marks.push(i); i = buffer.indexOf(MAGIC, i + 4); }
  if (!marks.length) return zlib.zstdDecompressSync(buffer);
  const parts = [];
  let pos = 0;
  while (pos < marks.length) {
    const end = pos + 1 < marks.length ? marks[pos + 1] : buffer.length;
    try { parts.push(zlib.zstdDecompressSync(buffer.subarray(marks[pos], end))); pos++; continue; } catch {}
    let k = pos + 1, ok = false;
    while (k < marks.length) {
      const e2 = k + 1 < marks.length ? marks[k + 1] : buffer.length;
      try { parts.push(zlib.zstdDecompressSync(buffer.subarray(marks[pos], e2))); pos = k + 1; ok = true; break; } catch { k++; }
    }
    if (!ok) break;
  }
  return Buffer.concat(parts);
}


// ---------------------------------------------------------------- Codex rollout（2026-12-15 兼容）
// Codex CLI 的会话落在 %USERPROFILE%\.codex\sessions\YYYY\MM\DD\rollout-*.jsonl(.zst)，
// 每行 {timestamp, ordinal, type, payload}。这里把它转成 bank 认的 DSH 记录形状：
//   payload.type === 'message' + role=user/assistant → user/message、assistant/message
//   developer/system 消息（含 hook 注入的 additionalContext）与 AGENTS.md 注入**都跳过** ——
//   它们不是主人发言，摄入进来会被当成"用户说了什么"误抓。
const isZstd = (buf) => buf.length >= 4 && buf.readUInt32LE(0) === 0xFD2FB528;
const isCodexFile = (name) => /^rollout-.*\.jsonl(\.zst)?$/i.test(name);
// 实测（2026-12-15）：Codex 把系统文本也塞进 role=user（AGENTS.md／<environment_context>／Referenced chats／Files mentioned／node_repl 崩溃通知）—— 都不是主人发言
const CODEX_USER_NOISE = /^(# AGENTS\.md instructions for |<environment_context>|## Referenced chats with Codex:|# Files mentioned by the user:|node_repl kernel exited unexpectedly)/i;

/** 会话身份键：DSH 用会话目录名（sessionId），Codex rollout 用**文件名** ——
 *  Codex 的父目录是日期（YYYY/MM/DD），同一天多个 rollout 会撞键。 */
export function transcriptKey(file) {
  const base = path.basename(String(file || ''));
  if (isCodexFile(base)) return base.replace(/\.zst$/i, '').replace(/\.jsonl$/i, '');
  return path.basename(path.dirname(String(file || '')));
}

function codexToDsh(rec) {
  if (!rec || rec.type !== 'response_item') return null;
  const p = rec.payload || {};
  if (p.type !== 'message') return null;
  const role = p.role;
  if (role !== 'user' && role !== 'assistant') return null;
  const parts = [];
  for (const c of p.content || []) {
    if (c && typeof c.text === 'string' && c.text) parts.push(c.text);
  }
  const text = parts.join('\n').trim();
  if (!text) return null;
  if (role === 'user' && CODEX_USER_NOISE.test(text)) return null;
  const time = Date.parse(rec.timestamp) || 0;
  if (role === 'user') {
    return { type: 'user/message', time, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } };
  }
  return { type: 'assistant/message', time, data: { message: { content: [{ type: 'text', text }] } } };
}

export function readRecords(transcriptPath) {
  const raw = fs.readFileSync(transcriptPath);
  const text = (isZstd(raw) ? decompressAll(raw) : raw).toString('utf8');
  const lines = text.split('\n');
  let first = null;
  for (const l of lines) {
    if (!l.trim()) continue;
    try { first = JSON.parse(l); } catch { first = null; }
    break;
  }
  const isCodex = !!(first && (first.type === 'session_meta' || (first.payload && first.timestamp && !first.data)));
  const out = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (isCodex) { const c = codexToDsh(j); if (c) out.push(c); continue; }
    out.push(j);
  }
  return out;
}

/** 读 Codex rollout 第一行（只读文件头；.zst 才整份解压） */
function headLine(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(65536);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const b = buf.subarray(0, n);
    if (isZstd(b)) return decompressAll(fs.readFileSync(file)).toString('utf8').split('\n')[0];
    return b.toString('utf8').split('\n')[0];
  } catch { return ''; }
}

/** Codex 的会话（按 session_meta.cwd 过滤；读不到 cwd 时保留） */
export function findCodexRollouts(cwd) {
  const out = [];
  const want = cwd ? path.resolve(cwd).toLowerCase() : '';
  const homes = [];
  const add = (p) => {
    if (!p) return;
    const n = path.resolve(p).replace(/[\\/]+$/, '');
    if (homes.includes(n)) return;
    try { if (fs.statSync(n).isDirectory()) homes.push(n); } catch {}
  };
  add(process.env.CODEX_HOME);
  if (process.env.USERPROFILE) add(path.join(process.env.USERPROFILE, '.codex'));
  else if (process.env.HOME) add(path.join(os.homedir(), '.codex'));
  const walk = (d) => {
    let es = [];
    try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (isCodexFile(e.name)) {
        let m = null;
        try {
          const j = JSON.parse(headLine(p));
          if (j && j.type === 'session_meta') m = j.payload || {};
        } catch {}
        if (m) {
          // ⚠️ 审批/子代理线程（实测 32 个 rollout 里 23 个是 thread_source=guardian_review）：
          //   user 消息是系统喂的「The following is the Codex agent history…」、assistant 只回
          //   {"outcome":"allow"} —— 当主人发言摄入只会污染 inbox，直接跳过整个线程。
          const src = m.source;
          if ((m.thread_source && m.thread_source !== 'user') || (src && typeof src === 'object' && src.subagent)) continue;
          if (want && m.cwd && path.resolve(m.cwd).toLowerCase() !== want) continue;
        }
        const st = fs.statSync(p);
        out.push({ file: p, size: st.size, mtime: st.mtimeMs, dirName: transcriptKey(p), kind: 'codex' });
      }
    }
  };
  for (const h of homes) walk(path.join(h, 'sessions'));
  return out;
}


export const textOf = (content) => (content || []).filter((c) => c && c.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n').trim();

/** 会话日志可能落在哪些 harness home（2026-09-30 新增官方桌面版的 ~/.dsh）。
 *  起因：旧壳用 %APPDATA%\dsh-desktop\harness，官方版用 ~/.dsh ——
 *  只扫一个根，另一个 App 里的对话就永远进不了记忆库（实测 tick 摄入不到）。 */
export function transcriptHomes(extra) {
  const seen = new Set();
  const out = [];
  const add = (p) => {
    if (!p) return;
    const norm = path.resolve(p).replace(/[\\/]+$/, '');
    if (seen.has(norm.toLowerCase())) return;
    seen.add(norm.toLowerCase());
    try { if (fs.statSync(norm).isDirectory()) out.push(norm); } catch { /* 不存在就跳过 */ }
  };
  add(process.env.DSH_HOME);
  if (process.env.APPDATA) add(path.join(process.env.APPDATA, 'dsh-desktop', 'harness'));  // 旧壳 DSH Desktop
  if (process.env.USERPROFILE) add(path.join(process.env.USERPROFILE, '.dsh'));            // 官方 DeepSeek Harness
  for (const p of extra || []) add(p);                                                    // 调用方/测试追加
  return out;
}

/** 在 DSH sessions 目录里找某仓库的会话日志（多根合并，见 transcriptHomes） */

export function findTranscripts(cwd, extraHomes) {
  const slug = `--${path.resolve(cwd).replace(/[:\\]/g, '-').replace(/^-+/, '')}--`.toLowerCase();
  const out = [];
  const walk = (d) => {
    let es = [];
    try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.jsonl.zstd')) out.push({ file: p, size: fs.statSync(p).size, mtime: fs.statSync(p).mtimeMs, dirName: path.basename(path.dirname(p)) });
    }
  };
  for (const home of transcriptHomes(extraHomes)) walk(path.join(home, 'sessions'));
  // 目录名形如 --E-2--：优先匹配当前仓库，匹配不到就全部返回（由调用方过滤）
  const matched = out.filter((o) => o.dirName.toLowerCase().includes(slug.replace(/^--|--$/g, '')));
  const dsh = matched.length ? matched : out;
  const codex = findCodexRollouts(cwd);
  return [...dsh, ...codex].sort((a, b) => b.mtime - a.mtime);
}
