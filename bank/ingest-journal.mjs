// 会话流水和检索条目使用相同的用户记录标识。只补遗漏，人工段落不参与自动重写。
import fs from 'node:fs';
import path from 'node:path';
import { BANK, clip, day, textOf, writeText, zh } from './core.mjs';
import { indexDocs } from './index.mjs';
import { loadMap, readOptional } from './ingest-cursor.mjs';

function messages(plan) {
  const users = [], assistants = [], tools = [], seen = new Map();
  const occurrences = new Map();
  const { key, records, start, migrate, lastActivity } = plan;
  for (const [i, r] of records.entries()) {
    if (r.type === 'user/message' && r.data?.source?.kind === 'user') {
      const text = textOf(r.data.content);
      if (!text) continue;
      // 旧索引的 id 为会话键和毫秒时间。同毫秒的第二条起才需要后缀。
      const timestamp = Number(r.time) || 0;
      const nth = (seen.get(timestamp) || 0) + 1;
      seen.set(timestamp, nth);
      const id = 'journal/' + key + '/' + timestamp + (nth === 1 ? '' : '~' + nth);
      const title = '用户 ' + zh(new Date(timestamp));
      const short = clip(text, 300);
      const line = '- **[用户]** ' + title.slice(3) + ' ' + short;
      const occurrence = occurrences.get(line) || 0;
      occurrences.set(line, occurrence + 1);
      if (i >= start) users.push({ id, title, line, text, short, timestamp, occurrence });
      continue;
    }
    if (i < start || (migrate && (!lastActivity || Number(r.time) <= lastActivity))) continue;
    if (r.type === 'assistant/message' && r.phase !== 'commentary') {
      const text = textOf(r.data?.message?.content);
      const tag = r.data?.turn == null ? '' : '·轮' + r.data.turn;
      if (text) assistants.push('- [助手' + tag + '] ' + clip(text, 200));
    } else if (r.type === 'tool/call') tools.push(r.data?.name);
  }
  return { users, assistants, tools };
}

// 旧流水没有逐行 ID，按同一会话内的完整生成行和出现次数比对。跨天日志也要核对。
function history(directory, key, targets, replay) {
  const rows = new Map();
  const extras = new Set();
  const files = replay && fs.existsSync(directory)
    ? fs.readdirSync(directory).filter(n => n.endsWith('.md')).map(n => path.join(directory, n))
    : targets;
  for (const name of files) {
    let own = false;
    for (const line of readOptional(name).split(/\r?\n/)) {
      if (line.startsWith('## ')) own = line.startsWith('## 会话 ' + key + '（');
      if (!own) continue;
      if (line.startsWith('- [助手') || line.startsWith('- 工具：')) extras.add(line);
      if (!line.startsWith('- **[用户]** ')) continue;
      if (!rows.has(line)) rows.set(line, []);
      rows.get(line).push(name);
    }
  }
  return { rows, extras };
}

function renderExtras(assistants, tools) {
  const lines = assistants.slice(-6);
  if (tools.length) {
    const entries = Object.entries(Object.groupBy(tools, String));
    lines.push('- 工具：' + entries.map(([k, v]) => k + '×' + v.length).join('、'));
  }
  return lines;
}

export function recordJournal(dir, plan) {
  const { key, expired, records, start, replay, migrate, lastActivity } = plan;
  const { users, assistants, tools } = messages(plan);
  const folder = path.join(dir, 'journal');
  const byDate = new Map();
  function destination(time) {
    const date = day(new Date(Number(time) || Date.now()));
    const file = path.join(folder, date + '.md');
    if (!byDate.has(file)) byDate.set(file, { date, additions: [], existing: readOptional(file) });
    return file;
  }
  for (const user of users) user.file = destination(user.timestamp);
  const last = destination(records.at(-1)?.time);
  const { rows, extras } = history(folder, key, byDate.keys(), replay);
  const indexed = new Map();
  // 读取失败、损坏或结构不符时阻止 indexDocs 用空数组覆盖整库。
  const index = users.length ? loadMap(dir, 'index.json') : {};
  if (index.docs !== undefined && !Array.isArray(index.docs)) throw new Error('索引结构不完整');
  for (const doc of index.docs || []) {
    if (doc.id?.startsWith('journal/' + key + '/')) indexed.set(doc.id, doc);
  }

  const pending = [], candidates = [];
  let unresolved = 0, added = 0;
  for (const user of users) {
    const { id, title, line, short, timestamp } = user;
    const previous = rows.get(line)?.[user.occurrence];
    // 流水或索引已经提交、收件箱尚未完成的重试也必须经过候选去重。
    if (!migrate || (lastActivity && timestamp > lastActivity)) candidates.push(user);
    if (indexed.has(id)) {
      // 既有 ID 的文字可能被手工修正。冲突只上报，不覆盖或按旧文本再写一次。
      if (!previous && indexed.get(id).text !== short) unresolved++;
      continue;
    }
    if (migrate && !timestamp) { unresolved++; continue; }
    const page = (previous || user.file).replace(BANK, '');
    pending.push({ id, kind: 'journal', page, title, text: short });
    if (!previous) {
      byDate.get(user.file).additions.push(line);
      added++;
    }
  }

  const retry = added < users.length;
  const extra = renderExtras(assistants, tools).filter(line => !(replay || retry) || !extras.has(line));
  const note = expired ? '｜⚠️ 偏移越界，已重读' : '';
  const header = '## 会话 ' + key + '（本次处理 ' + (records.length - start) + ' 条记录' + note + '）';
  for (const [file, { date, additions, existing }] of byDate) {
    const summary = file === last ? extra : [];
    const block = [header, '', ...additions, ...summary].join('\n') + '\n';
    if (!additions.length && (!summary.length && !expired || existing.includes('\n' + block))) continue;
    const before = existing || '# 会话流水 ' + date + '\n';
    if (readOptional(file) !== existing) throw new Error('流水已被其他写者更新，请重试');
    writeText(file, before + '\n' + block);
  }
  // 索引失败时游标保持原状，重试可从已存在的流水补回缺少的 ID。
  indexDocs(dir, pending);
  return { added, indexed: pending.length, candidates, unresolved };
}
