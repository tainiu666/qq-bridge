// 语音自检审核：合成出来的音频，先量一遍再决定要不要发出去。
//
// 为什么需要它（2026-11-27 排查结论）：
//   GPT-SoVITS 在 cut1（凑四句一切）下会把某些分块合成成**整块静音**，再拼回同一个 wav。
//   实测 115 字中文：总长 45.5 秒，其中人声只有 18.7 秒，中间一段 17.3 秒纯空白；
//   换到弱参考音（炫神3）更狠：51 秒里只有 3.3 秒有声音。cast 到 QQ 上就是
//   「开头中间结尾全是空的」那种语音，听感上等于句子被吞了。
//
//   桥接原来只检查「文件 > 2000 字节」就发，字节数完全看不出内容是不是空的，
//   所以这类废音频一路发到了群里。这里把它变成可量化的审核：
//     · 人声时长 vs 字数（按 4.3 字/秒估）——少念四成就判丢句；
//     · 中间单块静音长度——超过 2.2 秒基本就是一整句没念；
//     · 首/尾空白——长尾巴是「句子被空白顶掉」的典型形态；
//     · 人声占比——低于 40% 直接判废。
//
// 设计约束：
//   · 只读、有超时，任何一步失败都不抛异常；
//   · ffmpeg / ffprobe 缺失时**降级放行**并带 degraded 标记，理由进日志——
//     和 voice-core 的时长探测同一套哲学：能力缺失不能把整条语音链路打死；
//   · 不判断像不像她、不判断语气，那部分仍靠人耳。

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/** 审核默认参数。config.json 的 socialV2.voice.tts.review 可以逐项覆盖。 */
export const REVIEW_DEFAULTS = {
  enabled: true,
  // 中间单块静音超过这个秒数 = 有一整句被合成成空白
  maxGapSec: 2.2,
  // 开头空白上限（正常首字前最多半秒气口）
  maxLeadSec: 1.5,
  // 结尾空白上限（超过就是尾巴被顶掉）
  maxTrailSec: 3,
  // 人声占总时长下限
  minSpeechRatio: 0.4,
  // 人声时长 ÷ 字数 的下限（正常中文约 0.23 秒/字，低于 0.13 等于少念四成）
  minSpeechPerChar: 0.13,
  // 估算语速：中文每秒字数
  charsPerSec: 4.3,
  // 字数太少时不套「时长 vs 字数」（短句的停顿占比天然高）
  minCharsForTiming: 10,
  // 静音检测阈值
  noiseDb: -35,
  minGapSec: 0.7,
  timeoutMs: 90000
};

function resolveFfmpeg(explicit) {
  const candidates = [explicit, process.env.FFMPEG_PATH, path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'ffmpeg', 'ffmpeg.exe'), 'E:/ffmpeg/ffmpeg.exe', 'ffmpeg'].filter(Boolean);
  for (const c of candidates) {
    if (String(c) === 'ffmpeg') return 'ffmpeg';
    try { if (fs.statSync(String(c)).isFile()) return String(c); } catch {}
  }
  return 'ffmpeg';
}

/** 只数「念得出来」的字符：汉字、假名、字母、数字；标点/空白/emoji 不算音节。 */
export function speakableChars(text) {
  let n = 0;
  for (const ch of String(text ?? '')) {
    if (/[\p{L}\p{N}]/u.test(ch)) n += 1;
  }
  return n;
}

/**
 * 量一段音频：总长、静音段、人声秒数、首尾空白。
 * 返回 { ok, duration, speech, silent, ratio, maxGap, lead, trail, gaps } 或 { ok:false, reason }。
 */
