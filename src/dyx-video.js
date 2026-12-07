// 多平台视频解析 + 下载：走 dyxhsdownloader.com（抖音/小红书/快手/B站/微博/TikTok/IG/X/Reddit）。
//
// 本机三个坑：
//   ① DNS 返回伪地址（public-ip-xxxx），Chrome 判成 ERR_ADDRESS_INVALID，但 Node 能连
//      → 给 Chrome 挂本地 CONNECT 转发代理，DNS 交回系统。
//   ② 站点在 Cloudflare 后面，headless 直接被拦（403 Just a moment）→ 必须有头 Chrome，
//      窗口放屏幕外（--window-position=-3000,-3000）。
//   ③ 各平台直链有防盗链/签名（B站不带 Range 就 567）→ 不碰直链，
//      改用站点的下载代理端点：GET /api/download?source=<原链接>&kind=video&download=1
//      实测直接返回 200 video/mp4 完整流，它自己处理平台验证，比什么都省事。
//
// 结果页结构（2026-11-12 实测）：
//   button.dl-btn.primary → 前端就是拼上面那个 /api/download 地址；所以我们跳过点击，
//   只借浏览器拿元数据（标题在 JSON 里，作者只在 DOM 的 .author 里）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const DYX_SITE = 'https://dyxhsdownloader.com/';

export const DYX_LIMITS = Object.freeze({
  warmupMs: 9000,      // 页面就绪后静置（给 Cloudflare 静默验证留时间）
  parseMs: 45000,      // 点解析后等 /api/parse（配合退避重试，总时长仍可控）
  maxBytes: 100 * 1024 * 1024,
  downloadMs: 300000
});

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 找本机 Chrome/Edge。 */
export function findChrome() {
  const cands = [
    process.env.DYX_CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe') : '',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
  ].filter(Boolean);
  for (const p of cands) { try { if (fs.existsSync(p)) return p; } catch {} }
  return '';
}

/** 本地 CONNECT 转发代理：域名交给 Node/系统解析，绕开 Chrome 的伪地址判定。 */
export function startForwardProxy() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => { try { res.writeHead(400); res.end(); } catch {} });
    srv.on('connect', (req, clientSocket, head) => {
      const [host, port] = String(req.url || '').split(':');
      if (!host) { try { clientSocket.destroy(); } catch {} return; }
      const up = net.connect({ host, port: Number(port) || 443 }, () => {
        try { clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); } catch {}
        if (head && head.length) up.write(head);
        up.pipe(clientSocket);
        clientSocket.pipe(up);
      });
      up.on('error', () => { try { clientSocket.destroy(); } catch {} });
      clientSocket.on('error', () => { try { up.destroy(); } catch {} });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, close: () => { try { srv.close(); } catch {} } }));
  });
}

