// 极简 CDP 客户端（2026-11-15 新增）。
//
// 为什么单独抽一层：项目的 renderWithCookies 每次调用都会 spawn 一个全新 Chrome，
// 只为了「按 URL 拿一次 HTML」。而有两件事它办不到、我们又必须做：
//   ① 从真档案里读出 auth_token/ct0（X 接口要，Network.getAllCookies）；
//   ② 给 file input 塞文件（百度识图要，DOM.setFileInputFiles）。
// 这里把「起实例 + 连 WS + send」封成一层，调用方自己决定干完什么再 close。
import { spawn } from 'node:child_process';
import net from 'node:net';

/** 拿一个空闲本地端口（Chrome 的 remote-debugging-port 必须独占）。 */
export async function pickFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function waitDevtools(port, deadline) {
  while (Date.now() < deadline) {
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(2500) });
      const list = await res.json();
      const page = (list || []).find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

/**
 * 起一个 headless Chrome 并连上第一个页面。
 * 返回 { send, close, port, events }；send(method, params) 返回 CDP result。
 */
export async function openChrome(opts = {}) {
  const browserPath = String(opts.browserPath || '');
  if (!browserPath) throw new Error('缺 browserPath');
  const timeoutMs = Number(opts.timeoutMs) || 30000;
  const port = await pickFreePort();
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--disable-extensions',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-dev-shm-usage',
    '--mute-audio',
    '--window-size=1440,960'
  ];
  if (opts.profileDir) args.push('--user-data-dir=' + String(opts.profileDir).replace(/\\/g, '/'));
  args.push('--remote-debugging-port=' + port, 'about:blank');
  const child = spawn(browserPath, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });
  const killChild = () => { try { child.kill('SIGKILL'); } catch { /* 已经死了 */ } };
  const wsUrl = await waitDevtools(port, Date.now() + 15000);
  if (!wsUrl) { killChild(); throw new Error('DevTools 未就绪'); }
  const WS = globalThis.WebSocket;
  if (typeof WS !== 'function') { killChild(); throw new Error('当前 Node 没有 WebSocket'); }
  const ws = new WS(wsUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS 连接超时')), 8000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(null); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('WS 连接失败')); }, { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  const events = [];
  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
    if (msg && msg.id && pending.has(msg.id)) {
      const slot = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) slot.reject(new Error(msg.error.message || 'CDP 错误'));
      else slot.resolve(msg.result);
    } else if (msg && msg.method) {
      events.push(msg.method);
    }
  });
  const send = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error('CDP 超时 ' + method)); }
    }, Math.min(timeoutMs, 25000));
    try {
      ws.send(JSON.stringify({ id, method, params: params || {} }));
    } catch (error) { pending.delete(id); reject(error); }
  });
  const closeAll = () => { killChild(); try { ws.close(); } catch { /* 已关 */ } };
  return { send, close: closeAll, port, events };
}
