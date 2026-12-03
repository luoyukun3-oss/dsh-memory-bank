/**
 * 轮内注入回归：执行插件源码的真实 apply / session/event / agent/pre-step。
 * 唯一源码变换：移除 ESM 声明；动态 quick-cue 模块加载替换为固定词匹配依赖。
 * 不替换任何排队、额度、频控、统计、投递逻辑；不写生产文件或记忆状态。
 * node _dsh_memory/bank/test-live-injection.mjs
 * node _dsh_memory/bank/test-live-injection.mjs --git-ref HEAD
 * node _dsh_memory/bank/test-live-injection.mjs --source <index.js>
 * Git 基线从插件仓库只读获取，不落临时文件；失败返回 exit 1。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const repo = path.join(root, 'dsh-memory-bank-live')
const args = process.argv.slice(2)
function option(key) {
  const i = args.indexOf(key)
  if (i < 0) return undefined
  assert.ok(args[i + 1], `${key} 缺少值`)
  return args[i + 1]
}
const ref = option('--git-ref')
const sourcePath = option('--source') || path.join(repo, 'src/index.js')
const source = ref
  ? execFileSync('git', ['-C', repo, 'show', `${ref}:src/index.js`], { encoding: 'utf8' })
  : readFileSync(sourcePath, 'utf8')
const hash = createHash('sha256').update(source).digest('hex').slice(0, 16)
console.log(`SOURCE ${ref ? `git:${ref}:src/index.js` : sourcePath} SHA256=${hash}`)

// 只隔离外部判据加载：词表内容不是这些队列/投递回归的被测对象。
function quickCue({ reason, text }, { usedToolIds = [] } = {}) {
  const corpus = `${reason}\n${text}`
  const ids = ['git', 'backup', 'archive'].filter(id =>
    corpus.includes(`CUE:${id}`) && !usedToolIds.includes(id))
  return { ids, text: ids.map(id => `QUICK:${id}`).join('\n') }
}
function isolatedSource(raw) {
  let code = raw.replace(/^import[^\n]*\r?\n/gm, '').replace(/^export /gm, '')
  const loader = /  function ensureQuickCue\(\) \{[\s\S]*?\r?\n  \}\r?\n  ensureQuickCue\(\)/g
  assert.equal([...code.matchAll(loader)].length, 1, 'quick-cue 依赖加载锚点必须唯一')
  code = code.replace(loader, '  function ensureQuickCue() { quickCueFn = __quickCueDependency }\n  ensureQuickCue()')
  return `${code}\n;globalThis.__apply = apply;`
}
const code = isolatedSource(source)
const { quickCue: realQuickCue } = await import(pathToFileURL(path.join(root, '_dsh_memory/bank/quick-cue.mjs')).href)

class Clock {
  now = 1000000
  timers = new Map()
  serial = 0
  setTimeout = (fn, delay) => {
    const token = { id: ++this.serial, unref() {} }
    this.timers.set(token, { at: this.now + Number(delay), fn })
    return token
  }
  clearTimeout = token => this.timers.delete(token)
  advance(ms) {
    const end = this.now + ms
    while (true) {
      const due = [...this.timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      this.now = due[1].at
      this.timers.delete(due[0])
      due[1].fn()
    }
    this.now = end
  }
}
// 微任务清空，没有 sleep、真实子进程或真实时间依赖。
async function flush() { for (let i = 0; i < 12; i++) await Promise.resolve() }
async function harness(config = {}, dependency = quickCue) {
  const clock = new Clock()
  class FakeDate extends Date { static now() { return clock.now } }
  const listeners = new Map()
  const jobs = []
  const warnings = []
  let serial = 0
  const ctx = {
    on(name, fn) {
      const list = listeners.get(name) || []
      list.push(fn)
      listeners.set(name, list)
    },
    workingDirectory: { get: () => root },
    logger: { warn: value => warnings.push(value), info() {} },
  }
  function spawn(_node, argv, options) {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.kill = () => { child.emit('close', 1); child.emit('exit', 1) }
    const job = { script: path.basename(argv[0]), argv, options, child, payload: undefined, done: false }
    job.finish = (text = '') => {
      assert.equal(job.done, false, 'mock 子进程不能重复完成')
      job.done = true
      child.stdout.emit('data', JSON.stringify({ hookSpecificOutput: { additionalContext: text } }))
      child.emit('close', 0)
      child.emit('exit', 0)
    }
    child.stdin = {
      write(value) { job.payload = JSON.parse(value) },
      end() {
        if (job.script === 'session-start.mjs') queueMicrotask(() => job.finish('BOOT'))
        else if (job.script === 'user-prompt.mjs' && !config.testDelayPrompt) queueMicrotask(() => job.finish(''))
      },
    }
    jobs.push(job)
    if (options.stdio === 'ignore') queueMicrotask(() => job.finish(''))
    return child
  }
  // schemastery 只是声明期依赖；链式 schema 调用不改变 apply 的配置。
  const schema = new Proxy(function () {}, { get: () => schema, apply: () => schema })
  const sandbox = {
    spawn, randomUUID: () => `test-message-${++serial}`, path, pathToFileURL,
    z: schema, __quickCueDependency: dependency, Date: FakeDate,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    process: { env: {} },
  }
  vm.runInNewContext(code, sandbox, { filename: sourcePath, timeout: 1000 })
  sandbox.__apply(ctx, {
    workspaceRoot: root, injectEnabled: true, enabled: true,
    midRecallEnabled: false, cotWatchEnabled: false, quickCueEnabled: false,
    midRecallMinChars: 1, midRecallIntervalMs: 0, midRecallMaxPerTurn: 3,
    cotWatchIntervalMs: 0, cotWatchMaxPerTurn: 3,
    quickCueMinIntervalMs: 5000, quickCueMaxPerTurn: 3,
    ...config,
  })
  const session = { id: 'session-test' }
  const emit = (name, ...values) => { for (const fn of listeners.get(name) || []) fn(...values) }
  emit('session/created', session)
  const pre = listeners.get('agent/pre-step')
  assert.equal(pre?.length, 1, '必须执行真实 apply 注册的 pre-step 监听器')
  async function step(turn = 1, kind = 'enter', options = {}) {
    const decision = kind === 'enter' ? { kind, messages: options.invalidMessages ? {} : [] } : { kind }
    const messages = options.prompt ? [{ role: 'user', content: [{ type: 'text', text: options.prompt }] }] : []
    const result = await pre[0]({ agent: session, turn, step: 2, messages }, async () => decision)
    if (!options.allowWarning) assert.equal(warnings.length, 0, warnings.join('\n'))
    return result
  }
  function assistant(turn, text, reason = '思考', stepNo = 1, extra = []) {
    emit('session/event', session, {
      type: 'assistant/message',
      data: { turn, step: stepNo, usage: { inputTokens: 1, outputTokens: 1 },
        message: { role: 'assistant', content: [{ type: 'reasoning', text: reason }, { type: 'text', text }, ...extra] } },
    })
  }
  function tool(turn, text = '工具返回内容', stepNo = 1) {
    emit('session/event', session, {
      type: 'tool/result', data: { turn, step: stepNo, message: { role: 'tool', content: [{ type: 'text', text }] } },
    })
  }
  function hook(script) { return jobs.filter(j => j.script === script) }
  await step() // 初始化开场，后续断言只检查轮内消息。
  await flush()
  assert.equal(clock.timers.size, 0, '初始化后不能遗留定时器')
  return { step, assistant, tool, hook, clock, jobs, warnings }
}
function textOf(result) {
  return (result.messages || []).flatMap(m => m.content || []).map(b => b.text || '').join('\n')
}
function includes(result, needle) { assert.ok(textOf(result).includes(needle), `缺少 ${needle}；实际=${JSON.stringify(textOf(result))}`) }
function excludes(result, needle) { assert.ok(!textOf(result).includes(needle), `不应出现 ${needle}；实际=${JSON.stringify(textOf(result))}`) }
const cases = []
const test = (name, fn) => cases.push({ name, fn })

test('quick reject 保留 pending；下一 enter 注入且成功额度只扣一次', async () => {
  const h = await harness({ quickCueEnabled: true, quickCueMaxPerTurn: 1 })
  h.assistant(1, 'CUE:backup')
  assert.equal((await h.step(1, 'reject')).kind, 'reject')
  includes(await h.step(), 'QUICK:backup')
  excludes(await h.step(), 'QUICK:backup')
  h.clock.advance(5000)
  h.assistant(1, 'CUE:archive')
  excludes(await h.step(), 'QUICK:archive')
})

test('quick 5s 冷却内新 ID 延迟送；不丢且不重复送', async () => {
  const h = await harness({ quickCueEnabled: true })
  // Git 已按主人规则独立；普通 ID 用 backup/archive 验共享 5s。
  h.assistant(1, 'CUE:backup')
  includes(await h.step(), 'QUICK:backup')
  h.clock.advance(100)
  h.assistant(1, 'CUE:archive')
  excludes(await h.step(), 'QUICK:archive')
  h.clock.advance(4899)
  excludes(await h.step(), 'QUICK:archive')
  h.clock.advance(1)
  const sent = await h.step()
  includes(sent, 'QUICK:archive')
  excludes(sent, 'QUICK:backup')
  excludes(await h.step(), 'QUICK:archive')
})

test('quick 同步多个新 ID 追加，不覆盖、重复 ID 不重复提醒', async () => {
  const h = await harness({ quickCueEnabled: true })
  h.assistant(1, 'CUE:git')
  h.assistant(1, 'CUE:git CUE:backup')
  const sent = await h.step()
  includes(sent, 'QUICK:git')
  includes(sent, 'QUICK:backup')
  assert.equal(textOf(sent).split('QUICK:git').length - 1, 1)
})

for (const [channel, script, enable, trigger] of [
  ['mid', 'mid-recall.mjs', 'midRecallEnabled', h => h.tool(1)],
  ['cot', 'cot-watch.mjs', 'cotWatchEnabled', h => h.assistant(1, '正常正文')],
]) {
  test(`${channel} reject 不消费 ready；下一 enter 注入`, async () => {
    const h = await harness({ [enable]: true })
    trigger(h)
    h.hook(script)[0].finish(`${channel}:READY`)
    await flush()
    assert.equal((await h.step(1, 'reject')).kind, 'reject')
    includes(await h.step(), `${channel}:READY`)
    excludes(await h.step(), `${channel}:READY`)
  })
  test(`${channel} ready 未消费不得被后续结果覆盖`, async () => {
    const h = await harness({ [enable]: true })
    trigger(h)
    h.hook(script)[0].finish(`${channel}:FIRST`)
    await flush()
    trigger(h)
    assert.equal(h.hook(script).length, 1, 'ready 未消费时不应再起判定进程')
    includes(await h.step(), `${channel}:FIRST`)
  })
  test(`${channel} 空返回不扣成功额度；仍可继续判定并送达`, async () => {
    const h = await harness({ [enable]: true, midRecallMaxPerTurn: 1, cotWatchMaxPerTurn: 1 })
    for (let i = 0; i < 3; i++) {
      trigger(h)
      assert.equal(h.hook(script).length, i + 1, '空返回不能吃掉唯一成功额度')
      h.hook(script)[i].finish('')
      await flush()
      await h.step()
    }
    trigger(h)
    h.hook(script)[3].finish(`${channel}:SUCCESS`)
    await flush()
    includes(await h.step(), `${channel}:SUCCESS`)
    trigger(h)
    assert.equal(h.hook(script).length, 4, '真正成功后应执行额度上限')
  })
  test(`${channel} 旧轮 ready / 晚返回不得注入新轮`, async () => {
    const h = await harness({ [enable]: true })
    trigger(h)
    excludes(await h.step(2), `${channel}:OLD`)
    h.hook(script)[0].finish(`${channel}:OLD`)
    await flush()
    excludes(await h.step(2), `${channel}:OLD`)
    if (channel === 'mid') h.tool(2)
    else h.assistant(2, '新轮正文')
    h.hook(script)[1].finish(`${channel}:NEW`)
    await flush()
    includes(await h.step(2), `${channel}:NEW`)
  })
  test(`${channel} 旧轮 pending 不阻挡新轮；乱序返回不覆盖新槽`, async () => {
    const h = await harness({ [enable]: true })
    trigger(h)
    if (channel === 'mid') h.tool(2)
    else h.assistant(2, '新轮正文')
    assert.equal(h.hook(script).length, 2)
    h.hook(script)[1].finish(`${channel}:NEW`)
    h.hook(script)[0].finish(`${channel}:OLD`)
    await flush()
    const sent = await h.step(2)
    includes(sent, `${channel}:NEW`)
    excludes(sent, `${channel}:OLD`)
  })
}

test('quick 旧轮 ready 不串入新轮；新轮额度独立', async () => {
  const h = await harness({ quickCueEnabled: true, quickCueMaxPerTurn: 1 })
  h.assistant(1, 'CUE:git')
  excludes(await h.step(2), 'QUICK:git')
  h.assistant(2, 'CUE:backup')
  const sent = await h.step(2)
  includes(sent, 'QUICK:backup')
  excludes(sent, 'QUICK:git')
})

test('cot 每个有效步累计：pending、ready、冷却均不截断统计；换轮重置', async () => {
  const h = await harness({ cotWatchEnabled: true, cotWatchIntervalMs: 5000 })
  const toolCall = [{ type: 'tool-call', id: 'tc', name: 'read', arguments: '{}' }]
  h.assistant(1, '读取：', 'aa', 1, toolCall) // 起判定；steps=1
  h.assistant(1, '读取：', 'bbb', 2, toolCall) // pending/cooldown
  h.hook('cot-watch.mjs')[0].finish('COT:FIRST')
  await flush()
  h.assistant(1, '读取：', 'cccc', 3, toolCall) // ready/cooldown
  includes(await h.step(), 'COT:FIRST')
  h.assistant(1, '读取：', 'ddddd', 4, toolCall) // consumed/cooldown
  assert.equal(h.hook('cot-watch.mjs').length, 1)
  h.clock.advance(5000)
  h.assistant(1, '读取：', 'eeeeee', 5, toolCall)
  const next = h.hook('cot-watch.mjs')[1]
  assert.equal(next.payload.turnSteps, 5)
  assert.equal(next.payload.turnReasonLen, 20)
  assert.equal(next.payload.turnAbortSteps, 5)
  next.finish('')
  await flush()
  h.assistant(2, '读取：', 'z', 1, toolCall)
  const reset = h.hook('cot-watch.mjs')[2]
  assert.equal(reset.payload.turnSteps, 1)
  assert.equal(reset.payload.turnReasonLen, 1)
  assert.equal(reset.payload.turnAbortSteps, 1)
  reset.finish('')
  await flush()
})

test('构造消息失败不能消费 quick ready 或成功额度', async () => {
  const h = await harness({ quickCueEnabled: true, quickCueMaxPerTurn: 1 })
  h.assistant(1, 'CUE:git')
  // 真监听器对非 iterable decision.messages 的容错分支；不修改生产函数。
  await h.step(1, 'enter', { invalidMessages: true, allowWarning: true })
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /注入失败/)
  h.warnings.length = 0
  includes(await h.step(), 'QUICK:git')
})

test('真实 quickCue：Git 连续四轮仍提醒；同轮重复不刷屏', async () => {
  const probe = realQuickCue({ text: '先备份一下再动手' })
  assert.ok(probe?.ids.includes('git'), '真实词表备份句必须命中 Git')
  const h = await harness({ quickCueEnabled: true }, realQuickCue)
  for (let turn = 1; turn <= 4; turn++) {
    h.assistant(turn, '先备份一下再动手')
    includes(await h.step(turn), probe.text)
    h.assistant(turn, '先备份一下再动手')
    excludes(await h.step(turn), probe.text)
  }
})

test('真实 quickCue：正文标签泄漏同轮只提示一次', async () => {
  // ⚠️ 2026-12-03：判据文案改了（主人要求「给正确格式，别反复复述错误格式」），
  //    断言从旧文案「思考链标签泄漏」改成新文案的稳定特征「正确形态」。
  //    别把断言写回成会随措辞漂移的整句 —— 认「正确形态」这类结构性词。
  const MARK = '正确形态'
  const h = await harness({ quickCueEnabled: true }, realQuickCue)
  h.assistant(1, '<thinking>这段不该给用户看</thinking>')
  includes(await h.step(), MARK)
  h.clock.advance(5000)
  h.assistant(1, '<thinking>再次泄漏</thinking>')
  excludes(await h.step(), MARK)
})

test('等待 user-prompt hook 时新 quick 追加不会被 snapshot 清掉', async () => {
  const h = await harness({ quickCueEnabled: true, testDelayPrompt: true })
  h.assistant(2, 'CUE:backup')
  const entering = h.step(2, 'enter', { prompt: '请继续执行测试' })
  await flush()
  assert.equal(h.hook('user-prompt.mjs').length, 1)
  h.assistant(2, 'CUE:archive')
  h.hook('user-prompt.mjs')[0].finish('PROMPT:DELAYED')
  const sent = await entering
  includes(sent, 'QUICK:backup')
  includes(sent, 'QUICK:archive')
  includes(sent, 'PROMPT:DELAYED')
  excludes(await h.step(2), 'QUICK:archive')
})

for (const phase of ['pending', 'ready', 'cooldown']) {
  test(`mid ${phase} 收到 B 保存 backlog；A 不被覆盖，B 后续被检索并送达`, async () => {
    const h = await harness({ midRecallEnabled: true, midRecallIntervalMs: 5000 })
    h.tool(1, 'CUE-A')
    if (phase === 'pending') h.tool(1, 'CUE-B')
    h.hook('mid-recall.mjs')[0].finish('RECALL:A')
    await flush()
    if (phase === 'ready') h.tool(1, 'CUE-B')
    includes(await h.step(), 'RECALL:A')
    if (phase === 'cooldown') h.tool(1, 'CUE-B')
    assert.equal(h.hook('mid-recall.mjs').length, 1)
    h.clock.advance(5000)
    await h.step()
    await flush()
    assert.equal(h.hook('mid-recall.mjs').length, 2, '后续 enter 应启动 backlog B 的召回')
    assert.ok(h.hook('mid-recall.mjs')[1].payload.text.includes('CUE-B'))
    h.hook('mid-recall.mjs')[1].finish('RECALL:B')
    await flush()
    includes(await h.step(), 'RECALL:B')
    excludes(await h.step(), 'RECALL:A')
  })
}

test('Git-only 提示不抢普通 quick 成功额度与冷却起点', async () => {
  const h = await harness({ quickCueEnabled: true, quickCueMaxPerTurn: 1 })
  h.assistant(1, 'CUE:git')
  includes(await h.step(), 'QUICK:git')
  h.assistant(1, 'CUE:backup')
  includes(await h.step(), 'QUICK:backup')
  h.clock.advance(5000)
  h.assistant(1, 'CUE:archive')
  excludes(await h.step(), 'QUICK:archive')
})

test('mid backlog B 尚未启动时新 C 到达，起任务合并 B+C 不丢 B', async () => {
  const h = await harness({ midRecallEnabled: true, midRecallIntervalMs: 5000 })
  h.tool(1, 'CUE-A')
  h.tool(1, 'CUE-B')
  h.hook('mid-recall.mjs')[0].finish('RECALL:A')
  await flush()
  includes(await h.step(), 'RECALL:A')
  h.clock.advance(5000)
  h.tool(1, 'CUE-C')
  assert.equal(h.hook('mid-recall.mjs').length, 2)
  const next = h.hook('mid-recall.mjs')[1]
  assert.ok(next.payload.text.includes('CUE-B'), `backlog B 丢失: ${next.payload.text}`)
  assert.ok(next.payload.text.includes('CUE-C'), `新 C 丢失: ${next.payload.text}`)
  next.finish('RECALL:BC')
  await flush()
  includes(await h.step(), 'RECALL:BC')
})

let passed = 0
let failed = 0
for (const { name, fn } of cases) {
  try { await fn(); passed++; console.log(`PASS ${name}`) }
  catch (error) { failed++; console.error(`FAIL ${name}\n  ${error.stack || error}`) }
}
console.log(`RESULT ${passed} passed / ${failed} failed / ${cases.length} cases`)
process.exitCode = failed ? 1 : 0
