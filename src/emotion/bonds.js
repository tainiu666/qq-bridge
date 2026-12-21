// 夜煞 · 群友关系账（情绪 v3 · 纯函数、无 IO、无全局状态）
//
// bond = 她对「某一个群里的某一个人」的独立印象，由上层按 convKey + userId 分键保存，
// 本模块不碰任何全局状态，所以天然不跨群、不跨人。好感（affinity）和记仇分由外层维护，
// 这里只管六维关系刻度 + 少量值得记住的经历。
//
// 六维（全部 0..100，出现时带基线，时间久了按半衰期回落到基线）：
//   trust 信任 / familiarity 熟悉 / intimacy 亲密 / respect 尊重 / comfort 舒适 / disappointment 失望
// 记忆：[{ type, summary, at, messageId, resolved, importance }]，type ∈ gratitude|conflict|reconcile|shared|feedback。
// 只存固定中文摘要，绝不存原文；importance 0..1；resolved 对冲突表示是否已和解。
//
// 限频抗刷：
//   - events 里同 id 的事件一条消息只算一次；单条消息每维增量封顶 ±12；
//   - 同一 messageId 重复调用幂等（不重复加）；
//   - 记忆按类型冷却（冲突 20 分钟、共同经历 6 小时、记恩 2 小时、和解 5 分钟、点评 1 小时），
//     一条消息最多新增一条冲突记忆；未和解的冲突在冷却内会合并、不重复建条。
//   - 上层传入的 w 已经含 observe 的疲劳系数，再用本模块的冷却兜底。

export const BOND_BASELINE = Object.freeze({
  trust: 28, familiarity: 18, intimacy: 8, respect: 36, comfort: 42, disappointment: 0
});

export const BOND_HALF_LIFE_DAYS = Object.freeze({
  trust: 30, familiarity: 45, intimacy: 21, respect: 30, comfort: 14, disappointment: 7
});

export const BOND_KEYS = Object.freeze(['trust', 'familiarity', 'intimacy', 'respect', 'comfort', 'disappointment']);
export const BOND_MEMORY_TYPES = Object.freeze(['gratitude', 'conflict', 'reconcile', 'shared', 'feedback']);
export const BOND_MAX_MEMORIES = 32;
export const BOND_MEMORY_TTL_DAYS = 60;
export const BOND_MAX_SUMMARY_CHARS = 48;
export const BOND_MAX_DELTA_PER_CALL = 12;
export const BOND_DESCRIBE_MEMORY_LIMIT = 6;
export const BOND_MIN_MEMORY_IMPORTANCE = 0.35;

// 记忆冷却（分钟），按类型算。
export const BOND_MEMORY_COOLDOWN_MIN = Object.freeze({
  conflict: 20, shared: 360, gratitude: 120, reconcile: 5, feedback: 60
});

const DAY_MS = 86400000;
const MIN_MS = 60000;

