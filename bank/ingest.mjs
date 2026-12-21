// 摄入协调层。启发式筛选只决定是否投递候选，流水始终记录有效用户请求。
import { findTranscripts, transcriptKey } from './core.mjs';
import { loadCursors, prepareSource, acceptSource, commitCursors, deferDshVersion } from './ingest-cursor.mjs';
import { createHits, deliverInbox } from './ingest-effects.mjs';
import { recordJournal } from './ingest-journal.mjs';
import path from 'node:path';
import { acquireFileLock } from './safe-write.mjs';
import { canPromoteCandidate } from './memory-validity.mjs';
import { sameWorkspace } from './session-context.mjs';

export const HEUR = [
  { page: 'preferences.md', test: (s) => /记住|记得|以后都|偏好|我喜欢|我不喜欢|少用|多用/.test(s) },
  { page: 'todos.md', test: (s) => /待办|还没|下次|接下来|TODO|等几天|回头/.test(s) },
  { page: 'environment.md', test: (s) => /[A-Za-z]:\\[^\s]{2,}|安装在|装在|版本\s*[0-9]|端口\s*[0-9]|代理\s*(127|localhost)|解释器|配置\s*[:：]/.test(s) },
  { page: 'lessons.md', test: (s) => /(Traceback|SyntaxError|TypeError|ValueError|KeyError|IndexError|报错|踩坑)[\s\S]{0,80}(因为|原因是|原来是|其实是|改成|应该是|改成|修复|踩坑)/.test(s) },
];

// ---------------------------------------------------------------- 投递门（2026-09-18）
// 背景：`HEUR` 靠**关键词匹配**，分不出「陈述」与「提问 / 指令 / 任务书 / 汇报」——
//   于是用户的提问（"现在待办还有什么要做"）、任务提示词、我自己的过程播报都被抓进 inbox。
//   历史清理记录显示：五清 19 条里 **14 条误抓（74%）**，且病根每次都一样。
//
// 设计：**置信度打分（0~1）而非随机概率**。
//   ⚠️ 随机抽稀只会让噪音「变少」，不会让噪音「占比变少」—— 打分才能真正提纯。
//   门槛 `INBOX_GATE` 可调（0~1）：越高越严。
//
// 标定（2026-09-18）：用 `discarded.json` 的 **35 条历史噪音**回测 ——
//   门槛 0.5 时 **挡下 30 / 保留 5**，且保留的**全部是真偏好陈述**（零误伤）。
export const INBOX_GATE = 0.5;

