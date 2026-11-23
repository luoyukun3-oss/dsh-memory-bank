// ============================================================================
// Memory Bank · 轮内注入的数据源与匹配（2026-11-21 建）
//
// ■ 要解决的问题（主人原话）
//   「比如你在思考中或者明文里提到过备份就想起来 git 版本工具，解压就想起来本系统内有 7z，
//     这样的工具注入」+「其实也不仅是工具注入，毕竟之前做过的事情也可以作为注入」
//   ⇒ 我提到某个**动作词**时，脑子里只有通用做法，本机明明有更合适的现成工具却没想起来；
//     或者这件事**以前做过、结论已经有了**，我却从零再挖一遍。
//   ⇒ 两类知识同一个入口：`tools`（本机有什么家伙）+ `memories`（这件事之前做过，结论是什么）。
//
// ■ 与既有 cue 机制的分工（别混）
//   `cue.mjs`        词 → **记忆条目**（靠召回分数 + cue 词表，走检索）
//   `tool-cues.mjs`  词 → **工具/往事**（纯词表直出，不走检索，延迟 0.005ms）
//   后者是「关键时刻递到眼前」，前者是「需要时能查到」。
//
// ■ 三条硬约束（每条都来自实测出来的坑）
//   ① **数据必须实测过**：`tool-cues.json` 里每条的路径/用法/边界都实测过。
//      「应该装了」这种话写进去，注入出去的就是错建议 —— 比不注入更糟。
//   ② **去掉代码块再匹配**：代码块里出现 `7z x` 说明我**已经在用**了，再提醒纯属噪音。
//   ③ **ASCII 词走词边界，但扩展名是例外**（2026-11-21 calib2 实测的坑）：
//      `hasTrigger('app-64.7z', '.7z') === false` —— 边界检查落在 `.` 的**前一个字符**上，
//      而扩展名前面永远是文件名 ⇒ 真实按扩展名用的场合**全命中不到**（全库只 18 步）。
//      ⇒ 扩展名一律写成 patterns（如 `\.7z(?![A-Za-z0-9])`），别放 triggers。
//
// ■ 缓存策略（2026-11-21 加）
//   原来 `loadToolCues()` 是模块级一次性缓存 ⇒ 改 json 后插件进程里**永远是旧词表**（实测：
//   改完 json 后收到的注入仍是旧文案）。改成按 mtime 失效：statSync 一次约 0.01ms，
//   相对同步判据 0.005ms 可接受，换来「改词表不用重启壳子」。
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 词表文件：改内容改 json，不用动代码。 */
export const CUES_FILE = path.join(HERE, 'tool-cues.json');

/** 一次注入最多带几个工具。默认 **1** —— 一条就够把「本机有这玩意儿」递到脑子里。
 *  ⚠️ 实测：两条渲染 445 字（≈300 token），一条约 220~300 字。 */
export const MAX_HITS = 1;
/** 一次注入最多带几条往事。同样 1 条：往事本身比工具提示长，多了必成噪音。 */
export const MAX_MEMORY_HITS = 1;

let cache = null;
let cacheStamp = -1;

/** 读文件 mtime（毫秒）；读不到返回 -1，让缓存永远失效（宁可重读也不给旧数据）。 */
function fileStamp() {
  try { return fs.statSync(CUES_FILE).mtimeMs; } catch { return -1; }
}

/** 读词表（mtime 变了就重读）。失败返回空对象 —— 监控是加分项，永远不该因数据坏了打断主流程。 */
export function loadCues() {
  const stamp = fileStamp();
  if (cache && stamp === cacheStamp) return cache;
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(CUES_FILE, 'utf8'));
  } catch {
    raw = {};
  }
  const tools = (Array.isArray(raw?.tools) ? raw.tools : []).filter(
    (t) => t && typeof t.id === 'string' && typeof t.prompt === 'string'
      && (Array.isArray(t.triggers) || Array.isArray(t.patterns)),
  );
  const memories = (Array.isArray(raw?.memories) ? raw.memories : []).filter(
    (m) => m && typeof m.id === 'string' && typeof m.brief === 'string' && Array.isArray(m.triggers),
  );
  cache = { tools, memories };
  cacheStamp = stamp;
  return cache;
}

