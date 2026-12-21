// 只在临时仓库重放合成会话。不读取实际用户的账号、会话或应用配置。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ingest } from './ingest.mjs';
import { loadCursors, prepareSource } from './ingest-cursor.mjs';
import { zh } from './core.mjs';

const base = Date.parse('2026-12-19T04:05:00.000Z');
const message = (n, text, role = 'user', phase) => ({
  timestamp: new Date(base + n).toISOString(),
  type: 'response_item',
  payload: { type: 'message', role, phase, content: [{ type: 'input_text', text }] },
});
const header = { type: 'session_meta', payload: { cwd: 'E:\\2', id: 'test-case' } };
const dshHeader = id => ({ type: 'session', id, cwd: header.payload.cwd });
const key = 'rollout-recovery-case';
const fileText = rows => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
const journalDay = 'journal/2026-12-19.md';

function fixture(run) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-ingest-check-'));
  const file = path.join(tmp, key + '.jsonl');
  const write = (name, value) => fs.writeFileSync(path.join(tmp, name),
    typeof value === 'string' ? value : JSON.stringify(value));
  const read = name => fs.readFileSync(path.join(tmp, name), 'utf8');
  const json = name => JSON.parse(read(name));
  const replay = rows => {
    if (rows) fs.writeFileSync(file, fileText([header, ...rows]));
    return ingest(tmp, { transcript: file });
  };
  try {
    fs.mkdirSync(path.join(tmp, 'journal'));
    fs.mkdirSync(path.join(tmp, 'pages'));
    write('pages/inbox.md', '# 手工收件箱\n');
    write('index.json', { docs: [{ id: 'handbook', text: '手工索引' }] });
    write('bank.json', { cwd: 'E:\\2', sessions: {} });
    write('state.json', { offsets: {}, stamps: {} });
    run({ tmp, file, write, read, json, replay });
  } finally {
    if (path.dirname(tmp) === path.resolve(os.tmpdir()) && path.basename(tmp).startsWith('bank-ingest-check-')) {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}

export function runIngestRecoveryTests({ ok }) {
  runInterruptedWrites({ ok });
  runLegacySources({ ok });
  fixture(({ file, read, json, replay }) => {
    const rows = [message(1, '最初的问题')];
    replay(rows);
    const before = read('state.json');
    rows.push(message(2, '新增问题'));
    fs.writeFileSync(file, fileText([header, ...rows]));
    const original = fs.readFileSync;
    let first;
    try {
      fs.readFileSync = (name, ...args) => {
        if (name === file) throw new Error('模拟瞬时读取失败');
        return original(name, ...args);
      };
      first = replay();
    } finally { fs.readFileSync = original; }
    ok(first.retries.length === 1 && read('state.json') === before, '第一次读取失败，不推进偏移或指纹');
    ok(replay().added === 1 && replay().added === 0, '指纹未再变化，第二次补入且不重复');
    const completed = json('state.json').offsets[key];
    fs.appendFileSync(file, '{"type":');
    ok(replay().retries.length === 1 && json('state.json').offsets[key] === completed, '末行尚未写完，不推进游标');
    ok(replay([...rows, message(3, '写完的一行')]).added === 1, '修复尾行后仅新增一条');
  });

  fixture(({ file, read, write, json, replay }) => {
    const missing = '# Files mentioned by the user:\nignored.md\n## My request:\n我喜欢在图中标明位置再检查';
    const legacy = '旧游标之后仍要保留的用户消息';
    const rows = [
      message(1, missing),
      message(2, legacy),
      message(3, '旧进度', 'assistant', 'commentary'),
      message(4, '旧结论', 'assistant', 'final_answer'),
    ];
    fs.writeFileSync(file, fileText([header, ...rows]));
    const st = fs.statSync(file);
    write('bank.json', { sessions: { [key]: { lastActivity: base + 4, records: 3 } } });
    write('state.json', { offsets: { [key]: 3 }, stamps: { [key]: st.size + ':' + st.mtimeMs } });
    write(journalDay, '# 人工保留\n\n## 会话 ' + key + '（本次处理 3 条记录）\n- **[用户]** '
      + zh(new Date(base + 2)) + ' ' + legacy + '\n- [助手] 旧结论\n附加手工备注\n');
    write('index.json', { docs: [{ id: 'journal/' + key + '/' + (base + 2), text: legacy }] });
    const stats = replay();
    const journal = read(journalDay);
    ok(stats.upgraded === 1 && stats.added === 1 && stats.indexed === 1, '指定旧会话可定向补回附件后的真实请求');
    ok(journal.includes('附加手工备注') && !journal.includes('ignored.md') && journal.includes('图中标明位置'), '保留手工内容，不摄入附件元数据');
    ok(journal.split(legacy).length === 2 && journal.split('旧结论').length === 2, '旧用户和助手记录只保留一次');
    ok(read('pages/inbox.md') === '# 手工收件箱\n', '历史修补不重复投递偏好');
    ok(json('state.json').offsets[key] === 4 && replay().added === 0, '游标换算成新版记录数，立即重跑无新增');
    const next = replay([...rows, message(5, '后续新问题'), message(6, '真实后续结论', 'assistant', 'final_answer')]);
    ok(next.added === 1 && read(journalDay).includes('真实后续结论'), '迁移后可正常追加新消息');
  });

  fixture(({ file, tmp, read, json, replay }) => {
    const rows = [message(1, '我喜欢先看测试再处理问题'), message(2, '保留答复', 'assistant', 'final_answer')];
    fs.writeFileSync(file, fileText([header, ...rows]));
    const original = fs.renameSync;
    let failed = false;
    try {
      fs.renameSync = (from, to) => {
        if (to === path.join(tmp, 'index.json')) throw new Error('模拟索引写入中断');
        return original(from, to);
      };
      replay();
    } catch (error) {
      if (!error.message.includes('模拟索引')) throw error;
      failed = true;
    } finally { fs.renameSync = original; }
    ok(failed && !json('state.json').stamps[key], '写入中断没有提交游标');
    replay();
    ok(read(journalDay).split('先看测试').length === 2 && read(journalDay).split('保留答复').length === 2, '索引失败重试不重复用户行和答复');
    ok(json('index.json').docs.filter(d => d.kind === 'journal').length === 1, '重试后缺失索引补齐一次');
    ok(read('pages/inbox.md').split('先看测试').length === 2, '重试后候选只投递一次');
  });

  fixture(({ file, tmp, json, read, replay }) => {
    replay([message(1, '同一毫秒消息一'), message(1, '同一毫秒消息二')]);
    const docs = json('index.json').docs;
    ok(docs.length === 3 && new Set(docs.map(d => d.id)).size === 3, '同毫秒不同用户消息不覆盖原索引');
    const dsh = path.join(tmp, 'other.jsonl');
    const hit = { type: 'hook/result', time: base, data: { stderrSummary: 'HITS:a,b' } };
    fs.writeFileSync(dsh, fileText([dshHeader(path.basename(tmp)), hit]));
    ingest(tmp, { transcript: dsh });
    fs.appendFileSync(dsh, fileText([{ type: 'session', time: base + 1 }]));
    ingest(tmp, { transcript: dsh });
    ok(json('cooccur.json').a.b === 1, '同一命中集只累计一次');
    const bytes = read(journalDay);
    ingest(tmp, { transcript: file, full: true });
    ok(read(journalDay) === bytes, '显式重读不改写已有相同用户行');
  });

  fixture(({ file, tmp, json, read }) => {
    const other = path.join(tmp, 'more', key + '.jsonl');
    fs.mkdirSync(path.dirname(other));
    fs.writeFileSync(file, fileText([header, message(1, '原文件中的正文')]));
    fs.writeFileSync(other, fileText([header, message(1, '同名但独立的正文')]));
    function processSource(file, id, conflict) {
      const sourceKey = conflict ? key + '~' + id : key;
      const transcript = { file, sourceId: id, sourceKey, dirName: key, conflict, kind: 'codex' };
      return ingest(tmp, { transcript });
    }
    ok(processSource(file, 'a', false).added === 1, '原先独占的来源按原键摄入');
    ok(processSource(file, 'a', true).added === 0, '新增同名文件后原会话游标仍有效');
    const second = processSource(other, 'b', true);
    ok(second.added === 1 && second.conflicts.length === 1, '同名文件明确报告冲突，分别写入');
    ok(processSource(other, 'b', false).added === 0, '再次变成单文件后仍能接上各自游标');
    ok(Object.keys(json('state.json').offsets).length === 2 && read(journalDay).includes('同名但独立'), '同名文件各自只有一个游标');
  });

  fixture(({ replay, write, read, json }) => {
    const rows = [message(1, '同一句'), message(2, '同一句')];
    replay(rows.slice(0, 1));
    ok(replay(rows).added === 1 && read(journalDay).split('同一句').length === 3, '同秒重复的真实请求仍各记一次');
    const previous = read('state.json');
    write('index.json', '{"docs":[');
    let failed = false;
    try { replay([...rows, message(3, '索引损坏时不能覆盖')]); }
    catch (error) { failed = error instanceof SyntaxError; }
    ok(failed && read('index.json') === '{"docs":[' && read('state.json') === previous, '损坏的索引不会被兜底空库覆盖');
    ok(json('state.json').offsets[key] === 2, '失败后的会话原偏移仍可恢复');
  });

  fixture(({ read, json, replay }) => {
    const rows = [message(1, '第一天的问题'), message(86_400_001, '第二天的问题')];
    replay(rows);
    const second = read('journal/2026-12-20.md');
    ok(!read(journalDay).includes('第二天的问题') && second.includes('第二天的问题'), '按用户消息原始日期分日归档');
    const docs = json('index.json').docs.filter(d => d.kind === 'journal');
    ok(docs.length === 2 && docs[0].page !== docs[1].page, '跨日条目索引指向各自的流水页');
  });
}

// 只在本进程的同步用例中模拟目标文件提交失败，退出用例前必须恢复原生方法。
function interruptRename(target, run) {
  const original = fs.renameSync;
  const interrupted = new Error('模拟提交中断');
  try {
    fs.renameSync = (from, to) => {
      if (to === target) throw interrupted;
      return original(from, to);
    };
    run();
  } catch (error) {
    if (error !== interrupted) throw error;
    return true;
  } finally { fs.renameSync = original; }
  return false;
}

function runInterruptedWrites({ ok }) {
  fixture(({ tmp, read, json, replay }) => {
    const rows = [message(1, '我喜欢图里注明每条曲线的含义')];
    const failed = interruptRename(path.join(tmp, 'pages', 'inbox.md'), () => replay(rows));
    ok(failed && !json('state.json').stamps[key], '索引提交后收件箱失败，游标仍可重试');
    ok(replay().autoPaged === 1 && replay().autoPaged === 0, '收件箱写入失败后能补回候选，且仅投递一次');
    ok(read(journalDay).split('每条曲线').length === 2, '补投候选不会重复追加流水');
  });

  for (const target of ['cooccur.json', 'bank.json', 'state.json']) {
    fixture(({ tmp, json, read }) => {
      const file = path.join(tmp, 'dsh.jsonl');
      fs.writeFileSync(file, fileText([dshHeader(path.basename(tmp))]));
      const addHit = time => fs.appendFileSync(file, fileText([
        { type: 'hook/result', time, data: { stderrSummary: 'HITS:x,y' } },
      ]));
      const run = () => ingest(tmp, { transcript: file });
      addHit(base);
      run();
      addHit(base + 1);
      const before = read('state.json');
      const failed = interruptRename(path.join(tmp, target), run);
      ok(failed && read('state.json') === before, target + ' 中断不提前提交游标');
      addHit(base + 2);
      run();
      run();
      ok(json('cooccur.json').x.y === 3, target + ' 中断后追加，三次命中各记一次');
      ok(!fs.existsSync(path.join(tmp, 'state', 'ingest-counts-pending.json')), target + ' 重试完成后清除临时凭据');
    });
  }
}

function runLegacySources({ ok }) {
  fixture(({ tmp, json, write, read }) => {
    const main = path.join(tmp, 'session.v3.jsonl');
    const old = path.join(tmp, 'session.v2.jsonl');
    const request = (time, text) => ({
      type: 'user/message', time, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
    });
    fs.writeFileSync(main, fileText([dshHeader('history'), request(base, '历史问题')]));
    fs.writeFileSync(old, fileText([dshHeader('history'), request(base, '历史问题'), { type: 'session', time: base }]));
    const info = fs.statSync(main);
    const stamp = info.size + ':' + info.mtimeMs;
    const source = (file, id) => ({
      file, kind: 'dsh', sourceKey: 'history~' + id, dirName: 'history', sourceId: id, conflict: true,
    });
    const run = (file, id) => ingest(tmp, { transcript: source(file, id) });
    const auto = (file, id, full) => prepareSource(source(file, id), loadCursors(tmp), { explicit: false, full });
    ok(auto(old, 'old', true).deferred && auto(main, 'main', false).deferred,
      '新库遇到多个历史版本，保留全部来源等核对，不重复记账');
    const chosen = prepareSource(source(main, 'main'), loadCursors(tmp), { explicit: true, full: false });
    ok(chosen.key === 'history~main' && chosen.records.length === 2, '明确指定完整来源对象后可定向摄入其中一个版本');
    write('state.json', { offsets: { history: 2 }, stamps: { history: stamp } });
    write('bank.json', { cwd: header.payload.cwd, sessions: { history: { records: 2, lastActivity: base } } });
    const before = read('state.json');
    ok(run(old, 'old').deferred.length === 1 && read('state.json') === before, '同一目录的旧版本不冒领原游标');
    ok(run(main, 'main').added === 0 && json('state.json').ingestSources.history === 'main', '指纹吻合时识别原来源，无重复流水');
    fs.appendFileSync(main, fileText([request(base + 1, '新增问题')]));
    ok(run(main, 'main').added === 1 && run(main, 'main').added === 0, '确认来源后原键可持续增量追加');
    ok(run(old, 'old').deferred.length === 1 && Object.keys(json('state.json').offsets).length === 1, '旧版仍保留待核对，没有重灌历史');
  });
}
