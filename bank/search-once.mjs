// 一次性 hook 只需本轮原词和扩展词的文档频率。沿用批量检索的匹配与排序。
import path from 'node:path';
import { ARCHIVED_PAGES, META_PAGES, readJson } from './core.mjs';
import { lookupTerms } from './lab/inverted.mjs';
import { search } from './search.mjs';
import { finishRecall } from './search-recall.mjs';

function targetedTable(docs) {
  const df = new Map();
  return {
    docs, df, N: docs.length,
    lookup(plan) {
      const lists = new Map(plan.qt.concat(plan.ext).map(t => [t, []]));
      for (const [pos, d] of docs.entries()) {
        for (const t of d.tokens || []) {
          const list = lists.get(t);
          if (!list) continue;
          if (list.at(-2) === pos) list[list.length - 1]++;
          else list.push(pos, 1);
        }
      }
      for (const [t, list] of lists) {
        if (!list.length) lists.delete(t);
        else df.set(t, list.length / 2);
      }
      return lookupTerms(lists, plan);
    },
  };
}

export function recallOnce(dir, query, options = {}) {
  const { docs = [] } = readJson(path.join(dir, 'index.json'), {});
  const base = docs.filter(d => !ARCHIVED_PAGES.has(d.page));
  const ctx = {
    get plain() { return targetedTable(base.filter(d => !META_PAGES.has(d.page))); },
    get meta() { return targetedTable(base); },
  };
  const hits = search(dir, query, (options.k ?? 5) * 3, ctx);
  return finishRecall(dir, query, hits, options);
}
