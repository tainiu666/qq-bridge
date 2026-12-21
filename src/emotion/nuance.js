// 夜煞 · 情绪细微层次（纯函数、无 IO、无状态）
//
// normalizeNuance(raw, at)                     -> 清洗持久化小状态
// advanceNuance(prev, opts)                    -> 推进一小步（惯性、残留、恢复、冷却、反弹、掩饰、受伤记忆）
// nuanceView(state, opts)                      -> 投影成复合情绪 / 提示词 / 表情 / 主动性 / 音色
//
// 坐标约定：mood 为 8 维 0..1；traits 为 0..100；affinity 为 -100..100；events 为 [{ id, w }]。
// 仅依赖只读事件表 events.js，不触碰真实服务、配置或状态。

import { EVENT_TABLE } from './events.js';

export const MOOD_DIMS = Object.freeze(['joy', 'anger', 'hurt', 'shy', 'lust', 'tired', 'bored', 'smug']);
export const COMPOUNDS = Object.freeze(['嘴硬', '撒娇', '小得意', '吃醋', '闹别扭', '强装镇定', '心疼', '失落', '放心', '受宠若惊']);
export const VOICE_PROFILES = Object.freeze(['', 'daily', 'sweet', 'explain']);

export const NUANCE_HOLD_MS = 2 * 60 * 1000;          // 受伤后 2 分钟内不因道歉秒开心
export const NUANCE_SWITCH_COOLDOWN_MS = 10 * 1000;   // 复合情绪切换冷却

const MINUTE = 60 * 1000;
const RESIDUE_MS = 3 * MINUTE;   // 残留（情绪余温）
const WOUND_MS = 12 * MINUTE;    // 受伤记忆
const REPAIR_MS = 3 * MINUTE;    // 修复/道歉的有效期
const RELIEF_MS = 90 * 1000;     // 放心/松口气
const MASK_MS = 60 * 1000;       // 掩饰
const REBOUND_MS = 90 * 1000;    // 反弹
const WOUND_MIN = 0.22;

const EMPATHY_KEYS = Object.freeze(['sad', 'tired', 'anxious', 'angry', 'lonely', 'happy', 'vent']);
const NEG_EMPATHY = new Set(['sad', 'tired', 'anxious', 'angry', 'lonely', 'vent']);

const EMPATHY_DESC = Object.freeze({
  sad: '很难过', tired: '很累', anxious: '很焦虑', angry: '在生气',
  lonely: '很孤单', happy: '很开心', vent: '想吐槽',
});

const EMPATHY_PROMPT = Object.freeze({
  sad: '对方现在很难过，先接住情绪、多陪一会儿，别急着讲道理。',
  tired: '对方现在很累，语气放轻，先关心他休息。',
  anxious: '对方在焦虑，先安抚，别催他。',
  angry: '对方在生气，先理解他的火，别顶嘴。',
  lonely: '对方很孤单，先陪着，别让他一个人。',
  vent: '对方想吐槽，先听着、站他这边。',
  happy: '对方很开心，跟着一起高兴，别泼冷水。',
});

const EMPATHY_DELTA = Object.freeze({
  sad: { hurt: 0.14, joy: -0.06, anger: 0.02 },
  tired: { tired: 0.08, hurt: 0.06, joy: -0.03 },
  anxious: { hurt: 0.08, anger: 0.03, joy: -0.03 },
  angry: { anger: 0.06, hurt: 0.04, joy: -0.02 },
  lonely: { hurt: 0.10, joy: -0.05, bored: 0.04 },
  happy: { joy: 0.12, shy: 0.04, smug: 0.02 },
  vent: { hurt: 0.08, anger: 0.03, joy: -0.02 },
});

const RELIEF_DELTA = Object.freeze({ joy: 0.14, anger: -0.28, hurt: -0.22, tired: -0.06, bored: -0.08, shy: 0.04 });

const EMPATHY_ALIASES = Object.freeze({
  '难过': 'sad', '伤心': 'sad', '悲伤': 'sad',
  '累': 'tired', '疲惫': 'tired', '困': 'tired',
  '焦虑': 'anxious', '紧张': 'anxious', '担心': 'anxious',
  '生气': 'angry', '愤怒': 'angry',
  '孤单': 'lonely', '孤独': 'lonely', '寂寞': 'lonely',
  '开心': 'happy', '高兴': 'happy', '快乐': 'happy',
  '吐槽': 'vent', '倾诉': 'vent', '发泄': 'vent',
});

