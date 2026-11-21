// ============================================================================
// test-safewrite.mjs —— 第 29 节：并发安全的读-改-写
//   v1 2026-11-08 建立（讨论区指出 sync 会静默覆盖用户手改）
//   v2 2026-11-21 加第 ⑦ 条（同一讨论区追问：检查与写入必须在同一把锁内）
//
// 本节守五条不变量：
//   ① 无并发时正常写
//   ② 读后写前有人改过 ⇒ 重读重做，两边都不丢
//   ③ 目标节已被别人改掉 ⇒ 拒绝写（不硬覆盖），报 target-missing
//   ④ 持续冲突 ⇒ 放弃且不写坏文件
//   ⑤ 无需改动时不写盘
//   ⑥ 指纹稳定且能区分内容
//   ⑦ 【v2 新增】两个**独立进程**同时通过写前检查、各改不同节 ⇒ 两处都保住
//      —— 这条测的是 v1 挡不住的那个窗口：read 与 write 之间没有锁，
//         两个写者能同时通过指纹比对，后写者静默覆盖先写者。
//      实测背景（2026-11-21）：v1 在 30 轮并发里丢了 19 轮，且两边都返回 written=true。
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { mutateFile, replaceSectionSafely, fingerprintOf } from './safe-write.mjs';

