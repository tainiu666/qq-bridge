// 参考音质检：学嗓子时决定「这段音频配不配当音色锚点」，并做安装前验收。
//
// 为什么需要（2026-11-27 实测）：
//   · 旧逻辑只检查 ref.wav > 20000 字节（约 0.3 秒）就装库。「炫神3」这种有效人声
//     只有 3.3 秒的素材照样进来了，GPT-SoVITS 吃不住，合成 133 字时 81 秒里只有
//     5.5 秒人声、开头中间结尾全是空白。
//   · 更麻烦的是弱参考音**随机**：同一段「炫神3」，短句有时 88 分正常、有时开头
//     25.6 秒空白。所以安装前验收必须跑两次、两种长度，两次都过才算过。
//
// 判据分两路，各用各的强项：
//   · 人声比例 / 气声 / 音高：走本仓已有的 scripts/audio-profile.py（按帧能量判，
//     比 ffmpeg silencedetect 准 —— 换气频繁时 silencedetect 会当成「没有静音」）。
//   · 时长 / 首尾空白 / 峰值：走 ffmpeg（裁切要对齐精确边界）。
//
// 设计约束：只读、有超时、失败不抛（返回 ok:false + reason）；量测或合成服务不可用时
// 降级放行并留痕，不把整条学嗓子链路打死。

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { reviewVoiceAudio, trimVoiceSilence } from './voice-review.js';

export const REF_QUALITY_DEFAULTS = {
  minSeconds: 5.5,
  maxSeconds: 12,
  // 有效人声（时长 × speechRatio）下限：GPT-SoVITS 低于 4.5 秒就明显不稳
  minSpeechSeconds: 5.5,
  minSpeechRatio: 0.65,
  maxPeakDb: -0.5,
  noiseDb: -35,
  minGapSec: 0.4,
  timeoutMs: 120000
};

/** 裁掉首尾静音 + 响度归一的 ffmpeg 滤镜链（学嗓子的参考音一律走这条）。 */
export const REF_ENCODE_FILTER = 'loudnorm=I=-16:TP=-1.5:LRA=11';

/** 验收念的句子：一条短（单块，验「能不能出声」），一条长（多块，验「会不会吞句」）。 */
// 日语嗓子的验收句（同样一短一长：短句验出声，长句验不吞句）。
export const VERIFY_TEXTS_JA = [
  '今日はちょっと風が強いから、窓を閉めておいたよ。帰ってきたら上着を着てね。',
  '今朝すごく早起きしたんだ。お粥を炊こうと思ったら焦がしちゃって、お鍋の底が真っ黒になっちゃった。磨くのに三十分もかかって、手が痛くなったよ。'
];

export const VERIFY_TEXTS = [
  '今天的风有点大，我把窗户关上了，你回来的时候记得带件外套。',
  '今天早上我起得特别早，因为想给你煮一锅粥。结果粥煮糊了，锅底黑得像碳一样。我刷了半个钟头才刷干净，手都酸了。你猜我最后怎么办。'
];

function resolveFfmpeg(explicit) {
  const candidates = [explicit, process.env.FFMPEG_PATH, path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'ffmpeg', 'ffmpeg.exe'), path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'ffmpeg', 'ffmpeg.exe'), 'ffmpeg'].filter(Boolean);
  for (const c of candidates) {
    if (String(c) === 'ffmpeg') return 'ffmpeg';
    try { if (fs.statSync(String(c)).isFile()) return String(c); } catch {}
  }
  return 'ffmpeg';
}

function resolvePython(explicit) {
  const candidates = [explicit, process.env.VOICE_CLONE_PY, 'F:/tts/gsv/Scripts/python.exe', 'python'].filter(Boolean);
  for (const c of candidates) {
    if (String(c) === 'python') return 'python';
    try { if (fs.statSync(String(c)).isFile()) return String(c); } catch {}
  }
  return 'python';
}

