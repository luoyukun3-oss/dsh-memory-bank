// 只处理对话正文。工具、插件的输出和客户端附加的文件清单不能作为用户请求。
const CLIENT_PREFIX = /^(?:# AGENTS\.md instructions for |<environment_context>|## Referenced chats with Codex:|node_repl kernel exited unexpectedly|<send_user_message_question_reply>)/i;
const FILE_HEADER = /^# Files mentioned by the user:[ \t]*\r?$/im;
const REQUEST_HEADER = /^## My request:[ \t]*\r?$/im;
// Windows 客户端既会用 name="attachment"，也会用未加引号的 name=[Image #1]。
const IMAGE_BLOCK = /(?:\s*<image\s+(?:name=(?:"[^"\r\n]*"|\[Image #\d+\])(?:\s+path="[^"\r\n]*")?|path="[^"\r\n]*")>\s*<\/image>)+$/i;

// 日志原件保留在客户端。进入流水、交接与实时状态前只留下问题，过滤常见凭据。
export function redactCredentials(text) {
  return text
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{12,}/g, '[凭据已隐藏]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[凭据已隐藏]')
    .replace(/((?:api[_-]?key|access[_-]?token|password|密钥|密码)["']?\s*[:=：]\s*["']?)[\w./+~-]{8,}/gi, '$1[凭据已隐藏]');
}

/** 供 Codex 会话与钩子共用。只在开头存在客户端清单时处理独立的正文分隔行。 */
export function cleanCodexPrompt(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || CLIENT_PREFIX.test(raw)) return '';
  let request = raw;
  if (raw.search(FILE_HEADER) === 0) {
    const delimiter = REQUEST_HEADER.exec(raw);
    if (!delimiter) return '';
    request = raw.slice(delimiter.index + delimiter[0].length).trim();
  }
  const prompt = request.includes('<image ') ? request.replace(IMAGE_BLOCK, '').trim() : request;
  return CLIENT_PREFIX.test(prompt) ? '' : redactCredentials(prompt);
}

export function codexToDsh(rec) {
  const p = rec?.payload;
  if (rec?.type === 'event_msg' && p?.type === 'turn_aborted') {
    return { type: 'turn/end', time: Date.parse(rec.timestamp) || 0, data: { reason: 'interrupted' } };
  }
  if (rec?.type !== 'response_item' || p?.type !== 'message' || !Array.isArray(p.content)) return null;
  if (p.role !== 'user' && p.role !== 'assistant') return null;
  const time = Date.parse(rec.timestamp) || 0;
  const parts = p.content.filter(c => c && (!c.type || ['input_text', 'output_text', 'text'].includes(c.type)));
  const raw = parts.map(c => c.text).filter(t => typeof t === 'string' && t).join('\n').trim();
  if (p.role === 'assistant') {
    if (!raw) return null;
    // 客户端压缩摘要有时带 final_answer。保留记录位置，避免移动既有摄入游标。
    if (/^Another language model started to solve this problem|^# 任务交接[｜|]/.test(raw)) {
      return { type: 'session/summary', time, data: {} };
    }
    const message = { content: [{ type: 'text', text: redactCredentials(raw) }] };
    const result = { type: 'assistant/message', time, data: { message } };
    if (p.phase === 'commentary' || p.phase === 'final_answer') result.phase = p.phase;
    return result;
  }
  const text = cleanCodexPrompt(raw);
  const hasFile = raw.search(FILE_HEADER) === 0 || p.content.some(c => c?.type === 'input_image');
  // 没有明确动作时仅保留上下文标记，现有摄入只会索引 source.kind === 'user'。
  if (!text && hasFile && !CLIENT_PREFIX.test(raw)) {
    return { type: 'user/message', time, data: { source: { kind: 'attachment' }, content: [] } };
  }
  if (!text) return null;
  return { type: 'user/message', time, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } };
}

export function textOf(content) {
  return (content || []).filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n').trim();
}
