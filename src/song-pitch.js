import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DEFAULT_MAX_SEMI = 3; // 保守：默认最多升降 3 个半音
const MAX_SEMI_CAP = 4;     // 和 singing.js 的 autoPitchMaxSemi 上限保持一致
const SPEECH_TO_SING = 0.9; // 说话参考比唱歌音域高，中心 ×0.9 估唱歌音域
const PY_TIMEOUT_MS = 180000;

function runPython(python, args, timeoutMs = PY_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, args, { windowsHide: true });
    let out = '';
    let err = '';
    let settled = false;
    const finish = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); fn(v); };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} finish(reject, new Error('音高分析超时（' + Math.round(timeoutMs / 1000) + 's）')); }, timeoutMs);
    child.stdout.on('data', (b) => { out += String(b); });
    child.stderr.on('data', (b) => { err += String(b); });
    child.on('error', (e) => finish(reject, e));
    child.on('close', (code) => {
      if (code !== 0) {
        const tail = err.trim().split(/\r?\n/).slice(-2).join(' | ') || '无输出';
        finish(reject, new Error('song-pitch.py 退出码 ' + code + '：' + tail));
        return;
      }
      finish(resolve, out);
    });
  });
}

function pickJson(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue;
    try { return JSON.parse(lines[i]); } catch {}
  }
  return null;
}

/** 同目录 singing/*.wav 候选；有 style 时优先匹配文件名，匹配不到就用全部候选自动挑。 */
function listSingingCandidates(ref, style) {
  if (!ref) return [];
  const dir = path.join(path.dirname(ref), 'singing');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.wav')).sort();
  } catch {
    return [];
  }
  const key = String(style || '').trim().toLowerCase();
  const matched = key ? names.filter((n) => n.toLowerCase().includes(key)) : [];
  return (matched.length ? matched : names).map((n) => ({
    path: path.join(dir, n),
    style: path.basename(n, path.extname(n))
  }));
}

/** 音域匹配分：所需移调越少、重叠越多、跨度越够，分越低。 */
function rangeDistance(vocal, ref) {
  const centerSemi = Math.abs(12 * Math.log2(ref.center / vocal.center));
  const vSpan = 12 * Math.log2(vocal.high / vocal.low);
  const rSpan = 12 * Math.log2(ref.high / ref.low);
  const ovLo = Math.max(vocal.low, ref.low);
  const ovHi = Math.min(vocal.high, ref.high);
  const overlap = ovHi > ovLo ? 12 * Math.log2(ovHi / ovLo) / Math.max(1e-6, vSpan) : 0;
  const spanGap = Math.max(0, vSpan - rSpan);
  return centerSemi + 2 * (1 - overlap) + 0.2 * spanGap;
}

/**
 * 规划唱歌参考与保守移调。
 * - 用 pYIN 分析原唱与各参考的音域（中心/低/高/分位数/八度离群）。
 * - ref 同目录 singing/*.wav 存在时按音域自动选最贴的唱歌参考；支持 style 按文件名筛选。
 * - 没有唱歌参考（或全部不可用）时退回说话参考，中心 ×0.9 估唱歌音域。
 * - 任何一步失效都退回默认：原 ref + 不移调。
 * @returns {Promise<{ref:string, pitchShift:number, range:object|null}>}
 */
