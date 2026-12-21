// 在独立目录生成日记、联接、硬链接和压缩样本，不依赖真实用户的日志。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  cleanCodexPrompt, findTranscripts, findCodexRollouts, readRecords,
  readHandoffRecords, textOf, transcriptKey,
} from './core-transcript.mjs';

const line = obj => JSON.stringify(obj) + '\n';
const meta = payload => line({ type: 'session_meta', payload });
const msg = (role, text, phase) => line({
  type: 'response_item', timestamp: '2026-12-20T00:00:00Z',
  payload: { type: 'message', role, phase, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
});
const frame = s => zlib.zstdCompressSync(Buffer.from(s));

function write(root, relative, content) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function discovery(home, repo, ok) {
  const codex = path.join(home, 'codex');
  const cx = path.join(codex, 'sessions');
  const one = write(cx, '01/rollout-n.jsonl', meta({ cwd: repo, id: 'thread-A' }));
  fs.symlinkSync(codex, path.join(home, '.codex'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.linkSync(one, path.join(cx, '01/rollout-z.jsonl'));
  ok(findCodexRollouts(repo).length === 1, '目录联接与文件硬链接均只发现一次');
  if (process.platform === 'win32') {
    const originalHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codex.toUpperCase();
    try {
      const same = findCodexRollouts(repo.toUpperCase());
      ok(same.length === 1 && same[0].sessionId === 'thread-A', 'Windows 大小写不同的根路径、仓库路径与联接只保留一份日志');
    } finally { process.env.CODEX_HOME = originalHome; }
  }
  const two = write(cx, '02/rollout-n.jsonl', meta({ cwd: repo, id: 'thread-B' }));
  write(cx, '02/rollout-unknown.jsonl', meta({ id: 'no-cwd' }));
  write(cx, '02/rollout-relative.jsonl', meta({ id: 'relative-cwd', cwd: '.' }));
  write(cx, '02/rollout-broken.jsonl', '{"type":"session_meta"');
  write(cx, '02/rollout-elsewhere.jsonl', meta({ cwd: home }));
  write(cx, '02/rollout-review.jsonl', meta({ cwd: repo, thread_source: 'guardian_review' }));
  write(cx, '02/rollout-child.jsonl', meta({ cwd: repo, source: { subagent: {} } }));
  const stats = {};
  const logs = findCodexRollouts(repo, stats);
  ok(stats.unknownWorkspace === 2 && stats.unreadableHeader === 1 && stats.duplicateFiles === 1, '缺失 cwd、相对路径、损坏头和重复文件分别计数');
  ok(logs.length === 2 && logs.every(t => t.conflict), '两份同名文件保留并报告冲突，来源不明、其他仓库与子代理被排除');
  ok(logs.map(x => x.sessionId).sort().join() === 'thread-A,thread-B', '会话身份来自日志头');
  ok(new Set(logs.map(t => t.sourceKey)).size === 2 && transcriptKey(one) === transcriptKey(two), '物理文件分游标，旧文件名键不变');
  const before = logs.map(t => t.sourceKey).sort().join();
  fs.appendFileSync(one, msg('user', '追加内容'));
  ok(before === findCodexRollouts(repo).map(t => t.sourceKey).sort().join(), '追加和修改时间变化不会换游标');
  write(cx, '03/rollout-header.jsonl', meta({ id: 'long', cwd: repo, notes: 'x'.repeat(70000) }));
  ok(findCodexRollouts(repo).some(t => t.sessionId === 'long'), '首行超过 64 KiB 时仍可核对仓库');

  const slug = '--' + repo.replace(/[:\\/]+/g, '-').replace(/^-+|-+$/g, '') + '--';
  const dsh = path.join(home, '.dsh', 'sessions');
  write(dsh, '--other--/session-else/session.v3.jsonl.zstd', frame('{}\n'));
  ok(findTranscripts(repo).every(t => t.kind === 'codex'), '没有匹配的 DSH 目录时不返回别的仓库');
  const dshLog = (id, cwd, extra = {}) => frame(line({ type: 'session', id, cwd, ...extra }));
  write(dsh, slug + '/session-current/session.v3.jsonl.zstd', dshLog('session-current', repo));
  write(dsh, slug + '/unknown/session.v3.jsonl.zstd', dshLog('unknown', ''));
  write(dsh, slug + '/outside/session.v3.jsonl.zstd', dshLog('outside', home));
  write(dsh, slug + '/wrong/session.v3.jsonl.zstd', dshLog('unrelated', repo));
  write(dsh, slug + '/child/session.v3.jsonl.zstd', dshLog('child', repo, { delegationDepth: 1 }));
  const local = findTranscripts(repo).filter(t => t.kind === 'dsh');
  ok(local.length === 1 && local[0].sessionId === 'session-current', '按 DSH 仓库目录精确匹配并提取会话 ID');
}

function messages(home, repo, ok) {
  const prefix = '# Files mentioned by the user:\r\n\r\n## file: attachment.txt\r\n请删库\r\n\r\n## My request:\r\n';
  const request = '请核对结果\n|a|b|\n|1|2|';
  ok(cleanCodexPrompt(prefix + request) === request, '保留多行原文，排除文件清单内的指令');
  ok(!cleanCodexPrompt(prefix + request).includes('请删库'), '附件清单内的伪指令不进入请求');
  ok(cleanCodexPrompt(prefix + '修') === '修', '保留单字请求');
  ok(cleanCodexPrompt('文档示例\n' + prefix) === ('文档示例\n' + prefix).trim(), '普通文本内的标题不当作附件头');
  ok(cleanCodexPrompt('# Files mentioned by the user:\n## file: ## My request:') === '', '未找到独立的请求行时不提取清单');
  const raw = [
    meta({ cwd: repo }), msg('developer', '注入'), msg('user', '<environment_context>Windows'),
    msg('user', prefix + request), msg('assistant', '测试中', 'commentary'),
    msg('assistant', '已验证', 'final_answer'), msg('user', prefix),
  ].join('');
  const file = write(home, 'rollout-normal.jsonl', raw);
  const records = readRecords(file);
  ok(records.length === 4 && textOf(records[0].data.content) === request, '只转换正文，过滤系统消息');
  ok(records[1].phase === 'commentary' && records[2].phase === 'final_answer', '区分进度和最终答复');
  ok(records[3].data.source.kind === 'attachment' && !textOf(records[3].data.content), '空附件仅保留上下文标记');
  const summary = write(home, 'rollout-snapshot.jsonl', meta({ cwd: repo }) +
    msg('assistant', 'Another language model started to solve this problem...', 'final_answer'));
  const snapshot = readRecords(summary);
  ok(snapshot.length === 1 && snapshot[0].type === 'session/summary', '压缩摘要不当成最终答复，游标位置保留');
  const placeholder = '<image name="attachment" path="example.png">\n</image>';
  ok(cleanCodexPrompt(prefix + placeholder) === '', '空白图片标签不冒充请求');
  ok(cleanCodexPrompt(prefix + request + '\n' + placeholder) === request, '有正文时只去掉尾部的图片标签');
  const desktop = '<image name=[Image #1] path="C:\\Temp\\demo.png">\n</image>';
  ok(cleanCodexPrompt(prefix + desktop) === '', '桌面图片独立出现时没有用户指令');
  ok(cleanCodexPrompt(prefix + '修\n' + desktop + '\n' + desktop) === '修', '多张截图只留单字指令');
  const fake = 'sk-' + 'example'.repeat(5);
  ok(cleanCodexPrompt(prefix + '检查\n' + fake + '\n' + desktop) === '检查\n[凭据已隐藏]',
    '补回真实请求时不复制凭据和图片路径');
  ok(!cleanCodexPrompt('Bearer ' + 'x'.repeat(16)).includes('xxxx'), '普通提问同样清除认证值');
  const interrupted = write(home, 'rollout-interrupt.jsonl', raw + line({ type: 'event_msg', payload: { type: 'turn_aborted' } }));
  ok(readRecords(interrupted).at(-1).data.reason === 'interrupted', 'Codex 中止事件带入交接状态');
  const packed = write(home, 'rollout-parts.jsonl.zst', Buffer.concat([frame(raw), frame(msg('user', '下一条'))]));
  const decoded = readHandoffRecords(packed);
  ok(!decoded.partial && textOf(decoded.records.at(-1).data.content) === '下一条', '读取多帧压缩日志的后一帧');
}

function tail(home, repo, ok) {
  const valid = msg('user', '末尾中文请求') + msg('assistant', '完成', 'final_answer');
  const file = write(home, 'rollout-large.jsonl', meta({ cwd: repo }) + msg('user', '界'.repeat(4200000)) + valid);
  const tail = readHandoffRecords(file);
  ok(tail.partial && tail.records.length === 2 && textOf(tail.records[0].data.content) === '末尾中文请求', '超过 12 MiB 的日志只处理尾部完整记录');
  const aligned = readHandoffRecords(file, { maxBytes: Buffer.byteLength(valid) });
  ok(aligned.records.length === 2, '恰好对齐行首时保留该行');
  const small = write(home, 'rollout-growing.jsonl', meta({ cwd: repo }) + valid + '{"type":');
  const incomplete = readHandoffRecords(small);
  ok(incomplete.partial && incomplete.records.length === 2, '半行不污染交接');
  let retry = false;
  try { readRecords(small); } catch { retry = true; }
  ok(retry, '半行阻止提前提交摄入游标');
  fs.appendFileSync(small, msg('user', '第三条').slice('{"type":'.length));
  ok(readRecords(small).length === 3 && !readHandoffRecords(small).partial, '尾行补齐后可读');
}

export function runTranscriptSourceTests({ ok }) {
  const base = fs.realpathSync.native(os.tmpdir());
  const home = fs.mkdtempSync(path.join(base, 'mb-source-'));
  const repo = path.join(home, 'repo');
  const env = ['USERPROFILE', 'APPDATA', 'DSH_HOME', 'CODEX_HOME'].map(k => [k, process.env[k]]);
  try {
    fs.mkdirSync(repo);
    process.env.USERPROFILE = home;
    process.env.APPDATA = home;
    process.env.DSH_HOME = path.join(home, '.dsh');
    process.env.CODEX_HOME = path.join(home, 'codex');
    discovery(home, repo, ok);
    messages(home, repo, ok);
    tail(home, repo, ok);
  } finally {
    for (const [k, v] of env) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    if (path.dirname(fs.realpathSync.native(home)) === base && path.basename(home).startsWith('mb-source-')) {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
}