// 每个事件对六维的原始增量（按权重 1.0 估算；实际乘事件有效权重 w 与共情系数）。
// ambientOnly 的事件不冲她来也能进关系账（环境/共享经历）；其他事件只在 targeted 时生效。
const EVENT_EFFECTS = {
  praise:      { dims: { respect: 2.2, comfort: 1.5, familiarity: 0.5, trust: 0.4 } },
  praise_work: { dims: { respect: 3.0, trust: 1.0, comfort: 0.8, familiarity: 0.3 } },
  thanks:      { dims: { trust: 1.8, comfort: 1.5, respect: 0.9, familiarity: 0.3 },
                 memory: { type: 'gratitude', summary: '认真向她道了谢', importance: 0.55 } },
  hug:         { dims: { intimacy: 2.4, comfort: 1.8, trust: 0.7, familiarity: 0.6 },
                 memory: { type: 'shared', summary: '有过亲近的贴贴/拥抱', importance: 0.5 } },
  flirt:       { dims: { intimacy: 1.8, comfort: 0.9, trust: 0.3 },
                 memory: { type: 'shared', summary: '被好好撩了一下', importance: 0.4 } },
  apology:     { dims: { disappointment: -3.5, trust: 2.0, comfort: 1.8, respect: 0.6 },
                 memory: { type: 'reconcile', summary: '对方认真道了歉，矛盾翻篇', importance: 0.7 } },
  rough_flirt: { dims: { intimacy: 1.2, comfort: 0.5, trust: 0.2 } },
  order:       { negative: true, dims: { respect: -1.2, comfort: -1.0, disappointment: 1.2 },
                 memory: { type: 'conflict', summary: '催着她干活', importance: 0.45 } },
  tool_use:    { negative: true, dims: { respect: -2.0, comfort: -1.6, trust: -0.7, disappointment: 2.0 },
                 memory: { type: 'conflict', summary: '把她当工具人使唤', importance: 0.6 } },
  dirty_talk:  { negative: true, dims: { trust: -1.8, respect: -2.0, comfort: -2.2, intimacy: -1.0, disappointment: 2.4 },
                 memory: { type: 'conflict', summary: '对她开了冒犯的黄腔', importance: 0.65 } },
  insult:      { negative: true, dims: { trust: -3.6, respect: -3.2, comfort: -2.8, intimacy: -1.6, disappointment: 3.8 },
                 memory: { type: 'conflict', summary: '对她说了重话', importance: 0.8 } },
  ignore_self: { negative: true, dims: { comfort: -1.2, trust: -0.4, disappointment: 0.9 },
                 memory: { type: 'conflict', summary: '她说话没人接', importance: 0.35 } },
  silence:     { negative: true, dims: { comfort: -0.4 }, ambientOnly: true },
  late_night:  { dims: { comfort: 0.5, familiarity: 0.4, trust: 0.15 },
                 memory: { type: 'shared', summary: '深夜还陪她聊着', importance: 0.4 }, ambientOnly: true },
  poke:        { dims: { familiarity: 0.7, comfort: 0.25 }, ambientOnly: true },
  sticker:     { dims: { familiarity: 0.45, comfort: 0.15 }, ambientOnly: true },
  media:       { dims: { familiarity: 0.5, comfort: 0.25 },
                 memory: { type: 'shared', summary: '和她分享了图/视频', importance: 0.35 }, ambientOnly: true },
  gossip:      { dims: {} },
  envy:        { negative: true, dims: { comfort: -0.5, disappointment: 0.4 }, ambientOnly: true },
  feedback:    { dims: { respect: 0.8, trust: 0.7, comfort: 0.2 },
                 memory: { type: 'feedback', summary: '认真点评了她的作品', importance: 0.55 } }
};

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

function r2(v) {
  return Math.round(v * 100) / 100;
}

function cleanMessageId(v) {
  return String(v ?? '').trim().slice(0, 80);
}

function isMemoryType(v) {
  return BOND_MEMORY_TYPES.includes(v);
}

function cleanMemories(raw, nowMs) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  const seen = new Set();
  const ttlMs = BOND_MEMORY_TTL_DAYS * DAY_MS;
  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    const type = String(m.type || '');
    if (!isMemoryType(type)) continue;
    const summary = String(m.summary ?? '').trim().slice(0, BOND_MAX_SUMMARY_CHARS);
    if (!summary) continue;
    let at = num(m.at, 0);
    if (at <= 0) continue;
    if (at > nowMs + 5 * MIN_MS) at = nowMs;
    if (nowMs - at > ttlMs && m.pinned !== true && m.locked !== true) continue;
    const messageId = cleanMessageId(m.messageId);
    const dedupeKey = messageId ? (type + '|' + messageId) : '';
    if (dedupeKey) {
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
    }
    out.push({
      type,
      summary,
      at,
      messageId,
      ...(m.locked===true ? {locked:true} : {}), ...(m.pinned===true ? {pinned:true} : {}),
      ...(m.manual===true ? {manual:true} : {}),
      resolved: m.resolved === true,
      importance: r2(clamp(num(m.importance, 0.5), 0, 1))
    });
  }
  out.sort((a, b) => a.at - b.at);
  return out.sort((a,b)=>Number(!!(a.pinned||a.locked))-Number(!!(b.pinned||b.locked)))
    .slice(-BOND_MAX_MEMORIES).sort((a,b)=>a.at-b.at);
}

/**
 * 清洗一份 bond：补基线、夹 0..100、把六维从 updatedAt 按半衰期衰减到 now，
 * 丢弃非法/过期/重复记忆并截断到上限；输出只保留约定的 8 个键，不改 raw。
 */
export function normalizeBond(raw, now) {
  const r = (raw && typeof raw === 'object') ? raw : {};
  const rawAt = num(r.updatedAt, 0);
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : (rawAt > 0 ? rawAt : Date.now());
  const fromAt = rawAt > 0 ? rawAt : nowMs;
  const dtDays = Math.max(0, (nowMs - fromAt) / DAY_MS);
  const out = {};
  if (Number.isFinite(r.resetAt) && r.resetAt>0) out.resetAt=r.resetAt;
  for (const key of BOND_KEYS) {
    const base = out.resetAt ? 0 : BOND_BASELINE[key];
    const current = clamp(num(r[key], base), 0, 100);
    const halfLife = Math.max(1, num(BOND_HALF_LIFE_DAYS[key], 30));
    const value = dtDays > 0 ? base + (current - base) * Math.pow(0.5, dtDays / halfLife) : current;
    out[key] = r2(clamp(value, 0, 100));
  }
  out.updatedAt = nowMs;
  out.memories = cleanMemories(r.memories, nowMs);
  return out;
}

