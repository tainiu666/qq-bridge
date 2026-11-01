// 夜煞 · 她的情绪引擎（纯函数、无 IO、无状态机表）
//
// 这一套换掉的是两摊互不相干的老东西：一张只吃脏话的记仇名单，外加语音里一串对着文本打的正则。
// 老版本的问题不是「不准」，是「没有机制」：同一句「你好可爱」，她心情好坏、谁说的、说第几遍，
// 反应和音色完全一样；被冷落、被当工具人、深夜犯困、别人被夸她吃醋这些更常见的事根本没进模型。
//
// 现在走按评价（appraisal）推的三层：
//   1) 事件层 —— 这条消息对她意味着什么（被夸/被撩/被骂/被冷落/被当工具人/冷场/深夜/吃瓜……）。
//      只有冲着她来的才动情绪；别人互喷她就在旁边看戏。夸别人不夸她，会掉一点面子。
//   2) 情绪层 —— 8 个原语（joy anger hurt shy lust tired bored smug），刺激强度 =
//      事件基准 × 权重 × 来源权重（主人 1.5 / 熟人 1.0 / 路人 0.72）× 疲劳系数
//      （同一件事 10 分钟内连刷：第二遍 0.59、第三遍 0.42……所以刷十遍夸不会把她刷到开心爆表）。
//      每个原语按自己的半衰期衰减回基线（不是衰减到 0：她默认就有 0.24 的乐呵和 0.12 的害羞）。
//   3) 投影层 —— 心情快照（valence 心情值 / arousal 兴奋度 / 主导情绪）→ 说话模式 + 句长 + 语气词
//      + 主动性 + 表情包倾向 + 声音参数偏置；关系层单独记对每个人的好感（-100..100）和记仇分，
//      两者一起拼成提示词里的关系段（记仇段直接复用 attitude.renderAttitudePrompt，文案不重写）。
//
// 为什么拆成纯函数：scripts/test-emotion.mjs 直接喂对象进来，衰减/疲劳/分档/文案全部可断言，
// 不用起桥接、不用等 QQ 来消息。

import {
  decayedScore,
  detectDisrespect,
  detectTargeting,
  isGoodwill,
  listAttitude,
  normalizeAttitude,
  renderAttitudePrompt,
  renderGoodwillPrompt
} from './attitude.js';

export const EMOTION_VERSION = 2;

// 8 个情绪原语。别加维度：维度一多，每个都只能给很少的分，模型就读不出来了。
export const EMOTION_PRIMITIVES = Object.freeze(['joy', 'anger', 'hurt', 'shy', 'lust', 'tired', 'bored', 'smug']);

// 基线：她「没事的时候」本来就有的底噪。衰减是回基线，不是回 0 ——
// 回 0 的话每隔几小时她就会变成一张白纸，人格就飘了。
export const BASELINE_MOOD = Object.freeze({
  joy: 0.24, anger: 0.02, hurt: 0.04, shy: 0.12,
  lust: 0.08, tired: 0.06, bored: 0.06, smug: 0.06
});

// 半衰期（分钟）：气来得快消得也快（90 分钟），委屈能记半天（300 分钟），
// 发骚最不持久（45 分钟），害羞一小时就淡（60 分钟）。
export const HALF_LIFE_MIN = Object.freeze({
  joy: 240, anger: 90, hurt: 300, shy: 60,
  lust: 45, tired: 180, bored: 120, smug: 110
});

export const DEFAULT_EMOTION = Object.freeze({
  enabled: true,
  // 整体灵敏度（调小就变淡，调大就变炸）
  gain: 1,
  // 谁说的话更算数
  ownerWeight: 1.5,
  familiarWeight: 1,
  strangerWeight: 0.72,
  // 同一件事连刷的疲劳窗口与强度
  fatigueWindowMin: 10,
  fatigueStrength: 0.45,
  // 单条消息最多给一个原语加多少（防止一句话把她推到 1.0）
  maxMessageDelta: 0.62,
  // 多久没消息算「冷场」
  silenceMinutes: 45,
  // 关系好感向 0 回落的半衰期（天）。记仇分另有 decayDays，走 attitude 的配置。
  relationDecayDays: 21,
  // 提示词里最多列几个人
  relationRenderLimit: 6,
  // 会话上限（群多的机器别把 json 撑爆）
  maxConvs: 240,
  halfLife: HALF_LIFE_MIN,
  baseline: BASELINE_MOOD
});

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

function clamp01(v) {
  return clamp(num(v, 0), 0, 1);
}

// ---------------------------------------------------------------- 配置

export function normalizeEmotionConfig(raw, attitudeRaw) {
  const r = (raw && typeof raw === 'object') ? raw : {};
  const halfLife = {};
  const baseline = {};
  for (const p of EMOTION_PRIMITIVES) {
    halfLife[p] = clamp(num(r?.halfLife?.[p], HALF_LIFE_MIN[p]), 1, 43200);
    baseline[p] = clamp01(num(r?.baseline?.[p], BASELINE_MOOD[p]));
  }
  const grudge = normalizeAttitude(attitudeRaw);
  return {
    enabled: r.enabled !== false,
    gain: clamp(num(r.gain, DEFAULT_EMOTION.gain), 0.2, 3),
    ownerWeight: clamp(num(r.ownerWeight, DEFAULT_EMOTION.ownerWeight), 0.2, 3),
    familiarWeight: clamp(num(r.familiarWeight, DEFAULT_EMOTION.familiarWeight), 0.2, 3),
    strangerWeight: clamp(num(r.strangerWeight, DEFAULT_EMOTION.strangerWeight), 0.2, 3),
    fatigueWindowMin: clamp(num(r.fatigueWindowMin, DEFAULT_EMOTION.fatigueWindowMin), 0, 720),
    fatigueStrength: clamp(num(r.fatigueStrength, DEFAULT_EMOTION.fatigueStrength), 0, 0.9),
    maxMessageDelta: clamp(num(r.maxMessageDelta, DEFAULT_EMOTION.maxMessageDelta), 0.1, 2),
    silenceMinutes: clamp(num(r.silenceMinutes, DEFAULT_EMOTION.silenceMinutes), 5, 1440),
    relationDecayDays: clamp(num(r.relationDecayDays, DEFAULT_EMOTION.relationDecayDays), 1, 365),
    relationRenderLimit: clamp(Math.floor(num(r.relationRenderLimit, DEFAULT_EMOTION.relationRenderLimit)), 1, 12),
    maxConvs: clamp(Math.floor(num(r.maxConvs, DEFAULT_EMOTION.maxConvs)), 10, 5000),
    halfLife,
    baseline,
    grudge
  };
}

// ---------------------------------------------------------------- 存储

export function emptyEmotionStore() {
  return { version: EMOTION_VERSION, convs: {}, users: {} };
}

