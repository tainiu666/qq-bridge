import { VOICE_MARK_PROFILES } from './voice-marks.js';

const EXTRA_PROFILES = {
  "coax": {
    "speed_factor": 0.97,
    "temperature": 1.02
  },
  "sad": {
    "speed_factor": 0.9,
    "temperature": 0.86
  },
  "angry": {
    "speed_factor": 1.1,
    "temperature": 1.03
  },
  "sleepy": {
    "speed_factor": 0.85,
    "temperature": 0.84
  },
  "excited": {
    "speed_factor": 1.12,
    "temperature": 1.07
  },
  "whisper": {
    "speed_factor": 0.91,
    "temperature": 0.81
  }
};

const VOICE_PROFILE_NUMERIC = ['speed_factor', 'temperature', 'top_k', 'top_p', 'repetition_penalty'];

/**
 * 把 socialV2.voice.tts.profiles 里选中的情绪档应用到合成 plan。
 * 纯函数：返回 { name, voice }（voice 只是候选嗓子名，是否换嗓子由调用方结合文件与语言决定）。
 * 档位优先级：显式 [voice:<档位>:...] 标记 > 自动判断（情绪/语气/文本长度）> 缺省 daily。
 */
export function applyVoiceProfile(plan, profs, opts = {}, plain = '') {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return null;
  if (!plan.synth || typeof plan.synth !== 'object' || Array.isArray(plan.synth)) return null;
  if (!profs || typeof profs !== 'object' || Array.isArray(profs)) return null;
  const meta = plan.meta && typeof plan.meta === 'object' ? plan.meta : (plan.meta = {});
  const moodStr = String(meta.mood?.mode || meta.mood || '');
  const intentStr = String(meta.intent || '');
  const text = String(plain || '');
  const spicyHits = (text.match(/[啊嗯呀嘛啦哟呜…♡~～]/g) || []).length;
  // [voice:sweet:...] 这类标记显式指定音色档时优先于自动判断（2026-12-08）。
  const wantProfile = String(opts.profileOverride || '').trim();
  const useForced = VOICE_MARK_PROFILES.includes(wantProfile);
  let name = useForced ? wantProfile : 'daily';
  if (!useForced) {
    if (/soft|ja-soft|gentle|coquettish/.test(intentStr) || /sweet|love|affection/.test(moodStr)) name = 'sweet';
    // 收紧：普通撒娇也会带一堆「啊呀嘛…」，不能都算骚话档（temp 1.22/cut0 用错地方会更假）。
    if (/horny|lust/.test(moodStr) || (spicyHits >= 4 && text.length <= 30)) name = 'spicy';
    if (name === 'daily') {
      const hint = moodStr + ' ' + intentStr;
      for (const [pattern, style] of [[/sleep|tired/, 'sleepy'], [/angry|rage/, 'angry'], [/sad|hurt/, 'sad'], [/whisper/, 'whisper'], [/excited|joy/, 'excited'], [/coax/, 'coax']]) {
        if (pattern.test(hint)) { name = style; break; }
      }
    }
    if (name === 'daily' && text.length >= 60) name = 'explain';
  }
  const prof = Object.hasOwn(profs, name) ? profs[name] : EXTRA_PROFILES[name];
  if (!prof || typeof prof !== 'object' || Array.isArray(prof)) return null;
  for (const k of VOICE_PROFILE_NUMERIC) {
    const v = Number(prof[k]);
    if (Number.isFinite(v) && v > 0) plan.synth[k] = v;
  }
  if (/^cut[0-5]$/.test(String(prof.text_split_method || ''))) plan.synth.text_split_method = String(prof.text_split_method);
  meta.profile = name;
  return { name, voice: typeof prof.voice === 'string' ? prof.voice.trim() : '' };
}