export function runSafeWriteTests({ ok }) {
  console.log('== 29. 并发安全的读-改-写（2026-11-08 建立，2026-11-21 加跨进程锁） ==');
  const T = path.join(os.tmpdir(), 'mb-safewrite-' + process.pid);
  fs.rmSync(T, { recursive: true, force: true });
  fs.mkdirSync(T, { recursive: true });
  const f = path.join(T, 'page.md');
  const base = '# demo\n\n## 节A\n旧A\n\n## 节B\n旧B\n';
  const cleanup = () => fs.rmSync(T, { recursive: true, force: true });

  // ① 无并发：正常写
  fs.writeFileSync(f, base);
  const r1 = mutateFile(f, (t) => t.replace('旧A', '新A'));
  ok(r1.written && fs.readFileSync(f, 'utf8').includes('新A'), '① 无并发时正常写入');

  // ② 读后写前被外部改过 ⇒ 重读重做，用户编辑与本次修改都在
  fs.writeFileSync(f, base);
  let injected = false;
  const r2 = mutateFile(f, (t) => {
    if (!injected) { injected = true; fs.writeFileSync(f, t.replace('旧B', '用户手改B ★')); }
    return t.replace('旧A', '新A');
  });
  const t2 = fs.readFileSync(f, 'utf8');
  ok(r2.written && r2.retries >= 1, '② 检测到并发后重做（retries ≥ 1）');
  ok(t2.includes('用户手改B ★'), '② 用户那次编辑**没被覆盖**（v1 之前的写法会丢）');
  ok(t2.includes('新A'), '② 后台整理也生效（两边都不丢）');

  // ③ 目标节已被改掉 ⇒ 拒绝写
  fs.writeFileSync(f, base);
  const oldSec = '## 节A\n旧A\n';
  fs.writeFileSync(f, base.replace(oldSec, '## 节A\n用户已改\n'));
  const r3 = replaceSectionSafely(f, oldSec, '## 节A\n新A\n');
  ok(!r3.written && r3.reason === 'target-missing', '③ 目标节已变 ⇒ 拒绝写并报 target-missing');
  ok(fs.readFileSync(f, 'utf8').includes('用户已改'), '③ 用户内容原样保留');

  // ④ 持续冲突 ⇒ 放弃且文件完整
  fs.writeFileSync(f, base);
  let n = 0;
  const r4 = mutateFile(f, (t) => { fs.writeFileSync(f, t + `<!-- x${++n} -->\n`); return t.replace('旧A', '新A'); }, { retries: 2 });
  ok(!r4.written && r4.reason === 'conflict-give-up', '④ 持续冲突 ⇒ 放弃（不硬写）');
  ok(fs.readFileSync(f, 'utf8').includes('# demo'), '④ 放弃后文件仍完整');

  // ⑤ 无改动不写盘（mtime 不变）
  fs.writeFileSync(f, base);
  const m0 = fs.statSync(f).mtimeMs;
  const r5 = mutateFile(f, (t) => t);
  ok(!r5.written && r5.reason === 'no-change' && fs.statSync(f).mtimeMs === m0, '⑤ 无需改动时不写盘');

  // ⑥ 指纹函数稳定（同一内容同指纹、不同内容不同指纹）
  ok(fingerprintOf('abc') === fingerprintOf('abc') && fingerprintOf('abc') !== fingerprintOf('abd'), '⑥ 指纹稳定且能区分内容');

  // ⑦ 【v2】跨进程并发回归 —— 两个独立进程同时进入写前检查、各改一处
  //   要点：主测试保持同步，所以用一个「协调器」子进程内部并发起两个写者，
  //         再用 execFileSync 同步等它跑完。协调器是 .mjs，可用顶层 await。
  try {
    const ROUNDS = 10;
    const swUrl = new URL('./safe-write.mjs', import.meta.url).href;
    const target = path.join(T, 'race.md');
    const workerPath = path.join(T, 'race-worker.mjs');
    const coordPath = path.join(T, 'race-coord.mjs');

    fs.writeFileSync(workerPath, `
import { mutateFile } from ${JSON.stringify(swUrl)};
const [file, tag, startAt] = process.argv.slice(2);
// 忙等到共同起点，尽量让两个进程的 read 重叠（这正是 v1 的裸窗口）
while (Date.now() < Number(startAt)) { /* spin */ }
const r = mutateFile(file, (t) => (t.includes(tag) ? null : t + '\\n' + tag), { retries: 0 });
process.stdout.write(JSON.stringify({ tag, written: r.written, reason: r.reason }));
`, 'utf8');

    fs.writeFileSync(coordPath, `
import { spawn } from 'node:child_process';
import fs from 'node:fs';
const [file, worker, rounds] = process.argv.slice(2);
const N = Number(rounds);
const run = (tag, startAt) => new Promise((resolve) => {
  const p = spawn(process.execPath, [worker, file, tag, String(startAt)], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', (d) => { out += d.toString(); });
  p.on('close', () => { try { resolve(JSON.parse(out)); } catch { resolve({ written: false, reason: 'parse-fail' }); } });
});
let lost = 0, both = 0, lockTimeout = 0;
for (let i = 0; i < N; i++) {
  fs.writeFileSync(file, 'BASE', 'utf8');
  try { fs.unlinkSync(file + '.lock'); } catch {}
  const startAt = Date.now() + 300;
  const [a, b] = await Promise.all([run('EDIT_A', startAt), run('EDIT_B', startAt)]);
  const txt = fs.readFileSync(file, 'utf8');
  const okA = txt.includes('EDIT_A'), okB = txt.includes('EDIT_B');
  if (a.written && b.written) both++;
  if (!okA || !okB) lost++;
  if (a.reason === 'lock-timeout' || b.reason === 'lock-timeout') lockTimeout++;
}
process.stdout.write(JSON.stringify({ lost, both, lockTimeout, rounds: N }));
`, 'utf8');

    const out = execFileSync(process.execPath, [coordPath, target, workerPath, String(ROUNDS)], {
      encoding: 'utf8',
      timeout: 180_000,
    });
    const res = JSON.parse(out.trim());
    ok(res.lost === 0, `⑦ 跨进程并发：${res.rounds} 轮无一方修改被覆盖（实测丢失 ${res.lost} 轮；v1 在此场景约 60% 丢失）`);
    ok(res.both === res.rounds, `⑦ 跨进程并发：${res.both}/${res.rounds} 轮两边修改都保住`);
    ok(res.lockTimeout === 0, `⑦ 跨进程并发：无锁超时（${res.lockTimeout} 次）`);
  } catch (e) {
    ok(false, `⑦ 跨进程并发回归未能运行：${String(e && e.message || e).slice(0, 120)}`);
  }

  cleanup();
}
