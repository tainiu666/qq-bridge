// 克隆音色库：列清单 / 切嗓子 / 从链接或本地文件学一个新嗓子。
// 设计意图：桥接的 ttsCfg() 每轮都读内存里的 cfg，所以「切嗓子」= 改 cfg + 回写 config.json，
// 不需要重启桥接；「学嗓子」= 下载→选段→(可选)人声分离→转写→装进 state/voices/<名字>/。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveYtDlp } from './voice-core.js';

export const VOICES_DIR_REL = 'state/voices';
const FFMPEG = process.env.FFMPEG_PATH || 'E:/ffmpeg/ffmpeg.exe';
const GSV_PY = process.env.VOICE_CLONE_PY || 'F:/tts/gsv/Scripts/python.exe';
const YTDLP = resolveYtDlp(process.env.VOICE_YTDLP);
const ASR_PY = 'scripts/voice-asr.py';

function spawnRun(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: opts.cwd, windowsHide: true, env: { ...process.env, ...(opts.env || {}) } });
    let out = '', err = '';
    const timer = setTimeout(() => { try { p.kill(); } catch {} }, opts.timeoutMs || 240000);
    if (p.stdout) p.stdout.on('data', (d) => { out += d.toString(); });
    if (p.stderr) p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ out, err });
      else reject(new Error(path.basename(String(cmd)) + ' 退出码 ' + code + '：' + String(err || out).slice(-300)));
    });
  });
}

export function normalizeVoiceName(raw) {
  const s = String(raw == null ? '' : raw).trim().replace(/[^\w\u4e00-\u9fff-]/g, '');
  if (!s) throw new Error('音色名不能为空（只用中文/字母/数字/下划线/连字符）');
  if (s.length > 24) throw new Error('音色名太长（最多 24 字符）');
  return s;
}

export function listProfiles(root, activeRef) {
  const dir = path.join(root, VOICES_DIR_REL);
  const activeAbs = activeRef ? path.resolve(root, activeRef) : '';
  const items = [];
  let names = [];
  try { names = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch {}
  for (const name of names.sort()) {
    const ref = path.join(dir, name, 'ref.wav');
    if (!fs.existsSync(ref)) continue;
    let prompt = '';
    try { prompt = fs.readFileSync(path.join(dir, name, 'ref.txt'), 'utf8').trim(); } catch {}
    let bytes = 0;
    try { bytes = fs.statSync(ref).size; } catch {}
    items.push({ name, bytes, prompt: prompt.slice(0, 80), active: path.resolve(ref) === activeAbs });
  }
  return items;
}

export function switchPatch(root, name) {
  const n = normalizeVoiceName(name);
  const rel = VOICES_DIR_REL + '/' + n + '/ref.wav';
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) throw new Error('没有这个音色：' + n + '（先用 qq_voice_learn 装一个）');
  const size = fs.statSync(abs).size;
  if (size < 20000) throw new Error('音色 ' + n + ' 的参考音太短（' + size + ' 字节）');
  let prompt = '';
  try { prompt = fs.readFileSync(path.join(root, VOICES_DIR_REL, n, 'ref.txt'), 'utf8').trim(); } catch {}
  return { engine: 'clone', cloneRef: rel, clonePrompt: prompt };
}

async function probeSeconds(file) {
  try {
    const r = await spawnRun(FFMPEG, ['-hide_banner', '-i', file, '-f', 'null', '-'], { timeoutMs: 300000 });
    return pickSeconds(r.err);
  } catch (e) {
    return pickSeconds(String(e && e.message || ''));
  }
}
function pickSeconds(txt) {
  const m = [...String(txt).matchAll(/time=(\d+):(\d+):(\d+\.?\d*)/g)].pop();
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

// 在一段转写里挑「最适合当参考音」的窗口：5~9.5 秒、句间停顿 <= 0.7 秒、每秒字数最多。
export function pickBestWindow(sentences) {
  const list = (Array.isArray(sentences) ? sentences : []).filter((s) => s && Number(s.e) > Number(s.s) && String(s.t || '').trim());
  const cands = [];
  for (let i = 0; i < list.length; i += 1) {
    let text = '';
    for (let j = i; j < list.length && j < i + 4; j += 1) {
      if (j > i && Number(list[j].s) - Number(list[j - 1].e) > 0.7) break;
      text += String(list[j].t);
      const dur = Number(list[j].e) - Number(list[i].s);
      if (dur < 5) continue;
      if (dur > 9.5) break;
      const chars = text.replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, '').length;
      if (chars < 8) continue;
      cands.push({ s: Number(list[i].s), e: Number(list[j].e), dur, text, rate: chars / dur });
    }
  }
  cands.sort((a, b) => b.rate - a.rate);
  const picked = [];
  for (const c of cands) {
    if (picked.some((p) => Math.abs(p.s - c.s) < 12)) continue;
    picked.push(c);
    if (picked.length >= 3) break;
  }
  return picked[0] || (list.length ? { s: Number(list[0].s), e: Math.min(Number(list[0].s) + 8, Number(list[list.length - 1].e)), dur: 8, text: list.map((x) => x.t).join(''), rate: 0 } : null);
}

