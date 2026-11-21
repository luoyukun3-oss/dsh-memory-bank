// ============================================================================
// Memory Bank · 轮内工具注入（2026-11-21 建，主人令）
//
// ■ 要解决的问题（主人原话）
//   「比如你在思考中或者明文里提到过备份就想起来 git 版本工具，解压就想起来本系统内有 7z，
//     这样的工具注入」
//   ⇒ 我提到某个**动作词**时，脑子里只有通用做法（「写个 python 脚本复制一遍」），
//     **本机明明有更合适的现成工具**，却想不起来 / 想起来也用错路径。
//   这不是「错误提醒」，是**能力召回**：把「本机有什么家伙」在轮内主动递到下一步。
//
// ■ 与既有 cue 机制的分工（别混）
//   `cue.mjs`        词 → **记忆条目**（过去踩过的教训，可能有正文）
//   `tool-cues.mjs`  词 → **本机工具**（一条路径 + 一条用法，永远很短）
//   两者都是词驱动，但知识源不同；工具表必须极短、极准，否则就是把上下文当垃圾桶。
//
// ■ 三条硬约束（每条都来自实测出来的坑）
//   ① **数据必须实测过**：`tool-cues.json` 里每条的路径/用法/边界都标注了实测日期。
//      「应该装了」这种话一旦写进去，注入出去的就是错建议 —— 比不注入更糟。
//   ② **去掉代码块再匹配**：代码块里出现的 `7z x` 说明我**已经在用**了，再提醒一遍纯属噪音。
//      行内代码同样剥掉（`git status` 这种引用）。
//   ③ **ASCII 词走词边界**：`git` 会命中 `github`、`zip` 会命中 `gzip`/`unzip`；
//      中文词反之 —— 中文没有空格分词，子串匹配就是对的（「备份」命中「备份文件」正是想要的）。
//
// ■ 为什么不在插件里判
//   阈值与词表要单一真相源：插件包里复制一份 = 必然漂移（`config-keys.mjs` 头注释记的就是
//   这种事故）。所以判定永远在 bank 侧，插件只做频控 + 排队。
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 词表文件：改内容改 json，不用动代码。 */
export const CUES_FILE = path.join(HERE, 'tool-cues.json');

/** 一次注入最多带几个工具。
 *  默认 **1** —— 一条就足够把「本机有这玩意儿」递到脑子里；一次塞两条会把提醒本身变成新噪音。
 *  真要第二个工具的场合，下一步还会再判一次（判据跑在每一步提之后）。
 *  ⚠️ 实测：两条渲染出来 445 字（≈300 token），一条约 220 字。 */
export const MAX_HITS = 1;

let cache = null;

/**
 * 读词表。失败返回空数组 —— 监控是加分项，永远不该因为数据文件坏了而打断主流程。
 * @returns {{id:string,name:string,triggers:string[],prompt:string,caution?:string}[]}
 */
export function loadToolCues() {
  if (cache) return cache;
  try {
    const raw = JSON.parse(fs.readFileSync(CUES_FILE, 'utf8'));
    cache = (Array.isArray(raw?.tools) ? raw.tools : []).filter(
      (t) => t && typeof t.id === 'string' && Array.isArray(t.triggers) && typeof t.prompt === 'string',
    );
  } catch {
    cache = [];
  }
  return cache;
}

/** 测试用：清掉缓存，让下次 loadToolCues 重新读盘。 */
export function clearToolCueCache() {
  cache = null;
}

/** 剥掉 ``` 围栏块与 `行内代码`（判据前提 ②）。 */
export function stripCodeBlocks(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ');
}

/**
 * 单个触发词是否命中。
 * ASCII 词（含数字/符号）用「前后不贴 ASCII 字母数字」的边界；中文词直接用子串。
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
 * 找一条工具命中的触发词。
 *
 * 两种触发源，**patterns 优先**：
 *   · `patterns`（正则）：给「误报率高但价值也高」的中文动作词用 —— 如「备份」，
 *     全库 2949 步命中、抽样误报 50%（多是「备份都在」这类汇报），
 *     所以只在「先/要/准备 + 备份」这种**动作意图**语境触发。
 *   · `triggers`（纯词）：误报率已经够低的词直接用。
 *
 * @param {{triggers?:string[], patterns?:string[], label?:string}} tool
 * @param {string} plain 已剥代码块的文本
 * @returns {{trigger:string}|null}
 */
function findTrigger(tool, plain) {
  for (const re of tool.patterns || []) {
    try {
      if (new RegExp(re).test(plain)) return { trigger: tool.label || '相关操作' }
    } catch { /* 正则写错就跳过这条，不打断其它工具 */ }
  }
  for (const w of tool.triggers || []) {
    if (hasTrigger(plain, w)) return { trigger: w }
  }
  return null
}

/**
 * 在一段文本里找命中的工具。
 *
 * @param {string} text   思考 + 正文拼起来的文本
 * @param {{excludeIds?:string[], limit?:number}} opts
 *        `excludeIds` = 本轮已经提醒过的工具 id（插件侧累积，防同轮重复刷屏）
 * @returns {{id:string,name:string,trigger:string,prompt:string,caution?:string}[]}
 */
export function matchToolCues(text, { excludeIds = [], limit = MAX_HITS } = {}) {
  const plain = stripCodeBlocks(text);
  if (!plain.trim()) return [];
  const skip = new Set((excludeIds || []).map(String));
  const out = [];
  for (const tool of loadToolCues()) {
    if (out.length >= limit) break;
    if (skip.has(tool.id)) continue;
    const hit = findTrigger(tool, plain);
    if (!hit) continue;
    out.push({ id: tool.id, name: tool.name, trigger: hit.trigger, prompt: tool.prompt, caution: tool.caution });
  }
  return out;
}

/**
 * 把命中渲染成注入文本（**短**：每条工具两行，总长控制在 260 字内）。
 * @param {{id:string,name:string,trigger:string,prompt:string,caution?:string}[]} hits
 * @returns {string}
 */
export function renderToolCue(hits) {
  if (!hits || !hits.length) return '';
  const head = hits.length === 1
    ? `**工具注入**：你刚提到「${hits[0].trigger}」—— 本机有 ${hits[0].name}，别自己从零写。`
    : `**工具注入**：你刚提到 ${hits.map((h) => `「${h.trigger}」`).join('')} —— 本机有这些现成工具，别自己从零写。`;
  const body = hits.map((h) => [h.prompt, h.caution].filter(Boolean).join('\n')).join('\n');
  return [head, body, '（这是按词表自动递过来的工具提示，用不用你判断；路径与用法都实测过。）'].join('\n');
}