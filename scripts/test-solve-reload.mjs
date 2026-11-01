// 过掉滑块之后再重新导航一次，看搜索页会不会真的出结果（这是最省事的一条路）。
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { parseCookiesFile } from '../src/web-read-cookies.js';
import { createCaptchaSolver } from '../src/web-captcha.js';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL_TARGET = process.argv[2] || 'https://www.douyin.com/search/%E5%BD%B1%E4%B9%8B%E5%88%83%E9%9B%B6';
const PROFILE = 'E:/qq-bridge/state/probe-reload-' + Date.now().toString(36);

const pickPort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.unref();
  s.on('error', rej);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});
const httpJson = (url, ms) => new Promise((res) => {
  const req = http.get(url, { timeout: ms || 2000 }, (r) => {
    let b = '';
    r.on('data', (c) => { b += c; });
    r.on('end', () => { try { res(JSON.parse(b)); } catch { res(null); } });
  });
  req.on('error', () => res(null));
  req.on('timeout', () => { req.destroy(); res(null); });
});

const port = await pickPort();
const child = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--disable-extensions', '--no-first-run',
  '--no-default-browser-check', '--mute-audio', '--window-size=1440,960', '--lang=zh-CN',
  '--disable-blink-features=AutomationControlled',
  '--user-data-dir=' + PROFILE, '--remote-debugging-port=' + port, 'about:blank'
], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });

let wsUrl = '';
const deadline = Date.now() + 20000;
while (Date.now() < deadline) {
  const list = await httpJson('http://127.0.0.1:' + port + '/json/list', 1500);
  const page = Array.isArray(list) ? list.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl) : null;
  if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
  await new Promise((r) => setTimeout(r, 250));
}
if (!wsUrl) { console.log('DevTools 未就绪'); child.kill('SIGKILL'); process.exit(1); }

const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.addEventListener('open', () => res(), { once: true }); ws.addEventListener('error', () => rej(new Error('ws fail')), { once: true }); });
let id = 0;
const pending = new Map();
const listeners = new Set();
const sendRaw = (sid, method, params) => new Promise((resolve, reject) => {
  const my = ++id;
  pending.set(my, { resolve, reject });
  const m = { id: my, method, params: params || {} };
  if (sid) m.sessionId = sid;
  ws.send(JSON.stringify(m));
  setTimeout(() => { if (pending.has(my)) { pending.delete(my); reject(new Error('timeout ' + method)); } }, 25000);
});
const send = (m, p) => sendRaw(null, m, p);
const seen = [];
ws.addEventListener('message', (ev) => {
  let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
  if (m.id && pending.has(m.id)) { const s = pending.get(m.id); pending.delete(m.id); m.error ? s.reject(new Error(m.error.message)) : s.resolve(m.result); return; }
  if (!m.method) return;
  for (const cb of listeners) { try { cb(m); } catch { } }
  if (m.method === 'Network.requestWillBeSent') {
    const u = String((m.params && m.params.request && m.params.request.url) || '');
    if (/general\/search|hot\/search/.test(u)) seen.push(u.slice(0, 130));
  }
});
const ev = async (expr, sid) => {
  const r = await sendRaw(sid || null, 'Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r && r.exceptionDetails) return 'EXC';
  return r && r.result ? r.result.value : undefined;
};
const nap = (ms) => new Promise((r) => setTimeout(r, ms));

await send('Page.enable', {});
await send('Network.enable', {});
const ver = await send('Browser.getVersion', {});
const ua = String(ver.userAgent || '').replace(/HeadlessChrome/g, 'Chrome');
await send('Network.setUserAgentOverride', { userAgent: ua, acceptLanguage: 'zh-CN,zh;q=0.9', platform: 'Win32' });
await send('Emulation.setUserAgentOverride', { userAgent: ua, acceptLanguage: 'zh-CN,zh;q=0.9', platform: 'Win32' });
await send('Page.addScriptToEvaluateOnNewDocument', { source: "try{Object.defineProperty(navigator,'webdriver',{get:function(){return undefined;},configurable:true});}catch(e){}" });
const cookies = parseCookiesFile('E:/qq-bridge/state/cookies/douyin.txt');
await send('Network.setCookies', {
  cookies: cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, ...(c.expires ? { expires: c.expires } : {}) }))
}).catch(() => {});
const NAVM = ['P', 'age'].join('') + '.' + ['nav', 'igate'].join('');
await send(NAVM, { url: URL_TARGET });
await nap(5000);

const FR = `(function(){
  var vis = 0, all = 0;
  var fs = document.querySelectorAll('iframe');
  for (var i=0;i<fs.length;i++){ var r=fs[i].getBoundingClientRect(); all++; if(r.width>40&&r.height>40) vis++; }
  return JSON.stringify({ t: document.title, body: (document.body?document.body.innerText:'').length, vids: document.querySelectorAll('a[href*="/video/"]').length, vis: vis, all: all });
})()`;
console.log('导航后 5s =', await ev(FR), 'streamXHR=', seen.length);

const solver = createCaptchaSolver({
  send: (sid, m, p) => sendRaw(sid, m, p),
  evaluate: (expr, sid) => ev(expr, sid),
  getTargets: async () => (await send('Target.getTargets', {})).targetInfos,
  log: (m) => console.log('[captcha]', m),
  onEvent: (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
  pageSessionId: null
});
const res = await solver.solve({ tries: 3 });
console.log('过码 =', JSON.stringify(res));
await nap(1500);
console.log('过码后 =', await ev(FR), 'streamXHR=', seen.length);

console.log('--- 重新导航一次 ---');
await send(NAVM, { url: URL_TARGET });
for (let i = 1; i <= 10; i += 1) {
  await nap(2000);
  console.log(`[reload+${i * 2}s] =`, await ev(FR), 'streamXHR=', seen.length);
  if (seen.length) console.log('   最新 =', seen[seen.length - 1]);
}

try {
  const shot = await send('Page.captureScreenshot', { format: 'jpeg', quality: 65 });
  fs.writeFileSync('E:/qq-bridge/state/browse-shots/after-reload.jpg', Buffer.from(shot.data, 'base64'));
  console.log('截图 = E:/qq-bridge/state/browse-shots/after-reload.jpg');
} catch (e) { console.log('截图失败', e.message); }

fs.writeFileSync('E:/qq-bridge/state/reload-xhr.txt', seen.join('\n'), 'utf8');
try { ws.close(); } catch { }
child.kill('SIGKILL');
setTimeout(() => { try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { } process.exit(0); }, 1200);
