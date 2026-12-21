// 当前事实、历史证据、可长期保留的候选共用一个判据。这里只读内容，不改页、不改索引。
import { day, parseMeta } from './core.mjs';

// 日期只写到天，与记忆银行的 day() 对齐。当日仍有效，次日北京时间零点失效。
function expired(value, now) {
  if (!value) return false;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value < day(now);
  return Date.parse(value) <= now;
}

const TERMINATED = '(?:已(?:经)?)?(?:被)?(?:撤销|撤回|作废|推翻|废弃|失效|过期|取代)';
const REVOKED = new RegExp('[【[(（]\\s*' + TERMINATED + '\\s*[】\\])）]');
const REVOKED_HEAD = new RegExp('^(?:❌|⚠️?)?\\s*' + TERMINATED + '(?:$|[：:，、·\\s]|[*]{2})');
const SCOPED = /(?:仅限|限定|只限|仅对|只对|仅此|仅在|仅|限)(?:本|这|此)?(?:一)?(?:次|轮|回|次会话|会话|任务)(?:有效|生效|使用|允许|授权|操作|执行|同意|可用|适用|$|[，。；：:、）】\s])/;
const ONCE = /本次|此次|这次|这一次|本轮|这轮|这一轮|本回|本会话|本任务|当前会话|一次性|仅一次/;
const GRANT = /允许|同意|授权|批准|准许|放行|许可|不用再问|无需询问|可以(?:直接|正常|自动)?(?:执行|修改|变更|删除|重启|关闭|迁移|安装)/;
const POLICY = /^(?:以后|今后|每次|始终|总是|禁止|不得|不要|不允许|长期要求|我不喜欢|我偏好)/;
const ALLOW = /^(?:好的?[，,\s]*)?(?:我|主人|用户)?(?:已)?(?:允许|同意|授权|批准|准许)/;
const ACTION = /^(?:你|助手|程序)?(?:正常|直接|立即|现在|自动)?(?:执行|退出|修改|变更|删除|重启|关闭|迁移|安装|卸载|写入|覆盖|清理|切换|移动|操作|更新|启动|打开|使用)/;

function singleUse(s) {
  if (SCOPED.test(s)) return true;
  if (POLICY.test(s) && !/本次|这次|此次|本轮|这轮/.test(s)) return false;
  if (ONCE.test(s) && GRANT.test(s)) return true;
  // 只有动作明确的简短答复才按授权处理。“每次操作前都要取得同意”是通用偏好。
  const match = s.match(ALLOW);
  if (match && ACTION.test(s.slice(match[0].length))) return true;
  return /^(?:我|主人|用户)?(?:临时(?:允许|同意|授权|批准)|(?:允许|同意|授权|批准)临时)/.test(s);
}

const PRESENT = /当前|现在|目前|临时|暂时|此刻|刚刚|本次|这次|本轮|这轮/;
const IDENTITY = /(?:账号|帐号|账户|身份|当前使用者|使用人|用户|角色)(?:为|是(?!否)|叫|已|未|临时|登录|登陆|切换|使用|[:：=])/;
const LOGIN = /(?:登录|登陆|切换到|切到了)(?:为|成|的是|了|中|[:：=])/;
const ROLE = /(?:用的是|使用的是|使用|是|用|切到).{0,30}(?:账号|账户|帐号|管理员|访客|游客|小号|主号|身份|用户|角色)/;
const QUOTA = /(?:当前|现在|目前|此刻|本周|今天).{0,10}(?:额度|配额|余额)(?:还剩|剩余|仅剩|已用|可用|为|是|[:：])\s*\d/;

function temporaryState(s) {
  if (POLICY.test(s)) return false;
  if (QUOTA.test(s)) return true;
  if (/(?:我|当前用户|使用者)(?:现在|暂时|目前)?(?:并)?不是(?:本人|主人|机主)|临时借用.{0,15}(?:电脑|账号|设备)/.test(s)) return true;
  const at = s.search(PRESENT);
  if (at < 0) return false;
  // 只读与时间词相邻的状态。避免把整篇讲登录检查的说明都视作临时身份。
  const state = s.slice(at, at + 60).split(/[，。；、？！]/)[0];
  if (/是否|先检查|先核对|不要|不得|禁止|必须/.test(state)) return false;
  return IDENTITY.test(state) || LOGIN.test(state) || ROLE.test(state)
    || /(?:账号|帐号|账户|身份)(?:目前|现在|暂时|当前|临时)(?:为|是|已|未|切换)/.test(s);
}

function textReason(text) {
  if (!text) return '';
  for (const line of String(text).split(/\r?\n/)) {
    const s = line.trim().replace(/^(?:#{1,6}\s+|[-*]\s+|\|\s*)?(?:\[[xX ]\]\s*)?(?:\d{4}-\d{2}-\d{2}\s+)?(?:\*\*)?/, '');
    if (REVOKED.test(s) || REVOKED_HEAD.test(s) || /^~~.+~~(?:\s|$|[。！])/.test(s)) return '已撤销';
    const statement = s.replace(/^(?:请)?记住[：:，,\s]*/, '');
    if (singleUse(statement)) return '单次授权';
    if (temporaryState(statement)) return '临时状态';
  }
  return '';
}

// 页索引已抽出元数据，未索引的偏好原文及回填消息也可能直接带行尾注释。
function unpack(text, meta) {
  if (!String(text || '').includes('<!--')) return { text, meta: meta || {} };
  const parsed = parseMeta(text);
  return { text: parsed.cleaned, meta: { ...parsed.meta, ...meta } };
}

/** 返回空串表示当前有效。非空原因仅供明确的历史查询标示，不作现行偏好或授权。 */
export function memoryStatus(doc, now = Date.now()) {
  const { text, meta } = unpack(doc?.text, doc?.meta);
  if (meta.confidence === 'low') return '低置信';
  if (meta.supersededBy || meta.status === 'superseded') return '已被取代';
  if (meta.revoked || meta.status === 'revoked') return '已撤销';
  if (meta.status === 'expired' || expired(meta.expires, now)) return '已过期';
  if (['once', 'session', 'task'].includes(meta.scope)) return '单次授权';
  if (meta.scope === 'temporary' || meta.status === 'temporary') return '临时状态';
  return textReason(text) || textReason(doc?.title);
}

/** 回填和模型抽取会截断原文、丢掉日期。带有效期的条目保留在原处，不转成无期限候选。 */
export function canPromoteCandidate(text, meta, now = Date.now()) {
  const input = unpack(text, meta);
  return Boolean(String(input.text || '').trim()) && !input.meta.expires && !memoryStatus(input, now);
}

/** 按偏好条目过滤，保留有效条目的原有布局。失效条目的缩进续行一并跳过。 */
export function currentPreferenceText(raw, now = Date.now()) {
  const blocks = String(raw || '').split(/\r?\n(?=\S)/);
  const keep = [];
  let hiddenLevel = 0;
  for (const block of blocks) {
    const heading = block.match(/^(#{1,6})\s/);
    if (hiddenLevel && (!heading || heading[1].length > hiddenLevel)) continue;
    hiddenLevel = 0;
    const doc = unpack(block);
    if (memoryStatus(doc, now)) {
      if (heading) hiddenLevel = heading[1].length;
      continue;
    }
    keep.push(doc.text);
  }
  return keep.join('\n');
}
