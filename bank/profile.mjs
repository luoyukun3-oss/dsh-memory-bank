// ============================================================================
// Memory Bank · profile —— 「双画像」（2026-12-02，抄自 B 站 UP 主「林一家」的场景协作）
//
// ## 动机（主人原话「都可以抄」）
//
// 视频里的机制：**所有者画像**只有"自我复盘"场景能改，别的场景只能写**画像参考**，
// 参考再由复盘汇总成主画像。理由说得对 —— 一个场景能观察主人，但不该有权直接定义
// "主人是谁"；否则场景一多，谁都往画像里塞一句，画像就成了共识的噪声。
//
// 我们的对应物：以前只有 `pages/preferences.md`（全局偏好）与 `mood.json`，
// **任何会话都能写**，没有写权限分层。本模块补上这一层。
//
// ## 结构
//
//   · 主画像 `owner-profile.json`（记忆库根，**不进召回**）：
//       { version, updatedAt, items: [{ at, text, evidence, source, promotedFrom }] }
//   · 副画像 `repos/<slug>/profile-ref.json`（各场景自己）：
//       同上结构，但**只作参考**，永远不直接进事实通道。
//
// ## 写权限分层（本模块的核心，不是形式主义）
//
//   ① **副画像**：任何会话可写（`cli profile ref`），但**必须带 evidence**（主人原话/事件），
//      无证据拒写 —— 与 mood 的机制①同源：观察也得可追溯，否则我随时能编一条"主人最近喜欢 X"。
//   ② **主画像**：**只有 `source='review'`（复盘）能写**（`cli profile promote`），
//      其余来源直接抛错。这是**代码层强制**，不是靠 AGENTS.md 的自觉。
//      理由：主画像一旦被任意会话改写，等于"谁都能定义主人是谁"。
//
// ⚠️ 为什么放仓库根 / 各仓库根而不放 `pages/`：与 mood.json 同源 —— `pages/*.md` 进召回索引，
//    画像里的"观察"一旦混进事实检索池，就会被当成事实引用。**参考 ≠ 定论**，要物理隔开。
// ============================================================================
import path from 'node:path';
import { clip, cutText, readJson, writeJson, zh } from './core.mjs';

/** 主画像文件名（记忆库根）。 */
const OWNER_FILE = 'owner-profile.json';
/** 副画像文件名（各仓库根）。 */
const REF_FILE = 'profile-ref.json';
/** 最多保留多少条（主/副共用）。超了丢最旧的 —— 画像是"当前认知"，不是档案馆。 */
const PROFILE_MAX = 60;
/** 单条文本上限（字符）。画像是结论，不是长文。 */
const TEXT_MAX = 200;
/** 注入段的字数上限：开场注入总预算只剩 ~250 字，这一段必须小。 */
export const REF_NOTE_CHARS = 110;

const emptyProfile = () => ({ version: 1, updatedAt: null, items: [] });

function normalize(raw) {
  if (!raw || typeof raw !== 'object') return emptyProfile();
  return {
    version: 1,
    updatedAt: raw.updatedAt || null,
    items: Array.isArray(raw.items) ? raw.items : [],
  };
}

/** 读主画像。任何异常退化成空画像 —— 记忆银行不能因为一个画像文件停摆。 */
export function loadOwner(dir) {
  return normalize(readJson(path.join(dir, OWNER_FILE), null));
}

/** 读本场景的副画像。 */
export function loadRefs(dir) {
  return normalize(readJson(path.join(dir, REF_FILE), null));
}

/** 校验一条观察：必须有内容、必须有证据。 */
function validate({ text, evidence } = {}) {
  const t = clip(String(text || ''), TEXT_MAX);
  if (t.length < 4) throw new Error('profile：观察内容太短（≥4 字，写清"观察到了什么"）');
  const ev = clip(String(evidence || ''), 160);
  if (ev.length < 6) {
    throw new Error('profile：必须给 --evidence（主人原话/事件摘录 ≥6 字）—— 观察不许瞎猜');
  }
  return { text: t, evidence: ev };
}

/**
 * 写一条**副画像**（本场景的观察）。任何会话可调用。
 * @returns {{profile:object, item:object}}
 */
export function addRef(dir, input = {}) {
  const { text, evidence } = validate(input);
  const p = loadRefs(dir);
  const now = new Date();
  const item = {
    at: now.toISOString(),
    atText: zh(now),
    text,
    evidence,
    source: input.source === 'user' ? 'user' : 'infer',
  };
  p.items = [item, ...p.items].slice(0, PROFILE_MAX);
  p.updatedAt = item.at;
  writeJson(path.join(dir, REF_FILE), p);
  return { profile: p, item };
}

