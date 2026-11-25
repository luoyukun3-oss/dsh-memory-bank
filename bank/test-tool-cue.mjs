// Memory Bank · 轮内注入 单测（2026-11-21 建；同日扩到 v4：扩展名 pattern + 往事接通 + 缓存失效）
// 跑法：node E:\2\_dsh_memory\bank\test-tool-cue.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  hasTrigger, matchToolCues, matchMemories, matchCues, renderCues, renderToolCue,
  stripCodeBlocks, loadCues, loadToolCues, loadMemories, clearToolCueCache, CUES_FILE,
} from './tool-cues.mjs';
import { quickCue } from './quick-cue.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(HERE, 'hooks', 'cot-watch.mjs');

let pass = 0;
let fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log(`  ✓ ${label}`); }
  else { fail++; console.log(`  ✗ ${label}${extra ? ` — ${extra}` : ''}`); }
}

console.log('\n[1] 词表能读、字段齐全');
const tools = loadToolCues();
const mems = loadMemories();
ok(tools.length >= 2, `工具条数 ${tools.length} ≥ 2`);
ok(mems.length >= 1, `往事条数 ${mems.length} ≥ 1`);
ok(tools.every((t) => t.id && t.name && t.prompt), '每条工具都有 id/name/prompt');
ok(mems.every((m) => m.id && m.brief && Array.isArray(m.triggers)), '每条往事都有 id/brief/triggers');
ok(tools.every((t) => !/应该装了|大概|估计/.test(t.prompt + (t.caution || ''))), '没有「应该装了」这类未验证措辞');

console.log('\n[2] ASCII 词边界（防 github/gzip/unzip 误命中）');
ok(hasTrigger('看看 github 上的项目', 'git') === false, 'github 不命中 git');
ok(hasTrigger('用 gzip 压缩', 'zip') === false, 'gzip 不命中 zip');
ok(hasTrigger('unzip 一下', 'zip') === false, 'unzip 不命中 zip');
ok(hasTrigger('用 git 提交', 'git') === true, '单独 git 命中');
ok(hasTrigger('这是 17zip 格式', 'zip') === false, '17zip 不命中 zip');

console.log('\n[3] 中文词走子串（「备份文件」正是想提醒的）');
ok(hasTrigger('先备份一下文件', '备份') === true, '备份文件 命中');
ok(hasTrigger('把仓库存档', '存档') === true, '存档 命中');

console.log('\n[4] 剥代码块：代码里出现 = 已经在用了，不再提醒');
ok(stripCodeBlocks('```\n7z x a.zip\n```').trim() === '', '围栏块被剥掉');
ok(stripCodeBlocks('执行 `git status`').includes('git') === false, '行内代码被剥掉');
ok(matchToolCues('先解压这个包').length === 1, '正文提到解压 → 命中');

console.log('\n[5] ★扩展名回归：.7z 必须靠 pattern 命中（calib2 实测的坑）');
ok(hasTrigger('app-64.7z', '.7z') === false, 'hasTrigger 对扩展名本来就坏（记录此坑，防有人改回去）');
ok(matchToolCues('这个 app-64.7z 打不开').some((h) => h.id === '7z'), 'app-64.7z → 7z 命中（pattern 生效）');
ok(matchToolCues('解压 a.7z 到临时目录').some((h) => h.id === '7z'), '解压 a.7z → 命中');
ok(matchToolCues('the.7z 包').some((h) => h.id === '7z'), 'the.7z → 命中');
ok(matchToolCues('看这个 7z 文件').length === 0, '裸「7z」不再命中（已从 triggers 移走，防误报）');

console.log('\n[6] 动作意图 pattern：备份只在「要备份」语境触发');
ok(matchToolCues('先给这个文件做个备份').some((h) => h.id === 'git'), '「先…备份」→ git 命中');
ok(matchToolCues('准备备份一下配置').some((h) => h.id === 'git'), '「准备备份一下」→ 命中');
ok(matchToolCues('今天新增备份 0 个').length === 0, '「新增备份 0 个」纯汇报 → 不命中');
ok(matchToolCues('备份都在 _bak 目录').length === 0, '「备份都在」→ 不命中');

