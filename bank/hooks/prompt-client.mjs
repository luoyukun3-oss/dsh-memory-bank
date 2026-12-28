// DSH 插件动态加载。每个实例最多占用一个进程，忙时仍走原脚本。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const VERSION = 1;
// 新进程启动时沿相对导入收集模块。复用时只查文件版本，新增依赖也会随父文件变化重新发现。
function dependencies(root) {
  const files = new Set();
  function visit(file) {
    if (files.has(file)) return;
    const rel = path.relative(root, file);
    if (path.isAbsolute(rel) || rel.startsWith('..')) throw Error('模块路径越界');
    files.add(file);
    const source = fs.readFileSync(file, 'utf8');
    for (const m of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.[^'"\r\n]+\.mjs)['"]/g)) {
      visit(path.resolve(path.dirname(file), m[1]));
    }
  }
  visit(path.join(root, 'hooks/user-prompt.mjs'));
  return [...files];
}

function stamp(files) {
  return files.map(file => {
    const s = fs.statSync(file, { bigint: true });
    return [s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
  }).join('|');
}

export function createPromptClient({ nodePath, hooksDir, timeoutMs, idleMs = 120000, launch = spawn }) {
  const root = path.dirname(hooksDir);
  const budget = Math.min(1600, Math.trunc(timeoutMs * 0.58));
  let watched;
  let child, pending, pauseUntil = 0, idle, workspace, revision, serial = 0, closed = false;
  const stats = { starts: 0, completed: 0, failed: 0, primes: 0, loads: 0, busy: 0 };

  function settle(value) {
    const job = pending;
    if (!job) return;
    pending = null;
    clearTimeout(job.timer);
    job.resolve(value);
  }

  function reset(failed) {
    const old = child;
    child = null;
    clearTimeout(idle);
    if (failed) {
      stats.failed++;
      pauseUntil = Date.now() + 15000;
    }
    // 已把提交许可发出后不再重试，避免重复记账。
    settle(pending?.accepted ?? null);
    try { old?.kill(); } catch { /* 已退出 */ }
  }

  function arm() {
    clearTimeout(idle);
    idle = setTimeout(() => reset(false), idleMs);
    idle.unref?.();
  }

  function send(frame) {
    const c = child;
    try {
      c.send(frame, err => { if (err && child === c) reset(true); });
    } catch { reset(true); }
  }

  function receive(msg) {
    const job = pending;
    if (!job || msg?.v !== VERSION || job.id !== msg.id || !Number.isSafeInteger(msg.loads)) return reset(true);
    stats.loads = msg.loads;
    if (msg.state === 'primed' && job.op === 'prime') {
      stats.primes++;
      settle(true);
    } else if (job.op === 'prompt' && !job.accepted && msg.state === 'ready' &&
        typeof msg.text === 'string' && msg.text.length > 0) {
      if (stamp(watched) !== revision) return reset(false);
      job.accepted = msg.text;
      send({ v: VERSION, op: 'commit', id: job.id });
      return;
    } else if (job.op === 'prompt' && job.accepted && msg.state === 'done') {
      stats.completed++;
      settle(job.accepted);
    } else return reset(true);
    arm();
  }

  function start(cwd, key, code) {
    workspace = key;
    revision = code;
    // 独立 Node 子进程只在换版预热后回收旧索引，避免给宿主或单次脚本添加启动参数。
    const flags = /^node(?:\.exe)?$/i.test(path.basename(nodePath)) ? ['--expose-gc'] : [];
    const c = launch(nodePath, [...flags, path.join(hooksDir, 'user-prompt.mjs'), '--memory-worker'], {
      cwd, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    child = c;
    stats.starts++;
    const lost = () => { if (child === c) reset(true); };
    c.on('error', lost);
    c.once('disconnect', lost);
    c.once('exit', lost);
    c.on('message', msg => {
      if (child !== c) return;
      try { receive(msg); } catch { reset(true); }
    });
  }

  async function request(op, cwd, payload) {
    if (closed || budget < 450 || !Number.isFinite(budget) || Date.now() < pauseUntil) return null;
    if (pending) { stats.busy++; return null; }
    try {
      const started = performance.now();
      const key = fs.realpathSync(cwd);
      if (op === 'prime' && (!child || workspace !== key)) return null;
      if (child && (workspace !== key || stamp(watched) !== revision)) reset(false);
      if (!child && op === 'prime') return null;
      if (!child) {
        watched = dependencies(root);
        start(cwd, key, stamp(watched));
      }
      clearTimeout(idle);
      const left = budget - (performance.now() - started);
      if (left <= 0) { reset(true); return null; }
      const id = ++serial;
      return await new Promise(resolve => {
        const timer = setTimeout(() => reset(true), left);
        pending = { id, resolve, op, timer };
        send({ v: VERSION, id, op, payload });
      });
    } catch { reset(true); return null; }
  }

  return {
    query: payload => request('prompt', payload.cwd, payload),
    prime: cwd => request('prime', cwd),
    stats: () => ({ ...stats, alive: Boolean(child) }),
    close() { closed = true; reset(false); },
  };
}
