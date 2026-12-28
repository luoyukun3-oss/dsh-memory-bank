// 仅处理旧版 DSH 同毫秒流水碰撞。保留第一条的 id，后续顺序必须与原始用户记录完全一致。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { clip, fileRevision, findTranscripts, parseMeta, readRecords, textOf, zh } from '../core.mjs';
import { acquireFileLock } from '../safe-write.mjs';
import { commitIndex } from '../index-guard.mjs';
import { verifyIndex } from '../index-schema.mjs';
import { digest } from './evaluate.mjs';

const indexFile = dir => path.join(dir, 'index.json');
const journalId = /^journal\/(session-[\w-]+)\/(\d{13})$/;
const related = dir => fs.readdirSync(dir).filter(name => name.endsWith('.json') && name !== 'index.json').sort();
const revision = dir => related(dir).map(name => [name, fileRevision(path.join(dir, name))]);

// 只采信按工作目录和会话头验证过的唯一主会话。readRecords 使用多帧解码。
function transcriptLookup(cwd) {
  const files = findTranscripts(cwd).filter(f => f.kind === 'dsh');
  return (key, millis) => {
    const sources = files.filter(f => f.sourceKey === key && !f.conflict);
    if (sources.length !== 1) return [];
    const rows = readRecords(sources[0].file).filter(r => r.type === 'user/message' &&
      r.data?.source?.kind === 'user' && Number(r.time) === millis);
    return rows.map(r => textOf(r.data.content)).filter(Boolean).map(text => parseMeta(clip(text, 300)).cleaned);
  };
}

function inspect(dir, lookup) {
  assert(verifyIndex(dir).ok, '索引自检未通过');
  const bytes = fs.readFileSync(indexFile(dir));
  const idx = JSON.parse(bytes);
  const groups = Map.groupBy(idx.docs, d => d.id);
  const before = digest(bytes);
  const stamps = revision(dir);
  const references = related(dir).map(name => fs.readFileSync(path.join(dir, name), 'utf8'));
  const report = { before, total: idx.docs.length, groups: 0, equalText: 0, verified: 0, changes: 0, blocked: [] };
  const reject = reason => report.blocked.push({ group: report.groups, reason });
  for (const [id, rows] of groups) {
    if (rows.length < 2) continue;
    report.groups++;
    const m = journalId.exec(id);
    if (!m || !rows.every(r => r.kind === 'journal' && r.page === rows[0].page)) {
      reject('scope');
      continue;
    }
    if (new Set(rows.map(d => d.text)).size === 1) report.equalText++;
    if ([...groups.keys()].some(k => String(k).startsWith(id + '~'))) { reject('occupied'); continue; }
    if (references.some(text => text.includes(id))) { reject('referenced'); continue; }
    const time = Number(m[2]);
    let records;
    try { records = lookup(m[1], time); } catch { reject('unreadable'); continue; }
    if (records.length !== rows.length || !rows.every((d, i) =>
      d.title === '用户 ' + zh(new Date(time)) && d.text === records[i])) {
      reject('unconfirmed');
      continue;
    }
    report.verified++;
    for (let n = 1; n < rows.length; n++) {
      rows[n].id = id + '~' + (n + 1);
      report.changes++;
    }
  }
  assert.equal(digest(fs.readFileSync(indexFile(dir))), before, '检查期间索引发生变化');
  assert.deepEqual(revision(dir), stamps, '检查期间引用数据发生变化');
  return { report, idx, stamps };
}

export function planJournalIds(dir, { cwd = process.cwd(), lookup = transcriptLookup(cwd) } = {}) {
  return inspect(dir, lookup).report;
}

// 缺备份、存在歧义、备份和当前索引不一致均不写。可用 git show 读出的原始 Buffer 作为备份凭据。
export function applyJournalIds(dir, { expected, backup, cwd = process.cwd(), lookup = transcriptLookup(cwd) }) {
  assert(Buffer.isBuffer(backup) && digest(backup) === expected, '请提供与预演一致的原始备份');
  const file = indexFile(dir);
  const lock = acquireFileLock(file);
  assert(lock, '索引正在写入');
  let tmp;
  try {
    const initial = fileRevision(file);
    const { report, idx, stamps } = inspect(dir, lookup);
    assert.equal(report.before, expected, '预演后索引发生变化');
    assert.equal(report.blocked.length, 0, '有无法确认的编号，未修改任何记录');
    if (!report.changes) return { ...report, after: expected };
    assert.equal(new Set(idx.docs.map(d => d.id)).size, idx.docs.length);
    // 用原有写入与回读自检生成候选。原文件在全部核验通过之前保持原样。
    tmp = fs.mkdtempSync(path.join(dir, '.journal-ids-'));
    const candidate = indexFile(tmp);
    assert.equal(commitIndex(tmp, idx), report.total);
    assert(verifyIndex(tmp).ok);
    const prepared = fs.readFileSync(candidate);
    assert.deepEqual(JSON.parse(prepared).docs, idx.docs);
    const after = digest(prepared);
    assert.equal(digest(fs.readFileSync(file)), expected);
    assert.deepEqual(revision(dir), stamps, '写入前引用数据发生变化');
    assert.equal(fileRevision(file), initial, '写入前索引已换版');
    fs.renameSync(candidate, file);
    assert.equal(digest(fs.readFileSync(file)), after, '写后校验有变化，请核对索引');
    return { ...report, after };
  } finally {
    try {
      if (tmp) {
        if (fs.existsSync(indexFile(tmp))) fs.unlinkSync(indexFile(tmp));
        fs.rmdirSync(tmp);
      }
    } finally { lock.release(); }
  }
}