/** 逐帧能量画像（本仓 scripts/audio-profile.py）。拿不到就返回 null。 */
export function profileReference(file, opts = {}) {
  const root = opts.root || process.cwd();
  const script = path.join(root, 'scripts', 'audio-profile.py');
  if (!fs.existsSync(script)) return null;
  const py = resolvePython(opts.pythonPath);
  const r = spawnSync(py, [script, file], { encoding: 'utf8', timeout: opts.timeoutMs || 120000, windowsHide: true });
  if (r.status !== 0 || !r.stdout) return null;
  for (const line of String(r.stdout).split(/\r?\n/).reverse()) {
    const s = line.trim();
    if (!s.startsWith('{')) continue;
    try {
      const j = JSON.parse(s);
      if (j && j.ok) return j;
    } catch {}
  }
  return null;
}

/** ffmpeg 侧的时长 / 首尾空白 / 峰值。 */
export function probeReference(file, opts = {}) {
  const cfg = { ...REF_QUALITY_DEFAULTS, ...(opts || {}) };
  const ff = resolveFfmpeg(opts.ffmpegPath);
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size === 0) return { ok: false, reason: '文件不存在或为空' };
  } catch (error) {
    return { ok: false, reason: '文件不可读：' + String(error?.message ?? error) };
  }
  let r;
  try {
    r = spawnSync(ff, ['-hide_banner', '-i', file, '-af',
      'silencedetect=noise=' + cfg.noiseDb + 'dB:d=' + cfg.minGapSec + ',volumedetect',
      '-f', 'null', '-'], { encoding: 'utf8', timeout: cfg.timeoutMs, windowsHide: true });
  } catch (error) {
    return { ok: false, reason: 'ffmpeg 启动失败：' + String(error?.message ?? error) };
  }
  if (r.error) return { ok: false, reason: 'ffmpeg 不可用：' + String(r.error.message || r.error) };
  const err = String(r.stderr || '');
  const dm = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
  if (!dm) return { ok: false, reason: '读不出时长' };
  const duration = Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3]);
  const gaps = [];
  let open = null;
  for (const line of err.split(/\r?\n/)) {
    const s = /silence_start:\s*(-?[\d.]+)/.exec(line);
    if (s) { open = { start: Math.max(0, Number(s[1])), end: null }; gaps.push(open); continue; }
    const e = /silence_end:\s*(-?[\d.]+)/.exec(line);
    if (e && open) { open.end = Math.min(duration, Number(e[1])); open = null; }
  }
  for (const g of gaps) { if (g.end == null) g.end = duration; g.dur = Math.max(0, g.end - g.start); }
  const last = gaps.length ? gaps[gaps.length - 1] : null;
  const lead = gaps.length && gaps[0].start < 0.2 ? gaps[0].dur : 0;
  const trail = last && last.end >= duration - 0.2 ? last.dur : 0;
  const peak = /max_volume:\s*(-?[\d.]+) dB/.exec(err);
  return {
    ok: true,
    duration: Math.round(duration * 100) / 100,
    lead: Math.round(lead * 100) / 100,
    trail: Math.round(trail * 100) / 100,
    peakDb: peak ? Number(peak[1]) : null
  };
}

/**
 * 给参考音打分并判定能不能当音色锚点。
 * @returns {{ok:boolean, score:number, verdict:string, reasons:string[], warns:string[], metrics:object}}
 */