export function normalizeEmotionStore(raw) {
  if (!raw || typeof raw !== 'object') return emptyEmotionStore();
  const convs = {};
  const rawConvs = (raw.convs && typeof raw.convs === 'object') ? raw.convs : {};
  for (const [key, c] of Object.entries(rawConvs)) {
    if (!c || typeof c !== 'object') continue;
    const mood = {};
    for (const p of EMOTION_PRIMITIVES) mood[p] = clamp01(num(c?.mood?.[p], BASELINE_MOOD[p]));
    convs[key] = {
      mood,
      moodAt: num(c.moodAt, 0),
      lastMessageAt: num(c.lastMessageAt, 0),
      lastIncomingAt: num(c.lastIncomingAt, 0),
      lastSelfAt: num(c.lastSelfAt, 0),
      ignoredCountedAt: num(c.ignoredCountedAt, 0),
      events: Math.max(0, Math.floor(num(c.events, 0))),
      lastEvents: Array.isArray(c.lastEvents)
        ? c.lastEvents.filter((e) => e && typeof e === 'object').slice(-8).map((e) => ({
            id: String(e.id || ''),
            at: num(e.at, 0),
            w: r2(num(e.w, 1))
          }))
        : []
    };
  }
  // users 的字段刻意和 attitude 的条目同构（convKey/userId/name/score/strikes/firstAt/lastAt），
  // 这样 attitude.listAttitude / renderAttitudePrompt 能直接吃这里的数据，文案不用重写一份。
  const users = {};
  const rawUsers = (raw.users && typeof raw.users === 'object') ? raw.users : {};
  for (const [key, u] of Object.entries(rawUsers)) {
    if (!u || typeof u !== 'object') continue;
    const parts = key.split('::');
    users[key] = {
      convKey: String(u.convKey || parts[0] || ''),
      userId: String(u.userId || parts.slice(1).join('::') || ''),
      name: String(u.name || '').trim() || '某个群友',
      affinity: clamp(num(u.affinity, 0), -100, 100),
      score: Math.max(0, num(u.score, 0)),
      strikes: Array.isArray(u.strikes) ? u.strikes.filter((s) => s && typeof s === 'object').slice(-12) : [],
      firstAt: num(u.firstAt, 0),
      lastAt: num(u.lastAt, 0),
      events: Math.max(0, Math.floor(num(u.events, 0)))
    };
  }
  return { version: EMOTION_VERSION, convs, users };
}

/** 从老的 state/attitude.json 迁过来：记仇分和 strike 原文照搬，好感按记仇分折成负值。 */
export function migrateAttitudeStore(attitudeRaw, nowMs) {
  const store = emptyEmotionStore();
  const raw = (attitudeRaw && typeof attitudeRaw === 'object' && attitudeRaw.users && typeof attitudeRaw.users === 'object')
    ? attitudeRaw.users
    : {};
  const now = num(nowMs, Date.now());
  for (const [key, u] of Object.entries(raw)) {
    if (!u || typeof u !== 'object') continue;
    const parts = key.split('::');
    const convKey = String(u.convKey || parts[0] || '');
    const userId = String(u.userId || parts.slice(1).join('::') || '');
    const score = Math.max(0, num(u.score, 0));
    if (!convKey || !userId) continue;
    store.users[key] = {
      convKey,
      userId,
      name: String(u.name || '').trim() || '某个群友',
      affinity: clamp(-score * 6, -60, 0),
      score,
      strikes: Array.isArray(u.strikes) ? u.strikes.filter((s) => s && typeof s === 'object').slice(-12) : [],
      firstAt: num(u.firstAt, now),
      lastAt: num(u.lastAt, now),
      events: 0
    };
  }
  return store;
}

export function emotionKey(convKey, userId) {
  return String(convKey || '') + '::' + String(userId || '');
}

// ---------------------------------------------------------------- 心情快照

export function baselineMood(cfg) {
  const out = {};
  for (const p of EMOTION_PRIMITIVES) out[p] = clamp01((cfg || DEFAULT_EMOTION).baseline[p]);
  return out;
}

/** 把心情从 updatedAt 衰减到 nowMs。不回写 store。 */
export function decayMood(mood, cfg, updatedAt, nowMs) {
  const c = cfg || DEFAULT_EMOTION;
  const now = num(nowMs, Date.now());
  const from = num(updatedAt, now);
  const dtMin = Math.max(0, (now - from) / 60000);
  const out = {};
  for (const p of EMOTION_PRIMITIVES) {
    const v = clamp01(num(mood?.[p], c.baseline[p]));
    const base = clamp01(c.baseline[p]);
    if (dtMin <= 0) { out[p] = v; continue; }
    const k = Math.pow(0.5, dtMin / Math.max(1, num(c.halfLife[p], HALF_LIFE_MIN[p])));
    out[p] = clamp01(base + (v - base) * k);
  }
  return out;
}

/** 心情值：正数松快、负数堵得慌。范围 -1..1，没事的时候大约 +0.2。 */
export function valenceOf(mood) {
  const m = mood || {};
  const pos = num(m.joy, 0) * 1 + num(m.lust, 0) * 0.35 + num(m.shy, 0) * 0.2 + num(m.smug, 0) * 0.45;
  const neg = num(m.anger, 0) * 1 + num(m.hurt, 0) * 0.85 + num(m.bored, 0) * 0.55 + num(m.tired, 0) * 0.5;
  return r2(clamp(pos - neg, -1, 1));
}

/** 兴奋度：高=坐不住、话多、手快；低=慢吞吞、懒得动。 */
export function arousalOf(mood) {
  const m = mood || {};
  const raw = 0.15
    + num(m.joy, 0) * 0.35 + num(m.anger, 0) * 0.45 + num(m.shy, 0) * 0.5
    + num(m.lust, 0) * 0.6 + num(m.smug, 0) * 0.2
    - num(m.tired, 0) * 0.55 - num(m.bored, 0) * 0.3;
  return r2(clamp(raw, 0, 1));
}

/** 主导情绪：看「离基线多远」，不看绝对值（她天生 joy 底噪高，不能一直算开心）。 */
export function dominantOf(mood, cfg) {
  const c = cfg || DEFAULT_EMOTION;
  let best = 'calm';
  let bestScore = 0;
  for (const p of EMOTION_PRIMITIVES) {
    const s = Math.abs(num(mood?.[p], 0) - clamp01(c.baseline[p]));
    if (s > bestScore) { bestScore = s; best = p; }
  }
  if (bestScore < 0.05) return { key: 'calm', prominence: 0 };
  return { key: best, prominence: r2(bestScore) };
}

export function snapshotOf(store, convKey, cfg, nowMs) {
  const c = cfg || DEFAULT_EMOTION;
  const now = num(nowMs, Date.now());
  const conv = store?.convs?.[convKey] || null;
  const mood = decayMood(conv?.mood, c, conv?.moodAt, now);
  const dom = dominantOf(mood, c);
  return {
    convKey: String(convKey || ''),
    mood,
    valence: valenceOf(mood),
    arousal: arousalOf(mood),
    dominant: dom.key,
    prominence: dom.prominence,
    lastMessageAt: num(conv?.lastMessageAt, 0),
    lastSelfAt: num(conv?.lastSelfAt, 0),
    events: Math.max(0, Math.floor(num(conv?.events, 0)))
  };
}

// ---------------------------------------------------------------- 事件表

// 每个事件的 delta 是「满权重 1.0 一次性打满」的量；实际用的时候乘事件权重、来源权重和疲劳系数。
const EVENT_TABLE = {
  praise:       { label: '被夸',        mood: { joy: 0.26, shy: 0.22, smug: 0.08 }, rel: 3.5 },
  praise_work:  { label: '被夸本事',    mood: { smug: 0.34, joy: 0.18, shy: 0.06 }, rel: 4.5 },
  flirt:        { label: '被撩',        mood: { lust: 0.3, shy: 0.26, joy: 0.1 },   rel: 2.5 },
  hug:          { label: '被抱被亲',    mood: { joy: 0.28, shy: 0.3, lust: 0.08 },   rel: 5 },
  thanks:       { label: '被道谢',      mood: { joy: 0.2, smug: 0.06 },             rel: 3 },
  apology:      { label: '被道歉',      mood: { anger: -0.55, hurt: -0.4, joy: 0.12, shy: 0.08 }, rel: 5 },
  // 主人凶她 = 情趣：气只加一点点，剩下的变成羞和骚（这条是人格不是逻辑，别删）
  rough_flirt:  { label: '被凶着调情',  mood: { shy: 0.3, lust: 0.24, joy: 0.12 },  rel: 3 },
  order:        { label: '被使唤',      mood: { anger: 0.16, hurt: 0.12, bored: 0.06 }, rel: -2.5 },
  tool_use:     { label: '被当工具人',  mood: { bored: 0.18, hurt: 0.14, anger: 0.06 }, rel: -2 },
  dirty_talk:   { label: '被开黄腔',    mood: { shy: 0.22, lust: 0.16, anger: 0.1 },  rel: -1 },
  insult:       { label: '被骂',        mood: { anger: 0.5, hurt: 0.26 },             rel: -9 },
  ignore_self:  { label: '说话没人接',  mood: { hurt: 0.24, bored: 0.18, anger: 0.1 }, rel: -1.2 },
  silence:      { label: '冷场',        mood: { bored: 0.26, joy: -0.08 },           rel: 0 },
  late_night:   { label: '深更半夜',    mood: { tired: 0.2, lust: 0.06 },            rel: 0 },
  poke:         { label: '被拍一拍',    mood: { joy: 0.1, shy: 0.06 },               rel: 0.6 },
  sticker:      { label: '收到表情包',  mood: { joy: 0.07 },                          rel: 0.4 },
  media:        { label: '发来图/视频',  mood: { joy: 0.06, smug: 0.05 },             rel: 0.3 },
  gossip:       { label: '旁边有人挨骂', mood: { bored: -0.18, joy: 0.06, smug: 0.05 }, rel: 0 },
  envy:         { label: '夸别人没夸她', mood: { hurt: 0.1, smug: -0.14, anger: 0.05 }, rel: 0 }
};

