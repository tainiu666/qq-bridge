// 统一 HTTP 客户端（2026-11-15 建；同日按爸爸要求去掉系统代理那套）
//
// 出站策略：**一律直连**。本机走 TUN，透明接管所有流量，程序不需要、也不应该再自己拨代理：
//   · Node 与 curl 都不读 Windows 注册表里的系统代理，之前为此写的代理路由是多余的一层；
//   · 而且 Chrome 会读注册表，被带去 7890 后 x.com 直接返 403（TUN 直连是 200）。
// 所以这里只保留两件真正有用的事：
//   1) 指纹兜底：ascii2d / cn.bing.com 对 node fetch 返 403，对 curl 返 200/301 → fetch 失败自动换 curl 重试一次；
//   2) 限速退避 + 可用性档案：429/403 指数退避，结果写 state/net-status.json（10 分钟 TTL），上层按它跳过坏源。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const STATE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'state');
const STATUS_FILE = path.join(STATE_DIR, 'net-status.json');
const STATUS_TTL = 10 * 60 * 1000;
const META = '__CURL_META__';
const FINGERPRINT_CODES = new Set([403, 405, 406, 421, 451]);
const COOLDOWN_CODES = new Set([403, 429, 451]);

// ── 可用性档案 ─────────────────────────────────────────────────────────────
let statusCache = null;
function loadStatus() {
  if (statusCache) return statusCache;
  try { statusCache = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8')) || {}; } catch { statusCache = {}; }
  return statusCache;
}
function saveStatus() {
  try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(STATUS_FILE, JSON.stringify(statusCache || {})); } catch { /* 写不进不影响请求 */ }
}
function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}
export function noteHostResult(url, ok, via, status, error) {
  const host = hostOf(url);
  if (!host) return;
  const db = loadStatus();
  db[host] = { ok: Boolean(ok), via, status: Number(status) || 0, error: String(error || '').slice(0, 120), at: Date.now() };
  saveStatus();
}
export function hostCoolingDown(url) {
  const host = hostOf(url);
  if (!host) return false;
  const rec = loadStatus()[host];
  if (!rec || Date.now() - (rec.at || 0) > STATUS_TTL) return false;
  return !rec.ok && COOLDOWN_CODES.has(Number(rec.status));
}
export function netStatusSnapshot() {
  const db = loadStatus();
  const now = Date.now();
  const out = {};
  for (const [host, rec] of Object.entries(db)) out[host] = { ...rec, ageMs: now - (rec.at || 0), stale: now - (rec.at || 0) > STATUS_TTL };
  return out;
}

// ── 限速 / 退避 ─────────────────────────────────────────────────────────────
const hostLast = new Map();
const hostPenalty = new Map();
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
async function throttle(url, opts = {}) {
  const host = hostOf(url);
  if (!host) return;
  const until = hostPenalty.get(host) || 0;
  if (until > Date.now()) await sleep(Math.min(until - Date.now(), 5000));
  const gap = Number(opts.minGapMs) || 1200;
  const wait = (hostLast.get(host) || 0) + gap - Date.now();
  if (wait > 0) await sleep(Math.min(wait, 5000));
  hostLast.set(host, Date.now());
}
function penalize(url, ms) {
  const host = hostOf(url);
  if (!host) return;
  hostPenalty.set(host, Date.now() + Math.max(1000, Math.min(ms, 60000)));
}