/**
 * 把一条副画像**晋升**为主画像 —— 这是**唯一**能改主画像的入口。
 *
 * @param {string} dir 记忆库根
 * @param {{index?:number, text?:string, reason?:string, source?:string}} input
 *   index：副画像下标（0 = 最新）；text：直接给一段结论；reason：晋升理由（必填）
 * @throws 来源不是 `review` 时抛错（代码层强制写权限分层）
 */
export function promoteRef(dir, input = {}) {
  // ① 写权限闸：只有复盘能写主画像。
  const source = String(input.source || 'infer');
  if (source !== 'review') {
    throw new Error(
      'profile：主画像只有 `--source review`（复盘场景）能写 —— 这是写权限分层（副画像人人可写、主画像只许复盘汇总）。',
    );
  }
  const reason = clip(String(input.reason || ''), 120);
  if (!reason) throw new Error('profile：晋升必须给 --reason（为什么这条观察够格成为主画像）');

  // ② 取内容：优先用副画像条目（带原文证据），其次用直接给的 text。
  let text = clip(String(input.text || ''), TEXT_MAX);
  let evidence = '';
  let from = null;
  if (Number.isInteger(input.index)) {
    const refs = loadRefs(dir);
    const item = refs.items[input.index];
    if (!item) throw new Error(`profile：副画像里没有下标 ${input.index} 的条目（共 ${refs.items.length} 条）`);
    text = item.text;
    evidence = item.evidence;
    from = item.atText;
  }
  if (text.length < 4) throw new Error('profile：没有可晋升的内容（给 --index 或 --text）');

  const p = loadOwner(dir);
  const now = new Date();
  const item = {
    at: now.toISOString(),
    atText: zh(now),
    text,
    evidence,
    source: 'review',
    reason,
    promotedFrom: from,
  };
  p.items = [item, ...p.items].slice(0, PROFILE_MAX);
  p.updatedAt = item.at;
  writeJson(path.join(dir, OWNER_FILE), p);
  return { profile: p, item };
}

/** 人看的报告（主画像 + 本场景副画像）。 */
export function formatProfileReport(dir) {
  const owner = loadOwner(dir);
  const refs = loadRefs(dir);
  const lines = [];
  lines.push(`【主画像】${owner.items.length} 条${owner.updatedAt ? `｜更新 ${owner.updatedAt}` : ''}`);
  if (!owner.items.length) lines.push('  （空 —— 只有复盘能写，用 `cli profile promote --index N --reason "..." --source review`）');
  for (const [i, it] of owner.items.slice(0, 8).entries()) {
    lines.push(`  ${i}. ${it.text}  「${it.evidence}」${it.atText ? ` · ${it.atText}` : ''}`);
  }
  lines.push('');
  lines.push(`【本场景副画像】${refs.items.length} 条（只作参考，不进事实通道）`);
  if (!refs.items.length) lines.push('  （空 —— 任何会话都能写：`cli profile ref "观察" --evidence "主人原话"`）');
  for (const [i, it] of refs.items.slice(0, 10).entries()) {
    lines.push(`  ${i}. ${it.text}  「${it.evidence}」${it.atText ? ` · ${it.atText}` : ''}`);
  }
  return lines.join('\n');
}

/**
 * 开场注入段：**只给主画像的最近 2 条 + 副画像条数**，压到 ~110 字。
 *
 * 为什么这么抠：开场注入总预算 8000、实测已到 7753（余量 247）。
 * 画像是"语气参考"，不该跟事实段抢预算 —— 所以它只递**主画像**（复盘汇总过的），
 * 副画像只报个数（想看用 `cli profile show`）。空则返回 ''，一分预算不占。
 */
export function formatProfileNote(dir) {
  const owner = loadOwner(dir);
  const refs = loadRefs(dir);
  if (!owner.items.length && !refs.items.length) return '';
  const head = '【主人画像】（复盘汇总，参考用；副画像 ' + refs.items.length + ' 条待汇总）';
  const body = owner.items.slice(0, 2).map((it) => '· ' + clip(it.text, 44)).join('\n');
  const text = body ? `${head}\n${body}` : `${head}\n· （主画像还空着）`;
  return cutText(text, REF_NOTE_CHARS);
}
