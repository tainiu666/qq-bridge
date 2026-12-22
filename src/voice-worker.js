import { mosResult } from './voice-mos.js';
// CPU 常驻声纹 / MOS worker 客户端：async 版 speakerSimilarityEres / speakerSimilarity / mosScore。
// 常驻 python 进程（scripts/voice-worker.py）读 JSONL 请求，懒加载并复用 ERes / CAM / MOS；
// 调用在模块内串行排队；超时或 worker 退出就回收，下次调用重建；worker 失败时异步跑一次原脚本兜底。
// 参数与返回值与 ./voice-quality.js 里同名同步函数保持一致。

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const WORKER_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'voice-worker.py');

export function resolvePython(explicit) {
  const candidates = [explicit, process.env.VOICE_WORKER_PY, process.env.VOICE_CLONE_PY, 'F:/tts/gsv/Scripts/python.exe', 'python'].filter(Boolean);
  for (const c of candidates) {
    const s = String(c).trim().replace(/^["']|["']$/g, '');
    if (!s) continue;
    if (s.indexOf('/') < 0 && s.indexOf(String.fromCharCode(92)) < 0) return s;
    try { if (fs.statSync(s).isFile()) return s; } catch {}
  }
  return 'python';
}

function envInt(name, def, min = 1) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : def;
}
const maxQueue = () => envInt('VOICE_WORKER_MAX_QUEUE', 32, 1);
const minSpawnMs = () => envInt('VOICE_WORKER_MIN_SPAWN_MS', 1000, 0);
let queued = 0;
let lastSpawnAt = 0;
let active = null;
let generation = new AbortController();
const stopped = () => ({ ok: false, code: 'VOICE_WORKER_STOPPED', reason: '语音评测已停止' });
let chain = Promise.resolve();
let seq = 0;

const zero = () => ({ eres: 0, cam: 0, mos: 0 });
const freshStats = () => ({ spawns: 0, rejected: 0, cold: zero(), warm: zero(), timeouts: zero(), fallbacks: zero(), fallbackTimeouts: zero(), lastFallback: null });
let stats = freshStats();
export const getWorkerStats = () => JSON.parse(JSON.stringify(stats));
export const resetWorkerStats = () => { stats = freshStats(); };
export function stopVoiceWorker() {
  generation.abort();
  generation = new AbortController();
  const w = active;
  if (!w) return Promise.resolve();
  killWorker(w);
  return new Promise((res) => {
    if (w.child.exitCode !== null) return res();
    const t = setTimeout(res, 1000); if (t.unref) t.unref();
    w.child.once('exit', () => { clearTimeout(t); res(); });
  });
}

function idleMs() {
  const n = Number(process.env.VOICE_WORKER_IDLE_MS);
  return Number.isFinite(n) && n > 0 ? n : 60000;
}

function startWorker(py) {
  const env = { ...process.env, OMP_NUM_THREADS: process.env.OMP_NUM_THREADS || '4', MKL_NUM_THREADS: process.env.MKL_NUM_THREADS || '4' };
  const child = spawn(py, ['-B', WORKER_SCRIPT, '--idle-ms', String(idleMs())], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  stats.spawns++;
  const w = { child, py, seen: new Set(), pending: new Map(), buf: '', err: '', alive: true };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    w.buf += chunk;
    let idx;
    while ((idx = w.buf.indexOf('\n')) >= 0) {
      const line = w.buf.slice(0, idx).trim();
      w.buf = w.buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const p = msg && w.pending.get(msg.id);
      if (!p) continue;
      w.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(String(msg.error || 'worker 失败')));
    }
  });
  child.stderr.on('data', (chunk) => { w.err = (w.err + chunk).slice(-2000); });
  const failAll = (reason) => {
    if (!w.alive) return;
    w.alive = false;
    for (const p of w.pending.values()) { clearTimeout(p.timer); p.reject(new Error(reason)); }
    w.pending.clear();
    if (active === w) active = null;
    try { child.stdin.end(); } catch {}
  };
  child.on('error', (error) => { failAll('worker 启动失败：' + String((error && error.message) || error)); });
  child.on('exit', (code, signal) => { failAll('worker 退出（' + String(signal || code) + '）' + (w.err ? '：' + w.err.slice(-160) : '')); });
  child.stdin.on('error', () => {});
  return w;
}

