import { speakerBaseline } from './voice-reference.js';
// 克隆音色库：列清单 / 切嗓子 / 从链接或本地文件学一个新嗓子。
// 设计意图：桥接的 ttsCfg() 每轮都读内存里的 cfg，所以「切嗓子」= 改 cfg + 回写 config.json，
// 不需要重启桥接；「学嗓子」= 下载→选段→(可选)人声分离→转写→装进 state/voices/<名字>/。
import fs from 'node:fs';
import os from 'node:os';
import { resolveFfmpeg } from './ffmpeg-path.js';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveYtDlp, ytdlpArgv } from './voice-core.js';
import { REF_ENCODE_FILTER, fitPromptToAudio, gradeReference, verifyReferenceBySynth } from './voice-quality.js';
import { analyzePcm, selectReferenceWindows, buildQualityMeta } from './voice-sample.js';

export const VOICES_DIR_REL = 'state/voices';
const FFMPEG = resolveFfmpeg();
const GSV_PY = process.env.VOICE_CLONE_PY || 'F:/tts/gsv/Scripts/python.exe';
const YTDLP = resolveYtDlp(process.env.VOICE_YTDLP);
// 2026-11-12：yt-dlp.exe 坏了改走 python -m yt_dlp，参数要加模块前缀
const ASR_PY = 'scripts/voice-asr.py';