// 同一时刻只跑一个浏览器会话：profile、端口、Chrome 实例都不适合并发。
let chain = Promise.resolve();
function withLock(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

function pickPort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function httpJson(url, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs || 3000 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

async function waitDevtools(port, deadline) {
  while (Date.now() < deadline) {
    const list = await httpJson('http://127.0.0.1:' + port + '/json/list', 1500);
    if (Array.isArray(list)) {
      const page = list.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    }
    await sleep(250);
  }
  return '';
}

/** 起有头 Chrome（屏幕外）并连 CDP，把 send/evaluate/事件交给回调。 */
async function withBrowser(opts, fn) {
  const chromePath = String(opts.browserPath || '').trim() || findChrome();
  if (!chromePath) return { ok: false, error: '找不到 Chrome/Edge 可执行文件' };
  const proxy = await startForwardProxy();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dyx-prof-'));
  const port = await pickPort();
  const args = [
    '--window-position=-3000,-3000',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-dev-shm-usage',
    '--mute-audio',
    '--disable-blink-features=AutomationControlled',
    '--exclude-switches=enable-automation',
    '--disable-component-update',
    '--disable-sync',
    '--window-size=1200,820',
    '--lang=zh-CN',
    '--proxy-server=http://127.0.0.1:' + proxy.port,
    '--user-data-dir=' + profileDir,
    '--remote-debugging-port=' + port,
    'about:blank'
  ];
  let child = null;
  let ws = null;
  const cleanup = () => {
    try { if (child && child.pid) execFileSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true }); } catch {}
    try { proxy.close(); } catch {}
    // 【2026-11-12】Chrome 退出后 profile 里的文件可能还被句柄占着，一次删不掉就留下垃圾
    // （调试期实测堆过 189MB）。多试几次，每次隔 150ms 等句柄释放。
    try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch {}
  };
  try {
    child = spawn(chromePath, args, { windowsHide: false, stdio: ['ignore', 'ignore', 'ignore'] });
    const wsUrl = await waitDevtools(port, Date.now() + 25000);
    if (!wsUrl) return { ok: false, error: 'DevTools 未就绪（Chrome 起不来）' };
    const WS = globalThis.WebSocket;
    if (typeof WS !== 'function') return { ok: false, error: '当前 Node 没有 WebSocket' };
    ws = new WS(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS 连接超时')), 10000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('WS 连接失败')); }, { once: true });
    });
    let nextId = 1;
    const pending = new Map();
    const listeners = new Set();
    const send = (method, params) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      try { ws.send(JSON.stringify({ id, method, params: params || {} })); } catch (e) { pending.delete(id); reject(e); }
      setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('CDP 超时 ' + method)); } }, 35000);
    });
    const evaluate = async (expr) => {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      return r && r.result ? r.result.value : null;
    };
    const onEvent = (cb) => { listeners.add(cb); return () => listeners.delete(cb); };
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const slot = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) slot.reject(new Error(msg.error.message || 'CDP 错误'));
        else slot.resolve(msg.result);
        return;
      }
      if (!msg.method) return;
      for (const cb of listeners) { try { cb(msg); } catch {} }
    });
    await send('Page.enable');
    await send('Network.enable', { maxTotalBufferSize: 64 * 1024 * 1024, maxResourceBufferSize: 32 * 1024 * 1024 });
    return await fn({ send, evaluate, onEvent });
  } catch (error) {
    return { ok: false, error: '浏览器异常：' + String((error && error.message) || error).slice(0, 160) };
  } finally {
    try { if (ws) ws.close(); } catch {}
    cleanup();
  }
}

/** 统一 /api/parse 的返回结构。 */
function normalizeParse(json) {
  if (!json || typeof json !== 'object') return { ok: false, error: '解析结果为空' };
  if (json.error) return { ok: false, error: String(json.error).slice(0, 200) };
  if (json.success === false) return { ok: false, error: String(json.message || json.error || '解析失败').slice(0, 200) };
  const d = json.data || {};
  const videoUrl = String(d.videoUrl || d.video_url || d.playUrl || d.url || '').trim();
  const altUrl = String(d.videoUrlAlt || d.playUrlAlt || d.backupUrl || '').trim();
  const images = [];
  const rawImages = d.images || d.imageList || d.pics || d.photos || [];
  if (Array.isArray(rawImages)) {
    for (const it of rawImages) {
      const u = typeof it === 'string' ? it : String(it?.url || it?.src || it?.imageUrl || '');
      if (u) images.push(u);
    }
  }
  if (!videoUrl && !altUrl && !images.length) return { ok: false, error: '返回里没有可下载地址' };
  return {
    ok: true,
    provider: String(json.provider || d.platform || '').trim(),
    type: String(d.type || (videoUrl || altUrl ? 'video' : 'images')).trim(),
    title: String(d.title || d.desc || d.text || '').trim(),
    author: String(d.author || d.nickname || d.uploader || d.userName || '').trim(),
    durationSec: Math.round(Number(d.duration || d.durationSec || 0) || 0),
    videoUrl,
    altUrl,
    images: images.slice(0, 20),
    resolvedUrl: String(json.resolvedUrl || '').trim()
  };
}

/** 作者名只在 DOM 的 .author 里（innerText 是「图标
昵称」，取最后一行）。 */
const AUTHOR_EXPR = '(function(){var e=document.querySelector(".author");if(e){var ls=String(e.innerText||"").split(String.fromCharCode(10)).map(function(s){return s.trim();}).filter(function(s){return s.length>0;});if(ls.length)return ls[ls.length-1];}return "";})()';