function killWorker(w) {
  if (!w) return;
  w.alive = false;
  if (active === w) active = null;
  for (const p of w.pending.values()) { clearTimeout(p.timer); p.reject(new Error('worker 已回收')); }
  w.pending.clear();
  try { w.child.kill(); } catch {}
  try { w.child.stdin.end(); } catch {}
}

async function ensureWorker(py, signal) {
  signal.throwIfAborted();
  if (active && active.alive) {
    if (active.py === py) return active;
    killWorker(active);
  }
  const delay = lastSpawnAt + minSpawnMs() - Date.now();
  if (delay > 0) {
    await new Promise(resolve => {
      const timer = setTimeout(finish, delay);
      function finish() {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      }
      signal.addEventListener('abort', finish, { once: true });
    });
    signal.throwIfAborted();
  }
  lastSpawnAt = Date.now();
  const w = startWorker(py);
  active = w;
  return w;
}

async function requestWorker(py, op, params, timeoutMs, signal) {
  const w = await ensureWorker(py, signal);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    if (!w.alive) return reject(new Error('worker 不可用'));
    const id = ++seq;
    const timer = setTimeout(() => {
      if (!w.pending.has(id)) return;
      w.pending.delete(id); stats.timeouts[op] += 1; killWorker(w);
      const e = new Error('worker 超时（' + timeoutMs + 'ms）'); e.timeout = true; reject(e);
    }, timeoutMs);
    if (timer.unref) timer.unref();
    w.pending.set(id, { resolve, reject, timer });
    try {
      w.child.stdin.write(JSON.stringify({ id, op, params }) + '\n');
      if (w.seen.has(op)) stats.warm[op] += 1; else { w.seen.add(op); stats.cold[op] += 1; }
    } catch (e) { clearTimeout(timer); w.pending.delete(id); reject(e); }
  });
}

function serial(task) {
  if (queued >= maxQueue()) {
    stats.rejected++;
    return Promise.resolve({ ok: false, reason: '语音评测队列已满', code: 'WORKER_QUEUE_FULL' });
  }
  queued++;
  const { signal } = generation;
  const run = chain.then(() => signal.aborted ? stopped() : task(signal)).finally(() => { queued--; });
  chain = run.then(() => {}, () => {});
  return run;
}

function runScript(py, args, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(py, ['-B', ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      resolve({ error, stdout: '', stderr: '' });
      return;
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let timer = null;
    const finish = (res) => { if (done) return; done = true; if (timer) clearTimeout(timer); resolve(res); };
    timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ error: new Error('脚本超时（' + timeoutMs + 'ms）'), timedOut: true, stdout, stderr });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => finish({ error, stdout, stderr }));
    child.on('close', (code) => finish({ error: null, code, stdout, stderr }));
  });
}

function parseEres(stdout, stderr) {
  const lines = String(stdout || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const s = lines[i].trim();
    if (!s.startsWith('[')) continue;
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr) && arr.length) return { ok: true, scores: arr.map((x) => ({ score: Number(x.sim), file: x.file })) };
    } catch {}
  }
  return { ok: false, reason: '没有输出：' + String(stderr || '').slice(-160) };
}

function parseCam(stdout, stderr) {
  const lines = String(stdout || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const s = lines[i].trim();
    if (!s.startsWith('{')) continue;
    try {
      const j = JSON.parse(s);
      if (j && j.ok && Array.isArray(j.scores)) return { ok: true, scores: j.scores };
      if (j && j.ok === false) return { ok: false, reason: String(j.error || '未知错误') };
    } catch {}
  }
  return { ok: false, reason: '没有输出：' + String(stderr || '').slice(-160) };
}

function parseMos(stdout, stderr) {
  const lines = String(stdout || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const s = lines[i].trim();
    if (!s.startsWith('[')) continue;
    try {
      const arr = JSON.parse(s);
      return mosResult(Array.isArray(arr) ? arr[0] : arr);
    } catch {}
  }
  return { ok: false, reason: '没有输出：' + String(stderr || '').slice(-160) };
}