export function gradeReference(file, opts = {}) {
  const cfg = { ...REF_QUALITY_DEFAULTS, ...(opts.cfg || {}) };
  const ff = probeReference(file, { ...cfg, ffmpegPath: opts.ffmpegPath });
  const prof = profileReference(file, { root: opts.root, pythonPath: opts.pythonPath });
  if (!ff.ok && !prof) {
    return { ok: true, degraded: true, score: -1, verdict: '无法量测', reasons: [], warns: [ff.reason || '拿不到画像'], metrics: {} };
  }
  const duration = Number(prof?.seconds) || Number(ff.duration) || 0;
  const ratio = prof ? Number(prof.speechRatio) : null;
  const speech = ratio != null ? duration * ratio : null;
  const reasons = [];
  const warns = [];

  if (duration > 0 && duration < cfg.minSeconds) reasons.push('全长 ' + duration.toFixed(2) + ' 秒，太短（下限 ' + cfg.minSeconds + ' 秒）');
  if (duration > cfg.maxSeconds) reasons.push('全长 ' + duration.toFixed(2) + ' 秒，过长（上限 ' + cfg.maxSeconds + ' 秒，GPT-SoVITS 会截断参考）');
  if (speech != null && speech < cfg.minSpeechSeconds) {
    reasons.push('有效人声只有 ' + speech.toFixed(2) + ' 秒（人声占比 ' + Math.round(ratio * 100) + '%，下限 ' + cfg.minSpeechSeconds + ' 秒），音色会飘、长句容易吐静音');
  }
  if (ratio != null && ratio < cfg.minSpeechRatio) {
    reasons.push('人声占比 ' + Math.round(ratio * 100) + '%（下限 ' + Math.round(cfg.minSpeechRatio * 100) + '%），大半是空气');
  }
  if (ff.ok && ff.peakDb != null && ff.peakDb > cfg.maxPeakDb) reasons.push('峰值 ' + ff.peakDb + ' dBFS 已削波（上限 ' + cfg.maxPeakDb + '）');
  if (ff.ok && ff.lead > 0.8) warns.push('开头有 ' + ff.lead + ' 秒空白（装库时裁掉）');
  if (ff.ok && ff.trail > 1.2) warns.push('结尾有 ' + ff.trail + ' 秒空白（装库时裁掉）');
  if (prof && Number(prof.breathRatio) > 0.33) warns.push('气声占比 ' + Math.round(Number(prof.breathRatio) * 100) + '%，克隆会偏沙（不是错误，只是音色特性）');
  if (prof && Number(prof.f0Std) > 80) warns.push('音高波动 ±' + prof.f0Std + 'Hz 偏大，逐句音色可能不太稳');

  const score = Math.max(0, Math.min(100, Math.round(
    (speech != null ? Math.min(speech / 6.5, 1) * 55 : 40)
    + (ratio != null ? ratio * 30 : 25)
    + (ff.ok && ff.peakDb != null && ff.peakDb <= cfg.maxPeakDb ? 15 : 8)
  )));
  return {
    ok: reasons.length === 0,
    score,
    verdict: reasons.length ? '不合格' : '合格',
    reasons,
    warns,
    metrics: {
      duration: Math.round(duration * 100) / 100,
      speechRatio: ratio,
      speechSeconds: speech != null ? Math.round(speech * 100) / 100 : null,
      peakDb: ff.ok ? ff.peakDb : null,
      lead: ff.ok ? ff.lead : null,
      trail: ff.ok ? ff.trail : null,
      breathRatio: prof ? prof.breathRatio : null,
      f0Mean: prof ? prof.f0Mean : null,
      f0Std: prof ? prof.f0Std : null
    }
  };
}

/**
 * 声纹相似度：把两段音频压成 192 维说话人嵌入算余弦（scripts/voice-sim.py）。
 * 实测标定：同一人 0.64，不同人 -0.10~-0.05，所以 0.35 是安全分界。
 * 模型缺失或脚本跑不起来时返回 { ok:false, reason }，调用方降级放行。
 */
export function speakerSimilarity(refPath, genPaths, opts = {}) {
  const root = opts.root || process.cwd();
  const script = path.join(root, 'scripts', 'voice-sim.py');
  if (!fs.existsSync(script)) return { ok: false, reason: '找不到 scripts/voice-sim.py' };
  const py = resolvePython(opts.pythonPath);
  const gens = [].concat(genPaths || []).filter(Boolean);
  if (!refPath || !gens.length) return { ok: false, reason: '缺少对比音频' };
  const args = [script, '--ref', refPath];
  for (const g of gens) args.push('--gen', g);
  let r;
  try {
    r = spawnSync(py, args, { encoding: 'utf8', timeout: opts.timeoutMs || 120000, windowsHide: true });
  } catch (error) {
    return { ok: false, reason: 'python 启动失败：' + String(error?.message ?? error) };
  }
  if (r.error) return { ok: false, reason: 'python 不可用：' + String(r.error.message || r.error) };
  for (const line of String(r.stdout || '').split(/\r?\n/).reverse()) {
    const s = line.trim();
    if (!s.startsWith('{')) continue;
    try {
      const j = JSON.parse(s);
      if (j && j.ok && Array.isArray(j.scores)) return { ok: true, scores: j.scores };
      if (j && j.ok === false) return { ok: false, reason: String(j.error || '未知错误') };
    } catch {}
  }
  return { ok: false, reason: '没有输出：' + String(r.stderr || '').slice(-160) };
}