export function probeVoiceAudio(file, opts = {}) {
  const cfg = { ...REVIEW_DEFAULTS, ...(opts || {}) };
  const ff = resolveFfmpeg(opts.ffmpegPath || cfg.ffmpegPath);
  let st;
  try { st = fs.statSync(file); } catch (error) { return { ok: false, reason: '文件不存在：' + String(error?.message ?? error) }; }
  if (!st.isFile()) return { ok: false, reason: '不是文件' };
  if (st.size === 0) return { ok: false, reason: '文件为空' };

  const args = ['-hide_banner', '-i', file,
    '-af', 'silencedetect=noise=' + cfg.noiseDb + 'dB:d=' + cfg.minGapSec,
    '-f', 'null', '-'];
  let r;
  try {
    r = spawnSync(ff, args, { encoding: 'utf8', timeout: cfg.timeoutMs, windowsHide: true });
  } catch (error) {
    return { ok: false, reason: 'ffmpeg 启动失败：' + String(error?.message ?? error) };
  }
  if (r.error) return { ok: false, reason: 'ffmpeg 不可用：' + String(r.error.message || r.error) };
  const err = String(r.stderr || '');
  const dm = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
  if (!dm) return { ok: false, reason: '读不出时长：' + String(err.trim().slice(-160) || '无输出') };
  const duration = Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3]);
  if (!(duration > 0)) return { ok: false, reason: '时长异常（' + duration + '）' };

  const gaps = [];
  let open = null;
  for (const line of err.split(/\r?\n/)) {
    const s = /silence_start:\s*(-?[\d.]+)/.exec(line);
    if (s) { open = { start: Math.max(0, Number(s[1])), end: null }; gaps.push(open); continue; }
    const e = /silence_end:\s*(-?[\d.]+)/.exec(line);
    if (e && open) { open.end = Math.min(duration, Number(e[1])); open = null; }
  }
  for (const g of gaps) {
    if (g.end == null) g.end = duration;
    g.dur = Math.max(0, g.end - g.start);
  }
  const silent = gaps.reduce((a, g) => a + g.dur, 0);
  const speech = Math.max(0, duration - silent);
  const lead = gaps.length && gaps[0].start < 0.2 ? gaps[0].dur : 0;
  const last = gaps.length ? gaps[gaps.length - 1] : null;
  const trail = last && last.end >= duration - 0.2 ? last.dur : 0;
  const internal = gaps.filter((g) => g.start > 0.2 && g.end < duration - 0.2);
  const maxGap = internal.reduce((a, g) => Math.max(a, g.dur), 0);
  return {
    ok: true, duration, speech, silent,
    ratio: duration > 0 ? speech / duration : 0,
    maxGap, lead, trail,
    gaps: gaps.map((g) => ({ start: Math.round(g.start * 100) / 100, dur: Math.round(g.dur * 100) / 100 }))
  };
}

/**
 * 审核一段合成语音。
 * @param {string} file 音频绝对路径
 * @param {object} opts { text, lang, ffmpegPath, cfg }
 * @returns {Promise<{ok:boolean, skipped?:boolean, enabled?:boolean, verdict:string, summary:string, score:number, metrics:object, notes:string[]}>}
 */
export async function reviewVoiceAudio(file, opts = {}) {
  const cfg = { ...REVIEW_DEFAULTS, ...(opts.cfg || {}) };
  if (cfg.enabled === false) {
    return { ok: true, skipped: true, enabled: false, verdict: '已关闭', summary: '自检审核被配置关闭', score: -1, metrics: {}, notes: [] };
  }
  const text = String(opts.text ?? '');
  const chars = speakableChars(text);
  const lang = String(opts.lang || 'zh');
  const cps = Number(cfg.charsPerSec) > 0 ? Number(cfg.charsPerSec) * (lang === 'ja' ? 1.45 : 1) : 4.3;
  const expectedSpeech = chars > 0 ? chars / cps : 0;

  const p = probeVoiceAudio(file, { ...cfg, ffmpegPath: opts.ffmpegPath });
  if (!p.ok) {
    // 能力缺失：降级放行，但必须留痕（和 voice-core 的时长探测一致）。
    return {
      ok: true, skipped: true, degraded: true, verdict: '无法检测',
      summary: '自检没能跑起来（' + p.reason + '），本次放行',
      score: -1, metrics: { chars, expectedSpeech }
    };
  }

  const notes = [];
  const metrics = {
    duration: Math.round(p.duration * 100) / 100,
    speech: Math.round(p.speech * 10) / 10,
    silent: Math.round(p.silent * 10) / 10,
    ratio: Math.round(p.ratio * 100) / 100,
    maxGap: Math.round(p.maxGap * 10) / 10,
    lead: Math.round(p.lead * 10) / 10,
    trail: Math.round(p.trail * 10) / 10,
    chars,
    expectedSpeech: Math.round(expectedSpeech * 10) / 10,
    gaps: p.gaps
  };

  const fails = [];
  if (p.speech < 0.5) {
    fails.push({ code: 'silent', verdict: '整条静音', text: '整段只有 ' + metrics.speech + ' 秒人声' });
  } else if (p.maxGap > cfg.maxGapSec) {
    fails.push({ code: 'gap', verdict: '成块丢句', text: '中间有一段 ' + metrics.maxGap + ' 秒完全没声音（上限 ' + cfg.maxGapSec + ' 秒），基本是一整句没念出来' });
  }
  if (p.lead > cfg.maxLeadSec) notes.push('开头空白 ' + metrics.lead + ' 秒（上限 ' + cfg.maxLeadSec + '）');
  if (p.trail > cfg.maxTrailSec) notes.push('结尾空白 ' + metrics.trail + ' 秒（上限 ' + cfg.maxTrailSec + '）');
  if (p.lead > cfg.maxLeadSec || p.trail > cfg.maxTrailSec) {
    fails.push({ code: 'edge', verdict: p.trail > cfg.maxTrailSec ? '尾部空白' : '首部空白', text: notes[notes.length - 1] });
  }
  if (chars >= Number(cfg.minCharsForTiming) && expectedSpeech > 0) {
    const perChar = p.speech / chars;
    if (perChar < cfg.minSpeechPerChar) {
      fails.push({
        code: 'short', verdict: '内容偏少',
        text: '人声 ' + metrics.speech + ' 秒 ÷ ' + chars + ' 字 = ' + Math.round(perChar * 1000) / 1000 + ' 秒/字（下限 ' + cfg.minSpeechPerChar + '），估约少念 ' + Math.round((1 - perChar / (1 / cps)) * 100) + '%'
      });
    }
  }
  if (chars >= Number(cfg.minCharsForTiming) && p.ratio < cfg.minSpeechRatio) {
    fails.push({ code: 'ratio', verdict: '静音过多', text: '人声只占 ' + Math.round(p.ratio * 100) + '%（下限 ' + Math.round(cfg.minSpeechRatio * 100) + '%）' });
  }

  const coverage = expectedSpeech > 0 ? Math.min(1, p.speech / expectedSpeech) : 1;
  const score = Math.max(0, Math.min(100, Math.round(coverage * 100 - Math.max(0, p.maxGap - 0.8) * 6)));

  if (!fails.length) {
    return {
      ok: true, verdict: '合格', score, metrics,
      summary: '人声 ' + metrics.speech + ' 秒 / 总长 ' + metrics.duration + ' 秒（' + Math.round(p.ratio * 100) + '%），最长停顿 ' + metrics.maxGap + ' 秒'
    };
  }
  const primary = fails[0];
  return {
    ok: false, verdict: primary.verdict, score, metrics,
    summary: fails.map((f) => f.text).join('；'),
    notes: fails.map((f) => f.text)
  };
}

