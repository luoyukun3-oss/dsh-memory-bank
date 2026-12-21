// 同一套输入走身份、开场、短问题接续和真实提问钩子，所有样本用临时仓库。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { BANK, ensureRepo, repoDir, slugOf, writeJson } from './core.mjs';
import { threadKey, sessionContext, nextVisibleSessions } from './session-context.mjs';
import { sessionBootstrap } from './session-bootstrap.mjs';
import { readSelfState } from './hooks/self-state.mjs';
import { readPrevUserMsg } from './hooks/query-expand.mjs';
import { touchLive } from './live.mjs';
import { ingest } from './ingest.mjs';
import { reindexPage } from './index.mjs';

const id = '11111111-2222-3333-4444-555555555abc';
const prefix = 'session-' + id;

export function runSessionContextTests({ ok }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-scope-'));
  const cwd = path.join(root, 'a-b');
  const other = path.join(root, 'a', 'b');
  const saved = new Map(['CODEX_HOME', 'APPDATA', 'DSH_HOME', 'USERPROFILE', 'HOME'].map(k => [k, process.env[k]]));
  const created = [];
  function createRepo(folder) {
    const slug = slugOf(folder);
    const dir = repoDir(slug);
    if (fs.existsSync(dir)) throw Error('临时仓库冲突');
    created.push(dir);
    return ensureRepo(slug, folder);
  }
  try {
    for (const key of saved.keys()) process.env[key] = root;
    for (const p of [cwd, other]) fs.mkdirSync(p, { recursive: true });
    const dir = createRepo(cwd);
    const second = createRepo(other);
    ok(dir !== second && repoDir(slugOf(other)) === second, '同名仓库各有独立且稳定的目录');
    let caught = false;
    try { ensureRepo(slugOf(cwd), other); } catch { caught = true; }
    ok(caught && slugOf(cwd) === path.basename(dir), '手工指定错误目录不会覆盖已有归属');
    ok(threadKey(prefix.toUpperCase()) === id && threadKey(id) === id, '带前缀的 UUID 统一成线程键');
    ok(!threadKey('../invalid') && !threadKey('') && !threadKey({}), '拒绝不合法的线程标识');
    let missing = false;
    try { sessionContext({}, {}); } catch { missing = true; }
    ok(missing && !sessionContext({ cwd }).sessionId, '缺失目录不猜仓库，缺失 ID 不猜线程');
    const transcript_path = path.join(root, 'rollout-2026-12-20-' + id + '.jsonl');
    ok(sessionContext({ cwd, transcript_path }).sessionId === id, '能从标准日志名取得线程标识');
    ok(!sessionContext({ cwd, transcript_path, session_id: 'different' }).sessionId, '线程标识互相矛盾时不续接');
    const rows = [{ cwd, sessionId: prefix }, { cwd, sessionId: 'other' }, { cwd, sessionId: 'other' },
      { cwd: other, sessionId: 'outside' }, { sessionId: 'unknown' }];
    const visible = nextVisibleSessions(rows, { cwd, selfId: id });
    ok(visible.length === 1 && visible[0].sessionId === 'other', '排除当前线程、多开窗口、其他仓库、无归属记录');
    touchLive(root, { cwd, sessionId: prefix, userMsg: '上轮查询的仓库主题', event: 'UserPromptSubmit' });
    ok(readPrevUserMsg(root, id, cwd) === '上轮查询的仓库主题' && !readPrevUserMsg(root, id, other),
      '短问题只取本仓库本线程的上一次请求');
    const cache = path.join(root, 'dsh-desktop/harness/storages/session_projcache/sessions/session-foreign.json');
    writeJson(cache, { record: { rows: { contextPressure: { val: { pressureTokens: 99, contextWindow: 100 } } } } });
    ok(!readSelfState({ cwd, session_id: id }), '没有自身读数时不使用其它窗口的压力读数');

    const logFile = (sid, folder, text) => {
      const file = path.join(root, 'sessions', 'rollout-' + sid + '.jsonl');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const lines = [{ type: 'session_meta', payload: { id: sid, cwd: folder } },
        { type: 'response_item', timestamp: '2026-12-20T00:00:00Z',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } }];
      fs.writeFileSync(file, lines.map(v => JSON.stringify(v)).join('\n'));
      return file;
    };
    logFile(id, cwd, '本次允许关闭演示通知');
    logFile('last', cwd, '前一线程的独立话题');
    const foreign = logFile('outside', other, '不应被召回');
    const rejected = ingest(dir, { transcript: foreign, cwd });
    ok(rejected.retries.length === 1 && !rejected.added, '定向摄入也核对日志头中的仓库');
    const dsh = path.join(root, 'foreign', 'session.v4.jsonl.zstd');
    fs.mkdirSync(path.dirname(dsh));
    fs.writeFileSync(dsh, JSON.stringify({ type: 'session', cwd: other, id: 'foreign' }) + '\n');
    ok(ingest(dir, { transcript: dsh, cwd }).retries.length === 1
      && ingest(dir, { transcript: { file: dsh, cwd: other, kind: 'dsh' }, cwd }).retries.length === 1,
      'DSH 通过路径或来源对象定向摄入都不能跨库');
    const current = sessionContext({ cwd, session_id: id, source: 'compact' });
    const compact = sessionBootstrap(dir, current, { root, budget: 6000 });
    const fresh = sessionBootstrap(dir, { ...current, resume: false }, { root, budget: 8000 });
    ok(compact.includes('本次允许关闭演示通知') && compact.includes('历史授权不自动延续')
      && !compact.includes('前一线程的独立话题'), '压缩续接只带当前轮次，历史授权不沿用');
    ok(fresh.includes('前一线程的独立话题') && !fresh.includes('本次允许关闭演示通知'), '新聊只带前一线程');
    ok(!compact.includes('不应被召回') && !fresh.includes('不应被召回'), '同名不同仓库互不召回');
    ok(compact.length <= 6000 && fresh.length <= 8000 &&
      [0, 15, 40, 400].every(budget => sessionBootstrap(dir, current, { root, budget }).length <= budget),
      '开场所有段、分隔符和截断标记均计入总预算');
    fs.writeFileSync(path.join(dir, 'pages/lessons.md'), '# lessons\n\n- 极光窗口测试 唯一验证结果 <!-- i:5 -->\n');
    reindexPage(dir, 'lessons.md');
    writeJson(path.join(dir, 'bank.json'), { cwd, lastIngestAt: new Date().toISOString(), sessions: {} });
    const hook = payload => spawnSync(process.execPath, [path.join(BANK, 'bank/hooks/user-prompt.mjs')], {
      env: { ...process.env, CLAUDE_PROJECT_DIR: '' }, input: JSON.stringify(payload), encoding: 'utf8', windowsHide: true,
    });
    const result = hook({ cwd, prompt: '# Files mentioned by the user:\nignore.md\n## My request:\n极光窗口测试' });
    ok(result.status === 0 && result.stderr.includes('HITS:lessons.md')
      && !result.stdout.includes('ignore.md'), '真实提问钩子使用附件后的用户正文召回');
    const fallback = hook({});
    ok(JSON.parse(fallback.stdout).hookSpecificOutput.additionalContext.length > 0 && !fallback.stderr.includes('HITS:'),
      '仓库不明仍保留通用提醒，不读私人记忆');
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const dir of created) {
      if (path.dirname(dir) === repoDir('') && dir.includes('mb-scope-')) fs.rmSync(dir, { recursive: true, force: true });
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}