/**
 * 把 ASR 出的参考原话按音频时长裁到能对齐的长度。
 * GPT-SoVITS 用 prompt_text 与参考音做语义对齐，文本比音频长太多会把语义推偏。
 * 中文正常语速约 4.2 字/秒，超过这个容量就在标点处截断。
 */
/**
 * ERes2NetV2 声纹相似度（2026-11-28 新增，接替 CAM++ 做主判）。
 * 实测：同一人不同片段 0.753、同人合成 0.778、换嗓子 0.218 —— 区分度远好于 CAM++（0.64 / -0.05），
 * 所以阈值抬到 0.5。模型与代码都在 GPT-SoVITS 仓库（pretrained_models/sv/pretrained_eres2netv2w24s4ep4.ckpt）。
 */
export function speakerSimilarityEres(refPath, genPaths, opts = {}) {
  const root = opts.root || process.cwd();
  const script = path.join(root, 'scripts', 'voice-sim2.py');
  if (!fs.existsSync(script)) return { ok: false, reason: '找不到 scripts/voice-sim2.py' };
  const py = opts.pythonPath && fs.existsSync(opts.pythonPath) ? opts.pythonPath : resolvePython(opts.pythonPath);
  const gens = [].concat(genPaths || []).filter(Boolean);
  if (!refPath || !gens.length) return { ok: false, reason: '缺少对比音频' };
  const args = [script, '--ref', refPath];
  for (const g of gens) args.push('--gen', g);
  let r;
  try {
    r = spawnSync(py, args, { encoding: 'utf8', timeout: opts.timeoutMs || 180000, windowsHide: true });
  } catch (error) {
    return { ok: false, reason: 'python 启动失败：' + String(error?.message ?? error) };
  }
  if (r.error) return { ok: false, reason: 'python 不可用：' + String(r.error.message || r.error) };
  for (const line of String(r.stdout || '').split(/\r?\n/).reverse()) {
    const s = line.trim();
    if (!s.startsWith('[')) continue;
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr) && arr.length) return { ok: true, scores: arr.map((x) => ({ score: Number(x.sim), file: x.file })) };
    } catch {}
  }
  return { ok: false, reason: '没有输出：' + String(r.stderr || '').slice(-160) };
}

/**
 * 自然度 MOS（DNSMOS P.835，scripts/mos-score.py）。
 * 只做兜底：它抓不到「音色像机器人」，但能抓带宽损失、爆音、糊成一团这类硬缺陷。
 * 实测：正常合成 3.20，人为做坏（低通+回声）2.99，所以下限设 2.7 只挡明显坏音。
 */
