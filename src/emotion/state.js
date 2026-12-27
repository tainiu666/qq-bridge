import { normalizeGrowth } from './adapt.js';
import { normalizeNuance } from './nuance.js';
import { normalizeTraits } from './personality.js';
import { normalizeEpisodes } from './episodes.js';
import { normalizeRepair } from './repair.js';
import { normalizeTrend } from './history.js';
import { EVENT_TABLE } from './events.js';
import { normalizeAttitude } from '../attitude.js';
import { normalizeBond } from './bonds.js';
export const EMOTION_VERSION = 3;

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
  mode: 'v3', v31: true, v32:true, traits: Object.freeze(normalizeTraits()),
  enabled: true,
  // 私聊范围：'fixed'=保持现行（心情固定满值、不记事件）；'full'=私聊也走事件记账与正常衰减。
  privateScope: 'fixed',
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
  // 她说完没人接：至少隔这么久才算冷落，同一会话这么久内最多记一次
  //（群里接话本来就错开几分钟；原来每条后续消息都记一次，一天下来能把 hurt/bored 顶到 1）
  ignoredGraceMin: 4,
  ignoredCooldownMin: 30,
  // 深夜影响按时间间隔限流（分钟），而不是按消息条数；默认一个后半夜只吃一次
  lateNightCooldownMin: 180,
  // 关系好感向 0 回落的半衰期（天）。记仇分另有 decayDays，走 attitude 的配置。
  relationDecayDays: 21,
  // 【2026-11-25 主人要求】好感正负不对称：涨得慢、扣得狠，并且每人每天正向有封顶。
  // 想更慢就把 relGainScale 调小（0.45 → 0.3），想扣更狠把 relLossScale 调大（1.9 → 2.5）。
  relGainScale: 0.45,
  relLossScale: 1.9,
  dailyGainCap: 4,
  guestPositiveScale: 0.5,
  // 提示词里最多列几个人
  relationRenderLimit: 6,
  // 会话上限（群多的机器别把 json 撑爆）
  maxConvs: 240,
  halfLife: HALF_LIFE_MIN,
  baseline: BASELINE_MOOD
});

// 【私聊 2026-11-25 主人要求】默认 private: 会话不记事件、心情固定返回 PRIVATE_FULL_MOOD；
// privateScope='full' 时改为正常事件记账与衰减（默认行为不变）。
const SKIP_PRIVATE_EMOTION = true;

// 但主人随后要求「私聊的情绪顶满」：私聊不记事件、也不衰减，固定返回这套满值。
// 想改档就改这里（例如把 lust 压低一点会更黏、不那么燥）。
const PRIVATE_FULL_MOOD = Object.freeze({
  joy: 1, anger: 0.02, hurt: 0.01, shy: 0.62, lust: 0.88, tired: 0.05, bored: 0.02, smug: 0.45
});

