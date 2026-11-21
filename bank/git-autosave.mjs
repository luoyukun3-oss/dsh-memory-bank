// ============================================================================
// Memory Bank · git-autosave —— 把两个仓库的变更自动收进 git（2026-11-21 建）
//
// ■ 为什么需要
//   主人令「以后改文件用 git 管」，但实测「记得提交」会退化：外层仓库上次提交停在
//   2026-11-09，整整 12 天没提交，期间累积 325 个手工 .bak / 64.7 MB。
//   ⇒ 靠习惯不够，必须让 tick 每轮自动收口。
//
// ■ 管两个仓库
//   外层 `dir`        = _dsh_memory（**公开**，只管代码；remote 是 GitHub，会被发布）
//   内层 `dir/repos`  = **纯本地**（只管个人记忆数据；不设 remote，绝不 push）
//   两层由 .gitignore 隔离：外层第 14 行排除 `repos/`，所以互不干扰。
//
// ■ 节流：默认 55 分钟
//   与 sweep 同一思路 —— tick 每 30 分钟一次，55 让它「隔一次提交一次」；
//   用整 60 会因计划任务触发时刻漂几秒（实测 :16:05 / :16:07）而判成跳过，等于永不提交。
//
// ⚠️ 失败一律**不抛**：git 不在 PATH、子仓库没 init、index.lock 存在……都只返回原因，
//    绝不阻断 tick 的其它段落（tick 的 step() 会把异常吞成一行 ⚠️，但缩水要更彻底）。
// ⚠️ **绝不 push**：本模块只做本地提交。推送是外部动作，归主人决定。
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/** 找不到 git 时依次尝试的绝对路径（Windows 上 Git 常不進 PATH） */
const GIT_FALLBACKS = [
  'C:/Users/admin/AppData/Local/Programs/Git/cmd/git.exe',
  'C:/Program Files/Git/cmd/git.exe',
  'E:/aaa/Git/cmd/git.exe',
];

/** 解析可用的 git 可执行文件；找不到返回 null */
function resolveGit() {
  const probe = (bin) => {
    try {
      const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 10000 });
      return r.status === 0 ? bin : null;
    } catch { return null; }
  };
  return probe('git') || GIT_FALLBACKS.map(probe).find(Boolean) || null;
}

/**
 * 对单个仓库执行「有变更就提交」（带节流）。
 *
 * @param {object} opts
 * @param {string} opts.repoDir 仓库根目录（含 .git）
 * @param {string} opts.label 用于日志与提交信息的前缀（如 'code' / 'data'）
 * @param {number} [opts.now] 当前时间戳（测试注入）
 * @param {number} [opts.everyMin=55] 节流分钟数
 * @param {(s:string)=>void} [opts.log] 打印函数
 * @returns {{ok:boolean, committed:boolean, files?:number, reason?:string}}
 */
export function autoSaveRepo({ repoDir, label, now = Date.now(), everyMin = 55, log = () => {} }) {
  // stamp 放在 .git/ 内 ⇒ 不进版本、不会被自己的 .gitignore 规则影响
  const stampFile = path.join(repoDir, '.git', 'autosave-stamp.json');

  // ① 仓库存在？
  if (!fs.existsSync(path.join(repoDir, '.git'))) {
    return { ok: false, committed: false, reason: 'not-a-repo' };
  }

  // ② 节流
  let stamp = {};
  try { stamp = JSON.parse(fs.readFileSync(stampFile, 'utf8') || '{}'); } catch { /* 首次 */ }
  if (stamp.at && (now - Number(stamp.at)) / 60000 < everyMin) {
    return { ok: true, committed: false, reason: 'throttled' };
  }

  // ③ git 可用？
  const git = resolveGit();
  if (!git) return { ok: false, committed: false, reason: 'no-git' };

  const run = (args) => spawnSync(git, args, { cwd: repoDir, encoding: 'utf8', timeout: 60000 });

  // ④ 有变更？
  const st = run(['status', '--porcelain']);
  if (st.status !== 0) return { ok: false, committed: false, reason: 'status-failed' };
  const lines = String(st.stdout || '').split(/\r?\n/).filter(Boolean);
  if (lines.length === 0) {
    // 无变更也算「跑过了」，刷新 stamp 避免每轮重复 status
    try { fs.mkdirSync(path.dirname(stampFile), { recursive: true }); fs.writeFileSync(stampFile, JSON.stringify({ at: now, files: 0 })); } catch {}
    return { ok: true, committed: false, reason: 'clean' };
  }

  // ⑤ add + commit
  const add = run(['add', '-A']);
  if (add.status !== 0) return { ok: false, committed: false, reason: 'add-failed' };

  const when = new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  const ts = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}:${pad(when.getMinutes())}`;
  const subject = `chore(auto): ${ts} · ${label} · ${lines.length} 个文件`;
  const body = lines.slice(0, 60).join('\n') + (lines.length > 60 ? `\n… 另有 ${lines.length - 60} 个文件` : '');

  const commit = run(['commit', '-m', subject, '-m', body, '--no-verify', '--quiet']);
  if (commit.status !== 0) {
    const err = String(commit.stderr || commit.stdout || '').slice(0, 200);
    // 无可提交（例如只有被忽略的文件）不算失败
    if (/nothing to commit|nothing added/i.test(err)) {
      try { fs.writeFileSync(stampFile, JSON.stringify({ at: now, files: 0 })); } catch {}
      return { ok: true, committed: false, reason: 'nothing-to-commit' };
    }
    log(`⚠️ git 自动提交失败（${label}）：${err.split('\n')[0]}`);
    return { ok: false, committed: false, reason: 'commit-failed' };
  }

  try { fs.writeFileSync(stampFile, JSON.stringify({ at: now, files: lines.length })); } catch {}
  log(`⑪ 自动提交（${label}）：${lines.length} 个文件`);
  return { ok: true, committed: true, files: lines.length };
}

/**
 * 一次处理两个仓库：外层代码 + 内层记忆数据。
 * @param {string} memDir `_dsh_memory` 根目录
 */
export function autoSaveBoth({ memDir, now = Date.now(), everyMin = 55, log = () => {} }) {
  const outer = autoSaveRepo({ repoDir: memDir, label: 'code', now, everyMin, log });
  const inner = autoSaveRepo({ repoDir: path.join(memDir, 'repos'), label: 'data', now, everyMin, log });
  const files = (outer.files || 0) + (inner.files || 0);
  return {
    ok: outer.ok && inner.ok,
    committed: !!(outer.committed || inner.committed),
    files,
    outer, inner,
    skipped: !outer.committed && !inner.committed,
  };
}