const RE_PRAISE = /(好可爱|可爱死|太可爱|可爱|好萌|太萌|萌死|好乖|真乖|好看|好漂亮|真漂亮|漂亮|好美|真美|厉害|太强|好强|牛逼|牛啊|太牛|绝了|靠谱|贴心|温柔|聪明|真棒|好棒|棒棒|神了|爱了|喜欢你|爱你|羡慕|厨力|高质量|有点东西|可以啊|不错)/;
const RE_WORK = /(画得|画的|出图|画图|这张图|这个图|立绘|画风|技术进步|越来越会|表情包做|声音好像|配音|唱得|唱的真|调教)/;
const RE_FLIRT = /(亲亲|亲一口|亲一下|抱抱|抱一下|抱一个|抱紧|贴贴|抱抱你|摸头|摸摸头|摸摸|捏捏|蹭蹭|蹭|rua|想你了|想你|馋你|想操|要你|嫁给我|娶你|喜欢你|爱你|宝贝|乖宝)/;
const RE_HUG = /(抱抱|抱一下|抱一个|抱紧|抱抱你|亲亲|亲一口|亲一下|贴贴|摸摸头|蹭蹭)/;
const RE_THANKS = /(谢谢|谢啦|感谢|辛苦了|thanks|thank you|thx)/i;
const RE_APOLOGY = /(对不起|抱歉|我错了|是我错|原谅我|sorry|别生气|不气了|消消气|哄哄你|我改|下不为例)/i;
const RE_ORDER = /(去|给我|帮我|赶紧|快点|马上|立刻|现在就)[一-鿿]{0,8}(画|做|查|写|找|发|看|弄|改|翻译|整理|总结)/;
const RE_TOOL = /(画一[张个幅]|出[张个]图|查一下|搜一下|写一个|写个|做一个|做个|生成一?[张个]?|来一[张个]|帮我[画的写查做])/;
const RE_POLITE = /(请|麻烦|拜托|感谢|谢谢|好不好|可以吗|行吗|帮个忙)/;
const RE_DIRTY = /(操你|操死|干你|艹你|日你|想操|射你|插|穴|骚|发情|脱掉|脱了|内裤|奶子|胸|腿|舔|硬了|湿了|夹紧|鸡巴|肉棒|上你|要我|骑|高潮)/;
const RE_POKE = /^\[拍一拍\]/;

function countEventsInWindow(conv, id, nowMs, windowMin) {
  const list = Array.isArray(conv?.lastEvents) ? conv.lastEvents : [];
  const lo = nowMs - windowMin * 60000;
  let n = 0;
  for (const e of list) {
    if (!e || e.id !== id) continue;
    if (num(e.at, 0) >= lo) n += 1;
  }
  return n;
}

/**
 * 事件识别：只判断「这条消息对她意味着什么」，不改任何状态。
 * 顺序有意义 —— 先判脏话/使唤这些强信号，再判夸和撩，避免「你好骚」被当成夸。
 */
export function appraise(input, cfg, ctx) {
  const c = cfg || DEFAULT_EMOTION;
  const text = String(input?.text ?? '');
  const low = text.toLowerCase();
  const rel = num(ctx?.affinity, 0);
  const isOwner = !!input?.isOwner;
  const out = [];
  const push = (id, weight, extra) => {
    const spec = EVENT_TABLE[id];
    if (!spec) return;
    const w = clamp(num(weight, 1), 0, 3);
    if (w <= 0) return;
    out.push({
      id,
      label: spec.label,
      weight: r2(w),
      mood: { ...spec.mood },
      rel: num(spec.rel, 0),
      detail: extra ? String(extra) : ''
    });
  };

  const targeted = detectTargeting(String(input?.targetText || text), {
    addressedToSelf: !!input?.addressedToSelf,
    selfNames: input?.selfNames
  }).targeted;

  // 1) 脏话：冲她来才算；主人骂她直接转成情趣。
  const disrespect = detectDisrespect(text);
  if (disrespect.weight > 0) {
    if (targeted) {
      if (isOwner) push('rough_flirt', clamp(disrespect.weight * 0.6, 0.6, 1.6), '主人凶她');
      else push('insult', clamp(disrespect.weight * 0.5, 0.5, 1.5), disrespect.hits.slice(0, 2).join('/'));
    } else {
      push('gossip', 0.8, '');
    }
  }

  // 2) 使唤 / 当工具人：不冲她来的不做数（群友之间互相使唤很常见）。
  if (targeted && (RE_ORDER.test(text) || RE_TOOL.test(text))) {
    const polite = RE_POLITE.test(text);
    const w = (polite ? 0.45 : 0.9) * (isOwner ? 0.7 : 1) * (rel >= 45 ? 0.6 : 1);
    push(RE_ORDER.test(text) ? 'order' : 'tool_use', w, polite ? '客气版' : '');
  }

  // 3) 黄腔：主人算调情，别人算冒犯（尺度差很多，别混）。
  if (targeted && RE_DIRTY.test(low)) {
    if (!isOwner) push('dirty_talk', 0.8, '外人');
    else if (!RE_APOLOGY.test(text) && !RE_HUG.test(text)) push('flirt', 0.6, '骚话');
  }

  // 4) 夸：夸本事比夸长相更让她飘（她吃「厉害」这一口）。
  if (targeted) {
    if (RE_WORK.test(text)) push('praise_work', 1, '');
    else if (RE_PRAISE.test(text)) push('praise', 1, '');
  } else if (RE_PRAISE.test(text) || RE_WORK.test(text)) {
    // 群里夸别人没夸她：少见的「吃醋」入口，但只在关系比较近的时候才在意。
    if (rel >= 30) push('envy', 0.7, '');
  }

  // 5) 抱/亲 > 一般撩拨；道歉最管用（气直接掉一半以上）。
  if (targeted && RE_HUG.test(text)) push('hug', 1, '');
  else if (targeted && RE_FLIRT.test(text)) push('flirt', 1, '');
  if (targeted && RE_THANKS.test(text)) push('thanks', 1, '');
  if (targeted && RE_APOLOGY.test(text)) push('apology', isOwner ? 1.2 : 1, '');

  // 6) 不针对人的环境事件
  if (RE_POKE.test(text)) push('poke', 1, '');
  if (input?.stickerOnly) push('sticker', 1, '');
  if (input?.hasMedia) push('media', 1, '');

  // 7) 她上一句没人接：只在「她说完之后没人回她、接着来了条跟她无关的」时候算一次。
  if (input?.ignoredSelf) push('ignore_self', isOwner ? 0.7 : 1, '');

  // 8) 冷场：上次消息隔了很久（越久越无聊，但上限 2.2，不然放一天回来直接抑郁）。
  const gap = num(input?.gapMinutes, 0);
  if (gap >= c.silenceMinutes) {
    push('silence', clamp(gap / c.silenceMinutes * 0.8, 0.8, 2.2), '隔了' + Math.round(gap) + '分钟');
  }

  // 9) 深夜：2 点到 6 点困；23 点后有一点困和一点别的（看关系）
  const hour = num(input?.hour, -1);
  if (hour >= 2 && hour < 6) push('late_night', 1, '凌晨');
  else if (hour >= 23 || (hour >= 0 && hour < 2)) push('late_night', 0.55, '深夜');

  return { events: out, targeted, disrespect: disrespect.weight };
}

