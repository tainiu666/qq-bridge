// 轻量记忆（分槽）纯策略：只做「取桶 / 归一化 / 上限 / 渲染」，不碰文件、定时器、网络与日志。
//
// 为什么单独一个模块：
//   · 记忆按槽隔离（owner=群里管理员那一路，guest=群友那一路），串味、上限、过期这些
//     规则全写在桥接的几千行大函数里，就没办法在不启动 QQ 链路的前提下单独验证；
//   · 这些规则本来就是纯函数（给定输入 → 给定输出），抽出来以后桥接只负责
//     「这次该读写哪一槽」和「改完什么时候落盘」。
//
// 兼容性承诺（桥接侧依赖，改动前先看这几条）：
//   · 桶字段名与语义保持 activeTopics / pendingThoughts / memberImpressions；
//   · normalizeMemoryState 的迁移方向固定：旧格式混着两槽内容、无法自动拆，一律落 guest，
//     owner 从空桶重新长（旧字段留在文件里不删，人工翻旧账还能看）；
//   · 上限与原实现逐条一致（落盘快照每类 50 条、内存里每类 20 条、渲染每类 10 条）。

/** 所有上限集中在这里：桥接与测试都直接引用，避免散落的魔法数字彼此漂移。 */
export const MEMORY_LIMITS = Object.freeze({
  // 落盘快照（state/social-v2.json 里每槽每类保留的最后若干条）
  snapshotTopics: 50,
  snapshotThoughts: 50,
  // 内存桶硬上限（append 后裁剪，避免无限膨胀）
  activeTopics: 20,
  pendingThoughts: 20,
  memberImpressions: 50,
  // 渲染进提示词的条数（每类只给最近这些）
  renderedTopics: 10,
  renderedThoughts: 10,
  renderedImpressions: 10,
  // 单条内容长度
  topicTextChars: 200,
  pendingQuestionChars: 200,
  thoughtTextChars: 200,
  motivationChars: 50,
  traitChars: 50,
  targetChars: 64,
  participants: 10,
  traits: 10,
  // 时间窗
  topicIdleMs: 24 * 60 * 60 * 1000,       // 超过 24h 没再提起的话题直接丢
  topicStaleMs: 2 * 60 * 60 * 1000,       // 渲染时标记「已搁置」
  thoughtDefaultTtlMs: 2 * 60 * 60 * 1000 // 待说未说的默认有效期
});

/** 原型链上的脏键永远不认：它们能让「印象」写穿到所有对象上。 */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const asText = (value) => String(value ?? '');
/** 默认的脱敏/截断实现：模块本身不依赖桥接的令牌表与 md 工具，由调用方注入。 */
const identityRedact = (value) => asText(value);
const defaultTruncate = (value, max) => asText(value).slice(0, max);

/** 记忆只有两槽：认不出来的一律当 guest（群聊里绝大多数写入来自群友那一路）。 */
export function memoryScopeName(scope) {
  return scope === 'owner' ? 'owner' : 'guest';
}

export function emptyMemoryBucket() {
  return { activeTopics: [], pendingThoughts: [], memberImpressions: {} };
}

/** 单个槽的记忆归一化：扔掉脏数据，且不认 __proto__ 之类的原型链键。 */
export function normalizeMemoryBucket(raw) {
  const bucket = emptyMemoryBucket();
  if (!raw || typeof raw !== 'object') return bucket;
  if (Array.isArray(raw.activeTopics)) {
    bucket.activeTopics = raw.activeTopics.filter((t) => t && typeof t === 'object' && asText(t.text).trim());
  }
  if (Array.isArray(raw.pendingThoughts)) {
    bucket.pendingThoughts = raw.pendingThoughts.filter((t) => t && typeof t === 'object' && asText(t.text).trim());
  }
  const imp = raw.memberImpressions && typeof raw.memberImpressions === 'object' ? raw.memberImpressions : {};
  for (const [k, v] of Object.entries(imp)) {
    if (UNSAFE_KEYS.has(k)) continue;
    if (!v || typeof v !== 'object') continue;
    bucket.memberImpressions[k] = v;
  }
  return bucket;
}