const EVENT_ALIASES = Object.freeze({
  'relief': 'relief', '松口气': 'relief', '放心': 'relief', '释然': 'relief',
  '道歉': 'apology', '修复': 'repair', '补过': 'repair',
  '吃醋': 'envy', '被夸': 'praise', '被夸本事': 'praise_work', '被撩': 'flirt',
  '被抱被亲': 'hug', '被道谢': 'thanks', '被使唤': 'order', '被当工具人': 'tool_use',
  '被开黄腔': 'dirty_talk', '被骂': 'insult', '说话没人接': 'ignore_self', '冷场': 'silence',
  '深更半夜': 'late_night', '被拍一拍': 'poke', '收到表情包': 'sticker',
});

// 切换冷却时，更高优先级（更急）的情绪可以立即覆盖低优先级。
const LABEL_PRIORITY = Object.freeze({
  '心疼': 10, '受宠若惊': 8, '强装镇定': 7, '嘴硬': 6,
  '失落': 5, '闹别扭': 4, '吃醋': 4, '撒娇': 3, '小得意': 2, '放心': 1,
});

const STICKER = Object.freeze({
  '嘴硬': '害羞', '撒娇': '黏人', '小得意': '得意', '吃醋': '委屈', '闹别扭': '委屈',
  '强装镇定': '平静', '心疼': '关心', '失落': '委屈', '放心': '平静', '受宠若惊': '害羞',
});

const COMPOUND_PROMPT = Object.freeze({
  '嘴硬': '有点嘴硬，嘴上不承认，其实心里在意；语气别真冲。',
  '撒娇': '想撒娇黏人一点，语气软黏，可以自然讨点关注。',
  '小得意': '有点小得意，语气轻快俏皮，别吹过头。',
  '吃醋': '有点吃醋，语气带点酸，但别真闹起来。',
  '闹别扭': '有点闹别扭，话少一点、带点小情绪，但别翻脸。',
  '强装镇定': '表面强装镇定，把情绪压住，语气克制平稳，不主动露怯。',
  '心疼': '心里心疼对方，语气软一点，先顾着对方感受。',
  '失落': '有点失落，语气偏低落简短，不用强撑热情。',
  '放心': '松了口气，语气放松柔和，踏实一点。',
  '受宠若惊': '有点受宠若惊，心里发慌又有点暖，语气软、别太外放。',
});

const COMPOUND_REASON = Object.freeze({
  '嘴硬': '心里在意但嘴上不认',
  '撒娇': '亲近和黏人信号足',
  '小得意': '有点小骄傲想被看见',
  '吃醋': '在意对方、怕被忽略',
  '闹别扭': '有气或委屈还没顺过来',
  '强装镇定': '有情绪但克制着不外露',
  '心疼': '先顾着对方的感受',
  '失落': '情绪偏低、提不起劲',
  '放心': '紧张放下或关系得到修复',
  '受宠若惊': '突然被偏爱心慌又暖',
});

const COMPOUND_INITIATIVE = Object.freeze({
  '嘴硬': 0.02, '撒娇': 0.13, '小得意': 0.08, '吃醋': -0.05, '闹别扭': -0.11,
  '强装镇定': -0.07, '心疼': 0.09, '失落': -0.13, '放心': 0.03, '受宠若惊': 0.04,
});

const TRAIT_ALIASES = Object.freeze({
  resilience: ['resilience', 'recovery', 'recoveryspeed', 'toughness', 'grit', '恢复', '恢复力', '恢复速度', '韧性', '抗压'],
  sensitivity: ['sensitivity', 'sensitive', 'sens', '敏感', '敏感度', '细腻'],
  restraint: ['restraint', 'reserve', 'reserved', 'stoic', 'inhibition', 'selfcontrol', '克制', '隐忍', '自控', '忍耐', '憋着'],
  attachment: ['attachment', 'clingy', 'clinginess', 'dependence', 'dependent', '依恋', '黏人', '粘人', '依赖'],
  pride: ['pride', 'proud', 'stubborn', 'tsundere', '要强', '自尊', '嘴硬', '骄傲', '好强'],
  expressiveness: ['expressiveness', 'expressive', 'outgoing', 'openness', '表达', '外放', '坦率', '直率'],
  trust: ['trust', 'trusting', '信任', '信赖'],
  explain: ['explain', 'logical', 'logic', 'rational', '条理', '理性', '说理', '冷静理性'],
});

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}
function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
function clamp01(v) { return clamp(v, 0, 1); }
function r3(v) { return Math.round(v * 1000) / 1000; }
function zeroMood() { return { joy: 0, anger: 0, hurt: 0, shy: 0, lust: 0, tired: 0, bored: 0, smug: 0 }; }

function normKey(k) { return String(k).trim().toLowerCase().replace(/[\s_-]+/g, ''); }

