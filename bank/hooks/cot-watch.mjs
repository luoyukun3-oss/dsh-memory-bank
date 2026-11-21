// 思维链监控 · 轮中提醒（2026-11-21 新增；2026-11-21 晚扩到三条判据）
// ============================================================================
// 由 dsh-memory-bank-live 在 `assistant/message` 后 spawn，判定「这一步是不是病了」。
//
// ## 三条判据，全部**先量后定**（主人 2026-11-21 定：「你觉得对的，就去验证」）
//
// ### 判据 ① 推理退化：自促词复读 + 正文不吐
//   起点是 `frag-detect.mjs`（坡面二型/三型，已标定）。但拿它直接上**会误报**：
//     全库回放：`isFragmentHit` 命中 21 步，其中
//       · 命中步本步正文 98 字、工具 1.0 个
//       · 未命中步正文 132 字、工具 1.1 个    ⇒ 几乎一样
//       · 命中步**后 3 步**正文 423 字 > 未命中 180 字 ⇒ 命中之后产出反而更多
//     ⇒「做」x10 这类在中文思维链里是**口癖，不是退化**。
//     真退化的本质（lessons 09-18）是「只想想、不吐东西」⇒ **正文产出才是那一刀**。
//   按正文产出重分组（自促词复读 ≥10 的 23 步）：正文 0 字 6 步（真退化）／1~50 字 5 步／
//     51~200 字 9 步（正常干活）／201+ 字 3 步 ⇒ 取 ③ 正文 ≤20 字。
//
// ### 判据 ② 轮中中断：「一句话 + 一个工具」然后停
//   真样本：`44f37a98` turn 43/44、`3d337734` turn 1~6（思考 0 字、正文 17~135 字、恰好 1 工具）。
//   形态由会话自己诊断出来（3d337734 turn7 的思考原文）：
//     「每次我只发一句话 + 一个工具调用，然后等结果。这种模式从用户视角看就是‘说半句就停’。」
//   可测特征：**正文以「：」或「，」结尾**（话没说完就调工具）。
//   回放：整轮思考 ≤500 字 且 该形态步占比 ≥0.5 且 ≥3 步 ⇒ 全库 3 turn，误报 0。
//     ⚠️ 必须带「整轮思考 ≤500 字」：否则 `e2fa00c5 turn5`（思考 9457 字）会被误判。
//
// ### 判据 ③ 思考链标签泄漏：`<thinking>` 直接写进正文
//   主人 2026-11-21 指出：「我记得你思考链格式是 `<thinking>`，有几次把这个格式都带出来了」。
//   真样本：`26677a75` turn19、`44f37a98` turn2、`5ddf9d88` turn3、`ddc8f7eb` turn27 ——
//     都是 `<thinking>…</thinking>` 紧贴正文开头，标签内是思考、标签外是输出。
//   回放：全库正文含该标签 23 条 → 自然语言流里 19 条（真泄漏）、代码块里 4 条（引用，
//     包括本会话我引用历史崩坏样本的那几条）⇒ **代码块内的必须排除**。
//   ⚠️ 我第一版把它判成「模型主动用标签包裹思考，不是泄漏」——**那是错的**（主人纠正）。
//
// ## 为什么能当「轮中提醒」
//   时序实测（同一会话 144 条 assistant/message）：140 条后面还有同 turn 的 step/start（97%）；
//   全库 21 个退化步 21/21 都有后续步 ⇒ 判定完来得及在当轮提醒。
//   代价：`fragmentOf` 单条 0.048ms，但整次 spawn 约 130ms ⇒ 插件侧做了频控。
//
// 输入：stdin JSON `{ reason, text, reasonLen?, textLen, turn, step }`
//   ⚠️ `reason` 与 `text` 都要传（判据 ① 看 reason、②③ 看 text）；旧调用只传 `text`+`textLen`
//      时按「无思考」处理，判据 ②③ 仍可生效。
// 输出：命中时 `{"hookSpecificOutput":{"hookEventName":"CotWatch","additionalContext":"..."}}`
//       未命中静默退出
// ============================================================================
import { fragmentOf, SELF_ORDER } from '../frag-metrics.mjs';
import { FRAG_MIN_CHARS, SELF_REPEAT_MIN } from '../config-keys.mjs';
import { readPayload } from './payload.mjs';

/** 判据 ①：本步正文产出 ≤ 此值算「没吐东西」。回放：6 步真退化全 ≤0 字，9 步正常干活全 ≥118 字
 *  ⇒ 取 20 留余量。 */
const TEXT_MAX = 20;

/** 判据 ②：整轮思考总字数 ≤ 此值才可能是「轮中中断」。
 *  回放：不加这条会把 `e2fa00c5 turn5`（思考 9457 字、46/75 步是短句+单工具）误判 —— 那是在正常施工。 */
