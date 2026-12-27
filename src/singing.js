import { mixSong } from './song-mix.js';
import { separateSong } from './song-separate.js';
import { songConverter } from './song-convert.js';
import { assessSong, chooseSongTake } from './song-takes.js';
import { songStages, pitchStage } from './song-stages.js';
import { planSongPitch } from './song-pitch.js';
import { repairSong } from './song-repair.js';
import { speakerSimilarityEres } from './voice-worker.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { stopAsrServer } from './voice-clone.js';
import { claimSingingLease, releaseGpuLease, stopCloneServiceGraceful, writeGpuLease, readGpuLease, isActiveDrawLease, SING_LEASE_TTL_MS } from './voice-ensure.js';
import { isPythonYtDlp, probeAudio, resolveYtDlp } from './voice-core.js';
import { ffmpegName, resolveFfmpegDir } from './ytdlp-merge.js';
import { resolveSongSource, downloadDirectAudio } from './song-source.js';
import { reviewSinging, resolveSingPython } from './sing-review.js';

// 唱歌链路的 Python 统一走 resolveSingPython：配置 svcPython > SING_SVC_PY > SING_DEMUCS_PY > 默认。
const songPython = (cfg = {}) => resolveSingPython({ cfgPython: cfg?.svcPython });

// 唱转（seed-vc）的路径：以前四项全是模块级常量，2026-12 磁盘上 seed-vc-main
// 被整个挪走后唱歌链路直接 spawn 失败，日志只有一行 ENOENT，自检还是绿的。
// 现在允许 config.json 的 socialV2.singing 覆盖，并且开唱前做一次硬校验。
const SVC_DEFAULTS = {
  dir: 'F:/tts/seed-vc-main',
  python: 'F:/tts/gsv/Scripts/python.exe',
  script: 'svc_sing.py',
  checkpoint: 'checkpoints/DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2.pth',
  config: 'configs/presets/config_dit_mel_seed_uvit_whisper_base_f0_44k.yml'
};

/**
 * 解析唱转要用的五个路径（配置 > 环境变量 > 默认）。
 * @param {object} cfg config.json 里的 socialV2.singing。
 * @returns {{dir:string, python:string, script:string, checkpoint:string, config:string}}
 */
export function svcPaths(cfg = {}, env = process.env) {
  const pick = (key, envName) => String(cfg[key] || env[envName] || SVC_DEFAULTS[key[3].toLowerCase() + key.slice(4)]);
  return {
    dir: pick('svcDir', 'SING_SVC_DIR'),
    python: resolveSingPython({ cfgPython: cfg.svcPython, env }),
    script: pick('svcScript', 'SING_SVC_SCRIPT'),
    checkpoint: pick('svcCheckpoint', 'SING_SVC_CKPT'),
    config: pick('svcConfig', 'SING_SVC_CFG')
  };
}

/**
 * 开唱前的硬校验：脚本、权重、配置三个文件必须真的在盘上。
 * 缺一个就直接抛清晰错误，别等到 spawn 报 ENOENT 才让人猜。
 * @param {ReturnType<typeof svcPaths>} p
 * @param {string} root
 */
export function assertSvcReady(p, root = '') {
  const script = path.isAbsolute(p.script) ? p.script : path.join(p.dir, p.script);
  const ckpt = path.isAbsolute(p.checkpoint) ? p.checkpoint : path.join(p.dir, p.checkpoint);
  const cfgFile = path.isAbsolute(p.config) ? p.config : path.join(p.dir, p.config);
  const missing = [];
  if (!fs.existsSync(p.dir)) missing.push('仓库目录 ' + p.dir);
  if (!fs.existsSync(script)) missing.push('推理脚本 ' + script);
  if (!fs.existsSync(ckpt)) missing.push('唱转权重 ' + path.basename(ckpt));
  if (!fs.existsSync(cfgFile)) missing.push('模型配置 ' + path.basename(cfgFile));
  if (!fs.existsSync(p.python)) missing.push('python ' + p.python);
  if (missing.length) {
    throw new Error('唱转环境不完整，缺：' + missing.join('；') + '。修好后重试（F:/tts/seed-vc-main 需要 svc_sing.py + checkpoints 权重 + configs 预设）');
  }
  return { script, ckpt, cfgFile };
}
const FFMPEG_DIR = resolveFfmpegDir();
const FFMPEG = FFMPEG_DIR ? path.join(FFMPEG_DIR, ffmpegName()) : process.env.FFMPEG_PATH || 'ffmpeg';
const SONG_RATE = 44100;

export function run(cmd, args, { cwd, onLog, timeoutMs = 2400000, tailLines = 40, env, forwardOutput = false, onClose } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: env || process.env, windowsHide: true });
    const tail = [];
    let stderrTail = '';
    let settled = false;
    let timeoutError = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const push = (buf) => {
      const text = String(buf);
      for (const line of text.split(/\r\n|\n|\r/)) {
        const t = line.replace(/\r/g, '').trim();
        if (!t) continue;
        tail.push(t);
        if (tail.length > tailLines) tail.shift();
        if (forwardOutput && typeof onLog === 'function') onLog(t);
      }
    };
    const timer = setTimeout(() => {
      if (settled || timeoutError) return;
      const detail = tail.slice(-6).join(' | ') || stderrTail.slice(-400);
      timeoutError = new Error('超时：' + path.basename(cmd) + ' 跑了超过 ' + Math.round(timeoutMs / 1000) + 's' + (detail ? '：' + detail : ''));
      timeoutError.timedOut = true;
      timeoutError.timeoutMs = timeoutMs;
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    child.stdout.on('data', push);
    child.stderr.on('data', (b) => { stderrTail = (stderrTail + String(b)).slice(-2000); push(b); });
    child.on('error', (e) => {
      if (timeoutError) return;
      finish(reject, e);
    });
    child.on('close', (code) => {
      try { if (typeof onClose === 'function') onClose(code); } catch {}
      if (timeoutError) { finish(reject, timeoutError); return; }
      if (code === 0) finish(resolve, { code, tail });
      else finish(reject, new Error(path.basename(cmd) + ' 退出码 ' + code + '：' + (tail.slice(-6).join(' | ') || stderrTail.slice(-400))));
    });
  });
}

