import { memoryStatus } from '../memory-validity.mjs';

// 每份不可变索引独立持有。正文注释也可能含 x:日期，含注释的条目始终重新判定。
export function validityView(table) {
  const fixed = new WeakMap(), dynamic = [];
  for (const d of table.docs) {
    if (d.meta?.expires || String(d.text || '').includes('<!--')) dynamic.push(d);
    else fixed.set(d, memoryStatus(d));
  }
  const status = (d, now) => fixed.get(d) ?? memoryStatus(d, now);
  let last, view;
  function activeView(now) {
    const reasons = dynamic.map(d => status(d, now));
    if (view && reasons.every((r, i) => r === last[i])) return view;
    const docs = table.docs.filter(d =>
      d.page !== 'inbox.md' && d.meta?.confidence !== 'low' && !status(d, now));
    const byId = new Map();
    // 同一 id 可能出现多次，旧逻辑 find() 取第一条仍有效的记录。
    for (const doc of docs) if (!byId.has(doc.id)) byId.set(doc.id, doc);
    last = reasons;
    view = { docs, byId };
    return view;
  }
  return Object.assign(table, { status, activeView });
}