// 常驻转写服务：funasr 每次重开进程都要重载模型（约 30s），学嗓子时复用同一条进程即可秒出结果。
const asrServer = { proc: null, busy: false, idle: null };

export function stopAsrServer() {
  if (asrServer.idle) { clearTimeout(asrServer.idle); asrServer.idle = null; }
  const p = asrServer.proc;
  asrServer.proc = null;
  asrServer.busy = false;
  if (p) { try { p.kill(); } catch {} }
}

function ensureAsrServer(root, onLog) {
  const cur = asrServer.proc;
  if (cur && !cur.killed && cur.exitCode === null) return cur;
  const p = spawn(GSV_PY, [path.join(root, 'scripts', 'voice-asr-server.py'), 'cuda'], {
    cwd: root,
    windowsHide: true,
    env: { ...process.env, CUDA_VISIBLE_DEVICES: '0', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  p._buf = '';
  p._waiters = [];
  if (p.stdout) {
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (chunk) => {
      p._buf += chunk;
      let idx;
      while ((idx = p._buf.indexOf('\n')) >= 0) {
        const line = p._buf.slice(0, idx).trim();
        p._buf = p._buf.slice(idx + 1);
        if (!line) continue;
        if (line.startsWith('READY')) { p._ready = true; onLog('[voice] 转写服务就绪（' + line.slice(5).trim() + '）'); continue; }
        if (line.startsWith('CUDA_REQUIRED') || line.startsWith('CUDA_FAIL')) { onLog('[voice] 转写服务 CUDA 起不来（现在只跑 GPU）'); continue; }
        let msg = null;
        try { msg = JSON.parse(line); } catch { continue; }
        const w = p._waiters.shift();
        if (w) w.resolve(msg);
      }
    });
  }
  if (p.stderr) p.stderr.on('data', () => {});
  p.on('error', () => {});
  p.on('exit', () => {
    for (const w of p._waiters) w.reject(new Error('转写服务已退出'));
    p._waiters = [];
    if (asrServer.proc === p) asrServer.proc = null;
  });
  asrServer.proc = p;
  // 预热后如果一直没人用，15 分钟自己退，别白占显存
  if (asrServer.idle) clearTimeout(asrServer.idle);
  asrServer.idle = setTimeout(() => stopAsrServer(), 900000);
  if (asrServer.idle.unref) asrServer.idle.unref();
  return p;
}

let asrChain = Promise.resolve();
function asrLock(fn) {
  const run = asrChain.then(fn, fn);
  asrChain = run.then(() => {}, () => {});
  return run;
}

async function asrViaServer(root, audio, sentence, onLog) {
  return asrLock(() => asrViaServerLocked(root, audio, sentence, onLog));
}

async function asrViaServerLocked(root, audio, sentence, onLog) {
  const p = ensureAsrServer(root, onLog);
  try {
    const msg = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('转写超时')), 240000);
      p._waiters.push({
        resolve: (m) => { clearTimeout(timer); resolve(m); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try { p.stdin.write(JSON.stringify({ audio, sentence }) + '\n'); } catch (e) { clearTimeout(timer); reject(e); }
    });
    if (!msg || !msg.ok) throw new Error(String((msg && msg.error) || '转写失败'));
    return Array.isArray(msg.out) ? msg.out : [];
  } finally {
    if (asrServer.idle) clearTimeout(asrServer.idle);
    asrServer.idle = setTimeout(() => stopAsrServer(), 600000);
    if (asrServer.idle.unref) asrServer.idle.unref();
  }
}

async function asr(root, audio, outJson, { sentence = false, device = 'cuda', onLog = () => {} } = {}) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const out = await asrViaServer(root, audio, sentence, onLog);
      if (attempt > 0) onLog('[voice] 转写服务重建后成功');
      onLog('[voice] 转写用常驻服务（' + device + '），' + out.length + ' 段');
      return out;
    } catch (e) {
      onLog('[voice] 常驻转写失败（' + String((e && e.message) || e).slice(0, 100) + '）' + (attempt === 0 ? '，重启服务再试一次' : ''));
      stopAsrServer();
    }
  }
  onLog('[voice] 常驻转写两次都没成，改一次性转写');
  const args = [path.join(root, ASR_PY), '--audio', audio, '--out', outJson];
  if (sentence) args.push('--sentence');
  if (device) args.push('--device', device);
  const res = await spawnRun(GSV_PY, args, { timeoutMs: 900000, cwd: root, env: { CUDA_VISIBLE_DEVICES: '0' } });
  if (/CUDA_FAIL/i.test(String(res.out) + String(res.err))) throw new Error('转写只跑 GPU，但 CUDA 起不来（看日志 CUDA_FAIL）');
  onLog('[voice] 转写用 ' + device);
  return JSON.parse(fs.readFileSync(outJson, 'utf8'));
}