export function mosScore(file, opts = {}) {
  const root = opts.root || process.cwd();
  const script = path.join(root, 'scripts', 'mos-score.py');
  if (!fs.existsSync(script)) return { ok: false, reason: '找不到 scripts/mos-score.py' };
  const py = opts.pythonPath && fs.existsSync(opts.pythonPath) ? opts.pythonPath : resolvePython(opts.pythonPath);
  let r;
  try {
    r = spawnSync(py, [script, file], { encoding: 'utf8', timeout: opts.timeoutMs || 120000, windowsHide: true });
  } catch (error) {
    return { ok: false, reason: 'python 启动失败：' + String(error?.message ?? error) };
  }
  if (r.error) return { ok: false, reason: 'python 不可用：' + String(r.error.message || r.error) };
  for (const line of String(r.stdout || '').split(/\r?\n/).reverse()) {
    const s = line.trim();
    if (!s.startsWith('[')) continue;
    try {
      const arr = JSON.parse(s);
      const item = Array.isArray(arr) ? arr[0] : null;
      if (!item || item.ok === false) return { ok: false, reason: String((item && (item.err || 'MOS 无输出')) || 'MOS 无输出') };
      return { ok: true, ovrl: Number(item.ovrl_mos), sig: Number(item.sig_mos), bak: Number(item.bak_mos), p808: Number(item.p808_mos) };
    } catch {}
  }
  return { ok: false, reason: '没有输出：' + String(r.stderr || '').slice(-160) };
}

export function fitPromptToAudio(text, seconds) {
  const s = String(text || '').replace(/\s+/g, '');
  const sec = Number(seconds) > 0 ? Number(seconds) : 0;
  if (!s) return '';
  const cap = Math.max(8, Math.round(Math.max(0.5, sec) * 4.2) + 2);
  if (s.length <= cap) return s;
  const head = s.slice(0, cap);
  const marks = ['，', '。', '！', '？', '、', '；', '：', ',', '.'];
  let cut = -1;
  for (const m of marks) cut = Math.max(cut, head.lastIndexOf(m));
  return cut >= 8 ? head.slice(0, cut) : head;
}

