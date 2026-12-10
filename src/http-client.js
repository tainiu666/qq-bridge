// 统一 HTTP 客户端（2026-11-15 建；同日按爸爸要求去掉系统代理那套）
//
// 出站策略：**一律直连**。本机走 TUN，透明接管所有流量，程序不需要、也不应该再自己拨代理：
//   · Node 与 curl 都不读 Windows 注册表里的系统代理，之前为此写的代理路由是多余的一层；
//   · 而且 Chrome 会读注册表，被带去 7890 后 x.com 直接返 403（TUN 直连是 200）。
// 所以这里只保留两件真正有用的事：
//   1) 请求去重、主机冷却与限速；图片直链走独立的安全下载器；
//   2) 限速退避 + 可用性档案：429/403 指数退避，结果写 state/net-status.json（10 分钟 TTL），上层按它跳过坏源。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import dns from 'node:dns';
import { safeFetch, safeFetchBuffer, safeFetchRawBuffer, safePost, validateFetchUrl } from './safe-fetch.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const STATE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'state');
const STATUS_FILE = path.join(STATE_DIR, 'net-status.json');
const STATUS_TTL = 10 * 60 * 1000;
const META = '__CURL_META__';
const FINGERPRINT_CODES = new Set([403, 405, 406, 421, 451]);
const COOLDOWN_CODES = new Set([403, 429, 451]);
const HTTP_ALLOWED_HOSTS = [
  'bing.com', 'x.com', 'twitter.com', 'syndication.twimg.com',
  'publish.twitter.com', 'yandex.ru', 'yandex.com', 'search.yahoo.co.jp', 'google.com'
];
const POST_ALLOWED_HOSTS = ['saucenao.com', 'ascii2d.net', 'iqdb.org', 'trace.moe'];

function hostMatches(hostname, allowlist) {
  const host = String(hostname || '').toLowerCase();
  return allowlist.some((allowed) => host === allowed || host.endsWith('.' + allowed));
}

function isAllowedHttpHost(hostname) {
  return hostMatches(hostname, HTTP_ALLOWED_HOSTS);
}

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
const CURL_MAX_REDIRECTS = 5;
const CURL_MAX_TEXT_BYTES = 8 * 1024 * 1024;