/**
 * 让 ComfyUI 卸载模型、把显存和内存交出来。
 *
 * 这台机器只有 8GB 显存，ComfyUI 常驻能把 7GB 吃掉。唱歌要过两道 GPU 重活
 * （demucs 分离人声 + SVC 唱转），抢不到显存就是
 * `torch.OutOfMemoryError ... only 111MB is free`，Windows 上还会连带
 * `os error 1455 页面文件太小`。开唱前先让 ComfyUI 松手，比事后重试便宜得多。
 * @param {(m: string) => void} onLog
 */
async function freeComfyMemory(onLog = () => {}) {
  const base = String(process.env.COMFYUI_BASE || 'http://127.0.0.1:8188').replace(/\/+$/, '');
  const drawBusy = () => {
    try { return isActiveDrawLease(readGpuLease()); } catch { return false; }
  };
  // 画图租约活跃时绝不卸载模型：画图正在用显存和模型。
  if (drawBusy()) {
    onLog('[sing] 正在画图，暂不卸载 ComfyUI 模型');
    return false;
  }
  // 租约可能滞后（画图刚起还没写租约），顺手看 ComfyUI /queue 有没有 running/pending；
  // 读队列失败（超时/旧版本）按旧行为继续尝试 /free。
  try {
    const qres = await fetch(base + '/queue', { signal: AbortSignal.timeout(3000) });
    if (qres.ok) {
      const q = await qres.json();
      const busy = (Array.isArray(q?.queue_running) ? q.queue_running.length : 0)
        + (Array.isArray(q?.queue_pending) ? q.queue_pending.length : 0);
      if (busy > 0) {
        onLog('[sing] 正在画图，暂不卸载 ComfyUI 模型');
        return false;
      }
    }
  } catch { /* 读不到队列按旧行为继续 */ }
  // 查队列的几百毫秒里可能又开始画图，POST /free 前再确认一次租约。
  if (drawBusy()) {
    onLog('[sing] 正在画图，暂不卸载 ComfyUI 模型');
    return false;
  }
  try {
    const res = await fetch(base + '/free', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unload_models: true, free_memory: true }),
      signal: AbortSignal.timeout(15000)
    });
    onLog('[sing] 已让 ComfyUI 卸载模型释放显存（HTTP ' + res.status + '）');
    return true;
  } catch (error) {
    onLog('[sing] 释放 ComfyUI 显存失败（继续唱，可能撞 OOM）：' + String(error?.message ?? error).slice(0, 100));
    return false;
  }
}

/**
 * 把「歌名/关键词」解析成可下载的音源链接。
 *
 * 背景：模型经常直接传《海底》这种歌名过来，旧实现把它当本机相对路径，
 * 于是必然抛「找不到音频文件」。这里用 yt-dlp 自带的搜索伪 URL
 * （bilisearch1: / ytsearch1:）反查，不用自己维护一套 B 站 API。
 * @param {string} rawSource 歌名或关键词。
 * @param {{ onLog?: (m: string) => void }} options
 * @returns {Promise<string>} 搜到的第一个 http(s) 链接；搜不到返回空串。
 */
// B 站匿名搜索有频率风控：连发几次就回 HTTP 412 Precondition Failed，
// 冷却 30~45 秒又通（实测：连跑 3 次全 412，等 45 秒后同一条又成功）。
// 所以这里做两件事——搜索之间留冷却、撞 412 等一轮再试；都不是 cookie 能替代的，
// 浏览器里那份 cookie 还被 DPAPI 加密，yt-dlp --cookies-from-browser 直接解不开。
const BILI_COOLDOWN_MS = Number(process.env.SING_BILI_COOLDOWN_MS || 15000);
const BILI_RETRY_WAIT_MS = Number(process.env.SING_BILI_RETRY_MS || 40000);
let lastBiliSearchAt = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 跑一次 yt-dlp 搜索，返回 { url, error }。
 * @param {string} prefix 搜索伪 URL 前缀。
 * @param {string} q 关键词。
 * @returns {Promise<{url: string, error: string}>}
 */