/** 轮询等输入框就绪，同时识别 Cloudflare 挑战页。 */
async function waitInputReady(env, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const EXPR = '(function(){var i=document.querySelector(".input-wrap input, input[type=text]");if(i)return "ready";var t=String(document.title||"");if(/Just a moment|Attention Required|Checking your browser|请稍候/i.test(t)||document.querySelector("#challenge-form,.cf-error-details"))return "challenge";return "wait";})()';
  while (Date.now() < deadline) {
    let st = 'wait';
    try { st = await env.evaluate(EXPR); } catch { st = 'wait'; }
    if (st === 'ready') return { ok: true };
    if (st === 'challenge') return { ok: false, challenge: true };
    await sleep(500);
  }
  return { ok: false };
}

/** 在首页填链接、提交，返回解析结果 + 从 DOM 补的作者。 */
async function parseMeta(link, opts = {}) {
  const target = String(link || '').trim();
  if (!target) return { ok: false, error: '缺少链接' };
  const warmupMs = Number(opts.warmupMs) || DYX_LIMITS.warmupMs;
  const parseMs = Number(opts.parseMs) || DYX_LIMITS.parseMs;
  return withBrowser(opts, async (env) => {
    let done = null;
    const parsed = new Promise((resolve) => { done = resolve; });
    env.onEvent((msg) => {
      if (msg.method !== 'Network.responseReceived') return;
      const p = msg.params || {};
      const resp = p.response || {};
      if (!String(resp.url || '').includes('/api/parse')) return;
      env.send('Network.getResponseBody', { requestId: p.requestId }).then((b) => {
        const raw = b && b.base64Encoded ? Buffer.from(String(b.body || ''), 'base64').toString('utf8') : String((b && b.body) || '');
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        done({ status: resp.status, json, raw: raw.slice(0, 300) });
      }).catch((e) => done({ status: resp.status, json: null, raw: '取响应体失败：' + String(e.message) }));
    });

    await env.send('Page.navigate', { url: DYX_SITE });
    // 【2026-11-17 修·P1】原来是「固定等 9 秒再查一次输入框」，撞上 Cloudflare 静默验证就
    // 直接报「页面输入框没找到（站点结构可能变了）」—— 实测站点结构根本没变（bundle 里
    // /api/parse、.input-wrap input、button.btn-primary 都还在），只是那一刻 DOM 还没挂载。
    // 改成轮询等输入框就绪，并把挑战页单独认出来，报错才说得清是哪一种。
    const readyWaitMs = warmupMs + 16000;
    const ready = await waitInputReady(env, readyWaitMs);
    if (!ready.ok) {
      if (ready.challenge) return { ok: false, stage: 'challenge', error: '站点被 Cloudflare 拦（挑战页），稍后重试' };
      return { ok: false, stage: 'timeout', error: '页面输入框没找到（等了 ' + Math.round(readyWaitMs / 1000) + 's 仍未挂载）' };
    }
    const fill = await env.evaluate('(function(){var i=document.querySelector(".input-wrap input, input[type=text]");if(!i)return "no-input";var s=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,"value").set;s.call(i,' + JSON.stringify(target) + ');i.dispatchEvent(new Event("input",{bubbles:true}));i.dispatchEvent(new Event("change",{bubbles:true}));return i.value.slice(0,80);})()');
    if (fill === 'no-input') return { ok: false, stage: 'timeout', error: '页面输入框没找到（站点结构可能变了）' };
    await sleep(1500);
    await env.evaluate('(function(){var b=document.querySelector("form.input-wrap button.btn-primary")||document.querySelector("button.btn-primary");if(!b)return "no-btn";b.click();return "clicked";})()');
    const result = await Promise.race([parsed, sleep(parseMs).then(() => null)]);
    if (!result) return { ok: false, stage: 'timeout', error: '解析超时（' + Math.round(parseMs / 1000) + 's 内没有响应）' };
    if (result.status !== 200 && !result.json) return { ok: false, error: '接口 HTTP ' + result.status + '：' + String(result.raw || '').slice(0, 120) };
    const norm = normalizeParse(result.json);
    if (!norm.ok) {
      // 站点出错时经常回 HTTP 200 + 一行纯文本（例如 No data found for resource with given identifier），
      // 不把原文带出来，日志里只会看到"解析结果为空"，等于白查。
      const hint = String(result.raw || '').trim().replace(/\s+/g, ' ').slice(0, 120);
      return { ...norm, error: hint && !String(norm.error || '').includes(hint) ? norm.error + '（站点返回：' + hint + '）' : norm.error };
    }
    // 结果页渲染出作者后再收尾
    let author = '';
    for (let i = 0; i < 10; i++) {
      await sleep(600);
      author = String(await env.evaluate(AUTHOR_EXPR) || '').trim();
      if (author) break;
    }
    return author ? { ...norm, author } : norm;
  });
}

