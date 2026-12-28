// 每个候选词按文档最多计一次。短词走原始分词，长词匹配小写标题和正文的子串。
// 两个 UTF-16 单元构成无碰撞的前缀键。完整匹配仍由 startsWith 判定。
const pair = (s, i) => s.charCodeAt(i) * 65536 + s.charCodeAt(i + 1);

export function cueFrequencies(usable) {
  const short = new Map(), long = new Map(), buckets = new Map();
  function register(raw) {
    const word = String(raw).toLowerCase();
    if (word.length <= 2) { short.set(word, { last: -1, count: 0 }); return; }
    if (long.has(word)) return;
    const key = pair(word, 0);
    const hit = { word, last: -1, count: 0 };
    long.set(word, hit);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(hit);
  }

  for (const doc of usable) {
    const meta = doc.meta || {};
    for (const w of meta.cues || []) register(String(w).trim().replace(/\+/g, ' '));
    for (const r of meta.rel || []) register(String(r.key || '').replace(/^\*{2,}|\*{2,}$/g, '').trim());
    for (const tag of meta.tags || []) {
      register(tag);
      register(String(tag).trim());
    }
  }

  for (const [i, d] of usable.entries()) {
    for (const token of d.tokens || []) {
      const row = short.get(token);
      if (row && row.last !== i) { row.last = i; row.count++; }
    }
    if (!long.size) continue;
    const text = ((d.title || '') + '\n' + (d.text || '')).toLowerCase();
    for (let j = 0; j + 2 < text.length; j++) {
      const group = buckets.get(pair(text, j));
      if (!group) continue;
      for (const row of group) {
        if (row.last !== i && text.startsWith(row.word, j)) {
          row.count++;
          row.last = i;
        }
      }
    }
  }
  return key => {
    const word = String(key).toLowerCase();
    return (word.length <= 2 ? short : long).get(word)?.count || 0;
  };
}