function spawnRun(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: opts.cwd, windowsHide: true, env: { ...process.env, ...(opts.env || {}) } });
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 240000;
    let out = '', err = '';
    let settled = false;
    let timer = null;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(arg);
    };
    // 【修·挂死】原来超时只 p.kill()：ffmpeg 卡在写盘 / python 卡在 CUDA 初始化时杀不掉，
    // 'close' 与 'error' 就都不会来，Promise 永不 settle，上层 HTTP 一起永久挂住
    // （桥接没有 server.timeout 兜底）。超时必须自己 reject，并带上超时标记让上层能识别。
    timer = setTimeout(() => {
      try { p.kill(); } catch {}
      const e = new Error(path.basename(String(cmd)) + ' 超时（' + Math.round(timeoutMs / 1000) + 's 未结束，已强杀）');
      e.timedOut = true;
      e.timeoutMs = timeoutMs;
      finish(reject, e);
    }, timeoutMs);
    if (p.stdout) p.stdout.on('data', (d) => { out += d.toString(); });
    if (p.stderr) p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', (e) => { finish(reject, e); });
    p.on('close', (code) => {
      if (code === 0) finish(resolve, { out, err });
      else finish(reject, new Error(path.basename(String(cmd)) + ' 退出码 ' + code + '：' + String(err || out).slice(-300)));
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

/**
 * 判参考原话的语种：`prompt_lang` 必须和参考音**说的语言**一致，否则 GPT-SoVITS 的
 * 对齐整段错位，音色会明显跑偏（而且不会报错，只是"听起来不像"）。
 *
 * 2026-11-01 真实事故：为了满足「默认嗓子切回 kobo」的规矩，有人调了一次 voice-switch
 * 到 kobo-clean —— 它把 ref.wav 和 ref.txt 换成中文的，却把上一轮为日语素材设的
 * `clonePromptLang: 'ja'` 留在原地，于是中文参考音配 ja 标记，整段时间都在错位合成。
 * 换嗓子必须连语种一起换，不能让调用方自己记得。
 */
export function detectPromptLang(text) {
  const t = String(text || '');
  const kana = (t.match(/[\u3040-\u309f\u30a0-\u30ff]/g) || []).length;
  const han = (t.match(/[\u4e00-\u9fff]/g) || []).length;
  const latin = (t.match(/[A-Za-z]/g) || []).length;
  const total = kana + han + latin;
  if (!total) return 'zh';
  if (kana >= 2 && kana / total >= 0.15) return 'ja';
  if (latin / total >= 0.6) return 'en';
  return 'zh';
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
  // 语种跟着参考原话走，不跟着「上一个嗓子」走 —— 否则换嗓子就是一次静默错位。
  // 切嗓子必须清掉语气模板：模板是按上一个嗓子学的，跟着新嗓子走会串味。
  return { engine: 'clone', cloneRef: rel, clonePrompt: prompt, clonePromptLang: detectPromptLang(prompt), cloneStyle: '' };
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

// 离线声学风险：把素材解成 16k 单声道 s16le，按 ASR 句切 PCM 交给 voice-sample 分析。
// 任何一步失败都只留日志，句子上不挂 acoustic → 选段按「未知」处理，不硬判。
async function decodePcmForRisks(media, work) {
  const pcmPath = path.join(work, 'pcm16k-' + Date.now().toString(36) + '.raw');
  try {
    await spawnRun(FFMPEG, ['-y', '-v', 'error', '-i', media, '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', '-acodec', 'pcm_s16le', pcmPath], { timeoutMs: 300000 });
    const buf = fs.readFileSync(pcmPath);
    return buf.length >= 6400 ? { buf, sampleRate: 16000 } : null;
  } finally {
    try { fs.rmSync(pcmPath, { force: true }); } catch {}
  }
}

async function attachSentenceAcoustics(media, lines, work, onLog) {
  try {
    const pcm = await decodePcmForRisks(media, work);
    if (!pcm) { onLog('[voice] 声学风险分析跳过：解码结果为空'); return; }
    const sr = pcm.sampleRate;
    const totalSamples = Math.floor(pcm.buf.length / 2);
    let done = 0;
    for (const line of lines) {
      const a = Math.max(0, Math.floor((Number(line.s) || 0) * sr));
      const b = Math.min(totalSamples, Math.ceil((Number(line.e) || 0) * sr));
      if (b - a < Math.round(sr * 0.3)) continue;
      const res = analyzePcm(pcm.buf.subarray(a * 2, b * 2), { sampleRate: sr });
      if (!res.ok) continue;
      line.acoustic = { risks: res.risks, proxy: res.proxy, metrics: res.metrics };
      done += 1;
    }
    onLog('[voice] 声学风险分析完成：' + done + '/' + lines.length + ' 段');
  } catch (e) {
    onLog('[voice] 声学风险分析失败（不影响选段，风险标未知）：' + String(e?.message ?? e).slice(0, 120));
  }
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

/**
 * 新版参考段选择（旧接口保留）：一次给出最多 max 个窗口，第 1 个当 ref，其余当 aux1/aux2。
 *
 * 语速目标 3.6 字/秒、时长目标 7.5 秒、间隔至少 minSpacingSec 的规则不变；
 * 具体打分、背景噪声/削波/混响/多人声风险筛选与主辅一致性择优放在 voice-sample.js：
 *   - 句中带 spk / speaker 标签时按标签查多人声，否则用嵌入或声纹代理（f0/过零率/高低频比）
 *   - 句中带 acoustic（learnVoiceInto 用 ffmpeg 解码后分析）时叠加声学风险
 *   - 没有任何分析数据时退化为旧排序，不因「未知」硬筛
 */
export function pickReferenceWindows(sentences, { max = 3, minSpacingSec = 12, ...rest } = {}) {
  return selectReferenceWindows(sentences, { max, minSpacingSec, ...rest });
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

// 学嗓子是重活（下载 + ASR + demucs + 切片），同一时间只能跑一个：
// 两个请求同时进来会抢同一块 GPU / 同一条 ASR 服务，最后两个都超时。
let learnInFlight = false;

export async function learnAndInstall(root, opts = {}) {
  if (learnInFlight) throw new Error('已有嗓子正在学习中，请等它完成再学下一个');
  learnInFlight = true;
  try {
    const name = normalizeVoiceName(opts.name);
    const src = String(opts.source == null ? '' : opts.source).trim();
    if (!src) throw new Error('source 不能为空：给本地音频路径或 http(s) 链接');
    const onLog = typeof opts.onLog === 'function' ? opts.onLog : () => {};
    const work = path.join(root, VOICES_DIR_REL, '_raw', name + '-' + Date.now().toString(36));
    fs.mkdirSync(work, { recursive: true });
    // 【修·磁盘】work 里装的是这一次的全部素材：原音、转码后的 32k wav、asr.json、demucs 输出，
    // 单次几十~几百 MB。原来只在最后一行「成功路径」rmSync，失败 / 超时 / 素材太短全都会
    // 永久留在 state/voices/_raw/ 下，连续失败几次就是几个 G 没人回收。
    // 改成 try/finally：成功清、失败也清；要留现场排查传 opts.keepWork=true（日志会打出目录）。
    const keepWork = opts.keepWork === true;
    try {
      // 【修·2026-11-19】原来这里没把 opts.separate 传下去，learnVoiceInto 里 if (opts.separate)
      // 永远 false —— voice-learn 默认的人声分离其实从来没跑过。现在原样透传。
      return await learnVoiceInto(root, { name, src, onLog, pipeTimeoutMs: opts.pipeTimeoutMs, separate: opts.separate !== false, keepWork }, work);
    } finally {
      if (keepWork) onLog('[voice] 已保留工作目录（keepWork）：' + work);
      else { try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
    }
  } finally {
    learnInFlight = false;
  }
}

/**
 * learnAndInstall 的主体：素材全部落在 work/ 下，清理统一由上面的 finally 负责，
 * 所以这里任何一条 throw 路径都不必自己收拾 work。
 */
async function learnVoiceInto(root, { name, src, onLog, pipeTimeoutMs, separate = false }, work) {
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
    // 【修·永久挂死】原来这个 Promise 只在 ff 的 'close' 里 settle，而 close 要等 ffmpeg 收到
    // stdin EOF 才来。yt-dlp 卡在握手/等登录（不吐任何字节）、或 ffmpeg 卡在等 pipe 时，
    // 'close' 永远不来 → learnAndInstall 永不返回 → HTTP 请求永久挂住（桥接没设 server.timeout）。
    // 这里补三件事：① 整体超时（默认 10 分钟，opts.pipeTimeoutMs 可覆盖）；
    // ② dl / ff 双端都挂 'error'（EPERM/ENOENT/管道被关立刻 settle，不干等 close）；
    // ③ 超时即杀掉两个子进程再 reject，且 settle 只允许发生一次。
    const pipeToWav = (cmd, args) => new Promise((resolve, reject) => {
      try { fs.rmSync(media, { force: true }); } catch {}
      const overallMs = Number(pipeTimeoutMs) > 0 ? Number(pipeTimeoutMs) : 10 * 60 * 1000;
      let dl = null, ff = null;
      let errTxt = '';
      let settled = false;
      let timer = null;
      const killBoth = () => {
        for (const p of [dl, ff]) { try { if (p && !p.killed) p.kill(); } catch {} }
      };
      const done = (fn, arg) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        fn(arg);
      };
      timer = setTimeout(() => {
        const e = new Error('下载/转码超时（' + Math.round(overallMs / 1000) + 's）：' + (errTxt.trim().slice(-200) || 'yt-dlp / ffmpeg 无输出'));
        e.timedOut = true;
        e.timeoutMs = overallMs;
        killBoth();
        done(reject, e);
      }, overallMs);
      try {
        dl = spawn(cmd, args, { windowsHide: true, env: dlEnv });
        ff = spawn(FFMPEG, ['-y', '-i', 'pipe:0', '-vn', '-ac', '1', '-ar', '32000', media], { windowsHide: true });
      } catch (e) {
        killBoth();
        done(reject, e);
        return;
      }
      if (dl.stderr) dl.stderr.on('data', (d) => { errTxt += d.toString(); });
      if (ff.stderr) ff.stderr.on('data', () => {});
      // ffmpeg 的 stdin 在 dl 提前死掉时会 EPIPE：这是预期分支，记进 errTxt 交给 ff 的 close 判定，
      // 但不能让它变成 unhandled 'error' 直接崩进程。
      if (ff.stdin) ff.stdin.on('error', (e) => { errTxt += '\n' + String(e?.message ?? e); });
      dl.on('error', (e) => { killBoth(); done(reject, e); });
      ff.on('error', (e) => { killBoth(); done(reject, e); });
      dl.on('close', () => { try { if (ff.stdin) ff.stdin.end(); } catch {} });
      try {
        dl.stdout.pipe(ff.stdin);
      } catch (e) {
        killBoth();
        done(reject, e);
        return;
      }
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
      // 超时不是「python -m yt_dlp 坏了」，再走一遍 exe 只会把 10 分钟变成 20 分钟，
      // 而且大概率同样超时；这种错直接往上抛，让调用方拿到 timedOut 标记。
      if (error?.timedOut) throw error;
      onLog('[voice] python -m yt_dlp 失败，改用 exe：' + String(error?.message ?? error).slice(0, 120));
      await pipeToWav(YTDLP, ytdlpArgv(dlArgs));
    }
  } else {
    const abs = path.isAbsolute(src) ? src : path.resolve(root, src);
    if (!fs.existsSync(abs)) throw new Error('本地文件不存在：' + abs);
    // 【2026-11-11 修·P1】本机路径必须限定在素材目录内。
    // 原来 source 可以是任意绝对路径，返回值里还带该文件转写出的前 60 字 prompt ——
    // 模型（或被注入的群友话术）只要指向 C:\Users\...\某个音频，就能把别人机器上的
    // 本地音频内容摘要吐回聊天。这里只放行 audio/ 与 state/voices/_raw/ 两处。
    {
      const allowRoots = [path.join(root, 'audio'), path.join(root, 'state', 'voices', '_raw')]
        .map((p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } });
      let real = '';
      try { real = fs.realpathSync(abs); } catch { real = path.resolve(abs); }
      const inside = allowRoots.some((r) => real === r || real.startsWith(r + path.sep));
      if (!inside) throw new Error('本机素材只能来自 audio/ 或 state/voices/_raw/（给个链接也行，别指系统里的文件）');
    }
    await spawnRun(FFMPEG, ['-y', '-i', abs, '-vn', '-ac', '1', '-ar', '32000', media], { timeoutMs: 300000 });
  }
  const total = await probeSeconds(media);
  onLog('[voice] 素材时长 ' + total.toFixed(1) + 's');
  if (total < 4) throw new Error('素材太短（' + total.toFixed(1) + 's），至少 5 秒的单人干净人声');

  const windows = [];
  let prompt = '';
  // 2026-11-27：门槛从 40s 降到 18s。原来 18~40 秒的素材只切一段参考，aux1/aux2 空着，
  // 音色覆盖窄，同一句里换个情绪就容易漂；多给两段同人不同语速的参考稳得多。
  // 窗口间隔按素材长度收紧（最多 12s，最短 5s），避免三段是同一句话。
  if (total > 18) {
    onLog('[voice] 素材先转写挑段（最多 3 段参考）');
    const lines = await asr(root, media, path.join(work, 'asr.json'), { sentence: true, onLog });
    await attachSentenceAcoustics(media, lines, work, onLog);
    const spacing = Math.max(5, Math.min(12, total / 4));
    const picked = pickReferenceWindows(lines, { max: 3, minSpacingSec: spacing });
    if (!picked.length) throw new Error('挑不出可用的人声片段（可能没有清晰说话）');
    for (let i = 0; i < picked.length; i += 1) {
      const w = picked[i];
      const out = path.join(work, 'ref-' + i + '.wav');
      await spawnRun(FFMPEG, ['-y', '-ss', String(Math.max(0, w.s - 0.15)), '-to', String(w.e + 0.15), '-i', media, '-ac', '1', '-ar', '32000', out], { timeoutMs: 180000 });
      windows.push({ file: out, text: String(w.text || '').slice(0, 60), s: w.s, e: w.e, dur: w.dur, rate: w.rate, role: w.role, score: w.score, baseScore: w.baseScore, risks: w.risks, flags: w.flags || [] });
      const worst = w.role === 'ref' && w.flags && w.flags.length ? '｜标记 ' + w.flags.join(',') : '';
      onLog('[voice] 参考段 ' + (i + 1) + (w.role ? '（' + w.role + '）' : '') + '：' + w.s.toFixed(2) + '-' + w.e.toFixed(2) + 's（' + w.dur.toFixed(1) + ' 秒，语速 ' + w.rate.toFixed(1) + ' 字/秒）' + worst);
    }
    prompt = windows[0].text;
  } else {
    let risks = null;
    try {
      const pcm = await decodePcmForRisks(media, work);
      if (pcm) { const res = analyzePcm(pcm.buf, { sampleRate: pcm.sampleRate }); if (res.ok) risks = res.risks; }
    } catch (e) {
      onLog('[voice] 整段声学风险分析失败（风险标未知）：' + String(e?.message ?? e).slice(0, 120));
    }
    windows.push({ file: media, text: '', s: 0, e: total, dur: total, rate: null, role: 'ref', score: null, baseScore: null, risks, flags: ['single-window'] });
  }

  if (separate) {
    for (let i = 0; i < windows.length; i += 1) {
      const w = windows[i];
      const sepc = path.join(work, 'sepc-' + i);
      const base = ['-m', 'demucs.separate', '--two-stems', 'vocals', '-n', 'htdemucs', '-j', '1', '-o', sepc];
      const gpuEnv = { ...process.env, CUDA_VISIBLE_DEVICES: '0', TORCH_HOME: process.env.TORCH_HOME || path.join(os.homedir(), '.cache', 'torch') };
      let separated = null;
      onLog('[voice] 人声分离（demucs·cuda）：参考段 ' + (i + 1));
      try {
        await spawnRun(GSV_PY, [...base, '-d', 'cuda', w.file], { timeoutMs: 900000, env: gpuEnv });
        separated = path.join(sepc, 'htdemucs', path.basename(w.file, path.extname(w.file)), 'vocals.wav');
        if (fs.existsSync(separated) && fs.statSync(separated).size > 10000) onLog('[voice] demucs 用 cuda 完成');
        else separated = null;
      } catch (e) {
        onLog('[voice] demucs·cuda 失败（只剩 GPU 一条路）：' + String(e?.message ?? e).slice(0, 160));
        separated = null;
      }
      if (!w.origFile) w.origFile = w.file;
      if (separated && fs.existsSync(separated)) w.file = separated;
      else onLog('[voice] 参考段 ' + (i + 1) + ' 分离失败，直接用原音');
    }
  }

  // 长素材的整段 ASR 跑在未分离的原音上，BGM/直播混响会把字带错；安装前必须对
  // 主参考段（分离后的人声）再转写一次，ref.txt 和 ref.wav 必须严格对齐。
  try {
    const one = await asr(root, windows[0].file, path.join(work, 'asr_clip.json'), { sentence: false, onLog });
    const t = String((one[0] && one[0].t) || '').replace(/\s+/g, '').slice(0, 60);
    if (t.length >= 2) {
      if (prompt && prompt !== t) onLog('[voice] 参考原话以短段重转写为准（原长段转写：' + prompt.slice(0, 30) + '…）');
      prompt = t;
    }
  } catch (e) {
    onLog('[voice] 参考原话转写失败：' + String((e && e.message) || e).slice(0, 120));
  }
  if (!prompt) throw new Error('转写不出参考原话（素材里可能没有说话）');

  const outDir = path.join(root, VOICES_DIR_REL, name);
  fs.mkdirSync(outDir, { recursive: true });
  // 【2026-11-11 修·P0】学新嗓子必须「先写暂存、校验通过再原子替换」。
  // 原来是 ffmpeg -y 直接覆盖正式目录里的 ref.wav，**覆盖之后**才检查大小 ——
  // 重学一个同名嗓子时，只要最后一步失败（素材太短/ffmpeg 中断/磁盘满），
  // 旧嗓子就被毁成坏音频，而 ref.txt 还是老文本 → 音色和语种双重错位，不可恢复。
  const outRef = path.join(outDir, 'ref.wav');
  const outAux1 = path.join(outDir, 'aux1.wav');
  const outAux2 = path.join(outDir, 'aux2.wav');
  const stagingDir = path.join(outDir, '.staging');
  const stageRef = path.join(stagingDir, 'ref.wav');
  const stageAux1 = path.join(stagingDir, 'aux1.wav');
  const stageAux2 = path.join(stagingDir, 'aux2.wav');
  try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
  fs.mkdirSync(stagingDir, { recursive: true });
    // cap.dur：GPT-SoVITS 的 api_v2 只收 3~10 秒的参考音，超了直接 HTTP 400
    // 「参考音频在3~10秒范围外」（2026-11-27 实测 10.44 秒被拒，验收全被跳过）。
    const encodeRef = (src, dst, cap = {}) => {
      const args = ['-y', '-i', src];
      if (cap.dur > 0) args.push('-t', String(Math.round(cap.dur * 100) / 100));
      args.push('-ac', '1', '-ar', '32000', '-af', REF_ENCODE_FILTER, '-c:a', 'pcm_s16le', dst);
      return spawnRun(FFMPEG, args, { timeoutMs: 180000 });
    };
  let verifyInfo = null;
  try {
    await encodeRef(windows[0].file, stageRef);
    // ── 参考音质检（2026-11-27）──────────────────────────────────────────
    // 旧逻辑只看「ref.wav > 20000 字节」（约 0.3 秒）就装库，于是「炫神3」那种
    // 有效人声只有 3.3 秒的素材也进来了 —— GPT-SoVITS 吃不住，合成长句整块吐静音。
    // 这里先量再装：不合格直接拒绝，旧嗓子原样保留（staging 还没替换）。
    let quality = gradeReference(stageRef, { root, ffmpegPath: FFMPEG });
    const tooLong = Number(quality?.metrics?.duration) || 0;
    if (tooLong > 9.7) {
      onLog('[voice] 参考音 ' + tooLong + 's 超过引擎 10s 上限，截到 9.6s 重新编码');
      await encodeRef(windows[0].file, stageRef, { dur: 9.6 });
      quality = gradeReference(stageRef, { root, ffmpegPath: FFMPEG });
    }
    onLog('[voice] 参考音质检 ' + quality.score + ' 分（' + quality.verdict + '）｜时长 '
      + quality.metrics.duration + 's，有效人声 ' + quality.metrics.speechSeconds + 's，人声占比 '
      + Math.round(Number(quality.metrics.speechRatio || 0) * 100) + '%');
    for (const w of quality.warns || []) onLog('[voice] 参考音提示：' + w);
    if (!quality.ok) throw new Error('参考音不合格：' + quality.reasons.join('；') + '（换一段更长、更干净的单人说话素材再学）');
    const stagedSize = fs.statSync(stageRef).size;
    if (stagedSize < 20000) throw new Error('参考音太短（' + stagedSize + ' 字节），换一段更长的素材');
    if (windows[1]) {
      try { await encodeRef(windows[1].file, stageAux1, { dur: 9.6 }); const aq1 = gradeReference(stageAux1, { root, ffmpegPath: FFMPEG }); if (!aq1.ok) { onLog('[voice] aux1 质检未过，丢弃：' + (aq1.reasons[0] || '')); fs.rmSync(stageAux1, { force: true }); } } catch (e) { onLog('[voice] aux1 生成失败（忽略）：' + String(e?.message ?? e).slice(0, 120)); }
    }
    if (windows[2]) {
      try { await encodeRef(windows[2].file, stageAux2); const aq2 = gradeReference(stageAux2, { root, ffmpegPath: FFMPEG }); if (!aq2.ok) { onLog('[voice] aux2 质检未过，丢弃：' + (aq2.reasons[0] || '')); fs.rmSync(stageAux2, { force: true }); } } catch (e) { onLog('[voice] aux2 生成失败（忽略）：' + String(e?.message ?? e).slice(0, 120)); }
    }
    // 先写文本，再替换音频；顺序反了会出现「新音频配老文本」的瞬间状态。
    // 参考原话按音频时长对齐（ASR 有时比音频多出字，prompt 比音频长会推偏语义对齐）。
    const refSeconds = await probeSeconds(stageRef);
    const fitted = fitPromptToAudio(prompt, refSeconds);
    if (fitted && fitted !== prompt) { onLog('[voice] 参考原话按音频对齐截断：' + fitted.slice(0, 30) + '…'); prompt = fitted; }
    // 安装前验收：真合成一句 → 声学自检 + ASR 回读覆盖率。不过就不装，旧嗓子不动。
    let verify = await verifyLearnedReference(root, {
      refPath: stageRef,
      promptText: prompt,
      workDir: work,
      onLog,
      transcribe: (f) => asr(root, f, path.join(work, 'verify-asr-' + Date.now().toString(36) + '.json'), { sentence: false, onLog })
    });
    // 分离版没过就退回未分离的原段：demucs 对本来就干净的人声反而会伤音色（实测
    // 同一个 8 秒素材，分离后连续 3 次合成吐静音，未分离的原段一次就过）。
    if (!verify.ok && windows[0] && windows[0].origFile && windows[0].origFile !== windows[0].file) {
      onLog('[voice] 分离版验收未过，改用手工未分离的原段重试：' + String(verify.reason).slice(0, 80));
      try {
        await encodeRef(windows[0].origFile, stageRef);
        const q2 = gradeReference(stageRef, { root, ffmpegPath: FFMPEG });
        if (!q2.ok) onLog('[voice] 原段质检也没过：' + (q2.reasons[0] || ''));
        else verify = await verifyLearnedReference(root, {
          refPath: stageRef,
          promptText: prompt,
          workDir: work,
          onLog,
          transcribe: (f) => asr(root, f, path.join(work, 'verify-asr2-' + Date.now().toString(36) + '.json'), { sentence: false, onLog })
        });
      } catch (error) {
        onLog('[voice] 原段重试失败：' + String(error?.message ?? error).slice(0, 120));
      }
    }
    if (!verify.ok) throw new Error('安装前验收未通过：' + verify.reason + '（旧嗓子保持不动）');
    verifyInfo = verify;
    fs.writeFileSync(path.join(stagingDir, 'ref.txt'), prompt, 'utf8');
    const backup = (p) => { try { if (fs.existsSync(p)) fs.copyFileSync(p, p + '.bak'); } catch {} };
    backup(outRef); backup(outAux1); backup(outAux2);
    fs.renameSync(stageRef, outRef);
    if (fs.existsSync(stageAux1)) fs.renameSync(stageAux1, outAux1); else { try { fs.rmSync(outAux1, { force: true }); } catch {} }
    if (fs.existsSync(stageAux2)) fs.renameSync(stageAux2, outAux2); else { try { fs.rmSync(outAux2, { force: true }); } catch {} }
    fs.renameSync(path.join(stagingDir, 'ref.txt'), path.join(outDir, 'ref.txt'));
  } finally {
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
  }
  // 写音色元数据：参考音语速 vs 该嗓子在 speed=1 时的实际语速。
  // 合成时按 refCps/genCps 把 speed_factor 校准到参考音，让「说话的节奏」也像。
  let sampleMetaOut = null;
  try {
    const graded = gradeReference(outRef, { root, ffmpegPath: FFMPEG });
    const chars = String(prompt || '').replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, '').length;
    const speechSec = Number(graded?.metrics?.speechSeconds) || 0;
    const refCps = speechSec > 0 && chars > 0 ? Math.round((chars / speechSec) * 100) / 100 : null;
    // 单次采样抖动很大（同一嗓子实测 5.0 与 4.13 字/秒），取所有通过次数的平均。
    const oks = (verifyInfo?.attempts || []).filter((a) => a && a.ok && a.review && a.review.metrics
      && Number(a.review.metrics.speech) > 0 && Number(a.review.metrics.chars) > 0);
    const genCps = oks.length
      ? Math.round((oks.reduce((s, a) => s + Number(a.review.metrics.chars) / Number(a.review.metrics.speech), 0) / oks.length) * 100) / 100
      : null;
    const speedScale = refCps && genCps ? Math.max(0.85, Math.min(1.2, Math.round((refCps / genCps) * 1000) / 1000)) : null;
    const createdAt = Date.now();
    // 选段质量元数据：每段角色/分数/风险等级与理由。旧字段 quality.score/speechSeconds/speechRatio 原样保留。
    const sampleMeta = buildQualityMeta({
      name, source: isUrl ? 'url' : 'file', createdAt,
      windows: windows.map((w) => ({ role: w.role || 'ref', s: w.s, e: w.e, dur: w.dur, rate: w.rate, score: w.score, baseScore: w.baseScore, risks: w.risks || null, flags: w.flags || [] })),
      refQuality: graded, verify: verifyInfo
    });
    sampleMetaOut = sampleMeta;
    const quality = {
      ...(graded ? { score: graded.score, speechSeconds: graded.metrics.speechSeconds, speechRatio: graded.metrics.speechRatio, verdict: graded.verdict } : {}),
      worstRisk: sampleMeta.summary.worstRisk, risks: sampleMeta.risks, flags: sampleMeta.summary.flags, sample: sampleMeta
    };
    const references = {};
    for (const [i, file] of [[1, outAux1], [2, outAux2]]) {
      if (windows[i] && fs.existsSync(file)) references[path.basename(file)] = { cps: windows[i].rate };
    }
    const meta = { name, createdAt, prompt, references, speakerBaseline: speakerBaseline(verifyInfo?.attempts), refCps, genCps, speedScale, quality, verify: { tries: (verifyInfo?.attempts || []).length } };
    fs.writeFileSync(path.join(outDir, 'ref.json'), JSON.stringify(meta, null, 2), 'utf8');
    if (speedScale) onLog('[voice] 语速基准：参考 ' + refCps + ' 字/秒，合成 ' + genCps + ' 字/秒 → speed×' + speedScale);
  } catch (error) { onLog('[voice] 写 ref.json 失败（不影响安装）：' + String(error?.message ?? error).slice(0, 100)); }
  const size = fs.statSync(outRef).size;
  if (size < 20000) throw new Error('参考音太短（' + size + ' 字节），换一段更长的素材');
  fs.writeFileSync(path.join(outDir, 'ref.txt'), prompt, 'utf8');
  const seconds = await probeSeconds(outRef);
  // work/ 的清理由 learnAndInstall 的 finally 统一做（成功/失败一视同仁），这里不再重复删。
  return { name, bytes: size, seconds: Math.round(seconds * 10) / 10, prompt, source: isUrl ? 'url' : 'file', aux: (fs.existsSync(outAux1) ? 1 : 0) + (fs.existsSync(outAux2) ? 1 : 0), roles: windows.map((w) => w.role || 'ref'), worstRisk: sampleMetaOut?.summary?.worstRisk ?? 'unknown' };
}

/**
 * 学嗓验证统一入口：按参考原话语种选择验收语言。
 * 首验与“分离失败回退原段”重验都必须经过这里，避免写死 zh。
 */
export function verifyLearnedReference(root, opts = {}) {
  const { lang, ...rest } = opts;
  const verifyLang = lang || detectPromptLang(rest.promptText);
  return verifyReferenceBySynth(root, { ...rest, lang: verifyLang });
}
