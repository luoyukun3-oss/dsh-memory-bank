// Memory Bank · 轮内工具注入 单测（2026-11-21 建）
// 跑法：node E:\2\_dsh_memory\bank\test-tool-cue.mjs
// 覆盖：词边界 / 剥代码块 / 排除已提醒 / 渲染长度 / 端到端 spawn 判据 ④
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasTrigger, matchToolCues, renderToolCue, stripCodeBlocks, CUES_FILE, loadToolCues } from './tool-cues.mjs';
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
ok(tools.length >= 2, `词表条数 ${tools.length} ≥ 2`);
ok(tools.every((t) => t.id && t.name && t.prompt), '每条都有 id/name/prompt');
ok(tools.every((t) => !/应该装了|大概|估计/.test(t.prompt + (t.caution || ''))), '没有「应该装了」这类未验证措辞');

console.log('\n[2] ASCII 词边界（防 github/gzip/unzip 误命中）');
ok(hasTrigger('看看 github 上的项目', 'git') === false, 'github 不命中 git');
ok(hasTrigger('用 gzip 压缩', 'zip') === false, 'gzip 不命中 zip');
ok(hasTrigger('unzip 一下', 'zip') === false, 'unzip 不命中 zip');
ok(hasTrigger('用 git 提交', 'git') === true, '单独 git 命中');
ok(hasTrigger('装个 7z', '7z') === true, '7z 命中');
ok(hasTrigger('这是 17zip 格式', 'zip') === false, '17zip 不命中 zip');

console.log('\n[3] 中文词走子串（「备份文件」正是想提醒的）');
ok(hasTrigger('先备份一下文件', '备份') === true, '备份文件 命中');
ok(hasTrigger('把仓库存档', '存档') === true, '存档 命中');

console.log('\n[4] 剥代码块：代码里出现 = 已经在用了，不再提醒');
ok(stripCodeBlocks('```\n7z x a.zip\n```').trim() === '', '围栏块被剥掉');
ok(stripCodeBlocks('执行 `git status`').includes('git') === false, '行内代码被剥掉');
ok(matchToolCues('```\n7z x a.zip -o out\n```').length === 0, '只在代码块里出现 → 不命中');
ok(matchToolCues('先解压这个包').length === 1, '正文提到解压 → 命中');

console.log('\n[5] 排除已提醒 + 上限');
const both = matchToolCues('先备份再解压', { limit: 2 });
ok(both.length === 2, `limit=2 时两个工具都命中：${both.map((h) => h.id).join(',')}`);
ok(matchToolCues('先备份再解压').length === 1, '默认只给 1 条（避免注入变噪音）');
ok(matchToolCues('先备份再解压', { excludeIds: ['git'] }).length === 1, '排除 git 后只剩 1 条');
ok(matchToolCues('先备份再解压', { limit: 1 }).length === 1, 'limit=1 生效');

console.log('\n[6] 渲染文本够短（按默认 1 条算）');
const txt = renderToolCue(matchToolCues('先备份再解压'));
ok(txt.includes('工具注入'), '带标题');
ok(txt.length <= 340, `长度 ${txt.length} ≤ 340（实测 315 + 余量）`);
ok(!/\n{3,}/.test(txt), '没有连续空行');

console.log('\n[7] 快判据 quick-cue.mjs：同步、立刻可用（治「落后几步」）');
const q1 = quickCue({ reason: '先给这个文件做个备份吧', text: '' });
ok(q1 && q1.text.includes('工具注入'), '思考里提备份 → 工具提示');
ok(q1 && q1.ids.includes('git'), 'ids 含 git');
const q2 = quickCue({ reason: '', text: '这里有个 github 项目' });
ok(q2 === null, '只提 github → 不命中');
const q3 = quickCue({ reason: '', text: '<thinking>想一下</thinking>结论是这样' });
ok(q3 && q3.ids.includes('cot-tag-leak'), '正文里 <thinking> 标签 → 标签泄漏提醒');
const q4 = quickCue({ reason: '把压缩包解压到 E:\\tmp', text: '' });
ok(q4 && q4.ids.includes('7z'), '思考里提解压 → 7z 提示');
const q5 = quickCue({ reason: '', text: '```\n7z x a.zip\n```' });
ok(q5 === null, '只在代码块里出现 → 不命中');
const q6 = quickCue({ reason: '压缩包解压', text: '', }, { usedToolIds: ['7z'] });
ok(q6 === null, '已提醒过 7z → 不再命中');

console.log('\n[8] 慢判据 cot-watch.mjs 不再重复判工具注入（防同一条注入两遍）');
function runHook(payload) {
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(payload), encoding: 'utf8', timeout: 20000 });
  if (!r.stdout || !r.stdout.trim()) return null;
  try { return JSON.parse(r.stdout); } catch { return { bad: r.stdout }; }
}
ok(runHook({ reason: '先给这个文件做个备份吧', text: '', textLen: 0 }) === null, '备份 → cot-watch 静默（只有快判据管）');
ok(runHook({ reason: '', text: '<thinking>x</thinking>y', textLen: 20 }) === null, '标签泄漏 → cot-watch 静默');

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);