// 由 dashboard.mjs 连同匿名数字嵌入离线文件。
const el = id => document.getElementById(id);
const fmt = (x, n = 2) => x == null ? '—' : x.toFixed(n);
const count = n => n.toLocaleString('zh-CN');
const set = (id, text) => { el(id).textContent = text; };
const table = (id, head, rows) => {
  el(id).innerHTML = '<table><thead><tr>' + head.map(h => '<th scope="col">' + h + '</th>').join('') +
    '</tr></thead><tbody>' + rows.map(row => '<tr>' + row.map(c => '<td>' + c + '</td>').join('') +
    '</tr>').join('') + '</tbody></table>' + (rows.length ? '' : '<p class="note">没有符合条件的条目</p>');
};
const card = (label, value, note, warn = false) =>
  '<div class="card' + (warn ? ' warn' : '') + '"><small>' + label + '</small><strong>' + value +
  '</strong><small>' + note + '</small></div>';
const label = { original: '改造前扫描', scan: '全量扫描', once: '单次检索', preloaded: '仅预载', indexed: 'JS 缓存', rust: 'Rust 混合' };
const fastest = group => Object.keys(group).sort((x, y) => group[x].median - group[y].median)[0];
const fire = (r, t) => r[3] && r[4] >= t;
const stats = (split, t) => {
  const group = data.rows.filter(r => r[1] === split);
  const pos = group.filter(r => r[2]);
  const neg = group.filter(r => !r[2]);
  return [pos.filter(r => fire(r,t)).length, pos.length, neg.filter(r => fire(r,t)).length, neg.length];
};
const group = data.intents[1];
const base = group ? [group.after,group.positive,group.falseAfter,group.negative] : stats(1, data.threshold);
const g = data.summary;
const warmKey = fastest(data.warm), coldKey = fastest(data.cold);
set('time', new Date(data.when).toLocaleString('zh-CN', {timeZone:'Asia/Shanghai'}) +
  ' 上海时间 · ' + count(data.documents) + ' 条索引');
el('summary').innerHTML = card('连续查询中位耗时', fmt(data.warm[warmKey].median, 1) + ' ms', label[warmKey]) +
  card('验证题相关触发', base[0] + ' / ' + base[1], '按现值 ' + fmt(data.threshold)) +
  card('验证题误触发', base[2] + ' / ' + base[3], '主召回，其他通道见下方', base[2] > 0) +
  card('待查关系', g.suggested + ' 对', (g.ambiguous + g.unresolved) + ' 条引用单列');
set('recommend', '本轮连续查询用' + label[warmKey] + '最快，独立进程首查用' + label[coldKey] +
  '最快。下表分开统计检索和提示，阈值保持 ' + fmt(data.threshold) + '。');

const sets = ['校准题','既有验证题','扩展题'];
function byChannel(includeAll) {
  el('primary').setAttribute('aria-pressed', String(!includeAll));
  el('any').setAttribute('aria-pressed', String(includeAll));
  const dataRows = data.intents.map((g,i) => [
    sets[i],g.before + ' → ' + g.after + ' / ' + g.positive,
    (includeAll ? g.anyBefore : g.falseBefore) + ' → ' +
      (includeAll ? g.anyAfter : g.falseAfter) + ' / ' + g.negative,
    g.blocked, g.copies,
  ]);
  table('intention', ['题组','相关题主召回　原 → 现','普通题误触发　原 → 现','误拦相关题','原句在库'],dataRows);
  set('intentNote', 'Node 和 R 已核对每组计数。' + (includeAll ?
    '误触发栏按主召回、低分提示和触发词联想去重，相关题一栏只统计主召回。' :
    '只统计主召回。点“含路标与联想”可查看其他通道仍然带入多少提示。'));
}
if (data.intents.length) {
  el('intents').hidden = false;
  el('primary').onclick = () => byChannel(false);
  el('any').onclick = () => byChannel(true);
  byChannel(false);
  table('channelDetail', ['普通题','主召回','低分提示','触发词联想','至少一种提示'],
    data.intents.map((g,i) => [sets[i],g.falseAfter,g.nearAfter,g.cue,g.anyAfter + ' / ' + g.negative]));
}
if (data.entry) {
  el('entry').hidden = false;
  const v = data.entry;
  table('entryTable',['方式','样本数','中位数 ms','P95 ms'],[
    ['原单次脚本',v.n,fmt(v.old),fmt(v.oldP95)],
    ['新单次脚本',v.n,fmt(v.single),fmt(v.singleP95)],
    ['子进程首条',1,fmt(v.first),'—'],
    ['子进程复用',v.hotN,fmt(v.hot),fmt(v.hotP95)],
    ['换索引预热后首条',1,fmt(v.after),'—'],
  ]);
  set('entryNote',v.docs + ' 条索引，预热耗时 ' + fmt(v.prime) + ' ms。工作进程完成 ' + v.completed +
    ' 次，异常回退 ' + v.failed + ' 次。独立测试的模拟宿主在进程退出后走单次脚本，耗时 ' + fmt(v.fallback) + ' ms。');
  set('cueNote', v.words + ' 个触发词的重建耗时从 ' + fmt(v.cueOld) + ' 降至 ' + fmt(v.cueNew) +
    ' ms。两次词表输出一致。这里计入完整提问脚本，未计入桌面渲染和模型响应。');
}

