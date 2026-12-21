import { VOICE_MARK_PROFILES, VOICE_MARK_LANGS } from './voice-marks.js';

/** 小写 sha256 指纹（不区分大小写的一律判假）。 */
const SHA256_LOWER = /^[0-9a-f]{64}$/;
const TOP_KEYS = ['version', 'fingerprint', 'lang', 'profile', 'synth', 'aux'];
const SYNTH_KEYS = ['speed_factor', 'temperature', 'top_k', 'top_p', 'repetition_penalty', 'text_split_method'];
const SPLIT_METHODS = ['cut0', 'cut1', 'cut2', 'cut3', 'cut4', 'cut5'];
const AUX_FILES = ['aux1.wav', 'aux2.wav', 'aux3.wav'];

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const inRange = (value, min, max) => isNumber(value) && value >= min && value <= max;

/**
 * 解析并校验一份语音调参配方（纯函数，无 IO）。
 * raw 必须为 {version:1, fingerprint, lang, profile, synth, aux}，
 * 且 fingerprint/lang/profile 与调用方给出的当前指纹、语种、档位严格一致。
 * @param {unknown} raw 待校验的配方对象
 * @param {{fingerprint?:unknown, lang?:unknown, profile?:unknown}} [options] 当前上下文
 * @returns {{synth:Record<string,unknown>, aux:string[]} | null} 通过时返回清洗后的副本，否则 null
 */
export function parseTuneRecipe(raw, options = {}) {
  if (!isPlainObject(raw) || !isPlainObject(options)) return null;
  if (Object.keys(raw).length !== TOP_KEYS.length || !TOP_KEYS.every((key) => Object.hasOwn(raw, key))) return null;
  if (raw.version !== 1) return null;
  const { fingerprint, lang, profile } = options;
  if (typeof fingerprint !== 'string' || !SHA256_LOWER.test(fingerprint) || raw.fingerprint !== fingerprint) return null;
  if (typeof lang !== 'string' || !VOICE_MARK_LANGS.includes(lang) || raw.lang !== lang) return null;
  if (typeof profile !== 'string' || !VOICE_MARK_PROFILES.includes(profile) || raw.profile !== profile) return null;
  const synth = raw.synth;
  if (!isPlainObject(synth)) return null;
  const synthKeys = Object.keys(synth);
  if (synthKeys.length !== SYNTH_KEYS.length || !SYNTH_KEYS.every((key) => Object.hasOwn(synth, key))) return null;
  if (!inRange(synth.speed_factor, 0.7, 1.6)) return null;
  if (!inRange(synth.temperature, 0.5, 1.5)) return null;
  if (!isNumber(synth.top_k) || !Number.isInteger(synth.top_k) || synth.top_k < 5 || synth.top_k > 40) return null;
  if (!inRange(synth.top_p, 0.5, 1)) return null;
  if (!inRange(synth.repetition_penalty, 1, 1.6)) return null;
  if (typeof synth.text_split_method !== 'string' || !SPLIT_METHODS.includes(synth.text_split_method)) return null;
  const aux = raw.aux;
  if (!Array.isArray(aux) || aux.length > 2) return null;
  for (const item of aux) {
    if (typeof item !== 'string' || !AUX_FILES.includes(item)) return null;
  }
  if (new Set(aux).size !== aux.length) return null;
  return {
    synth: {
      speed_factor: synth.speed_factor,
      temperature: synth.temperature,
      top_k: synth.top_k,
      top_p: synth.top_p,
      repetition_penalty: synth.repetition_penalty,
      text_split_method: synth.text_split_method,
    },
    aux: [...aux],
  };
}