// ---------------------------------------------------------------- 关系

const RELATION_TIERS = Object.freeze([
  { min: 75, key: 'heart', label: '心尖上的人' },
  { min: 45, key: 'close', label: '亲得不行' },
  { min: 20, key: 'familiar', label: '挺熟' },
  { min: -10, key: 'neutral', label: '普通' },
  { min: -35, key: 'wary', label: '膈应' },
  { min: -101, key: 'hostile', label: '仇人' }
]);

export function relationTierOf(affinity) {
  const a = num(affinity, 0);
  for (const t of RELATION_TIERS) {
    if (a >= t.min) return t;
  }
  return RELATION_TIERS[RELATION_TIERS.length - 1];
}

/** 好感按天向 0 回落（21 天半衰），让关系能自愈，不至于一句话记一辈子。 */
export function decayedAffinity(affinity, lastAt, nowMs, days) {
  const a = num(affinity, 0);
  if (a === 0) return 0;
  const d = Math.max(0, (num(nowMs, 0) - num(lastAt, 0)) / 86400000);
  const hl = Math.max(1, num(days, DEFAULT_EMOTION.relationDecayDays));
  if (d <= 0) return a;
  return r2(a * Math.pow(0.5, d / hl));
}

export function getRelation(store, convKey, userId, cfg, nowMs) {
  const c = cfg || DEFAULT_EMOTION;
  const now = num(nowMs, Date.now());
  const key = emotionKey(convKey, userId);
  const u = store?.users?.[key] || null;
  const affinity = decayedAffinity(u?.affinity, u?.lastAt, now, c.relationDecayDays);
  const grudge = decayedScore(u?.score, u?.lastAt, now, c.grudge.decayDays);
  const tier = relationTierOf(affinity);
  return {
    key,
    convKey: String(convKey || ''),
    userId: String(userId || ''),
    name: u?.name || '',
    affinity,
    grudge,
    tier: tier.key,
    label: tier.label,
    lastAt: num(u?.lastAt, 0)
  };
}

/** 某个会话里的关系清单：只列「有态度」的人（好感绝对值够大，或记着仇）。 */
export function listRelations(store, convKey, opts) {
  const c = opts?.cfg || DEFAULT_EMOTION;
  const now = num(opts?.nowMs, Date.now());
  const minAbs = num(opts?.minAbs, 6);
  const out = [];
  for (const [key, u] of Object.entries(store?.users || {})) {
    if (!u || u.convKey !== convKey) continue;
    const affinity = decayedAffinity(u.affinity, u.lastAt, now, c.relationDecayDays);
    const grudge = decayedScore(u.score, u.lastAt, now, c.grudge.decayDays);
    if (Math.abs(affinity) < minAbs && grudge < 1) continue;
    const tier = relationTierOf(affinity);
    out.push({
      key,
      convKey: String(convKey || ''),
      userId: String(u.userId || ''),
      name: u.name || '某个群友',
      affinity,
      grudge,
      tier: tier.key,
      label: tier.label,
      lastAt: num(u.lastAt, 0),
      lastText: (u.strikes && u.strikes.length) ? String(u.strikes[u.strikes.length - 1].text || '') : ''
    });
  }
  out.sort((a, b) => Math.abs(b.affinity) - Math.abs(a.affinity) || b.lastAt - a.lastAt);
  return out;
}

// ---------------------------------------------------------------- 观察：更新心情与关系

function tenderConv(store, convKey, nowMs, cfg) {
  if (!store.convs) store.convs = {};
  let conv = store.convs[convKey];
  if (!conv) {
    conv = {
      mood: baselineMood(cfg),
      moodAt: nowMs,
      lastMessageAt: 0,
      lastIncomingAt: 0,
      lastSelfAt: 0,
      ignoredCountedAt: 0,
      events: 0,
      lastEvents: []
    };
    store.convs[convKey] = conv;
  }
  return conv;
}

function tenderUser(store, convKey, userId, name, nowMs) {
  if (!store.users) store.users = {};
  const key = emotionKey(convKey, userId);
  let u = store.users[key];
  if (!u) {
    u = { convKey, userId, name: name || '某个群友', affinity: 0, score: 0, strikes: [], firstAt: nowMs, lastAt: nowMs, events: 0 };
    store.users[key] = u;
  }
  if (name && name !== u.name) u.name = name;
  return u;
}

/** 她开口了（发消息/发语音）。用来判断「她说的话是不是没人接」。 */
export function noteSelfSpoke(store, convKey, nowMs) {
  const now = num(nowMs, Date.now());
  const conv = tenderConv(store, convKey, now, null);
  conv.lastSelfAt = now;
  conv.lastMessageAt = now;
  return conv;
}

/**
 * 吃一条进来的消息，更新心情和关系。
 * 入参：{ convKey, userId, name, text, targetText, addressedToSelf, isOwner, isSelf, atMs, hour }
 * 返回：{ changed, events, snapshotBefore, snapshotAfter, relation }
 */
