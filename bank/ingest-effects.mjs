// 独立维护两种派生信息。收件箱仅收启发式候选，工具命中仅处理本次增量。
import path from 'node:path';
import { clip, day, fingerprint, writeJson, writeText } from './core.mjs';
import { reindexPage } from './index.mjs';
import { loadMap, readOptional } from './ingest-cursor.mjs';

const INBOX_HEADER = '# inbox（自动记录的待整理素材）\n\n> 启发式候选，未经验证。\n';

export function deliverInbox(dir, candidates, classify) {
  if (!candidates.length) return 0;
  const file = path.join(dir, 'pages', 'inbox.md');
  const original = readOptional(file);
  let body = original || INBOX_HEADER;
  const discarded = new Set((loadMap(dir, 'discarded.json').items || []).map(fingerprint));
  let added = 0;
  let retryIndex = false;
  for (const user of candidates) {
    const target = classify(user.text);
    if (!target || discarded.has(fingerprint(user.short))) continue;
    if (body.includes(user.short.slice(0, 50))) { retryIndex = true; continue; }
    body = body.trimEnd() + '\n\n- ' + day() + ' [' + target.replace('.md', '') + '] ' + clip(user.short, 200) + '\n';
    added++;
  }
  if (added) {
    if (readOptional(file) !== original) throw new Error('收件箱已被其他写者更新，请重试');
    writeText(file, body);
  }
  if (added || retryIndex) reindexPage(dir, 'inbox.md');
  return added;
}

export function createHits(dir, full) {
  const access = loadMap(dir, 'access.json');
  const counts = full ? {} : loadMap(dir, 'cooccur.json');
  let accessChanged = false;
  let countsChanged = false;

  // 历史命中来自 hook/result。使用事件原始时间，防止旧资料在重读时变成刚刚命中。
  function add(records) {
    for (const row of records) {
      if (row.type !== 'hook/result') continue;
      const hit = String(row.data?.stderrSummary || '').match(/HITS:(\S+)/);
      if (!hit) continue;
      const ids = hit[1].split(',').filter(id => id && !Object.hasOwn(Object.prototype, id));
      const at = Number(row.time) || Date.parse(row.time) || Date.now();
      for (const id of ids) {
        if ((access[id] || 0) >= at) continue;
        access[id] = at;
        accessChanged = true;
      }
      for (let i = 0; i < ids.length; i++) {
        for (const other of ids.slice(i + 1)) {
          const id = ids[i];
          if (id === other) continue;
          counts[id] ??= {};
          counts[id][other] = (counts[id][other] || 0) + 1;
          countsChanged = true;
        }
      }
    }
  }

  function saveAccess() {
    if (accessChanged) writeJson(path.join(dir, 'access.json'), access);
    return countsChanged ? counts : null;
  }
  return { add, saveAccess };
}