function normalizeTraits(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const table = Object.create(null);
  for (const [k, v] of Object.entries(src)) table[normKey(k)] = v;
  const pick = (names, fallback) => {
    for (const name of names) {
      const key = normKey(name);
      if (!(key in table)) continue;
      const n = Number(table[key]);
      if (!Number.isFinite(n)) continue;
      return clamp01(n > 1 ? n / 100 : n);
    }
    return fallback;
  };
  const out = {};
  for (const [name, names] of Object.entries(TRAIT_ALIASES)) out[name] = pick(names, 0.5);
  return out;
}

function recoveryOf(tr, owner) {
  return clamp(0.55 + 0.75 * tr.resilience - 0.35 * tr.sensitivity + (owner ? 0.08 : 0), 0.5, 1.5);
}

function normEmpathy(v) {
  let s = String(v ?? '').trim().toLowerCase();
  if (!s) return '';
  s = EMPATHY_ALIASES[s] || s;
  return EMPATHY_KEYS.includes(s) ? s : '';
}

function normMood(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const p of MOOD_DIMS) out[p] = r3(clamp01(num(src[p], 0)));
  return out;
}

function toUnit(v) {
  if (v === true) return 1;
  if (v === false || v == null) return 0;
  if (typeof v === 'string') {
    const t = v.trim().toLowerCase();
    if (!t) return 0;
    if (['apology', 'repair', '道歉', '修复', '补过'].includes(t)) return 1;
    v = Number(t);
  }
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return clamp01(n > 1 ? n / 100 : n);
}

function parseEvents(events) {
  const sig = Object.create(null);
  const list = Array.isArray(events) ? events : [];
  for (const raw of list) {
    let id = '';
    let w = 1;
    if (typeof raw === 'string') id = raw;
    else if (raw && typeof raw === 'object') {
      id = String(raw.id ?? raw.type ?? '');
      w = num(raw.w, num(raw.weight, 1));
    } else continue;
    id = id.trim().toLowerCase();
    if (!id) continue;
    id = EVENT_ALIASES[id] || id;
    w = clamp(w, 0, 2.5);
    if (!(w > 0)) continue;
    sig[id] = (sig[id] || 0) + w;
  }
  return sig;
}

function deltaFromEvents(sig, gain) {
  const out = zeroMood();
  for (const [id, w] of Object.entries(sig)) {
    const mood = id === 'relief' ? RELIEF_DELTA : EVENT_TABLE[id]?.mood;
    if (!mood) continue;
    const scale = Math.min(w, 3) * gain;
    for (const [p, d] of Object.entries(mood)) {
      if (p in out) out[p] += d * scale;
    }
  }
  return out;
}

/**
 * 清洗持久化状态：任何脏数据都折成小型、可 JSON 序列化的固定结构。
 * @param {object|null} raw
 * @param {number} [at]
 */
export function normalizeNuance(raw, at) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const atRaw = at !== undefined ? Number(at) : Number(src.at);
  const now = Number.isFinite(atRaw) ? atRaw : (Number.isFinite(Number(src.at)) ? Number(src.at) : Date.now());
  const coreSrc = src.core && typeof src.core === 'object' ? src.core
    : (src.residue && typeof src.residue === 'object' ? src.residue
    : (src.residual && typeof src.residual === 'object' ? src.residual
    : (src.mood && typeof src.mood === 'object' ? src.mood : null)));
  const seenRaw = src.seen;
  let seen;
  if (seenRaw === true || seenRaw === 1 || seenRaw === '1') seen = 1;
  else if (seenRaw === false || seenRaw === 0 || seenRaw === '0') seen = 0;
  else seen = (raw && (coreSrc || Number.isFinite(Number(src.at)))) ? 1 : 0;
  const labelRaw = typeof src.label === 'string' ? src.label.trim() : '';
  const label = COMPOUNDS.includes(labelRaw) ? labelRaw : '';
  const wound = clamp01(num(src.wound, 0));
  const woundAtRaw = num(src.woundAt, 0);
  return {
    v: 1,
    at: now,
    seen,
    core: normMood(coreSrc),
    wound: r3(wound),
    woundAt: wound > 0 ? Math.max(0, woundAtRaw) : 0,
    repair: r3(clamp01(num(src.repair, 0))),
    mask: r3(clamp01(num(src.mask, 0))),
    rebound: r3(clamp01(num(src.rebound, 0))),
    relief: r3(clamp01(num(src.relief, 0))),
    label,
    switchedAt: Math.max(0, num(src.switchedAt, 0)),
    recovery: r3(clamp(num(src.recovery, 1), 0.5, 1.5)),
  };
}