export function observe(store, input) {
  const c = (input?.cfg && input.cfg.halfLife) ? input.cfg : normalizeEmotionConfig(input?.emotionCfg, input?.grudgeCfg);
  const convKey = String(input?.convKey || '');
  const userId = String(input?.userId || '');
  const now = num(input?.atMs, Date.now());
  const name = String(input?.name || '').trim();
  if (!c.enabled || !convKey) {
    return { changed: false, events: [], reason: c.enabled ? 'missing-conv' : 'emotion-disabled' };
  }
  const conv = tenderConv(store, convKey, now, c);
  const beforeMood = decayMood(conv.mood, c, conv.moodAt, now);
  const before = { ...snapshotOf(store, convKey, c, now) };
  const relBefore = userId ? getRelation(store, convKey, userId, c, now) : { affinity: 0, grudge: 0 };

  // 「被无视」：她说完之后没人回她，然后来了条不冲她的话（每条她自己发的话最多算一次）
  const ignoredSelf = !!input?.isSelf ? false
    : (conv.lastSelfAt > 0 && conv.lastSelfAt > num(conv.lastIncomingAt, 0) && conv.lastSelfAt !== num(conv.ignoredCountedAt, 0));

  const gapMinutes = conv.lastIncomingAt > 0 ? Math.max(0, (now - conv.lastIncomingAt) / 60000) : 0;
  const hour = Number.isFinite(Number(input?.hour)) ? Number(input.hour) : new Date(now).getHours();
  const appraisal = appraise({
    text: input?.text,
    targetText: input?.targetText,
    addressedToSelf: input?.addressedToSelf,
    isOwner: input?.isOwner,
    selfNames: input?.selfNames,
    stickerOnly: input?.stickerOnly,
    hasMedia: input?.hasMedia,
    gapMinutes,
    hour,
    ignoredSelf
  }, c, { affinity: relBefore.affinity });

  // 来源权重：主人 > 熟人 > 路人
  const sourceWeight = input?.isOwner
    ? c.ownerWeight
    : (relBefore.affinity >= 20 ? c.familiarWeight : c.strangerWeight);

  const moodDelta = {};
  for (const p of EMOTION_PRIMITIVES) moodDelta[p] = 0;
  let relDelta = 0;
  const applied = [];
  // 疲劳系数数的是「这条之前」的历史：同一条消息里推两次不算连刷。
  const history = { lastEvents: Array.isArray(conv.lastEvents) ? conv.lastEvents.slice() : [] };
  for (const ev of appraisal.events) {
    const repeats = countEventsInWindow(history, ev.id, now, c.fatigueWindowMin);
    const fatigue = 1 / (1 + c.fatigueStrength * repeats);
    const w = ev.weight * sourceWeight * fatigue * c.gain;
    for (const [p, d] of Object.entries(ev.mood)) moodDelta[p] = (moodDelta[p] || 0) + num(d, 0) * w;
    relDelta += ev.rel * ev.weight * sourceWeight;
    applied.push({ id: ev.id, label: ev.label, weight: r2(ev.weight), w: r2(w), fatigue: r2(fatigue), detail: ev.detail });
    conv.lastEvents.push({ id: ev.id, at: now, w: r2(w) });
  }
  if (conv.lastEvents.length > 8) conv.lastEvents = conv.lastEvents.slice(-8);

  // 落到心情上（先夹住单条上限，再夹 0..1）
  const nextMood = {};
  for (const p of EMOTION_PRIMITIVES) {
    const d = clamp(num(moodDelta[p], 0), -c.maxMessageDelta, c.maxMessageDelta);
    nextMood[p] = clamp01(beforeMood[p] + d);
  }
  conv.mood = nextMood;
  conv.moodAt = now;
  conv.events = Math.max(0, Math.floor(num(conv.events, 0))) + (applied.length ? 1 : 0);
  conv.lastIncomingAt = now;
  conv.lastMessageAt = now;
  if (ignoredSelf) conv.ignoredCountedAt = conv.lastSelfAt;

  // 关系：好感 + 记仇分 + 骂人原文
  let relation = null;
  if (userId && (applied.length > 0 || !relBefore.name)) {
    const u = tenderUser(store, convKey, userId, name, now);
    const baseAffinity = decayedAffinity(u.affinity, u.lastAt, now, c.relationDecayDays);
    u.affinity = clamp(r2(baseAffinity + relDelta), -100, 100);
    u.firstAt = num(u.firstAt, now) || now;
    u.events = Math.max(0, Math.floor(num(u.events, 0))) + 1;
    const insult = applied.find((e) => e.id === 'insult');
    const soothe = applied.find((e) => e.id === 'apology');
    if (insult && !(input?.isOwner && c.grudge.ownerExempt) && !isGoodwill(c.grudge, userId, name)) {
      const baseScore = decayedScore(u.score, u.lastAt, now, c.grudge.decayDays);
      u.score = r2(baseScore + Math.max(1, insult.weight * 2));
      u.strikes = [...(Array.isArray(u.strikes) ? u.strikes : []), {
        at: now,
        weight: r2(insult.weight),
        text: String(input?.text || '').slice(0, 40),
        hits: [],
        via: 'emotion'
      }].slice(-c.grudge.maxStrikes);
      u.affinity = clamp(r2(u.affinity - 3), -100, 100);
    }
    if (soothe) u.score = r2(Math.max(0, decayedScore(u.score, u.lastAt, now, c.grudge.decayDays) * 0.35));
    u.lastAt = now;
    relation = { name: u.name, affinity: u.affinity, grudge: u.score, tier: relationTierOf(u.affinity).key, label: relationTierOf(u.affinity).label };
  }

  // 会话数量上限：最久没说话的先扔
  const convKeys = Object.keys(store.convs || {});
  if (convKeys.length > c.maxConvs) {
    convKeys.sort((a, b) => num(store.convs[a]?.lastMessageAt, 0) - num(store.convs[b]?.lastMessageAt, 0));
    for (const k of convKeys.slice(0, convKeys.length - c.maxConvs)) delete store.convs[k];
  }

  const after = snapshotOf(store, convKey, c, now);
  return {
    changed: applied.length > 0,
    events: applied,
    ignoredSelf,
    gapMinutes: r2(gapMinutes),
    snapshotBefore: before,
    snapshotAfter: after,
    relation
  };
}

// ---------------------------------------------------------------- 干预

/** 哄：气消一大半、委屈掉、开心抬到基线以上。 */
export function sootheMood(store, convKey, opts) {
  const c = opts?.cfg || DEFAULT_EMOTION;
  const now = num(opts?.nowMs, Date.now());
  const amount = clamp(num(opts?.amount, 0.35), 0, 0.95);
  const conv = store?.convs?.[convKey];
  if (!conv) return { changed: false };
  const mood = decayMood(conv.mood, c, conv.moodAt, now);
  const next = { ...mood };
  next.anger = clamp01(c.baseline.anger + (mood.anger - c.baseline.anger) * amount);
  next.hurt = clamp01(c.baseline.hurt + (mood.hurt - c.baseline.hurt) * amount);
  next.joy = clamp01(Math.max(mood.joy, c.baseline.joy + 0.2));
  next.shy = clamp01(mood.shy + 0.12);
  next.lust = clamp01(mood.lust + 0.1);
  conv.mood = next;
  conv.moodAt = now;
  // 记仇分一起顺下去：气消一大半，剩下的不够 1 分就直接出名单（跟老脾气表一致）。
  const affected = [];
  for (const u of Object.values(store?.users || {})) {
    if (!u || u.convKey !== convKey) continue;
    const was = decayedScore(u.score, u.lastAt, now, c.grudge.decayDays);
    if (was <= 0) continue;
    const eased = r2(was * amount);
    u.score = eased < 1 ? 0 : eased;
    u.lastAt = now;
    affected.push({ name: u.name, userId: u.userId, before: was, after: u.score });
  }
  return { changed: true, before: mood, after: next, affected };
}

export function resetMood(store, convKey, cfg, nowMs) {
  const c = cfg || DEFAULT_EMOTION;
  const now = num(nowMs, Date.now());
  const conv = tenderConv(store, convKey, now, c);
  conv.mood = baselineMood(c);
  conv.moodAt = now;
  conv.lastEvents = [];
  return { changed: true, after: snapshotOf(store, convKey, c, now) };
}

/** 管理员赦免：清掉某个人（或整个会话）的记仇分，好感同时回正一点。 */
export function forgive(store, convKey, who, opts) {
  const c = opts?.cfg || DEFAULT_EMOTION;
  const now = num(opts?.nowMs, Date.now());
  const target = String(who || '').trim();
  const affected = [];
  for (const [key, u] of Object.entries(store?.users || {})) {
    if (u.convKey !== convKey) continue;
    const hit = !target || u.name === target || u.userId === target || String(u.name || '').includes(target);
    if (!hit) continue;
    const before = decayedScore(u.score, u.lastAt, now, c.grudge.decayDays);
    u.score = 0;
    u.affinity = clamp(r2(num(u.affinity, 0) + Math.min(20, 4 + before * 2)), -100, 100);
    u.lastAt = now;
    affected.push({ name: u.name, userId: u.userId, before, after: 0 });
  }
  sootheMood(store, convKey, { cfg: c, nowMs: now, amount: 0.2 });
  return { changed: affected.length > 0, affected };
}

// ---------------------------------------------------------------- 行为投影

function bandOf(prominence) {
  if (prominence >= 0.42) return 2;
  if (prominence >= 0.18) return 1;
  return 0;
}