function isPrivateConv(convKey, cfg) {
  if (!SKIP_PRIVATE_EMOTION) return false;
  if (!String(convKey || '').startsWith('private:')) return false;
  return cfg?.privateScope !== 'full';
}

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** 本机时区的「今天」键，用于每日好感增量封顶。 */
function dayKeyOf(ms) {
  const d = new Date(num(ms, Date.now()));
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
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

/** 记仇分自己的衰减钟；老记录没有 scoreAt 时回落到 lastAt。 */
function scoreAtOf(entry) {
  return num(entry?.scoreAt, num(entry?.lastAt, 0));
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
    v31: r.v31 !== false, v32:r.v32 !== false, traits: normalizeTraits(r.traits),
    mode: ['legacy', 'shadow'].includes(r.mode) ? r.mode : 'v3',
    enabled: r.enabled !== false,
    privateScope: r.privateScope === 'full' ? 'full' : 'fixed',
    gain: clamp(num(r.gain, DEFAULT_EMOTION.gain), 0.2, 3),
    ownerWeight: clamp(num(r.ownerWeight, DEFAULT_EMOTION.ownerWeight), 0.2, 3),
    familiarWeight: clamp(num(r.familiarWeight, DEFAULT_EMOTION.familiarWeight), 0.2, 3),
    strangerWeight: clamp(num(r.strangerWeight, DEFAULT_EMOTION.strangerWeight), 0.2, 3),
    fatigueWindowMin: clamp(num(r.fatigueWindowMin, DEFAULT_EMOTION.fatigueWindowMin), 0, 720),
    fatigueStrength: clamp(num(r.fatigueStrength, DEFAULT_EMOTION.fatigueStrength), 0, 0.9),
    maxMessageDelta: clamp(num(r.maxMessageDelta, DEFAULT_EMOTION.maxMessageDelta), 0.1, 2),
    silenceMinutes: clamp(num(r.silenceMinutes, DEFAULT_EMOTION.silenceMinutes), 5, 1440),
    ignoredGraceMin: clamp(num(r.ignoredGraceMin, DEFAULT_EMOTION.ignoredGraceMin), 0, 240),
    ignoredCooldownMin: clamp(num(r.ignoredCooldownMin, DEFAULT_EMOTION.ignoredCooldownMin), 0, 1440),
    lateNightCooldownMin: clamp(num(r.lateNightCooldownMin, DEFAULT_EMOTION.lateNightCooldownMin), 0, 1440),
    relationDecayDays: clamp(num(r.relationDecayDays, DEFAULT_EMOTION.relationDecayDays), 1, 365),
    // 好感正负不对称 + 每人每天正向封顶（2026-11-25）：涨得慢、扣得狠。
    relGainScale: clamp(num(r.relGainScale, DEFAULT_EMOTION.relGainScale), 0.05, 3),
    relLossScale: clamp(num(r.relLossScale, DEFAULT_EMOTION.relLossScale), 0.5, 6),
    guestPositiveScale: clamp(num(r.guestPositiveScale, DEFAULT_EMOTION.guestPositiveScale), 0.05, 1),
    dailyGainCap: clamp(num(r.dailyGainCap, DEFAULT_EMOTION.dailyGainCap), 1, 100),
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

/**
 * 读档时恢复计分窗口：新存档直接吃 fatigue 的两张表；
 * 老存档（只有 lastEvents）用它冷启动，升级那一刻的疲劳不被清零。
 */
function restoreFatigueWindow(rawConv, lastEvents) {
  const f = (rawConv && typeof rawConv === 'object' && rawConv.fatigue && typeof rawConv.fatigue === 'object')
    ? rawConv.fatigue
    : null;
  let fatigue;
  if (f && (f.ev || f.tx)) {
    fatigue = {
      ev: capFatigueTable(normalizeFatigueTable(f.ev, FATIGUE_MAX_PER_KEY), FATIGUE_MAX_KEYS),
      tx: capFatigueTable(normalizeFatigueTable(f.tx, FATIGUE_MAX_PER_KEY), FATIGUE_MAX_KEYS)
    };
  } else {
    fatigue = seedFatigueFromEvents(lastEvents);
  }
  // 参照点取这份存档里最新的时间，不取本机当前时间：读档结果可重放，也不会被时区/时钟跳变带偏。
  let ref = 0;
  for (const e of Array.isArray(lastEvents) ? lastEvents : []) ref = Math.max(ref, num(e.at, 0));
  ref = Math.max(ref, num(rawConv?.moodAt, 0), num(rawConv?.lastMessageAt, 0));
  for (const table of [fatigue.ev, fatigue.tx]) {
    for (const key of Object.keys(table)) {
      const ts = table[key];
      ref = Math.max(ref, ts[ts.length - 1] || 0);
    }
  }
  if (ref > 0) pruneFatigueWindow(fatigue, ref, FATIGUE_KEEP_MIN);
  return fatigue;
}

export const BOND_CAPS=Object.freeze({trust:3,familiarity:5,intimacy:2,respect:3,comfort:3});

export function normalizeEmotionStore(raw) {
  if (!raw || typeof raw !== 'object') return emptyEmotionStore();
  const convs = {};
  const rawConvs = (raw.convs && typeof raw.convs === 'object') ? raw.convs : {};
  for (const [key, c] of Object.entries(rawConvs)) {
    if (!c || typeof c !== 'object') continue;
    const mood = {};
    for (const p of EMOTION_PRIMITIVES) mood[p] = clamp01(num(c?.mood?.[p], BASELINE_MOOD[p]));
    const lastEvents = Array.isArray(c.lastEvents)
      ? c.lastEvents.filter((e) => e && typeof e === 'object').slice(-8).map((e) => ({
          id: String(e.id || ''),
          at: num(e.at, 0),
          w: r2(num(e.w, 1)),
          uid: String(e.uid || ''),
          textHash: String(e.textHash || '').slice(0, 24)
        }))
      : [];
    convs[key] = {
      mood,
      ...(Number.isFinite(c.reaction?.at) ? {reaction:{ at:c.reaction.at,
        mood:Object.fromEntries(EMOTION_PRIMITIVES.map(p => [p,clamp(num(c.reaction.mood?.[p],0),-1,1)]))
      }} : {}),
      ...(Number.isFinite(c.manual?.at) ? {manual:{at:c.manual.at,
        mood:Object.fromEntries(EMOTION_PRIMITIVES.filter(p=>Number.isFinite(c.manual.mood?.[p])).map(p=>[p,clamp01(c.manual.mood[p])]))}} : {}),
      history: normalizeTrend(c.history, c.moodAt || Date.now()),
      ...(c.traits ? {traits:{...normalizeTraits(c.traits),updatedAt:num(c.traits.updatedAt,0)}} : {}),
      ...(Array.isArray(c.seen) ? {seen:c.seen.filter(s=>typeof s==='string' && s.length<=80).slice(-160)} : {}),
      moodAt: num(c.moodAt, 0),
      lastMessageAt: num(c.lastMessageAt, 0),
      lastIncomingAt: num(c.lastIncomingAt, 0),
      lastSelfAt: num(c.lastSelfAt, 0),
      ignoredCountedAt: num(c.ignoredCountedAt, 0),
      lastIgnoredAt: num(c.lastIgnoredAt, 0),
      lastLateNightAt: num(c.lastLateNightAt, 0),
      events: Math.max(0, Math.floor(num(c.events, 0))),
      lastEvents,
      fatigue: restoreFatigueWindow(c, lastEvents)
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
      ...(Number.isFinite(u.concern?.at) && ['sad','angry','lonely','tired','happy','vent','anxious'].includes(u.concern.empathy)
        ? {concern:{at:u.concern.at, directed:u.concern.directed === true, empathy:u.concern.empathy, messageId:String(u.concern.messageId ?? '').slice(0,80)}} : {}),
      ...(/^\d{4}-\d{2}-\d{2}$/.test(u.bondBudget?.day) ? {bondBudget:{
        day:u.bondBudget.day,...Object.fromEntries(Object.entries(BOND_CAPS).map(([k,max])=>
          [k,clamp(num(u.bondBudget[k],0),0,max)]))
      }} : {}),
      ...(u.mediaLimits ? {mediaLimits:Object.fromEntries(['art','voice','sing','sticker'].filter(k=>u.mediaLimits[k]===true).map(k=>[k,true]))} : {}),
      ...(u.growth ? {growth:normalizeGrowth(u.growth,u.growth.updatedAt || u.lastAt)} : {}),
      ...(u.nuance ? {nuance:normalizeNuance(u.nuance,u.nuance.at || u.lastAt)} : {}),
      ...(u.episodes ? {episodes:normalizeEpisodes(u.episodes, Math.max(num(u.episodes.updatedAt,0),num(u.lastAt,0)) || Date.now())} : {}),
      ...(u.repair ? {repair:normalizeRepair(u.repair, u.lastAt || Date.now())} : {}),
      ...(u.history ? {history:normalizeTrend(u.history, Math.max(u.lastAt||0,u.scoreAt||0,Array.isArray(u.history) ? u.history.at(-1)?.at||0 : 0))} : {}),
      ...(Number.isFinite(u.personal?.at) ? {personal:{at:u.personal.at,
        mood:Object.fromEntries(EMOTION_PRIMITIVES.map(p=>[p,clamp01(num(u.personal.mood?.[p],BASELINE_MOOD[p]))])),
        ...(Number.isFinite(u.personal.reaction?.at) ? {reaction:{at:u.personal.reaction.at,
          mood:Object.fromEntries(EMOTION_PRIMITIVES.map(p=>[p,clamp(num(u.personal.reaction.mood?.[p],0),-1,1)]))}} : {})}} : {}),
      ...(u.bond ? { bond: normalizeBond(u.bond, num(u.bond.updatedAt, u.lastAt)) } : {}),
      affinity: clamp(num(u.affinity, 0), -100, 100),
      score: clamp(num(u.score, 0),0,50),
      // 记仇衰减钟和好感衰减钟分开：只涨好感不能给旧仇续命。
      // 老记录没有 scoreAt 时一律回落到 lastAt（不要求磁盘迁移）。
      scoreAt: num(u.scoreAt, num(u.lastAt, 0)),
      strikes: Array.isArray(u.strikes) ? u.strikes.filter((s) => s && typeof s === 'object').slice(-12) : [],
      firstAt: num(u.firstAt, 0),
      lastAt: num(u.lastAt, 0),
      ...(/^\d{4}-\d{2}-\d{2}$/.test(String(u.gainDay ?? ''))
        ? { gainDay: String(u.gainDay), gainToday: clamp(num(u.gainToday, 0), 0, 100) } : {}),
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
      scoreAt: num(u.lastAt, now),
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
  // 私聊不跑情绪：不因事件起伏（observe 已短路），也不随时间衰减——固定返回顶满那套。
  const conv = store?.convs?.[convKey] || null;
  const mood = isPrivateConv(convKey, c) ? { ...PRIVATE_FULL_MOOD } : decayMood(conv?.mood, c, conv?.moodAt, now);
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

// ---- 计分窗口：和给 UI 看的 lastEvents 彻底分开 ---------------------------
// lastEvents 只留 8 条给界面/描述用，图、表情、拍一拍一多就能把窗口里的
// 两次「谢谢」挤出去，疲劳系数于是白算。所以计分单独记两张表：
//   ev: { [事件id]: [时间戳...] }            同事件连刷
//   tx: { [uid|事件id|文本hash]: [时间戳...] } 同人同文复读
// 两张表只按时间淘汰，彼此不挤占；再各加一个硬上限，兜住内存和落盘体积。
export const FATIGUE_MAX_PER_KEY = 12;
export const FATIGUE_MAX_KEYS = 48;
// 归一化（重启读档）时最多往回看一天：配置里窗口上限就是 720 分钟。
const FATIGUE_KEEP_MIN = 1440;

function emptyFatigueWindow() {
  return { ev: Object.create(null), tx: Object.create(null) };
}

function fatigueKeyOf(userId, eventId, textHash) {
  return String(userId || '') + '|' + String(eventId || '') + '|' + String(textHash || '');
}

function pickFatigueTs(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((v) => num(v, 0)).filter((v) => v > 0).sort((a, b) => a - b);
}

function normalizeFatigueTable(raw, capPerKey) {
  const out = Object.create(null);
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '');
    if (!key || key.length > 160) continue;
    const ts = pickFatigueTs(v);
    if (!ts.length) continue;
    out[key] = ts.slice(-capPerKey);
  }
  return out;
}

/** 键太多时按「最后一个时间戳」从旧到新丢，保证落盘不会无界增长。 */
function capFatigueTable(table, capKeys) {
  const keys = Object.keys(table);
  if (keys.length <= capKeys) return table;
  keys.sort((a, b) => (table[a][table[a].length - 1] || 0) - (table[b][table[b].length - 1] || 0));
  for (const k of keys.slice(0, keys.length - capKeys)) delete table[k];
  return table;
}

/** 只留窗口内的时间戳；窗口外的直接淘汰（这是唯一的过期方式）。 */
function pruneFatigueWindow(fatigue, nowMs, windowMin) {
  const lo = nowMs - Math.max(0, num(windowMin, 0)) * 60000;
  for (const table of [fatigue.ev, fatigue.tx]) {
    for (const key of Object.keys(table)) {
      const kept = (table[key] || []).filter((ts) => ts >= lo);
      if (kept.length) table[key] = kept.slice(-FATIGUE_MAX_PER_KEY);
      else delete table[key];
    }
    capFatigueTable(table, FATIGUE_MAX_KEYS);
  }
  return fatigue;
}

/** 老存档没有计分窗口时，用 UI 那 8 条事件冷启动，行为不跳变。 */
function seedFatigueFromEvents(list) {
  const fatigue = emptyFatigueWindow();
  for (const e of Array.isArray(list) ? list : []) {
    if (!e || !Object.hasOwn(EVENT_TABLE, e.id)) continue;
    const at = num(e.at, 0);
    if (at <= 0) continue;
    (fatigue.ev[e.id] = fatigue.ev[e.id] || []).push(at);
    if (e.uid && e.textHash) {
      const key = fatigueKeyOf(e.uid, e.id, e.textHash);
      (fatigue.tx[key] = fatigue.tx[key] || []).push(at);
    }
  }
  for (const table of [fatigue.ev, fatigue.tx]) {
    for (const key of Object.keys(table)) table[key] = table[key].sort((a, b) => a - b).slice(-FATIGUE_MAX_PER_KEY);
    capFatigueTable(table, FATIGUE_MAX_KEYS);
  }
  return fatigue;
}

function ensureFatigueWindow(conv) {
  const f = conv?.fatigue;
  if (f && typeof f === 'object' && f.ev && typeof f.ev === 'object' && f.tx && typeof f.tx === 'object') return f;
  const seeded = seedFatigueFromEvents(Array.isArray(conv?.lastEvents) ? conv.lastEvents : []);
  if (conv) conv.fatigue = seeded;
  return seeded;
}

function countFatigueInWindow(table, key, nowMs, windowMin) {
  const list = Array.isArray(table?.[key]) ? table[key] : null;
  if (!list || !list.length) return 0;
  const lo = nowMs - Math.max(0, num(windowMin, 0)) * 60000;
  let n = 0;
  for (const ts of list) {
    if (ts >= lo) n += 1;
  }
  return n;
}

function pushFatigueTs(table, key, ts) {
  const list = Array.isArray(table[key]) ? table[key] : [];
  list.push(ts);
  table[key] = list.length > FATIGUE_MAX_PER_KEY ? list.slice(-FATIGUE_MAX_PER_KEY) : list;
  capFatigueTable(table, FATIGUE_MAX_KEYS);
}


export { num, clamp, clamp01, r2, dayKeyOf, scoreAtOf, isPrivateConv, emptyFatigueWindow, fatigueKeyOf, ensureFatigueWindow, pruneFatigueWindow, countFatigueInWindow, pushFatigueTs };
