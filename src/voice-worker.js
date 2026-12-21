// CPU 常驻声纹 / MOS worker 客户端：async 版 speakerSimilarityEres / speakerSimilarity / mosScore。
// 常驻 python 进程（scripts/voice-worker.py）读 JSONL 请求，懒加载并复用 ERes / CAM / MOS；
// 调用在模块内串行排队；超时或 worker 退出就回收，下次调用重建；worker 失败时异步跑一次原脚本兜底。
// 参数与返回值与 ./voice-quality.js 里同名同步函数保持一致。

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const WORKER_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'voice-worker.py');

function resolvePython(explicit) {
  const candidates = [explicit, process.env.VOICE_WORKER_PY, process.env.VOICE_CLONE_PY, 'F:/tts/gsv/Scripts/python.exe', 'python'].filter(Boolean);
  for (const c of candidates) {
    const s = String(c);
    if (s.indexOf('/') < 0 && s.indexOf(String.fromCharCode(92)) < 0) return s;
    try { if (fs.statSync(s).isFile()) return s; } catch {}
  }
  return 'python';
}

let active = null;
let chain = Promise.resolve();
let seq = 0;

function idleMs() {
  const n = Number(process.env.VOICE_WORKER_IDLE_MS);
  return Number.isFinite(n) && n > 0 ? n : 60000;
}

function startWorker(py) {
  const env = { ...process.env, OMP_NUM_THREADS: process.env.OMP_NUM_THREADS || '4', MKL_NUM_THREADS: process.env.MKL_NUM_THREADS || '4' };
  const child = spawn(py, ['-B', WORKER_SCRIPT, '--idle-ms', String(idleMs())], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const w = { child, py, pending: new Map(), buf: '', err: '', alive: true };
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

function ensureWorker(py) {
  if (active && active.alive) {
    if (active.py === py) return active;
    killWorker(active);
  }
  const w = startWorker(py);
  active = w;
  return w;
}

function requestWorker(py, op, params, timeoutMs) {
  const w = ensureWorker(py);
  return new Promise((resolve, reject) => {
    if (!w.alive) { reject(new Error('worker 不可用')); return; }
    const id = ++seq;
    const timer = setTimeout(() => {
      if (!w.pending.has(id)) return;
      w.pending.delete(id);
      killWorker(w);
      reject(new Error('worker 超时（' + timeoutMs + 'ms）'));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    w.pending.set(id, { resolve, reject, timer });
    try {
      w.child.stdin.write(JSON.stringify({ id, op, params }) + '\n');
    } catch (error) {
      clearTimeout(timer);
      w.pending.delete(id);
      reject(error);
    }
  });
}

function serial(task) {
  const run = chain.then(task, task);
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
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    const finish = (res) => { if (done) return; done = true; clearTimeout(timer); resolve(res); };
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
      const item = Array.isArray(arr) ? arr[0] : null;
      if (!item || item.ok === false) return { ok: false, reason: String((item && (item.err || 'MOS 无输出')) || 'MOS 无输出') };
      return { ok: true, ovrl: Number(item.ovrl_mos), sig: Number(item.sig_mos), bak: Number(item.bak_mos), p808: Number(item.p808_mos) };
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
  const item = Array.isArray(raw) ? raw[0] : raw;
  if (!item || item.ok === false) return { ok: false, reason: String((item && (item.err || 'MOS 无输出')) || 'MOS 无输出') };
  return { ok: true, ovrl: Number(item.ovrl_mos), sig: Number(item.sig_mos), bak: Number(item.bak_mos), p808: Number(item.p808_mos) };
}

async function fallback(py, args, kind, timeoutMs) {
  const res = await runScript(py, args, timeoutMs);
  if (res.error) return { ok: false, reason: 'python 不可用：' + String(res.error.message || res.error) };
  if (kind === 'eres') return parseEres(res.stdout, res.stderr);
  if (kind === 'cam') return parseCam(res.stdout, res.stderr);
  return parseMos(res.stdout, res.stderr);
}

export async function speakerSimilarityEres(refPath, genPaths, opts = {}) {
  const root = opts.root || process.cwd();
  const script = path.join(root, 'scripts', 'voice-sim2.py');
  if (!fs.existsSync(script)) return { ok: false, reason: '找不到 scripts/voice-sim2.py' };
  const gens = [].concat(genPaths || []).filter(Boolean);
  if (!refPath || !gens.length) return { ok: false, reason: '缺少对比音频' };
  const timeoutMs = opts.timeoutMs || 180000;
  return serial(async () => {
    const py = resolvePython(opts.pythonPath);
    try {
      return fromWorker('eres', await requestWorker(py, 'eres', { ref: String(refPath), gens: gens.map(String) }, timeoutMs));
    } catch {
      const args = [script, '--ref', refPath];
      for (const g of gens) args.push('--gen', g);
      return fallback(py, args, 'eres', timeoutMs);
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
  return serial(async () => {
    const py = resolvePython(opts.pythonPath);
    try {
      return fromWorker('cam', await requestWorker(py, 'cam', { ref: String(refPath), gens: gens.map(String) }, timeoutMs));
    } catch {
      const args = [script, '--ref', refPath];
      for (const g of gens) args.push('--gen', g);
      return fallback(py, args, 'cam', timeoutMs);
    }
  });
}

export async function mosScore(file, opts = {}) {
  const root = opts.root || process.cwd();
  const script = path.join(root, 'scripts', 'mos-score.py');
  if (!fs.existsSync(script)) return { ok: false, reason: '找不到 scripts/mos-score.py' };
  const timeoutMs = opts.timeoutMs || 120000;
  return serial(async () => {
    const py = resolvePython(opts.pythonPath);
    try {
      return fromWorker('mos', await requestWorker(py, 'mos', { file: String(file) }, timeoutMs));
    } catch {
      return fallback(py, [script, file], 'mos', timeoutMs);
    }
  });
}