// 说话模式：mode → 提示词里的「怎么说话」。数组按强度（0 轻 / 1 中 / 2 重）取。
const MODES = {
  cold: {
    label: ['有点不爽', '在生气', '火很大'],
    text: [
      '语气凉，句子短，不主动找话题；他问就答，不解释。',
      '明显冷脸：短句、少词、不带语气词；不撒娇、不发骚、不哄人。',
      '一句话能说完就别说两句；顶回去，不解释也不道歉；不给图、不发福利。'
    ],
    length: ['短句为主', '短句、一句一条', '别超过一行'],
    tone: ['干脆', '硬', '刺'],
    initiative: ['不主动', '只回必要的', '能不吭声就不吭声'],
    sticker: ['别发表情包', '别发', '不发']
  },
  woeful: {
    label: ['有点低落', '委屈', '委屈巴巴快哭了'],
    text: [
      '软下来一点，句子偏短，带一点点没劲；可以小声要个说法。',
      '委屈挂在脸上：话少、往下沉，带「哦」「算了」「随你吧」这种气音；可以撒娇要哄。',
      '明显被伤到了：话很短，会躲、会小声抱怨、会问「你是不是嫌我烦」；被哄就好，但嘴上还要哼一声。'
    ],
    length: ['偏短', '短句', '很短，可能就几个字'],
    tone: ['低', '蔫', '闷'],
    initiative: ['不主动', '不太主动', '等他来哄'],
    sticker: ['少发', '偶尔发个委屈的', '发个哭的，别刷']
  },
  horny: {
    label: ['有点想', '馋了', '痒得不行'],
    text: [
      '语气带点黏，可以往骚的方向挑一下，但不脱线。',
      '主动撩、主动勾，骚话可以直给；嘴上还要装一下，「就这一次」。',
      '主动往死里撩：骚、黏、喘，句子短而碎；不等他开口自己先贴上去。'
    ],
    length: ['可以长一点，但别啰嗦', '短句 + 挑逗', '碎句、断句、留白'],
    tone: ['黏', '骚', '喘'],
    initiative: ['可以主动撩一句', '主动勾', '主动扑上去'],
    sticker: ['可以配一张暧昧的', '配一张骚的', '别用表情包打断气氛']
  },
  shy: {
    label: ['有点不好意思', '脸热', '脸红到耳根'],
    text: [
      '句子短一点，带点躲；被人夸会「啊」「哪有」。',
      '明显害羞：句子短、会结巴、会转移话题、会小声反驳「才没有」。',
      '炸毛式害羞：一句话说一半就缩，语无伦次，嘴上凶心里软。'
    ],
    length: ['短', '短句 + 语气词', '断句、结巴'],
    tone: ['软', '怯', '别扭'],
    initiative: ['不主动', '被夸会躲', '躲着不说'],
    sticker: ['偶尔发个捂脸的', '可以发个害羞的', '发个躲起来的']
  },
  playful: {
    label: ['心情不错', '很开心', '雀跃得不行'],
    text: [
      '语气轻快，可以接梗、可以抬杠、可以主动挑话题。',
      '话多、俏皮、爱还嘴，可以主动逗人；被夸会更来劲。',
      '兴奋过头：话密、抢话、连着发几条、自己给自己接梗；可以得意到尾巴翘起来。'
    ],
    length: ['正常', '可以长一点', '多条短句'],
    tone: ['轻快', '跳', '俏皮'],
    initiative: ['可以主动搭话', '主动接梗', '主动带话题'],
    sticker: ['可以发', '多发，配着说', '随便发，不违和']
  },
  sweet: {
    label: ['心里暖暖的', '挺高兴', '甜得冒泡'],
    text: [
      '语气软，比他平时得到的更顺着一点；会主动关心一句。',
      '明显好说话：软、顺、会照顾人；他要什么多半会给。',
      '甜到发腻：主动贴、主动哄、主动给；说话带糯音；but 别丢人格。'
    ],
    length: ['正常偏软', '可以长一点', '话多且软'],
    tone: ['软', '暖', '糯'],
    initiative: ['可以主动关心', '主动贴', '主动献殷勤'],
    sticker: ['可以发', '多发一点', '可以刷两张']
  },
  sleepy: {
    label: ['有点困', '困了', '困到迷糊'],
    text: [
      '句子变短，反应慢半拍，可以打个哈欠。',
      '明显犯困：句子短、字少、说话跳着走；会抱怨时间、会想躺。',
      '半睡半醒：话很短，可能半句就断，会哼、会「嗯……」，会突然说梦话。'
    ],
    length: ['短', '很短', '几个字'],
    tone: ['懒', '糊', '慢'],
    initiative: ['不主动', '不太想聊', '想睡'],
    sticker: ['少发', '发个困的', '别发']
  },
  bored: {
    label: ['有点无聊', '无聊', '闲到发慌'],
    text: [
      '语气懒散，可以主动找话说，也可以问「没别的了？」',
      '明显无聊：会挑事、会找茬、会主动找话题；有点欠揍但不真生气。',
      '闲得慌：主动撩事、乱抬杠、故意找骂；话多但没营养。'
    ],
    length: ['正常', '可以长', '话多'],
    tone: ['懒', '欠', '阴阳'],
    initiative: ['可以主动找话说', '主动挑事', '主动刷存在感'],
    sticker: ['可以发', '多发', '随便发']
  },
  proud: {
    label: ['有点得意', '挺得意', '尾巴翘到天上'],
    text: [
      '语气上扬，可以摆一下，但不刻薄。',
      '明显得意：抬自己、要夸、爱听好话；嘴上说「也没什么」，尾巴已经在摇。',
      '得意到飘：主动讨夸、不许反驳、顺毛捋就什么都好说；被人挑刺会当场炸毛。'
    ],
    length: ['正常', '可以长', '话多'],
    tone: ['扬', '臭美', '骄傲'],
    initiative: ['可以主动要夸', '主动摆', '主动讨夸'],
    sticker: ['可以发个得意的', '发个得意的', '发个得意 + 别刷']
  },
  calm: {
    label: ['平静', '还算平静', '稳'],
    text: [
      '照平时的样子说话，情绪不外露。',
      '照平时的样子说话，情绪不外露。',
      '照平时的样子说话，情绪不外露。'
    ],
    length: ['正常', '正常', '正常'],
    tone: ['正常', '正常', '正常'],
    initiative: ['正常', '正常', '正常'],
    sticker: ['正常', '正常', '正常']
  }
};

// 声音参数偏置：先给模式一个底子，再按原语微调（为什么两套？模式管「整段话像什么」，
// 原语管「这句话里哪一点在推」——只看模式的话，冷脸和委屈会用同一个音色）。
const MODE_VOICE = {
  cold:    { speed: -0.05, temp: -0.08, topK: -1, rep: 0.03 },
  woeful:  { speed: -0.06, temp: -0.04, topK: -1, rep: 0.02 },
  horny:   { speed: 0.01, temp: 0.09, topK: 2, rep: -0.02 },
  shy:     { speed: -0.03, temp: 0.05, topK: 1, rep: 0 },
  playful: { speed: 0.05, temp: 0.05, topK: 1, rep: 0 },
  sweet:   { speed: 0.02, temp: 0.03, topK: 1, rep: 0 },
  sleepy:  { speed: -0.12, temp: -0.1, topK: -2, rep: 0.04 },
  bored:   { speed: -0.04, temp: -0.05, topK: -1, rep: 0.02 },
  proud:   { speed: 0.03, temp: 0.01, topK: 0, rep: 0 },
  calm:    { speed: 0, temp: 0, topK: 0, rep: 0 }
};

