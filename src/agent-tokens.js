import { SENSITIVE_RE } from './sensitive.js';
import { slotTokenOf } from './bridge-keys.js';

// 已知的二代 agent token 集合：日志/活动/出站文本统一脱敏，防止令牌被模型泄露到 QQ。
const KNOWN_AGENT_TOKENS = new Set();
// 会话 → 该会话「当前代 + 上一代」agentToken 的索引。按会话记账避免集合随轮换无界增长。
const CONVERSATION_TOKENS = new Map();
const MAX_KNOWN_AGENT_TOKENS = 512;
// 片段窗口宽度：兼顾拆条场景命中率与随机 8 位 hex 的低碰撞概率。
const TOKEN_FRAGMENT_WIDTH = 8;

export function rememberAgentToken(key, token) {
  const tk = String(token ?? '');
  if (!tk) return;
  const genOf = (base) => [base, slotTokenOf(base, 'owner'), slotTokenOf(base, 'guest')].filter(Boolean);
  const cur = genOf(tk);
  const record = CONVERSATION_TOKENS.get(key);
  if (record && record.cur && record.cur[0] === tk) return;
  const prev = record ? record.cur : [];
  for (const old of (record ? record.prev : [])) KNOWN_AGENT_TOKENS.delete(old);
  CONVERSATION_TOKENS.set(key, { cur, prev });
  for (const t of cur) KNOWN_AGENT_TOKENS.add(t);
  if (KNOWN_AGENT_TOKENS.size > MAX_KNOWN_AGENT_TOKENS) {
    const live = new Set();
    for (const rec of CONVERSATION_TOKENS.values()) {
      for (const t of rec.cur) live.add(t);
    }
    for (const old of [...KNOWN_AGENT_TOKENS]) {
      if (KNOWN_AGENT_TOKENS.size <= MAX_KNOWN_AGENT_TOKENS) break;
      if (!live.has(old)) KNOWN_AGENT_TOKENS.delete(old);
    }
  }
}

export function forgetAgentToken(key) {
  const record = CONVERSATION_TOKENS.get(key);
  if (!record) return;
  for (const tk of [...record.cur, ...record.prev]) KNOWN_AGENT_TOKENS.delete(tk);
  CONVERSATION_TOKENS.delete(key);
}

export function clearKnownAgentTokens() {
  CONVERSATION_TOKENS.clear();
  KNOWN_AGENT_TOKENS.clear();
}

export function redactKnownTokensOnly(text) {
  let s = String(text ?? '');
  for (const token of KNOWN_AGENT_TOKENS) {
    if (token && s.includes(token)) s = s.split(token).join('***');
  }
  // 整串没命中时再看片段：拆成两条发出去的令牌，单条只有片段，
  // 这里必须把片段也抹掉，否则两条拼起来仍是完整令牌。
  return hasKnownTokenFragment(s) ? '***' : s;
}

function knownTokenHit(value) {
  for (const token of KNOWN_AGENT_TOKENS) {
    if (!token) continue;
    if (value.includes(token)) return true;
    if (token.length < TOKEN_FRAGMENT_WIDTH) continue;
    for (let i = 0; i + TOKEN_FRAGMENT_WIDTH <= token.length; i += 1) {
      if (value.includes(token.slice(i, i + TOKEN_FRAGMENT_WIDTH))) return true;
    }
  }
  return false;
}

export function hasKnownTokenFragment(text) {
  const value = String(text ?? '');
  if (!value) return false;
  if (knownTokenHit(value)) return true;
  const squeezed = value.replace(/[^\w]/g, '');
  if (squeezed && squeezed !== value && knownTokenHit(squeezed)) return true;
  return false;
}

export function redactSensitiveText(text) {
  let raw = String(text ?? '');
  try {
    const flags = SENSITIVE_RE.flags.includes('g') ? SENSITIVE_RE.flags : SENSITIVE_RE.flags + 'g';
    raw = raw.replace(new RegExp(SENSITIVE_RE.source, flags), '***');
  } catch {}
  for (const token of KNOWN_AGENT_TOKENS) {
    if (token && raw.includes(token)) raw = raw.split(token).join('***');
  }
  return raw;
}
