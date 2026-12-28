// 报告留匿名序号。只有指定仓库、内容相同且仍有效的条目允许在本机重新定位。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { memoryStatus } from '../memory-validity.mjs';
import { META_PAGES, ARCHIVED_PAGES } from '../core.mjs';
import { digest } from './evaluate.mjs';

const signature = (salt, doc) => digest(JSON.stringify([salt, doc.kind, doc.page, doc.title, doc.text, doc.meta]));
const bankId = (salt, dir) => digest(salt + fs.realpathSync(dir));
export function makeReviewMap(dir, graph, owner = dir) {
  const bytes = fs.readFileSync(path.join(dir, 'index.json'));
  assert.equal(digest(bytes), graph.input);
  const { docs } = JSON.parse(bytes);
  const salt = randomBytes(24).toString('hex');
  const marks = graph.nodes.map(({ id }) => [id, signature(salt, docs[id - 1])]);
  return { version: 1, salt, source: graph.input, owner: bankId(salt, owner), marks };
}

export function locate(dir, map, ids) {
  if (bankId(map.salt, dir) !== map.owner) throw new Error('复核表与仓库不匹配');
  const want = new Map(map.marks);
  const { docs } = JSON.parse(fs.readFileSync(path.join(dir, 'index.json')));
  const live = new Map();
  for (const d of docs) {
    if (d.kind !== 'page' || memoryStatus(d) || d.page === 'inbox.md' ||
        META_PAGES.has(d.page) || ARCHIVED_PAGES.has(d.page)) continue;
    const hash = signature(map.salt, d);
    if (!live.has(hash)) live.set(hash, []);
    live.get(hash).push(d);
  }
  return ids.map(id => {
    const matches = live.get(want.get(id)) || [];
    if (matches.length !== 1) return { id, state: '无唯一有效匹配，请重新分析' };
    const [{ page, title, id: key }] = matches;
    return { id, page, key, title };
  });
}