function displayMode(mode) {
  const group = data[mode], sorted = Object.keys(group).sort((x, y) => group[x].median - group[y].median);
  const max = Math.max(...sorted.map(x => group[x].median));
  for (const key of ['warm', 'cold']) el(key).setAttribute('aria-pressed', String(key === mode));
  table('timing', ['方式','中位数 ms','<span class="bar">相对耗时</span>','P95 ms','次数'],
    sorted.map((x,i) => [i ? label[x] : '<b class="strong">' + label[x] + '</b>', fmt(group[x].median),
      '<meter class="bar" aria-label="相对耗时" min="0" max="' + max + '" value="' + group[x].median + '"></meter>',
      fmt(group[x].p95),group[x].n]));
  el('timing').querySelectorAll('tr').forEach(row => { row.children[2].className = 'bar'; });
  set('modeNote', mode === 'warm' ? data.unique + ' 个不同问题，每题 ' + data.rounds +
    ' 轮，交错运行。预热后计时。' + (data.fallback == null ? '' : 'Rust 回退 ' + data.fallback + ' 次。') :
    '每次在新进程中查询，含启动、建表、检索与退出。P95 代表第 95 百分位，小样本仅供参考。');
}
el('warm').onclick = () => displayMode('warm');
el('cold').onclick = () => displayMode('cold');
displayMode('warm');
const p = data.paired;
set('paired', (p ? '按题配对后，Rust 比 JS 快 ' + p[1] + ' 题，慢 ' + p[2] +
  ' 题。每题先取中位数，Rust 减 JS 的差值中位数为 ' + fmt(p[3]) + ' ms，重采样 95% 区间为 ' +
  fmt(p[4]) + ' 至 ' + fmt(p[5]) + ' ms。' : '') + '测量只代表本机及这批问题，不能直接换算成桌面端提速。');

function quality(t) {
  el('threshold').value = t;
  set('value',fmt(t));
  table('qualityTable', ['题组','相关触发','无关误触发','漏触发'], ['校准题','既有验证题'].map((name,i) => {
    const [tp,pos,fp,neg] = stats(i,t);
    return [name,tp + ' / ' + pos,fp + ' / ' + neg,pos - tp];
  }));
  const margin = data.margin == null ? null : t * data.margin / data.threshold;
  set('guard', '原始体检的阈值余量为 ' + fmt(margin) + ' 倍，参考下限 ' + fmt(data.guard) +
    ' 倍。' + (margin != null && margin < data.guard ? '低于下限。' : '') +
    '候选仅由校准题选出，验证题另算。拖动滑块不会修改配置。');
  const filter = el('filter').value;
  const rows = data.rows.filter(r => filter === 'all' || (filter === 'copies' && r[5]) ||
    (filter === 'miss' && r[2] && !fire(r,t)) || (filter === 'wrong' && !r[2] && fire(r,t)));
  set('ratio', '筛选结果 ' + rows.length + ' / ' + data.rows.length);
  table('cases', ['编号','题组','预期','最高分','触发','原句条目'],rows.map(r =>
    ['Q' + r[0],r[1] ? '验证' : '校准',r[2] ? '是' : '否',fmt(r[4],3),!r[3] ? '过短' : fire(r,t) ? '是' : '否',r[5] ?? '—']));
}
el('threshold').oninput = el('filter').onchange = () => quality(Number(el('threshold').value));
el('reset').onclick = () => quality(data.threshold);
el('candidate').onclick = () => quality(data.chosen);
quality(data.threshold);
const goals = data.pages;
set('targets','目标页排第一 ' + goals.top1 + '/' + goals.count + '，进入前五 ' + goals.top5 + '/' + goals.count +
  '。原句重合只能提示可能存在样本污染，短句不统计。');
table('decay', ['距上次访问','事件流','反思与决策'], data.growth.filter(r => r[1] === 0.995).map(([h,,m]) =>
  [h / 24 + ' 天', fmt(m,3), fmt(data.growth.find(r => r[0] === h && r[1] === 0.998)[2],3)]));
table('networkInfo', ['指标','数量'], [['参与分析的条目',g.included],['共现边',g.pairs],['共现群组',data.groups],
  ['无合格共现边',g.isolated],['高连接度候选',data.anomalies],['全索引重复编号',g.duplicateIds],['有效性筛除的知识条目',g.invalid]]);
el('groups').innerHTML = data.clusters.map(([id,n]) => '<div class="group"><span>组 ' + id +
  '</span><meter max="' + data.clusters[0][1] + '" value="' + n + '" aria-label="群组规模"></meter><span>' + n + '</span></div>').join('');
function review() {
  const key = el('pairs').value;
  table('suggestions',['条目对','共享稀有词','重合率','相隔天数','共现次数'],
    data.suggestions.filter(x => key === 'all' || (key === 'dated') === (x[4] !== null)).map(x =>
      [x[0] + ' ↔ ' + x[1],x[2],fmt(100*x[3],1) + '%',x[4] ?? '未知',x[5]]));
}
el('pairs').onchange = review;
review();
const reasons = ['未找到原文','指向自身','指向别名等元页','无有效目标','存在歧义'];
table('issues',['来源序号','第几条引用','有效目标数量','原因'],
  data.issues.map(([id,n,hits,reason]) => [id,n,hits,reasons[reason] ?? '需复核']));
