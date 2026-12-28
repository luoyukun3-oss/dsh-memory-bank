import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { cueFrequencies } from '../cue-frequency.mjs';
import { loadCueTable } from '../cue.mjs';
import { recallOnce } from '../search-once.mjs';
import { recall } from '../search.mjs';
import { openSession } from './session.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fileRevision, parseMeta, slugOf } from '../core.mjs';
import { memoryStatus } from '../memory-validity.mjs';

test('注明时区的 ISO 时刻和纯日期兼容，拒绝无时区或损坏的标记', () => {
  const time = '2026-12-28T18:00:00.124+08:00';
  const parse = x => parseMeta('正文 <!-- x:' + x + ' -->').meta;
  const doc = { meta: parse(time) };
  const end = Date.parse('2026-12-28T10:00:00.124Z');
  assert.equal(doc.meta.expires, time);
  assert.equal(memoryStatus(doc, end - 1), '');
  assert.equal(memoryStatus(doc, end), '已过期');
  assert.equal(parse('2026-12-28').expires, '2026-12-28');
  for (const x of ['2026-12-28T18:00:00', '2026-12-28T40:00:00Z', 'YYYY-MM-DD', 'x']) {
    assert.equal(parse(x).expires, undefined);
  }
});

test('联想词频保留子串重叠、短 token、混合大小写、符号、代理对与重复文档语义', () => {
  const keys = ['甲乙', 'abc', 'abcd', 'bcde', 'xyz', 'xyz🍚', '🍚🐳', 'ABCD', 'ab cd', 'aba', 'ＡBC'];
  const docs = [
    { title: 'Abcde ABCDE', text: 'xyz🍚🐳', meta: { cues: keys.map(k => k.replace(' ', '+')) } },
    { title: 'abcababa', text: '甲乙', tokens: ['甲乙', '甲乙'] },
    { title: '甲乙', text: 'ab cd Ａbc' },
  ];
  const df = cueFrequencies(docs);
  for (const key of keys) {
    const w = key.toLowerCase();
    const expected = docs.filter(d => w.length <= 2 ? d.tokens?.includes(w) :
      (d.title + '\n' + d.text).toLowerCase().includes(w)).length;
    assert.equal(df(key), expected);
  }
});

test('精确时间到期、时间回拨和等长替换均不能沿用失效词表', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-cues-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const until = Date.parse('2026-01-01T06:00Z');
  function write(key) {
    const f = path.join(dir, 'index.json');
    fs.writeFileSync(f + '.tmp', JSON.stringify({ docs: [
      { id: 'doc', page: 'p.md', text: '内容', meta: { cues: [key], expires: new Date(until).toISOString() } },
    ] }));
    fs.utimesSync(f + '.tmp', 1711111111, 1711111111);
    fs.renameSync(f + '.tmp', f);
  }
  write('alpha');
  const words = now => Object.keys(loadCueTable(dir, null, { now }).words);
  assert.deepEqual(words(until - 1), ['alpha']);
  assert.deepEqual(words(until), []);
  assert.deepEqual(words(until - 1), ['alpha']);
  write('bravo');
  assert.deepEqual(words(until - 1), ['bravo']);
});

test('一次性检索与全量扫描共用门槛和输出，显式元页、原词重复和别名均一致', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-once-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  fs.mkdirSync(path.join(dir, 'pages'));
  fs.writeFileSync(path.join(dir, 'pages/aliases.md'), '- alpha | meaning');
  const docs = Array.from({ length: 35 }, (_, i) => ({
    kind: 'page', page: i % 5 ? 'normal.md' : 'aliases.md', id: 'doc' + i,
    title: 'meaning', text: 'test', tokens: ['word' + i, 'meaning', 'alias', 'word' + i],
  }));
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ docs }));
  const opts = { k: 4, budget: 1100, touch: false, withGlobal: false };
  for (const q of ['alias', 'alias word0', 'alpha', '', 'none', 'word1 word1', 'word2 word3', 'word31']) {
    assert.deepEqual(recallOnce(dir, q, opts), recall(dir, q, opts));
  }
});