// ── curl 引擎（指纹兜底用）──────────────────────────────────────────────────
// Windows 自带 System32\curl.exe 的 libcurl 可能没有 HTTP2（硬加 --http2 会 16ms 直接失败），先探能力。
let curlHttp2 = null;
async function curlSupportsHttp2() {
  if (curlHttp2 !== null) return curlHttp2;
  curlHttp2 = await new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const c = spawn('curl', ['--version'], { windowsHide: true });
    c.stdout.on('data', (d) => { out += d.toString(); });
    c.on('error', () => finish(false));
    c.on('close', () => finish(/HTTP2/i.test(out)));
    setTimeout(() => { try { c.kill('SIGKILL'); } catch { /* 已退 */ } finish(false); }, 5000);
  });
  return curlHttp2;
}
export async function curlFetch(url, opts = {}) {
  const http2 = await curlSupportsHttp2();
  const timeoutSec = Math.max(3, Math.round((Number(opts.timeoutMs) || 20000) / 1000));
  const args = ['-s', '-L', '--compressed'];
  if (http2) args.push('--http2');
  if (opts.method === 'HEAD') args.push('-I');
  args.push('-m', String(timeoutSec), '-A', String(opts.userAgent || UA), '-H', 'accept: ' + (opts.accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'), '-H', 'accept-language: ' + (opts.acceptLanguage || 'zh-CN,zh;q=0.9,en;q=0.8'), '-w', '\n' + META + '%{http_code} %{url_effective}', url);
  if (opts.referer) args.push('-H', 'referer: ' + opts.referer);
  if (opts.cookie) args.push('-H', 'cookie: ' + opts.cookie);
  return new Promise((resolve) => {
    const started = Date.now();
    let out = '';
    let err = '';
    const child = spawn('curl', args, { windowsHide: true });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 已退 */ } }, (timeoutSec + 5) * 1000);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); if (out.length > 8 * 1024 * 1024) { try { child.kill('SIGKILL'); } catch { /* 已退 */ } } });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, status: 0, body: '', via: 'curl', ms: Date.now() - started, error: String(e?.message ?? e).slice(0, 120) }); });
    child.on('close', () => {
      clearTimeout(timer);
      const at = out.lastIndexOf(META);
      const body = at >= 0 ? out.slice(0, at) : out;
      const meta = at >= 0 ? out.slice(at + META.length).trim() : '';
      const sp = meta.indexOf(' ');
      const status = Number((sp >= 0 ? meta.slice(0, sp) : meta).trim()) || 0;
      const finalUrl = sp >= 0 ? meta.slice(sp + 1).trim() : '';
      const ok = status >= 200 && status < 400;
      resolve({ ok, status, body, finalUrl, via: 'curl', ms: Date.now() - started, error: ok ? '' : (err.slice(0, 120) || ('HTTP ' + status)) });
    });
  });
}

// ── 主入口：GET 文本 ────────────────────────────────────────────────────────
export async function httpRequest(url, opts = {}) {
  const started = Date.now();
  await throttle(url, opts);
  const quiet = Boolean(opts.noRecord);
  const headers = {
    'user-agent': opts.userAgent || UA,
    'accept-language': opts.acceptLanguage || 'zh-CN,zh;q=0.9,en;q=0.8',
    accept: opts.accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    ...(opts.referer ? { referer: opts.referer } : {}),
    ...(opts.headers || {})
  };
  let first;
  try {
    const res = await fetch(url, { method: opts.method || 'GET', headers, redirect: 'follow', signal: AbortSignal.timeout(Number(opts.timeoutMs) || 20000) });
    const body = await res.text();
    first = { ok: res.ok, status: res.status, body, finalUrl: res.url, via: 'fetch', ms: Date.now() - started, error: res.ok ? '' : 'HTTP ' + res.status };
  } catch (error) {
    first = { ok: false, status: 0, body: '', via: 'fetch', ms: Date.now() - started, error: String(error?.message ?? error).slice(0, 120) };
  }
  if (first.ok) { if (!quiet) noteHostResult(url, true, 'fetch', first.status, ''); return first; }
  // HEAD 不支持（405/501）→ 降级 GET 再探一次
  if (opts.method === 'HEAD' && [400, 405, 501].includes(first.status)) {
    return httpRequest(url, { ...opts, method: 'GET' });
  }
  if (opts.curlFallback !== false && (FINGERPRINT_CODES.has(first.status) || first.status === 0)) {
    const second = await curlFetch(url, opts);
    if (!quiet) noteHostResult(url, second.ok, 'curl', second.status, second.error);
    if (!second.ok && COOLDOWN_CODES.has(second.status)) penalize(url, 20000);
    return { ...second, attempts: [first.via + ':' + first.status, 'curl:' + second.status] };
  }
  if (COOLDOWN_CODES.has(first.status)) penalize(url, 20000);
  if (!quiet) noteHostResult(url, false, 'fetch', first.status, first.error);
  return first;
}

