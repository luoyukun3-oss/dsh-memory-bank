// 日志读取层负责完整 JSON 行、文件头与多帧 zstd，所有文本均按 UTF-8 解码。
import fs from 'node:fs';
import zlib from 'node:zlib';
import { codexToDsh } from './transcript-messages.mjs';

export const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const isZstd = buf => buf.length >= 4 && buf.readUInt32LE(0) === 0xFD2FB528;
const HEADER_BYTES = 1024 * 1024;
const TAIL_BYTES = 12 * 1024 * 1024;

export function decompressAll(buffer) {
  const marks = [];
  let i = buffer.indexOf(MAGIC);
  while (i !== -1) { marks.push(i); i = buffer.indexOf(MAGIC, i + 4); }
  if (!marks.length) return zlib.zstdDecompressSync(buffer);
  const parts = [];
  for (let pos = 0; pos < marks.length;) {
    // 压缩数据里也可能刚好出现 MAGIC。先试最短的帧，失败再把下一段并入。
    let end = pos + 1;
    while (true) {
      try {
        parts.push(zlib.zstdDecompressSync(buffer.subarray(marks[pos], marks[end] ?? buffer.length)));
        break;
      } catch (err) {
        // 残帧不能当作读完。让上层保留原游标，等写入完成再重试。
        if (end >= marks.length) throw err;
        end++;
      }
    }
    pos = end;
  }
  return Buffer.concat(parts);
}

function readBlock(fd, offset, count) {
  const block = Buffer.allocUnsafe(count);
  let got = 0;
  while (got < count) {
    const n = fs.readSync(fd, block, got, count - got, offset + got);
    if (!n) throw new Error('会话日志在读取期间缩短');
    got += n;
  }
  return block;
}

// 仅读首行。真实日志头可能含有长指令，采用逐步扩容，并对缺换行的异常输入设上限。
function firstLine(fd, size) {
  let n = Math.min(size, 65536);
  for (;;) {
    const b = readBlock(fd, 0, n);
    const end = b.indexOf(10);
    if (end !== -1 || n === size) return b.toString('utf8', 0, end === -1 ? n : end).trim();
    if (n >= HEADER_BYTES) return '';
    n = Math.min(n * 2, size, HEADER_BYTES);
  }
}

// DSH 日志可能有上万帧。发现阶段只解出首行，后续帧仍由完整读取入口校验。
function compressedHeader(fd, size) {
  let n = Math.min(size, 4096);
  while (n > 0) {
    const bytes = readBlock(fd, 0, n);
    const next = bytes.indexOf(MAGIC, MAGIC.length);
    if (next !== -1 || n === size) {
      try {
        const head = decompressAll(next === -1 ? bytes : bytes.subarray(0, next));
        const end = head.indexOf(10);
        if (end !== -1 || next === -1) return head.toString('utf8', 0, end === -1 ? head.length : end).trim();
      } catch { /* 帧内也可能包含魔数，回到多帧读取 */ }
      break;
    }
    if (n >= HEADER_BYTES) break;
    n = Math.min(n * 2, size, HEADER_BYTES);
  }
  const decoded = decompressAll(fs.readFileSync(fd));
  const end = decoded.indexOf(10);
  return decoded.toString('utf8', 0, end === -1 ? decoded.length : end).trim();
}

export function headLine(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (isZstd(readBlock(fd, 0, Math.min(4, size)))) {
      return compressedHeader(fd, size);
    }
    return firstLine(fd, size);
  } finally { fs.closeSync(fd); }
}

function parseLines(bytes, codex, partial = false) {
  const records = [];
  const lines = bytes.toString('utf8').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let item;
    try { item = JSON.parse(line); } catch {
      // 只容忍未写完的尾行。中途损坏不能变成一次“成功但记录变少”的摄入。
      if (i !== lines.length - 1) throw new Error('会话日志含有损坏的 JSON 行');
      partial = true;
      break;
    }
    codex ??= item?.type === 'session_meta' || !!(item?.payload && item?.timestamp && !item?.data);
    const record = codex ? codexToDsh(item) : item;
    if (record) records.push(record);
  }
  return { records, partial };
}

export function readRecords(file) {
  const raw = fs.readFileSync(file);
  const result = parseLines(isZstd(raw) ? decompressAll(raw) : raw);
  if (result.partial) throw new Error('会话日志末行尚未写完，等待下次摄入');
  return result.records;
}

/** 交接仅需完整的末尾轮次。压缩日志必须按帧解压，不能直接在压缩字节上找换行。 */
export function readHandoffRecords(file, { maxBytes = TAIL_BYTES } = {}) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (isZstd(readBlock(fd, 0, Math.min(4, size)))) {
      return parseLines(decompressAll(fs.readFileSync(fd)));
    }
    if (size <= maxBytes) return parseLines(readBlock(fd, 0, size));
    const header = JSON.parse(firstLine(fd, size));
    const codex = header?.type === 'session_meta' || !!(header?.payload && header?.timestamp && !header?.data);
    // 多读一个字节判断恰好落在行首的情况。先按字节对齐再解码，避免切入中文字符中间。
    const block = readBlock(fd, size - maxBytes - 1, maxBytes + 1);
    const boundary = block.indexOf(10);
    if (boundary === -1) return { records: [], partial: true };
    return parseLines(block.subarray(boundary + 1), codex, true);
  } finally { fs.closeSync(fd); }
}
