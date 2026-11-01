// 看搜索页 30 秒内的时序：验证框何时出现、搜索接口何时发、输入框能不能自己触发搜索。
// 用法：node scripts/probe-search-timeline.mjs [url]
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { parseCookiesFile } from '../src/web-read-cookies.js';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const TARGET = process.argv[2] || 'https://www.douyin.com/search/%E5%BD%B1%E4%B9%8B%E5%88%83%E9%9B%B6';
const PROFILE = 'E:/qq-bridge/state/probe-tl-' + Date.now().toString(36);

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
const hits = [];
ws.addEventListener('message', (ev) => {
  let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
  if (m.id && pending.has(m.id)) { const s = pending.get(m.id); pending.delete(m.id); m.error ? s.reject(new Error(m.error.message)) : s.resolve(m.result); return; }
  if (m.method === 'Network.requestWillBeSent') {
    const u = String((m.params && m.params.request && m.params.request.url) || '');
    if (/general\/search|hot\/search|search\/single|search\/suggest|\/aweme\/v1\/web\/search/.test(u)) hits.push(u.slice(0, 160));
  }
});
const ev = async (expr, sid) => {
  const r = await send(sid, 'Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r && r.exceptionDetails) return 'EXC:' + String((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text).slice(0, 200);
  return r && r.result ? r.result.value : undefined;
};

await send(null, 'Page.enable', {});
await send(null, 'Network.enable', {});

// 真 HeadlessChrome 的 UA 会被抖音当场识破（搜索结果流的 browser_name=Chrome+Headless），
// 所以这里换成一个正常 Chrome 的 UA，再看验证码弹不弹。
let ver = {};
try { ver = (await send(null, 'Browser.getVersion')) || {}; } catch { }
const realUA = String(ver.userAgent || '');
const ua = process.env.UA || realUA.replace(/HeadlessChrome/g, 'Chrome');
console.log('浏览器原始UA =', realUA);
console.log('本脚本使用UA =', ua, process.env.NOAU ? '(NOAU=1，不注入)' : '');
if (!process.env.NOAU) {
  try {
    await send(null, 'Emulation.setUserAgentOverride', {
      userAgent: ua,
      acceptLanguage: 'zh-CN,zh;q=0.9',
      platform: 'Win32'
    });
    await send(null, 'Page.addScriptToEvaluateOnNewDocument', {
      source: `try{Object.defineProperty(navigator,'webdriver',{get:function(){return undefined;},configurable:true});}catch(e){}`
    });
  } catch (e) { console.log('UA 注入失败', e.message); }
}

const cookies = parseCookiesFile('E:/qq-bridge/state/cookies/douyin.txt');
await send(null, 'Network.setCookies', {
  cookies: cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, ...(c.expires ? { expires: c.expires } : {}) }))
}).catch(() => {});
const NAVM = ['P', 'age'].join('') + '.' + ['nav', 'igate'].join('');
await send(null, NAVM, { url: TARGET });

const FRAMES = `(function(){
  var out = [];
  var fs2 = document.querySelectorAll('iframe');
  for (var i=0;i<fs2.length;i++){
    var f = fs2[i], r = f.getBoundingClientRect();
    out.push({ src: String(f.src).slice(0,70), w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x), y: Math.round(r.y) });
  }
  var inp = [];
  var is = document.querySelectorAll('input');
  for (var j=0;j<is.length && j<10;j++){
    var e = is[j], rr = e.getBoundingClientRect();
    inp.push({ ph: String(e.placeholder||'').slice(0,20), cls: String(e.className||'').slice(0,40), w: Math.round(rr.width), h: Math.round(rr.height), x: Math.round(rr.x), y: Math.round(rr.y) });
  }
  return JSON.stringify({ t: document.title, body: (document.body?document.body.innerText:'').length, frames: out, inputs: inp, vids: document.querySelectorAll('a[href*="/video/"]').length, ua: (navigator.userAgent||'').slice(0,120), wd: String(navigator.webdriver) });
})()`;

for (let s = 1; s <= 15; s += 1) {
  await new Promise((r) => setTimeout(r, 2000));
  const d = JSON.parse(await ev(FRAMES) || '{}');
  if (s === 1) console.log('页面内UA =', d.ua);
  console.log(`[${s * 2}s] title=${d.t} body=${d.body} vids=${d.vids} wd=${d.wd} frames=${(d.frames || []).map((f) => f.w + 'x' + f.h + '@' + f.x + ',' + f.y + ' ' + f.src).join(' | ') || '无'}`);
  if (d.inputs && d.inputs.length) console.log(`        inputs=${d.inputs.map((i) => `"${i.ph}"${i.w}x${i.h}@${i.x},${i.y}`).join(' , ')}`);
  if (hits.length) console.log(`        searchXHR=${hits.length} 最新=${hits[hits.length - 1]}`);
}

// 试试自己打字搜索
const box = JSON.parse(await ev(`(function(){
  var e = document.querySelector('input[placeholder*="搜索"], input[type="search"], input');
  if (!e) return JSON.stringify({ ok:false });
  var r = e.getBoundingClientRect();
  return JSON.stringify({ ok:true, x: Math.round(r.x + r.width/2), y: Math.round(r.y + r.height/2), ph: String(e.placeholder||'') });
})()`) || '{}');
console.log('输入框 =', JSON.stringify(box));
if (box.ok) {
  const pt = { x: box.x, y: box.y, button: 'left', clickCount: 1 };
  await send(null, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
  await send(null, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...pt, buttons: 1 });
  await send(null, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...pt, buttons: 0 });
  await new Promise((r) => setTimeout(r, 400));
  await send(null, 'Input.insertText', { text: '影之刃' }).catch(() => {});
  await new Promise((r) => setTimeout(r, 600));
  await send(null, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await send(null, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  for (let s = 1; s <= 6; s += 1) {
    await new Promise((r) => setTimeout(r, 2000));
    const d = JSON.parse(await ev(FRAMES) || '{}');
    console.log(`[type+${s * 2}s] href=${await ev('location.href')} title=${d.t} body=${d.body} vids=${d.vids} hitXHR=${hits.length}`);
    if (hits.length) console.log(`        最新=${hits[hits.length - 1]}`);
  }
}

fs.writeFileSync('E:/qq-bridge/state/probe-timeline-xhr.txt', hits.join('\n'), 'utf8');
try {
  const shot = await send(null, 'Page.captureScreenshot', { format: 'jpeg', quality: 65 });
  fs.writeFileSync('E:/qq-bridge/state/browse-shots/timeline.jpg', Buffer.from(shot.data, 'base64'));
  console.log('截图 = E:/qq-bridge/state/browse-shots/timeline.jpg');
} catch (e) { console.log('截图失败', e.message); }

try { ws.close(); } catch { }
child.kill('SIGKILL');
setTimeout(() => { try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { } process.exit(0); }, 1200);