/**
 * 记忆状态读取 + 旧格式迁移。
 *
 * 旧格式把三个类别直接挂在会话状态上，一份记忆同时服务两个槽 —— 这就是串味的根。
 * 迁移只做一次、方向固定：旧数据混着两边的内容、没法自动拆，一律落 guest 槽。
 */
export function normalizeMemoryState(value) {
  const stored = value?.memory && typeof value.memory === 'object' ? value.memory : null;
  if (stored) {
    return {
      owner: normalizeMemoryBucket(stored.owner),
      guest: normalizeMemoryBucket(stored.guest)
    };
  }
  const legacy = normalizeMemoryBucket({
    activeTopics: value?.activeTopics,
    pendingThoughts: value?.pendingThoughts,
    memberImpressions: value?.memberImpressions
  });
  return { owner: emptyMemoryBucket(), guest: legacy };
}

/**
 * 取某槽的记忆桶（缺失就补上）并保证形状可用。
 *
 * 就地补而不是每次新建：状态是从文件读回来的，字段可能缺一个；重建会让上层已持有的
 * bucket 引用指向过期数据（写入看似成功、实际落在孤儿对象上）。
 */
export function ensureMemoryBucket(state, scope) {
  const name = memoryScopeName(scope);
  if (!state.memory || typeof state.memory !== 'object') state.memory = {};
  if (!state.memory[name] || typeof state.memory[name] !== 'object') state.memory[name] = emptyMemoryBucket();
  const bucket = state.memory[name];
  if (!Array.isArray(bucket.activeTopics)) bucket.activeTopics = [];
  if (!Array.isArray(bucket.pendingThoughts)) bucket.pendingThoughts = [];
  if (!bucket.memberImpressions || typeof bucket.memberImpressions !== 'object') bucket.memberImpressions = {};
  return bucket;
}

/** 某槽的记忆快照（落盘用，带上限）——不在内存态里留副本，避免两份不同步。 */
export function memoryBucketSnapshot(state, scope, limits = MEMORY_LIMITS) {
  const bucket = ensureMemoryBucket(state, scope);
  return {
    activeTopics: bucket.activeTopics.slice(-limits.snapshotTopics),
    pendingThoughts: bucket.pendingThoughts.slice(-limits.snapshotThoughts),
    memberImpressions: { ...bucket.memberImpressions }
  };
}

/**
 * 待说未说的话的过期时刻，显式三态：
 *   undefined/null/空 → 默认 2 小时；0 → 永不过期（0 是 falsy，过滤器天然认它）；
 *   负数 → 立即作废；正数 → 从现在起算。
 * 原来用 Number(v) || 2h，传 0 想表达「不过期」会被当成 2 小时，传负数写进去立刻被过滤掉。
 */
export function computeThoughtExpiresAt(value, now = Date.now()) {
  if (value === undefined || value === null || value === '') return now + MEMORY_LIMITS.thoughtDefaultTtlMs;
  const n = Number(value);
  if (!Number.isFinite(n)) return now + MEMORY_LIMITS.thoughtDefaultTtlMs;
  if (n === 0) return 0;
  if (n < 0) return now - 1000;
  return now + n;
}

/** 轻量清理：过期想法、超过 24h 没再提起的话题。返回是否删掉了东西。 */
export function pruneMemoryBucket(bucket, now = Date.now()) {
  if (!bucket || typeof bucket !== 'object') return false;
  let changed = false;
  if (Array.isArray(bucket.pendingThoughts)) {
    const keptThoughts = bucket.pendingThoughts.filter((t) => t && (!t.expiresAt || now < Number(t.expiresAt)));
    if (keptThoughts.length !== bucket.pendingThoughts.length) changed = true;
    bucket.pendingThoughts = keptThoughts;
  }
  if (Array.isArray(bucket.activeTopics)) {
    const keptTopics = bucket.activeTopics.filter((t) => t && (!t.lastMentionAt || now - Number(t.lastMentionAt) < MEMORY_LIMITS.topicIdleMs));
    if (keptTopics.length !== bucket.activeTopics.length) changed = true;
    bucket.activeTopics = keptTopics;
  }
  return changed;
}