async function ytdlpSearchOnce(prefix, q, extraArgs = [], python = songPython()) {
  try {
    // 一次把标题/时长/链接都打出来，好在本地筛掉「整活视频」和「十小时合辑」。
    // 以前只取最后一个 http 链接，B 站搜索无论搜什么都会给你一个结果——
    // 「zzz不存在的歌名」都能搜到 61 分钟的杂谈，然后被当成原曲跑唱转。
    const { tail } = await run(python, ['-m', 'yt_dlp', '--skip-download', '--no-warnings', '--print', '%(title)s\t%(duration)s\t%(webpage_url)s', ...extraArgs, prefix + q], { timeoutMs: 180000 });
    const tokens = String(q).split(/[\s,，、/|]+/).map((s) => normSongText(s)).filter((s) => s.length >= 2);
    const rows = (tail || []).map((line) => line.split('\t')).filter((p) => p.length >= 3 && /^https?:\/\//i.test(p[2].trim()));
    for (const [title, durRaw, urlRaw] of rows) {
      const dur = Number(durRaw) || 0;
      const url = urlRaw.trim();
      // 单曲通常在 30 秒到 10 分钟之间；超出范围的多半是合集/直播/整活
      if (dur && (dur < 30 || dur > 600)) continue;
      const nt = normSongText(title);
      if (tokens.length && !tokens.some((t) => nt.includes(t))) continue;
      return { url, error: '' };
    }
    if (!rows.length) return { url: '', error: '搜索无结果' };
    return { url: '', error: '搜到的视频都不像这首单曲（标题/时长对不上）' };
  } catch (error) {
    return { url: '', error: String(error?.message ?? error) };
  }
}

/** 归一化歌曲文案：去括号内容、去空白与标点，方便做「是否像同一首歌」的判断。 */
function normSongText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[（(【\[][^）)】\]]*[）)】\]]/g, '')
    .replace(/[\s\-_·・.,，。！!?？'"“”‘’:：/\\]/g, '')
    .replace(/[《》]/g, '');
}

/**
 * 有 B 站 cookie 就带上（放 $DSH_HOME/../qq-bridge/state/cookies/bilibili.txt，
 * Netscape 格式）。must copy: 给 yt-dlp 传 --cookies 时它退出会回写该文件，
 * 直接指向原件有被写坏的风险，这里复制一份临时副本用完即弃。
 * @returns {{args: string[], cleanup: () => void}}
 */
function bilibiliCookieArgs(root) {
  const src = path.join(root, 'state', 'cookies', 'bilibili.txt');
  try {
    if (!fs.existsSync(src)) return { args: [], cleanup: () => {} };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-cookie-'));
    const copy = path.join(dir, 'cookies.txt');
    fs.copyFileSync(src, copy);
    return {
      args: ['--cookies', copy],
      cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
    };
  } catch {
    return { args: [], cleanup: () => {} };
  }
}

async function searchAudioSource(rawSource, { onLog = () => {}, root = '' } = {}) {
  const q = String(rawSource ?? '').replace(/^[《"“]|[》"”]$/g, '').trim();
  if (!q) return '';
  const cookie = bilibiliCookieArgs(root);
  if (cookie.args.length) onLog('[sing] 带上 B站 cookie 搜索');
  const python = process.env.SING_DEMUCS_PY || songPython();

  // 1) B 站优先（同名歌最全、下载快），但要守冷却
  const wait = BILI_COOLDOWN_MS - (Date.now() - lastBiliSearchAt);
  if (wait > 0) {
    onLog('[sing] B站搜索冷却中，等 ' + Math.ceil(wait / 1000) + 's');
    await sleep(wait);
  }
  lastBiliSearchAt = Date.now();
  onLog('[sing] 按歌名搜音源 bilisearch1:' + q);
  let bili = await ytdlpSearchOnce('bilisearch1:', q, cookie.args, python);
  if (bili.url) {
    onLog('[sing] B站搜到音源 ' + bili.url.slice(0, 120));
    cookie.cleanup();
    return bili.url;
  }
  // 412 = 被限流，不是"没有这首歌"：等一轮再试，别急着退到 YouTube
  if (/412|Precondition Failed|352/i.test(bili.error)) {
    onLog('[sing] B站限流（412），' + Math.round(BILI_RETRY_WAIT_MS / 1000) + 's 后重试一次');
    await sleep(BILI_RETRY_WAIT_MS);
    lastBiliSearchAt = Date.now();
    bili = await ytdlpSearchOnce('bilisearch1:', q, cookie.args, python);
    if (bili.url) {
      onLog('[sing] B站重试成功 ' + bili.url.slice(0, 120));
      cookie.cleanup();
      return bili.url;
    }
  }
  onLog('[sing] B站没拿到：' + (bili.error || '无结果').slice(0, 100));

  // 2) 退到 YouTube（国内不稳，但比直接失败强）
  onLog('[sing] 按歌名搜音源 ytsearch1:' + q);
  const yt = await ytdlpSearchOnce('ytsearch1:', q, [], python);
  if (yt.url) {
    onLog('[sing] YouTube 搜到音源 ' + yt.url.slice(0, 120));
    cookie.cleanup();
    return yt.url;
  }
  onLog('[sing] YouTube 也没拿到：' + (yt.error || '无结果').slice(0, 100));
  cookie.cleanup();
  return '';
}

function probeSeconds(file) {
  return new Promise((resolve) => {
    const child = spawn(FFMPEG, ['-hide_banner', '-i', file], { windowsHide: true });
    let err = '';
    child.stderr.on('data', (b) => { err += String(b); });
    child.on('close', () => {
      const m = err.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      if (!m) return resolve(0);
      resolve(Math.round((Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 100) / 100);
    });
    child.on('error', () => resolve(0));
  });
}

/** 读音频的中位基频（只算发声帧）；失败返回 0。用于把原唱音域对齐到她的嗓子。 */
export async function medianF0(file, root, python, execute = run) {
  try {
    const script = path.join(root, 'scripts', 'f0-median.py');
    // run() 返回 { code, tail: string[] }，不是 out 字符串
    const res = await execute(python, [script, file], { timeoutMs: 120000, tailLines: 20 });
    const line = (res.tail || []).slice().reverse().find((x) => String(x).startsWith('{'));
    const got = line ? JSON.parse(line) : null;
    return got && got.ok ? Number(got.medianHz) || 0 : 0;
  } catch {
    return 0;
  }
}

export async function downloadSongAudio(sourceUrl, work, { onLog = () => {}, execute = run, python = process.env.SING_DEMUCS_PY || songPython(), fallback, ffmpegDir = FFMPEG_DIR } = {}) {
  const temp = path.join(work, 'tmp');
  fs.mkdirSync(temp, { recursive: true });
  const options = { timeoutMs: 900000, env: { ...process.env, TMP: temp, TEMP: temp, TMPDIR: temp } };
  const args = ['--no-playlist', '--no-simulate', '--print-to-file', 'before_dl:%(.{track,artist,title})j',
    path.join(work, 'song-meta.jsonl'), '-f', 'bestaudio/best', '--extract-audio', '--audio-format', 'wav', '--audio-quality', '0',
    ...(ffmpegDir ? ['--ffmpeg-location', ffmpegDir] : []), '-o', path.join(work, 'src.%(ext)s'), sourceUrl];
  try {
    await execute(python, ['-m', 'yt_dlp', ...args], options);
  } catch (error) {
    const alternate = fallback ?? resolveYtDlp(process.env.YTDLP_PATH);
    const normalize = file => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
    if (normalize(alternate) === normalize(python)) throw error;
    onLog('[sing] python -m yt_dlp 失败，改用 ' + path.basename(alternate) + '：' + String(error?.message ?? error).slice(-160));
    await execute(alternate, isPythonYtDlp(alternate) ? ['-m', 'yt_dlp', ...args] : args, options);
  }
  const file = newestFile(work, '.wav');
  if (!file) throw new Error('下载失败：没拿到音频文件');
  return file;
}

function newestFile(dir, ext) {
  try {
    const files = fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith(ext));
    if (!files.length) return null;
    files.sort((a, b) => fs.statSync(path.join(dir, b)).mtimeMs - fs.statSync(path.join(dir, a)).mtimeMs);
    return path.join(dir, files[0]);
  } catch {
    return null;
  }
}

async function findVoiceWindow(file) {
  const dur = await probeSeconds(file);
  try {
    const { tail } = await execute(ffmpeg, ['-hide_banner', '-nostats', '-i', file, '-af', 'silencedetect=noise=-40dB:d=0.35', '-f', 'null', '-'], { tailLines: 1200, timeoutMs: 180000 });
    const text = tail.join('\n');
    const starts = [...text.matchAll(/silence_start:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]));
    const ends = [...text.matchAll(/silence_end:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]));
    return songVoiceWindow(dur, starts, ends);
  } catch {
    return { start: 0, end: dur, duration: dur };
  }
}

