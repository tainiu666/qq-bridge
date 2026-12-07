// chrome-attach.js — 直接借用「用户自己的 Chrome」去刷站 / 学习
//
// 为什么要有这个：qq_browse 原本自己 spawn 一个 headless Chrome，用独立 profile。
// 独立 profile 意味着登录态得单独维护——而 Chrome 的 v20 App-Bound Encryption 让 cookie
// 没法跨 profile 迁移（密钥绑安装路径），于是小红书/知乎/贴吧永远是登录墙。
//
// 这里换思路：不复制登录态，直接 attach 到用户已经登录的那个 Chrome（CDP）。
// 登录态天然就是他自己的，一个字节都不用搬。
//
// 前置：Chrome 必须以 --remote-debugging-port=<port> 启动，且 user-data-dir 不能是
// 默认路径（Chrome 137+ 的安全限制）。scripts/chrome-debug.cmd 用 junction 绕过了这点。
//
// 用法（Node 侧）：
//   import { browseAttached, cdpAlive } from './chrome-attach.js'
//   if (await cdpAlive(9222)) { const r = await browseAttached(9222, 'https://www.xiaohongshu.com/explore') }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function httpJson(url, init) {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000), ...(init || {}) });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + url);
  const txt = await res.text();
  try { return JSON.parse(txt); } catch { return txt; }
}

/** 探测某个端口上有没有可用的 CDP。 */
export async function cdpAlive(port = 9222) {
  try {
    const v = await httpJson('http://127.0.0.1:' + port + '/json/version');
    return { ok: true, browser: String(v.Browser || ''), ws: String(v.webSocketDebuggerUrl || '') };
  } catch (error) {
    return { ok: false, error: String(error?.message || error).slice(0, 120) };
  }
}

/** 打开一个极简 CDP 会话（只要 send + 收事件）。 */
function openSocket(wsUrl, { onEvent } = {}) {
  return new Promise((resolve, reject) => {
    let ws;
    try { ws = new WebSocket(wsUrl); } catch (error) { reject(error); return; }
    let seq = 0;
    const pending = new Map();
    const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('CDP 连接超时')); }, 15000);
    ws.onopen = () => { clearTimeout(timer); resolve({ send, close }); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('CDP WebSocket 出错')); };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const { resolve: res, reject: rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message || 'CDP 错误'));
        else res(msg.result || {});
        return;
      }
      if (msg.method && onEvent) { try { onEvent(msg.method, msg.params || {}, msg.sessionId); } catch {} }
    };
    ws.onclose = () => { for (const [, p] of pending) p.reject(new Error('CDP 连接已关闭')); pending.clear(); };
    function send(method, params, sessionId) {
      const id = ++seq;
      return new Promise((res, rej) => {
        pending.set(id, { resolve: res, reject: rej });
        const payload = { id, method, params: params || {} };
        if (sessionId) payload.sessionId = sessionId;
        try { ws.send(JSON.stringify(payload)); } catch (error) { pending.delete(id); rej(error); }
      });
    }
    function close() { try { ws.close(); } catch {} }
  });
}

/**
 * 在用户已登录的 Chrome 里新开一个标签页，导航、滚动、抓 XHR、读正文，然后关掉这个标签页。
 * 只碰自己新开的那个 target，不动用户正在看的页面。
 */
export async function browseAttached(port = 9222, url, opts = {}) {
  const scrolls = Math.max(0, Math.min(8, Number(opts.scrolls) || 2));
  const timeoutMs = Math.max(8000, Math.min(180000, Number(opts.timeoutMs) || 60000));
  const maxApis = Math.max(0, Math.min(300, Number(opts.maxApis) || 120));
  const deadline = Date.now() + timeoutMs;

  // 1) 新开一个 target（不会抢走用户当前的标签页焦点所在的 target）
  let target;
  try {
    target = await httpJson('http://127.0.0.1:' + port + '/json/new?' + encodeURIComponent(url), { method: 'PUT' });
  } catch (error) {
    return { ok: false, error: '开标签页失败：' + String(error?.message || error).slice(0, 120) };
  }
  const targetId = String(target.id || '');
  const wsUrl = String(target.webSocketDebuggerUrl || '');
  if (!targetId || !wsUrl) return { ok: false, error: 'CDP 没给出 webSocketDebuggerUrl' };

  const apis = [];
  const bodies = new Map();
  let page = null;
  try {
    page = await openSocket(wsUrl, {
      onEvent: (method, params) => {
        if (method === 'Network.responseReceived') {
          const p = params.response || {};
          const type = String(params.type || '');
          if (type !== 'XHR' && type !== 'Fetch' && type !== 'Document') return;
          const mt = String(p.mimeType || '');
          if (!/json|javascript|text/.test(mt)) return;
          if (apis.length >= maxApis) return;
          const reqId = params.requestId;
          bodies.set(reqId, String(p.url || ''));
          page.send('Network.getResponseBody', { requestId: reqId }).then((r) => {
            const body = String(r?.body || '');
            if (!body) return;
            apis.push({ url: bodies.get(reqId) || '', status: p.status || 0, mimeType: mt, len: body.length, body: body.length > 2000000 ? body.slice(0, 2000000) : body });
            bodies.delete(reqId);
          }).catch(() => { bodies.delete(reqId); });
        }
      }
    });
  } catch (error) {
    return { ok: false, error: '连不上标签页：' + String(error?.message || error).slice(0, 120) };
  }

  try {
    await page.send('Network.enable', { maxTotalBufferSize: 40000000 });
    await page.send('Page.enable', {});
    await page.send('Runtime.enable', {});
    // 已经在导航（/json/new 时就带了 url），这里再显式等一下加载完成
    await sleep(2500);
    for (let i = 0; i < scrolls && Date.now() < deadline; i++) {
      const px = 500 + Math.round(Math.random() * 400);
      try { await page.send('Runtime.evaluate', { expression: 'window.scrollBy(0,' + px + ')', returnByValue: true }); } catch {}
      await sleep(1200 + Math.round(Math.random() * 600));
    }
    // 滚动到底再回一点，触发懒加载
    if (scrolls && Date.now() < deadline) {
      try { await page.send('Runtime.evaluate', { expression: 'window.scrollBy(0,-200)', returnByValue: true }); } catch {}
      await sleep(800);
    }
    const titleR = await page.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }).catch(() => ({}));
    const textR = await page.send('Runtime.evaluate', { expression: 'document.body ? document.body.innerText : ""', returnByValue: true }).catch(() => ({}));
    const finalUrl = await page.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }).catch(() => ({}));
    return {
      ok: true,
      via: 'user-chrome',
      url: String(finalUrl?.result?.value || url),
      title: String(titleR?.result?.value || ''),
      text: String(textR?.result?.value || ''),
      apis: apis.slice(0, maxApis),
      note: '借用了用户自己的 Chrome（登录态是他本人的）'
    };
  } catch (error) {
    return { ok: false, error: '抓取失败：' + String(error?.message || error).slice(0, 120), apis };
  } finally {
    try { page && page.close(); } catch {}
    // 只关自己开的那个标签页
    try { await fetch('http://127.0.0.1:' + port + '/json/close/' + targetId, { signal: AbortSignal.timeout(4000) }); } catch {}
  }
}