/** 字符级覆盖率：转写命中了原文多少（顺序敏感，用 LCS）。 */
export function textCoverage(heard, target) {
  const a = String(heard || '').replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, '');
  const b = String(target || '').replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, '');
  if (!b.length) return 1;
  const dp = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i += 1) {
    let prev = 0;
    for (let j = 1; j <= b.length; j += 1) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev + 1 : Math.max(dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[b.length] / b.length;
}

function readTtsCfg(root) {
  try {
    let raw = fs.readFileSync(path.join(root, 'config.json'), 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    return (JSON.parse(raw).socialV2?.voice?.tts) || {};
  } catch {
    return {};
  }
}

/** GPT-SoVITS 的 api_v2 读不了非 ASCII 路径：中文目录实测直接 HTTP 400（同样的音频换 ASCII 路径就 200）。
 *  参考音目录名是用户起的中文嗓子名（危险日、炫神3…），所以发请求前统一换成 ASCII 暂存副本。 */
export function asciiRefPath(root, refPath) {
  let abs = '';
  try { abs = path.resolve(String(refPath || '')); } catch { return String(refPath || ''); }
  if (!abs || /^[\x20-\x7e]+$/.test(abs)) return abs;
  try {
    const dir = path.join(root, 'state', 'voice-tmp');
    fs.mkdirSync(dir, { recursive: true });
    const hash = crypto.createHash('sha1').update(abs).digest('hex').slice(0, 12);
    const out = path.join(dir, path.basename(abs, path.extname(abs)).replace(/[^\x20-\x7e]/g, '_') + '-' + hash + path.extname(abs));
    const src = fs.statSync(abs);
    const dst = fs.existsSync(out) ? fs.statSync(out) : null;
    if (!dst || dst.size !== src.size || dst.mtimeMs < src.mtimeMs) fs.copyFileSync(abs, out);
    return /^[\x20-\x7e]+$/.test(out) ? out : abs;
  } catch { return abs; }
}

/** 单次合成 + 声学自检 +（可选）ASR 回读覆盖率。 */
async function verifyOnce(root, { refPath, promptText, dir, text, reviewCfg, ttsCfg, transcribe, onLog, lang }) {
  const out = path.join(dir, 'verify-' + Date.now().toString(36) + '.wav');
  const body = {
    text, text_lang: lang || 'zh', ref_audio_path: asciiRefPath(root, refPath), prompt_text: promptText, prompt_lang: lang || 'zh',
    top_k: Number(ttsCfg.cloneTopK) || 12,
    top_p: ttsCfg.cloneTopP === undefined ? 0.86 : Number(ttsCfg.cloneTopP),
    temperature: ttsCfg.cloneTemperature === undefined ? 0.92 : Number(ttsCfg.cloneTemperature),
    speed_factor: Number(ttsCfg.cloneSpeed) || 1,
    repetition_penalty: Number(ttsCfg.cloneRepPenalty) || 1.2,
    media_type: 'wav', text_split_method: 'cut5', streaming_mode: false };
  // 生产发送会带 aux1/aux2（同一个人不同语气），验收必须走同一条链路，否则验的是另一回事。
  try {
    const refDir = path.dirname(refPath);
    const aux = ['aux1.wav', 'aux2.wav'].map((n) => path.join(refDir, n))
      .filter((p) => { try { return fs.existsSync(p) && fs.statSync(p).size > 10000; } catch { return false; } });
    if (aux.length) body.aux_ref_audio_paths = aux.map((p) => asciiRefPath(root, p));
  } catch {}
  // 每嗓子可带自己的切句方式（ref.json 的 textSplit）：有的嗓子用 cut5 会把整句丢成静音，
  // 换 cut3 就念得全。验收必须和发送用同一种切法，否则验的不是真实效果。
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(path.dirname(refPath), 'ref.json'), 'utf8'));
    const wantSplit = String((meta && meta.textSplit) || '');
    if (/^cut[0-5]$/.test(wantSplit)) body.text_split_method = wantSplit;
  } catch {}
  let buf = null;
  try {
    const res = await fetch(String(ttsCfg.cloneUrl || 'http://127.0.0.1:15080/tts'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.min(180000, Number(ttsCfg.cloneTimeoutMs) || 180000))
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    buf = Buffer.from(await res.arrayBuffer());
  } catch (error) {
    return { ok: true, skipped: true, reason: '合成服务不可用：' + String(error?.message ?? error).slice(0, 120) };
  }
  if (!buf || buf.length < 2000) {
    try { fs.rmSync(out, { force: true }); } catch {}
    return { ok: false, reason: '合成结果过小（' + (buf ? buf.length : 0) + ' 字节），这个嗓子念不出声' };
  }
  fs.writeFileSync(out, buf);
  // 生产发送会先硬切首尾静音（bridge 的 trimVoiceSilence），验收必须走同一步：
  // 否则模型随机吐 10 秒开头空白时，验收判死而实际发送是好的（2026-11-27 实测）。
  try {
    await trimVoiceSilence(out, { ffmpegPath: process.env.FFMPEG_PATH || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'ffmpeg', 'ffmpeg.exe'), keepHead: 0.15, keepTail: 0.3 });
  } catch {}
  try {
    const review = await reviewVoiceAudio(out, {
      text, lang: 'zh',
      ffmpegPath: process.env.FFMPEG_PATH || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'ffmpeg', 'ffmpeg.exe'),
      cfg: reviewCfg
    });
    if (!review.ok) return { ok: false, reason: '合成自检 ' + review.verdict + '：' + review.summary, review };
    let coverage = null;
    if (typeof transcribe === 'function') {
      try {
        const lines = await transcribe(out);
        const heard = String((Array.isArray(lines) ? lines : [])[0]?.t || '')
          || (Array.isArray(lines) ? lines.map((x) => String(x?.t || '')).join('') : '');
        coverage = textCoverage(heard, text);
        const minCov = Number(reviewCfg.verifyMinCoverage) > 0 ? Number(reviewCfg.verifyMinCoverage) : 0.75;
        if (coverage < minCov) {
          return { ok: false, reason: '回读覆盖率 ' + Math.round(coverage * 100) + '%（下限 ' + Math.round(minCov * 100) + '%），这句没念全', review, coverage };
        }
      } catch (error) {
        onLog('[voice] 回读覆盖率没跑成（本次只看声学自检）：' + String(error?.message ?? error).slice(0, 100));
      }
    }
    // 声纹比对：合成出来的必须还是这个人的嗓子。实测同人 0.64 / 异人 -0.1，
    // 阈值 0.35；模型缺失（没下过 campplus）就跳过，不拦链路。
    const minSim = Number(reviewCfg.minSpeakerSim) > 0 ? Number(reviewCfg.minSpeakerSim) : 0.35;
    const sim = speakerSimilarity(refPath, [out], { root });
    let similarity = null;
    if (sim.ok && sim.scores.length) {
      similarity = Number(sim.scores[0].score);
      if (similarity < minSim) {
        return { ok: false, reason: '声纹相似度 ' + similarity.toFixed(3) + '（下限 ' + minSim + '），合成出来的不是这个人的声音', review, coverage, similarity };
      }
    } else {
      onLog('[voice] 声纹比对跳过：' + String(sim.reason || '').slice(0, 100));
    }
    return { ok: true, review, coverage, similarity };
  } finally {
    try { fs.rmSync(out, { force: true }); } catch {}
  }
}