function normalizeMemoryText(value) {
  return asText(value)
    .replace(/\[CQ:[^\]]+\]/g, ' ')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** 把当前可回复话题拆成检索词：英文/数字词 + 中文二元组，够用且不依赖分词库。 */
export function memoryTopicTerms(topic) {
  const text = normalizeMemoryText(topic);
  if (!text) return [];
  const terms = new Set();
  for (const token of text.split(/[\s,，、/|;；:：()（）【】\[\]{}<>《》"'“”‘’!?！？。.~～-]+/)) {
    const t = token.trim();
    if (t.length >= 2 && terms.size < 96) terms.add(t);
  }
  for (const run of text.match(/[\u4e00-\u9fa5]{2,}/g) || []) {
    for (let i = 0; i + 1 < run.length; i += 1) {
      if (terms.size < 96) terms.add(run.slice(i, i + 2));
    }
  }
  return [...terms];
}

/** 单条记忆与话题的匹配分：命中词越长权重越高；0 = 无关。 */
export function scoreMemoryRelevance(text, terms) {
  const hay = normalizeMemoryText(text);
  if (!hay || !Array.isArray(terms) || !terms.length) return 0;
  let score = 0;
  for (const term of terms) {
    if (!term || term.length < 2) continue;
    if (hay.includes(term)) score += term.length >= 4 ? 2 : 1;
  }
  return score;
}

function pickRelevantMemory(items, textOf, terms, limit, fallback) {
  if (!terms.length) return fallback();
  const scored = [];
  for (let i = 0; i < items.length; i += 1) {
    const score = scoreMemoryRelevance(textOf(items[i]), terms);
    if (score > 0) scored.push({ item: items[i], index: i, score });
  }
  if (!scored.length) return fallback();
  // 高分优先；同分取更近的（index 更大），最后按原顺序输出，保持时间线可读。
  scored.sort((a, b) => b.score - a.score || b.index - a.index);
  return scored.slice(0, limit).sort((a, b) => a.index - b.index).map((x) => x.item);
}

/**
 * 把一个槽的记忆渲染成提示词段落。没有内容时返回空串（调用方直接拼接不会多出空行）。
 *
 * sanitize 由调用方注入（桥接用 qq-model-view 的 untrusted 清洗）：记忆内容全部来自
 * 群友发言，属于不可信文本，渲染出口必须统一清洗，不能各写一套。
 *
 * topic 传入「当前可回复话题」文本时，按相关性优先召回长期话题、待说想法与成员印象；
 * 某一类没有相关条目（或没传 topic）时，该类完全回退到原来的最近 N 条行为。
 * 过期想法、超过 24h 未再提起的话题、未清洗文本、槽隔离与每类上限都不因召回而放宽。
 */
export function formatMemoryBucketText(bucket, { now = Date.now(), sanitize = identityRedact, topic = '' } = {}) {
  const lines = [];
  const terms = memoryTopicTerms(topic);
  const topics = Array.isArray(bucket?.activeTopics)
    ? bucket.activeTopics.filter((t) => t && t.text && (!t.lastMentionAt || now - Number(t.lastMentionAt) < MEMORY_LIMITS.topicIdleMs))
    : [];
  const pickedTopics = pickRelevantMemory(
    topics,
    (t) => `${asText(t.text)} ${asText(t.pendingQuestion)} ${Array.isArray(t.participants) ? t.participants.join(' ') : ''}`,
    terms,
    MEMORY_LIMITS.renderedTopics,
    () => topics.slice(-MEMORY_LIMITS.renderedTopics)
  );
  if (pickedTopics.length) {
    lines.push('【进行中的话题】');
    for (const t of pickedTopics) {
      const ago = t.lastMentionAt ? Math.round((now - t.lastMentionAt) / 60000) : 0;
      const stale = t.lastMentionAt && now - Number(t.lastMentionAt) > MEMORY_LIMITS.topicStaleMs ? '（已搁置）' : '';
      lines.push(`- ${sanitize(t.text)}${stale}（${ago > 0 ? ago + '分钟前' : '刚刚'}）${t.pendingQuestion ? `；待追问：${sanitize(t.pendingQuestion)}` : ''}`);
    }
  }
  const thoughts = Array.isArray(bucket?.pendingThoughts)
    ? bucket.pendingThoughts.filter((t) => t && t.text && (!t.expiresAt || now < t.expiresAt))
    : [];
  const pickedThoughts = pickRelevantMemory(
    thoughts,
    (t) => `${asText(t.text)} ${asText(t.motivation)}`,
    terms,
    MEMORY_LIMITS.renderedThoughts,
    () => thoughts.slice(-MEMORY_LIMITS.renderedThoughts)
  );
  if (pickedThoughts.length) {
    lines.push('【你想说但还没说的】');
    for (const t of pickedThoughts) {
      lines.push(`- ${sanitize(t.text)}${t.motivation ? `（${sanitize(t.motivation)}）` : ''}`);
    }
  }
  const impressions = bucket?.memberImpressions && typeof bucket.memberImpressions === 'object' ? bucket.memberImpressions : {};
  const names = Object.keys(impressions);
  const pickedNames = pickRelevantMemory(
    names,
    (name) => {
      const im = impressions[name] || {};
      const traits = Array.isArray(im.traits) ? im.traits : [];
      return `${asText(name)} ${traits.join(' ')}`;
    },
    terms,
    MEMORY_LIMITS.renderedImpressions,
    () => names.slice(-MEMORY_LIMITS.renderedImpressions)
  );
  if (pickedNames.length) {
    lines.push('【对群友的印象】');
    for (const name of pickedNames) {
      const im = impressions[name] || {};
      const traits = Array.isArray(im.traits) ? im.traits : [];
      lines.push(`- ${sanitize(name)}：${traits.length ? sanitize(traits.join('、')) : '暂无记录'}（互动 ${Number(im.interactionCount) || 0} 次）`);
    }
  }
  return lines.join('\n');
}

/**
 * 写入一条记忆。只改本槽：参数叫 state、内部统一指向本槽的桶，
 * 这样下面所有字段读写都不可能落回另一槽 —— 串味就是在这里断掉的。
 *
 * 依赖注入：redact（令牌脱敏，桥接有真实令牌表）、truncate（按显示宽度截断）。
 * @returns {boolean} 是否处理了这条（false = state 无效、类别未知或目标非法）
 */
/** 特质统一入口：去空白、去重、逐条截断，并按上限裁剪；append 与 edit 共用。 */
function normalizeTraitList(list, limit = MEMORY_LIMITS.traits) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const trait = asText(raw).trim().slice(0, MEMORY_LIMITS.traitChars);
    if (!trait || out.includes(trait)) continue;
    out.push(trait);
    if (out.length >= limit) break;
  }
  return out;
}