/**
 * 裁掉合成语音首尾的空白（保留一点点气口）。
 *
 * 为什么需要（2026-11-27 实测）：GPT-SoVITS 会随机在输出前面塞一段静音 ——
 * 同一段 kobo 参考音、同一句 29 字，6 次里有 3 次出现 0.85~25.5 秒的开头空白，
 * 29.9 秒的音频里只有 3.8 秒是人声。这类文件直接发出去就是「开头全空」的语音。
 * 先裁边再审核：能被救回来的（只是包了层空白）就救回来，真正丢字的仍然判废。
 */
export function trimVoiceSilence(file, opts = {}) {
  const ff = resolveFfmpeg(opts.ffmpegPath);
  const keepHead = Number(opts.keepHead) >= 0 ? Number(opts.keepHead) : 0.15;
  const keepTail = Number(opts.keepTail) >= 0 ? Number(opts.keepTail) : 0.3;
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 60000;
  // 先量：哪一段是人声，头尾各空多少。
  const p = probeVoiceAudio(file, { noiseDb: -40, minGapSec: 0.15, timeoutMs });
  if (!p.ok) return { path: file, trimmed: false, reason: '量不出边界：' + p.reason };
  const startAt = p.lead > 0 ? Math.max(0, p.lead - keepHead) : 0;
  const endAt = p.trail > 0 ? Math.max(startAt + 0.3, p.duration - p.trail + keepTail) : p.duration;
  if (startAt < 0.05 && p.trail < 0.05) return { path: file, trimmed: false, reason: '本来就干净' };
  const tmp = file + '.trim.wav';
  const r = spawnSync(ff, ['-y', '-hide_banner', '-loglevel', 'error',
    '-ss', String(Math.max(0, startAt - 0.05)), '-to', String(endAt + 0.05),
    '-i', file, '-c:a', 'pcm_s16le', tmp],
    { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  if (r.error || r.status !== 0) {
    try { fs.unlinkSync(tmp); } catch {}
    return { path: file, trimmed: false, reason: '修剪失败：' + String(r.error?.message || r.stderr || ('退出码 ' + r.status)).slice(0, 160) };
  }
  let before = 0;
  let after = 0;
  try { before = fs.statSync(file).size; after = fs.statSync(tmp).size; } catch {}
  if (!after || after < 4000) {
    try { fs.unlinkSync(tmp); } catch {}
    return { path: file, trimmed: false, reason: '修剪后过短（' + after + ' 字节），保留原音交审核' };
  }
  try {
    fs.renameSync(tmp, file);
    return { path: file, trimmed: true, beforeBytes: before, afterBytes: after, cut: { start: Math.round(startAt * 100) / 100, end: Math.round(endAt * 100) / 100 } };
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    return { path: file, trimmed: false, reason: '写回失败：' + String(error?.message ?? error) };
  }
}