console.log('\n[6a] Git 动作意图漏触发回归');
for (const s of ['先给这个配置文件创建备份', '做个备份', '备份好了再改', '我先保存原文件，再改配置', '必须保存修改前版本']) {
  ok(quickCue({ text: s })?.ids.includes('git'), s + ' → Git');
}
for (const s of ['今天新增备份 0 个', '备份都在 _bak 目录', '「创建备份」只是词表说明', '不需要备份', '不用创建备份', '不必为它存档']) {
  ok(!quickCue({ text: s })?.ids.includes('git'), s + ' → 不误报');
}
ok(quickCue({ text: '先备份，不需要额外解释' })?.ids.includes('git'), '否定词不跨逗号连坐真意图');

console.log('\n[6b] ★触发词要能读懂：不许出现占位符「相关操作」');
const t1 = matchToolCues('先给这个文件做个备份')[0];
ok(t1 && t1.trigger !== '相关操作', `git 的 trigger 是实际词「${t1?.trigger}」（不是占位符）`);
const t2 = matchToolCues('这个 app-64.7z 打不开')[0];
ok(t2 && t2.trigger === '.7z', `7z 的 trigger 是「${t2?.trigger}」（扩展名原样）`);
// ⚠️ 「超长命中退回 label」那条分支当前词表**触发不到**（git 的 pattern 最多 11 字、
//    7z 的最多 12 字，都 < 16）⇒ 属防御性代码，没有真测试。这里只留说明，
//    绝不写 ok(true) 冒充覆盖（2026-11-21：第一版本就写了假断言，被自己抓出来撕掉）。
console.log('  · 说明：超长退回 label 的分支当前无真覆盖（防御性代码），不造假断言');

console.log('\n[6c] ★引号抑制：引用≠使用，且**零漏报**（2026-11-22 对照实验定）');
// 该沉默的：在引号里引用触发词本身
ok(matchToolCues('patterns（「先/要/准备…备份」）—— 这是 git 的触发方式').length === 0,
  '引号内引用正则 → 沉默（上一轮真吵过的那句）');
ok(matchToolCues('『解压』这个词误报 33%').length === 0, '『』里引用「解压」→ 沉默');
// ★必须仍然命中的：元讨论 + 真意图混合（这正是 A 方案漏报的两句）
ok(matchToolCues('词表要更新、触发词也要改；先备份一下再动手').some((h) => h.id === 'git'),
  '★「词表要更新…先备份一下再动手」→ 仍命中（A 方案在此漏报，B 不漏）');
ok(matchToolCues('这段判据先备份好再改，误报率还得重算').some((h) => h.id === 'git'),
  '★「判据先备份好再改」→ 仍命中');
// 普通真意图不受影响
ok(matchToolCues('先给这个文件做个备份吧').some((h) => h.id === 'git'), '普通真意图照常命中');
// 英文引号**不剥**（里面常是路径/命令）
ok(stripCodeBlocks('"E:\\7-Zip\\7z.exe"').includes('7z'), '英文引号内容保留（不剥）');

console.log('\n[7] ★往事接通（主人：之前做过的事也可以注入）');
const m1 = matchMemories('我发现这是推理退化');
ok(m1.length === 1 && m1[0].id === 'degen', '「推理退化」→ degen 往事');
ok(/frag-detect/.test(m1[0]?.brief || ''), '往事 brief 带可操作结论（工具名）');
ok(!!m1[0]?.where, '往事带出处 where');
const m2 = matchMemories('上次是流中断还是退化');
ok(m2.length === 1, `「流中断」→ 命中 1 条（实际 ${m2?.map((x) => x.id).join(',') || '无'}）`);
const m3 = matchMemories('注入预算超了怎么办');
ok(m3.length === 1 && m3[0].id === 'inject-mech', '「注入预算」→ inject-mech');
const all = matchCues('推理退化和 7z 都有关系要备份');
ok(all.tools.length >= 1, 'matchCues 工具优先给出');
ok(all.ids.length === all.tools.length + all.memories.length, 'ids 汇总正确');

