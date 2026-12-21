// 只构造短期状态样本。通过对外入口验证旧钩子和命令行的调用方式。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { touchLive, readLiveThread, readLive, liveText, pruneLive } from './live.mjs';
import { readPrevUserMsg } from './hooks/query-expand.mjs';
import { acquireFileLock } from './safe-write.mjs';

export function runLiveStoreTests({ ok }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-live-store-'));
  const cwd = path.join(root, '甲');
  const other = path.join(root, '乙');
  const dir = path.join(root, 'live');
  const id = '01234567-89ab-cdef-0123-456789abcdef';
  const alias = 'session-' + id;
  const save = patch => touchLive(root, { cwd, sessionId: id, ...patch });
  const read = () => readLiveThread(root, alias, cwd);
  const list = () => readLive(root, { cwd });
  const put = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  const minute = 60000;
  try {
    fs.mkdirSync(cwd);
    fs.mkdirSync(other);
    ok(!read() && list().length === 0 && pruneLive(root) === 0, '首次运行无需预建 live 目录');
    ok(!save({ sessionId: '' }) && !save({ sessionId: '../x' }), '拒绝空 ID 和越界路径');
    ok(!save({ cwd: './甲' }) && !save({ cwd: undefined }), '仓库不明确时不写会话');
    ok(!fs.existsSync(dir), '无效身份不产生临时文件和目录');

    fs.mkdirSync(dir);
    const ts = Date.now() - 3 * minute;
    const old = { sessionId: alias, cwd, userMsg: '甲的旧消息', startedAt: ts, lastSeenAt: ts };
    put(alias + '.json', old);
    put(id + '.json', { ...old, sessionId: id, lastSeenAt: ts - minute, userMsg: '再早一轮' });
    ok(readLiveThread(root, id.toUpperCase(), cwd)?.userMsg === old.userMsg, '异名旧文件按时间合并');
    ok(list().length === 1 && readLiveThread(root, id)?.cwd === cwd, '无歧义的旧版读取仍可用');
    ok(!readLiveThread(root, id, other), '同名旧记录必须核对仓库');
    ok(save({ userMsg: '甲仓库修理键盘', files: ['src/first.py'] }), '首次更新从旧状态接续');
    ok(read()?.startedAt === ts && list().length === 1, '新旧格式并存时保留开始时间且只列一次');
    const oldRaw = fs.readFileSync(path.join(dir, alias + '.json'), 'utf8');
    ok(JSON.stringify(old) === oldRaw, '原旧文件不被覆写');
    ok(save({ cwd: other, userMsg: '乙仓库测试' }), '同一线程 ID 可在第二个仓库独立活动');
    ok(read()?.userMsg === '甲仓库修理键盘' && !readLiveThread(root, alias, other)?.files.length,
      '同名跨仓库写入不丢状态或借用文件列表');
    ok(readPrevUserMsg(root, id, other) === '乙仓库测试', '短问题接续只取目标仓库上一轮');
    ok(readLive(root).length === 2 && !readLiveThread(root, id), '无仓库的单条查询遇到歧义时拒绝猜测');
    ok(readPrevUserMsg(root, id, '.') === '' && readLive(root, { cwd: '.' }).length === 0,
      '无法识别仓库时不回退到全局列表');

    const normalized = process.platform === 'win32' ? cwd.toUpperCase() : cwd;
    save({ cwd: normalized, sessionId: alias.toUpperCase(), files: ['src/second.py'] });
    ok(list().length === 1 && read()?.files.map(f => f.path).join() === 'src/second.py,src/first.py',
      '同一仓库两个窗口的 UUID 写法不同也能合并文件');
    ok(liveText(root, { cwd, selfId: alias }) === '', '注入排除同一线程和其他仓库');
    save({ sessionId: 'neighbor', userMsg: '处理键盘回弹' });
    const visible = liveText(root, { cwd, selfId: id, prompt: '键盘损坏修复' });
    ok(visible.includes('处理键盘回弹') && !visible.includes('乙仓库'), '相关性筛选仅在本仓库生效');
    ok(!liveText(root, { cwd, selfId: id, prompt: 'redis' }), '有关键词时过滤无关会话');
    ok(!liveText(root, { cwd, now: Date.now() + 31 * minute }), '实时注入保留 30 分钟窗口');
    ok(readLive(root, { now: Date.now() + 121 * minute }).length === 0, '列表只保留 120 分钟');
    save({ root: 'omit', userMsg: '文'.repeat(90), files: Array.from('abcdefghij') });
    ok(read()?.userMsg.length === 60 && read()?.files.length === 6 && !('root' in read()), '沿用消息和文件数预算');

    const prefix = '# Files mentioned by the user:\n- private.txt\n';
    const secret = 'sk-' + 'a'.repeat(20);
    const raw = prefix + '\n## My request:\n检查配置 ' + secret;
    put('old.json', { ...old, sessionId: 'old', userMsg: raw });
    put('cut.json', { ...old, sessionId: 'cut', userMsg: prefix });
    ok(readPrevUserMsg(root, 'old', cwd) === '检查配置 [凭据已隐藏]', '旧记录读取时仅取请求并脱敏');
    ok(readPrevUserMsg(root, 'cut', cwd) === '', '只有附件前缀不当作上一轮提问');
    ok(!JSON.stringify(list()).includes(secret) && !liveText(root, { cwd }).includes('private.txt'),
      '看板和实时注入不回显旧附件及密钥');
    save({ userMsg: raw });
    const current = fs.readdirSync(dir).filter(name => name.startsWith('live~'));
    const newText = current.map(name => fs.readFileSync(path.join(dir, name), 'utf8')).join('');
    ok(newText.includes('[凭据已隐藏]') && !newText.includes(secret) && !newText.includes('private.txt'),
      '新记录在写入前先脱敏和清理附件');
    const target = current.find(name => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')).cwd === other);
    const lock = acquireFileLock(path.join(dir, target));
    try {
      ok(!save({ cwd: other, userMsg: '抢占' }) && readPrevUserMsg(root, id, other) === '乙仓库测试',
        '并发写入拿不到锁时不破坏已有记录');
    } finally { lock.release(); }

    const stale = { ...old, lastSeenAt: ts - 180 * minute };
    put('handoff-state.json', { sid: id, lastSeenAt: stale.lastSeenAt });
    put('wrong.json', { ...stale, sessionId: 'other-id' });
    put('invalid.json', { ...stale, sessionId: 'invalid', lastSeenAt: 'bad-date' });
    ok(!readLiveThread(root, 'invalid', cwd) && !readLiveThread(root, 'wrong', cwd),
      '旧格式的非法时间和错位记录不能参与短问题接续');
    put('stale.json', { ...stale, sessionId: 'stale' });
    ok(!readLiveThread(root, 'stale', cwd), '单线程读取不能取回看板已过期的消息');
    fs.writeFileSync(path.join(dir, 'broken.json'), '{');
    fs.mkdirSync(path.join(dir, 'self-state'));
    put('self-state/status.json', { ...stale, sessionId: 'status' });
    ok(pruneLive(root) === 1 && !fs.existsSync(path.join(dir, 'stale.json')), '按身份和有效时间清理旧会话');
    ok(pruneLive(root, { now: Date.now() + 121 * minute }) === current.length + 4,
      '过期后清理新格式及两种旧格式的全部副本');
    const protectedNames = ['handoff-state.json', 'wrong.json', 'invalid.json', 'broken.json', 'self-state/status.json'];
    ok(protectedNames.every(name => fs.existsSync(path.join(dir, name))), '保留无关、损坏、身份错位和子目录文件');
    put('prior.json', { ...old, sessionId: 'prior', userMsg: '本次允许删除演示文件' });
    ok(!readPrevUserMsg(root, 'prior', cwd), '旧记录的单次授权不拼进查询');
    save({ userMsg: '请检查窗口'.repeat(20) + '（仅限本次）' });
    ok(!read()?.userMsg, '先过滤末尾范围，再做显示截断');
    put('heartbeat.json', { ...old, sessionId: 'heartbeat', lastSeenAt: ts - 28 * minute });
    save({ sessionId: 'heartbeat', event: 'SessionStart' });
    ok(!readPrevUserMsg(root, 'heartbeat', cwd), '开场心跳不能复活 31 分钟前的消息');
    save({ userMsg: '恢复正常消息' });
    const at = read()?.userMsgAt;
    save({ event: 'PostToolUse', files: ['other.py'] });
    ok(Number.isFinite(at) && read()?.userMsgAt === at && read()?.userMsg === '恢复正常消息',
      '工具事件不修改用户消息的时间');
    const future = readLive(root, { cwd, now: Date.now() + 31 * minute });
    ok(future.length > 0 && future.every(row => !row.userMsg), '会话仍保留时用户消息可以独立过期');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