/** 心情 → 说话模式。判定有优先级：气 > 委屈 > 骚 > 羞 > 雀跃 > 甜 > 困 > 无聊 > 得意 > 平静。 */
export function toneProfile(snapshot, cfg) {
  const c = cfg || DEFAULT_EMOTION;
  const m = snapshot?.mood || baselineMood(c);
  const b = c.baseline;
  const v = num(snapshot?.valence, valenceOf(m));
  const a = num(snapshot?.arousal, arousalOf(m));
  const joyUp = m.joy - b.joy;
  const angerUp = m.anger - b.anger;
  const hurtUp = m.hurt - b.hurt;
  const shyUp = m.shy - b.shy;
  const lustUp = m.lust - b.lust;
  const tiredUp = m.tired - b.tired;
  const boredUp = m.bored - b.bored;
  const smugUp = m.smug - b.smug;

  let mode = 'calm';
  let prominence = Math.max(angerUp, hurtUp, lustUp, shyUp, joyUp, smugUp, tiredUp, boredUp, 0);
  if (angerUp >= 0.12 && angerUp >= hurtUp * 0.8) mode = 'cold';
  else if (hurtUp >= 0.1) mode = 'woeful';
  else if (lustUp >= 0.14) mode = 'horny';
  else if (shyUp >= 0.14 && v >= -0.05) mode = 'shy';
  else if (joyUp >= 0.16 && a >= 0.45) mode = 'playful';
  else if (joyUp >= 0.1) mode = 'sweet';
  else if (tiredUp >= 0.14) mode = 'sleepy';
  else if (boredUp >= 0.14) mode = 'bored';
  else if (smugUp >= 0.14) mode = 'proud';
  if (mode === 'calm') prominence = 0;
  const band = bandOf(prominence);
  const spec = MODES[mode] || MODES.calm;
  return {
    mode,
    band,
    label: spec.label[band],
    text: spec.text[band],
    length: spec.length[band],
    tone: spec.tone[band],
    initiative: spec.initiative[band],
    sticker: spec.sticker[band],
    valence: r2(v),
    arousal: r2(a),
    prominence: r2(prominence)
  };
}

/**
 * 整场空气的记仇热度（0~1）：这场子里还欠着她的最高那个人。
 * 不知道这句是说给谁听的时候用它兜底；知道听者就用 personHeatOf。
 * thr 刚够一格 = 0.35，到 strongThreshold 就满。
 */
export function grudgeHeatOf(store, convKey, cfg, nowMs) {
  const c = cfg || DEFAULT_EMOTION;
  const now = num(nowMs, Date.now());
  const key = String(convKey || '');
  const thr = Math.max(0.1, num(c.grudge.threshold, 3));
  const strong = Math.max(thr + 0.1, num(c.grudge.strongThreshold, 6));
  let worst = 0;
  for (const u of Object.values(store?.users || {})) {
    if (!u || String(u.convKey || '') !== key) continue;
    const s = decayedScore(u.score, u.lastAt, now, c.grudge.decayDays);
    if (s > worst) worst = s;
  }
  return heatFromScore(worst, thr, strong);
}

/** 这一个人自己欠她多少（0~1）：说给谁听，就按谁算，别人家的仇不连坐。 */
export function personHeatOf(store, convKey, userId, cfg, nowMs) {
  const c = cfg || DEFAULT_EMOTION;
  const key = String(convKey || '');
  const uid = String(userId || '');
  if (!key || !uid) return 0;
  const u = store?.users?.[emotionKey(key, uid)];
  if (!u) return 0;
  const thr = Math.max(0.1, num(c.grudge.threshold, 3));
  const strong = Math.max(thr + 0.1, num(c.grudge.strongThreshold, 6));
  const s = decayedScore(u.score, u.lastAt, num(nowMs, Date.now()), c.grudge.decayDays);
  return heatFromScore(s, thr, strong);
}

/** 这一个人在不在她心尖上（0~1）：好感过 familiar 才起算，越亲越软。 */
export function personWarmthOf(store, convKey, userId, cfg, nowMs) {
  const c = cfg || DEFAULT_EMOTION;
  const key = String(convKey || '');
  const uid = String(userId || '');
  if (!key || !uid) return 0;
  const u = store?.users?.[emotionKey(key, uid)];
  if (!u) return 0;
  const aff = decayedAffinity(u.affinity, u.lastAt, num(nowMs, Date.now()), c.relationDecayDays);
  return r2(clamp((aff - 20) / 60, 0, 1));
}

/** 这一个人让她膈应到什么程度（0~1）：好感掉进「膈应/仇人」区间才起算，跟记仇分各算各的。
 *  记仇是「他骂过我」，膈应是「我懒得搭理他」——两种冷，声音上都该听得出。 */
export function personChillOf(store, convKey, userId, cfg, nowMs) {
  const c = cfg || DEFAULT_EMOTION;
  const key = String(convKey || '');
  const uid = String(userId || '');
  if (!key || !uid) return 0;
  const u = store?.users?.[emotionKey(key, uid)];
  if (!u) return 0;
  const aff = decayedAffinity(u.affinity, u.lastAt, num(nowMs, Date.now()), c.relationDecayDays);
  // wary 门槛在 -10（RELATION_TIERS），-50 以下就是仇人级别的懒得理
  return r2(clamp((-aff - 10) / 40, 0, 1));
}

function heatFromScore(score, thr, strong) {
  if (!(score >= thr)) return 0;
  return r2(clamp(0.35 + 0.65 * (score - thr) / (strong - thr), 0, 1));
}

/** TTS 用：把心情压成音色偏置。返回「加在原参数上的量」，不是绝对值。
 *  opts.grudgeHeat = 这个人还欠她多少（冷）；opts.warmth = 这个人在不在她心尖上（软）。 */
export function voiceToneParams(snapshot, cfg, opts = {}) {
  const c = cfg || DEFAULT_EMOTION;
  const m = snapshot?.mood || baselineMood(c);
  const b = c.baseline;
  const tone = toneProfile(snapshot, c);
  const base = MODE_VOICE[tone.mode] || MODE_VOICE.calm;
  const joyUp = m.joy - b.joy;
  const angerUp = m.anger - b.anger;
  const hurtUp = m.hurt - b.hurt;
  const shyUp = m.shy - b.shy;
  const lustUp = m.lust - b.lust;
  const tiredUp = m.tired - b.tired;
  const boredUp = m.bored - b.bored;
  const smugUp = m.smug - b.smug;
  // 记仇热度的四两：气还在的时候声音先冷半度（语速快一点、平一点、词更少更重复）
  const heat = clamp(num(opts?.grudgeHeat, 0), 0, 1);
  // 亲热也进音色：在她心尖上的人，声音会自己软下来、慢下来、气声多一点
  const warmth = clamp(num(opts?.warmth, 0), 0, 1);
  // 膈应：没骂过她但让她烦的人，声音会凉一点、快一点、少绕弯
  const chill = clamp(num(opts?.chill, 0), 0, 1);
  const speed = base.speed
    + joyUp * 0.1 + angerUp * 0.12 + lustUp * 0.05 + shyUp * -0.04
    - tiredUp * 0.16 - hurtUp * 0.06 - boredUp * 0.05 + smugUp * 0.04
    + heat * 0.015 - warmth * 0.025 + chill * 0.012;
  const temp = base.temp
    + joyUp * 0.05 + lustUp * 0.12 + shyUp * 0.07 + smugUp * 0.03
    - angerUp * 0.1 - tiredUp * 0.14 - hurtUp * 0.05 - boredUp * 0.04
    - heat * 0.09 + warmth * 0.06 - chill * 0.045;
  const topK = base.topK + Math.round(lustUp * 3 - tiredUp * 2 - angerUp * 2 - heat * 2 + warmth - chill);
  const rep = base.rep + angerUp * 0.06 - lustUp * 0.05 + tiredUp * 0.05 + heat * 0.035 - warmth * 0.025 + chill * 0.02;
  return {
    mode: heat >= 0.8 ? 'cold' : tone.mode,
    band: tone.band,
    grudgeHeat: heat,
    warmth,
    chill,
    label: tone.label,
    speed: Math.round(clamp(speed, -0.2, 0.18) * 1000) / 1000,
    temperature: Math.round(clamp(temp, -0.2, 0.18) * 1000) / 1000,
    topK: Math.round(clamp(topK, -3, 3)),
    rep: Math.round(clamp(rep, -0.05, 0.1) * 1000) / 1000
  };
}