export async function learnAndInstall(root, opts = {}) {
  const name = normalizeVoiceName(opts.name);
  const src = String(opts.source == null ? '' : opts.source).trim();
  if (!src) throw new Error('source 不能为空：给本地音频路径或 http(s) 链接');
  const onLog = typeof opts.onLog === 'function' ? opts.onLog : () => {};
  const work = path.join(root, VOICES_DIR_REL, '_raw', name + '-' + Date.now().toString(36));
  fs.mkdirSync(work, { recursive: true });
  // 先把转写服务拉起来预热：加载模型的几十秒和下载/分离重叠，省总时长
  try { ensureAsrServer(root, onLog); } catch {}
  const isUrl = /^https?:\/\//i.test(src);
  const media = path.join(work, 'src.wav');
  if (isUrl) {
    onLog('[voice] 下载素材 ' + src.slice(0, 100));
    // PyInstaller 单文件版 yt-dlp 在桥接进程里启动时会报 "Could not create temporary directory"，
    // 所以：临时目录显式指到 work/tmp，且优先用 venv 里的 python -m yt_dlp，失败了再回退 exe。
    const tmpDir = path.join(work, 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const dlEnv = { ...process.env, TMP: tmpDir, TEMP: tmpDir, TMPDIR: tmpDir };
    const pipeToWav = (cmd, args) => new Promise((resolve, reject) => {
      try { fs.rmSync(media, { force: true }); } catch {}
      const dl = spawn(cmd, args, { windowsHide: true, env: dlEnv });
      const ff = spawn(FFMPEG, ['-y', '-i', 'pipe:0', '-vn', '-ac', '1', '-ar', '32000', media], { windowsHide: true });
      let errTxt = '';
      let settled = false;
      const done = (fn, arg) => { if (!settled) { settled = true; fn(arg); } };
      dl.stderr.on('data', (d) => { errTxt += d.toString(); });
      if (ff.stderr) ff.stderr.on('data', () => {});
      dl.stdout.pipe(ff.stdin);
      dl.on('error', (e) => done(reject, e));
      ff.on('error', (e) => done(reject, e));
      ff.on('close', (code) => {
        try {
          if (code === 0 && fs.existsSync(media) && fs.statSync(media).size > 20000) done(resolve, { cmd });
          else done(reject, new Error('下载/转码失败：' + (errTxt.trim().slice(-300) || ('ffmpeg 退出码 ' + code))));
        } catch (e) { done(reject, e); }
      });
    });
    const dlArgs = ['--no-playlist', '-f', 'bestaudio/best', '-o', '-', src];
    try {
      await pipeToWav(GSV_PY, ['-m', 'yt_dlp', ...dlArgs]);
    } catch (error) {
      onLog('[voice] python -m yt_dlp 失败，改用 exe：' + String(error?.message ?? error).slice(0, 120));
      await pipeToWav(YTDLP, dlArgs);
    }
  } else {
    const abs = path.isAbsolute(src) ? src : path.resolve(root, src);
    if (!fs.existsSync(abs)) throw new Error('本地文件不存在：' + abs);
    await spawnRun(FFMPEG, ['-y', '-i', abs, '-vn', '-ac', '1', '-ar', '32000', media], { timeoutMs: 300000 });
  }
  const total = await probeSeconds(media);
  onLog('[voice] 素材时长 ' + total.toFixed(1) + 's');
  if (total < 4) throw new Error('素材太短（' + total.toFixed(1) + 's），至少 5 秒的单人干净人声');

  let clip = media;
  let prompt = '';
  if (total > 40) {
    onLog('[voice] 长素材先转写挑段');
    const lines = await asr(root, media, path.join(work, 'asr.json'), { sentence: true, onLog });
    const win = pickBestWindow(lines);
    if (!win) throw new Error('挑不出可用的人声片段（可能没有清晰说话）');
    clip = path.join(work, 'clip.wav');
    await spawnRun(FFMPEG, ['-y', '-ss', String(Math.max(0, win.s - 0.15)), '-to', String(win.e + 0.15), '-i', media, '-ac', '1', '-ar', '32000', clip], { timeoutMs: 180000 });
    prompt = String(win.text || '').slice(0, 60);
    onLog('[voice] 选中 ' + win.s.toFixed(2) + '-' + win.e.toFixed(2) + 's');
  }

  if (opts.separate) {
    const sepc = path.join(work, 'sepc');
    const base = ['-m', 'demucs.separate', '--two-stems', 'vocals', '-n', 'htdemucs', '-j', '1', '-o', sepc];
    const gpuEnv = { ...process.env, CUDA_VISIBLE_DEVICES: '0', TORCH_HOME: 'F:/tts/torch-home' };
    let separated = null;
    onLog('[voice] 人声分离（demucs·cuda）');
    try {
      await spawnRun(GSV_PY, [...base, '-d', 'cuda', clip], { timeoutMs: 900000, env: gpuEnv });
      separated = path.join(sepc, 'htdemucs', path.basename(clip, path.extname(clip)), 'vocals.wav');
      if (fs.existsSync(separated) && fs.statSync(separated).size > 10000) onLog('[voice] demucs 用 cuda 完成');
      else separated = null;
    } catch (e) {
      onLog('[voice] demucs·cuda 失败（只剩 GPU 一条路）：' + String(e?.message ?? e).slice(0, 160));
      separated = null;
    }
    if (separated && fs.existsSync(separated)) clip = separated;
    else onLog('[voice] 分离失败，直接用原音');
  }

  if (!prompt || prompt.length < 4) {
    try {
      const one = await asr(root, clip, path.join(work, 'asr_clip.json'), { sentence: false, onLog });
      const t = String((one[0] && one[0].t) || '').replace(/\s+/g, '').slice(0, 60);
      if (t.length >= 2) prompt = t;
    } catch (e) {
      onLog('[voice] 参考原话转写失败：' + String((e && e.message) || e).slice(0, 120));
    }
  }
  if (!prompt) throw new Error('转写不出参考原话（素材里可能没有说话）');

  const outDir = path.join(root, VOICES_DIR_REL, name);
  fs.mkdirSync(outDir, { recursive: true });
  const outRef = path.join(outDir, 'ref.wav');
  await spawnRun(FFMPEG, ['-y', '-i', clip, '-ac', '1', '-ar', '32000', '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11', '-c:a', 'pcm_s16le', outRef], { timeoutMs: 180000 });
  const size = fs.statSync(outRef).size;
  if (size < 20000) throw new Error('参考音太短（' + size + ' 字节），换一段更长的素材');
  fs.writeFileSync(path.join(outDir, 'ref.txt'), prompt, 'utf8');
  const seconds = await probeSeconds(outRef);
  try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
  return { name, bytes: size, seconds: Math.round(seconds * 10) / 10, prompt, source: isUrl ? 'url' : 'file' };
}