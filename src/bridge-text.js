const INTERNAL_NARRATION_RE = /已读|潜水|没人接我|没人点我|没人理我|群里只剩|我那句|本轮|这一轮|这轮|唤醒配置|先不接|继续观察|标了|已标|桥接|接口|日志|工作流|进程|token|会话 id|seq\d|messageId|自动转发|兜底|工具返回|我调了|调了.{0,4}工具|参数不对/;
const SEND_TOOL_RE = /^mcp__snowluma__qq_(send_group_message|send_private_message|reply|send_burst|send_message)$/;

export function isSilentMarker(text) {
  return /^\s*\[SILENT\]\s*$/i.test(String(text ?? '').trim());
}

export function isInternalNarration(text) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  return INTERNAL_NARRATION_RE.test(s);
}

export function isSendToolName(name) {
  return SEND_TOOL_RE.test(String(name ?? ''));
}

// 防止底层网关把文本中的 [CQ: 当作 CQ 码解析：替换为全角冒号。
export function escapeCqText(text) {
  return String(text ?? '').replace(/\[CQ:/gi, '[CQ：');
}

// 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
export function unquoteJsonString(value) {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if (t.startsWith('"')) {
    try {
      const parsed = JSON.parse(t);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return value;
}
