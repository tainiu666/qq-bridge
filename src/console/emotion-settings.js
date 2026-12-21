// 情绪中心设置读写：纯校验 + 经 persistConfigSettings 原子落盘后才热更新。
// 配置来源既支持整份 cfg（读 cfg.socialV2.emotion，保留 cfg.socialV2.attitude 给 normalizeEmotionConfig），
// 也支持直接传情绪配置对象。

import { normalizeEmotionConfig, EMOTION_PRIMITIVES } from '../emotion/state.js';

const MODES = new Set(['legacy', 'shadow', 'v3']);

// 与 normalizeEmotionConfig 的 clamp 范围保持一致；保存时严格校验，不做静默夹取。
const NUMBER_RULES = Object.freeze({
  gain: { min: 0.2, max: 3 },
  maxMessageDelta: { min: 0.1, max: 2 },
  fatigueWindowMin: { min: 0, max: 720 },
  fatigueStrength: { min: 0, max: 0.9 },
  relationDecayDays: { min: 1, max: 365 },
  guestPositiveScale: { min: 0.05, max: 1 },
  dailyGainCap: { min: 1, max: 100 },
  relGainScale: { min: 0.05, max: 3 },
  relLossScale: { min: 0.5, max: 6 }
});

import { TRAIT_KEYS } from '../emotion/personality.js';
const MAP_RULES = Object.freeze({
  halfLife: { min: 1, max: 43200 },
  traits:{min:0,max:100}, baseline: { min: 0, max: 1 }
});

const SETTING_KEYS = new Set([
  'enabled', 'mode', 'v31', 'v32', 'traits', 'halfLife', 'baseline', ...Object.keys(NUMBER_RULES)
]);

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function configSources(cfg) {
  if (!isPlainObject(cfg)) return { raw: undefined, attitudeRaw: undefined };
  if (isPlainObject(cfg.socialV2)) {
    return { raw: cfg.socialV2.emotion, attitudeRaw: cfg.socialV2.attitude };
  }
  return { raw: cfg, attitudeRaw: undefined };
}

/** 读取并归一化情绪设置，返回扁平对象；halfLife/baseline 为独立副本。 */
export function readEmotionSettings(cfg) {
  const { raw, attitudeRaw } = configSources(cfg);
  const c = normalizeEmotionConfig(raw, attitudeRaw);
  const halfLife = {};
  const baseline = {};
  for (const p of EMOTION_PRIMITIVES) {
    halfLife[p] = c.halfLife[p];
    baseline[p] = c.baseline[p];
  }
  return {
    enabled: c.enabled,
    mode: c.mode, v31:c.v31, v32:c.v32, traits:{...c.traits},
    gain: c.gain,
    maxMessageDelta: c.maxMessageDelta,
    fatigueWindowMin: c.fatigueWindowMin,
    fatigueStrength: c.fatigueStrength,
    relationDecayDays: c.relationDecayDays,
    guestPositiveScale: c.guestPositiveScale,
    dailyGainCap: c.dailyGainCap,
    relGainScale: c.relGainScale,
    relLossScale: c.relLossScale,
    halfLife,
    baseline
  };
}

/** 严格校验部分更新；返回 null 表示通过，否则返回错误文案。 */
function validatePatch(patch) {
  if (!isPlainObject(patch)) return '更新内容必须是对象';
  const keys = Object.keys(patch);
  if (keys.length === 0) return '空更新：至少提供一个设置项';
  for (const key of keys) {
    if (!SETTING_KEYS.has(key)) return '未知设置项：' + key;
    const value = patch[key];
    if (key === 'enabled' || key === 'v31' || key === 'v32') {
      if (typeof value !== 'boolean') return 'enabled 必须是布尔值';
      continue;
    }
    if (key === 'mode') {
      if (typeof value !== 'string' || !MODES.has(value)) return 'mode 必须是 legacy、shadow 或 v3';
      continue;
    }
    if (Object.hasOwn(MAP_RULES, key)) {
      if (!isPlainObject(value)) return key + ' 必须是对象';
      const dims = Object.keys(value);
      if (dims.length === 0) return key + ' 不能是空对象';
      const rule = MAP_RULES[key];
      for (const dim of dims) {
        if (!(key === 'traits' ? TRAIT_KEYS : EMOTION_PRIMITIVES).includes(dim)) return key + ' 未知维度：' + dim;
        const n = value[dim];
        if (typeof n !== 'number' || !Number.isFinite(n)) return key + '.' + dim + ' 必须是数字';
        if (n < rule.min || n > rule.max) return key + '.' + dim + ' 超出范围 [' + rule.min + ', ' + rule.max + ']';
      }
      continue;
    }
    const rule = NUMBER_RULES[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) return key + ' 必须是数字';
    if (value < rule.min || value > rule.max) return key + ' 超出范围 [' + rule.min + ', ' + rule.max + ']';
  }
  return null;
}

/** 浅拷贝情绪配置并深一层拷贝两个维度表，未知键原样保留。 */
function cloneEmotionConfig(raw) {
  const base = isPlainObject(raw) ? raw : {};
  const next = { ...base };
  for (const key of Object.keys(MAP_RULES)) {
    if (isPlainObject(base[key])) next[key] = { ...base[key] };
  }
  return next;
}

function applyPatch(raw, patch) {
  const next = cloneEmotionConfig(raw);
  for (const key of Object.keys(patch)) {
    if (Object.hasOwn(MAP_RULES, key)) {
      const prev = isPlainObject(next[key]) ? next[key] : {};
      next[key] = { ...prev, ...patch[key] };
    } else {
      next[key] = patch[key];
    }
  }
  return next;
}

/**
 * 保存部分更新：先校验，再经 persistConfigSettings(mutate, 'emotion-settings') 读新文件、
 * 在文件对象上原地合并（保留未知配置与模型设置）并原子保存；只有返回 true 才热更新 cfg.socialV2.emotion。
 * 返回 {ok:true, settings} 或 {ok:false, error, status}。
 */
export function saveEmotionSettings(cfg, patch, persistConfigSettings) {
  const invalid = validatePatch(patch);
  if (invalid) return { ok: false, error: invalid, status: 400 };
  if (!isPlainObject(cfg)) return { ok: false, error: '配置对象无效', status: 400 };
  if (typeof persistConfigSettings !== 'function') {
    return { ok: false, error: '缺少配置持久化函数', status: 500 };
  }
  const { raw } = configSources(cfg);
  let mergedFromFile = null;
  const mutate = (file) => {
    if (!isPlainObject(file)) throw new Error('配置文件格式无效');
    if (!isPlainObject(file.socialV2)) file.socialV2 = {};
    const next = applyPatch(file.socialV2.emotion, patch);
    file.socialV2.emotion = next;
    mergedFromFile = next;
  };
  let saved;
  try {
    saved = persistConfigSettings(mutate, 'emotion-settings');
  } catch (err) {
    return { ok: false, error: '保存配置失败：' + (err && err.message ? err.message : String(err)), status: 500 };
  }
  if (saved !== true) return { ok: false, error: '保存配置失败', status: 500 };
  const merged = mergedFromFile || applyPatch(raw, patch);
  if (!isPlainObject(cfg.socialV2)) cfg.socialV2 = {};
  cfg.socialV2.emotion = merged;
  return { ok: true, settings: readEmotionSettings(cfg) };
}
