// ============================================================================
// Memory Bank · 并发安全的「读-改-写」（v1 2026-11-08 建立 / v2 2026-11-21 加锁）
//
// ■ v1 起因（2026-11-08，GitHub 讨论区提问）
//   「后台整理读完一页后，用户又手动改了，最终以哪版为准？如果还没处理，
//     写回前比一下内容哈希，变了就重新读，能避免整理结果覆盖刚写下的纠正。」
//   实测复现（当时跑的）：读全文 → 替换一节 → 写全文，中间插入一次用户手改
//     ⇒ 用户那次编辑**被静默覆盖**，且无任何提示。
//   加「写前比指纹」后修好：指纹不一致 ⇒ 拒绝静默覆盖 ⇒ 重读重做 ⇒ 两边都不丢。
//
// ■ v2 起因（2026-11-21，同一讨论区的追问）
//   「对这些后台写者，检查和写入要在同一把锁内完成，单独多查一次 hash 仍有竞争窗口。」
//   实测复现（本轮跑的，两个进程同时进入写前检查、各改一处、30 轮）：
//     19 轮发生「一方修改被静默覆盖」，而且**两个进程都返回 written=true**
//     —— 调用方以为成功了，实际有一方改动已经没了。比直接报错更危险。
//   根因：v1 的 read → write 之间没有锁，两个写者能同时通过指纹比对（TOCTOU）。
//
// ■ v2 的修法
//   把 read → mutate → verify → write 整体收进一把文件锁
//   （O_CREAT|O_EXCL 原子创建 + 陈旧锁超时回收）。
//   原来那道「写前比指纹」保留不动，用来防**锁外的非协作写者**（用户手改并保存）
//   —— 锁只约束协作的写者，管不住编辑器。
//
// ■ 对照实测（同一并发场景，各 30 轮）
//   v1 无锁：丢失 19/30，两边都保住 11/30
//   v2 加锁：丢失  0/30，两边都保住 30/30，无锁超时
//
// ⚠️ 只比 hash 不够（v1 的设计要点，v2 保留）：
//   若两次读之间文件被改了两次又刚好改回原样（编辑器保存触发的格式归一化、
//   行尾 CRLF↔LF 转换等），hash 会一致但语义可能已变。
//   ⇒ 所以 `replaceSectionSafely` 除了比指纹，还要求调用方给出「我期望的旧值」，
//     重读后**再确认一次那个旧值还在**，双重确认才写。
//
// ⚠️ 本文件必须保持零依赖（只用 node: 内建），且不许 import bank.mjs（循环依赖）。
// ============================================================================
import fs from 'node:fs';
import { createHash } from 'node:crypto';

/** 内容指纹（sha1 前 16 位）：用于「读完之后有没有人改过」的判据 */
export const fingerprintOf = (text) => createHash('sha1').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 16);

/** 同步休眠：锁自旋用。Atomics.wait 不烧 CPU，且 Node 主线程允许调用。 */
const sleepSync = (ms) => {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
};

/** 锁文件多久没被更新就视为陈旧（持锁进程崩溃/被 kill，锁会永远留着） */
const LOCK_STALE_MS = 30_000;

/**
 * 取一把以「目标文件」为粒度的排他锁（跨进程有效）。
 *
 * 用 `flag: 'wx'`（即 O_CREAT|O_EXCL）创建 `<file>.lock`：
 * 文件已存在就抛 EEXIST，这一步在操作系统层面是原子的，因此可用作互斥。
 *
 * @param {string} file 要保护的目标文件
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs=15000] 等锁上限，超时返回 null
 * @param {number} [opts.staleMs=30000] 锁文件超过这个年龄视为陈旧，可回收
 * @returns {{path: string, release: () => void} | null} 拿不到锁返回 null
 */
export function acquireFileLock(file, { timeoutMs = 15_000, staleMs = LOCK_STALE_MS } = {}) {
  const lockPath = `${file}.lock`;
  const dir = file.replace(/[\\/][^\\/]+$/, '');
  // 锁文件和目标文件同目录；目标目录可能还不存在
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 已存在或无权限，交给下面的 open 报错 */ }

  const deadline = Date.now() + timeoutMs;
  let delay = 2;

  for (;;) {
    try {
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }), {
        encoding: 'utf8',
        flag: 'wx', // O_CREAT|O_EXCL：原子创建，已存在即失败
      });
      return {
        path: lockPath,
        release() {
          try { fs.unlinkSync(lockPath); } catch { /* 已被别人清掉，无害 */ }
        },
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;

      // 陈旧锁回收：持锁进程可能已被 kill，锁文件永远留着
      try {
        const info = JSON.parse(fs.readFileSync(lockPath, 'utf8') || '{}');
        if (info.at && Date.now() - info.at > staleMs) {
          try { fs.unlinkSync(lockPath); } catch { /* 竞态中别人先清了 */ }
          continue;
        }
      } catch { /* 锁文件正在被写下（内容还没落全），下一轮再看 */ }

      if (Date.now() > deadline) return null;
      sleepSync(delay);
      delay = Math.min(delay * 2, 40); // 指数退避，上限 40ms
    }
  }
}

