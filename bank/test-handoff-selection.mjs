// 独立样本，避免扫描用户的 DSH、Codex 主目录或真实会话。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeHandoff, pickTurns, formatHandoff } from './handoff.mjs';

const stamp = n => new Date(Date.UTC(2026, 11, 20, 12, n)).toISOString();
const record = (type, payload, minute) => JSON.stringify({ type, payload, timestamp: stamp(minute) }) + '\n';
const user = (text, minute) => record('response_item', {
  type: 'message', role: 'user', content: [{ type: 'input_text', text }],
}, minute);
const answer = (text, phase = 'final_answer') => record('response_item', {
  type: 'message', role: 'assistant', phase, content: [{ type: 'output_text', text }],
}, 30);

export function runHandoffSelectionTests({ ok }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-selection-'));
  const cwd = path.join(root, 'project');
  const dir = path.join(root, 'bank');
  const home = path.join(root, 'sandbox');
  const folder = path.join(home, 'sessions');
  const keys = ['USERPROFILE', 'CODEX_HOME', 'DSH_HOME', 'APPDATA', 'HOME'];
  const prior = new Map(keys.map(key => [key, process.env[key]]));
  const read = (opts = {}) => writeHandoff(dir, { cwd, write: false, ...opts });
  const create = (id, messages, name = id) => {
    const file = path.join(folder, 'rollout-' + name + '.jsonl');
    const meta = { id, cwd, thread_source: 'user' };
    fs.writeFileSync(file, record('session_meta', meta, 0) + messages);
    return file;
  };
  try {
    for (const key of keys) process.env[key] = home;
    fs.mkdirSync(cwd);
    fs.mkdirSync(folder, { recursive: true });
    const here = create('here', user('当前任务', 7));
    create('here', user('同一线程的更早副本', 6), 'second-window');
    ok(!read({ sessionId: 'here' }).ok, '新会话排除同一线程的全部窗口，无候选不回填自身');
    ok(!read({ resume: true }).ok, '续聊缺少线程标识不能串到其他线程');
    ok(!read({ resume: true, sessionId: 'absent' }).ok, '续聊目标不存在，不回退到当前列表第一份');
    const second = create('second', user('第二个窗口', 4) + answer('测试已通过'));
    const third = create('third', user('第三个窗口', 3));
    const fourth = create('fourth', user('写文档', 1) + user('先处理窗口', 2) + answer('正在检查', 'commentary'));
    const when = new Date(stamp(20));
    fs.utimesSync(third, when, when);
    ok(read().label === 'here', '后台没有当前 ID，按有效用户时间选场，文件触碰不改变结果');
    const next = read({ sessionId: 'here' });
    ok(next.label === 'second' && next.text.includes('测试已通过'), '短指令保留，明确的简短答复不误判为进度');
    ok(read({ resume: true, sessionId: 'third' }).label === 'third', '续聊只读指定线程');
    ok(!fs.existsSync(dir), 'write:false 不产生任何输出文件');

    const save = () => read({ write: true });
    const baseline = save();
    ok(baseline.label === 'here' && save().reused, '同一输入复用交接缓存');
    const other = read({ write: true, sessionId: 'here' });
    ok(!other.reused && other.label === 'second', '改变排除身份时缓存失效');
    save();
    const oldTime = new Date(stamp(2));
    fs.appendFileSync(fourth, user('先修窗口，文档随后再写', 15) + answer('仅供测试的状态 42', 'commentary'));
    fs.utimesSync(fourth, oldTime, oldTime);
    const switched = save();
    ok(!switched.reused && switched.label === 'fourth', '修改前三份之外的候选，触发重新选场');
    ok(switched.text.includes('进行中') && switched.text.includes('状态 42'), '仅有进度时保留动作并标注进行中');
    ok(switched.text.includes('写文档') && switched.text.includes('先修窗口'), '优先级改变时保留旧任务和新的执行顺序');
    ok(save().reused, '再次执行时复用新结果');
    ok(!read({ write: true, force: true }).reused, 'force 明确要求重算');
    ok(!fs.existsSync(path.join(dir, 'index.json')), '滚动交接不进入检索索引');

    const complete = fs.readFileSync(path.join(dir, 'pages/handoff.md'), 'utf8');
    fs.appendFileSync(fourth, '{"type":"response_item"');
    const partial = save();
    ok(partial.partial && partial.text.includes('仅有部分记录'), '忽略未写完的尾行并明确标记');
    ok(fs.readFileSync(path.join(dir, 'state/handoff-previous.md'), 'utf8') === complete, '部分交接保留上一份完整快照');
    fs.truncateSync(fourth, fs.statSync(fourth).size - '{"type":"response_item"'.length);
    fs.appendFileSync(fourth, answer('按顺序依次处理') + answer('过期进展', 'commentary'));
    const done = save();
    ok(!done.partial && done.text.includes('按顺序依次处理') && !done.text.includes('过期进展'), '新最终答复覆盖进度，迟到的进度不覆盖答复');

    const big = record('event_msg', { text: 'x'.repeat(12 * 1024 * 1024) }, 30);
    fs.appendFileSync(here, big + user('当前大日志', 40));
    fs.appendFileSync(second, big + user('上一条大日志', 39) + answer('交接成功'));
    const large = read({ sessionId: 'here' });
    ok(large.label === 'second' && large.text.includes('交接成功'), '当前和上一条日志都超过 12 MiB，正确读取上一条');
    ok(large.partial && large.text.includes('仅有部分记录'), '与完整读取区分，标注尾读范围');
    const unfinished = pickTurns([
      { type: 'user/message', time: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '修' }] } },
      { type: 'turn/end', data: { reason: 'interrupted' } },
      { type: 'user/message', time: 2, data: { source: { kind: 'attachment' } } },
    ]);
    const text = formatHandoff(unfinished).text;
    ok(text.includes('已中断') && text.includes('意图未说明'), '中断与仅有附件不能误认为已完成');
    const uuid = '00000000-0000-0000-0000-000000000123';
    const request = '# Files mentioned by the user:\n## example.pdf\n## My request:\n修';
    create('session-' + uuid, user(request, 45) + answer('修复完成') + user('继续', 46));
    const same = read({ sessionId: uuid, resume: true });
    ok(same.ok && same.turns === 2 && !same.text.includes('example.pdf')
      && same.text.includes('修复完成') && same.text.includes('继续'), '带附件的短指令与继续各归其轮');
    ok(read({ sessionId: uuid }).label === 'here', '带前缀的线程不会被当作另一个会话');
    ok(!read({ sessionId: 'invalid/id' }).ok, '身份非法时不回退到其他会话');
    ok(!writeHandoff(dir, { write: false }).ok, '未知仓库无法进入默认个人工作区');
  } finally {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}
