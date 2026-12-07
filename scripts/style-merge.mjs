// 把 N 段音频并成**一个**语气档案（cloneStyle）。
//
// 为什么需要：GPT-SoVITS 的 cloneStyle 只认一个 id，而「多段素材」在 API 层只能通过
// aux_ref_audio_paths 传（最多 2 段，且只影响音色，不影响节奏）。所以想让几段素材
// 的**语气**都学进去，只能在档案这一层做聚合：逐段量 F0 / 气声比 / 停顿，取中位数，
// 再走一遍和 qq_asmr_learn 完全相同的 deriveParams —— 得到的档案与在线学来的一模一样能用。
//
// 用法：
//   node scripts/style-merge.mjs --files ref.wav,aux1.wav,aux2.wav \
//        --id local-危险日-三合一 --label "危险日·三段合并" [--lang auto]
import fs from 'node:fs';
import path from 'node:path';
import { profileAudio, transcribeFile, deriveParams, harvestLexicon, stopAsr, probeDuration } from '../src/asmr.js';

const ROOT = 'E:/qq-bridge';
const STYLES_REL = 'state/asmr/styles.json';

const argv = process.argv.slice(2);
const arg = (name, def = '') => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};

const files = arg('files').split(',').map((s) => s.trim()).filter(Boolean);
const id = arg('id', 'local-merged-' + Date.now().toString(36));
const label = arg('label', '多段合并语气');
const lang = arg('lang', 'auto');

if (!files.length) {
  console.error('需要 --files a.wav,b.wav,...（逗号分隔的本地音频路径）');
  process.exit(1);
}

const med = (arr) => {
  const a = arr.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  return a.length ? a[Math.floor(a.length / 2)] : 0;
};
// 三段素材里常有一段明显离群（这段素材就是「真喘那一段」的 F0 比说话段高 40Hz）。
// 取中位数会把离群那段直接抹掉，等于没学；取均值才是「三段都算数」。
// 所以默认 median（与 qq_asmr_learn 口径一致），--agg mean 时才混合。
const aggMode = arg('agg', 'median');
const pick = (arr) => {
  const a = arr.filter((x) => Number.isFinite(x));
  if (!a.length) return 0;
  if (aggMode === 'mean') return a.reduce((s, x) => s + x, 0) / a.length;
  return med(a);
};

const profiles = [];
const texts = [];
const samples = [];
for (const f of files) {
  const abs = path.isAbsolute(f) ? f : path.join(ROOT, f);
  if (!fs.existsSync(abs)) { console.error('跳过（不存在）：' + abs); continue; }
  const pr = await profileAudio(ROOT, abs);
  if (!pr || !pr.ok) { console.error('跳过（量不出来）：' + abs); continue; }
  const tr = await transcribeFile(ROOT, abs, { lang });
  const text = String(tr?.text || '').trim();
  const dur = await probeDuration(abs);
  profiles.push(pr);
  if (text) texts.push(text);
  samples.push({
    file: path.relative(path.join(ROOT, 'state/asmr/clips'), abs).split(path.sep).join('/'),
    s: 0, dur: Math.round(dur * 10) / 10, text: text.slice(0, 200),
    words: text.replace(/[。、，,.!?！？\s]/g, '').length,
    score: Number(((Number(pr.breathRatio) || 0) * 3).toFixed(3)),
    emo: tr?.emotion || '', event: tr?.event || '', profile: pr
  });
  console.log(`  · ${path.basename(abs)}  ${dur.toFixed(2)}s  f0 ${Math.round(pr.f0Mean)}Hz  气声 ${(pr.breathRatio * 100).toFixed(0)}%  | ${text.slice(0, 30)}`);
}
stopAsr();

if (!profiles.length) { console.error('一段都没量出来'); process.exit(1); }

const agg = {
  f0Mean: pick(profiles.map((p) => p.f0Mean)),
  f0Std: pick(profiles.map((p) => p.f0Std)),
  breathRatio: pick(profiles.map((p) => p.breathRatio)),
  silenceAvg: pick(profiles.map((p) => p.silenceAvg)),
  speechRatio: pick(profiles.map((p) => p.speechRatio)),
  loudnessSwing: pick(profiles.map((p) => p.loudnessSwing)),
  centroidHz: pick(profiles.map((p) => p.centroidHz))
};
const params = deriveParams(agg, {});
const lexicon = harvestLexicon(texts);

const dbFile = path.join(ROOT, STYLES_REL);
const db = fs.existsSync(dbFile) ? JSON.parse(fs.readFileSync(dbFile, 'utf8')) : { version: 1, styles: [] };
const entry = {
  id, lang, label: String(label).slice(0, 60),
  source: { kind: 'merge', files: files.map((f) => path.basename(f)) },
  params, profile: agg, lexicon, samples, createdAt: Date.now()
};
db.version = 1;
db.styles = (db.styles || []).filter((s) => s.id !== id).concat(entry);
fs.writeFileSync(dbFile, JSON.stringify(db, null, 2), 'utf8');

console.log('\n=== 合并档案 ===');
console.log('id     ' + id);
console.log('params ' + JSON.stringify(params));
console.log('profile ' + JSON.stringify(agg));
console.log('样本   ' + samples.length + ' 段');
setTimeout(() => process.exit(0), 300);
