// 夜煞 · 人格八维（情绪 v3.1 · 纯函数、无 IO、无全局状态）
//
// 八维（全部 0..100，默认 50）：
//   sensitivity 敏感 / pride 自尊 / grudge 记仇 / energy 精力
//   shyness 害羞 / empathy 共情 / tolerance 宽容 / stability 稳定
//
// 约定：
//   - normalizeTraits 只归一化八维数值；缺失/非法一律回落默认 50。
//   - growTraits 吃一条消息的 applied 事件数组（{id,w}），输出扁平八维 + updatedAt。
//     人格有根（基线），长歪了会按半衰期回到基线；单次变化受每调用上限与每小时速率限制；
//     任何一维只能落在基线 ±12（再夹 0..100）。
//   - projectMood 把个人/群/全局三层心情投成八维心情：个人主导，群只拖负面一小截，
//     全局只影响疲惫(tired)和无聊(bored)；个人缺省就是基线。
//   - traitFactors 把八维人格折成六个 0.7..1.3 的倍率，中性都是 1。
// 默认导出与具名导出一致；不依赖其他模块。

export const TRAIT_KEYS = Object.freeze([
  'sensitivity', 'pride', 'grudge', 'energy',
  'shyness', 'empathy', 'tolerance', 'stability'
]);

export const MOOD_KEYS = Object.freeze([
  'joy', 'shy', 'smug', 'lust', 'anger', 'hurt', 'bored', 'tired'
]);

export const TRAIT_DEFAULT = 50;
export const TRAIT_BASELINE_RADIUS = 12;
export const TRAIT_MAX_DELTA_PER_CALL = 4;
export const TRAIT_MAX_DELTA_PER_HOUR = 12;
export const TRAIT_MAX_EVENT_WEIGHT = 3;
export const TRAIT_REGRESSION_HALF_LIFE_DAYS = 14;
export const MOOD_DEFAULT = 50;
export const FACTOR_MIN = 0.7;
export const FACTOR_MAX = 1.3;
export const GROUP_NEGATIVE_WEIGHT = 0.15;
export const GLOBAL_WEIGHT = 0.1;

const HOUR_MS = 3600000;
const DAY_MS = 86400000;

// 事件对人格八维的原始增量（权重 1.0 时；实际乘事件 w，再封顶）。
const TRAIT_EVENT_EFFECTS = {
  praise:       { pride: 1.2, shyness: 0.4 },
  praise_work:  { pride: 1.5, energy: 0.3 },
  flirt:        { shyness: 0.6, energy: 0.2 },
  hug:          { empathy: 0.5, shyness: 0.3, stability: 0.3 },
  thanks:       { pride: 0.3, empathy: 0.3 },
  apology:      { grudge: -1.5, tolerance: 0.8, stability: 0.4 },
  rough_flirt:  { shyness: 0.4 },
  order:        { pride: -0.4, grudge: 0.3, tolerance: -0.2 },
  tool_use:     { grudge: 0.8, energy: -0.5, tolerance: -0.3 },
  dirty_talk:   { shyness: 0.5, tolerance: -0.2 },
  insult:       { grudge: 1.5, sensitivity: 0.8, pride: -0.4, stability: -0.6 },
  ignore_self:  { sensitivity: 0.5, grudge: 0.4 },
  silence:      { energy: -0.4 },
  late_night:   { energy: -0.5 },
  poke:         { shyness: 0.3 },
  sticker:      { empathy: 0.2 },
  media:        { empathy: 0.3 },
  gossip:       { grudge: 0.2 },
  envy:         { pride: -0.3, grudge: 0.4, sensitivity: 0.3 },
  feedback:     { stability: 0.3, empathy: 0.4, pride: 0.2 }
};

