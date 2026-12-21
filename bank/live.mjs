// 实时记忆只负责筛选和展示会话。保留原导出，钩子和命令行不需要知道落盘格式。
import { MEM_ROOT, readLive } from './live-store.mjs';
import { nextVisibleSessions } from './session-context.mjs';

export { MEM_ROOT, readLive };
export { touchLive, readLiveThread, pruneLive } from './live-store.mjs';

const TTL_ACTIVE_MIN = 30;
const TEXT_BUDGET = 420;      // 含标题和来源脚注

// 用本轮提问匹配其他会话最后一句。只有数字或简短确认时，没有足够关键词，保留全部候选。
const PREAMBLE_RE = /你在\s*windows\s*上工作[^\n]*/gi;   // 工作区 preamble 整行去掉：每个会话都一样 ⇒ 零信息（⚠️ 文本已 toLowerCase，正则必须 i 或不带大写）
const STOP_EN = new Set(('windows powershell bash dsh harness memory bank agent session prompt hook hooks json mjs node npm true false null the and for with from this that you your not are was were have has had but can will all any one two how what why when which there here then than into out its it is to of in on by as at be do does did or if so we us my me our they them their also more most only just like make made get got use used new').split(' '));
const STOP_CJK = new Set(('工作 作区 会话 背景 消息 用户 当前 任务 需求 约束 验收 要求 注意 说明 问题 情况 时候 方式 地方 内容 部分 时间 一下 一个 一些 一直 一样 什么 怎么 现在 已经 就是 因为 所以 但是 这样 那样 没有 不是 我们 你们 可以 这个 那个 需要 应该 可能 然后 还是 或者 而且 并且 其实 只是 只有 还有 关于 通过 进行 使用 以及 如果 由于 为了 不要 不能 必须 所有 其他 上面 下面 前面 后面 之前 之后 里面 外面 今天 昨天 明天 刚才 上午 下午 晚上 分钟 小时 每秒 左右 大概 差不多 每个 每次').split(' '));
const FUNC_CH = new Set('的了是在我你他她它这那就也都还很会要不没个些而并但或如若把被让于吗呢吧啊么哦呀嘛着与和里'.split(''));
const REL_W_EN = 2;   // 英文/型号/文件名命中记 2 分（vmware、python、retry 这种强信号，一个就够）
const REL_W_CJK = 1;  // 中文 2-gram 记 1 分
const REL_MIN = 1;    // 相关门槛（A/B 实测后定：只共享一个 2-gram 也要放行）

/** 「3 分钟前 / 刚刚」这种相对时间；超过一天给日期。 */
function agoText(ts, now = Date.now()) {
  const d = Math.max(0, now - Number(ts || 0));
  const min = Math.floor(d / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时前`;
  return new Date(Number(ts)).toISOString().slice(0, 10);
}

/** 取路径末两段（够认出是哪个文件，又不至于把长路径塞进注入）。 */
function tail2(p) {
  const parts = String(p || '').split(/[\\/]/).filter(Boolean);
  return parts.slice(-2).join('/');
}

/** 关键词集：{ en, cjk }。中文切 2-gram（单字不稳、整句切不动）；英文取 ≥3 字符的词/型号/文件名。 */
function relTokens(s) {
  const en = new Set(); const cjk = new Set();
  const t = String(s || '').toLowerCase().replace(PREAMBLE_RE, ' ');
  for (const m of t.matchAll(/[a-z0-9][a-z0-9._+-]{2,}/g)) {
    const w = m[0].replace(/[._+-]+$/, '');
    if (w.length >= 3 && !STOP_EN.has(w)) en.add(w);
  }
  for (const m of t.matchAll(/[\u4e00-\u9fff]+/g)) {
    const cs = m[0];
    for (let i = 0; i + 2 <= cs.length; i++) {
      const g = cs.slice(i, i + 2);
      if (!STOP_CJK.has(g) && !FUNC_CH.has(g[0]) && !FUNC_CH.has(g[1])) cjk.add(g);
    }
  }
  return { en, cjk };
}

/** 与给定关键词集的相关度（0 = 无关）。**只按话题算**：`files` 的重叠属于「工作撞车」，明细里已有「·改 path」，别混进判据（否则「都在改 pages」就恒相关）。 */
function relScore(mine, otherMsg) {
  const o = relTokens(otherMsg);
  let sc = 0;
  for (const w of o.en) if (mine.en.has(w)) sc += REL_W_EN;
  for (const g of o.cjk) if (mine.cjk.has(g)) sc += REL_W_CJK;
  return sc;
}

/**
 * 生成注入段。**没有别的活跃会话时返回空串** —— 只有一个会话在跑时不灌废话。
 * @param root `_dsh_memory` 根
 * @param opts.selfId 要排除的当前线程 ID；opts.prompt 本轮提问（供相关性过滤，缺省＝退回旧行为）；opts.now 固定时刻便于测试
 */
export function liveText(root = MEM_ROOT, opts = {}) {
  const now = opts.now ?? Date.now();
  const activeMs = (opts.activeMin ?? TTL_ACTIVE_MIN) * 60000;
  const all = readLive(root, opts);
  if (!all.length) return '';
  const fresh = all.filter((o) => now - Number(o.lastSeenAt || 0) <= activeMs);
  // 相关性判据只用调用方显式给的 prompt。**不给就一律放行**（session-start 等场景没有「本轮提问」，
  // 拿自己上一条 userMsg 当提问会拿旧话题去砍新会话 —— 2026-11-23 实测过这个坑，别退回那种兜底）。
  const mine = relTokens(opts.prompt || '');
  const canJudge = mine.en.size > 0 || mine.cjk.size >= 2;   // 算不出（「1」「好」这类）⇒ 按旧行为全列
  const others = nextVisibleSessions(fresh, opts)
    .filter(o => !canJudge || relScore(mine, o.userMsg) >= REL_MIN);
  // 只有自己一个在动 ⇒ 不注入（保持安静，别每轮都告诉用户「你在跟我说话」）
  if (!others.length) return '';

  // 只展示会话。窗口及进程数量无法从这份记录得出。
  const line = (o) => '· ' + [agoText(o.lastSeenAt, now), o.turn ? `t${o.turn}` : '',
    o.userMsg ? `「${o.userMsg}」` : '', o.files && o.files[0] ? `·改 ${tail2(o.files[0].path)}` : ''].filter(Boolean).join(' ');
  // ⚠️ 明细只列**别人**（2026-09-30 实测首版把 self 也列进去了）：这段的全部意义就是「别的会话在干什么」，
  //    列自己既白占预算、又会让标题的计数与「别处」语义不符 —— 当前会话的状态我自己清楚。
  const head = `【别处会话·实时】最近 ${Math.round(activeMs / 60000)} 分钟内另有 ${others.length} 个${canJudge ? '相关' : ''}会话有活动`;
  const foot = '（显示的是各会话最后一次活动的时间，会过期；来源 `_dsh_memory/live/`，只列别的会话）';
  let body = others.map(line).join('\n');
  const room = TEXT_BUDGET - head.length - foot.length - 2;
  if (body.length > room) body = body.slice(0, Math.max(0, room - 1)) + '…';
  return `${head}\n${body}\n${foot}`;
}