async function curlSafeRequest(url, opts = {}, { binary = false, maxBytes = CURL_MAX_TEXT_BYTES, allowHost = null } = {}) {
  const started = Date.now();
  const timeoutMs = Math.max(1000, Math.min(600000, Number(opts.timeoutMs) || 20000));
  const method = String(opts.method || 'GET').toUpperCase();
  if (!['GET', 'HEAD'].includes(method)) throw new Error('curlFetch 只允许 GET 或 HEAD');
  const tempBase = path.join(STATE_DIR, 'tmp', 'curl-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
  const bodyFile = tempBase + '.body';
  const headersFile = tempBase + '.headers';
  let currentUrl = String(url);
  let initialOrigin = '';
  try {
    fs.mkdirSync(path.dirname(bodyFile), { recursive: true });
    for (let redirect = 0; redirect <= CURL_MAX_REDIRECTS; redirect += 1) {
      const remainingMs = timeoutMs - (Date.now() - started);
      if (remainingMs <= 0) throw new Error('请求总时限已到');
      const timeoutSec = Math.max(1, Math.ceil(remainingMs / 1000));
      const validated = await validateFetchUrl(currentUrl, {
        timeoutMs: remainingMs,
        ...(allowHost ? { allowHost } : {})
      });
      if (!initialOrigin) initialOrigin = validated.url.origin;
      const host = validated.url.hostname.replace(/^\[|\]$/g, '');
      const port = validated.url.port || (validated.url.protocol === 'https:' ? '443' : '80');
      const address = String(validated.ip).includes(':') ? `[${validated.ip}]` : validated.ip;
      const curlHost = host.includes(':') ? `[${host}]` : host;
      try { fs.unlinkSync(bodyFile); } catch {}
      try { fs.unlinkSync(headersFile); } catch {}
      const args = [
        '-sS', '--noproxy', '*', '--compressed', '--max-time', String(timeoutSec),
        '--max-filesize', String(maxBytes), '-A', String(opts.userAgent || UA),
        '-H', 'accept: ' + (opts.accept || (binary ? 'image/avif,image/webp,image/png,image/*,*/*;q=0.8' : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8')),
        '-H', 'accept-language: ' + (opts.acceptLanguage || 'zh-CN,zh;q=0.9,en;q=0.8'),
        '-D', headersFile, '-o', bodyFile, '-w', '%{http_code}',
        '--resolve', `${curlHost}:${port}:${address}`
      ];
      if (method === 'HEAD') args.push('-I');
      const crossOrigin = validated.url.origin !== initialOrigin;
      let referer = String(opts.referer || opts.headers?.referer || '');
      if (crossOrigin && referer) {
        try { referer = new URL(referer).origin + '/'; } catch { referer = ''; }
      }
      if (referer) args.push('-H', 'referer: ' + referer.slice(0, 512));
      for (const [name, value] of Object.entries(opts.headers || {})) {
        const cleanName = String(name).toLowerCase();
        const cleanValue = String(value ?? '').trim();
        const allowedHeader = /^(accept|accept-language|user-agent|referer|range|content-type|x-[a-z0-9-]+)$/.test(cleanName);
        const blockedHeader = /^(host|cookie|authorization|connection|proxy-|content-length|transfer-encoding)/.test(cleanName);
        if (!allowedHeader || blockedHeader || cleanName === 'referer' || /[\r\n]/.test(cleanValue)) continue;
        if (cleanValue.length > 4096 || (crossOrigin && !/^(accept|accept-language|user-agent|range)$/.test(cleanName))) continue;
        args.push('-H', cleanName + ': ' + cleanValue);
      }
      const cookie = String(opts.cookie ?? '').trim();
      if (cookie && cookie.length <= 4096 && !/[\r\n]/.test(cookie) && !crossOrigin) args.push('-H', 'cookie: ' + cookie);
      args.push(currentUrl);

      const response = await new Promise((resolve) => {
        let statusText = '';
        let errorText = '';
        let tooLarge = false;
        let child;
        try { child = spawn('curl', args, { windowsHide: true }); }
        catch (error) { resolve({ status: 0, code: -1, error: String(error?.message ?? error) }); return; }
        const sizeTimer = setInterval(() => {
          try {
            if (fs.statSync(bodyFile).size > maxBytes) {
              tooLarge = true;
              child.kill('SIGKILL');
            }
          } catch {}
        }, 50);
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, remainingMs);
        child.stdout.on('data', (chunk) => { statusText = (statusText + chunk.toString()).slice(-32); });
        child.stderr.on('data', (chunk) => { errorText = (errorText + chunk.toString()).slice(-1000); });
        child.on('error', (error) => {
          clearInterval(sizeTimer);
          clearTimeout(timer);
          resolve({ status: 0, code: -1, error: String(error?.message ?? error) });
        });
        child.on('close', (code) => {
          clearInterval(sizeTimer);
          clearTimeout(timer);
          resolve({ status: Number(statusText.trim()) || 0, code, error: tooLarge ? '响应超过大小限制' : errorText, tooLarge });
        });
      });
      if (response.tooLarge) throw new Error(`响应超过大小限制（${maxBytes} 字节）`);
      if (response.code !== 0) throw new Error(response.error || 'curl 请求失败');
      const rawHeaders = fs.existsSync(headersFile) ? fs.readFileSync(headersFile, 'utf8') : '';
      const blocks = rawHeaders.split(/\r?\n\r?\n/).filter(Boolean);
      const lastHeaders = blocks.at(-1) || '';
      const location = lastHeaders.match(/^location:\s*(.+)$/im)?.[1]?.trim();
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        if (!location) throw new Error(`重定向缺少 Location：HTTP ${response.status}`);
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }
      const size = fs.existsSync(bodyFile) ? fs.statSync(bodyFile).size : 0;
      if (size > maxBytes) throw new Error(`响应超过大小限制（${maxBytes} 字节）`);
      const buffer = size ? fs.readFileSync(bodyFile) : Buffer.alloc(0);
      return {
        ok: response.status >= 200 && response.status < 400,
        status: response.status,
        body: binary ? '' : buffer.toString('utf8'),
        buffer: binary ? buffer : undefined,
        finalUrl: currentUrl,
        via: 'curl',
        ms: Date.now() - started,
        error: response.status >= 200 && response.status < 400 ? '' : `HTTP ${response.status}`
      };
    }
    throw new Error('重定向次数过多，已停止');
  } finally {
    try { fs.unlinkSync(bodyFile); } catch {}
    try { fs.unlinkSync(headersFile); } catch {}
  }
}

export async function curlFetch(url, opts = {}) {
  try {
    return await curlSafeRequest(url, opts, { allowHost: isAllowedHttpHost });
  } catch (error) {
    return { ok: false, status: 0, body: '', finalUrl: '', via: 'safe-fetch', ms: 0, error: String(error?.message ?? error).slice(0, 120) };
  }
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
    const result = await safeFetch(url, 8 * 1024 * 1024, {
      timeoutMs: opts.timeoutMs,
      method: opts.method || 'GET',
      maxRedirects: 5,
      headers,
      allowHost: opts.allowHost || isAllowedHttpHost
    });
    const ok = result.statusCode >= 200 && result.statusCode < 400;
    first = { ok, status: result.statusCode, body: result.body, finalUrl: result.url, via: 'safe-fetch', ms: Date.now() - started, error: ok ? '' : 'HTTP ' + result.statusCode };
  } catch (error) {
    first = { ok: false, status: 0, body: '', via: 'fetch', ms: Date.now() - started, error: String(error?.message ?? error).slice(0, 120) };
  }
  if (first.ok) { if (!quiet) noteHostResult(url, true, 'fetch', first.status, ''); return first; }
  // HEAD 不支持（405/501）→ 降级 GET 再探一次
  if (opts.method === 'HEAD' && [400, 405, 501].includes(first.status)) {
    return httpRequest(url, { ...opts, method: 'GET' });
  }
  if (opts.curlFallback !== false && (FINGERPRINT_CODES.has(first.status) || first.status === 0)) {
    const second = await curlFetch(url, { ...opts, headers });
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
  const maxRequestBytes = 12 * 1024 * 1024;
  try {
    const boundary = '----qqbridge-' + process.pid + '-' + Math.random().toString(36).slice(2);
    const chunks = [];
    let bodyBytes = 0;
    const append = (chunk) => {
      if (bodyBytes + chunk.length > maxRequestBytes) {
        throw new Error(`POST 正文超过大小限制（${maxRequestBytes} 字节）`);
      }
      bodyBytes += chunk.length;
      chunks.push(chunk);
    };
    const appendField = (name, value) => {
      const cleanName = String(name).replace(/["\r\n]/g, '_').slice(0, 128);
      const text = String(value);
      const prefix = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${cleanName}"\r\n\r\n`);
      const valueBytes = Buffer.byteLength(text);
      if (bodyBytes + prefix.length + valueBytes + 2 > maxRequestBytes) {
        throw new Error(`POST 正文超过大小限制（${maxRequestBytes} 字节）`);
      }
      append(prefix);
      append(Buffer.from(text));
      append(Buffer.from('\r\n'));
    };
    for (const [name, value] of Object.entries(fields)) appendField(name, value);
    if (file && Buffer.isBuffer(file.buffer)) {
      const field = String(file.field || 'file').replace(/["\r\n]/g, '_').slice(0, 128);
      const filename = String(file.filename || 'upload.bin').replace(/["\r\n]/g, '_').slice(0, 255);
      const type = String(file.type || 'application/octet-stream').replace(/[\r\n]/g, '').slice(0, 128);
      const prefix = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`);
      if (bodyBytes + prefix.length + file.buffer.length + 2 > maxRequestBytes) {
        throw new Error(`POST 正文超过大小限制（${maxRequestBytes} 字节）`);
      }
      append(prefix);
      append(file.buffer);
      append(Buffer.from('\r\n'));
    }
    append(Buffer.from(`--${boundary}--\r\n`));
    const bodyBuffer = Buffer.concat(chunks);
    const result = await safePost(url, bodyBuffer, 8 * 1024 * 1024, {
      timeoutMs: opts.timeoutMs,
      maxRequestBytes,
      lookup: dns.promises.lookup,
      allowHost: (host) => hostMatches(host, POST_ALLOWED_HOSTS),
      headers: {
        'content-type': 'multipart/form-data; boundary=' + boundary,
        accept: 'text/html,application/json,*/*',
        ...(opts.referer ? { referer: opts.referer } : {}),
        ...(opts.userAgent ? { 'user-agent': opts.userAgent } : {})
      }
    });
    const ok = result.statusCode >= 200 && result.statusCode < 300;
    noteHostResult(url, ok, 'safe-post', result.statusCode, ok ? '' : 'HTTP ' + result.statusCode);
    return { ok, status: result.statusCode, body: result.body, via: 'safe-post', ms: Date.now() - started, error: ok ? '' : 'HTTP ' + result.statusCode };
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
    const result = await safeFetchBuffer(url, 12 * 1024 * 1024, {
      timeoutMs: opts.timeoutMs,
      referer: opts.referer,
      userAgent: opts.userAgent || UA,
      headers: opts.headers || {},
      maxRedirects: 5
    });
    if (result.statusCode >= 200 && result.statusCode < 300) {
      const buf = result.buffer;
      if (buf.length >= 2000 && buf.length <= 12 * 1024 * 1024) {
        noteHostResult(url, true, 'safe-fetch', result.statusCode, '');
        return { ok: true, buffer: buf, via: 'safe-fetch', status: result.statusCode, ms: Date.now() - started };
      }
      return { ok: false, buffer: null, via: 'safe-fetch', status: result.statusCode, ms: Date.now() - started, error: '尺寸不合规 ' + buf.length };
    }
    if (!FINGERPRINT_CODES.has(result.statusCode)) {
      noteHostResult(url, false, 'safe-fetch', result.statusCode, 'HTTP ' + result.statusCode);
      return { ok: false, buffer: null, via: 'safe-fetch', status: result.statusCode, ms: Date.now() - started, error: 'HTTP ' + result.statusCode };
    }
  } catch (error) {
    const message = String(error?.message ?? error);
    if (/禁止|仅允许|URL 无效|凭据|不在允许列表|超过大小限制|不是有效图片|域名解析到/.test(message)) {
      noteHostResult(url, false, 'safe-fetch', 0, message);
      return { ok: false, buffer: null, via: 'safe-fetch', status: 0, ms: Date.now() - started, error: message.slice(0, 120) };
    }
  }
  try {
    const result = await curlSafeRequest(url, { ...opts, userAgent: opts.userAgent || UA }, {
      binary: true,
      method: opts.method || 'GET',
      maxBytes: 12 * 1024 * 1024
    });
    if (!result.ok) {
      noteHostResult(url, false, 'curl', result.status, result.error);
      return { ok: false, buffer: null, via: 'curl', status: result.status, ms: Date.now() - started, error: result.error };
    }
    const buf = result.buffer;
    if (buf.length >= 2000 && looksLikeSupportedImage(buf)) {
      noteHostResult(url, true, 'curl', result.status, '');
      return { ok: true, buffer: buf, via: 'curl', status: result.status, ms: Date.now() - started };
    }
    noteHostResult(url, false, 'curl', result.status, '尺寸或图片格式不合规 ' + buf.length);
    return { ok: false, buffer: null, via: 'curl', status: result.status, ms: Date.now() - started, error: '尺寸或图片格式不合规 ' + buf.length };
  } catch (error) {
    const msg = String(error?.message ?? error).slice(0, 100);
    noteHostResult(url, false, 'safe-fetch/curl', 0, msg);
    return { ok: false, buffer: null, via: 'safe-fetch/curl', status: 0, ms: Date.now() - started, error: msg };
  }
}

function looksLikeSupportedImage(buf) {
  return buf.length >= 12 && (
    (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)
    || (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
    || buf.toString('ascii', 0, 6) === 'GIF87a'
    || buf.toString('ascii', 0, 6) === 'GIF89a'
    || (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP')
  );
}

export default { httpRequest, httpPost, httpBuffer, curlFetch, noteHostResult, hostCoolingDown, netStatusSnapshot };