/**
 * 推进一小步并返回新的持久化状态。
 * @param {object|null} prev
 * @param {{at?:number,mood?:object,events?:Array<{id?:string,w?:number}>,empathy?:string,affinity?:number,repair?:number|boolean,traits?:object,owner?:boolean}} opts
 */
export function advanceNuance(prev, opts = {}) {
  const at = num(opts?.at, Date.now());
  const prevAtRaw = Number(prev?.at);
  const prevAt = prev && Number.isFinite(prevAtRaw) && prevAtRaw >= 0 ? prevAtRaw : at;
  const p = normalizeNuance(prev, prevAt);
  const seen = p.seen === 1;
  const now = seen ? Math.max(p.at, at) : at; // 时间不倒退
  const dt = seen ? Math.max(0, now - p.at) : 0;
  const tr = normalizeTraits(opts?.traits);
  const owner = !!opts?.owner;
  const recovery = recoveryOf(tr, owner);
  const age = (ms) => Math.exp(-dt / (ms / recovery));

  const moodIn = opts?.mood && typeof opts.mood === 'object' ? normMood(opts.mood) : null;
  const evSig = parseEvents(opts?.events);
  const empathy = normEmpathy(opts?.empathy);
  const negEmpathy = NEG_EMPATHY.has(empathy);
  const repairIn = clamp01(Math.max(toUnit(opts?.repair), (evSig.apology || 0) * 0.8, evSig.repair || 0));
  const reliefIn = clamp01(evSig.relief || 0);

  // 目标情绪：当前 mood + 事件小脉冲 + 共情带来的短时反应
  const evDelta = deltaFromEvents(evSig, moodIn ? 0.75 : 1.9);
  const target = {};
  for (const pDim of MOOD_DIMS) {
    let v = (moodIn ? moodIn[pDim] : 0) + evDelta[pDim];
    if (empathy && EMPATHY_DELTA[empathy]) v += (EMPATHY_DELTA[empathy][pDim] || 0) * 0.6;
    target[pDim] = clamp01(v);
  }

  // 受伤记忆：受伤不是一条事件就翻篇
  let wound = clamp01(p.wound * age(WOUND_MS));
  let woundAt = p.wound > 0 ? p.woundAt : 0;
  const hurtSignal = clamp01(Math.max(moodIn ? moodIn.hurt : 0, Math.max(0, evDelta.hurt), negEmpathy ? 0.18 : 0));
  if (hurtSignal >= 0.25) {
    wound = Math.max(wound, hurtSignal);
    woundAt = now;
  }

  // 修复与放心
  let repair = clamp01(p.repair * age(REPAIR_MS));
  if (repairIn > 0) repair = Math.max(repair, repairIn);
  let freshHold = woundAt > 0 && (now - woundAt) < NUANCE_HOLD_MS;
  if (repair > 0 && wound > 0) {
    if (!freshHold) {
      wound = clamp01(wound * (1 - 0.4 * repair * (0.75 + 0.5 * tr.trust)));
    } else if (p.wound > 0) {
      wound = Math.max(wound, p.wound * 0.9); // 道歉当下只稳住，不秒清零
    }
  }
  if (wound < 0.02) { wound = 0; woundAt = 0; }
  freshHold = woundAt > 0 && (now - woundAt) < NUANCE_HOLD_MS;

  let relief = clamp01(p.relief * age(RELIEF_MS));
  if (reliefIn > 0) relief = Math.max(relief, reliefIn);
  if (repair > 0.35 && !freshHold) relief = Math.max(relief, r3(repair * 0.8));

  // 惯性 + 残留：上升跟得快，回落收得慢
  const decayCore = age(RESIDUE_MS);
  const inertia = clamp(0.3 + 0.45 * tr.sensitivity + 0.18 * tr.restraint - 0.2 * tr.resilience, 0.1, 0.85);
  const baseIntake = clamp(0.34 + 0.5 * (1 - inertia), 0.22, 0.9);
  const timeAdapt = 1 - Math.exp(-dt / (30000 / recovery));
  const intake = clamp(baseIntake + (1 - baseIntake) * timeAdapt * 0.6, baseIntake, 1);
  const core = {};
  for (const pDim of MOOD_DIMS) {
    const base = clamp01(p.core[pDim] * decayCore);
    const t = clamp01(target[pDim]);
    let k = seen ? intake : 1;
    if (t < base) k *= (0.35 + 0.25 * inertia); // 情绪惯性：收回时更慢
    core[pDim] = r3(clamp01(base + (t - base) * k));
  }

  // 掩饰：把气/委屈/羞压住；亲和事件会松动掩饰
  const tensionNew = Math.max(core.anger, core.hurt);
  const shyHide = core.shy * 0.3;
  const positiveSignal = clamp01((evSig.hug || 0) + (evSig.flirt || 0) + (evSig.praise || 0) * 0.6 + (evSig.thanks || 0) * 0.5 + repairIn * 0.8);
  const maskTarget = clamp01((
    Math.max(tensionNew, shyHide) * (0.55 + 0.5 * tr.restraint) * (1 - 0.45 * tr.expressiveness)
    + (freshHold && repair > 0.05 ? 0.25 * tr.restraint : 0)
  ) * (1 - 0.4 * positiveSignal));
  const maskRate = seen ? clamp(1 - Math.exp(-dt / (12000 / recovery)), 0.25, 1) : 1;
  const maskBase = clamp01(p.mask * age(MASK_MS));
  const mask = r3(clamp01(maskBase * (1 - maskRate) + maskTarget * maskRate));

  // 反弹：压住的情绪在松口/冷却后回弹
  let rebound = clamp01(p.rebound * age(REBOUND_MS));
  const prevTension = Math.max(p.core.anger, p.core.hurt);
  const suppressed = p.mask * prevTension;
  const released = p.mask > 0.3 && prevTension > 0.25 && (
    reliefIn > 0 || repairIn > 0 || positiveSignal > 0.05 || maskTarget < p.mask * 0.6 || tensionNew < prevTension * 0.65
  );
  if (seen && released) rebound = clamp01(rebound + 0.45 * suppressed);
  if (seen && (repairIn > 0 || reliefIn > 0) && prevTension > 0.3 && !freshHold) {
    rebound = clamp01(rebound + 0.12 * prevTension);
  }
  rebound = r3(rebound);

  const next = {
    v: 1,
    at: now,
    seen: 1,
    core,
    wound: r3(wound),
    woundAt: wound > 0 ? woundAt : 0,
    repair: r3(repair),
    mask,
    rebound,
    relief: r3(relief),
    label: p.label,
    switchedAt: p.switchedAt,
    recovery: r3(recovery),
  };

  const view = computeView(next, { ...opts, at: now });
  if (view.compound !== p.label) {
    next.label = view.compound;
    next.switchedAt = now;
  }
  return next;
}