/** 只要工具（兼容旧调用方与旧测试）。 */
export function loadToolCues() {
  return loadCues().tools;
}

/** 只要往事。 */
export function loadMemories() {
  return loadCues().memories;
}

/** 测试用：清掉缓存，让下次强制重读。 */
export function clearToolCueCache() {
  cache = null;
  cacheStamp = -1;
}

/** 剥掉 ``` 围栏块与 `行内代码`（判据前提 ②）。 */
export function stripCodeBlocks(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ');
}

/**
 * 剥掉中文引号内的内容：「引用」不等于「使用」。
 *
 * 2026-11-22 主人问「抑制会不会导致明明出现了关键词却没触发」，做了四种方案的对照实验
 * （`_scheme_test.mjs`，5 个构造样本）：
 *   A 元词汇（词表/触发词/误报率…）出现 ≥2 次就抑制 → **漏报 2 条**，而且漏的正是
 *     「词表要更新、触发词也要改；先备份一下再动手」这种**改注入系统时最需要备份**的句子。
 *     ⇒ 元词汇抑制是拿「最容易出错时刻的正确提醒」去换「平时的安静」，不划算。
 *   B 只剥中文引号内的命中 → **零漏报、零噪音**。
 *     因为「引用 vs 使用」的界线恰好就是引号：
 *       `patterns（「先/要/准备…备份」）` = 引用正则 → 不该提醒 ✓
 *       `先备份一下再动手`                = 要执行   → 该提醒   ✓
 * 所以采 B。⚠️ 只剥中文引号 `「」`/`『』`，**不剥英文 `"` `'`** ——
 *   英文引号里常是路径/命令（`"E:\\7-Zip\\7z.exe"`），剥了反而丢信息；中文引号语义单一。
 */
export function stripQuoted(text) {
  return String(text || '')
    .replace(/「[^」]*」/g, ' ')
    .replace(/『[^』]*』/g, ' ');
}

/** 匹配前的统一归一化：先剥代码块，再剥中文引号。 */
function normalize(text) {
  return stripQuoted(stripCodeBlocks(text));
}

/**
 * 单个触发词是否命中。
 * ASCII 词（含数字/符号）用「前后不贴 ASCII 字母数字」的边界；中文词直接用子串。
 * ⚠️ 以 `.` 开头的扩展名**不要**走这里（见文件头约束 ③），用 patterns。
 * @param {string} text 已剥代码块的文本
 * @param {string} trigger 触发词
 */
export function hasTrigger(text, trigger) {
  const t = String(trigger || '');
  if (!t) return false;
  if (/^[\x00-\x7F]+$/.test(t)) {
    const esc = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
      return new RegExp(`(?<![A-Za-z0-9])${esc}(?![A-Za-z0-9])`, 'i').test(text);
    } catch {
      return text.toLowerCase().includes(t.toLowerCase());
    }
  }
  return text.includes(t);
}

/**
 * 排除正则的**预编译缓存**（verifier 实测提速约 6%）。
 * 以条目对象为键：`loadCues()` 按 json 的 mtime 重建条目 ⇒ 改词表后自动换新缓存，不会吃到旧正则。
 * 写错的正则直接丢弃（与原来 try/catch 跳过同语义）。
 */
const EXCLUDE_RE = new WeakMap();

function excludeRegexes(entry) {
  let list = EXCLUDE_RE.get(entry);
  if (!list) {
    list = [];
    for (const src of entry.excludePatterns || []) {
      try { list.push(new RegExp(src, 'i')); } catch { /* 正则写错就跳过这条 */ }
    }
    EXCLUDE_RE.set(entry, list);
  }
  return list;
}

