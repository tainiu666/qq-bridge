import crypto from 'node:crypto';

// 【按对象分会话】群聊里「管理员触发」和「群友触发」各用一个 DSH 会话。
// 私聊不分槽（只有管理员一个人），群聊当前只保留单槽语义；后缀只为兼容历史状态。
export const GUEST_SLOT_SUFFIX = '.guest';
const LEGACY_SLOT_SUFFIXES = ['#guest'];

export function slotLabelOf(key) {
  const s = String(key ?? '');
  if (s.endsWith(GUEST_SLOT_SUFFIX)) return '群友槽';
  return s.startsWith('private:') ? '私聊' : '管理员槽';
}

export function normalizeConvKeyInput(value) {
  return String(value ?? '').trim().replace(/[.#:~]guest$/i, '');
}

export function baseKeyOfConv(key) {
  const s = String(key || '');
  for (const suf of LEGACY_SLOT_SUFFIXES) {
    if (s.endsWith(suf)) return s.slice(0, -suf.length);
  }
  return s.endsWith(GUEST_SLOT_SUFFIX) ? s.slice(0, -GUEST_SLOT_SUFFIX.length) : s;
}

/**
 * 统一取智能体令牌。
 * header 与 body 同时给出且不一致时拒绝；只给一边时使用那一边，避免判定与鉴权看到不同令牌。
 */
export function unifiedAgentToken(req, body) {
  const h = String(req?.headers?.['x-agent-token'] || '');
  const b = String(body?.token || '');
  if (h && b && h !== b) return { error: '令牌来源不一致（header 与 body 的 agent token 不同）' };
  return { token: h || b };
}

export function sendAddressOfKey(key) {
  return normalizeConvKeyInput(key).split(':');
}

export function slotKeyForScope(key, scope) {
  const s = String(key || '');
  // 单槽语义：之前派生的 .guest 槽统一折叠回基础 key；scope 仍由调用方用于称呼/回复判断。
  if (s.endsWith(GUEST_SLOT_SUFFIX)) return s.slice(0, -GUEST_SLOT_SUFFIX.length);
  return s;
}

export function slotTokenOf(baseToken, scope) {
  const base = String(baseToken ?? '');
  if (!base) return '';
  const name = scope === 'owner' ? 'owner' : 'guest';
  return crypto.createHash('sha256').update(`qq-bridge-slot|${base}|${name}`).digest('hex').slice(0, 40);
}

export function allowed(kind, id, cfg) {
  const s = String(id);
  const denyList = cfg.deny[kind] ?? cfg.deny[kind + 's'] ?? [];
  if (denyList.map(String).includes(s)) return false;
  const allowList = cfg.allow[kind] ?? cfg.allow[kind + 's'] ?? [];
  if (allowList.length > 0) return allowList.map(String).includes(s);
  return cfg.allowAllWhenEmpty;
}

export function canonicalV2Key(key) {
  const m = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
  if (!m) return null;
  const id = Number(m[2]);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return `${m[1]}:${id}`;
}

export const BOUND_SESSION_ID_RE = /^qqb-[gp]-\d+(?:-[a-f0-9]{32})?$/;

export function encodeSelfKey(key) {
  const canonical = canonicalV2Key(key);
  if (!canonical) return '';
  const [kind, id] = canonical.split(':');
  return `qqb-${kind === 'group' ? 'g' : 'p'}-${id}-${crypto.randomBytes(16).toString('hex')}`;
}

export const APPROVE_WORDS = new Set(['通过', '同意', '允许', '批准', 'yes', 'y', 'approve', 'ok']);
export const REJECT_WORDS = new Set(['拒绝', '不同意', '不允许', '驳回', 'no', 'n', 'reject', 'deny']);
