import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { stopAsrServer } from './voice-clone.js';
import { resolveYtDlp } from './voice-core.js';

const GSV_PY = process.env.SING_DEMUCS_PY || 'F:/tts/gsv/Scripts/python.exe';
const SVC_PY = process.env.SING_SVC_PY || 'F:/tts/svc/Scripts/python.exe';
const SVC_DIR = process.env.SING_SVC_DIR || 'F:/tts/seed-vc-main';
const SVC_SCRIPT = process.env.SING_SVC_SCRIPT || 'svc_sing.py';
const SVC_CKPT = 'checkpoints/DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2.pth';
const SVC_CFG = 'configs/presets/config_dit_mel_seed_uvit_whisper_base_f0_44k.yml';
const FFMPEG = process.env.FFMPEG_PATH || 'E:/ffmpeg/ffmpeg.exe';
const YTDLP = resolveYtDlp(process.env.YTDLP_PATH);

function run(cmd, args, { cwd, onLog, timeoutMs = 2400000, tailLines = 40, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: env || process.env, windowsHide: true });
    const tail = [];
    let stderrTail = '';
    let done = false;
    const push = (buf) => {
      const text = String(buf);
      for (const line of text.split(/\r?\n/)) {
        const t = line.replace(/\r/g, '').trim();
        if (!t) continue;
        tail.push(t);
        if (tail.length > tailLines) tail.shift();
      }
    };
    const timer = setTimeout(() => {
      if (done) return;
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error('超时：' + path.basename(cmd) + ' 跑了超过 ' + Math.round(timeoutMs / 1000) + 's'));
    }, timeoutMs);
    child.stdout.on('data', push);
    child.stderr.on('data', (b) => { stderrTail = (stderrTail + String(b)).slice(-2000); push(b); });
    child.on('error', (e) => { clearTimeout(timer); done = true; reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      done = true;
      if (code === 0) resolve({ code, tail });
      else reject(new Error(path.basename(cmd) + ' 退出码 ' + code + '：' + (tail.slice(-6).join(' | ') || stderrTail.slice(-400))));
    });
  });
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
    const { tail } = await run(FFMPEG, ['-hide_banner', '-nostats', '-i', file, '-af', 'silencedetect=noise=-40dB:d=0.35', '-f', 'null', '-'], { tailLines: 1200, timeoutMs: 180000 });
    const text = tail.join('\n');
    const starts = [...text.matchAll(/silence_start:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]));
    const ends = [...text.matchAll(/silence_end:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]));
    let start = 0;
    let end = dur;
    // 开头就是静音 → 第一段静音结束的位置就是人声起点
    if (starts.length && starts[0] <= 0.4 && ends.length) start = Math.max(0, ends[0] - 0.15);
    // 结尾那段静音（在时长后 60% 之后）→ 人声结束点
    const lastStart = starts.length ? starts[starts.length - 1] : -1;
    if (lastStart > dur * 0.6) end = Math.min(dur, lastStart + 0.15);
    if (!(end > start)) { start = 0; end = dur; }
    return { start, end };
  } catch {
    return { start: 0, end: dur };
  }
}

async function findCutPoints(file, total, segSec) {
  const marks = [];
  try {
    const { tail } = await run(FFMPEG, ['-hide_banner', '-nostats', '-i', file, '-af', 'silencedetect=noise=-38dB:d=0.25', '-f', 'null', '-'], { tailLines: 6000, timeoutMs: 240000 });
    const text = tail.join('\n');
    const starts = [...text.matchAll(/silence_start:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]));
    const ends = [...text.matchAll(/silence_end:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]));
    for (let i = 0; i < starts.length; i++) {
      const s = Math.max(0, starts[i]);
      const e = (ends[i] != null && ends[i] > s) ? Math.min(total, ends[i]) : Math.min(total, s + 1.2);
      if (e > s) marks.push([s, e]);
    }
  } catch {}
  const cuts = [];
  let cursor = 0;
  let guard = 0;
  while (total - cursor > segSec - 0.5 && guard++ < 40) {
    // 硬约束：这一段必须 ≤ segSec，所以在 [cursor+segSec-8, cursor+segSec] 的静音里挑最靠后的
    const lo = cursor + 8;
    const hi = cursor + segSec - 0.3;
    let best = null;
    for (const [s, e] of marks) {
      const mid = (s + e) / 2;
      if (mid <= lo || mid > hi) continue;
      if (best == null || mid > best) best = mid;
    }
    const cut = best == null ? cursor + segSec - 0.3 : best;
    cuts.push(Math.round(cut * 100) / 100);
    cursor = cut;
  }
  // 尾巴太短（<12s）就别单独占一条：把最后两段对半分
  if (cuts.length) {
    const tail = total - cuts[cuts.length - 1];
    if (tail < 12) {
      if (cuts.length >= 2) {
        const prev = cuts[cuts.length - 2];
        cuts[cuts.length - 1] = Math.round((prev + (total - prev) / 2) * 100) / 100;
      } else {
        cuts[0] = Math.round((total / 2) * 100) / 100;
      }
    }
  }
  return cuts;
}

