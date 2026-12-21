import fs from 'node:fs';
import path from 'node:path';

// Preserve the original transcript on disk. Chinese G2P can read short initialisms
// locally without the optional English lexicon.
export function referencePrompt(prompt, lang) {
  if (lang !== 'zh') return prompt;
  const letters = '诶 比 西 迪 伊 艾弗 吉 艾尺 艾 杰 开 艾勒 艾姆 恩 欧 批 丘 阿尔 艾丝 提 优 维 达不溜 艾克斯 歪 贼德'.split(' ');
  return prompt.replace(/\b[A-Z]{1,3}\b/g, word => Array.from(word,c => letters[c.charCodeAt(0)-65]).join(''));
}

export function voiceThresholds(calibration, lang, profile) {
  const values = { ...calibration, ...calibration?.languages?.[lang], ...calibration?.profiles?.[profile] };
  return Object.fromEntries(['minSpeakerSim', 'minCamSim', 'minMos', 'asrMinCoverage']
    .filter(k => Number.isFinite(values[k]) && values[k] > 0 && values[k] <= (k === 'minMos' ? 5 : 1))
    .map(k => [k, values[k]]));
}

export function selectReferences(root, tc, lang, plan) {
  const ref = path.resolve(root, tc.cloneRef || '');
  const dir = path.dirname(ref);
  const allowed = lang === tc.clonePromptLang || tc.__promptLangFromVoice === true;
  let prompt = tc.clonePrompt || '';
  let meta = {};
  try { prompt = fs.readFileSync(path.join(dir, 'ref.txt'), 'utf8').trim() || prompt; } catch {}
  try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'ref.json'), 'utf8')); } catch {}
  const signature = file => {
    try {
      const st = fs.statSync(file);
      return [path.basename(file), st.size, st.mtimeMs, st.ctimeMs];
    } catch { return []; }
  };
  const candidates = [];
  if (allowed) for (const name of ['aux1.wav', 'aux2.wav', 'aux3.wav']) {
    const file = path.join(dir, name);
    const sig = signature(file);
    if (!(sig[1] > 10000)) continue;
    const info = meta?.references?.[name] || {};
    if (info.lang && info.lang !== lang) continue;
    const speed = (meta?.refCps || 4.3) * (plan.synth.speed_factor || 1);
    const pitch = meta?.profiles?.[plan.meta.profile]?.f0 || meta?.f0Mean;
    let score = info.profile && info.profile === plan.meta.profile ? 4 : 0;
    if (info.cps > 0) score += 1 / (1 + Math.abs(info.cps - speed));
    if (pitch > 0 && info.f0 > 0) score += Math.min(info.f0 / pitch, pitch / info.f0);
    candidates.push({ file, sig, score });
  }
  const chosen = candidates.sort((a, b) => b.score - a.score).slice(0, 2);
  return { prompt: referencePrompt(prompt,tc.clonePromptLang), allowed, refSig: JSON.stringify(signature(ref)),
    aux: chosen.map(c => c.file), auxSignature: JSON.stringify(chosen.map(c => c.sig)) };
}

// Two successful verification phrases establish a provisional baseline.
// Adaptive limits may tighten but never lower an operator's minimum.
export function speakerBaseline(attempts = []) {
  const scores = attempts.filter(a => a.ok && a.speakerModel === 'eres' && Number.isFinite(a.similarity))
    .map(a => a.similarity);
  if (scores.length < 2) return null;
  return { samples: scores.length, low: Math.min(...scores), high: Math.max(...scores) };
}