export async function planSongPitch({ root, python, vocal, ref, maxSemi, autoPitch = true, style = '', onLog = () => {} } = {}) {
  const log = typeof onLog === 'function' ? onLog : () => {};
  const fallback = { ref: ref || '', pitchShift: 0, range: null };
  const maxS = Math.max(0, Math.min(MAX_SEMI_CAP, Number.isFinite(Number(maxSemi)) ? Number(maxSemi) : DEFAULT_MAX_SEMI));

  if (autoPitch === false) {
    log('[pitch] 自动移调已关闭，沿用默认参考');
    return fallback;
  }
  if (!vocal || !ref) {
    log('[pitch] 缺少原唱或参考音频，跳过音域分析');
    return fallback;
  }
  const script = path.join(root || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'scripts', 'song-pitch.py');
  if (!fs.existsSync(script)) {
    log('[pitch] 找不到 scripts/song-pitch.py，退回默认参考');
    return fallback;
  }

  const candidates = listSingingCandidates(ref, style);
  const files = [vocal, ref, ...candidates.map((c) => c.path)];
  let got = null;
  try {
    const stdout = await runPython(python || process.env.SING_DEMUCS_PY || 'python', [script, ...files]);
    got = pickJson(stdout);
  } catch (error) {
    log('[pitch] 音高分析失败，退回默认参考：' + String(error?.message ?? error).slice(0, 120));
    return fallback;
  }
  if (!got || got.ok === false || !Array.isArray(got.results)) {
    log('[pitch] 音高分析返回无效，退回默认参考' + (got?.error ? '：' + String(got.error).slice(0, 100) : ''));
    return fallback;
  }

  const key = (p) => { const r = path.resolve(String(p)); return process.platform === 'win32' ? r.toLowerCase() : r; };
  const byPath = new Map();
  for (const r of got.results) if (r && r.path) byPath.set(key(r.path), r);
  const vocalStats = byPath.get(key(vocal));
  if (!vocalStats || !vocalStats.reliable || !vocalStats.range) {
    log('[pitch] 原唱有效音高不足，跳过自动移调');
    return fallback;
  }

  let best = null;
  for (const c of candidates) {
    const s = byPath.get(key(c.path));
    if (!s || !s.reliable || !s.range) continue;
    const score = rangeDistance(vocalStats.range, s.range);
    if (!best || score < best.score) best = { ...c, stats: s, score };
  }
  const speech = byPath.get(key(ref));
  let selected;
  let source;
  let selectedStyle = '';
  if (best) {
    selected = best;
    source = 'singing';
    selectedStyle = best.style;
  } else if (speech && speech.reliable && speech.range) {
    selected = { path: ref, stats: speech, score: null };
    source = 'speech';
  } else {
    log('[pitch] 没有可用的参考音高，退回默认参考');
    return fallback;
  }

  const v = vocalStats.range;
  const r = selected.stats.range;
  const isSpeech = source === 'speech';
  const effectiveCenter = isSpeech ? r.center * SPEECH_TO_SING : r.center;
  let shift = 0;
  const covered = source === 'singing' && v.low >= r.low && v.high <= r.high;
  if (!covered) {
    const raw = 12 * Math.log2(effectiveCenter / v.center);
    const rounded = Math.round(raw);
    shift = Math.max(-maxS, Math.min(maxS, rounded === 0 ? 0 : rounded));
  }

  log('[pitch] 原唱中心 ' + Math.round(v.center) + 'Hz（' + Math.round(v.low) + '–' + Math.round(v.high) + 'Hz，八度离群 ' + (vocalStats.frames?.outliers ?? 0) + ' 帧）');
  log('[pitch] 参考 ' + path.basename(selected.path) + (isSpeech ? '（说话参考，×0.9 估唱歌音域）' : '（唱歌专用参考，音域匹配）') + '，移调 ' + (shift > 0 ? '+' : '') + shift + ' 半音（上限 ±' + maxS + '）' + (covered ? '，原唱音域已在参考内不移调' : ''));

  return {
    ref: selected.path,
    pitchShift: shift,
    range: {
      source,
      style: selectedStyle,
      vocal: { ...v, quantiles: vocalStats.f0, frames: vocalStats.frames },
      ref: {
        center: r.center,
        effectiveCenter: Math.round(effectiveCenter * 100) / 100,
        low: r.low,
        high: r.high,
        spanSemi: r.spanSemi,
        quantiles: selected.stats.f0,
        frames: selected.stats.frames
      }
    }
  };
}