/**
 * 条目级**排除**：`excludePatterns` 任一命中 ⇒ **指定的触发词**不生效（2026-11-23 加，第二轮修）。
 * 给**多义中文词**用：默认命中太宽、收窄前缀又会误杀真命中 ⇒ 反过来「先默认命中，
 * 只在错误语境里闭嘴」。`空转` 的三类错误语境都靠它挡：
 *   系统语境（`VMware CPU 空转 200%`）、程序语境（`程序正常但空转`）、词边界（`空转发` 是另一个词）。
 *
 * ⚠️ 两处 2026-11-23 第二轮实测修正（verifier 抓到的缺陷，**别改回去**）：
 *   ① **判原文，不判归一化文本**：`normalize()` 会剥掉行内代码与 ``` 代码块，
 *      于是 `` 看 `vCPU` 空转 200% `` 里的系统词被剥没 ⇒ 排除失效 ⇒ 误命中。
 *      ⇒ 调用方必须传**原文**（触发词匹配仍用归一化文本，见 findTrigger）。
 *   ② **只否 `excludeAppliesTo` 列出的词**：degen 配 `["空转"]`。「推理退化」是零歧义精确词，
 *      不该被「空转」的语境连坐 —— 实测 `推理退化了，内核补丁也打了，脑子在空转`
 *      曾因文中有「内核」被整条否掉，那是第一轮修「漏报」时**新造出来**的漏报。
 *
 * @param {{excludePatterns?:string[]}} entry
 * @param {string} text **原文**（未归一化）
 */
function isExcluded(entry, text) {
  for (const re of excludeRegexes(entry)) if (re.test(text)) return true;
  return false;
}

/**
 * 被排除时该触发词还该不该命中？
 * 没配 `excludeAppliesTo` ⇒ 排除作用于整条（其它条目保持旧语义）；
 * 配了 ⇒ 只否掉列出的词，其余触发词照常命中。
 * @param {{excludeAppliesTo?:string[]}} entry
 * @param {string} word 触发词
 * @param {boolean} excluded 该条目是否命中排除词
 */
function allowedByExclude(entry, word, excluded) {
  if (!excluded) return true;
  const gate = entry.excludeAppliesTo;
  if (!Array.isArray(gate) || !gate.length) return false;
  return !gate.includes(word);
}

/**
 * 找一条条目命中的触发词。**patterns 优先**。
 *
 * `patterns`（正则）给两种场合用：
 *   · 误报率高但价值也高的中文动作词 —— 如「备份」，全库 2949 步、抽样误报 50%
 *     （多是「备份都在」这类汇报），只在「先/要/准备 + 备份」这种**动作意图**语境触发；
 *   · 扩展名（`.7z`/`.zip`）—— 见文件头约束 ③。
 * `triggers`（纯词）给误报率已经够低的词直接用。
 *
 * ⚠️ 2026-11-21 修：patterns 命中时**报告实际匹配到的文本**，不再用占位符「相关操作」。
 *    实测线上连着出现两条「你刚提到「相关操作」」—— 读的人根本不知道指的是哪个词，
 *    提示等于没说。超过 16 字（如整句「先给这个文件做个备份」）就退回 `label`。
 *
 * @param {{triggers?:string[], patterns?:string[], excludePatterns?:string[], excludeAppliesTo?:string[], label?:string}} entry
 * @param {string} plain 已剥代码块的文本（用于触发词匹配）
 * @param {string} [raw] **原文**（用于排除判断；缺省退回 plain）
 * @returns {{trigger:string}|null}
 */
function findTrigger(entry, plain, raw = plain) {
  // 排除用原文判（见 isExcluded 注释 ①）。
  const excluded = isExcluded(entry, raw)
  // patterns 没有「词级身份」⇒ 整条被排除时跳过，交给下面 triggers 的 gate 判定。
  if (!excluded) {
    for (const re of entry.patterns || []) {
      try {
        const m = new RegExp(re).exec(plain)
        if (!m) continue
        const hit = String(m[0] || '').trim()
        return { trigger: hit && hit.length <= 16 ? hit : (entry.label || '相关操作') }
      } catch { /* 正则写错就跳过这条，不打断其它条目 */ }
    }
  }
  for (const w of entry.triggers || []) {
    if (!hasTrigger(plain, w)) continue
    // 排除只否掉 excludeAppliesTo 里的词：「推理退化」照常命中（见 isExcluded 注释 ②）。
    if (!allowedByExclude(entry, w, excluded)) continue
    return { trigger: w }
  }
  return null
}

