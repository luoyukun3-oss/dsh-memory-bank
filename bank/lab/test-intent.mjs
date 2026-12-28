import test from 'node:test';
import assert from 'node:assert/strict';
import { needsRecall } from '../hooks/prompt-intent.mjs';
import { runRecall } from '../hooks/prompt-recall.mjs';
import { questions } from './cases.mjs';
import { extraCases } from './intent-cases.mjs';
import { totals } from './intent.mjs';

test('保留相关样例的召回机会，短句接续和项目问题不得静音', () => {
  const cases = [...questions, ...extraCases].filter(q => q.label);
  for (const { query } of cases) assert(needsRecall(query));
  for (const q of ['有什么区别', '上一个呢', '另一个公式是什么', '定时任务机制是什么',
    '这个用 CSS 怎么设置', 'Python 又报错了', '用 Python 打印我的日志',
    '什么是我们的默认模型', '介绍一下插件版本', '写一首诗。接着改代码',
    '上次的网页按钮怎么修的', '按我的习惯生成一篇文章', '它们有哪些类型']) {
    assert(needsRecall(q));
  }
});

test('明确的通用题不查库，不写 HITS、访问次数，也不产生低分提示', async () => {
  for (const prompt of ['用 Python 打印九个数字', '写一首关于江水的诗', '把早上好翻译成英文',
    '推荐一个早餐食谱', '什么是平流层']) {
    assert(!needsRecall(prompt));
    const reject = () => assert.fail('通用题进入了检索或计数');
    assert.deepEqual(await runRecall({ prompt, warn: reject, lookup: reject, record: reject }), { hits: [], text: '' });
  }
});

test('命中、低分提示、联想独立计数。一个问题有多种提示也只计一次', () => {
  const rows = [
    { split: 2, label: 0, eligible: 1, allowed: 0, strong: 1, cue: 1 },
    { split: 2, label: 0, eligible: 1, allowed: 0, near: 1 },
    { split: 2, label: 1, eligible: 1, allowed: 1, strong: 1 },
  ];
  assert.deepEqual(totals(rows, 2), { positive: 1, before: 1, after: 1, negative: 2, blocked: 0,
    falseBefore: 1, falseAfter: 0, nearBefore: 1, nearAfter: 0, cue: 1, anyBefore: 2, anyAfter: 1, copies: 0 });
});