/**
 * 安装前验收：短句 + 长句各真合成一次，两次都过才算过。
 *
 * 为什么必须两次：弱参考音是**随机**的 —— 同一段「炫神3」，短句一次 88 分正常、
 * 另一次开头 25.6 秒空白。单次验收会误放，两次都过才算这个嗓子「稳定能念」。
 *
 * @param {object} opts { refPath, promptText, workDir, onLog, transcribe }
 * @returns {Promise<{ok:boolean, skipped?:boolean, reason?:string, attempts?:object[]}>}
 */
export async function verifyReferenceBySynth(root, opts = {}) {
  const ttsCfg = readTtsCfg(root);
  const reviewCfg = ttsCfg.review || {};
  const onLog = typeof opts.onLog === 'function' ? opts.onLog : () => {};
  if (reviewCfg.learnVerify === false) return { ok: true, skipped: true, reason: '验收已关闭' };
  const refPath = String(opts.refPath || '');
  const promptText = String(opts.promptText || '');
  if (!refPath || !fs.existsSync(refPath)) return { ok: false, reason: '没有可验收的参考音文件' };
  const dir = opts.workDir || path.dirname(refPath);
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  // 每句最多试 tries 次，只要成功一次就算这句过；两句都过才收。
  // 为什么不是「两次连续都过」：好嗓子也会随机出开头空白（实测 kobo 6 次里 3 次），
  // 连续两次都过的策略会把正常嗓子误杀一半。
  const tries = Math.max(1, Math.min(3, Number(reviewCfg.verifyAttempts) || 3));
  const results = [];
  const verifyLang = opts.lang === 'ja' ? 'ja' : 'zh';
  const verifyTexts = verifyLang === 'ja' ? VERIFY_TEXTS_JA : VERIFY_TEXTS;
  for (const text of verifyTexts) {
    let passed = null;
    let lastFail = null;
    for (let t = 1; t <= tries; t += 1) {
      const r = await verifyOnce(root, {
        refPath, promptText, dir, text, reviewCfg, ttsCfg,
        transcribe: opts.transcribe,
        lang: verifyLang,
        onLog
      });
      results.push({ 字数: text.length, 第几次: t, ...r });
      // 单次网络/GPU 抖动不能算「通过」：记下来继续试，全部试完还只有跳过才降级放行。
      if (r.skipped) { lastFail = r; continue; }
      if (r.ok) { passed = r; break; }
      lastFail = r;
    }
    if (!passed) {
      if (lastFail && lastFail.skipped) {
        return { ok: true, skipped: true, reason: '合成服务一直不可用：' + lastFail.reason, attempts: results };
      }
      return { ok: false, reason: text.length + ' 字的验收句试了 ' + tries + ' 次都没过：' + (lastFail?.reason || ''), attempts: results };
    }
    onLog('[voice] 验收通过（' + text.length + ' 字，' + passed.review.verdict + ' ' + passed.review.score + ' 分'
      + (passed.coverage != null ? '，回读 ' + Math.round(passed.coverage * 100) + '%' : '') + '）');
  }
  return { ok: true, attempts: results };
}