export function scoreCandidate(raw) {
  const s = String(raw || '');
  let score = 0.65; // 基础分：默认倾向保留（宁可多一条待整理，也别漏掉真知识）

  // ① 疑问句 —— 提问不是素材，是「请求」
  if (/[？?]|吗[。！!]?$|如何|为什么|怎么|是不是|多少|能不能|可不可以|还有什么|是否|哪里|我不知道|不清楚|没看懂|不明白|是干嘛的/.test(s)) {
    score -= 0.5;
  }
  // ② 祈使 / 指令 —— 要求不是素材（`把…改成` 中间可能隔很远，故放宽到 60 字符）
  if (/帮我|麻烦|(讲解|解析|检查|说明|解释|结合|看|改|做|试|查|算|写)一下|把.{0,60}?(改成|加到|加成|去掉|换成)|^来|^给|请(?!完成)/.test(s)) {
    score -= 0.4;
  }
  // ③ 任务提示词 —— 是「任务书」不是知识
  if (/^你是一个|任务[:：]|请完成|如实回报|角色[:：]|^请调研/.test(s)) {
    score -= 0.6;
  }
  // ④ 报错原文但无修复线索 —— 只有现场，没有结论
  if (/(Traceback|File\s+"|\^\^\^|SyntaxError|TypeError|ValueError|KeyError|IndexError)/.test(s)
      && !/(原因|因为|改成|修复|解决|其实是|原来是)/.test(s)) {
    score -= 0.35;
  }
  // ⑤ 助手汇报痕迹 —— 是过程播报，不是用户的知识
  if (/^[⚠️✅❌🔁🗑]|已经顶到|只剩\s*\d+\s*字|我已(经|将)|本次(新增|改动)|但我(昨天)?实测|^次/.test(s)) {
    score -= 0.3;
  }
  // ⑥ 陈述性偏好 —— 加分（这才是真正该留的）
  if (/(我喜欢|我不喜欢|以后都|记住|记得|偏好|继续走|养成了?习惯)/.test(s)) {
    score += 0.3;
  }
  // ⑦ 界面回填 —— **不是用户打的字，是 UI 生成的**（2026-09-18）
  //   `dsh-todo-panel` 的面板点条目会回填「继续做这条待办：<标题>」，措辞完整得像一条真待办，
  //   基础分 0.65 于是稳稳越过 0.5 的门 —— 实测连抓两条进 inbox（每次点面板必抓一条）。
  //   同类文本一律按第 ③ 条「任务书」的力度扣，扣完 0.05 远低于门槛。
  if (/^\s*继续做这条待办[：:]/.test(s)) {
    score -= 0.6;
  }
  // ⑧ 定时派发 —— **同样不是用户打的字**（2026-10-10）
  //   ⑦ 只挡住了面板**回填**（点条目），但 `dsh-todo-panel` 的**定时条目**走的是另一套措辞：
  //   `【定时待办】<正文>（来自待办文件的定时条目，由 dsh-todo-panel 自动派发；规则：…）`
  //   ⇒ ⑦ 上线后它仍往 inbox 攒了 4 条（10-04~10-06，本次清理时实测）。
  //   按 ⑦ 的力度扣，扣完 0.05 远低于门槛；真·待办陈述不含这个前缀，零误伤。
  if (/^\s*【定时待办】/.test(s)) {
    score -= 0.6;
  }
  // ⑨ 指代不明 —— **代词开头 + 短句 = 没说清在指谁**（2026-11-08）
  //   来源：hwshsh《大肥鱼技术手记》的「模糊丢弃」——他实测被「他把他记成捡的了」
  //   这类糊话坑出来的（原话：代词开头、短于十个字、又不是主人说的，直接不记）。
  //   我们的 inbox 反复清的也正是这类：纯指路、半句话、无主语的碎语。
  //   ⚠️ 只**降分不硬毙**：他的缺点是「偏保守会漏掉能用的碎片」，所以留一条缝 ——
  //   若句子里出现具体指代对象（路径 / 文件名 / 反引号代码 / 数字），视为说清楚了，不扣。
  //   ⚠️ 阈值 12 是**实测调过的**：先用 20 时「这个项目用 Python 写的」(16 字符) 被误伤 ——
  //   它不是指代不明，是说清了主题。他的原话也是「短于十个字」，12 留一点余量。
  //   ⚠️ 还要排除**偏好/情感陈述**：「她喜欢先看代码」是 7 字代头，但它是真偏好不是糊话 ——
  //   实测被误挡过一次（规则⑥只认「我喜欢」不认「她喜欢」），故这里加白。
  const PRONOUN_HEAD = /^\s*(他|她|它|他们|她们|它们|这|那|这个|那个|这些|那些|这样|那样|其|此|该|上面|下面|前面|后面)/;
  const HAS_ANCHOR = /[\\/][\w.-]+\.\w+|`[^`]+`|[\w-]+\.(py|mjs|js|md|json|ya?ml|txt|html|docx?)\b|\d{2,}/;
  const IS_PREFERENCE = /喜欢|不喜欢|讨厌|习惯|想要|希望|偏好|愿意|爱用|不用|以后/;
  if (PRONOUN_HEAD.test(s) && s.length <= 12 && !HAS_ANCHOR.test(s) && !IS_PREFERENCE.test(s)) {
    score -= 0.35;
  }
  return Math.max(0, Math.min(1, score));
}

function classify(text) {
  if (text.length < 10 || !canPromoteCandidate(text) || text.includes('[凭据已隐藏]')) return null;
  if (scoreCandidate(text) < INBOX_GATE) return null;
  return HEUR.find(h => h.test(text))?.page;
}

/**
 * 准备、写入、提交三步相互独立。读取失败只跳过本次来源，写入失败则抛给调用者。
 * transcript 可指定单个路径，也可直接传 findTranscripts 的来源对象以保留同名冲突键。
 */
export function ingest(dir, options = {}) {
  // 两个窗口同时收尾时，第二个写者要基于第一个已经提交的游标计算增量。
  const lock = acquireFileLock(path.join(dir, 'state', 'ingest'), { staleMs: 15 * 60_000 });
  if (!lock) throw new Error('另一个摄入任务仍在执行，请稍后重试');
  try { return ingestLocked(dir, options); }
  finally { lock.release(); }
}

function ingestLocked(dir, { transcript, cwd, full = false }) {
  const cursor = loadCursors(dir);
  if (cwd && cursor.meta.cwd && !sameWorkspace(cwd, cursor.meta.cwd)) throw Error('摄入目标与仓库不匹配');
  const explicit = Boolean(transcript);
  const selected = typeof transcript === 'string' ? { file: transcript } : transcript;
  const list = explicit ? [selected] : findTranscripts(cwd || cursor.meta.cwd);
  // 发现多个历史版本时只增补明确来源的命中，不能用部分数据替换全库共现表。
  const rebuildCounts = full && !explicit && !list.some(source => source.conflict);
  const hits = createHits(dir, rebuildCounts);
  let processed = 0;
  const result = {
    added: 0, sessions: 0, autoPaged: 0, indexed: 0,
    upgraded: 0, unresolved: 0, retries: [], conflicts: [], deferred: [],
  };

  const eligible = explicit ? list : list.filter(source => {
    if (!deferDshVersion(source, false)) return true;
    result.conflicts.push(source.sourceKey);
    result.deferred.push(source.sourceKey);
    return false;
  });
  for (const source of full ? eligible : eligible.slice(0, 5)) {
    if (source.conflict) result.conflicts.push(source.sourceKey);
    let plan;
    try {
      plan = prepareSource(source, cursor, { full, explicit });
    } catch (error) {
      // 只报告来源和错误类型，避免正文、完整路径或密钥进入日志。
      const key = source.sourceKey || transcriptKey(source.file);
      result.retries.push({ key, code: error.code || error.name || 'read-error' });
      continue;
    }
    if (!plan) continue;
    if (plan.deferred) {
      result.deferred.push(plan.key);
      if (!source.conflict) result.conflicts.push(plan.key);
      continue;
    }
    if (plan.start < plan.records.length || plan.expired) {
      const batch = recordJournal(dir, plan);
      result.added += batch.added;
      result.indexed += batch.indexed;
      result.unresolved += batch.unresolved;
      result.autoPaged += deliverInbox(dir, batch.candidates, classify);
      // 单文件补漏不清空其他会话的统计。同一段已处理的 HITS 不再累加。
      const hitStart = rebuildCounts ? 0 : plan.previous;
      hits.add(plan.records.slice(hitStart));
    }
    acceptSource(cursor, plan);
    processed++;
    if (plan.migrate) result.upgraded++;
  }
  if (full && !explicit && (result.retries.length || (rebuildCounts && result.deferred.length))) {
    throw new Error('重读不完整，保留原有统计和游标');
  }
  if (processed) {
    const counts = hits.saveAccess();
    commitCursors(cursor, counts);
  }
  result.sessions = Object.keys(cursor.meta.sessions).length;
  return result;
}
