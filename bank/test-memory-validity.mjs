// 只用构造数据。覆盖直接查询、联想、触发缓存、偏好原文和候选抽取。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseMeta, writeJson, writeText } from './core.mjs';
import { reindexPage } from './index.mjs';
import { search, recall } from './search.mjs';
import { buildSearchContext } from './search-context.mjs';
import { loadCueTable, matchCues } from './cue.mjs';
import { appendToInbox, parseExtractResponse } from './extract.mjs';
import { canPromoteCandidate, currentPreferenceText, memoryStatus } from './memory-validity.mjs';

const end = Date.parse('2026-12-20T23:59:59.999+08:00');

function validity(ok) {
  const dated = { text: '有效期样本', meta: { expires: '2026-12-20', pin: true } };
  ok(!memoryStatus(dated, end), '北京时间到期日当天仍可查');
  ok(memoryStatus(dated, end + 1) === '已过期', '次日零点过期，pin 不延长有效期');
  ok(!canPromoteCandidate(dated.text, dated.meta, end), '带期限的记录不转为无限期候选');
  for (const tag of ['sup:新版', 'x:2000-01-01', 'status:revoked', 'scope:once', 'scope:session', 'scope:temporary']) {
    const raw = '记住样本偏好 <!-- i:5 pin:1 ' + tag + ' -->';
    const { cleaned, meta } = parseMeta(raw);
    ok(!canPromoteCandidate(raw) && !canPromoteCandidate(cleaned, meta), '原文和索引同样阻止晋升 ' + tag);
  }
  const temporary = [
    '【撤销】我喜欢蓝色', '2026-10-15 **已撤回** 原结论', '- ~~以前喜欢蓝色~~', '旧入口（已作废）',
    '记住本次允许临时关闭弹窗', '请记住此次允许退出应用，退出后重开', '同意退出应用，仅限这次',
    '允许正常退出演示程序，迁后重开', '记住，临时授权使用演示路径', '我这次登录的是 A 账号',
    '记住当前账号是示例甲', '当前登录账户是测试账号', '记住当前是管理员身份', '我暂时是访客',
    '记住我现在用的是小号', '记住本周额度剩余 20%',
    '记住，我现在不是主人，是朋友借机', '当前使用者是同事', '临时借用电脑，非本人',
    '记住这一轮授权即可', '记住这次可以直接重启', '记住这次不用再问，操作完恢复',
    '【已被推翻】旧方案', '❌ 已撤销：星海样式', '已经撤销：旧方案',
  ];
  temporary.forEach((text, i) => ok(!canPromoteCandidate(text), '排除失效或临时记录 ' + i));
  const lasting = [
    '记住我喜欢先看完整代码', '以后每次修改应用配置前必须征求同意',
    '每次登录前先核对当前账号是否正确', '不要使用陌生账号', '每次操作前都要询问，尤其是临时授权',
    '以后不要允许临时执行未知脚本', '过期时请重新校验', '每周额度保留 5%，5 小时保留 15%',
    '每次改权限前都先询问，授权范围要写清楚', '说明撤销授权的方法时要附上截图',
    '以后每次都只允许一次性授权', '以后不允许使用临时账号登录',
  ];
  lasting.forEach((text, i) => ok(canPromoteCandidate(text), '保留通用偏好 ' + i));
}