/**
 * 并发安全的「读 → 改 → 写」（v2：整段收进文件锁）。
 *
 * @param {string} file 目标文件
 * @param {(text: string) => string | null} mutate 纯函数：拿到**最新**全文，返回新全文；
 *        返回 null / 原样字符串 表示「无需改动」（不会写盘）
 * @param {object} [opts]
 * @param {number} [opts.retries=2] 检测到锁外并发修改时最多重做几次
 * @param {(info:{file:string,attempt:number,oldFp:string,newFp:string}) => void} [opts.onConflict]
 *        每次检测到锁外冲突时回调（用于打日志/上报，默认静默）
 * @param {number} [opts.lockTimeoutMs=15000] 等锁上限
 * @returns {{written:boolean, retries:number, reason:string, text:string}}
 *          written=false 时 reason 说明为什么没写：
 *          `no-change` / `conflict-give-up` / `not-found` / `lock-timeout`
 */
export function mutateFile(file, mutate, { retries = 2, onConflict, lockTimeoutMs = 15_000 } = {}) {
  // ① 先拿锁：拿不到就明确失败，绝不「先写再说」
  const lock = acquireFileLock(file, { timeoutMs: lockTimeoutMs });
  if (!lock) return { written: false, retries: 0, reason: 'lock-timeout', text: '' };

  try {
    let attempt = 0;
    let last = { text: '' };

    while (attempt <= retries) {
      // ② 每次尝试都**重新读**，绝不复用上一轮的快照
      let before;
      try { before = fs.readFileSync(file, 'utf8'); } catch { before = null; }
      if (before === null) return { written: false, retries: attempt, reason: 'not-found', text: '' };
      last = { text: before };

      // ③ 在最新内容上改
      const after = mutate(before);
      if (after === null || after === undefined || after === before) {
        return { written: false, retries: attempt, reason: 'no-change', text: before };
      }

      // ④ 写前再读一次比指纹 —— 锁只约束协作的写者，
      //    管不住「用户手动编辑并保存」，所以这道防线保留作第二重保险。
      let now;
      try { now = fs.readFileSync(file, 'utf8'); } catch { now = null; }
      if (now === null) return { written: false, retries: attempt, reason: 'not-found', text: before };
      if (now !== before) {
        // 读完之后有人（锁外）改过 ⇒ 这一轮基于过期快照，丢弃并重做
        if (onConflict) onConflict({ file, attempt: attempt + 1, oldFp: fingerprintOf(before), newFp: fingerprintOf(now) });
        attempt++;
        continue;
      }

      // ⑤ 指纹一致 ⇒ 安全写回
      fs.mkdirSync(file.replace(/[\\/][^\\/]+$/, ''), { recursive: true });
      fs.writeFileSync(file, after, 'utf8');
      return { written: true, retries: attempt, reason: 'ok', text: after };
    }
    return { written: false, retries: attempt, reason: 'conflict-give-up', text: last.text };
  } finally {
    // ⑥ 无论成功、失败还是抛错，锁一定释放
    lock.release();
  }
}

/**
 * 便捷封装：改「页面里某一节」——语义上等价于 bank.mjs sync 的「替换一节」。
 * 额外做**第二重确认**：重读后要确认目标节的旧内容仍是调用方期望的那份。
 *
 * @param {string} file 页面文件
 * @param {string} oldSection 期望被替换的旧节全文（必须能在最新内容里找到）
 * @param {string} newSection 新节全文
 * @param {object} [opts] 透传给 mutateFile
 */
export function replaceSectionSafely(file, oldSection, newSection, opts = {}) {
  let sawOld = false;
  const res = mutateFile(file, (text) => {
    // 每次重读后都重新确认「旧节还在」，防止基于过期判断覆盖
    if (!text.includes(oldSection)) { sawOld = false; return null; }
    sawOld = true;
    return text.replace(oldSection, () => newSection);
  }, opts);
  if (!res.written && res.reason === 'no-change' && !sawOld) {
    return { ...res, reason: 'target-missing' };
  }
  return res;
}