export function planSongTrim(window, maxSeconds) {
  const { start, end, duration } = window ?? {};
  const valid = start >= 0 && end > start + 1 && end <= duration;
  const offset = valid && start > 0.25 ? start : 0;
  const length = valid ? end - offset : duration;
  const take = length > 0 ? Math.min(maxSeconds, length) : maxSeconds;
  return { offset, take, trim: offset > 0 || !duration || duration > take };
}

export function songVoiceWindow(duration, starts, ends) {
  const dur = Number(duration) || 0;
  if (!(dur > 0)) return { start: 0, end: dur, duration: dur };
  const silenceStarts = Array.isArray(starts) ? starts : [];
  const silenceEnds = Array.isArray(ends) ? ends : [];
  let start = 0;
  let end = dur;
  if (silenceStarts.length && silenceStarts[0] <= 0.4 && silenceEnds.length) start = Math.max(0, silenceEnds[0] - 0.15);
  const trailingStart = silenceStarts.at(-1) ?? -1;
  const lastSilenceEnd = silenceEnds.at(-1) ?? -1;
  if (silenceStarts.length > silenceEnds.length && trailingStart > lastSilenceEnd && trailingStart > dur * 0.6) end = Math.min(dur, trailingStart + 0.15);
  if (!(end > start)) { start = 0; end = dur; }
  return { start, end, duration: dur };
}

async function findCutPoints(file, totalSamples, segmentSeconds, execute = run, ffmpeg = FFMPEG) {
  const total = totalSamples / SONG_RATE;
  const marks = [];
  try {
    // 阈值放宽到 -34dB / 0.18s：原来 -38dB 太苛刻，很多歌一个切点都找不到，
    // 于是退化成在 cursor+segSec-0.3 硬切，经常切在字中间。
    const { tail } = await run(FFMPEG, ['-hide_banner', '-nostats', '-i', file, '-af', 'silencedetect=noise=-34dB:d=0.18', '-f', 'null', '-'], { tailLines: 6000, timeoutMs: 240000 });
    const text = tail.join('\n');
    const starts = [...text.matchAll(/silence_start:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]));
    const ends = [...text.matchAll(/silence_end:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]));
    for (let i = 0; i < starts.length; i++) {
      const s = Math.max(0, starts[i]);
      const e = (ends[i] != null && ends[i] > s) ? Math.min(total, ends[i]) : Math.min(total, s + 1.2);
      if (e > s) marks.push([s, e]);
    }
  } catch {}
  return songCutSamples(totalSamples, segmentSeconds, marks);
}

export function songCutSamples(totalSamples, segmentSeconds, silences = []) {
  const limit = Math.floor(segmentSeconds * SONG_RATE);
  if (!Number.isSafeInteger(totalSamples) || totalSamples <= 0 || !Number.isSafeInteger(limit) || limit <= 0) throw new Error('唱转分段时长无效');
  const cuts = [];
  const midpoints = silences.map(([start, end]) => Math.round((start + end) * SONG_RATE / 2));
  let cursor = 0;
  while (totalSamples - cursor > limit) {
    const remaining = totalSamples - cursor;
    const latest = Math.min(cursor + limit, totalSamples - 5 * SONG_RATE);
    let cut = 0;
    for (const point of midpoints) {
      if (point > cursor + 5 * SONG_RATE && point <= latest && point > cut) cut = point;
    }
    if (!cut) cut = cursor + Math.ceil(remaining / Math.ceil(remaining / limit));
    cuts.push(cut);
    cursor = cut;
  }
  return cuts;
}

export function listSongModes() {
  return ['vocal（直接给一段人声/干声）', 'song（给整首歌，自动去伴奏）'];
}

// 同一时间只允许一首在唱。
//
// 8GB 显存塞不下两个 SVC 进程：她连着点两次「唱」，第一首还没唱转完，第二个
// 进程就起来抢显存，结果两个一起 OOM —— 日志里那种「Tried to allocate 20MB,
// only 111MB free」一半是这么来的。这里串行化，第二首排队等第一首结束。
let singActive = Promise.resolve();
// 长歌续租间隔：租约有效期 15 分钟，每 1/3 有效期刷一次，留足迟滞余量。
const SING_LEASE_RENEW_MS = Math.max(60000, Math.round(SING_LEASE_TTL_MS / 3));

/**
 * 唱歌入口（串行化包装）。
 * @param {string} root 桥接根目录。
 * @param {object} opts 见 {@link singSongCore}。
 * @returns {Promise<object>} 与 singSongCore 相同。
 */
export async function singSong(root, opts = {}) {
  const started = performance.now();
  let workDir = '';
  const previous = singActive;
  let release = () => {};
  singActive = new Promise((resolve) => { release = resolve; });
  let renew = null;
  let leased = false;
  try {
    await previous.catch(() => {});
    // 先登记租约再停 TTS，关闭期间新的合成不会抢显存。
    leased = await claimSingingLease();
    if (!leased) throw new Error('唱歌未拿到显存租约，请稍后再试');
    // 【2026-12-08 补】长歌（>15 分钟）期间必须续租。不续的话 SING_LEASE_TTL_MS 一到，
    // ensureCloneService 会把 sing 租约判成「过期」，半路拉起 TTS 抢显存，唱转直接 OOM。
    renew = setInterval(() => {
      try { writeGpuLease('sing', 'sing-renew'); } catch { /* 续租失败不影响当前这一首 */ }
    }, SING_LEASE_RENEW_MS);
    if (renew.unref) renew.unref();
    return await singSongCore(root, opts, started, (dir) => { workDir = dir; });
  } finally {
    // 顺序不能反：先停续租再交还。反了会在释放之后又被续租写回来，租约永远清不掉。
    if (renew) { clearInterval(renew); renew = null; }
    try {
      if (workDir) { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {} }
      // 唱歌结束（成功或失败）都要交回显存租约，否则 TTS 会一直等它。
      // 按 holder 释放：只交还自己那份 sing 租约，别把期间别人登记的 tts 租约一起抹掉。
      if (leased) releaseGpuLease('sing', 'sing-done');
    } finally {
      release();
    }
  }
}

