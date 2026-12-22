// 夜煞 · 情绪短时反应与表达决策（纯函数、无 IO、无状态）
//
// 两层：
//   1) nextReaction：把一次 observe 的 applied 事件 + 共情标签折成 8 维短时增量，
//      每个维度独立线性衰减，5 分钟整归零；不碰 emotion.js 的长期心情。
//   2) decideExpression：把长期心情快照、短时反应、关系账（bond/affinity/grudge）、
//      共情标签和主人标记投影成回复要用的情绪与语气。
//
// 规则优先级：共情 > 主人特殊 > 按人态度 > 任务执行不变。
// 任何态度/语气只影响怎么说，prompt 永远带一句「正事照常做」，不拦任务。

import { EMOTION_PRIMITIVES, BASELINE_MOOD } from './state.js';

export const REACTION_DECAY_MS = 5 * 60 * 1000;

export const MOOD_DIMS = EMOTION_PRIMITIVES;

// 8 个原语对应的中文主情绪标签。
export const MOOD_LABELS = Object.freeze({
  joy: '开心', anger: '生气', hurt: '委屈', shy: '害羞',
  lust: '黏人', tired: '犯困', bored: '无聊', smug: '得意'
});

export const CALM = '平静';
export const EMPATHY_KEYS = Object.freeze(['sad', 'tired', 'anxious', 'angry', 'lonely', 'happy', 'vent']);
export const VOICE_PROFILES = Object.freeze(['daily', 'sweet', 'spicy', 'explain']);

const EMPATHY_MOOD = Object.freeze({
  sad: '心疼', tired: '关心', anxious: '安抚', angry: '理解',
  lonely: '陪伴', happy: '开心', vent: '倾听'
});

const EMPATHY_DESC = Object.freeze({
  sad: '很难过', tired: '很累', anxious: '很焦虑', angry: '在生气',
  lonely: '很孤单', happy: '很开心', vent: '想吐槽'
});

// 短时反应：events 来自 emotion.observe 的 applied 数组（{ id, w, weight }）。
// 数值是满权重 1.0 的增量，实际按 w（没有就用 weight / 1）缩放；有正有负。
const EVENT_DELTAS = Object.freeze({
  praise:      { joy: 0.22, shy: 0.18, smug: 0.06 },
  praise_work: { smug: 0.28, joy: 0.14, shy: 0.04 },
  flirt:       { lust: 0.24, shy: 0.20, joy: 0.06 },
  hug:         { joy: 0.22, shy: 0.22, lust: 0.06 },
  thanks:      { joy: 0.16, smug: 0.05 },
  apology:     { anger: -0.40, hurt: -0.30, joy: 0.08, shy: 0.05 },
  rough_flirt: { shy: 0.22, lust: 0.18, joy: 0.08 },
  order:       { anger: 0.05, hurt: 0.03, bored: 0.02 },
  tool_use:    { bored: 0.12, hurt: 0.10, anger: 0.04 },
  dirty_talk:  { shy: 0.14, lust: 0.12, anger: 0.06 },
  insult:      { anger: 0.40, hurt: 0.20 },
  ignore_self: { hurt: 0.08, bored: 0.05, anger: 0.02 },
  silence:     { bored: 0.18, joy: -0.05 },
  late_night:  { tired: 0.14, lust: 0.04 },
  poke:        { joy: 0.07, shy: 0.04 },
  sticker:     { joy: 0.05 },
  media:       { joy: 0.05, smug: 0.03 },
  gossip:      { bored: -0.12, joy: 0.04, smug: 0.03 },
  envy:        { hurt: 0.07, smug: -0.08, anger: 0.03 },
  feedback:    {}
});

// 共情：对方的状态先折成她这边的短时情绪（心疼/陪着），不压过对方。
const EMPATHY_DELTAS = Object.freeze({
  sad:     { hurt: 0.16, joy: -0.08, anger: 0.02 },
  tired:   { tired: 0.10, hurt: 0.08, joy: -0.04 },
  anxious: { hurt: 0.10, anger: 0.04, bored: -0.03 },
  angry:   { anger: 0.12, hurt: 0.05, joy: -0.04 },
  lonely:  { hurt: 0.12, joy: -0.06, bored: 0.08 },
  happy:   { joy: 0.22, shy: 0.04, smug: 0.03 },
  vent:    { anger: 0.06, hurt: 0.10, bored: -0.02 }
});