/** 成员印象条目上限的唯一实现：超出时按 lastSeenAt 从旧到新淘汰；append 与 edit 共用。 */
function pruneImpressions(bucket) {
  const entries = Object.entries(bucket.memberImpressions || {});
  if (entries.length <= MEMORY_LIMITS.memberImpressions) return;
  entries.sort((a, b) => (Number(a[1]?.lastSeenAt) || 0) - (Number(b[1]?.lastSeenAt) || 0));
  for (let i = 0; i < entries.length - MEMORY_LIMITS.memberImpressions; i += 1) {
    delete bucket.memberImpressions[entries[i][0]];
  }
}

export function appendMemory(state, category, content, extra = {}, scope = 'guest', options = {}) {
  if (!state || typeof state !== 'object') return false;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const redact = typeof options.redact === 'function' ? options.redact : identityRedact;
  const truncate = typeof options.truncate === 'function' ? options.truncate : defaultTruncate;
  const bucket = ensureMemoryBucket(state, scope);
  const text = redact(asText(content)).trim();
  const cat = asText(category).trim();
  pruneMemoryBucket(bucket, now);
  // 判重与落库必须用同一份截断后文本，否则超长内容每次重记都会因前后不等被当成新条目。
  const sameText = (t, stored) => t && asText(t.text).trim() === stored;

  if (cat === 'activeTopic' && text) {
    const topicText = truncate(text, MEMORY_LIMITS.topicTextChars);
    const existing = bucket.activeTopics.find((t) => sameText(t, topicText));
    if (existing) {
      existing.lastMentionAt = now;
      if (Array.isArray(extra.participants)) {
        const set = new Set([...(existing.participants || []), ...extra.participants.map((p) => redact(asText(p)))]);
        existing.participants = [...set].slice(0, MEMORY_LIMITS.participants);
      }
      if (extra.pendingQuestion) {
        existing.pendingQuestion = truncate(redact(asText(extra.pendingQuestion)), MEMORY_LIMITS.pendingQuestionChars);
      }
    } else {
      bucket.activeTopics.push({
        text: topicText,
        lastMentionAt: now,
        participants: Array.isArray(extra.participants)
          ? extra.participants.map((p) => redact(asText(p))).slice(0, MEMORY_LIMITS.participants)
          : [],
        pendingQuestion: redact(asText(extra.pendingQuestion || '')).slice(0, MEMORY_LIMITS.pendingQuestionChars)
      });
    }
    if (bucket.activeTopics.length > MEMORY_LIMITS.activeTopics) {
      bucket.activeTopics.splice(0, bucket.activeTopics.length - MEMORY_LIMITS.activeTopics);
    }
    return true;
  }

  if (cat === 'pendingThought' && text) {
    const thoughtText = truncate(text, MEMORY_LIMITS.thoughtTextChars);
    const existing = bucket.pendingThoughts.find((t) => sameText(t, thoughtText));
    if (existing) {
      existing.createdAt = now;
      existing.expiresAt = computeThoughtExpiresAt(extra.expiresAtMs, now);
      if (extra.motivation) existing.motivation = redact(asText(extra.motivation)).slice(0, MEMORY_LIMITS.motivationChars);
    } else {
      bucket.pendingThoughts.push({
        text: thoughtText,
        createdAt: now,
        expiresAt: computeThoughtExpiresAt(extra.expiresAtMs, now),
        motivation: redact(asText(extra.motivation || 'curiosity')).slice(0, MEMORY_LIMITS.motivationChars)
      });
    }
    if (bucket.pendingThoughts.length > MEMORY_LIMITS.pendingThoughts) {
      bucket.pendingThoughts.splice(0, bucket.pendingThoughts.length - MEMORY_LIMITS.pendingThoughts);
    }
    return true;
  }

  if (cat === 'memberImpression') {
    const target = asText(extra.target).trim().slice(0, MEMORY_LIMITS.targetChars);
    if (!target || UNSAFE_KEYS.has(target)) return false;
    const old = Object.prototype.hasOwnProperty.call(bucket.memberImpressions, target) ? bucket.memberImpressions[target] : null;
    const own = old && typeof old === 'object' ? old : {};
    const traits = normalizeTraitList(own.traits);
    const trait = text ? text.slice(0, MEMORY_LIMITS.traitChars) : '';
    if (trait && !traits.includes(trait)) {
      traits.push(trait);
      if (traits.length > MEMORY_LIMITS.traits) traits.splice(0, traits.length - MEMORY_LIMITS.traits);
    }
    bucket.memberImpressions[target] = {
      traits,
      interactionCount: (Number(own.interactionCount) || 0) + 1,
      lastSeenAt: now
    };
    pruneImpressions(bucket);
    return true;
  }

  return false;
}