async function singSongCore(root, opts, started, onWorkDir) {
  const onLog = typeof opts.onLog === 'function' ? opts.onLog : () => {};
  // 常驻转写服务占 1.5G 左右显存，唱转（SVC）峰值很高，开唱前先把它关掉
  // 唱歌是显存大户（demucs + SVC 同时要 2~3GB）。说话服务常驻那 2GB 会让唱转撞 OOM，
  // 所以开唱前先把它停掉；等她下次要说话，voice-ensure 会自己重新拉起（冷启动 6~17 秒）。
  try {
    // 【2026-12-08】改优雅停：先 /control exit 让它把模型和显存放干净，6 秒不退才硬杀。
    const ttsStop = await stopCloneServiceGraceful('唱歌前腾显存');
    onLog(ttsStop.stopped ? '[sing] 已停掉 TTS 语音服务，腾出约 2GB 显存' + (ttsStop.graceful ? '（优雅退出）' : '（强制结束）') : '[sing] TTS 没在跑，无须腾显存');
  } catch { /* 停不掉也不阻塞唱歌 */ }
  try { stopAsrServer(); onLog('[sing] 已释放转写服务显存'); } catch {}
  const rawSource = String(opts.source ?? '').trim();
  if (!rawSource) throw new Error('缺少歌曲来源：给语音库里的文件、本机音频路径，或者 http(s) 链接');
  const voiceName = String(opts.voice ?? '').trim();
  // 允许整首歌：默认 300 秒（5 分钟），上限 600 秒；要短片段自己传 maxSeconds
  const maxSeconds = Math.min(600, Math.max(8, Number(opts.maxSeconds) || 300));
  // 分段上限（QQ 语音条每条 ≤60 秒最稳），默认 60
  const segmentSeconds = Math.min(120, Math.max(15, Number(opts.segmentSeconds) || 60));
  const wantSplit = opts.split !== false;
  const workRoot = path.join(root, 'state', 'sing-work');
  const work = path.join(workRoot, Date.now().toString(36));
  fs.mkdirSync(work, { recursive: true });
  if (typeof onWorkDir === 'function') onWorkDir(work);
  // 2026-11-05 审计修复：sing-work 以前只在成功路径末尾删当前目录，中途失败/被杀
  // 就永久留在盘上（实测残留 1.35GB / 8 个目录，无任何清理逻辑）。
  // 每次开唱顺手扫掉 12 小时前的旧目录：唱歌最长 10 分钟，12 小时足够安全。
  try {
    const cutoff = Date.now() - 12 * 60 * 60 * 1000;
    for (const name of fs.readdirSync(workRoot)) {
      const full = path.join(workRoot, name);
      if (full === work) continue;
      try {
        const st = fs.statSync(full);
        if (st.isDirectory() && st.mtimeMs < cutoff) {
          fs.rmSync(full, { recursive: true, force: true });
          if (typeof onLog === 'function') onLog('[sing] 清理旧工作目录 ' + name);
        }
      } catch { /* 单个目录删不掉不影响本次唱歌 */ }
    }
  } catch { /* workRoot 读不了就算了 */ }

  const stage = songStages(root, onLog);
  const fetchTrack = async (url, get, withMeta = false) => {
    const targets = { audio: path.join(work, 'download.wav') };
    if (withMeta) targets.meta = path.join(work, 'song-meta.jsonl');
    const result = await stage(withMeta ? 'source-track' : 'source', { url, maxSeconds, day: Math.floor(Date.now() / 86400000) }, [], targets,
      async () => {
        const audio = await get();
        if (!withMeta) return { audio };
        if (!fs.existsSync(targets.meta)) fs.writeFileSync(targets.meta, '{}');
        return { audio, meta: targets.meta };
      });
    return result.audio;
  };

  // 1) 拿到输入音频：链接直接用；不是链接就先当本机路径认，认不到再当歌名去搜
  let input = null;
  let sourceUrl = /^https?:\/\//i.test(rawSource) ? rawSource : '';
  let sourceMeta = null;
  let requestedTitle = '';
  if (!sourceUrl) {
    const abs = path.isAbsolute(rawSource) ? rawSource : path.join(root, rawSource);
    let isFile = false;
    try { isFile = fs.statSync(abs).isFile(); } catch { isFile = false; }
    if (isFile) {
      input = abs;
    } else {
      // 找歌顺序（2026-11-11 重做）：
      //   官方音源（网易云/QQ音乐/酷狗/Meting）→ B站·YouTube 原唱音轨 → 近似版本
      // 旧实现直接从 B 站第一个视频抽音频，翻录、慢速版、切片都会被当成原曲。
      const direct = path.join(work, 'direct.wav');
      const takeDirect = async (h) => {
        onLog('[sing] 拉官方音源 ' + h.provider + ' · ' + h.title + ' - ' + h.artist);
        input = await fetchTrack(h.url, async () => {
          await downloadDirectAudio({ url: h.url, headers: h.headers, out: direct, maxSeconds: maxSeconds + 60, onLog });
          return direct;
        });
        sourceMeta = h;

      };
      const hit = await resolveSongSource(rawSource, { onLog, root });
      if (hit && !hit.fallback) {
        await takeDirect(hit);
      } else {
        const guess = await searchAudioSource(rawSource, { onLog, root });
        if (guess) {
          requestedTitle = rawSource;
          sourceUrl = guess;
        } else if (hit) {
          onLog('[sing] 官方源和 B站都没拿到，退用近似版本：' + hit.title);
          await takeDirect(hit);
        } else {
          throw new Error('没找到「' + String(rawSource).slice(0, 40) + '」的音源：给 B站/YouTube 链接，或本机音频路径');
        }
      }
    }
  }
  if (!input && sourceUrl) {
    onLog('[sing] 下载音源 ' + sourceUrl.slice(0, 100));
    input = await fetchTrack(sourceUrl, () => downloadSongAudio(sourceUrl, work, { onLog }), true);
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(work, 'song-meta.jsonl'), 'utf8').trim().split(/\r?\n/).at(-1));
      sourceMeta = { provider: 'link', title: meta.track || requestedTitle || meta.title, artist: meta.artist, fallback: true };
    } catch { sourceMeta = {provider:'link',title:requestedTitle}; }
  }
  if (!sourceMeta && !sourceUrl && opts.onSource) {
    try {
      const probe = FFMPEG_DIR ? path.join(FFMPEG_DIR, process.platform==='win32'?'ffprobe.exe':'ffprobe') : 'ffprobe';
      const { tail } = await run(probe,['-v','error','-show_entries','format_tags=title,artist','-of','json',input],{timeoutMs:5000});
      const tags = JSON.parse(tail.join('')).format?.tags;
      if (tags) sourceMeta = {provider:'local',title:tags.title,artist:tags.artist,fallback:true};
    } catch { /* 不把本机路径当作歌名 */ }
  }
  const srcSeconds = await probeSeconds(input);
  if (opts.onSource) await opts.onSource(sourceMeta || {});
  onLog('[sing] 素材 ' + path.basename(input) + '，' + srcSeconds + 's');
  // 唱转/审核/人声分离共用同一份 singing 配置里的 svcPython，避免各调各的 Python。
  const singCfg = readSingingConfig(root);
  const svc = svcPaths(singCfg);

  // 2) 掐长度：默认清唱，所以多留一截前奏余量，等下按人声起点重新裁
  const wantSeparate = opts.separate !== false;
  const cutLen = Math.min(600, maxSeconds + (wantSeparate ? 45 : 0));
  const cut = path.join(work, 'cut.wav');
  await run(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-i', input, '-t', String(cutLen), '-ar', '44100', '-ac', '2', cut]);
  let vocal = cut;
  // 伴奏轨（demucs 的 no_vocals）：以前只分离不混回，成品一直是清唱。
  let inst = null;

  // 3) 去伴奏（清唱：只留人声干轨，不带任何伴奏；纯干声素材可传 separate=false）
  // 先抢显存：ComfyUI 常驻能占掉 7/8GB，不腾出来 demucs 和 SVC 都会 OOM。
  await freeComfyMemory(onLog);
  if (wantSeparate) {
    const stems = await stage('demucs', { models: ['htdemucs_ft', 'htdemucs'] }, [cut, path.join(root, 'src/song-separate.js')],
      { vocal: path.join(work, 'vocals.wav'), inst: path.join(work, 'bed.wav') },
      () => separateSong({ cut, work, run, GSV_PY: process.env.SING_DEMUCS_PY || svc.python, onLog }));
    ({ vocal, inst } = stems);
  }

  // 3.5) 跳过前奏/开嗓空白：从第一声人声开始，别让她前面干等一片静音
  const { offset, take, trim } = planSongTrim(await findVoiceWindow(vocal), maxSeconds);
  if (trim) {
    const trimTrack = async (file, name) => {
      const trimmed = path.join(work, name);
      await run(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-ss', offset.toFixed(6), '-i', file, '-t', take.toFixed(6), '-ar', '44100', '-ac', '2', trimmed]);
      return trimmed;
    };
    vocal = await trimTrack(vocal, 'trim.wav');
    if (inst) {
      try { inst = await trimTrack(inst, 'inst-trim.wav'); }
      catch (error) {
        onLog('[sing] 伴奏对齐失败（改用人声原轨）：' + String(error?.message ?? error).slice(0, 100));
        inst = null;
      }
    }
    onLog('[sing] 跳过前奏 ' + offset.toFixed(1) + 's，取 ' + take.toFixed(1) + 's 人声');
  }

  const baseRef = resolveVoiceRef(root, voiceName);
  const herVoiceName = path.basename(path.dirname(baseRef));
  const wantReview = opts.review !== false && singCfg.review !== false;
  const minScore = Math.max(1, Math.min(100, Number(opts.reviewMinScore) || Number(singCfg.minScore) || 78));

  // 唱转参数可配：以前全部写死（30 步 / cfg 0.7），没法按歌调。
  // config.socialV2.singing.diffusionSteps / inferenceCfgRate / autoPitch 可覆盖。
  const svcSteps = Math.max(10, Math.min(60, Number(singCfg.diffusionSteps) || 40));
  const svcCfgRate = Math.max(0.4, Math.min(1.0, Number(singCfg.inferenceCfgRate) || 0.7));
  const autoPitch = singCfg.autoPitch !== false;

  // 唱转引擎就位情况先验一遍：脚本/权重/配置/python 缺哪个当场报清楚。
  const svcReady = assertSvcReady(svc, root);
  onLog('[sing] 唱转引擎 ' + svc.dir + ' · ' + path.basename(svcReady.ckpt));

  let inferenceMs = 0;
  const convert = songConverter({ work, svc, svcReady, svcSteps, cfgRate: svcCfgRate, run, onLog,
    stage, newestFile, recordTime: ms => { inferenceMs += ms; } });
  const maxSemi = Math.min(4, Math.max(0, Number(singCfg.autoPitchMaxSemi ?? 3) || 0));
  const { ref, pitchShift, range } = await pitchStage(stage, planSongPitch, {
    root, python: svc.python, vocal, ref: baseRef, maxSemi, autoPitch,
    style: opts.style || singCfg.style || '', onLog
  }, work);

  // 【2026-12-01 修·跑调根因】音域匹配原来只把 --semi-tone-shift 给了唱转，伴奏轨原封不动，
  // 于是「人声升 3 半音、伴奏还是原调」，混出来整首跑调。
  // 现在在唱转前就把伴奏对齐到同一个调，审核（拿伴奏当参照）和混音都用这一版。
  // asetrate 改音高会同时改速度，再用 atempo 把时长拉回来：时长不变、音高 ×factor。
  if (inst && pitchShift) {
    const factor = Math.pow(2, pitchShift / 12);
    const shifted = path.join(work, 'inst-shift.wav');
    try {
      await run(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-i', inst,
        '-af', 'asetrate=44100*' + factor.toFixed(6) + ',aresample=44100:resampler=soxr,atempo=' + (1 / factor).toFixed(6),
        '-ar', '44100', '-ac', '2', shifted]);
      inst = shifted;
      onLog('[sing] 伴奏同步移调 ' + pitchShift + ' 半音（否则人声升调、伴奏原调，成品跑调）');
    } catch (error) {
      onLog('[sing] 伴奏移调失败，改为不混伴奏免得跑调：' + String(error?.message ?? error).slice(0, 100));
      inst = null;
    }
  }

  onLog('[sing] 唱转 → ' + herVoiceName + '（' + path.basename(ref) + '，' + svcSteps + ' 步 / cfg ' + svcCfgRate + '）');
  const initial = await convert(vocal, ref, 'her', pitchShift);
  const retryCfg = svcCfgRate >= 0.75 ? svcCfgRate - 0.08 : svcCfgRate + 0.08;
  const duration = await probeSeconds(vocal);
  const short = duration > 0 && duration <= (Number(singCfg.autoCloneMaxSeconds) || 180);
  const budget = () => performance.now() - started < 540000;
  let originalRef;
  async function audit(generated, kind) {
    if (!wantReview) return null;
    const result = await reviewSinging({ root, reference: vocal, generated, inst, minScore, segments: singCfg.reviewSegments, onLog, svcPython: svc.python });
    if (!result.ok) return result;
    const sample = path.join(work, 'check-' + (kind || 'first') + '.wav');
    let similarity = null;
    try {
      await run(FFMPEG, ['-y', '-loglevel', 'error', '-ss', String(Math.max(0, duration / 3 - 4)), '-i', generated,
        '-t', '15', '-af', 'silenceremove=start_periods=1:start_threshold=-48dB', '-ar', '16000', '-ac', '1', sample]);
      const sim = await speakerSimilarityEres(kind === 'original' ? originalRef : ref, [sample], { root, pythonPath: svc.python });
      if (sim.ok) similarity = sim.scores?.[0]?.score ?? null;
      else onLog('[sing] 声纹不可用：' + sim.reason);
    } catch (error) { onLog('[sing] 声纹复核失败：' + error.message); }
    const verdict = assessSong(result, similarity, { minScore, pitchShift, minSpeakerSim: Number(singCfg.minSpeakerSim) || 0.35 });
    onLog('[sing] 目标声纹 ' + similarity + '，综合审核' + (verdict.pass ? '通过' : '未过'));
    return verdict;
  }
  const { produced: lead, review, attempts, voice: voiceUsed } = await chooseSongTake({
    initial, audit, voice: herVoiceName, onLog,
    repair: () => budget() && singCfg.localRepair !== false && repairSong({
      root, python: svc.python, vocal, generated: initial, work, pitchShift, onLog,
      convert: (input, tag) => convert(input, ref, 'local-' + tag, pitchShift, retryCfg)
    }),
    retry: () => short && budget() && convert(vocal, ref, 'retry', pitchShift, retryCfg),
    original: opts.autoCloneOriginal === true && short && (async () => {
      if (!budget()) return null;
      originalRef = await pickOriginalTimbreRef(vocal, work);
      return originalRef && convert(vocal, originalRef, 'orig', pitchShift);
    })
  });
  const sidechain = singCfg.sidechain !== false;
  const mix = await stage('mix', { sidechain, bed: !!inst }, [lead, inst, path.join(root, 'src/song-mix.js')].filter(Boolean),
    { audio: path.join(work, 'mix-cache.wav') }, async () => {
      const audio = await mixSong({ work, produced: lead, inst, sidechain, run, FFMPEG, onLog });
      return inst && path.basename(audio) !== 'mixed.wav' ? { fallback: audio } : { audio };
    });
  const produced = mix.audio || mix.fallback;

  // 5) 落到语音库，等她用 qq_send_voice 发
  const libDir = path.resolve(root, 'audio');
  fs.mkdirSync(libDir, { recursive: true });
  const base = sanitizeName(opts.name || ('sing-' + new Date().toISOString().slice(5, 19).replace(/[:T]/g, '')));
  const output = await exportSongAudio(produced, libDir, base, { maxSeconds, segmentSeconds, split: wantSplit });
  // 原唱音色只是 work/ 里的临时参考，不注册进音色库；这里再把 work 整个删掉，
  // 顺手扫掉任何以 sing-/orig- 开头、又带 .sing-temp 标记的残留嗓目录（安全网，正常为 0）。
  try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
  let tempVoiceRemoved = 0;
  try {
    const voicesDir = path.join(root, 'state', 'voices');
    if (fs.existsSync(voicesDir)) {
      for (const nm of fs.readdirSync(voicesDir)) {
        if (!/^(sing|orig)-/i.test(nm)) continue;
        const dir = path.join(voicesDir, nm);
        try {
          if (!fs.statSync(dir).isDirectory()) continue;
          if (!fs.existsSync(path.join(dir, '.sing-temp'))) continue;
          fs.rmSync(dir, { recursive: true, force: true });
          tempVoiceRemoved += 1;
        } catch { /* 单个删不掉不影响交付 */ }
      }
    }
  } catch {}
  if (tempVoiceRemoved) onLog('[sing] 已清理临时音色 ' + tempVoiceRemoved + ' 个（原唱音色不留在音色库）');
  else if (originalRef) onLog('[sing] 原唱临时参考已清理');

  const brief = reviewBrief(review);
  const sourceInfo = sourceMeta
    ? { provider: sourceMeta.provider, title: sourceMeta.title, artist: sourceMeta.artist, fallback: !!sourceMeta.fallback, bitrate: sourceMeta.bitrate }
    : null;

  const costSeconds = Math.round(performance.now() - started) / 1000;
  const inferenceSeconds = Math.round(inferenceMs) / 1000;
  const label = output.segments.length ? output.segments.length + ' 段' : output.name;
  onLog(`[sing] 完成 ${label}（${output.seconds}s，${Math.round(output.bytes / 1024)}KB，总耗时 ${costSeconds}s，推理 ${inferenceSeconds}s）`);
  return { ok: true, ...output, costSeconds, inferenceSeconds, voice: voiceUsed, attempts, review: brief, source: sourceInfo, pitchShift, range, tempVoiceRemoved };
}