// 判定主情绪时的并列优先级：气 > 委屈 > 黏人 > 羞 > 开心 > 得意 > 困 > 无聊。
const MOOD_PRIORITY = ['anger', 'hurt', 'lust', 'shy', 'joy', 'smug', 'tired', 'bored'];
const DRIVE_THRESHOLD = 0.1;

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}
function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}
function clamp01(v) { return clamp(v, 0, 1); }
function r2(v) { return Math.round(v * 100) / 100; }
function r3(v) { return Math.round(v * 1000) / 1000; }

function normalizeMood(raw, signed) {
  const out = {};
  for (const p of MOOD_DIMS) {
    const v = num(raw?.[p], 0);
    out[p] = signed ? clamp(v, -1, 1) : clamp01(v);
  }
  return out;
}

/** 5 分钟内线性衰减到 0；时间倒流或时间无效时按不衰减处理。 */
function decayFactor(fromAt, now) {
  if (!Number.isFinite(fromAt)) return 0;
  const dt = now - fromAt;
  if (dt <= 0) return 1;
  if (dt >= REACTION_DECAY_MS) return 0;
  return 1 - dt / REACTION_DECAY_MS;
}

function eventDeltaOf(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const id = String(ev.id ?? ev.type ?? '').trim();
  const delta = EVENT_DELTAS[id];
  if (!delta || !Object.keys(delta).length) return null;
  const scale = num(ev.w, num(ev.weight, 1));
  if (scale <= 0) return null;
  return { delta, scale };
}

export function positiveMoodFactor(p,d,scale=1) {
  return d>0 && ['joy','smug','shy','lust'].includes(p) ? scale : 1;
}

/**
 * 短时反应一步推进。
 * @param {{at?:number, mood?:Record<string,number>}|null} prev 上一次结果
 * @param {{at?:number, events?:Array<{id?:string,w?:number,weight?:number}>, empathy?:string, positiveScale?:number}} opts
 * @returns {{at:number, mood:Record<string,number>}}
 */
export function nextReaction(prev, opts = {}) {
  const at = num(opts?.at, Date.now());
  const prevAt = Number.isFinite(Number(prev?.at)) ? Number(prev.at) : NaN;
  const factor = Number.isFinite(prevAt) ? decayFactor(prevAt, at) : 0;
  const prevMood = normalizeMood(prev?.mood, true);
  const mood = {};
  for (const p of MOOD_DIMS) mood[p] = prevMood[p] * factor;

  const events = Array.isArray(opts?.events) ? opts.events : [];
  for (const ev of events) {
    const hit = eventDeltaOf(ev);
    if (!hit) continue;
    for (const [p, d] of Object.entries(hit.delta)) mood[p] = (mood[p] || 0) + d * hit.scale * positiveMoodFactor(p,d,opts.positiveScale);
  }

  const empathy = String(opts?.empathy ?? '').trim();
  const ed = EMPATHY_DELTAS[empathy];
  if (ed) {
    for (const [p, d] of Object.entries(ed)) mood[p] = (mood[p] || 0) + d * positiveMoodFactor(p,d,opts.positiveScale);
  }

  for (const p of MOOD_DIMS) mood[p] = r3(clamp(mood[p], -1, 1));
  return { at, mood };
}

/** 把传入的 reaction 按 at 再衰减一次（可能已经过时）。 */
function decayedReaction(reaction, at) {
  const rAt = Number.isFinite(Number(reaction?.at)) ? Number(reaction.at) : NaN;
  const factor = Number.isFinite(rAt) ? decayFactor(rAt, at) : 1;
  const src = normalizeMood(reaction?.mood, true);
  const out = {};
  for (const p of MOOD_DIMS) out[p] = src[p] * factor;
  return out;
}

const SWEET_MOODS = new Set(['开心', '害羞', '心疼', '关心', '安抚', '陪伴', '黏人', '倾听']);

const MOOD_PROMPTS = Object.freeze({
  '开心': '心情不错，语气轻快。',
  '生气': '有点气，说话直接但别误事。',
  '委屈': '有点委屈，语气软一点。',
  '害羞': '有点害羞，别太外放。',
  '黏人': '想黏人，语气软黏。',
  '犯困': '有点困，句子短一点。',
  '无聊': '有点无聊，随口聊。',
  '得意': '有点得意，可以小骄傲。'
});