/**
 * 带退避重试的解析。
 * 【2026-11-17 修·P1】原来只试一次：撞上 Cloudflare 挑战页或站点对 X/IG 抓不动就整条失败，
 * 群里只收到一句「弄不下来」。现在挑战页 / 超时退避 8 秒重试一次，其它错误（站点明确说抓不到）
 * 不重试，免得白等。
 */
async function parseMetaRetry(link, opts = {}) {
  const tries = Math.max(1, Math.min(3, Number(opts.tries) || 2));
  const onLog = typeof opts.log === 'function' ? opts.log : () => {};
  let last = null;
  for (let i = 0; i < tries; i++) {
    last = await parseMeta(link, opts);
    if (last && last.ok) return last;
    const retryable = !!last && (last.stage === 'challenge' || last.stage === 'timeout');
    if (!retryable || i === tries - 1) return last;
    const waitMs = Number(opts.retryDelayMs) || 8000;
    onLog('[dyx] 第 ' + (i + 1) + ' 次解析失败（' + String(last.error || '').slice(0, 60) + '），' + Math.round(waitMs / 1000) + 's 后重试');
    await sleep(waitMs);
  }
  return last;
}

/** 纯解析（不下载）。 */
export async function parseViaDyx(link, opts = {}) {
  return withLock(() => parseMetaRetry(link, opts));
}

/**
 * 站点自己的下载代理端点 —— 前端「下载无水印视频」按钮就是拼这个地址。
 * 实测 GET 直接返回 200 video/mp4 完整流，不需要浏览器、不需要平台 cookie。
 */
export function siteDownloadUrl(sourceLink, kind = 'video') {
  return 'https://dyxhsdownloader.com/api/download?source=' + encodeURIComponent(String(sourceLink || '')) + '&kind=' + encodeURIComponent(kind) + '&download=1';
}

/** 按 provider 给下载直链配 Referer（只在直链兜底时用）。 */
export function refererForUrl(videoUrl, provider) {
  const p = String(provider || '').toLowerCase();
  const u = String(videoUrl || '');
  if (p === 'bilibili' || /bilivideo|bilibili/i.test(u)) return 'https://www.bilibili.com/';
  if (p === 'douyin' || /douyin|iesdouyin/i.test(u)) return 'https://www.douyin.com/';
  if (p === 'xiaohongshu' || /xhscdn|xhs\.com/i.test(u)) return 'https://www.xiaohongshu.com/';
  if (p === 'weibo' || /weibo/i.test(u)) return 'https://weibo.com/';
  if (p === 'kuaishou' || /kuaishou/i.test(u)) return 'https://www.kuaishou.com/';
  return '';
}

/**
 * 完整流程：浏览器解析拿元数据 → 走站点代理端点下载。
 * @returns {Promise<{ok:boolean, file?:string, bytes?:number, title?:string, author?:string, provider?:string, source?:string, error?:string}>}
 */
