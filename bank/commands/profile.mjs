// 双画像的 CLI 子命令（2026-12-02）—— 照 commands/mood.mjs 的拆法。
// 约定：本文件**不 import cli.mjs**（避免循环依赖）；只接 cli 传进来的上下文（opt / log / dir）。
import {
  addRef, formatProfileNote, formatProfileReport, loadOwner, loadRefs, promoteRef,
} from '../profile.mjs';

/**
 * `cli profile [show|ref|promote]`
 *   show    看主画像 + 本场景副画像（只读）
 *   ref     写一条副画像（任何会话可写，必须带 --evidence）
 *   promote 把副画像晋升为主画像（**只有 --source review 能写**，必须带 --reason）
 */
export function runProfileCommand({ sub = 'show', arg, opt, log, dir }) {
  if (sub === 'show') {
    if (opt('json')) { log(JSON.stringify({ owner: loadOwner(dir), refs: loadRefs(dir) }, null, 2)); return; }
    log(formatProfileReport(dir));
    return;
  }

  if (sub === 'ref') {
    try {
      const r = addRef(dir, {
        text: String(arg || opt('text', '')),
        evidence: opt('evidence', ''),
        source: opt('source', 'infer'),
      });
      log(`✅ 副画像已记录（本场景第 ${r.profile.items.length} 条）：${r.item.text}`);
      log('   ⚠️ 它**只作参考**，不会进事实通道；要晋升成主画像用 `cli profile promote --index 0 --reason "..." --source review`。');
    } catch (e) { log(`❌ ${e.message}`); process.exitCode = 1; }
    return;
  }

  if (sub === 'promote') {
    try {
      const idx = opt('index', '');
      const r = promoteRef(dir, {
        index: idx === '' || idx === undefined ? undefined : Number(idx),
        text: opt('text', ''),
        reason: opt('reason', ''),
        source: opt('source', 'infer'),
      });
      log(`✅ 已晋升为主画像（第 ${r.profile.items.length} 条）：${r.item.text}`);
      log(`   理由：${r.item.reason}`);
      log(formatProfileNote(dir));
    } catch (e) { log(`❌ ${e.message}`); process.exitCode = 1; }
    return;
  }

  log('用法：cli profile [show] | ref "观察" --evidence "主人原话" | promote --index N --reason "为什么" --source review');
}