const ATTITUDE_PROMPTS = Object.freeze({
  '偏爱': '对这个人亲昵些。',
  '亲昵': '对这个人亲昵些。',
  '友好': '对这个人自然友好。',
  '平常': '',
  '疏离': '对这个人保持距离，语气偏淡。',
  '冷淡': '对这个人冷淡克制，少说废话。'
});

const STICKER_MOOD = Object.freeze({
  '开心': '开心', '生气': '生气', '委屈': '委屈', '害羞': '害羞', '黏人': '黏人',
  '犯困': '困', '无聊': '无聊', '得意': '得意', '平静': '平静',
  '心疼': '关心', '关心': '关心', '安抚': '关心', '理解': '平静',
  '陪伴': '开心', '倾听': '关心'
});

/**
 * 表达决策。
 * @param {{snapshot?:object, reaction?:{at?:number,mood?:object}, bond?:object, affinity?:number,
 *   grudge?:number, empathy?:string, at?:number, owner?:boolean}} input
 */
export function decideExpression(input = {}) {
  const at = num(input?.at, Date.now());
  const owner = !!input?.owner;
  const empathy = String(input?.empathy ?? '').trim();
  const empathyActive = Object.prototype.hasOwnProperty.call(EMPATHY_MOOD, empathy);

  const baseline = input.baseline ?? BASELINE_MOOD;
  const snapRaw = input?.snapshot && typeof input.snapshot === 'object' ? input.snapshot.mood : null;
  const baseMood = {};
  for (const p of MOOD_DIMS) {
    baseMood[p] = snapRaw && typeof snapRaw === 'object'
      ? clamp01(num(snapRaw[p], baseline[p]))
      : clamp01(num(baseline[p], 0));
  }
  const react = decayedReaction(input?.reaction, at);
  const drive = {};
  for (const p of MOOD_DIMS) {
    const eff = clamp01(baseMood[p] + react[p]);
    drive[p] = r3(eff - clamp01(num(baseline[p], 0)));
  }

  const candidates = MOOD_PRIORITY
    .map((key, order) => ({ key, order, drive: drive[key] }))
    .filter((c) => c.drive >= DRIVE_THRESHOLD)
    .sort((a, b) => (b.drive - a.drive) || (a.order - b.order));
  const primaryKey = candidates[0]?.key || 'calm';
  const d1 = candidates[0]?.drive || 0;
  const d2 = candidates[1]?.drive || 0;

  let mood;
  let secondary = '';
  if (empathyActive) {
    mood = EMPATHY_MOOD[empathy];
    const sec = candidates.find((c) => MOOD_LABELS[c.key] !== mood);
    secondary = sec ? MOOD_LABELS[sec.key] : '';
  } else {
    mood = primaryKey === 'calm' ? CALM : MOOD_LABELS[primaryKey];
    secondary = candidates[1] ? MOOD_LABELS[candidates[1].key] : '';
  }

  let intensity = clamp01(0.8 * d1 + 0.3 * d2 + (empathyActive ? 0.3 : 0));
  intensity = r2(intensity);

  // 关系账：bond 缺省不参与；给了就按 50 为中性线。
  const bd = input?.bond && typeof input.bond === 'object' ? input.bond : null;
  const bondField = (k) => clamp(num(bd?.[k], 50), 0, 100);
  const affinity = clamp(num(input?.affinity, 0), -100, 100);
  const grudge = Math.max(0, num(input?.grudge, 0));

  let relScore = affinity - grudge * 8;
  if (bd) {
    // 清分后的零代表尚未建立关系，不能直接判为疏离。
    const offset = k => bd.resetAt ? Math.max(0,bondField(k)-50) : bondField(k)-50;
    relScore += offset('intimacy') * 0.15;
    relScore += offset('comfort') * 0.1;
    relScore -= Math.max(0, bondField('disappointment') - 50) * 0.8;
  }
  if (owner) relScore += 25;

  let attitude;
  if (owner && grudge < 3 && relScore >= 20) attitude = '偏爱';
  else if (relScore >= 45) attitude = '亲昵';
  else if (relScore >= 20) attitude = '友好';
  else if (relScore >= -10) attitude = '平常';
  else if (relScore >= -35) attitude = '疏离';
  else attitude = '冷淡';

  // 主人仍是主人（关系锁定不改），但高记仇/低分把态度压到疏离或冷淡时，
  // 表达必须和态度一致：不再给 sweet/暧昧，避免「疏离却亲近」自相矛盾。
  const ownerCold = owner && (attitude === '疏离' || attitude === '冷淡');

  // 共情场景优先，避免把之前的群聊气氛带进安慰。
  let voiceProfile = 'daily';
  if (empathyActive) voiceProfile = 'sweet';
  else if (ownerCold) voiceProfile = 'daily';
  else if (drive.lust >= 0.12 || (mood === '黏人' && intensity >= 0.25) || (owner && bd && bondField('intimacy') >= 60 && intensity >= 0.2 && drive.lust > 0)) {
    voiceProfile = 'spicy';
  } else if (owner || empathyActive || SWEET_MOODS.has(mood) || attitude === '亲昵' || attitude === '友好' || attitude === '偏爱') {
    voiceProfile = 'sweet';
  } else if (bd && bondField('respect') >= 65 && ['平静', '无聊', '犯困'].includes(mood) && !['亲昵', '偏爱'].includes(attitude)) {
    voiceProfile = 'explain';
  }

  let replyStyle;
  if (empathyActive) replyStyle = '先接住情绪再回应';
  else if (attitude === '冷淡' || attitude === '疏离') replyStyle = '简短克制';
  else if (mood === '黏人' || mood === '害羞' || attitude === '亲昵' || attitude === '偏爱') replyStyle = '撒娇贴近';
  else if (mood === '开心' || mood === '得意') replyStyle = '轻快俏皮';
  else if (mood === '生气') replyStyle = '直接但克制';
  else if (mood === '委屈') replyStyle = '软一点';
  else if (mood === '犯困' || mood === '无聊') replyStyle = '随口简短';
  else replyStyle = '自然简短';

  const stickerMood = intensity < 0.08 ? CALM : (STICKER_MOOD[mood] || CALM);

  // initiative：中性 0.5；只在有情绪/关系信号时偏移。
  let initiative = 0.5;
  if (owner) initiative += 0.12;
  if (empathyActive) {
    if (['sad', 'anxious', 'lonely', 'vent'].includes(empathy)) initiative += 0.06;
    else if (empathy === 'tired') initiative -= 0.04;
    else if (empathy === 'angry') initiative -= 0.02;
    else if (empathy === 'happy') initiative += 0.04;
  }
  if (!empathyActive) {
    if (['开心', '得意', '黏人'].includes(mood)) initiative += 0.08 + 0.12 * intensity;
    else if (['生气', '委屈', '犯困', '无聊'].includes(mood)) initiative -= 0.05 + 0.15 * intensity;
    else if (mood === '害羞') initiative -= 0.03 * intensity;
  }
  if (bd) {
    // 清分后字段归零代表「尚未建立关系」：按中性 50 计，不能当疏离拉低主动性。
    const bf = (k) => (bd.resetAt ? Math.max(50, bondField(k)) : bondField(k));
    const bondScore = (
      bf('trust') * 0.2 + bf('familiarity') * 0.2 + bf('comfort') * 0.2
      + bf('intimacy') * 0.15 + bf('respect') * 0.1 + (100 - bf('disappointment')) * 0.15
    ) / 100;
    initiative += (bondScore - 0.5) * 0.2;
  }
  initiative += clamp(affinity / 100, -1, 1) * 0.08;
  initiative -= clamp(grudge / 6, 0, 1) * 0.1;
  initiative = r2(clamp01(initiative));

  // prompt：简短自然中文，最后永远兜住「任务照做」。
  const parts = [];
  if (empathyActive) parts.push('对方现在' + EMPATHY_DESC[empathy] + '，先接住情绪再回应。');
  if (owner && !ownerCold) parts.push('是主人，语气软一点、亲近一点。');
  else if (ownerCold && !empathyActive) parts.push('对方是主人，但心里有疙瘩，先保持距离，语气偏淡，别撒娇、别调情。');
  else if (ATTITUDE_PROMPTS[attitude]) parts.push(ATTITUDE_PROMPTS[attitude]);
  if (!empathyActive && !ownerCold && MOOD_PROMPTS[mood]) parts.push(MOOD_PROMPTS[mood]);
  if (voiceProfile === 'sweet' && !owner && !empathyActive) parts.push('语气甜一点。');
  else if (voiceProfile === 'spicy') parts.push('语气带点暧昧。');
  else if (voiceProfile === 'explain') parts.push('条理清楚地说。');
  if (!parts.length) parts.push('正常自然地说。');
  parts.push('正事照常做，别让情绪影响任务。');
  const prompt = parts.join('');

  return {
    mood, secondary, intensity, attitude, replyStyle, voiceProfile, stickerMood, initiative, prompt
  };
}
