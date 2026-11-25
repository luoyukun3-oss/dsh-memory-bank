// 校验重新生成的星图 HTML：JS 语法 + 关键 CSS 是否完好
import fs from 'node:fs';
import vm from 'node:vm';

const F = 'E:/2/_dsh_memory/repos/e-2/star-map.html';
const s = fs.readFileSync(F, 'utf8');

const scripts = [...s.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
console.log('script 块:', scripts.length, '｜总长', scripts.reduce((a, b) => a + b.length, 0));

let ok = 0, bad = 0;
scripts.forEach((code, i) => {
  if (!code.trim()) return;
  try {
    new vm.Script(code, { filename: `script${i}.js` });
    ok++;
  } catch (e) {
    bad++;
    console.log(`  ✗ 第 ${i} 块语法错误: ${e.message}`);
  }
});
console.log(`语法检查: ${ok} 块通过, ${bad} 块失败`);

const style = (s.match(/<style[^>]*>([\s\S]*?)<\/style>/) || [, ''])[1];
const checks = [
  ['.tag{', '设置/详情面板的 .tag 规则', true],
  ['.rel{', '详情面板 .rel 规则', true],
  ['#chat{', '聊天面板样式', false],
  ['#chatWrap', '聊天面板包裹层', false],
  ['.ch-head', '聊天头部', false],
  ['.ch-body', '聊天主体', false],
  ['.ch-foot', '聊天输入区', false],
];
console.log('\n关键样式检查:');
let allGood = true;
for (const [pat, desc, shouldExist] of checks) {
  const has = style.includes(pat);
  const good = has === shouldExist;
  if (!good) allGood = false;
  console.log(`  ${good ? '✓' : '✗'} ${desc}：${has ? '存在' : '不存在'}（期望${shouldExist ? '存在' : '不存在'}）`);
}

// 星团数据仍在
const cl = (s.match(/id: 'cl_\w+'/g) || []).length;
console.log(`\n星团数据: ${cl} 个`);
console.log(`\n结论：${ok > 0 && bad === 0 && allGood && cl === 10 ? '全部通过 ✓' : '有问题 ✗'}`);