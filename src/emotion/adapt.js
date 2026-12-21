// ---------------------------------------------------------------- 关系成长模型
// 纯函数模块：不做任何 IO，不访问网络，不读取配置，不修改入参。
// 关系成长由互动天数、互动质量、长期稳定性、伤害与修复共同驱动，并带限刷与时间衰减。

const DAY = 86400000;
export const MAX_TIMELINE = 24;
export const MAX_DAILY_GAIN = 10;

export const POSITIVE_STAGES = ['陌生人', '认识', '熟悉', '聊得来', '信任', '亲近', '特别在意'];
export const COLD_STAGES = ['隔阂', '警惕', '疏远', '厌烦'];
export const REPAIR_STAGES = ['缓和', '重建'];
export const STAGES = [...POSITIVE_STAGES, ...COLD_STAGES, ...REPAIR_STAGES];

export const PREF_KEYS = ['art', 'sing', 'voice', 'sticker'];

// 事件表：score 为满权重 1.0 时的基础分变化；pref 推动偏好；harm 累积伤害；repairAdd 推进修复进度。
const EVENT_EFFECTS = {
  praise:        { score: 2.0, quality: 0.5 },
  praise_work:   { score: 3.5, quality: 1.0 },
  thanks:        { score: 1.2, quality: 0.4 },
  apology:       { score: 0.5, quality: 0.3, harmReduce: 6, repairAdd: 14 },
  feedback:      { score: 1.2, quality: 0.8 },
  flirt:         { score: 1.6, quality: 0.6 },
  hug:           { score: 2.2, quality: 0.8 },
  rough_flirt:   { score: 0.8, quality: 0.4 },
  sticker:       { score: 0.4, quality: 0.2 },
  media:         { score: 0.5, quality: 0.3 },
  art_like:      { score: 1.6, quality: 0.6, pref: ['art', 0.25] },
  art_dislike:   { score: -0.8, quality: 0.2, pref: ['art', -0.25] },
  sing_like:     { score: 1.6, quality: 0.6, pref: ['sing', 0.25] },
  sing_dislike:  { score: -0.8, quality: 0.2, pref: ['sing', -0.25] },
  voice_like:    { score: 1.6, quality: 0.6, pref: ['voice', 0.25] },
  voice_dislike: { score: -0.8, quality: 0.2, pref: ['voice', -0.25] },
  sticker_like:  { score: 1.6, quality: 0.6, pref: ['sticker', 0.25] },
  sticker_dislike: { score: -0.8, quality: 0.2, pref: ['sticker', -0.25] },
  insult:        { score: -4.0, quality: 0.1, harm: 12 },
  ignore_self:   { score: -0.6, quality: 0.1, harm: 2 },
  order:         { score: -0.4, quality: 0.2 },
  tool_use:      { score: -0.8, quality: 0.2 },
  dirty_talk:    { score: -0.3, quality: 0.2, harm: 1 },
};

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n, lo, hi) {
  if (!Number.isFinite(n)) return lo;
  return n < lo ? lo : n > hi ? hi : n;
}

function clamp01(n) {
  return clamp(num(n), 0, 1);
}

function toMs(value, fallback = Date.now()) {
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : fallback;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value) {
    const t = Date.parse(value);
    if (Number.isFinite(t)) return t;
  }
  return fallback;
}

function dayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function round(n, digits = 2) {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

// 阶段由数值推导，避免持久化的 stage 与数值脱节。
function computeStage(state) {
  const harm = state.harm;
  const repair = state.repair;
  if (harm > 0.5) {
    if (repair >= 40 && harm <= 20) return '重建';
    if (repair >= 15) return '缓和';
    if (harm >= 60) return '厌烦';
    if (harm >= 35) return '疏远';
    if (harm >= 15) return '警惕';
    return '隔阂';
  }
  if (repair >= 20) return '重建';
  const effective = state.score + state.stability * 6 + Math.min(6, state.days * 0.1);
  if (effective >= 88) return '特别在意';
  if (effective >= 72) return '亲近';
  if (effective >= 55) return '信任';
  if (effective >= 38) return '聊得来';
  if (effective >= 22) return '熟悉';
  if (effective >= 10) return '认识';
  return '陌生人';
}

function decayForIdle(s, idleDays) {
  if (idleDays <= 0) return;
  s.score = Math.max(0, s.score - idleDays * 0.7);
  s.harm = Math.max(0, s.harm - idleDays * 0.5);
  s.repair = s.repair * Math.pow(0.9, idleDays);
  s.stability = Math.max(0, s.stability - idleDays * 0.03);
  for (const key of PREF_KEYS) {
    s.preferences[key] = s.preferences[key] * Math.pow(0.98, idleDays);
  }
  if (s.harm < 0.5) s.harm = 0;
  if (s.repair < 0.5) s.repair = 0;
}

// 归一化持久化状态：允许空值、缺字段、脏数据，返回全新对象，绝不修改 raw。
export function normalizeGrowth(raw, at) {
  const now = toMs(at);
  const src = raw && typeof raw === 'object' ? raw : {};
  const createdAt = toMs(src.createdAt, now);
  const rawUpdated = toMs(src.updatedAt, createdAt);
  const updatedAt = Math.max(createdAt, rawUpdated);

  const prefSrc = src.preferences && typeof src.preferences === 'object' ? src.preferences : {};
  const preferences = {};
  for (const key of PREF_KEYS) preferences[key] = clamp(num(prefSrc[key]), -1, 1);

  const daySrc = src.day && typeof src.day === 'object' ? src.day : {};
  const counts = {};
  if (daySrc.counts && typeof daySrc.counts === 'object') {
    for (const [id, value] of Object.entries(daySrc.counts)) {
      const n = Math.floor(num(value));
      if (n > 0) counts[id] = Math.min(99, n);
    }
  }

  const timeline = [];
  if (Array.isArray(src.timeline)) {
    for (const entry of src.timeline) {
      if (!entry || typeof entry !== 'object') continue;
      if (!STAGES.includes(entry.stage)) continue;
      const t = Number(entry.at);
      if (!Number.isFinite(t)) continue;
      timeline.push({
        at: t,
        stage: entry.stage,
        reason: typeof entry.reason === 'string' && entry.reason ? entry.reason : '关系变化',
      });
    }
  }
  const trimmed = timeline.slice(-MAX_TIMELINE);

  const state = {
    v: 1,
    createdAt,
    updatedAt,
    lastDay: typeof src.lastDay === 'string' ? src.lastDay : null,
    days: Math.max(0, Math.floor(num(src.days))),
    score: clamp(num(src.score, 5), 0, 100),
    harm: clamp(num(src.harm), 0, 100),
    repair: clamp(num(src.repair), 0, 100),
    stability: clamp(num(src.stability), 0, 1),
    preferences,
    day: {
      key: typeof daySrc.key === 'string' ? daySrc.key : null,
      gain: clamp(num(daySrc.gain), 0, MAX_DAILY_GAIN),
      counts,
    },
    stage: '陌生人',
    timeline: trimmed,
    reason: '',
  };
  if (state.harm < 0.5) state.harm = 0;
  if (state.repair < 0.5) state.repair = 0;

  state.stage = computeStage(state);
  if (state.timeline.length === 0) {
    state.timeline = [{ at: createdAt, stage: state.stage, reason: '建立关系档案' }];
  }
  state.reason = state.timeline[state.timeline.length - 1].reason;
  return state;
}

function transitionReason(prevStage, prev, next, nextStage, idleDays) {
  if (REPAIR_STAGES.includes(nextStage)) {
    if (next.harm <= 0.5) return '伤害已平息，进入' + nextStage + '，信任仍需时间恢复';
    return '修复信号起效，关系从' + prevStage + '转为' + nextStage;
  }
  if (COLD_STAGES.includes(nextStage)) {
    if (next.harm >= prev.harm) return '伤害累积，关系转为' + nextStage;
    return '关系仍未修复，处于' + nextStage;
  }
  if (COLD_STAGES.includes(prevStage) || REPAIR_STAGES.includes(prevStage)) {
    return '隔阂消退，关系回到' + nextStage;
  }
  const rising = POSITIVE_STAGES.indexOf(nextStage) > POSITIVE_STAGES.indexOf(prevStage);
  if (idleDays > 0 && next.score <= prev.score) {
    return '长期缺少互动，关系滑落至' + nextStage;
  }
  return '互动质量与稳定性变化，关系' + (rising ? '升温' : '降温') + '至' + nextStage;
}

// 推进关系状态：先衰减，再按互动天数/信号/事件结算，带每日限刷与事件重复递减，最后落阶段与时间线。
export function advanceGrowth(prev, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const now = toMs(opts.at);
  const events = Array.isArray(opts.events) ? opts.events : [];
  const empathySig = clamp01(opts.empathy);
  const affinitySig = clamp01(opts.affinity);
  const grudgeSig = clamp01(opts.grudge);
  const bondSig = clamp01(opts.bond);
  const repairSig = clamp01(opts.repair);

  const s = normalizeGrowth(prev, now);
  const prevStage = s.stage;
  const prevSnapshot = { score: s.score, harm: s.harm, repair: s.repair };

  // 1) 时间衰减
  const idleDays = Math.max(0, Math.floor((now - s.updatedAt) / DAY));
  decayForIdle(s, idleDays);

  // 2) 事件归一化（未知事件忽略，权重限制在 0..3，负权重忽略）
  const evs = [];
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const id = typeof event.id === 'string' ? event.id : '';
    const eff = EVENT_EFFECTS[id];
    if (!eff) continue;
    const w = clamp(num(event.w, 1), 0, 3);
    if (w <= 0) continue;
    evs.push({ id, w, eff });
  }
  const hasSignal = empathySig > 0 || affinitySig > 0 || grudgeSig > 0 || bondSig > 0 || repairSig > 0;
  const hasInteraction = evs.length > 0 || hasSignal;

  // 3) 日历日切换：一天只计一次互动天数，每日刷分计数重置；跨日修复进度缓慢回落
  const key = dayKey(now);
  const newDay = hasInteraction && s.lastDay !== key;
  if (newDay) {
    s.days += 1;
    s.lastDay = key;
    s.repair *= 0.9;
    if (s.repair < 0.5) s.repair = 0;
    s.stability = Math.min(1, s.stability + 0.02 + bondSig * 0.04);
  }
  if (s.day.key !== key) {
    s.day = { key, gain: 0, counts: {} };
  }

  const stabilityMult = 1 + s.stability * 0.3;
  const harmFactor = s.harm > 0 ? 0.5 : 1;
  let gainApplied = 0;
  const applyGain = (baseGain, repeat = 1) => {
    if (baseGain <= 0 || repeat <= 0) return 0;
    let gain = baseGain * clamp(num(opts.positiveScale,1),0,1) * stabilityMult * harmFactor * repeat;
    const room = Math.max(0, MAX_DAILY_GAIN - s.day.gain);
    if (gain > room) gain = room;
    if (gain <= 0) return 0;
    s.score = clamp(s.score + gain, 0, 100);
    s.day.gain = Math.min(MAX_DAILY_GAIN, s.day.gain + gain);
    gainApplied += gain;
    return gain;
  };

  let harmAdded = 0;
  const addHarm = (amount) => {
    if (amount <= 0) return;
    const before = s.harm;
    s.harm = clamp(s.harm + amount, 0, 100);
    harmAdded += s.harm - before;
  };

  // 4) 信号结算
  if (empathySig > 0) applyGain(2.5 * empathySig);
  if (affinitySig > 0) applyGain(3.5 * affinitySig);
  if (bondSig > 0) applyGain(1.0 * bondSig);
  if (grudgeSig > 0) {
    addHarm(18 * grudgeSig);
    s.score = clamp(s.score - 2 * grudgeSig, 0, 100);
    s.stability = Math.max(0, s.stability - 0.05 * grudgeSig);
  }
  if (repairSig > 0) {
    if (s.harm > 0) {
      s.harm = Math.max(0, s.harm - 25 * repairSig);
      if (s.harm < 0.5) s.harm = 0;
      s.repair = Math.min(100, s.repair + 30 * repairSig);
    } else {
      applyGain(1.0 * repairSig);
    }
  }

  // 5) 事件结算
  for (const { id, w, eff } of evs) {
    const count = s.day.counts[id] || 0;
    s.day.counts[id] = Math.min(99, count + 1);
    if (eff.score > 0) {
      applyGain(eff.score * w, 1 / (1 + 0.35 * count));
    } else if (eff.score < 0) {
      s.score = clamp(s.score + eff.score * w, 0, 100);
    }
    if (eff.pref) {
      const [prefKey, delta] = eff.pref;
      s.preferences[prefKey] = clamp(s.preferences[prefKey] + delta * w, -1, 1);
    }
    if (eff.harm) addHarm(eff.harm * w);
    if (eff.harmReduce && s.harm > 0) {
      s.harm = Math.max(0, s.harm - eff.harmReduce * w);
      if (s.harm < 0.5) s.harm = 0;
    }
    if (eff.repairAdd && s.harm > 0) {
      s.repair = Math.min(100, s.repair + eff.repairAdd * w);
    }
  }

  // 6) 长期稳定性：新互动日按质量与陪伴累积，伤害会侵蚀稳定性
  if (newDay && harmAdded <= 0) {
    const quality = clamp01(
      empathySig * 0.5 + affinitySig * 0.4 + (gainApplied > 0 ? Math.min(1, gainApplied / 6) * 0.5 : 0),
    );
    s.stability = Math.min(1, s.stability + quality * 0.03);
  }
  if (harmAdded > 0) s.stability = Math.max(0, s.stability - harmAdded * 0.004);
  for (const prefKey of PREF_KEYS) s.preferences[prefKey] = clamp(s.preferences[prefKey], -1, 1);

  // 7) 收尾：阶段 + 时间线 + 原因
  s.score = clamp(s.score, 0, 100);
  s.harm = clamp(s.harm, 0, 100);
  s.repair = clamp(s.repair, 0, 100);
  const nextStage = computeStage(s);
  if (nextStage !== prevStage) {
    const reason = transitionReason(prevStage, prevSnapshot, s, nextStage, idleDays);
    s.stage = nextStage;
    s.timeline.push({ at: now, stage: nextStage, reason });
    if (s.timeline.length > MAX_TIMELINE) s.timeline = s.timeline.slice(-MAX_TIMELINE);
    s.reason = reason;
  } else {
    s.stage = prevStage;
  }
  if (!s.reason) s.reason = s.timeline[s.timeline.length - 1].reason;
  s.updatedAt = now;
  return s;
}