function recentMemoryOfType(memories, type, atMs) {
  const cooldownMs = Math.max(0, num(BOND_MEMORY_COOLDOWN_MIN[type], 0)) * MIN_MS;
  for (const m of memories) {
    if (m.type !== type) continue;
    if (type === 'conflict' && m.resolved) continue;
    if (atMs - m.at < cooldownMs) return m;
  }
  return null;
}

/**
 * 吃一条消息的事件，返回新的 bond（绝不修改 previous）。
 * 入参：previous（旧 bond 或 null）、opts = { events, at, messageId, empathy, targeted }
 *   events   observe 返回的 applied 数组（元素含 id / weight / w / label / detail）
 *   at       消息时间戳（ms），缺省取 previous.updatedAt 或当前时间
 *   messageId 这条消息的 id，用于幂等和 forgetBond 定位
 *   empathy  0..1，她此刻的共情度：越高正向越受用、负向越不往心里去（默认 0.5）
 *   targeted 这条消息是否冲她来（默认 true）；false 时只吃环境/共享类事件
 */
export function evolveBond(previous, opts = {}) {
  const prevRaw = (previous && typeof previous === 'object') ? previous : {};
  const atInput = opts?.at;
  const at = Number.isFinite(Number(atInput))
    ? Number(atInput)
    : (num(prevRaw.updatedAt, 0) > 0 ? num(prevRaw.updatedAt, 0) : Date.now());
  const start = normalizeBond(prevRaw, at);
  const events = Array.isArray(opts?.events) ? opts.events : [];
  const messageId = cleanMessageId(opts?.messageId);
  // 同一条消息重复投喂：幂等，直接返回清洗后的快照。
  if (messageId && start.memories.some((m) => m.messageId === messageId)) return start;

  const targeted = opts?.targeted !== false;
  const empathy = clamp(num(opts?.empathy, 0.5), 0, 1);
  const posFactor = 0.75 + 0.75 * empathy;
  const negFactor = 1.25 - 0.75 * empathy;

  const seen = new Set();
  const picked = [];
  for (const raw of events) {
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.id || '');
    const spec = EVENT_EFFECTS[id];
    if (!spec) continue;
    if (!targeted && !spec.ambientOnly) continue;
    if (seen.has(id)) continue;
    const w = clamp(num(raw.w, num(raw.weight, 1)), 0, 3);
    if (w <= 0) continue;
    seen.add(id);
    picked.push({ id, spec, w });
  }

  const hadConflict = start.memories.some((m) => m.type === 'conflict' && m.resolved === false);
  const hasApology = picked.some((p) => p.id === 'apology');
  const totals = {};
  for (const key of BOND_KEYS) totals[key] = 0;
  for (const p of picked) {
    // 没有旧账时道歉只算普通示好，效益打折；真和解走全额并清旧账。
    const scale = p.id === 'apology' && !hadConflict ? 0.7 : 1;
    for (const [key, delta] of Object.entries(p.spec.dims || {})) {
      if (!Object.hasOwn(totals, key)) continue;
      const factor = p.spec.negative ? negFactor : posFactor;
      totals[key] += delta * p.w * factor * scale;
    }
  }

  const next = { ...start };
  for (const key of BOND_KEYS) {
    const d = clamp(totals[key], -BOND_MAX_DELTA_PER_CALL, BOND_MAX_DELTA_PER_CALL);
    next[key] = r2(clamp(start[key] + d, 0, 100));
  }

  // 记忆：先按旧账决定冲突是否翻篇，再按事件顺序补记（有冷却上限）。
  let memories = start.memories.map((m) => ({ ...m }));
  if (hasApology && hadConflict) {
    for (const m of memories) {
      if (m.type === 'conflict') m.resolved = true;
    }
  }
  const beforeConflict = hadConflict;
  let addedConflictThisCall = false;
  for (const p of picked) {
    const mem = p.spec.memory;
    if (!mem) continue;
    if (mem.type === 'reconcile' && !beforeConflict) continue;
    if (!targeted && !p.spec.ambientOnly) continue;
    if (mem.type === 'conflict' && addedConflictThisCall) continue;
    if (messageId && memories.some((m) => m.messageId === messageId)) continue;
    if (recentMemoryOfType(memories, mem.type, at)) continue;
    const factor = mem.type === 'conflict' ? negFactor : posFactor;
    const importance = r2(clamp(mem.importance * clamp(p.w, 0.5, 2.5) * factor, 0, 1));
    if (importance < BOND_MIN_MEMORY_IMPORTANCE) continue;
    memories.push({
      type: mem.type,
      summary: mem.summary,
      at,
      messageId,
      resolved: mem.type !== 'conflict',
      importance
    });
    if (mem.type === 'conflict') addedConflictThisCall = true;
  }
  memories.sort((a, b) => a.at - b.at);
  next.memories = cleanMemories(memories,at);
  next.updatedAt = at;
  return next;
}