function fromWorker(kind, raw) {
  if (kind === 'eres') {
    if (!Array.isArray(raw)) throw new Error('eres 返回格式不对');
    return { ok: true, scores: raw.map((x) => ({ score: Number(x.sim), file: x.file })) };
  }
  if (kind === 'cam') {
    if (!raw || !raw.ok || !Array.isArray(raw.scores)) throw new Error('cam 返回格式不对');
    return { ok: true, scores: raw.scores };
  }
  return mosResult(Array.isArray(raw) ? raw[0] : raw);
}

async function fallback(py, args, kind, timeoutMs, cause) {
  stats.fallbacks[kind] += 1;
  const res = await runScript(py, args, timeoutMs);
  let out;
  if (res.error) {
    if (res.timedOut) stats.fallbackTimeouts[kind] += 1;
    out = { ok: false, reason: (res.timedOut ? 'python 回退超时：' : 'python 不可用：') + String(res.error.message || res.error) };
  } else out = kind === 'eres' ? parseEres(res.stdout, res.stderr) : kind === 'cam' ? parseCam(res.stdout, res.stderr) : parseMos(res.stdout, res.stderr);
  stats.lastFallback = { op: kind, timeout: !!cause?.timeout, ok: !!out.ok };
  return out;
}

export async function speakerSimilarityEres(refPath, genPaths, opts = {}) {
  const root = opts.root || process.cwd();
  const script = path.join(root, 'scripts', 'voice-sim2.py');
  if (!fs.existsSync(script)) return { ok: false, reason: '找不到 scripts/voice-sim2.py' };
  const gens = [].concat(genPaths || []).filter(Boolean);
  if (!refPath || !gens.length) return { ok: false, reason: '缺少对比音频' };
  const timeoutMs = opts.timeoutMs || 180000;
  return serial(async signal => {
    const py = resolvePython(opts.pythonPath);
    try {
      return fromWorker('eres', await requestWorker(py, 'eres', { ref: String(refPath), gens: gens.map(String) }, timeoutMs, signal));
    } catch (error) {
      const args = [script, '--ref', refPath];
      for (const g of gens) args.push('--gen', g);
      if (signal.aborted) return stopped();
      return fallback(py, args, 'eres', timeoutMs, error);
    }
  });
}

export async function speakerSimilarity(refPath, genPaths, opts = {}) {
  const root = opts.root || process.cwd();
  const script = path.join(root, 'scripts', 'voice-sim.py');
  if (!fs.existsSync(script)) return { ok: false, reason: '找不到 scripts/voice-sim.py' };
  const gens = [].concat(genPaths || []).filter(Boolean);
  if (!refPath || !gens.length) return { ok: false, reason: '缺少对比音频' };
  const timeoutMs = opts.timeoutMs || 120000;
  return serial(async signal => {
    const py = resolvePython(opts.pythonPath);
    try {
      return fromWorker('cam', await requestWorker(py, 'cam', { ref: String(refPath), gens: gens.map(String) }, timeoutMs, signal));
    } catch (error) {
      const args = [script, '--ref', refPath];
      for (const g of gens) args.push('--gen', g);
      if (signal.aborted) return stopped();
      return fallback(py, args, 'cam', timeoutMs, error);
    }
  });
}

export async function mosScore(file, opts = {}) {
  const root = opts.root || process.cwd();
  const script = path.join(root, 'scripts', 'mos-score.py');
  if (!fs.existsSync(script)) return { ok: false, reason: '找不到 scripts/mos-score.py' };
  const timeoutMs = opts.timeoutMs || 120000;
  return serial(async signal => {
    const py = resolvePython(opts.pythonPath);
    try {
      return fromWorker('mos', await requestWorker(py, 'mos', { file: String(file) }, timeoutMs, signal));
    } catch (error) {
      if (signal.aborted) return stopped();
      return fallback(py, [script, file], 'mos', timeoutMs, error);
    }
  });
}