/**
 * 记忆端点该读写哪一槽。
 *
 * 判别顺序刻意是「先看有没有 agent 令牌」：
 *  - 有 agent 令牌（MCP 工具 / 智能体调用）→ 只认 guest，显式 scope 一律忽略。
 *    否则群友槽那一路只要在 body 里写 scope=owner 就能读写管理员记忆，串味等于没修。
 *  - 没有 agent 令牌（控制台运维通道，凭 consoleToken）→ 认显式 scope，缺省 guest。
 * 兜底 guest 的理由：群聊里绝大多数写入来自群友那一路，旧数据迁移的落点也是 guest。
 */
export function memoryScopeForToken(token, explicit) {
  const hasAgentToken = typeof token === 'string' && token.trim().length > 0;
  if (hasAgentToken) return 'guest';
  const want = asText(explicit).trim().toLowerCase();
  if (want === 'owner' || want === 'guest') return want;
  return 'guest';
}

export function refreshTopicMentions(st, text) {
  // 话题命中刷新：记忆已分槽，两槽各自记的话题都要按这条新消息刷新 lastMentionAt，
  // 否则缺席的那一槽会拿着一堆「两小时前」的旧时间戳（提示词里会误标成已搁置）。
  for (const scopeName of ['owner', 'guest']) {
    for (const t of ensureMemoryBucket(st, scopeName).activeTopics || []) {
      if (!t || typeof t !== 'object') continue;
      const topicHit = String(t.text || '').length > 0 && text.includes(String(t.text || '').slice(0, 10));
      const participantHit = Array.isArray(t.participants) && t.participants.some((p) => p && text.includes(String(p)));
      if (topicHit || participantHit) t.lastMentionAt = Date.now();
    }
  }
}