export function listSongModes() {
  return ['vocal（直接给一段人声/干声）', 'song（给整首歌，自动去伴奏）'];
}

export async function singSong(root, opts = {}) {
  const onLog = typeof opts.onLog === 'function' ? opts.onLog : () => {};
  // 常驻转写服务占 1.5G 左右显存，唱转（SVC）峰值很高，开唱前先把它关掉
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

  // 1) 拿到输入音频
  let input = null;
  if (/^https?:\/\//i.test(rawSource)) {
    onLog('[sing] 下载音源 ' + rawSource.slice(0, 100));
    const outTpl = path.join(work, 'src.%(ext)s');
    // yt-dlp 是 PyInstaller 单文件包，启动时必须能建临时目录；桥接进程的 TEMP 偶尔不可用（PYI: Could not create temporary directory）
    const tmpDir = path.join(work, 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const dlEnv = { ...process.env, TMP: tmpDir, TEMP: tmpDir, TMPDIR: tmpDir };
    const dlArgs = ['--no-playlist', '-f', 'bestaudio/best', '--extract-audio', '--audio-format', 'wav', '--audio-quality', '0', '-o', outTpl, rawSource];
    try {
      // 优先用 venv 里的 python 模块（桥接进程里 PyInstaller 单文件版偶发 "Could not create temporary directory"）
      await run(GSV_PY, ['-m', 'yt_dlp', ...dlArgs], { onLog, timeoutMs: 900000, env: dlEnv });
    } catch (error) {
      onLog('[sing] python -m yt_dlp 失败，改用 exe：' + String(error?.message ?? error).slice(0, 120));
      await run(YTDLP, dlArgs, { onLog, timeoutMs: 900000, env: dlEnv });
    }
    input = newestFile(work, '.wav');
    if (!input) throw new Error('下载失败：没拿到音频文件');
  } else {
    const abs = path.isAbsolute(rawSource) ? rawSource : path.join(root, rawSource);
    if (!fs.existsSync(abs)) throw new Error('找不到音频文件：' + path.basename(abs));
    input = abs;
  }
  const srcSeconds = await probeSeconds(input);
  onLog('[sing] 素材 ' + path.basename(input) + '，' + srcSeconds + 's');

  // 2) 掐长度：默认清唱，所以多留一截前奏余量，等下按人声起点重新裁
  const wantSeparate = opts.separate !== false;
  const cutLen = Math.min(600, maxSeconds + (wantSeparate ? 45 : 0));
  const cut = path.join(work, 'cut.wav');
  await run(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-i', input, '-t', String(cutLen), '-ar', '44100', '-ac', '2', cut]);
  let vocal = cut;

  // 3) 去伴奏（清唱：只留人声干轨，不带任何伴奏；纯干声素材可传 separate=false）
  if (wantSeparate) {
    const sepc = path.join(work, 'sep');
    const sep = path.join(sepc, 'htdemucs', 'cut', 'vocals.wav');
    const sepBase = ['-m', 'demucs.separate', '--two-stems', 'vocals', '-n', 'htdemucs', '-j', '1', '-o', sepc];
    const gpuEnv = { ...process.env, CUDA_VISIBLE_DEVICES: '0', TORCH_HOME: 'F:/tts/torch-home' };
    let sepOk = false;
    onLog('[sing] 分离人声（demucs·cuda）');
    try {
      await run(GSV_PY, [...sepBase, '-d', 'cuda', cut], { onLog, timeoutMs: 1800000, env: gpuEnv });
      if (fs.existsSync(sep) && fs.statSync(sep).size > 10000) { sepOk = true; onLog('[sing] demucs 用 cuda 完成'); }
    } catch (e) {
      onLog('[sing] demucs·cuda 失败（只剩 GPU 一条路）：' + String(e?.message ?? e).slice(0, 160));
    }
    if (sepOk) vocal = sep;
    else onLog('[sing] 人声分离没出结果，直接用原音');
  }

  // 3.5) 跳过前奏/开嗓空白：从第一声人声开始，别让她前面干等一片静音
  const win = await findVoiceWindow(vocal);
  if (win && win.end > win.start + 1) {
    const take = Math.min(maxSeconds, win.end - win.start);
    if (win.start > 0.25 || take < maxSeconds - 0.5) {
      const trimmed = path.join(work, 'trim.wav');
      await run(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-ss', win.start.toFixed(2), '-i', vocal, '-t', take.toFixed(2), '-ar', '44100', '-ac', '2', trimmed]);
      vocal = trimmed;
      onLog('[sing] 跳过前奏 ' + win.start.toFixed(1) + 's，取 ' + take.toFixed(1) + 's 人声');
    }
  }

  // 4) 换成她的嗓子
  const ref = resolveVoiceRef(root, voiceName);
  onLog('[sing] 唱转 → ' + path.basename(path.dirname(ref)) + '（' + path.basename(ref) + '）');
  const outDir = path.join(work, 'out');
  fs.mkdirSync(outDir, { recursive: true });
  const t0 = Date.now();
  const res = await run(SVC_PY, [SVC_SCRIPT, vocal, ref, outDir, '--checkpoint', SVC_CKPT, '--config', SVC_CFG], { cwd: SVC_DIR, timeoutMs: 2400000, env: { ...process.env, CUDA_VISIBLE_DEVICES: '0', PYTORCH_CUDA_ALLOC_CONF: 'max_split_size_mb:512' } });
  const produced = newestFile(outDir, '.wav');
  if (!produced) throw new Error('唱转没产出文件：' + res.tail.slice(-4).join(' | '));
  const cost = Math.round((Date.now() - t0) / 1000);

  // 5) 落到语音库，等她用 qq_send_voice 发
  const libDir = path.resolve(root, 'audio');
  fs.mkdirSync(libDir, { recursive: true });
  const base = sanitizeName(opts.name || ('sing-' + new Date().toISOString().slice(5, 19).replace(/[:T]/g, '')));
  const target = path.join(libDir, base + '.wav');
  await run(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-i', produced, '-ar', '44100', '-ac', '2', '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11', target]);
  const outSeconds = await probeSeconds(target);
  const totalBytes = fs.statSync(target).size;

  // 6) 整首歌切成 ≤segmentSeconds 一段，每段一条语音条
  const segments = [];
  if (wantSplit && outSeconds > segmentSeconds + 5) {
    const cuts = await findCutPoints(target, outSeconds, segmentSeconds);
    const marks = [0, ...cuts, outSeconds];
    for (let i = 0; i < marks.length - 1; i++) {
      const s = marks[i];
      const e = marks[i + 1];
      if (e - s < 1.5) continue;
      const segName = base + '-' + (segments.length + 1) + '.wav';
      const segPath = path.join(libDir, segName);
      await run(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-ss', s.toFixed(2), '-to', e.toFixed(2), '-i', target, '-ar', '44100', '-ac', '2', segPath]);
      const segSeconds = await probeSeconds(segPath);
      segments.push({ name: segName, seconds: segSeconds, bytes: fs.statSync(segPath).size, start: Math.round(s * 10) / 10 });
    }
    if (segments.length > 1) {
      try { fs.rmSync(target, { force: true }); } catch {}
      onLog('[sing] 切成 ' + segments.length + ' 段语音条（每段 ≤' + segmentSeconds + 's）');
    } else {
      for (const s of segments) { try { fs.rmSync(path.join(libDir, s.name), { force: true }); } catch {} }
      segments.length = 0;
    }
  }
  try { fs.rmSync(work, { recursive: true, force: true }); } catch {}

  if (segments.length) {
    const bytes = segments.reduce((a, s) => a + s.bytes, 0);
    onLog('[sing] 完成 ' + segments.length + ' 段（合计 ' + outSeconds + 's，' + Math.round(bytes / 1024) + 'KB，耗时 ' + cost + 's）');
    return { ok: true, name: segments[0].name, seconds: outSeconds, bytes, segments, costSeconds: cost, voice: path.basename(path.dirname(ref)) };
  }
  onLog('[sing] 完成 ' + base + '.wav（' + outSeconds + 's，' + Math.round(totalBytes / 1024) + 'KB，耗时 ' + cost + 's）');
  return { ok: true, name: base + '.wav', seconds: outSeconds, bytes: totalBytes, segments: [], costSeconds: cost, voice: path.basename(path.dirname(ref)) };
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