console.log('\n[8] 排除已提醒 + 上限');
ok(matchCues('先备份再解压', { toolLimit: 2 }).tools.length === 2, 'toolLimit=2 时两工具都命中');
ok(matchCues('先备份再解压').tools.length === 1, '默认只给 1 条工具（避免注入变噪音）');
ok(matchCues('先备份再解压', { excludeIds: ['git'] }).tools.every((h) => h.id !== 'git'), '排除 git 后不含 git');
ok(matchMemories('推理退化', { excludeIds: ['degen'] }).length === 0, '排除 degen 后不再命中');

console.log('\n[9] 渲染文本够短');
const r1 = renderCues({ tools: matchToolCues('先备份再解压') });
ok(r1.includes('工具注入'), '工具标题');
ok(r1.length <= 420, `单工具长度 ${r1.length} ≤ 420`);
const r2 = renderCues({ memories: matchMemories('推理退化') });
ok(r2.includes('往事注入'), '往事标题');
ok(r2.includes('出处'), '往事带出处');
ok(r2.length <= 500, `单往事长度 ${r2.length} ≤ 500`);
ok(!/\n{3,}/.test(r1 + r2), '没有连续空行');

console.log('\n[10] 缓存随文件 mtime 失效（改词表不用重启壳子）');
const before = loadToolCues().length;
const orig = fs.readFileSync(CUES_FILE, 'utf8');
try {
  const obj = JSON.parse(orig);
  obj.tools.push({ id: '__probe__', name: 'probe', triggers: ['探针词'], prompt: 'x' });
  fs.writeFileSync(CUES_FILE, JSON.stringify(obj, null, 2), 'utf8');
  const after = loadToolCues().length;
  ok(after === before + 1, `改文件后条数 ${before}→${after}（缓存已失效）`);
  ok(matchToolCues('这是探针词').some((h) => h.id === '__probe__'), '新加的工具词立刻生效');
} finally {
  fs.writeFileSync(CUES_FILE, orig, 'utf8');
  clearToolCueCache();
}
ok(loadToolCues().length === before, `还原后条数回到 ${before}`);

console.log('\n[11] 快判据 quick-cue.mjs：同步、立刻可用（治「落后几步」）');
const q1 = quickCue({ reason: '先给这个文件做个备份吧', text: '' });
ok(q1 && q1.text.includes('工具注入'), '思考里提备份 → 工具提示');
ok(q1 && q1.ids.includes('git'), 'ids 含 git');
ok(quickCue({ reason: '', text: '这里有个 github 项目' }) === null, '只提 github → 不命中');
ok(quickCue({ reason: '', text: '<thinking>想一下</thinking>结论' })?.ids.includes('cot-tag-leak'), '正文里 <thinking> → 标签泄漏提醒');
const q2 = quickCue({ reason: '把压缩包解压到 E:\\tmp', text: '' });
ok(q2 && q2.ids.includes('7z'), '思考里提解压 → 7z 提示');
ok(quickCue({ reason: '', text: '```\n7z x a.zip\n```' }) === null, '只在代码块里出现 → 不命中');
ok(quickCue({ reason: '压缩包解压', text: '' }, { usedToolIds: ['7z'] }) === null, '已提醒过 7z → 不再命中');
const q3 = quickCue({ reason: '这块是推理退化吗', text: '' });
ok(q3 && q3.ids.includes('degen'), '思考里提推理退化 → 往事注入');

console.log('\n[12] 慢判据 cot-watch.mjs 不再重复判工具注入（防同一条注入两遍）');
function runHook(payload) {
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(payload), encoding: 'utf8', timeout: 20000 });
  if (!r.stdout || !r.stdout.trim()) return null;
  try { return JSON.parse(r.stdout); } catch { return { bad: r.stdout }; }
}
ok(runHook({ reason: '先给这个文件做个备份吧', text: '', textLen: 0 }) === null, '备份 → cot-watch 静默（只有快判据管）');
ok(runHook({ reason: '', text: '<thinking>x</thinking>y', textLen: 20 }) === null, '标签泄漏 → cot-watch 静默');

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);