export function updateMemory(st, scope, { category, oldContent, newContent, target, cleanNewExtra }) {
  const mem = ensureMemoryBucket(st, scope);
  const extra = cleanNewExtra && typeof cleanNewExtra === 'object' ? cleanNewExtra : {};
  if (category === 'activeTopic' && Array.isArray(mem.activeTopics)) {
    const idx = mem.activeTopics.findIndex((t) => String(t?.text ?? '') === oldContent);
    if (idx < 0) { return { error: '找不到要编辑的 activeTopic', status: 404 }; }
    if (newContent !== undefined) mem.activeTopics[idx].text = String(newContent).slice(0, MEMORY_LIMITS.topicTextChars);
    if (extra.pendingQuestion !== undefined) mem.activeTopics[idx].pendingQuestion = String(extra.pendingQuestion).slice(0, MEMORY_LIMITS.pendingQuestionChars);
    if (Array.isArray(extra.participants)) mem.activeTopics[idx].participants = extra.participants.map(String).slice(0, MEMORY_LIMITS.participants);
  } else if (category === 'pendingThought' && Array.isArray(mem.pendingThoughts)) {
    const idx = mem.pendingThoughts.findIndex((t) => String(t?.text ?? '') === oldContent);
    if (idx < 0) { return { error: '找不到要编辑的 pendingThought', status: 404 }; }
    if (newContent !== undefined) mem.pendingThoughts[idx].text = String(newContent).slice(0, MEMORY_LIMITS.thoughtTextChars);
    if (extra.motivation !== undefined) mem.pendingThoughts[idx].motivation = String(extra.motivation).slice(0, MEMORY_LIMITS.motivationChars);
    if (extra.expiresAtMs !== undefined) mem.pendingThoughts[idx].expiresAt = computeThoughtExpiresAt(extra.expiresAtMs);
  } else if (category === 'memberImpression' && mem.memberImpressions && typeof mem.memberImpressions === 'object') {
    const oldTarget = String(target ?? '');
    if (UNSAFE_KEYS.has(oldTarget)) { return { error: '非法的群友名字', status: 400 }; }
    if (!Object.prototype.hasOwnProperty.call(mem.memberImpressions, oldTarget)) {
      return { error: '找不到要编辑的群友印象（新印象请用 qq_memory_append 添加）', status: 404 };
    }
    const im = mem.memberImpressions[oldTarget];
    const newTarget = String(extra.target || oldTarget).trim().slice(0, MEMORY_LIMITS.targetChars);
    if (!newTarget || UNSAFE_KEYS.has(newTarget)) { return { error: '非法的群友名字', status: 400 }; }
    im.traits = normalizeTraitList(newContent !== undefined ? String(newContent).split(/[,，、]/) : im.traits);
    if (extra.interactionCount !== undefined) im.interactionCount = Math.max(0, Number(extra.interactionCount) || 0);
    if (newTarget !== oldTarget) {
      const existingTarget = Object.prototype.hasOwnProperty.call(mem.memberImpressions, newTarget) ? mem.memberImpressions[newTarget] : null;
      if (existingTarget && typeof existingTarget === 'object' && existingTarget !== im) {
        // 改名撞到已有条目：合并特质（仍受上限约束）与互动次数，不静默覆盖丢记录。
        existingTarget.traits = normalizeTraitList([
          ...(Array.isArray(im.traits) ? im.traits : []),
          ...(Array.isArray(existingTarget.traits) ? existingTarget.traits : [])
        ]);
        existingTarget.interactionCount = (Number(existingTarget.interactionCount) || 0) + (Number(im.interactionCount) || 0);
        existingTarget.lastSeenAt = Math.max(Number(existingTarget.lastSeenAt) || 0, Number(im.lastSeenAt) || 0);
        delete mem.memberImpressions[oldTarget];
      } else {
        delete mem.memberImpressions[oldTarget];
        mem.memberImpressions[newTarget] = im;
      }
    } else {
      mem.memberImpressions[newTarget] = im;
    }
    pruneImpressions(mem);
  }
  return null;
}