function num(v, fallback) {
  if (v === null || v === undefined || typeof v === 'boolean' || typeof v === 'object') return fallback;
  if (typeof v === 'string' && v.trim() === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

function r2(v) {
  return Math.round(v * 100) / 100;
}

function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 归一化八维人格：缺失/非法用 50，全部夹 0..100 并保留两位小数；不修改 raw。
 */
export function normalizeTraits(raw) {
  const r = isObj(raw) ? raw : {};
  const out = {};
  for (const key of TRAIT_KEYS) {
    out[key] = r2(clamp(num(r[key], TRAIT_DEFAULT), 0, 100));
  }
  return out;
}

function baselineTraits(raw) {
  return normalizeTraits(raw);
}

function moodBase(raw) {
  const r = isObj(raw) ? raw : {};
  const out = {};
  for (const key of MOOD_KEYS) {
    out[key] = r2(clamp(num(r[key], MOOD_DEFAULT), 0, 100));
  }
  return out;
}

function moodWith(raw, fallback) {
  const r = isObj(raw) ? raw : {};
  const out = {};
  for (const key of MOOD_KEYS) {
    out[key] = r2(clamp(num(r[key], fallback[key]), 0, 100));
  }
  return out;
}

/**
 * 把八维人格折成六个倍率（中性均 1，全部夹 0.7..1.3）；不改 raw。
 *   negative 负面事件冲击 / positive 正面受用 / initiative 主动
 *   repair 修复意愿 / empathy 共情 / shy 害羞
 */
export function traitFactors(raw) {
  const t = normalizeTraits(raw);
  const d = (key) => (t[key] - TRAIT_DEFAULT) / 50;
  const calc = {
    negative: 1 + 0.18 * d('sensitivity') + 0.15 * d('grudge')
                 - 0.12 * d('stability') - 0.05 * d('tolerance'),
    positive: 1 + 0.15 * d('sensitivity') + 0.15 * d('empathy')
                 + 0.08 * d('energy') - 0.05 * d('grudge'),
    initiative: 1 + 0.18 * d('energy') - 0.18 * d('shyness') + 0.05 * d('pride'),
    repair: 1 + 0.15 * d('empathy') + 0.15 * d('tolerance')
              - 0.12 * d('grudge') + 0.08 * d('stability'),
    empathy: 1 + 0.30 * d('empathy'),
    shy: 1 + 0.30 * d('shyness')
  };
  const out = {};
  for (const [key, value] of Object.entries(calc)) {
    out[key] = r2(clamp(value, FACTOR_MIN, FACTOR_MAX));
  }
  return out;
}

/**
 * 吃一条消息的事件，长出新的八维人格（绝不修改 previous）。
 * 入参：previous（旧人格或 null）、{ at, events, baseline }
 *   at       ms 时间戳；缺省沿用 previous.updatedAt，再缺省才用当前时间
 *   events   applied 数组（{id,w}），未知 id / w<=0 忽略
 *   baseline 基线人格（部分字段即可；缺失维按 50；输出夹在基线 ±12）
 * 步骤：先归一化 → 按经过时间向基线回归 → 按事件算增量 → 速率封顶 → 基线 ±12 夹紧。
 */
export function growTraits(previous, opts = {}) {
  const prevRaw = isObj(previous) ? previous : {};
  const base = baselineTraits(opts?.baseline);
  const prevAt = num(prevRaw.updatedAt, 0);
  const atInput = opts?.at;
  const at = Number.isFinite(Number(atInput))
    ? Number(atInput)
    : (prevAt > 0 ? prevAt : Date.now());
  const prev = normalizeTraits(prevRaw);
  const dtMs = prevAt > 0 ? Math.max(0, at - prevAt) : 0;

  // 向基线回归：离基线越远、时间越久，回得越多。
  const decay = prevAt > 0 && dtMs > 0
    ? Math.pow(0.5, (dtMs / DAY_MS) / TRAIT_REGRESSION_HALF_LIFE_DAYS)
    : 1;
  const start = {};
  for (const key of TRAIT_KEYS) {
    start[key] = base[key] + (prev[key] - base[key]) * decay;
  }

  // 速率限制：每次调用最多 ±4；按距上次经过的小时数再封顶（同一时刻重复调用不再长）。
  const dtHours = dtMs / HOUR_MS;
  const cap = prevAt > 0
    ? Math.min(TRAIT_MAX_DELTA_PER_CALL, TRAIT_MAX_DELTA_PER_HOUR * dtHours)
    : TRAIT_MAX_DELTA_PER_CALL;

  const events = Array.isArray(opts?.events) ? opts.events : [];
  const totals = {};
  for (const key of TRAIT_KEYS) totals[key] = 0;
  for (const ev of events) {
    if (!isObj(ev)) continue;
    const id = String(ev.id || '');
    const spec = TRAIT_EVENT_EFFECTS[id];
    if (!spec) continue;
    const w = clamp(num(ev.w, num(ev.weight, 1)), 0, TRAIT_MAX_EVENT_WEIGHT);
    if (w <= 0) continue;
    for (const [key, delta] of Object.entries(spec)) {
      if (key in totals) totals[key] += delta * w;
    }
  }

  const next = {};
  for (const key of TRAIT_KEYS) {
    const delta = clamp(totals[key], -cap, cap);
    const lo = Math.max(0, base[key] - TRAIT_BASELINE_RADIUS);
    const hi = Math.min(100, base[key] + TRAIT_BASELINE_RADIUS);
    next[key] = r2(clamp(start[key] + delta, lo, hi));
  }
  next.updatedAt = at;
  return next;
}

function moodScale(key, f) {
  if (key === 'joy' || key === 'smug' || key === 'lust') return f.positive;
  if (key === 'anger' || key === 'hurt') return f.negative;
  if (key === 'shy') return f.shy;
  // 疲惫/无聊：主动意愿越低越放大。
  return clamp(2 - f.initiative, FACTOR_MIN, FACTOR_MAX);
}

/**
 * 投影八维心情：个人主导 + 群的负面弱影响 + 全局只碰 tired/bored。
 * 入参：{ groupMood, personalMood, globalMood, baseline, traits }
 *   - 基线缺省各维 50；个人缺省 = 基线；群/全局缺省 = 基线（即无影响）。
 *   - 个人偏离按人格倍率缩放；群只取低于基线的部分，乘 0.15（再乘 negative 倍率）；
 *   - 全局只对 tired/bored 生效，乘 0.1。
 * 返回恰好八维，0..100，两位小数。
 */
export function projectMood(input = {}) {
  const base = moodBase(input?.baseline);
  const personal = moodWith(input?.personalMood, base);
  const group = moodWith(input?.groupMood, base);
  const global = moodWith(input?.globalMood, base);
  const f = traitFactors(input?.traits);
  const out = {};
  for (const key of MOOD_KEYS) {
    let v = base[key] + (personal[key] - base[key]) * moodScale(key, f);
    const gd = group[key] - base[key];
    if (gd < 0) v += gd * GROUP_NEGATIVE_WEIGHT * f.negative;
    if (key === 'tired' || key === 'bored') {
      v += (global[key] - base[key]) * GLOBAL_WEIGHT;
    }
    out[key] = r2(clamp(v, 0, 100));
  }
  return out;
}

export default {
  TRAIT_KEYS,
  MOOD_KEYS,
  TRAIT_DEFAULT,
  TRAIT_BASELINE_RADIUS,
  TRAIT_MAX_DELTA_PER_CALL,
  TRAIT_MAX_DELTA_PER_HOUR,
  TRAIT_MAX_EVENT_WEIGHT,
  TRAIT_REGRESSION_HALF_LIFE_DAYS,
  MOOD_DEFAULT,
  FACTOR_MIN,
  FACTOR_MAX,
  GROUP_NEGATIVE_WEIGHT,
  GLOBAL_WEIGHT,
  normalizeTraits,
  growTraits,
  projectMood,
  traitFactors
};
