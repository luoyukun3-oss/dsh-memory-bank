// 单库不可变快照。倒排表按需构建。词条只记录 [原行号, 词频, ...]。
import { validityView } from './validity.mjs';
import { contextFromDocs } from '../search-context.mjs';

function buildLists(docs) {
  const lists = new Map();
  for (const [row, doc] of docs.entries()) {
    for (const token of doc.tokens || []) {
      let list = lists.get(token);
      if (!list) { list = []; lists.set(token, list); }
      if (list.at(-2) === row) list[list.length - 1]++;
      else list.push(row, 1);
    }
  }
  return lists;
}

export function lookupTerms(lists, { qt, ext, table: { N } }) {
  const sum = new Float64Array(N);
  const covered = new Uint32Array(N);
  const flags = new Uint8Array(N);
  const touched = [];
  // 按原词、扩展词的顺序累加。调整加法顺序也会导致末位浮点差异。
  for (const [i, token] of qt.concat(ext).entries()) {
    const list = lists.get(token);
    if (!list) continue;
    const df = list.length / 2;
    const expanded = i >= qt.length;
    const weight = (expanded ? 0.45 : 1) * Math.log(1 + N / df);
    const flag = expanded ? 2 : Number(df <= Math.max(1, N * 0.1));
    for (let pos = 0; pos < list.length; pos += 2) {
      const row = list[pos];
      if (!covered[row] && !flags[row]) touched.push(row);
      sum[row] += weight * (1 + Math.log(list[pos + 1]));
      if (!expanded) covered[row]++;
      flags[row] |= flag;
    }
  }
  // 同分依赖稳定排序。不能按检索词首次碰到的顺序返回。
  const rows = [];
  for (const row of touched.sort((a, b) => a - b)) {
    if (covered[row] >= 2 || flags[row]) rows.push([row, sum[row], covered[row]]);
  }
  return rows;
}

function attach(table) {
  let lists;
  table.warm = () => { lists ??= buildLists(table.docs); };
  table.lookup = plan => lookupTerms(lists ??= buildLists(table.docs), plan);
  return validityView(table);
}

export function invertedContext(docs) {
  const ctx = contextFromDocs(docs);
  let meta;
  return { plain: attach(ctx.plain), get meta() { return meta ??= attach(ctx.meta); } };
}
