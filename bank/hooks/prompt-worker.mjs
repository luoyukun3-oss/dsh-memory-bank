// 仅使用父进程私有 IPC。一个进程绑定一个工作区，倒排表只存在于内存。
import fs from 'node:fs';
import path from 'node:path';
import { fileRevision } from '../core.mjs';
import { workspaceKey } from '../session-context.mjs';
import { loadCueTable } from '../cue.mjs';
import { openSession } from '../lab/session.mjs';

const VERSION = 1;

export function servePrompts(buildPrompt) {
  let session, repository, pending, busy = false, closing = false;
  const owner = workspaceKey(process.cwd());
  let serving;

  async function stop() {
    if (closing) return;
    closing = true;
    pending = null;
    await session?.close().catch(() => {});
    process.exit(0);
  }
  function reply(id, state, text) {
    if (!process.connected) return stop();
    process.send({ v: VERSION, id, state, text, loads: session?.stats().loads ?? 0 },
      err => { if (err) void stop(); });
  }
  const observe = dir => {
    const actual = fs.realpathSync(dir);
    if (repository && repository !== actual) throw Error('仓库已变化');
    repository = actual;
    serving = fileRevision(path.join(repository, 'index.json'));
  };
  const lookup = async (dir, q, opts) => {
    if (fs.realpathSync(dir) !== repository) throw Error('仓库已变化');
    session ??= openSession(repository);
    return session.recall(q, opts);
  };

  process.once('disconnect', stop);
  process.on('message', async msg => {
    if (busy || closing || msg?.v !== VERSION || !Number.isSafeInteger(msg.id)) return stop();
    busy = true;
    try {
      const { id, op, payload } = msg;
      if (op === 'commit') {
        if (!pending || pending.id !== id) return stop();
        const writes = pending.writes;
        pending = null;
        for (const fn of writes) {
          try { fn(); } catch { /* 访问记录是尽力写入，不重放已采用的回答。 */ }
        }
        reply(id, 'done');
        return;
      }
      if (pending) return stop();
      if (op === 'prime') {
        if (session) {
          let loaded = false;
          await session.prime((file, expectedRevision) => {
            const index = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (!Array.isArray(index.docs)) throw Error('索引格式无效');
            loadCueTable(repository, index.docs, { expectedRevision });
            loaded = true;
            return index;
          });
          if (!loaded) loadCueTable(repository, null);
          else globalThis.gc?.(); // 只在换版预热后做。正常提问不强制回收。
        }
        reply(id, 'primed');
        return;
      }
      if (op !== 'prompt' || payload?.host !== 'dsh-memory-bank-live' ||
          workspaceKey(payload.cwd) !== owner ||
          payload.hook_event_name !== 'UserPromptSubmit' || typeof payload.prompt !== 'string') return stop();
      const writes = [];
      serving = null;
      const raw = await buildPrompt(payload, lookup, fn => writes.push(fn), observe);
      if (!serving || fileRevision(path.join(repository, 'index.json')) !== serving) throw Error('索引被替换');
      const text = JSON.parse(raw)?.hookSpecificOutput?.additionalContext;
      if (!text || typeof text !== 'string') throw Error('empty');
      pending = { id, writes };
      reply(id, 'ready', text);
    } catch {
      reply(msg.id, 'error');
    } finally { busy = false; }
  });
}