export async function exportSongAudio(input, libDir, base, { maxSeconds, segmentSeconds, split, execute = run, probe = probeAudio, ffmpeg = FFMPEG } = {}) {
  if (!base || /[\\/]/.test(base)) throw new Error('非法音频名称');
  const name = base + '.wav';
  const cap = Math.floor(maxSeconds * SONG_RATE);
  const filters = `loudnorm=I=-16:TP=-1.5:LRA=11,aresample=${SONG_RATE},atrim=end_sample=${cap}`;
  // 全部产物先写到私有临时目录，校验和切分全部通过后才提交到语音库；
  // 任何一步失败只清临时目录和本次新建的文件，绝不动库里已有音频。
  fs.mkdirSync(libDir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(libDir, '.sing-export-'));
  const created = [];
  try {
    const full = path.join(tmp, name);
    await execute(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-i', input, '-ac', '2', '-af', filters, full]);
    const info = await probe(full, { ffmpegPath: ffmpeg, ffprobeOnly: true, tmpDir: tmp });
    const samples = Math.round(info.duration * SONG_RATE);
    if (!info.ok || !samples || info.sampleRate !== SONG_RATE || samples > cap) {
      throw new Error('唱转成品时长校验失败：' + (info.reason || info.duration + 's'));
    }
    const seconds = samples / SONG_RATE;
    const planned = [];
    const segments = [];
    if (!split || seconds <= segmentSeconds) {
      planned.push({ name, temp: full });
    } else {
      const cuts = await findCutPoints(full, samples, segmentSeconds, execute, ffmpeg);
      let start = 0;
      for (const end of [...cuts, samples]) {
        const partName = `${base}-${segments.length + 1}.wav`;
        const temp = path.join(tmp, partName);
        await execute(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-ss', (start / SONG_RATE).toFixed(6), '-i', full,
          '-af', `atrim=end_sample=${end - start}`, temp]);
        const st = fs.statSync(temp, { throwIfNoEntry: false });
        if (!st || !st.size) throw new Error('唱转分段生成失败：' + partName);
        segments.push({ name: partName, seconds: (end - start) / SONG_RATE, bytes: st.size, start: start / SONG_RATE });
        planned.push({ name: partName, temp });
        start = end;
      }
    }

    // 整体先查冲突：任一目标已存在就整体放弃，不覆盖、不误删用户已有音频。
    for (const part of planned) {
      if (fs.existsSync(path.join(libDir, part.name))) throw new Error('目标音频已存在，拒绝覆盖：' + part.name);
    }
    for (const part of planned) {
      const dest = path.join(libDir, part.name);
      try { fs.linkSync(part.temp, dest); }
      catch (error) {
        if (!['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS'].includes(error.code)) throw error;
        fs.copyFileSync(part.temp, dest, fs.constants.COPYFILE_EXCL);
      }
      created.push(dest);
    }
    const bytes = segments.length ? segments.reduce((sum, part) => sum + part.bytes, 0) : fs.statSync(path.join(libDir, name)).size;
    return { name: segments.length ? segments[0].name : name, seconds, bytes, segments };
  } catch (error) {
    for (const file of created) {
      try { fs.unlinkSync(file); } catch {}
    }
    throw error;
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

/**
 * 读 singing 相关配置（config.json 里 socialV2.singing，没有就走默认值）。
 * 支持：review（要不要审）、minScore（及格线）、localRepair（局部重唱）、
 *       reviewSegments（抽样段数）。
 * @param {string} root
 */
function readSingingConfig(root) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
    const got = cfg?.socialV2?.singing;
    return got && typeof got === 'object' ? got : {};
  } catch {
    return {};
  }
}