test('行尾注释中的精确到期时刻也能让联想及时失效，坏索引不落空表', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-cue-inline-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const f = path.join(dir, 'index.json'), cache = path.join(dir, 'cue.json');
  const until = Date.parse('2026-02-01T08:05:06Z');
  fs.writeFileSync(f, JSON.stringify({ docs: [
    { id: 'id', page: 'p.md', text: '内容 <!-- x:2026-02-01T08:05:06Z -->', meta: { cues: ['alpha'] } },
  ] }));
  assert.deepEqual(Object.keys(loadCueTable(dir, null, { now: until - 1 }).words), ['alpha']);
  assert.deepEqual(Object.keys(loadCueTable(dir, null, { now: until }).words), []);
  const before = fs.readFileSync(cache);
  fs.writeFileSync(f, '{');
  assert.deepEqual(Object.keys(loadCueTable(dir, null, { now: until + 1 }).words), []);
  assert.deepEqual(fs.readFileSync(cache), before);
});

test('换版只取一次索引，重复预热复用，换版期间改写会拒绝旧结果', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-prime-'));
  const file = path.join(dir, 'index.json');
  const save = word => {
    const docs = [{ id: word, kind: 'page', page: 'p.md', text: '操作说明', tokens: ['操作'], meta: { cues: [word] } }];
    fs.writeFileSync(file + '.tmp', JSON.stringify({ docs }));
    fs.renameSync(file + '.tmp', file);
  };
  save('first');
  const session = openSession(dir);
  t.after(async () => { await session.close(); fs.rmSync(dir, { recursive: true }); });
  let reads = 0;
  const warm = (index, expectedRevision) => {
    reads++;
    const parsed = JSON.parse(fs.readFileSync(index));
    loadCueTable(dir, parsed.docs, { expectedRevision });
    return parsed;
  };
  await session.prime(warm);
  await session.prime(warm);
  assert.equal(reads, 1);
  save('second');
  await assert.rejects(session.prime((index, revision) => {
    const candidate = warm(index, revision);
    save('third');
    return candidate;
  }), /索引被替换/);
  assert.equal(session.stats().loads, 2);
  const revision = fileRevision(file);
  save('fourth');
  assert.throws(() => loadCueTable(dir, [], { expectedRevision: revision }), /已变化/);
  await session.prime(warm);
  assert.equal(session.stats().loads, 3);
  assert.deepEqual(Object.keys(loadCueTable(dir, null).words), ['fourth']);
});

test('只读进程打开完整仓库不应写目录，仍核对归属并保留提问召回', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-read-only-'));
  t.after(() => fs.rmSync(tmp, { recursive: true }));
  const app = path.join(tmp, 'work'), mem = path.join(tmp, '_dsh_memory');
  fs.mkdirSync(app);
  const original = fileURLToPath(new URL('../', import.meta.url));
  const modules = path.join(mem, 'bank');
  for (const sub of ['', 'hooks', 'lab', 'commands']) {
    fs.mkdirSync(path.join(modules, sub), { recursive: true });
    for (const name of fs.readdirSync(path.join(original, sub))) {
      if (!name.endsWith('.mjs') || name.startsWith('test')) continue;
      fs.copyFileSync(path.join(original, sub, name), path.join(modules, sub, name));
    }
  }
  const slug = slugOf(app), dir = path.join(mem, 'repos', slug);
  for (const name of ['pages', 'journal', 'reflections']) fs.mkdirSync(path.join(dir, name), { recursive: true });
  const docs = Array.from({ length: 20 }, (_, i) => {
    const text = i === 1 ? 'readable alpha' : 'other';
    return { id: 'p.md#' + i, page: 'p.md', kind: 'page', title: text, text, tokens: text.split(' ') };
  });
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ docs }));
  const query = cwd => {
    fs.writeFileSync(path.join(dir, 'bank.json'), JSON.stringify({ cwd, slug, lastIngestAt: new Date().toISOString() }));
    const child = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', path.join(modules, 'hooks/user-prompt.mjs')], {
      cwd: app, windowsHide: true, timeout: 10000, encoding: 'utf8',
      input: JSON.stringify({ cwd: app, prompt: 'readable alpha', session_id: 'probe' }),
    });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout).hookSpecificOutput.additionalContext;
  };
  assert.match(query(app), /记忆银行命中/);
  assert(!fs.existsSync(path.join(dir, 'access.json')));
  assert(!fs.existsSync(path.join(dir, 'cue.json')));
  assert(!fs.existsSync(path.join(mem, 'live')));
  assert.doesNotMatch(query(tmp), /记忆银行命中/);
});
