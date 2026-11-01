// 实测：抖音搜索页 → 滑块验证码 → 自动拖过 → 看结果。
// 用法：node scripts/test-captcha-solve.mjs [url] [headless|headful]
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { parseCookiesFile } from '../src/web-read-cookies.js';
import { createCaptchaSolver } from '../src/web-captcha.js';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL_TARGET = process.argv[2] || 'https://www.douyin.com/search/%E5%BD%B1%E4%B9%8B%E5%88%83%E9%9B%B6';
const MODE = process.argv[3] || 'headless';
const PROFILE = 'E:/qq-bridge/state/test-captcha-' + Date.now().toString(36);

function pickPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}
function httpJson(url, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs || 2000 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}
async function waitWs(port, deadline) {
  while (Date.now() < deadline) {
    const list = await httpJson('http://127.0.0.1:' + port + '/json/list', 1500);
    if (Array.isArray(list)) {
      const p = list.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl);
      if (p) return p.webSocketDebuggerUrl;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return '';
}

const port = await pickPort();
const modeArgs = MODE === 'headful'
  ? ['--window-size=1440,960', '--window-position=-2400,-2400']
  : ['--headless=new', '--disable-gpu', '--window-size=1440,960'];
const child = spawn(CHROME, [
  ...modeArgs,
  '--disable-extensions', '--no-first-run', '--no-default-browser-check', '--mute-audio',
  '--lang=zh-CN', '--disable-blink-features=AutomationControlled',
  '--user-data-dir=' + PROFILE, '--remote-debugging-port=' + port, 'about:blank'
], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });

const wsUrl = await waitWs(port, Date.now() + 20000);
if (!wsUrl) { console.log('DevTools 未就绪'); child.kill('SIGKILL'); process.exit(1); }
const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.addEventListener('open', () => res(), { once: true }); ws.addEventListener('error', () => rej(new Error('ws fail')), { once: true }); });

let id = 0;
const pending = new Map();
const sendRaw = (sessionId, method, params) => new Promise((resolve, reject) => {
  const my = ++id;
  pending.set(my, { resolve, reject });
  const msg = { id: my, method, params: params || {} };
  if (sessionId) msg.sessionId = sessionId;
  ws.send(JSON.stringify(msg));
  setTimeout(() => { if (pending.has(my)) { pending.delete(my); reject(new Error('timeout ' + method)); } }, 20000);
});
const listeners = new Set();
ws.addEventListener('message', (evt) => {
  let m; try { m = JSON.parse(typeof evt.data === 'string' ? evt.data : String(evt.data)); } catch { return; }
  if (m.id && pending.has(m.id)) { const s = pending.get(m.id); pending.delete(m.id); m.error ? s.reject(new Error(m.error.message)) : s.resolve(m.result); return; }
  if (m.method) { for (const cb of listeners) { try { cb(m); } catch {} } }
});
const onEvent = (cb) => { listeners.add(cb); return () => listeners.delete(cb); };
const evaluate = async (expr, sessionId) => {
  const r = await sendRaw(sessionId, 'Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  return r && r.result ? r.result.value : undefined;
};

await sendRaw(null, 'Page.enable', {});
await sendRaw(null, 'Network.enable', {});
const cookies = parseCookiesFile('E:/qq-bridge/state/cookies/douyin.txt');
await sendRaw(null, 'Network.setCookies', { cookies: cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, ...(c.expires ? { expires: c.expires } : {}) })) }).catch(() => {});
await sendRaw(null, 'Page.navigate', { url: URL_TARGET });
await new Promise((r) => setTimeout(r, 6000));
console.log('落地：', await evaluate('document.title'), '|', String(await evaluate('location.href')).slice(0, 90));

const solver = createCaptchaSolver({
  send: sendRaw,
  evaluate,
  getTargets: async () => (await sendRaw(null, 'Target.getTargets')).targetInfos,
  log: (m) => console.log(m),
  onEvent,
  pageSessionId: null
});
const t0 = Date.now();
const res = await solver.solve({ tries: 4 });
console.log('结果：', JSON.stringify(res), '耗时', ((Date.now() - t0) / 1000).toFixed(1) + 's');
await new Promise((r) => setTimeout(r, 3000));
console.log('之后标题：', await evaluate('document.title'), '|', String(await evaluate('location.href')).slice(0, 90));
console.log('正文前 200：', String(await evaluate('document.body?document.body.innerText.slice(0,200):""')).replace(/\n/g, ' / '));

try {
  const shot = await sendRaw(null, 'Page.captureScreenshot', { format: 'jpeg', quality: 60 });
  const f = 'E:/qq-bridge/state/browse-shots/test-captcha-' + MODE + '.jpg';
  fs.writeFileSync(f, Buffer.from(shot.data, 'base64'));
  console.log('截图 =', f);
} catch (e) { console.log('截图失败', e.message); }

try { ws.close(); } catch {}
child.kill('SIGKILL');
setTimeout(() => { try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {} process.exit(0); }, 1500);