/**
 * 按 messageId 删除对应记忆，返回新的 bond（不改原对象）；清掉的账不再回填。
 * messageId 为空时只做一次归一化拷贝。
 */
export function forgetBond(bond, messageId) {
  const raw = (bond && typeof bond === 'object') ? bond : {};
  const now = num(raw.updatedAt, Date.now());
  const copy = normalizeBond(raw, now);
  const id = cleanMessageId(messageId);
  if (!id) return copy;
  copy.memories = copy.memories.filter((m) => m.messageId !== id);
  return copy;
}

const DIM_TEXT = Object.freeze({
  trust: '信任', familiarity: '熟悉', intimacy: '亲密',
  respect: '尊重', comfort: '舒适', disappointment: '失望'
});

function describeDimension(key, value) {
  if (key === 'trust') return value >= 70 ? '很信得过' : (value >= 45 ? '比较信任' : (value >= 25 ? '还在观察' : '不太信'));
  if (key === 'familiarity') return value >= 70 ? '很熟' : (value >= 45 ? '挺熟' : (value >= 25 ? '慢慢熟起来' : '还生分'));
  if (key === 'intimacy') return value >= 70 ? '很黏很亲' : (value >= 45 ? '亲近' : (value >= 25 ? '有点亲近' : '还保持着距离'));
  if (key === 'respect') return value >= 70 ? '很服气' : (value >= 45 ? '挺尊重' : (value >= 25 ? '客气' : '不太看得上'));
  if (key === 'comfort') return value >= 70 ? '待着很放松' : (value >= 45 ? '相处舒服' : (value >= 25 ? '还行' : '有点拘着'));
  return value >= 60 ? '攒了不少失望' : (value >= 35 ? '有些失望' : (value >= 15 ? '有点失望' : '没什么失望'));
}

/**
 * 简短中文关系提示：六维读数 + 一句感觉 + 最值得提的几条经历（未和解的冲突优先）。
 */
export function describeBond(bond) {
  const b = normalizeBond(bond, num(bond?.updatedAt, Date.now()));
  const values = BOND_KEYS.map((key) => DIM_TEXT[key] + ' ' + b[key]).join('｜');
  const phrases = BOND_KEYS.map((key) => describeDimension(key, b.resetAt && key!=='disappointment'
    ? Math.max(BOND_BASELINE[key],b[key]) : b[key]));
  const lines = [];
  lines.push('【关系印象】' + values);
  lines.push('她对这个人的感觉：' + phrases.join('，') + '。');
  const ordered = b.memories.filter(m=>!m.manual && !(b.resetAt && m.at<=b.resetAt && ['conflict','reconcile'].includes(m.type))).map((m, i) => ({ m, i })).sort((a, x) => {
    const ac = (a.m.type === 'conflict' && !a.m.resolved) ? 1 : 0;
    const xc = (x.m.type === 'conflict' && !x.m.resolved) ? 1 : 0;
    if (ac !== xc) return xc - ac;
    if (a.m.importance !== x.m.importance) return x.m.importance - a.m.importance;
    if (a.m.at !== x.m.at) return x.m.at - a.m.at;
    return a.i - x.i;
  });
  const shown = ordered.slice(0, BOND_DESCRIBE_MEMORY_LIMIT).map((x) => x.m);
  if (!shown.length) {
    lines.push('还没有值得记下的事。');
  } else {
    lines.push('记得的事：');
    for (const m of shown) {
      const pending = m.type === 'conflict' && !m.resolved;
      lines.push('- ' + m.summary + (pending ? '（还没翻篇）' : ''));
    }
  }
  return lines.join('\n');
}

export default {
  BOND_BASELINE,
  BOND_HALF_LIFE_DAYS,
  BOND_KEYS,
  BOND_MEMORY_TYPES,
  BOND_MAX_MEMORIES,
  BOND_MEMORY_TTL_DAYS,
  BOND_MAX_SUMMARY_CHARS,
  BOND_MAX_DELTA_PER_CALL,
  BOND_DESCRIBE_MEMORY_LIMIT,
  BOND_MIN_MEMORY_IMPORTANCE,
  BOND_MEMORY_COOLDOWN_MIN,
  normalizeBond,
  evolveBond,
  forgetBond,
  describeBond
};