function retrieval(dir, ok) {
  const lines = [
    '# 模拟偏好', '## 样式', '普通段落保留简体中文',
    '- 喜欢星海样式蓝色 <!-- t:蓝色 cue:专属提示 -->',
    '- 喜欢星海样式灰色 <!-- sup:蓝色 pin:1 -->',
    '- 喜欢星海样式白色 <!-- x:2000-01-01 pin:1 -->',
    '- 【已撤回】喜欢星海样式红色', '  撤回条目续行',
    '- 这次允许关闭星海样式', '- 当前账号是星海样式访客',
    '- 喜欢星海样式黑色 <!-- c:low -->',
    '- 关联条目 <!-- x:2000-01-01 t:蓝色 cue:失效触发 -->',
    '## 已撤回：旧章节', '### 细节', '- 海蓝纹理旧版', '## 新章节', '- 白云纹理新版',
  ];
  const raw = lines.join('\n');
  const pf = path.join(dir, 'pages', 'preferences.md');
  writeText(pf, raw);
  reindexPage(dir, 'preferences.md');
  const plain = currentPreferenceText(raw);
  ok(plain.includes('蓝色') && !/灰色|白色|红色|黑色|撤回条目续行|这次|访客|关联条目/.test(plain), '全局偏好只留当前有效内容');
  const nested = '## 已撤回：旧章节\n- 旧条\n### 细节\n- 旧细节\n## 新章节\n- 现行条';
  ok(currentPreferenceText(nested) === '## 新章节\n- 现行条', '整节失效时屏蔽下级内容，保留新节');
  const ctx = buildSearchContext(dir);
  ok(search(dir, '普通段落保留简体中文', 10, ctx).length === 1, '混排列表之前的独立偏好段落保持可查');
  ok(!search(dir, '海蓝纹理', 10, ctx).some(x => x.title.includes('海蓝')), '撤回节的子节正文不再召回');
  ok(search(dir, '白云纹理', 10, ctx).some(x => x.title.includes('白云')), '正常兄弟节继续可用');
  const hits = search(dir, '星海样式', 20, ctx);
  ok(hits.length === 1 && hits[0].title.includes('蓝色'), '直接查询及标签联想只返回有效条目');
  const history = search(dir, '以前的星海样式', 20, ctx);
  ok(history.filter(d => d.historyOnly).length === 5, '历史查询可查五条失效或限时记录');
  ok(history.every(d => !d.historyOnly || d.title.includes('仅供查历史')), '历史查询逐条标注');
  ok(!history.some(d => /黑色|关联条目/.test(d.title)), '历史查询仍排除低置信和失效联想');
  const rendered = recall(dir, '当时的星海样式', { withGlobal: false, minScore: 0, k: 15 });
  ok(/仅供查历史（已撤销）/.test(rendered.text), '召回文本保留历史状态');
  ok(search(dir, '星海样式', 20, ctx).length === 1, '历史查询不污染复用的检索上下文');
  ok(fs.readFileSync(pf, 'utf8') === raw, '历史原文未改写');
  writeText(pf, raw.replace('## 样式', '## 样式\n- 新增无关条目'));
  reindexPage(dir, 'preferences.md');
  const next = search(dir, '星海样式', 20);
  ok(next.length === 1 && next[0].id === hits[0].id && !/^preferences\.md#\d{1,4}$/.test(next[0].id),
    '前面插入条目不改变已有偏好 ID，也不继承旧整节的点击记录');
}

function cache(dir, ok) {
  const index = path.join(dir, 'index.json');
  const doc = { id: 'memo.md#1', page: 'memo.md', text: '普通内容', title: '演示', meta: { cues: ['独立指示词'], expires: '2026-12-20' } };
  writeJson(index, { docs: [doc] });
  const file = path.join(dir, 'cue.json');
  writeJson(file, { srcMtime: fs.statSync(index).mtimeMs, words: { 伪造旧表: [] } });
  const fresh = loadCueTable(dir, null, { now: end });
  ok(matchCues(fresh, '独立指示词').length === 1 && !fresh.words.伪造旧表, '没有日期的旧缓存被替换');
  const next = loadCueTable(dir, null, { now: end + 1 });
  ok(!matchCues(next, '独立指示词').length, '无需修改索引，跨日后触发词也会失效');
}

function extraction(dir, ok) {
  const candidates = [
    { kind: 'preferences', text: '以后默认用简体中文' },
    { kind: 'preferences', text: '记住我暂时是访客' },
    { kind: 'preferences', text: '记住演示偏好'.repeat(110) + '（仅限本次）' },
  ];
  const parsed = parseExtractResponse(JSON.stringify(candidates));
  ok(parsed.candidates.length === 1 && parsed.dropped === 2, '模型候选先查范围再截断');
  const saved = appendToInbox(dir, candidates, { gate: 0, score: () => 1 });
  ok(saved.kept.length === 1 && saved.skippedGate === 2, '放宽评分门槛不能绕过授权范围');
}

export function runMemoryValidityTests({ ok }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-validity-'));
  try {
    validity(ok);
    retrieval(dir, ok);
    cache(dir, ok);
    extraction(dir, ok);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
