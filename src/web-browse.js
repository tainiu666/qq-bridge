// 真人式浏览：真 Chrome + 真 cookie + 真滚动 + 顺手抓页面自己发的 XHR JSON + 截图。
// 为什么不去解签名：抖音的 a_bogus、小红书的 x-s 都是页面自己的 JS 现场算的。
// 我们只要在 CDP 里监听 Network.responseReceived，再 getResponseBody，就能白嫖它已经签好的数据。
// 一条签名都不用逆。

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { parseCookiesFile, writeCookiesFile } from './web-read-cookies.js';
import { createCaptchaSolver } from './web-captcha.js';

function pickPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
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

async function waitForDevtools(port, deadline) {
  while (Date.now() < deadline) {
    const list = await httpJson('http://127.0.0.1:' + port + '/json/list', 1500);
    if (Array.isArray(list)) {
      const page = list.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return '';
}

function cleanProfile(dir) {
  for (let i = 0; i < 6; i += 1) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch {}
  }
}
// 同一 profile 目录的串行锁：真 Chrome 不允许两个实例共用 user-data-dir。
// 返回一个 release 函数，调用后放行下一个排队者。
const profileChains = new Map();
async function acquireProfile(dir) {
  const prev = profileChains.get(dir) || Promise.resolve();
  let done;
  const mine = new Promise((r) => { done = r; });
  const chained = prev.then(() => mine);
  profileChains.set(dir, chained);
  await prev;
  return () => {
    done();
    if (profileChains.get(dir) === chained) profileChains.delete(dir);
  };
}

// 每次刷站都用一次性 profile（隔离 cookie/缓存），但异常分支经常来不及删，
// 一个 profile 能涨到 300MB+（实测 state 被撑到 3GB）。这里在每次开工前顺手扫一遍：
// 只收拾「同前缀 + 10 分钟没动过」的，正在跑的不会被动到。
function sweepOldProfiles(profileDir, keepMs = 10 * 60 * 1000) {
  if (!profileDir) return;
  const parent = path.dirname(profileDir);
  const base = path.basename(profileDir);
  if (!base || base === '.' || base === '/') return;
  (async () => {
    let names = [];
    try { names = await fs.promises.readdir(parent); } catch { return; }
    const now = Date.now();
    for (const name of names) {
      if (!name.startsWith(base + '-') || path.join(parent, name) === profileDir) continue;
      const p = path.join(parent, name);
      try {
        const st = await fs.promises.stat(p);
        if (now - st.mtimeMs < keepMs) continue;
        await fs.promises.rm(p, { recursive: true, force: true, maxRetries: 3 });
      } catch {}
    }
  })().catch(() => {});
}
function rand(min, max) { return min + Math.random() * (max - min); }
function stripNL(v) { return String(v == null ? '' : v).replace(/\\/g, '/'); }

const DOM_CARDS_EXPR = `(function(){
  var sel = 'a[href*="/video/"],a[href*="/note/"],a[href*="/explore/"],a[href*="/item/"]';
  var out = [];
  var as = document.querySelectorAll(sel);
  for (var i = 0; i < as.length && out.length < 90; i += 1) {
    var a = as[i];
    var parts = (a.innerText || '').split(String.fromCharCode(10));
    var keep = [];
    for (var j = 0; j < parts.length; j += 1) { var x = parts[j].trim(); if (x.length > 1) keep.push(x); }
    var t = keep.join(' | ').slice(0, 200);
    if (t.length < 6) continue;
    out.push({ href: a.getAttribute('href') || '', text: t });
  }
  return out;
})()`;
export async function browseWithCookies(browserPath, url, opts = {}) {
  const started = Date.now();
  const timeoutMs = Number(opts.timeoutMs) || 70000;
  const scrolls = Number(opts.scrolls) || 8;
  const wantShots = opts.screenshot !== false;
  const maxApis = Number(opts.maxApis) || 120;
  const cookies = opts.cookiesFile ? parseCookiesFile(opts.cookiesFile) : [];
  let profileDir = stripNL(opts.profileDir || '');
  if (opts.profileUnique && profileDir) profileDir = profileDir + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  if (opts.profileUnique) sweepOldProfiles(stripNL(opts.profileDir || ''));
  // 复用同一个 profile（cookies/localStorage/历史都在）时不能让两个 Chrome 同时占用它：
  // 同目录的请求排队，前一个退出后下一个再上。
  let releaseProfile = null;
  if (profileDir && !opts.profileUnique) releaseProfile = await acquireProfile(profileDir);
  let port;
  try { port = await pickPort(); } catch (e) { return { ok: false, error: '取端口失败：' + (e && e.message) }; }

  const args = [
    '--headless=new',
    '--disable-gpu',
    '--disable-extensions',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-dev-shm-usage',
    '--mute-audio',
    '--window-size=1440,960',
    '--lang=zh-CN',
    '--user-data-dir=' + profileDir,
    '--remote-debugging-port=' + port,
    'about:blank'
  ];
  if (opts.userAgent) args.splice(1, 0, '--user-agent=' + opts.userAgent);
  let child;
  try { child = spawn(browserPath, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] }); }
  catch (e) { return { ok: false, error: '浏览器启动失败：' + (e && e.message) }; }
  const cleanup = () => {
    // 2026-10-31：Windows 上 child.kill() 只杀 Chrome 主进程，它派生的一堆 renderer/gpu
    // 会变成孤儿继续占 200~400MB（实测能堆出 20+ 个几小时前启动的 chrome.exe）。
    // 改用 taskkill /T 连整棵进程树一起收。
    if (process.platform === 'win32' && child.pid) {
      try {
        execFileSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true });
      } catch {
        try { child.kill('SIGKILL'); } catch {}
      }
    } else {
      try { child.kill('SIGKILL'); } catch {}
    }
    // 放开 profile 锁，否则后续同目录请求会一直排队等到超时。
    if (typeof releaseProfile === 'function') { const r = releaseProfile; releaseProfile = null; try { r(); } catch {} }
  };

  const apis = [];
  const shots = [];
  try {
    const wsUrl = await waitForDevtools(port, Date.now() + 15000);
    if (!wsUrl) { cleanup(); return { ok: false, error: 'DevTools 未就绪' }; }
    const WS = globalThis.WebSocket;
    if (typeof WS !== 'function') { cleanup(); return { ok: false, error: '当前 Node 没有 WebSocket' }; }
    const ws = new WS(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS 连接超时')), 8000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('WS 连接失败')); }, { once: true });
    });

    let nextId = 1;
    const pending = new Map();
    const flags = new Set();
    const listeners = new Set();
    const sendRaw = (method, params, sessionId) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      const msg = { id, method, params: params || {} };
      if (sessionId) msg.sessionId = sessionId;
      try { ws.send(JSON.stringify(msg)); }
      catch (e) { pending.delete(id); reject(e); }
      setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('CDP 超时 ' + method)); } }, 20000);
    });
    const send = (method, params) => sendRaw(method, params, null);
    const onEvent = (cb) => { listeners.add(cb); return () => listeners.delete(cb); };

    const takeBody = async (requestId, meta) => {
      if (apis.length >= maxApis) return;
      try {
        const body = await send('Network.getResponseBody', { requestId });
        const raw = body && body.base64Encoded
          ? Buffer.from(String(body.body || ''), 'base64').toString('utf8')
          : String((body && body.body) || '');
        if (!raw || raw.length < 40) return;
        // 别截断 JSON：抖音搜索接口一次 500KB+，截了之后 JSON.parse 直接报错，条目就全丢了。
        apis.push({ url: meta.url, status: meta.status, mimeType: meta.mimeType, len: raw.length, body: raw.length > 3000000 ? raw.slice(0, 3000000) : raw });
      } catch {}
    };

    const respMeta = new Map();
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
      if (msg && msg.id && pending.has(msg.id)) {
        const slot = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) slot.reject(new Error(msg.error.message || 'CDP 错误'));
        else slot.resolve(msg.result);
        return;
      }
      if (!msg || !msg.method) return;
      flags.add(msg.method);
      for (const cb of listeners) { try { cb(msg); } catch {} }
      if (msg.method === 'Network.responseReceived') {
        const p = msg.params || {};
        const resp = p.response || {};
        const type = String(p.type || '');
        const mime = String(resp.mimeType || '');
        const u = String(resp.url || '');
        const jsonish = /json|javascript|text\/plain|octet-stream/i.test(mime) || /general\/search|aweme_list|hot\/search|search\/single/i.test(u);
        if ((type === 'XHR' || type === 'Fetch') && jsonish) {
          respMeta.set(p.requestId, { url: resp.url, status: resp.status, mimeType: mime });
        }
        return;
      }
      // 响应体必须等 loadingFinished 才能取（responseReceived 时经常还是 "No data found"）
      if (msg.method === 'Network.loadingFinished') {
        const rid = String((msg.params || {}).requestId || '');
        const meta = respMeta.get(rid);
        if (meta) { respMeta.delete(rid); takeBody(rid, meta); }
      }
    });

    await send('Network.enable', { maxTotalBufferSize: 200 * 1024 * 1024, maxResourceBufferSize: 40 * 1024 * 1024 });
    await send('Page.enable', {});
    try { await send('Network.setCacheDisabled', { cacheDisabled: true }); } catch {}
    // 抖音的风控第一眼就看 UA：HeadlessChrome 会被打上 browser_name=Chrome+Headless 然后必弹滑块。
    let pageUA = '';
    if (!opts.userAgent) {
      try {
        const ver = await send('Browser.getVersion', {});
        pageUA = String((ver && ver.userAgent) || '').replace(/HeadlessChrome/g, 'Chrome');
      } catch {}
    }
    const uaToUse = opts.userAgent || pageUA;
    if (uaToUse) {
      try { await send('Network.setUserAgentOverride', { userAgent: uaToUse, acceptLanguage: 'zh-CN,zh;q=0.9', platform: 'Win32' }); } catch {}
      try { await send('Emulation.setUserAgentOverride', { userAgent: uaToUse, acceptLanguage: 'zh-CN,zh;q=0.9', platform: 'Win32' }); } catch {}
    }
    try {
      await send('Page.addScriptToEvaluateOnNewDocument', {
        source: "try{Object.defineProperty(navigator,'webdriver',{get:function(){return undefined;},configurable:true});}catch(e){}"
      });
    } catch {}
    let injected = 0;
    if (cookies.length) {
      const batch = cookies.map((c) => {
        const one = { name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure };
        if (c.expires) one.expires = c.expires;
        return one;
      });
      try { const r = await send('Network.setCookies', { cookies: batch }); injected = batch.length - (r && r.failedCookies ? r.failedCookies.length : 0); }
      catch { for (const one of batch) { try { await send('Network.setCookie', one); injected += 1; } catch {} } }
    }

    await send('Page.navigate', { url });
    const navDeadline = Date.now() + 25000;
    while (Date.now() < navDeadline) {
      if (flags.has('Page.loadEventFired')) break;
      await new Promise((r) => setTimeout(r, 250));
    }

    const evaluateIn = async (expr, sessionId) => {
      try {
        const out = await sendRaw('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sessionId || null);
        return out && out.result ? out.result.value : undefined;
      } catch { return undefined; }
    };

    // 撞上验证码（中间页的滑块，或者搜索页挂在后台的静默验证）就当场过掉再继续。
    let captcha = null;
    let lastFrames = [];
    const frameProbe = async () => {
      const raw = await evaluateIn(`(function(){
        var out = [];
        var fs = document.querySelectorAll('iframe');
        for (var i = 0; i < fs.length; i += 1) {
          var f = fs[i], src = String(f.src || '');
          if (!/bytedance|verifycenter|captcha|zijieapi|snssdk/i.test(src)) continue;
          var r = f.getBoundingClientRect();
          out.push({ src: src.slice(0, 120), w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.left), y: Math.round(r.top) });
        }
        return JSON.stringify(out);
      })()`);
      try { return JSON.parse(String(raw || '[]')); } catch { return []; }
    };
    const capTrace = [];
    const solveCaptchaIfAny = async (waitMs) => {
      const title = String((await evaluateIn('document.title')) || '');
      const body = String((await evaluateIn('document.body ? document.body.innerText : ""')) || '');
      let frames = await frameProbe();
      let bodyLen = body.length;
      // 搜索页的滑块是延后弹出来的（实测约 4 秒）：给它十几秒自己冒出来，并记下时序。
      const loops = Math.max(1, Math.round((Number(waitMs) || 4000) / 1000));
      for (let r = 0; r < loops; r += 1) {
        const vis = frames.filter((f) => f.w > 40 && f.h > 40).length;
        capTrace.push({ r, vis, frames: frames.length, body: bodyLen, title: title.slice(0, 24) });
        if (vis) break;
        await new Promise((res) => setTimeout(res, 1000));
        frames = await frameProbe();
        bodyLen = Number(await evaluateIn('document.body ? document.body.innerText.length : 0')) || bodyLen;
      }
      lastFrames = frames;
      const visible = frames.some((f) => f.w > 40 && f.h > 40);
      const hit = /验证码|安全验证/.test(title) || /按住左边按钮拖动|请完成下列验证|上方拼图/.test(body) || visible;
      if (!hit) return null;
      if (typeof opts.log === 'function') opts.log('[captcha] 页面 title=' + title + ' 验证框=' + JSON.stringify(frames) + ' 可见=' + visible);
      const solver = createCaptchaSolver({
        // 注意：solver 的签名是 (sessionId, method, params)，这里是 (method, params, sessionId)
        send: (sessionId, method, params) => sendRaw(method, params, sessionId),
        evaluate: evaluateIn,
        getTargets: async () => { try { return (await sendRaw('Target.getTargets', {}, null)).targetInfos; } catch { return []; } },
        log: typeof opts.log === 'function' ? opts.log : () => {},
        onEvent,
        pageSessionId: null
      });
      let res = null;
      try { res = await solver.solve({ tries: 4 }); } catch (e) { res = { seen: true, solved: false, note: String((e && e.message) || e) }; }
      captcha = res;
      return res;
    };
    let cap = null;
    const bodyLenNow = async () => Number(await evaluateIn('document.body ? document.body.innerText.length : 0')) || 0;
    const isSearchPage = /\/search(\/|\?|$)/i.test(url);
    const searchItems = () => { try { return extractItems(apis).filter((it) => it.site === '抖音搜索'); } catch { return []; } };
    const waitFor = async (ms, fn) => {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        if (await fn()) return true;
        await new Promise((r) => setTimeout(r, 500));
      }
      return fn();
    };
    // 搜索页的判定标准是「真的解析出了搜索结果条目」——只看正文长度或有没有请求，
    // 会被热榜/页面骨架/被静默拦住的空响应骗过去（实测 search/stream 会发但内容是空的）。
    const contentOk = async () => (isSearchPage ? searchItems().length > 0 : (await bodyLenNow()) > 2200);
    const navigateTo = async (target, ms) => {
      flags.delete('Page.loadEventFired');
      try { await send('Page.navigate', { url: target }); } catch { return false; }
      const d2 = Date.now() + ms;
      while (Date.now() < d2) {
        if (flags.has('Page.loadEventFired')) return true;
        await new Promise((r) => setTimeout(r, 250));
      }
      return false;
    };
    const reNavigate = (ms) => navigateTo(url, ms);
    // 抖音的「静默拦截」：不给验证框、也不给搜索结果，页面就是一副空骨架。
    // 真人遇到这种情况会先回首页点两下再搜，这里照做一次——顺手换掉 msToken/ttwid 这类短期票据。
    const warmUp = async () => {
      try {
        const u = new URL(url);
        const home = u.origin + (/douyin\.com/i.test(u.hostname) ? '/discover' : '/');
        await navigateTo(home, 12000);
        await new Promise((r) => setTimeout(r, 1800));
        // 光「打开了首页」在抖音眼里还是像机器人：真滚两下、停一会儿，
        // 让它先把这个会话当成正常浏览，再回搜索页（实测这一步决定了能不能放行）。
        try { await send('Runtime.evaluate', { expression: 'window.scrollBy(0, ' + Math.round(rand(500, 900)) + ')', returnByValue: true }); } catch {}
        await new Promise((r) => setTimeout(r, Math.round(rand(1400, 2200))));
        try { await send('Runtime.evaluate', { expression: 'window.scrollBy(0, -' + Math.round(rand(120, 320)) + ')', returnByValue: true }); } catch {}
        await new Promise((r) => setTimeout(r, Math.round(rand(700, 1200))));
        return true;
      } catch { return false; }
    };
    // 顺序很重要：先等页面自己长出内容（不出码的站几秒就好），没内容才去见码；
    // 之后「重导航 → 回首页热身再导航 → 再见码」最多三轮。
    // 没有登录 cookie 时抖音是「静默拦」，重导航再有耐心也白搭（实测 120s 还是空），
    // 所以那种情况只试一轮就走，省得把 MCP 的 150s 预算耗干。
    // 搜索页被静默限流时，多试几轮也出不来（实测 100s 都白等），所以少而快；
    // 首页/其它页给足三轮。没有 cookie 时只试一轮。
    const maxRounds = isSearchPage ? 2 : (injected > 0 ? 3 : 1);
    const deadline = Date.now() + (isSearchPage ? 55000 : (injected > 0 ? 78000 : 45000));
    if (!(await waitFor(8000, contentOk)) && Date.now() < deadline) {
      try { cap = await solveCaptchaIfAny(9000); } catch {}
      for (let round = 0; round < maxRounds && Date.now() < deadline && !(await contentOk()); round += 1) {
        await reNavigate(12000);
        await waitFor(5000, contentOk);
        if (await contentOk()) break;
        if (Date.now() < deadline && isSearchPage) {
          await warmUp();
          await reNavigate(12000);
          await waitFor(6000, contentOk);
          if (await contentOk()) break;
        }
        if (!(await contentOk()) && Date.now() < deadline) {
          let c2 = null;
          try { c2 = await solveCaptchaIfAny(6000); } catch {}
          if (c2) cap = c2;
          await waitFor(14000, contentOk);
        }
      }
    }

    // 像人一样刷：每刷一屏停一会儿，顺手截一张。
    for (let i = 0; i < scrolls; i += 1) {
      if (i === 2 || i === 5) { try { await solveCaptchaIfAny(2500); } catch {} }
      await new Promise((r) => setTimeout(r, Math.round(rand(900, 2400))));
      const px = Math.round(rand(620, 1050));
      try { await send('Runtime.evaluate', { expression: 'window.scrollBy(0, ' + px + ')', returnByValue: true }); } catch {}
      if (wantShots && (i % 2 === 0)) {
        try {
          const shot = await send('Page.captureScreenshot', { format: 'jpeg', quality: 62 });
          if (shot && shot.data) shots.push(shot.data);
        } catch {}
      }
    }
    await new Promise((r) => setTimeout(r, 1200));

    let cards = [];
    try {
      const out = await send('Runtime.evaluate', { expression: DOM_CARDS_EXPR, returnByValue: true });
      const v = out && out.result ? out.result.value : null;
      if (Array.isArray(v)) cards = v.slice(0, 90);
    } catch {}
    let title = '';
    let textLen = 0;
    let text = '';
    try {
      const out = await send('Runtime.evaluate', { expression: 'document.title', returnByValue: true });
      title = String((out && out.result && out.result.value) || '');
    } catch {}
    try {
      const out = await send('Runtime.evaluate', { expression: 'document.body ? document.body.innerText : ""', returnByValue: true });
      text = String((out && out.result && out.result.value) || '');
      textLen = text.length;
    } catch {}

    // 把这次会话里的票据 cookie 回写，下次就不用再过一遍滑块。
    let savedCookies = 0;
    if (opts.cookiesFile && opts.saveCookies !== false) {
      try {
        const all = await sendRaw('Network.getAllCookies', {}, null);
        const list = (all && all.cookies) || [];
        const keepDomains = cookies.map((c) => String(c.domain || '')).filter(Boolean);
        savedCookies = writeCookiesFile(opts.cookiesFile, list, keepDomains);
      } catch {}
    }

    try { ws.close(); } catch {}
    if (opts.profileUnique && profileDir && profileDir !== stripNL(opts.profileDir || '')) { cleanProfile(profileDir); }
    cleanup();
    // 搜索页空了要给个说法，不然调用方只看到「0 条」不知道是被拦还是真没结果。
    let note = '';
    if (isSearchPage && searchItems().length === 0) {
      note = injected > 0
        ? '搜索结果为空：这次抖音是静默拦截（没弹滑块），重导航和回首页热身都没放行，隔几分钟再试'
        : '搜索结果为空：没带上抖音 cookie（state/cookies/douyin.txt），抖音直接静默拦了';
    }
    return {
      ok: true,
      url,
      note,
      title,
      secs: Number(((Date.now() - started) / 1000).toFixed(1)),
      injected,
      scrolls,
      textLen,
      text: text.slice(0, 6000),
      cards,
      apis,
      shots,
      savedCookies,
      captcha,
      capTrace,
      uaUsed: uaToUse
    };
  } catch (error) {
    cleanup();
    return { ok: false, error: String((error && error.message) || error), apis, shots };
  }
}