/**
 * 把状态投影成回复要用的情绪与语气。纯函数，不修改 state。
 */
export function nuanceView(state, opts = {}) {
  const stateAt = state && Number.isFinite(Number(state.at)) ? Number(state.at) : undefined;
  const viewAt = num(opts?.at, stateAt ?? Date.now());
  const s = normalizeNuance(state, stateAt ?? viewAt);
  return computeView(s, { ...opts, at: viewAt });
}

function computeView(s, opts) {
  const viewAt = num(opts?.at, s.at);
  const age = Math.max(0, viewAt - s.at);
  const owner = !!opts?.owner;
  const tr = normalizeTraits(opts?.traits);
  const recovery = clamp(num(s.recovery, recoveryOf(tr, owner)), 0.5, 1.5);
  const decay = (ms) => Math.exp(-age / (ms / recovery));
  // 事件只解析一次
  const evSig = parseEvents(opts?.events);
  const evW = (id) => clamp(Number(evSig[id] || 0), 0, 2.5);

  const core = {};
  for (const pDim of MOOD_DIMS) core[pDim] = clamp01(s.core[pDim] * decay(RESIDUE_MS));
  const hasMood = opts?.mood && typeof opts.mood === 'object';
  const mood = hasMood ? normMood(opts.mood) : null;
  const eff = {};
  for (const pDim of MOOD_DIMS) eff[pDim] = clamp01(Math.max(core[pDim], mood ? mood[pDim] : 0));

  const evDelta = deltaFromEvents(evSig, s.seen ? 0.35 : 0.85);
  for (const pDim of MOOD_DIMS) eff[pDim] = clamp01(eff[pDim] + evDelta[pDim]);

  const empathy = normEmpathy(opts?.empathy);
  const negEmpathy = NEG_EMPATHY.has(empathy);
  if (empathy && EMPATHY_DELTA[empathy]) {
    const eg = negEmpathy ? 0.7 : 0.9;
    for (const pDim of MOOD_DIMS) eff[pDim] = clamp01(eff[pDim] + (EMPATHY_DELTA[empathy][pDim] || 0) * eg);
  }

  const repairParam = toUnit(opts?.repair);
  const repairEvent = clamp01(evW('apology') * 0.85 + evW('repair'));
  const repairStore = clamp01(s.repair * decay(REPAIR_MS));
  const repairIn = clamp01(Math.max(repairParam, repairEvent, repairStore));
  const reliefStore = clamp01(s.relief * decay(RELIEF_MS));
  const reliefEvent = evW('relief');
  const reliefIn = clamp01(Math.max(reliefEvent, reliefStore));
  const woundAged = clamp01(s.wound * decay(WOUND_MS));
  const maskAged = clamp01(s.mask * decay(MASK_MS));
  const reboundAged = clamp01(s.rebound * decay(REBOUND_MS));
  const affinity = clamp(num(opts?.affinity, 0), -100, 100);

  const holdPassed = s.woundAt > 0 && (viewAt - s.woundAt) >= NUANCE_HOLD_MS;
  let woundFresh = woundAged >= WOUND_MIN && !holdPassed;
  if (!s.seen && eff.hurt >= 0.25 && (hasMood || repairIn > 0 || evW('insult') > 0 || evW('ignore_self') > 0)) {
    woundFresh = true;
  }
  const repairHold = woundFresh && repairIn > 0.05;

  const tension = Math.max(eff.anger, eff.hurt);
  const positive = Math.max(eff.joy, eff.shy, eff.lust, eff.smug);
  const favor = clamp01(
    evW('praise') * 0.5 + evW('praise_work') * 0.35 + evW('hug') * 0.7 + evW('flirt') * 0.5
    + evW('thanks') * 0.4 + evW('poke') * 0.25 + evW('sticker') * 0.2 + evW('media') * 0.25 + repairIn * 0.6
  );

  const score = {};
  for (const c of COMPOUNDS) score[c] = 0;

  // 心疼：共情场景最高优先，其他复合不能压过对方情绪
  if (negEmpathy) score['心疼'] = 2.2 + 0.2 * clamp01(woundAged + tension);

  // 受宠若惊：突然被偏爱/受伤后收到道歉，心慌又暖
  {
    let sc = eff.shy * 0.95 + eff.joy * 0.45 + eff.lust * 0.15 + repairIn * 0.55 + woundAged * 0.35
      + tr.sensitivity * 0.2 + favor * 0.35 + (woundFresh ? reboundAged * 0.45 : 0) - eff.smug * 0.75;
    if (owner) sc -= 0.12;
    if (repairHold) sc += 0.55;
    if (repairIn > 0.25 && !woundFresh) sc -= 0.5 * repairIn; // 过了受伤 hold，修复稳定后转向放心
    if (negEmpathy) sc = 0;
    score['受宠若惊'] = Math.max(0, sc);
  }

  // 嘴硬：在意但端着；受伤后道歉也会嘴上说没事
  {
    const posInput = eff.shy * 1.1 + eff.joy * 0.45 + eff.lust * 0.22;
    let sc = posInput * (0.45 + 0.7 * tr.restraint + 0.45 * tr.pride)
      + Math.max(0, tr.restraint + tr.pride - 1) * 0.25 * (posInput > 0.15 ? 1 : 0);
    sc -= tr.expressiveness * 0.3 * (posInput + 0.3);
    if (repairHold) sc += 0.75 + 0.45 * tr.restraint + 0.25 * tr.pride;
    if (evW('apology') > 0 && tr.pride > 0.4) sc += 0.2 * tr.pride;
    if (posInput < 0.12 && !repairHold) sc *= 0.3;
    score['嘴硬'] = Math.max(0, sc);
  }

  // 撒娇
  {
    const raw = (eff.lust * 0.95 + eff.shy * 0.55 + eff.joy * 0.5) * (0.5 + 0.7 * tr.attachment);
    let sc = raw + evW('flirt') * 0.6 + evW('hug') * 0.5 + evW('poke') * 0.2 + evW('dirty_talk') * 0.25
      + (owner ? 0.15 : 0) + Math.max(0, affinity) / 100 * 0.18 - tr.restraint * 0.3;
    if (evW('flirt') + evW('hug') === 0 && raw < 0.2) sc -= 0.15;
    score['撒娇'] = Math.max(0, sc);
  }

  // 小得意
  {
    let sc = eff.smug * 1.3 + eff.joy * 0.4 + tr.pride * 0.15 + evW('praise_work') * (0.55 + 0.35 * tr.pride)
      + evW('praise') * 0.25 * tr.pride - eff.shy * 0.25;
    if (evW('praise_work') === 0 && eff.smug < 0.3) sc *= 0.6;
    score['小得意'] = Math.max(0, sc);
  }

  // 吃醋：夸别人/被忽略或主人吃醋，且依恋高
  {
    const envy = evW('envy');
    const ignore = evW('ignore_self');
    let sc = 0;
    if (envy > 0 || ignore > 0 || (owner && eff.hurt >= 0.35 && tr.attachment >= 0.65)) {
      sc = envy * 1.3 + ignore * tr.attachment * 0.6 + eff.hurt * 0.35
        + (owner && eff.hurt >= 0.35 && tr.attachment >= 0.65 ? 0.35 : 0)
        + Math.max(0, tr.attachment - 0.5) * 0.3 * (envy + ignore) - eff.smug * 0.5;
    }
    score['吃醋'] = Math.max(0, sc);
  }

  // 闹别扭
  {
    let sc = (eff.anger * 0.95 + eff.hurt * 0.6) * (0.6 + 0.5 * tr.sensitivity)
      + evW('order') * 0.28 + evW('tool_use') * 0.45 + evW('ignore_self') * 0.25
      + evW('dirty_talk') * 0.12 + evW('insult') * 0.15;
    sc -= repairIn * 1.3;
    if (repairHold) sc *= 0.15;
    if (tension < 0.12 && evW('order') + evW('tool_use') + evW('dirty_talk') === 0) sc *= 0.3;
    score['闹别扭'] = Math.max(0, sc);
  }

  // 强装镇定：掩饰
  {
    let sc = tension * (0.6 + 0.8 * tr.restraint + 0.35 * maskAged) * (1 - 0.55 * tr.expressiveness)
      + maskAged * 0.45 + reboundAged * 0.15 - repairIn * 0.25;
    if (repairHold && tr.restraint > 0.4) sc += 0.35 + 0.3 * tr.restraint;
    if (tension < 0.18 && maskAged < 0.3 && !repairHold) sc *= 0.35;
    score['强装镇定'] = Math.max(0, sc);
  }

  // 失落
  {
    let sc = eff.hurt * 0.75 + eff.bored * 0.55 + eff.tired * 0.42
      - (eff.joy * 0.5 + eff.lust * 0.35 + eff.smug * 0.35)
      + evW('ignore_self') * 0.35 + evW('silence') * 0.3 + evW('envy') * 0.15
      + Math.max(0, -affinity) / 100 * 0.25;
    if (eff.hurt < 0.2 && eff.bored < 0.2 && eff.tired < 0.2) sc *= 0.4;
    score['失落'] = Math.max(0, sc);
  }

  // 放心：relief 事件、修复完成或平稳安心
  {
    let sc = reliefEvent * 1.45 + reliefStore * 0.95;
    if (repairIn > 0.25 && !woundFresh) sc += repairIn * 1.1;
    if (tension < 0.2 && positive < 0.25) sc += 0.12 + tr.trust * 0.1 + Math.max(0, affinity) / 200 * 0.15;
    if (woundFresh) sc = 0;
    score['放心'] = Math.max(0, sc);
  }

  // 约束：共情优先，修复优先；受伤/道歉当下不秒开心也不违背修复
  let allowed;
  if (negEmpathy) allowed = new Set(['心疼']);
  else if (empathy === 'happy') allowed = new Set(['撒娇', '小得意', '放心', '受宠若惊']);
  else allowed = new Set(COMPOUNDS);

  if (!negEmpathy && woundFresh) {
    for (const c of ['撒娇', '小得意', '放心']) allowed.delete(c);
    if (repairHold) {
      for (const c of ['吃醋', '闹别扭', '失落']) allowed.delete(c);
    }
    if (empathy === 'happy' && allowed.size === 0) allowed.add('受宠若惊');
  }

  let best = null;
  let bestScore = -Infinity;
  for (const c of COMPOUNDS) {
    if (!allowed.has(c)) continue;
    const sc = score[c] || 0;
    if (sc > bestScore + 1e-9 || (Math.abs(sc - bestScore) <= 1e-9 && LABEL_PRIORITY[c] > (LABEL_PRIORITY[best] || 0))) {
      best = c;
      bestScore = sc;
    }
  }
  if (!best) best = '放心';

  // 切换冷却：冷却内延用上一复合情绪，除非共情/修复硬约束（或上一情绪已不被允许）
  let compound = best;
  let cooled = false;
  const prevLabel = s.label;
  if (prevLabel && prevLabel !== compound && allowed.has(prevLabel)) {
    const elapsed = viewAt - s.switchedAt;
    const urgent = negEmpathy || repairHold;
    if (!urgent && elapsed >= 0 && elapsed < NUANCE_SWITCH_COOLDOWN_MS) {
      compound = prevLabel;
      cooled = true;
    }
  }

  // 表情心情
  let stickerMood = STICKER[compound] || '平静';
  if (compound === '放心' && (reliefEvent > 0 || reliefStore > 0.3)) stickerMood = '开心';

  // 音色：只允许 '' / daily / sweet / explain
  let voiceProfile = 'daily';
  if (compound === '心疼' || compound === '撒娇' || compound === '受宠若惊') voiceProfile = 'sweet';
  else if (compound === '嘴硬') voiceProfile = (owner || affinity >= 10 || tr.trust >= 0.55 || repairHold) ? 'sweet' : 'daily';
  else if (compound === '放心') {
    if (negEmpathy || empathy === 'happy') voiceProfile = 'sweet';
    else if (reliefEvent > 0 || reliefStore > 0.25 || repairIn > 0.3 || owner || affinity >= 20) voiceProfile = 'sweet';
    else if (tr.explain >= 0.65 || (tr.restraint >= 0.65 && tr.expressiveness < 0.45)) voiceProfile = 'explain';
    else if (tension < 0.15 && positive < 0.2 && affinity <= 0 && !owner) voiceProfile = '';
    else voiceProfile = 'daily';
  } else if (compound === '强装镇定') {
    voiceProfile = (tr.explain >= 0.6 || tr.restraint >= 0.7) ? 'explain' : 'daily';
  } else if (compound === '小得意') {
    voiceProfile = (tr.pride >= 0.6 || owner) ? 'sweet' : 'daily';
  } else voiceProfile = 'daily';
  if (!VOICE_PROFILES.includes(voiceProfile)) voiceProfile = 'daily';

  // 主动性倍率 0.7..1.3
  let initiative = 1 + (COMPOUND_INITIATIVE[compound] || 0);
  if (compound === '撒娇') initiative += (tr.attachment - 0.5) * 0.08;
  if (compound === '心疼' && negEmpathy) {
    initiative += ['sad', 'lonely', 'vent', 'anxious'].includes(empathy) ? 0.05 : 0.02;
  }
  if (owner) initiative += 0.05;
  initiative += clamp(affinity / 100, -1, 1) * 0.07;
  initiative += (tr.expressiveness - 0.5) * 0.08 + (tr.attachment - 0.5) * 0.05;
  initiative += (eff.joy + eff.lust + eff.smug) * 0.04;
  initiative -= (eff.tired + eff.bored) * 0.05;
  initiative -= (eff.anger + eff.hurt) * 0.03;
  initiative += reboundAged * 0.10 - maskAged * 0.05;
  if (woundFresh) initiative -= 0.07;
  if (repairHold) initiative -= 0.03;
  initiative = Math.round(clamp(initiative, 0.7, 1.3) * 100) / 100;

  // 提示词
  const parts = [];
  if (empathy) parts.push(EMPATHY_PROMPT[empathy]);
  if (repairHold) parts.push('之前受了伤，这次道歉/修复先收下，但别秒开心、别马上撒娇卖乖；');
  else if (woundFresh) parts.push('还在受伤，别急着开心装没事；');
  const quietReassured = compound === '放心' && !(reliefEvent > 0 || reliefStore > 0.25 || repairIn > 0.25);
  parts.push(quietReassured ? '情绪平稳，自然放松地回应。' : COMPOUND_PROMPT[compound]);
  if (maskAged >= 0.45 && compound !== '强装镇定') parts.push('情绪先压一压，别全露出来。');
  if (reboundAged >= 0.25) parts.push('刚才压着的情绪有点反弹，表达会更明显一点。');
  if (owner) parts.push('是主人，语气亲近些。');
  parts.push('正事照常做，别让情绪影响任务。');
  const prompt = parts.join('');

  // 原因（中文，能解释为什么是这个复合情绪）
  const why = [quietReassured ? '情绪平稳安心' : COMPOUND_REASON[compound]];
  if (negEmpathy) why.unshift(`对方${EMPATHY_DESC[empathy] || '状态不好'}，共情优先`);
  else if (empathy === 'happy') why.unshift('对方很开心，跟着正向回应');
  if (repairHold) why.push('受伤残留未散、刚收到修复，不秒开心');
  else if (woundFresh) why.push('受伤残留仍在');
  if (maskAged >= 0.4 && compound !== '强装镇定') why.push('掩饰倾向仍在');
  if (reboundAged >= 0.25) why.push('压抑后反弹');
  if (compound === '放心' && (reliefEvent > 0 || reliefStore > 0.25 || repairIn > 0.25)) why.push('relief/修复让紧张放下');
  if (cooled) why.push('切换冷却内延续上一情绪');
  const reason = `${compound}：${why.filter(Boolean).join('；')}。`;

  return { compound, prompt, stickerMood, initiative, voiceProfile, reason };
}