const TURN_REASON_MAX = 500;
/** 判据 ②：单步正文 ≤ 此值算「短」。真样本 17~135 字。 */
const A_TEXT_MAX = 200;
/** 判据 ②：该形态步占整轮步数的比例下限，以及最少步数。回放定：3 turn 全中、0 误报。 */
const A_RATIO_MIN = 0.5;
const A_STEPS_MIN = 3;

/** 判据 ③：思考链标签。只认这对（`<tool_call|>` 等特殊 token 是另一类崩坏，见判据 ④ 位置）。 */
const COT_TAGS = ['<thinking>', '</thinking>'];

/** 剥掉 ``` 围栏块与行内代码，用于「标签是否在自然语言流里」的判定。 */
function stripCode(t) {
  return String(t || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ');
}

/** 判据 ③：正文里有没有思考链标签（排除代码块里的引用）。 */
function cotTagLeak(text) {
  const plain = stripCode(text);
  return COT_TAGS.filter((t) => plain.includes(t));
}

/** 判据 ②：单步是不是「短正文 + 恰好 1 工具 + 以冒号/逗号结尾」。 */
function isAbortStep(step) {
  const txt = String(step.text || '').trim();
  if (!txt || txt.length > A_TEXT_MAX) return false;
  if (Number(step.toolCount ?? 0) !== 1) return false;
  return /[：:，,]$/.test(txt);
}

let out = '';
try {
  const p = readPayload();
  const reason = String(p.reason ?? '');
  const text = String(p.text ?? '');
  const textLen = Number(p.textLen ?? text.length);
  const reasons = [];

  // ── 判据 ① 推理退化 ──────────────────────────────────────────────────
  if (reason.length >= FRAG_MIN_CHARS) {
    const m = fragmentOf(reason);
    if (SELF_ORDER.has(m.top) && m.repeat >= SELF_REPEAT_MIN && textLen <= TEXT_MAX) {
      reasons.push([
        `**推理退化**：刚那一步的思考里「${m.top}」重复了 ${m.repeat} 次（思考 ${m.chars} 字），而正文只吐了 ${textLen} 字。`,
        '这是「脑子在空转、界面看着还在干活」的指纹（lessons 09-18：757 个「好」那步同时有 613 字正文）。',
        '立刻做：**产出可见动作**（写正文或调工具，任选其一马上做）；心里再念「我这就输出」不算，那句话本身就是病灶。',
      ].join('\n'));
    }
  }

  // ── 判据 ③ 思考链标签泄漏 ────────────────────────────────────────────
  const leaked = cotTagLeak(text);
  if (leaked.length) {
    reasons.push([
      `**思考链标签泄漏**：正文里出现了 ${leaked.map((t) => `\`${t}\``).join('、')} —— 思考的格式被写进了给主人看的正文。`,
      '这会让主人看到「思考过程混在答复里」。下一步：**不要再输出任何标签**，直接写结论。',
      '若主人正看着这条，主动说明一次「刚那条把思考标签带出来了」——别装作没发生。',
    ].join('\n'));
  }

  // ── 判据 ② 轮中中断 ──────────────────────────────────────────────────
  // 需要插件把「整轮」的累积状态传进来；拿不到就跳过（不猜）。
  const turnReasonLen = Number(p.turnReasonLen ?? NaN);
  const turnSteps = Number(p.turnSteps ?? 0);
  const turnAbortSteps = Number(p.turnAbortSteps ?? 0);
  if (Number.isFinite(turnReasonLen) && turnSteps >= A_STEPS_MIN) {
    const ratio = turnAbortSteps / turnSteps;
    if (turnReasonLen <= TURN_REASON_MAX && turnAbortSteps >= A_STEPS_MIN && ratio >= A_RATIO_MIN) {
      reasons.push([
        `**轮中中断**：本轮 ${turnSteps} 步里有 ${turnAbortSteps} 步（${(ratio * 100).toFixed(0)}%）是「一句话 + 一个工具」就停，整轮思考只有 ${turnReasonLen} 字。`,
        '这个模式从主人视角看就是「说半句就停」。真样本（3d337734 turn7 的思考原文）自己诊断过：',
        '「每次我只发一句话 + 一个工具调用，然后等结果。这确实是我自己的行为问题——应该一次性把多个独立的检查并行做完。」',
        '下一步：**把能并行的检查和工具调用一次发完**，而不是一步一句地挤。',
      ].join('\n'));
    }
  }

  if (reasons.length) {
    out = JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'CotWatch',
        additionalContext: ['【思维链监控 · 轮中提醒】', ...reasons,
          '（这条是轮中自动判出来的，不是主人说的。按它改行为，然后继续干活。）'].join('\n\n'),
      },
    });
  }
} catch { /* 判据出错时不注入 —— 监控是加分项，永远不该打断主流程 */ }

if (out) process.stdout.write(out, () => process.exit(0));
else process.exit(0);
