import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { parseTuneRecipe } from './voice-tune-recipe.js';

// Keep the learned layer independent of ref.json and of other emotional presets.
export function applyTuning(root, tc, lang, plan, refs) {
  if (tc.engine !== 'clone' || tc.cloneBreath || tc.cloneWet || !plan.meta.profile) return false;
  const dir = path.dirname(path.resolve(root, tc.cloneRef));
  const profile = plan.meta.profile;
  const file = path.join(dir, 'tuning.json');
  if (!fs.existsSync(file)) return false;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw.profile !== profile || raw.lang !== lang) return false;
    const fingerprint = tuneFingerprint(dir, lang, profile, plan.synth,
      refs.aux.map(x => path.basename(x)),tc.cloneBright ? tc.cloneBrightGain : null);
    const recipe = parseTuneRecipe(raw, {fingerprint,lang,profile});
    if (!recipe || recipe.aux.some(name => !refs.aux.includes(path.join(dir,name)))) return false;
    Object.assign(plan.synth, recipe.synth);
    refs.aux = recipe.aux.map(name => path.join(dir,name));
    refs.auxSignature = JSON.stringify([fingerprint,recipe.aux]);
    return true;
  } catch { return false; }
}

export function tuneFingerprint(dir, lang, profile, synth, aux, bright) {
  const hash = createHash('sha256');
  hash.update(JSON.stringify([lang,profile,Object.entries(synth).sort(),aux,bright]));
  for (const file of ['ref.wav','ref.txt','ref.json','aux1.wav','aux2.wav','aux3.wav']) {
    const p = path.join(dir,file);
    if (fs.existsSync(p)) hash.update(file).update(fs.readFileSync(p));
  }
  return hash.digest('hex');
}

export function variants(synth, aux) {
  const base = {synth,aux};
  const precise = {synth:{...synth,temperature:0.84,top_k:9,top_p:0.86,repetition_penalty:1.18},aux};
  const balanced = {synth:{...synth,temperature:0.98,top_k:16,top_p:0.9,repetition_penalty:1.15,
    speed_factor:Math.round((synth.speed_factor*0.7+0.3)*1000)/1000},aux:[]};
  return [base, precise, balanced];
}