/** 在文本里找命中的工具。 */
export function matchToolCues(text, { excludeIds = [], limit = MAX_HITS } = {}) {
  const plain = normalize(text);
  if (!plain.trim()) return [];
  const skip = new Set((excludeIds || []).map(String));
  const out = [];
  for (const tool of loadCues().tools) {
    if (out.length >= limit) break;
    if (skip.has(tool.id)) continue;
    // 第三个参数是**原文**：排除判断要看到反引号/代码块里的系统词（见 isExcluded ①）。
    const hit = findTrigger(tool, plain, String(text || ''));
    if (!hit) continue;
    out.push({ id: tool.id, name: tool.name, trigger: hit.trigger, prompt: tool.prompt, caution: tool.caution });
  }
  return out;
}

/**
 * 在文本里找命中的「往事」。
 * 与工具的差别：往事是**结论**，不是工具路径，所以渲染时带 `where`（出处页）。
 */
export function matchMemories(text, { excludeIds = [], limit = MAX_MEMORY_HITS } = {}) {
  const plain = normalize(text);
  if (!plain.trim()) return [];
  const skip = new Set((excludeIds || []).map(String));
  const out = [];
  for (const mem of loadCues().memories) {
    if (out.length >= limit) break;
    if (skip.has(mem.id)) continue;
    const hit = findTrigger(mem, plain, String(text || ''));
    if (!hit) continue;
    out.push({ id: mem.id, trigger: hit.trigger, brief: mem.brief, where: mem.where });
  }
  return out;
}

/**
 * 统一入口：同时查工具与往事。**工具优先**（它是「缺的能力」，往事是「已有的结论」）。
 * @param {string} text
 * @param {{excludeIds?:string[], toolLimit?:number, memoryLimit?:number}} opts
 */
export function matchCues(text, { excludeIds = [], toolLimit = MAX_HITS, memoryLimit = MAX_MEMORY_HITS } = {}) {
  const used = [...(excludeIds || [])];
  const tools = matchToolCues(text, { excludeIds: used, limit: toolLimit });
  // 工具已占掉的 id 不该在往事里重复提醒（同一个 id 不会两边都有，但传下去更安全）。
  used.push(...tools.map((t) => t.id));
  const memories = matchMemories(text, { excludeIds: used, limit: memoryLimit });
  return { tools, memories, ids: [...tools.map((t) => t.id), ...memories.map((m) => m.id)] };
}

/** 把命中渲染成注入文本（**短**：每条工具两行、每条往事三行，总长控制在 ~420 字内）。 */
export function renderCues({ tools = [], memories = [] } = {}) {
  if (!tools.length && !memories.length) return '';
  const parts = [];

  if (tools.length) {
    const head = tools.length === 1
      ? `**工具注入**：你刚提到「${tools[0].trigger}」—— 本机有 ${tools[0].name}，别自己从零写。`
      : `**工具注入**：你刚提到 ${tools.map((h) => `「${h.trigger}」`).join('')} —— 本机有这些现成工具。`;
    parts.push([head, ...tools.map((h) => [h.prompt, h.caution].filter(Boolean).join('\n'))].join('\n'));
  }

  if (memories.length) {
    const head = memories.length === 1
      ? `**往事注入**：你刚提到「${memories[0].trigger}」—— 这件事之前做过，结论直接拿去用，别再从头挖。`
      : `**往事注入**：你刚提到 ${memories.map((m) => `「${m.trigger}」`).join('')} —— 这些之前都做过。`;
    parts.push([head, ...memories.map((m) => `${m.brief}${m.where ? `\n（出处：${m.where}）` : ''}`)].join('\n'));
  }

  parts.push('（这是按词表自动递过来的，不是主人说的；用不用你判断，路径与结论都实测/落盘过。）');
  return parts.join('\n\n');
}

/** 兼容旧调用方：只渲染工具。 */
export function renderToolCue(hits) {
  return renderCues({ tools: hits || [] });
}