function prefLabel(value) {
  if (value > 0.35) return '明显偏爱';
  if (value > 0.1) return '略有好感';
  if (value < -0.35) return '明显排斥';
  if (value < -0.1) return '略不偏好';
  return '中性';
}

// 只读视图：按 at 投影时间衰减与阶段，不修改持久化状态；三个倍率限制在 0.7..1.3。
export function growthView(state, at, locked=false) {
  const now = toMs(at);
  const s = normalizeGrowth(state, now);
  const storedStage = s.stage;
  const idleDays = Math.max(0, Math.floor((now - s.updatedAt) / DAY));
  if (locked) Object.assign(s,{score:100,harm:0,repair:0,stability:1});
  else decayForIdle(s, idleDays);
  const stage = locked ? POSITIVE_STAGES.at(-1) : computeStage(s);

  const rank = POSITIVE_STAGES.indexOf(stage);
  const warmth = rank >= 0 ? rank / (POSITIVE_STAGES.length - 1) : 0;
  const closeness = clamp01(s.score / 100);
  const harmPenalty = clamp01(s.harm / 100);
  const repairProgress = clamp01(s.repair / 60);

  let initiative = 0.7 + warmth * 0.45 + closeness * 0.15 + s.stability * 0.05 - harmPenalty * 0.25;
  let sticker = 0.7 + warmth * 0.25 + closeness * 0.1 + s.preferences.sticker * 0.2 - harmPenalty * 0.2;
  let voice = 0.7 + warmth * 0.25 + closeness * 0.1 + s.preferences.voice * 0.2 - harmPenalty * 0.2;
  if (REPAIR_STAGES.includes(stage)) {
    // 修复期保持克制，不越过修复边界
    initiative = 0.78 + repairProgress * 0.12;
  }
  initiative = clamp(round(initiative, 2), 0.7, 1.3);
  sticker = clamp(round(sticker, 2), 0.7, 1.3);
  voice = clamp(round(voice, 2), 0.7, 1.3);

  let reason = s.reason;
  if (locked) reason='主人关系已锁定';
  else if (stage !== storedStage) {
    reason = idleDays > 0 ? '长期缺少互动，关系滑落至' + stage : '关系阶段变为' + stage;
  }

  const cold = COLD_STAGES.includes(stage) || REPAIR_STAGES.includes(stage);
  const boundary = cold
    ? '关系仍在伤害或修复区间：保持分寸，先修复再谈亲近，不催促、不逾越对方设定的边界，正面互动不能直接抵消伤害。'
    : '按当前阶段自然互动，不强行越级亲密。';
  const preferences = {};
  for (const prefKey of PREF_KEYS) preferences[prefKey] = round(s.preferences[prefKey], 3);

  const prompt = [
    '关系阶段：' + stage + '（互动 ' + s.days + ' 天）。',
    '关系说明：' + reason + '。',
    '偏好：画图' + prefLabel(preferences.art) + '，唱歌' + prefLabel(preferences.sing) +
      '，语音' + prefLabel(preferences.voice) + '，表情互动' + prefLabel(preferences.sticker) + '。',
    '主动程度倍率 ' + initiative + '，表情使用倍率 ' + sticker + '，语音使用倍率 ' + voice + '（范围 0.7 到 1.3）。',
    boundary,
  ].join('');

  return {
    stage,
    days: s.days,
    timeline: s.timeline.map((entry) => ({ at: entry.at, stage: entry.stage, reason: entry.reason })),
    preferences,
    reason,
    initiative,
    sticker,
    voice,
    prompt,
  };
}