export function readMemory(st, scope, category) {
  const mem = ensureMemoryBucket(st, scope);
  const raw = {
    activeTopics: mem.activeTopics.slice(-20),
    pendingThoughts: mem.pendingThoughts.filter((t) => !t.expiresAt || Date.now() < t.expiresAt).slice(-20),
    memberImpressions: { ...mem.memberImpressions }
  };
  if (category === 'activeTopic') {
    raw.pendingThoughts = [];
    raw.memberImpressions = {};
  } else if (category === 'pendingThought') {
    raw.activeTopics = [];
    raw.memberImpressions = {};
  } else if (category === 'memberImpression') {
    raw.activeTopics = [];
    raw.pendingThoughts = [];
  }
  return raw;
}

export function removeMemory(st, scope, category, content, target) {
  const mem = ensureMemoryBucket(st, scope);
  if (category === 'activeTopic' && Array.isArray(mem.activeTopics)) {
    mem.activeTopics = mem.activeTopics.filter((t) => String(t?.text ?? '') !== content);
  } else if (category === 'pendingThought' && Array.isArray(mem.pendingThoughts)) {
    mem.pendingThoughts = mem.pendingThoughts.filter((t) => String(t?.text ?? '') !== content);
  } else if (category === 'memberImpression' && mem.memberImpressions && typeof mem.memberImpressions === 'object') {
    delete mem.memberImpressions[target];
  }
}

export function clearMemory(bucket, category) {
  if (!category || category === 'activeTopic') bucket.activeTopics = [];
  if (!category || category === 'pendingThought') bucket.pendingThoughts = [];
  if (!category || category === 'memberImpression') bucket.memberImpressions = {};
}

// Scope selection and sanitization stay paired for both state and snapshot callers.
export function createMemoryPrompt(sanitize) {
  if (typeof sanitize !== 'function') throw new TypeError('memory sanitizer required');
  function formatMemoryBucketV2(bucket, options) {
    const topic = typeof options?.topic === 'string' ? options.topic : '';
    return formatMemoryBucketText(bucket, { sanitize, topic });
  }
  function formatMemoryV2(state, scope = 'guest', options) {
    return state ? formatMemoryBucketV2(ensureMemoryBucket(state, scope), options) : '';
  }
  return { formatMemoryV2, formatMemoryBucketV2 };
}