// ── 从抓到的 XHR 里把「人话条目」抽出来 ─────────────────────────────────
// 抖音 aweme_list / 小红书 note_card / 微博 realtime；其余站点靠正文兜底。
function walkJson(node, visit, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 14) return;
  if (Array.isArray(node)) { for (const v of node) walkJson(v, visit, depth + 1); return; }
  for (const k of Object.keys(node)) { visit(k, node[k]); walkJson(node[k], visit, depth + 1); }
}

export function extractItems(apis) {
  const items = [];
  const seen = new Set();
  const add = (site, title, extra) => {
    const t = String(title == null ? '' : title).replace(/\s+/g, ' ').trim();
    if (t.length < 2) return;
    const key = site + '|' + t.slice(0, 30);
    if (seen.has(key)) return;
    seen.add(key);
    const row = Object.assign({ site, title: t.slice(0, 120) }, extra || {});
    items.push(row);
  };
  for (const api of apis || []) {
    let json = null;
    try { json = JSON.parse(api.body); } catch { continue; }
    walkJson(json, (k, v) => {
      if (k === 'aweme_list' && Array.isArray(v)) {
        for (const a of v) {
          if (!a || typeof a !== 'object') continue;
          const st = a.statistics || {};
          const addr = a.video && a.video.play_addr && a.video.play_addr.url_list;
          add('抖音', a.desc, {
            author: String((a.author && a.author.nickname) || ''),
            like: Number(st.digg_count) || 0,
            comment: Number(st.comment_count) || 0,
            dur: a.video && a.video.duration ? Math.round(Number(a.video.duration) / 1000) : 0,
            video: Array.isArray(addr) && addr.length ? String(addr[0]) : ''
          });
        }
      }
      if (k === 'aweme_info' && v && typeof v === 'object' && !Array.isArray(v)) {
        // 抖音搜索结果（general/search/single）里的单条视频
        const st = v.statistics || {};
        const au = v.author || {};
        add('抖音搜索', v.desc, {
          author: String(au.nickname || ''),
          like: Number(st.digg_count) || 0,
          comment: Number(st.comment_count) || 0,
          dur: v.video && v.video.duration ? Math.round(Number(v.video.duration) / 1000) : 0,
          video: v.aweme_id ? 'https://www.douyin.com/video/' + String(v.aweme_id) : ''
        });
      }
      if (k === 'note_card' && v && typeof v === 'object') {
        const ii = v.interact_info || {};
        const u = v.user || {};
        add('小红书', v.display_title || v.desc, {
          author: String(u.nickname || u.nick_name || ''),
          like: String(ii.liked_count == null ? '' : ii.liked_count),
          type: String(v.type || '')
        });
      }
      if (k === 'word_list' && Array.isArray(v)) {
        // 抖音热搜榜（aweme/v1/web/hot/search/list）
        for (const w of v) {
          if (w && w.word) add('抖音热榜', w.word, { hot: Number(w.hot_value) || 0, discuss: Number(w.discuss_video_count) || 0 });
        }
      }
      if (k === 'realtime' && Array.isArray(v)) {
        for (const w of v) {
          if (w && w.word) add('微博热搜', w.word, { hot: Number(w.num) || 0, tag: String(w.label_name || '') });
        }
      }
    });
  }
  return items.slice(0, 150);
}

// 条目为空时（知乎热榜/B站/贴吧结构各不同），从正文里捞看起来像标题的行。
export function itemsFromText(text) {
  const NOISE = ['备案', '许可证', '营业执照', '读屏', '版权', '举报电话', '公网安备', '增值电信', '信息网络传播', '广播电视节目', '关于我们', '用户协议', '隐私政策', '下载', '更多', '开启', '关闭', '登录', '注册', '客服', '帮助', '反馈', '我要', '首页', '推荐', '关注', '朋友', '消息', '通知', '设置'];
  const out = [];
  for (const raw of String(text || '').split(String.fromCharCode(10))) {
    const t = raw.trim();
    if (t.length < 6 || t.length > 80) continue;
    let bad = false;
    for (const w of NOISE) { if (t.indexOf(w) >= 0) { bad = true; break; } }
    if (bad) continue;
    out.push({ site: '正文', title: t });
    if (out.length >= 50) break;
  }
  return out;
}
