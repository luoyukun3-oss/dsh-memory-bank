// ============================================================================
// findTranscripts 多根合并测试（2026-09-30 建）
//
// 起因：官方桌面版（DeepSeek Harness 0.2）把会话写在 ~/.dsh/sessions，
// 而 findTranscripts 只扫 DSH_HOME 或 %APPDATA%\dsh-desktop\harness\sessions
// —— 后果是「用户跟官方版聊的内容永远进不了记忆库」。
//
// 本测试不碰真实环境：在系统临时目录造两个假 harness home，各放一个假会话文件，
// 再断言两个根里的文件都能被找到、重复根会去重、不存在的根会被忽略。
// ============================================================================
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findTranscripts, readRecords, transcriptHomes, transcriptKey } from './core.mjs';

export function runTranscriptTests({ ok }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-ft-'));
  const mkRoot = (name, slug, sid) => {
    const dir = path.join(tmp, name, 'sessions', slug, sid);
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'session.v9.jsonl.zstd');
    const cwd = slug === '--E-2--' ? 'E:\\2' : 'C:\\other';
    fs.writeFileSync(f, JSON.stringify({ type: 'session', id: sid, cwd }) + '\n');
    return f;
  };
  const rootA = path.join(tmp, 'rootA');
  const rootB = path.join(tmp, 'rootB');
  const fA = mkRoot('rootA', '--E-2--', 'sess-A');
  const fB = mkRoot('rootB', '--E-2--', 'sess-B');
  const other = mkRoot('rootB', '--C-other--', 'sess-C');

  // 1. 两个额外根都被认到
  const homes = transcriptHomes([rootA, rootB]);
  ok(homes.includes(path.resolve(rootA)) && homes.includes(path.resolve(rootB)),
    '两个额外根都进了 home 列表', JSON.stringify(homes.map((h) => h.replace(tmp, '…'))));

  // 2. 合并后两个根里的会话都能被找到（核心断言）
  const list = findTranscripts('E:\\2', [rootA, rootB]);
  const files = list.map((x) => x.file);
  ok(files.includes(fA), 'A 根里的会话被找到');
  ok(files.includes(fB), 'B 根里的会话被找到（这就是修复点）');
  ok(!files.includes(other), '有多个仓库时只发现当前仓库的会话');
  ok(findTranscripts(path.join(tmp, 'missing'), [rootA, rootB]).length === 0,
    '仓库不存在时保持空列表，不读取相邻仓库的日志');
  ok(list.every((x) => typeof x.dirName === 'string' && x.mtime > 0 && x.size > 0),
    '返回结构不变（file/size/mtime/dirName）');

  // 3. 排序仍是 mtime 倒序
  const sorted = list.map((x) => x.mtime);
  ok(sorted.every((v, i) => i === 0 || sorted[i - 1] >= v), '按 mtime 倒序');

  // 4. 重复根去重
  const dup = transcriptHomes([rootA, rootA]);
  ok(dup.filter((h) => h.startsWith(tmp)).length === 1, '重复根只算一次');

  // 5. 不存在的根被忽略
  const ghost = transcriptHomes([path.join(tmp, 'nope')]);
  ok(!ghost.some((h) => h.includes('nope')), '不存在的根被忽略');

  // 6. 不传第二参数时行为不变（向后兼容）
  const legacy = transcriptHomes();
  ok(Array.isArray(legacy), '不传 extra 时照样返回数组（默认的 harness home）', JSON.stringify(legacy.map((h) => h.replace(process.env.USERPROFILE || 'x', '~'))));

  // ——— 7. Codex rollout（2026-12-15 兼容）———
  // 造一个假 CODEX_HOME：同一天两个 rollout（父目录都是 2026/12/15 ⇒ 目录名会撞键）
  const cxHome = path.join(tmp, 'codex');
  const cxDir = path.join(cxHome, 'sessions', '2026', '12', '15');
  fs.mkdirSync(cxDir, { recursive: true });
  const cxRec = (timestamp, type, payload) => JSON.stringify({ timestamp, type, payload });
  const mkRollout = (name, meta, msgs) => {
    const f = path.join(cxDir, name);
    fs.writeFileSync(f, [cxRec('2026-12-15T09:00:00.000Z', 'session_meta', meta), ...msgs].join('\n') + '\n');
    return f;
  };
  const msgs = [
    cxRec('2026-12-15T09:00:01.000Z', 'response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '【下面这些记忆怎么用】hook 注入' }] }),
    cxRec('2026-12-15T09:00:02.000Z', 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for E:\\2\n\n<INSTRUCTIONS>…' }] }),
    cxRec('2026-12-15T09:00:03.000Z', 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '把背景换成视频' }] }),
    cxRec('2026-12-15T09:00:04.000Z', 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已换。' }] }),
  ];
  const cxUser = mkRollout('rollout-2026-12-15T09-00-00-aaaa.jsonl', { cwd: 'E:\\2', thread_source: 'user', source: 'vscode' }, msgs);
  const cxUser2 = mkRollout('rollout-2026-12-15T10-00-00-bbbb.jsonl', { cwd: 'E:\\2', thread_source: 'user' }, msgs);
  const cxGuard = mkRollout('rollout-2026-12-15T09-03-01-cccc.jsonl',
    { cwd: 'E:\\2', thread_source: 'guardian_review', source: { subagent: { other: 'guardian' } } }, msgs);
  const cxOther = mkRollout('rollout-2026-12-15T09-04-00-dddd.jsonl', { cwd: 'C:\\other', thread_source: 'user' }, msgs);
  const prevHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = cxHome;
  let cxList;
  try { cxList = findTranscripts('E:\\2'); } finally {
    if (prevHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevHome;
  }
  const cxFiles = cxList.map((x) => x.file);
  ok(cxFiles.includes(cxUser) && cxFiles.includes(cxUser2), 'Codex rollout 被找到（按 session_meta.cwd 匹配）');
  ok(!cxFiles.includes(cxGuard), '审批子代理线程（guardian_review）被跳过');
  ok(!cxFiles.includes(cxOther), '别的仓库的 rollout 被 cwd 过滤掉');
  ok(transcriptKey(cxUser) !== transcriptKey(cxUser2) && !transcriptKey(cxUser).includes(path.sep),
    'Codex 的 key 用 rollout 文件名（同一天不撞键）', transcriptKey(cxUser));
  ok(transcriptKey(fA) === 'sess-A', 'DSH 的 key 仍是会话目录名（行为不变）', transcriptKey(fA));
  const cxRecs = readRecords(cxUser);
  ok(cxRecs.length === 2 && cxRecs[0].type === 'user/message' && cxRecs[0].data.source.kind === 'user'
    && cxRecs[0].data.content[0].text === '把背景换成视频' && cxRecs[1].type === 'assistant/message',
    'readRecords 转成 DSH 形状，跳过 developer 与 AGENTS.md 注入', JSON.stringify(cxRecs.map((r) => r.type)));

  fs.rmSync(tmp, { recursive: true, force: true });
}