export async function fetchVideoViaDyx(link, opts = {}) {
  const target = String(link || '').trim();
  if (!target) return { ok: false, error: '缺少链接' };
  const outDir = String(opts.dir || '').trim();
  if (!outDir) return { ok: false, error: '缺少下载目录' };
  const onLog = typeof opts.log === 'function' ? opts.log : () => {};
  const maxBytes = Number(opts.maxBytes) || DYX_LIMITS.maxBytes;

  return withLock(async () => {
    const meta = await parseMetaRetry(target, opts);
    if (!meta.ok) return meta;
    onLog('[dyx] 解析成功：' + String(meta.title || '').slice(0, 40) + '｜作者：' + (meta.author || '未知'));
    const dl = await downloadViaDyx(siteDownloadUrl(target), { dir: outDir, maxBytes, downloadMs: opts.downloadMs });
    if (dl.ok) {
      return { ok: true, file: dl.file, bytes: dl.bytes, title: meta.title, author: meta.author, provider: meta.provider, source: 'site' };
    }
    onLog('[dyx] 站点代理下载失败：' + dl.error + '，改用直链兜底');
    const direct = meta.videoUrl || meta.altUrl;
    if (direct) {
      const fb = await downloadViaDyx(direct, { dir: outDir, referer: refererForUrl(direct, meta.provider), maxBytes, downloadMs: opts.downloadMs });
      if (fb.ok) return { ok: true, file: fb.file, bytes: fb.bytes, title: meta.title, author: meta.author, provider: meta.provider, source: 'direct' };
      return { ok: false, error: fb.error, title: meta.title, author: meta.author, provider: meta.provider };
    }
    return { ok: false, error: dl.error, title: meta.title, author: meta.author };
  });
}

/** 流式下载（站点代理端点 / 直链都走这里）。超限中断、非 2xx 自动补 Range 重试。 */
export async function downloadViaDyx(url, opts = {}) {
  const dir = String(opts.dir || '').trim();
  const target = String(url || '').trim();
  if (!dir) return { ok: false, error: '缺少下载目录' };
  if (!target) return { ok: false, error: '缺少下载地址' };
  fs.mkdirSync(dir, { recursive: true });
  const maxBytes = Number(opts.maxBytes) || DYX_LIMITS.maxBytes;
  const timeoutMs = Number(opts.downloadMs) || DYX_LIMITS.downloadMs;
  const referer = String(opts.referer || '');
  const ext = (() => {
    try {
      const p = new URL(target).pathname;
      const m = /\.(mp4|m4v|mov|webm|mkv|flv|m3u8)$/i.exec(p);
      return m ? '.' + m[1].toLowerCase() : '.mp4';
    } catch { return '.mp4'; }
  })();
  const uniq = Math.random().toString(36).slice(2, 8);
  const file = path.join(dir, 'dyx-' + Date.now() + '-' + uniq + ext);
  const ac = new AbortController();
  const timer = setTimeout(() => { try { ac.abort(); } catch {} }, timeoutMs);
  try {
    const headers = { 'user-agent': UA, accept: '*/*' };
    if (referer) { headers.referer = referer; headers.origin = referer.replace(/\/$/, ''); }
    let res = await fetch(target, { headers, signal: ac.signal, redirect: 'follow' });
    if (!res.ok) {
      try { await res.body?.cancel(); } catch {}
      res = await fetch(target, { headers: { ...headers, range: 'bytes=0-' }, signal: ac.signal, redirect: 'follow' });
    }
    if (!res.ok) return { ok: false, error: '返回 HTTP ' + res.status };
    const total = Number(res.headers.get('content-length') || 0);
    if (total > maxBytes) return { ok: false, error: '文件 ' + (total / 1048576).toFixed(0) + 'MB，超过上限' };
    if (!res.body) return { ok: false, error: '响应没有正文' };
    let written = 0;
    const counter = new TransformStream({
      transform(chunk, ctrl) {
        written += chunk.length;
        if (written > maxBytes) { try { ac.abort(); } catch {} ctrl.error(new Error('超过体积上限')); return; }
        ctrl.enqueue(chunk);
      }
    });
    await pipeline(Readable.fromWeb(res.body.pipeThrough(counter)), fs.createWriteStream(file));
    const bytes = fs.existsSync(file) ? fs.statSync(file).size : 0;
    if (!bytes || bytes < 1024) { try { fs.unlinkSync(file); } catch {} return { ok: false, error: '下载完成但文件异常（' + bytes + 'B）' }; }
    return { ok: true, file, bytes };
  } catch (error) {
    try { fs.unlinkSync(file); } catch {}
    return { ok: false, error: '下载失败：' + String((error && error.message) || error).slice(0, 160) };
  } finally {
    clearTimeout(timer);
  }
}
