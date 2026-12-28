import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { contextFromDocs } from '../search-context.mjs';
import { invertedContext } from './inverted.mjs';
import { search } from '../search.mjs';

function compare(dir, docs, queries) {
  const normal = contextFromDocs(docs);
  const indexed = invertedContext(docs);
  for (const q of queries) {
    const actual = search(dir, q, 20, indexed);
    assert.deepEqual(actual, search(dir, q, 20, normal), q);
  }
}

test('稀有词、重复词、扩展、元页、归档、全零和同分', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-lex-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  fs.mkdirSync(path.join(dir, 'pages'));
  fs.writeFileSync(path.join(dir, 'pages/aliases.md'), '- mystic | hidden\n');
  fs.writeFileSync(path.join(dir, 'synonyms.json'), JSON.stringify({ groups: [['baked', 'hidden']] }));
  const doc = (id, page, ...tokens) => ({ id, page, tokens, kind: 'page', title: '', text: '' });
  const docs = [
    doc('first', 'a.md', 'beta', 'alpha'), doc('last', 'b.md', 'alpha', 'beta'),
    doc('meta', 'aliases.md', 'alias', 'hidden'), doc('closed', 'archive.md', 'hidden'),
    doc('hit', 'd.md', 'hidden', 'hidden'), doc('trace', 'inbox.md', 'hidden'),
  ];
  compare(dir, docs, ['alpha beta', 'alpha', 'hidden', 'mystic', 'baked', 'alias hidden', '', 'none']);
  const ctx = invertedContext(docs);
  const ids = q => search(dir, q, 20, ctx).map(x => x.id);
  assert.deepEqual(ids('alpha beta'), ['first', 'last']);
  assert.deepEqual(ids('alpha'), []);
  assert.deepEqual(ids('mystic'), ['hit']);
  assert.deepEqual(ids('baked'), ['hit']);
  assert.deepEqual(ids('alias hidden'), ['meta']);
});

test('固定种子生成语料，交替访问普通页和元页', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-orders-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  let state = 177;
  const next = n => ((state = (Math.imul(1664525, state) + 1013904223) >>> 0) % n);
  const list = n => Array.from({ length: n }, () => 'word' + next(85));
  const docs = Array.from({ length: 180 }, (_, i) => ({
    id: String(i), page: ['one.md', 'two.md', 'aliases.md', 'archive.md'][next(4)],
    title: list(2).join(' '), kind: 'page', tokens: list(next(28)), text: 'document',
  }));
  compare(dir, docs, Array.from({ length: 100 }, (_, i) =>
    (i % 2 ? 'alias ' : '') + list(next(8) + 1).join(' ')));
});
