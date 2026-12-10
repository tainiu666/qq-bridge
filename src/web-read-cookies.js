// 带 cookie 的网页渲染：CDP 注入 Netscape 格式 cookie，再导航取 DOM。
// 为什么不用 --cookies-file / --user-data-dir 预置：Chrome 127+ 的 cookie 是 App-Bound 加密，
// 直接写 sqlite 读不出来；CDP 的 Network.setCookie 是明文注入，绕开加密。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import { validateBrowserRequest } from './web-request-guard.js';

function pickPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

/** 解析浏览器插件导出的 Netscape cookie txt。 */
export function parseCookiesFile(file) {
  const out = [];
  let raw = '';
  try { raw = fs.readFileSync(String(file), 'utf8'); } catch { return out; }
  const lines = raw.split(String.fromCharCode(10));
  for (let line of lines) {
    line = line.replace(new RegExp(String.fromCharCode(13), 'g'), '');
    if (!line) continue;
    if (line.startsWith('#')) {
      if (!line.startsWith('#HttpOnly_')) continue;
      line = line.slice(10)   // 【2026-11-11 修·P0】'#HttpOnly_'.length === 10，少切一位会把域写成 "_.douyin.com";
    }
    const parts = line.split(String.fromCharCode(9));
    if (parts.length < 7) continue;
    const domain = String(parts[0] || '').trim();
    const name = String(parts[5] || '').trim();
    const value = parts.slice(6).join(String.fromCharCode(9));
    if (!domain || !name) continue;
    const expires = Number(parts[4]);
    out.push({
      domain,
      path: String(parts[2] || '/') || '/',
      secure: String(parts[3] || '').toUpperCase() === 'TRUE',
      httpOnly: false,
      expires: Number.isFinite(expires) && expires > 0 ? Math.floor(expires) : undefined,
      name,
      value
    });
  }
  return out;
}

// 把浏览器里的 cookie 回写成 Netscape txt（验证通过后的票据要留住，不然下次又撞验证码）。
// keepDomains 里的域名（含子域/父域）才写，避免把浏览器顺手存的别家 cookie 灌进来。
export function writeCookiesFile(file, cookies, keepDomains) {
  const want = (keepDomains || []).map((d) => String(d || '').replace(/^\./, '').toLowerCase()).filter(Boolean);
  const rows = [];
  const seen = new Set();
  for (const c of cookies || []) {
    if (!c || !c.name) continue;
    const dom = String(c.domain || '');
    if (!dom) continue;
    const bare = dom.replace(/^\./, '').toLowerCase();
    if (want.length) {
      let hit = false;
      for (const w of want) {
        if (bare === w || bare.endsWith('.' + w) || w.endsWith('.' + bare)) { hit = true; break; }
      }
      if (!hit) continue;
    }
    const key = dom + '|' + String(c.path || '/') + '|' + c.name;
    if (seen.has(key)) continue;
    seen.add(key);
    const exp = Number(c.expires);
    const expires = Number.isFinite(exp) && exp > 0 ? Math.floor(exp) : 0;
    const secure = c.secure ? 'TRUE' : 'FALSE';
    const sub = dom.startsWith('.') ? 'TRUE' : 'FALSE';
    const path = String(c.path || '/') || '/';
    const domOut = c.httpOnly ? '#HttpOnly_' + dom : dom;
    rows.push([domOut, sub, path, secure, String(expires), c.name, String(c.value == null ? '' : c.value)].join(String.fromCharCode(9)));
  }
  if (!rows.length) return 0;
  const head = ['# Netscape HTTP Cookie File', '# 由 web-browse 自动回写（含验证通过后的票据）'];
  try {
    fs.writeFileSync(String(file), head.concat(rows).join(String.fromCharCode(10)) + String.fromCharCode(10), 'utf8');
    return rows.length;
  } catch { return 0; }
}

function httpJson(url, timeoutMs) {
  return new Promise((resolve) => {
    const r = http.get(url, { timeout: timeoutMs || 3000 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch { resolve(null); } });
    });
    r.on('error', () => resolve(null));
    r.on('timeout', () => { r.destroy(); resolve(null); });
  });
}