// ── 主入口：POST 表单/上传 ─────────────────────────────────────────────────
export async function httpPost(url, opts = {}) {
  const started = Date.now();
  await throttle(url, opts);
  const fields = opts.fields || {};
  const file = opts.file || null;
  try {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
    if (file && file.buffer) fd.append(file.field || 'file', new Blob([file.buffer], { type: file.type || 'image/png' }), file.filename || 'upload.png');
    const res = await fetch(url, {
      method: 'POST',
      body: fd,
      headers: { 'user-agent': opts.userAgent || UA, ...(opts.referer ? { referer: opts.referer } : {}) },
      signal: AbortSignal.timeout(Number(opts.timeoutMs) || 30000)
    });
    const body = await res.text();
    noteHostResult(url, res.ok, 'fetch', res.status, res.ok ? '' : 'HTTP ' + res.status);
    return { ok: res.ok, status: res.status, body, via: 'fetch', ms: Date.now() - started, error: res.ok ? '' : 'HTTP ' + res.status };
  } catch (error) {
    const msg = String(error?.message ?? error).slice(0, 120);
    noteHostResult(url, false, 'fetch', 0, msg);
    return { ok: false, status: 0, body: '', via: 'fetch', ms: Date.now() - started, error: msg };
  }
}

// ── 主入口：取二进制 ───────────────────────────────────────────────────────
export async function httpBuffer(url, opts = {}) {
  const started = Date.now();
  await throttle(url, opts);
  try {
    const res = await fetch(url, {
      headers: { 'user-agent': opts.userAgent || UA, accept: 'image/avif,image/webp,image/png,image/*,*/*;q=0.8', ...(opts.referer ? { referer: opts.referer } : {}) },
      redirect: 'follow',
      signal: AbortSignal.timeout(Number(opts.timeoutMs) || 12000)
    });
    if (res.ok) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length >= 2000 && buf.length <= 12 * 1024 * 1024) {
        noteHostResult(url, true, 'fetch', res.status, '');
        return { ok: true, buffer: buf, via: 'fetch', status: res.status, ms: Date.now() - started };
      }
      return { ok: false, buffer: null, via: 'fetch', status: res.status, ms: Date.now() - started, error: '尺寸不合规 ' + buf.length };
    }
    if (!FINGERPRINT_CODES.has(res.status)) {
      noteHostResult(url, false, 'fetch', res.status, 'HTTP ' + res.status);
      return { ok: false, buffer: null, via: 'fetch', status: res.status, ms: Date.now() - started, error: 'HTTP ' + res.status };
    }
  } catch { /* 落到 curl */ }
  const tmp = path.join(STATE_DIR, 'tmp', 'buf-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6) + '.bin');
  try { fs.mkdirSync(path.dirname(tmp), { recursive: true }); } catch { /* 已有 */ }
  const timeoutSec = Math.max(3, Math.round((Number(opts.timeoutMs) || 15000) / 1000));
  const args = ['-s', '-L', '--compressed', '-m', String(timeoutSec), '-A', String(opts.userAgent || UA), '-o', tmp, '-w', '%{http_code}', url];
  if (opts.referer) args.push('-H', 'referer: ' + opts.referer);
  const status = await new Promise((resolve) => {
    let out = '';
    const child = spawn('curl', args, { windowsHide: true });
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.on('error', () => resolve(0));
    child.on('close', () => resolve(Number(out.trim()) || 0));
  });
  try {
    const buf = status >= 200 && status < 400 ? fs.readFileSync(tmp) : null;
    if (buf && buf.length >= 2000 && buf.length <= 12 * 1024 * 1024) {
      noteHostResult(url, true, 'curl', status, '');
      return { ok: true, buffer: buf, via: 'curl', status, ms: Date.now() - started };
    }
    noteHostResult(url, false, 'curl', status, 'HTTP ' + status);
    return { ok: false, buffer: null, via: 'curl', status, ms: Date.now() - started, error: 'HTTP ' + status };
  } catch (error) {
    return { ok: false, buffer: null, via: 'curl', status, ms: Date.now() - started, error: String(error?.message ?? error).slice(0, 100) };
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* 已删 */ }
  }
}

export default { httpRequest, httpPost, httpBuffer, curlFetch, noteHostResult, hostCoolingDown, netStatusSnapshot };