/**
 * 从原唱干轨里挑一段当「原唱音色」参考。
 *
 * 挑副歌附近（默认 1/3 处）而不是开头：开头常是气声清唱，测不出音色；
 * 副歌能量足、伴奏已经被人声分离拿掉了，直接拿来当 seed-vc 的目标音色最稳。
 * 长度取 10~14 秒——seed-vc 官方推荐区间，太短音色飘，太长白跑显存。
 * @param {string} vocal 原唱人声干轨。
 * @param {string} work 本次工作目录。
 * @returns {Promise<string>} 参考音频路径；拿不到返回空串。
 */
async function pickOriginalTimbreRef(vocal, work) {
  const dur = await probeSeconds(vocal);
  if (!dur || dur < 5) return '';
  const len = Math.min(14, Math.max(6, dur - 1));
  const start = Math.max(0, Math.min(dur - len, dur * 0.33));
  const out = path.join(work, 'orig-timbre.wav');
  await run(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-ss', start.toFixed(2), '-i', vocal, '-t', len.toFixed(2), '-ar', '44100', '-ac', '1', out]);
  try {
    return fs.statSync(out).size > 20000 ? out : '';
  } catch {
    return '';
  }
}

/**
 * 审核结果瘦身：只把能说人话的字段交给上层（mcps 会原样回给模型）。
 * @param {object|null} review
 */
function reviewBrief(review) {
  if (!review) return null;
  if (!review.ok) return { ok: false, error: review.error };
  return {
    ok: true,
    score: review.score,
    verdict: review.verdict,
    pass: review.pass,
    minScore: review.minScore,
    notes: Array.isArray(review.notes) ? review.notes : [],
    durations: review.duration,
    metrics: review.metrics,
    // 和伴奏的调性对齐情况：bestRotate != 0 就是错调，混音会跑调。
    accompaniment: review.accompaniment || null,
    retry: review.retry || null
  };
}

function sanitizeName(name) {
  const s = String(name || '').replace(/[^\w\u4e00-\u9fff-]/g, '').slice(0, 24);
  return s || 'sing';
}

function resolveVoiceRef(root, voiceName) {
  const voicesDir = path.join(root, 'state', 'voices');
  let name = voiceName;
  if (!name) {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
      const ref = cfg?.socialV2?.voice?.tts?.cloneRef;
      if (ref) {
        const abs = path.resolve(root, String(ref));
        if (fs.existsSync(abs)) return abs;
      }
    } catch {}
    name = 'kobo-auto';
  }
  const clean = String(name).replace(/[^\w\u4e00-\u9fff-]/g, '');
  const ref = path.join(voicesDir, clean, 'ref.wav');
  if (!fs.existsSync(ref)) {
    const list = fs.existsSync(voicesDir) ? fs.readdirSync(voicesDir).filter((n) => fs.existsSync(path.join(voicesDir, n, 'ref.wav'))) : [];
    throw new Error('没有这个嗓子：' + clean + '（现有：' + (list.join('、') || '无') + '）');
  }
  return ref;
}