async function waitForDevtools(port, deadline) {
  while (Date.now() < deadline) {
    const list = await httpJson('http://127.0.0.1:' + port + '/json/list', 2500);
    if (Array.isArray(list)) {
      const page = list.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  return null;
}

export async function renderWithCookies(browserPath, url, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) || 35000;
  const cookies = opts.cookiesFile ? parseCookiesFile(opts.cookiesFile) : [];
  const profileDir = String(opts.profileDir || '').replace(new RegExp(String.fromCharCode(92) + String.fromCharCode(92), 'g'), '/');
  let port;
  try { port = await pickPort(); } catch (error) { return { ok: false, error: '取端口失败：' + (error?.message ?? error) }; }
  let child;
  try {
    child = spawn(browserPath, [
      '--headless=new',
      '--disable-gpu',
      '--disable-extensions',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-dev-shm-usage',
      '--mute-audio',
      '--window-size=1440,960',
      // 【2026-11-15 加】本机走 TUN，Chrome 不该再去读注册表里的系统代理
      // （被带去 7890 后 x.com 直接返 403 错误页）。一律强制直连，让流量走 TUN。
      '--no-proxy-server',
      '--proxy-bypass-list=*',
      // 无头 Chrome 的默认 UA 里带 "HeadlessChrome"，不少站点（含 x.com）见到就 403。
      // 换成正常 Chrome UA，页面才会真的渲染出来。
      '--user-agent=' + (opts.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'),
      '--user-data-dir=' + profileDir,
      '--remote-debugging-port=' + port,
      'about:blank'
    ], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });
  } catch (error) {
    return { ok: false, error: '浏览器启动失败：' + (error?.message ?? error) };
  }
  const cleanup = () => { try { child.kill('SIGKILL'); } catch {} };
  try {
    const wsUrl = await waitForDevtools(port, Date.now() + 15000);
    if (!wsUrl) { cleanup(); return { ok: false, error: 'DevTools 未就绪' }; }
    const WS = globalThis.WebSocket;
    if (typeof WS !== 'function') { cleanup(); return { ok: false, error: '当前 Node 没有 WebSocket，无法走 CDP' }; }
    const ws = new WS(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS 连接超时')), 8000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('WS 连接失败')); }, { once: true });
    });
    let nextId = 1;
    const pending = new Map();
    const events = [];
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
      if (msg?.method === 'Fetch.requestPaused') {
        const params = msg.params || {};
        void validateBrowserRequest(String(params.request?.url || '')).then(() =>
          send('Fetch.continueRequest', { requestId: params.requestId }))
          .catch(() => send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' }))
          .catch(() => {});
      } else if (msg && msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || 'CDP 错误'));
        else resolve(msg.result);
      } else if (msg && msg.method) {
        events.push(msg.method);
      }
    });
    const send = (method, params) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      try { ws.send(JSON.stringify({ id, method, params: params || {} })); } catch (error) { pending.delete(id); reject(error); }
      setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('CDP 超时 ' + method)); } }, Math.min(timeoutMs, 20000));
    });
    await send('Network.enable', {});
    await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    await send('Page.enable', {});
    let injected = 0;
    if (cookies.length) {
      const batch = cookies.map((c) => {
        const one = { name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure };
        if (c.expires) one.expires = c.expires;
        return one;
      });
      try { const r = await send('Network.setCookies', { cookies: batch }); injected = batch.length - ((r && r.failedCookies) ? r.failedCookies.length : 0); }
      catch { for (const one of batch) { try { await send('Network.setCookie', one); injected += 1; } catch {} } }
    }
    await send('Page.navigate', { url });
    const navDeadline = Date.now() + Math.min(timeoutMs - 4000, 26000);
    while (Date.now() < navDeadline) {
      if (events.includes('Page.loadEventFired')) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    // SPA（小红书/抖音）的列表是 load 之后才异步填的：先滚动触发懒加载，再等正文长度稳定。
    try { await send('Runtime.evaluate', { expression: 'window.scrollTo(0, Math.min(1600, document.body.scrollHeight))', returnByValue: true }); } catch {}
    // 有的页面正文早就稳定、但真正要的东西（推文链接/图片）还没出来，
    // 所以支持按选择器提前收工：opts.waitForSelectorCount = 'a[href*="/status/"]'。
    const waitSel = String(opts.waitForSelectorCount || '');
    const waitMin = Number(opts.waitForMin) || 1;
    let lastLen = -1;
    let stableRounds = 0;
    for (let i = 0; i < 14; i += 1) {
      if (waitSel) {
        try {
          const q = await send('Runtime.evaluate', { expression: 'document.querySelectorAll(' + JSON.stringify(waitSel) + ').length', returnByValue: true });
          if (Number(q && q.result ? q.result.value : 0) >= waitMin) break;
        } catch { /* 选择器无效就退回原来的稳定判定 */ }
      }
      await new Promise((r) => setTimeout(r, 550));
      let len = 0;
      try {
        const m = await send('Runtime.evaluate', { expression: 'document.body ? document.body.innerText.length : 0', returnByValue: true });
        len = Number(m && m.result ? m.result.value : 0) || 0;
      } catch {}
      if (len === lastLen) stableRounds += 1; else stableRounds = 0;
      lastLen = len;
      if (stableRounds >= 2 && len > 900) break;
      if (i === 6) { try { await send('Runtime.evaluate', { expression: 'window.scrollBy(0, 1200)', returnByValue: true }); } catch {} }
    }
    let html = '';
    try {
      const out = await send('Runtime.evaluate', { expression: 'document.documentElement.outerHTML', returnByValue: true });
      html = String(out?.result?.value || '');
    } catch {}
    try { ws.close(); } catch {}
    cleanup();
    if (!html.trim()) return { ok: false, error: '渲染无输出', injected };
    return { ok: true, html, injected };
  } catch (error) {
    cleanup();
    return { ok: false, error: String(error?.message ?? error) };
  }
}