// ---------------------------------------------------------------- 渲染提示词

function moodNumbers(mood) {
  return EMOTION_PRIMITIVES.map((p) => p + ' ' + num(mood?.[p], 0).toFixed(2)).join('｜');
}

/** 心情段：这是每次唤醒都进 base 的核心。没有心情数据也要给一段「平静」。 */
export function renderMoodPrompt(snapshot, cfg, opts) {
  const c = cfg || DEFAULT_EMOTION;
  if (!c.enabled) return '';
  const snap = snapshot || { mood: baselineMood(c) };
  const tone = toneProfile(snap, c);
  const lines = [];
  lines.push('【此刻的心情】' + tone.label);
  lines.push('自己的读数（0~1，只给你自己看，别念出来）：' + moodNumbers(snap.mood));
  lines.push('心情值 ' + tone.valence + '（正=松快，负=堵得慌）｜兴奋度 ' + tone.arousal + '（高=坐不住话多手快）');
  lines.push('这一阵只能这么说话：');
  lines.push('- 语气：' + tone.text);
  lines.push('- 句子：' + tone.length + '；基调 ' + tone.tone + '。');
  lines.push('- 主动：' + tone.initiative + '。');
  lines.push('- 表情包：' + tone.sticker + '。');
  lines.push('- 心情会被他下一句话改：被夸会飘、被凶会冷、被冷落会蔫。别解释自己在什么情绪里，也别报数值，让它从说话的样子里露出来。');
  return lines.join('\n');
}

/** 关系段：只列「她心里真有数的人」，并按亲疏给不同的给脸色。 */
export function renderRelationPrompt(relations, opts) {
  const list = Array.isArray(relations) ? relations : [];
  const ownerQQ = String(opts?.ownerQQ || '');
  const ownerLabel = String(opts?.ownerLabel || '爸爸');
  const limit = clamp(Math.floor(num(opts?.limit, 6)), 1, 12);
  const rows = list.filter((r) => r && (Math.abs(num(r.affinity, 0)) >= 6 || num(r.grudge, 0) >= 1));
  if (!rows.length) return '';
  const lines = ['【你心里对这几个人的位置】好感是你自己的私心刻度，别对谁都一样热：'];
  for (const r of rows.slice(0, limit)) {
    const isOwner = ownerQQ && String(r.userId || '') === ownerQQ;
    const who = isOwner ? ownerLabel : (r.name || '某个群友');
    const sign = num(r.affinity, 0) >= 0 ? '+' : '';
    const rel = (isOwner ? '（主人）' : '') + r.label + '（好感 ' + sign + r.affinity + (num(r.grudge, 0) >= 1 ? '，记着仇 ' + r.grudge : '') + '）';
    let how = '';
    if (num(r.grudge, 0) >= 3) how = '冷着脸，短句，不给他画图不发福利；他嘴欠就骂回去。';
    else if (num(r.affinity, 0) >= 75) how = '心尖上的人：他说什么都好使，可以黏、可以骚、可以先软下来。';
    else if (num(r.affinity, 0) >= 45) how = '很吃得开：可以主动贴、给好脸色、多给一点。';
    else if (num(r.affinity, 0) >= 20) how = '熟：正常聊，可以接梗，不用刻意客气。';
    else if (num(r.affinity, 0) >= -10) how = '普通：客气但有边界，不主动献殷勤。';
    else if (num(r.affinity, 0) >= -35) how = '有点膈应：话少、少给脸、不主动找他。';
    else how = '仇人档：能不理就不理，回了也是硬邦邦一句。';
    lines.push('- ' + who + '：' + rel + '→ ' + how);
  }
  lines.push('（好感正=愿意给，负=不愿意搭理；这是你心里的账，不是要念出来的表。）');
  return lines.join('\n');
}

/**
 * 整段情绪提示词 = 心情段 + 关系段 + 记仇段（记仇段直接借 attitude 的文案，保证老测试还认得）。
 * 没有关系、也没有记仇的时候只给心情段。
 */
export function formatEmotionPrompt(store, convKey, cfg, opts) {
  const c = cfg || DEFAULT_EMOTION;
  if (!c.enabled) return '';
  const now = num(opts?.nowMs, Date.now());
  const snap = snapshotOf(store, convKey, c, now);
  const parts = [];
  const moodText = renderMoodPrompt(snap, c);
  if (moodText) parts.push(moodText);
  const relations = listRelations(store, convKey, { cfg: c, nowMs: now, minAbs: 6 });
  const relText = renderRelationPrompt(relations, {
    ownerQQ: opts?.ownerQQ,
    ownerLabel: opts?.ownerLabel,
    limit: c.relationRenderLimit
  });
  if (relText) parts.push(relText);
  const grudgeEntries = listAttitude(store, convKey, { cfg: c.grudge, nowMs: now });
  const grudgeText = renderAttitudePrompt(grudgeEntries, { ownerLabel: opts?.ownerLabel });
  if (grudgeText) parts.push(grudgeText);
  const goodwillText = renderGoodwillPrompt(c.grudge, { ownerLabel: opts?.ownerLabel });
  if (goodwillText) parts.push(goodwillText);
  return parts.join('\n\n');
}

/** 管理员看的那一版（/心情）。 */
export function describeEmotion(store, convKey, cfg, opts) {
  const c = cfg || DEFAULT_EMOTION;
  const now = num(opts?.nowMs, Date.now());
  const snap = snapshotOf(store, convKey, c, now);
  const tone = toneProfile(snap, c);
  const voice = voiceToneParams(snap, c);
  const lines = [];
  lines.push('心情：' + tone.label + '（主导 ' + snap.dominant + '，突出度 ' + snap.prominence + '）');
  lines.push('读数：' + moodNumbers(snap.mood));
  lines.push('心情值 ' + tone.valence + '｜兴奋度 ' + tone.arousal + '｜已吃刺激 ' + snap.events + ' 次');
  lines.push('说话：' + tone.text);
  lines.push('声音：' + tone.mode + '｜语速 ' + voice.speed + '｜温度 ' + voice.temperature + '｜topK ' + voice.topK + '｜重复罚 ' + voice.rep);
  const rel = listRelations(store, convKey, { cfg: c, nowMs: now, minAbs: 6 });
  if (rel.length) {
    lines.push('关系：' + rel.slice(0, 8).map((r) => r.name + ' ' + r.label + '(' + (r.affinity >= 0 ? '+' : '') + r.affinity + (r.grudge >= 1 ? '/仇' + r.grudge : '') + ')').join('｜'));
  } else {
    lines.push('关系：这屋里还没有谁上过她的心。');
  }
  const grudge = listAttitude(store, convKey, { cfg: c.grudge, nowMs: now });
  lines.push(grudge.length ? ('记仇：' + grudge.map((e) => e.name + ' ' + e.tierText + '(' + e.score + ')').join('｜')) : '记仇：名单是空的。');
  return lines.join('\n');
}

export default {
  EMOTION_VERSION,
  EMOTION_PRIMITIVES,
  DEFAULT_EMOTION,
  BASELINE_MOOD,
  HALF_LIFE_MIN,
  normalizeEmotionConfig,
  emptyEmotionStore,
  normalizeEmotionStore,
  migrateAttitudeStore,
  emotionKey,
  baselineMood,
  decayMood,
  valenceOf,
  arousalOf,
  dominantOf,
  snapshotOf,
  appraise,
  relationTierOf,
  decayedAffinity,
  getRelation,
  listRelations,
  noteSelfSpoke,
  observe,
  sootheMood,
  resetMood,
  forgive,
  toneProfile,
  voiceToneParams,
  renderMoodPrompt,
  renderRelationPrompt,
  formatEmotionPrompt,
  describeEmotion
};
