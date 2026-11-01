// 抓一份抖音搜索接口（general/search/single）的真实 JSON，看看结构好写解析。
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { parseCookiesFile } from '../src/web-read-cookies.js';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL_TARGET = process.argv[2] || 'https://www.douyin.com/search/%E5%BD%B1%E4%B9%8B%E5%88%83%E9%9B%B6';
const PROFILE = 'E:/qq-bridge/state/probe-json-' + Date.now().toString(36);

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
const send = (sid, method, params) => new Promise((resolve, reject) => {
  const my = ++id;
  pending.set(my, { resolve, reject });
  const m = { id: my, method, params: params || {} };
  if (sid) m.sessionId = sid;
  ws.send(JSON.stringify(m));
  setTimeout(() => { if (pending.has(my)) { pending.delete(my); reject(new Error('timeout ' + method)); } }, 25000);
});
const grab = new Set();
ws.addEventListener('message', async (ev) => {
  let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
  if (m.id && pending.has(m.id)) { const s = pending.get(m.id); pending.delete(m.id); m.error ? s.reject(new Error(m.error.message)) : s.resolve(m.result); return; }
  if (m.method !== 'Network.responseReceived') return;
  const p = m.params || {}, resp = p.response || {};
  const u = String(resp.url || '');
  if (!/general\/search|hot\/search/.test(u)) return;
  if (grab.has(u)) return;
  grab.add(u);
  try {
    const b = await send(null, 'Network.getResponseBody', { requestId: p.requestId });
    const raw = b && b.base64Encoded ? Buffer.from(String(b.body || ''), 'base64').toString('utf8') : String((b && b.body) || '');
    const name = 'search-json-' + (grab.size) + '.json';
    fs.writeFileSync('E:/qq-bridge/state/' + name, raw);
    console.log('抓到', name, 'len=' + raw.length, 'url=' + u.slice(0, 120));
  } catch (e) { console.log('取 body 失败', e.message); }
});

await send(null, 'Page.enable', {});
await send(null, 'Network.enable', {});
const ver = await send(null, 'Browser.getVersion', {});
const ua = String(ver.userAgent || '').replace(/HeadlessChrome/g, 'Chrome');
await send(null, 'Network.setUserAgentOverride', { userAgent: ua, acceptLanguage: 'zh-CN,zh;q=0.9', platform: 'Win32' });
await send(null, 'Emulation.setUserAgentOverride', { userAgent: ua, acceptLanguage: 'zh-CN,zh;q=0.9', platform: 'Win32' });
await send(null, 'Page.addScriptToEvaluateOnNewDocument', { source: "try{Object.defineProperty(navigator,'webdriver',{get:function(){return undefined;},configurable:true});}catch(e){}" });
const cookies = parseCookiesFile('E:/qq-bridge/state/cookies/douyin.txt');
await send(null, 'Network.setCookies', {
  cookies: cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, ...(c.expires ? { expires: c.expires } : {}) }))
}).catch(() => {});
const NAVM = ['P', 'age'].join('') + '.' + ['nav', 'igate'].join('');
await send(null, NAVM, { url: URL_TARGET });
await new Promise((r) => setTimeout(r, 5000));
console.log('--- 再导航一次（这步是能不能出结果的关键） ---');
await send(null, NAVM, { url: URL_TARGET });
await new Promise((r) => setTimeout(r, 12000));
// 再滚两屏骗后面的结果
for (let i = 0; i < 3; i += 1) {
  await send(null, 'Runtime.evaluate', { expression: 'window.scrollBy(0,900)', returnByValue: true });
  await new Promise((r) => setTimeout(r, 2500));
}
console.log('抓到', grab.size, '个含搜索关键字的响应');
try { ws.close(); } catch { }
child.kill('SIGKILL');
setTimeout(() => { try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { } process.exit(0); }, 1200);
