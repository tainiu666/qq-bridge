// 探针：看看抖音到底弹什么样的验证，DOM 长什么样，滑块在哪个节点。
// 用法：node scripts/probe-captcha.mjs [url] [headless|headful]
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { parseCookiesFile } from '../src/web-read-cookies.js';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL_TARGET = process.argv[2] || 'https://www.douyin.com/discover';
const MODE = process.argv[3] || 'headless';
const PROFILE = 'E:/qq-bridge/state/probe-captcha-profile-' + Date.now().toString(36);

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
const headlessArgs = MODE === 'headful'
  ? ['--window-size=1440,960', '--window-position=-2400,-2400']
  : ['--headless=new', '--disable-gpu', '--window-size=1440,960'];
const child = spawn(CHROME, [
  ...headlessArgs,
  '--disable-extensions', '--no-first-run', '--no-default-browser-check',
  '--mute-audio', '--lang=zh-CN', '--disable-blink-features=AutomationControlled',
  '--user-data-dir=' + PROFILE,
  '--remote-debugging-port=' + port,
  'about:blank'
], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });

const wsUrl = await waitWs(port, Date.now() + 20000);
if (!wsUrl) { console.log('DevTools 未就绪'); child.kill('SIGKILL'); process.exit(1); }
const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.addEventListener('open', () => res(), { once: true }); ws.addEventListener('error', () => rej(new Error('ws fail')), { once: true }); });
let id = 0;
const pending = new Map();
const send = (method, params) => new Promise((resolve, reject) => {
  const my = ++id;
  pending.set(my, { resolve, reject });
  ws.send(JSON.stringify({ id: my, method, params: params || {} }));
  setTimeout(() => { if (pending.has(my)) { pending.delete(my); reject(new Error('timeout ' + method)); } }, 25000);
});
ws.addEventListener('message', (ev) => {
  let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
  if (m.id && pending.has(m.id)) { const s = pending.get(m.id); pending.delete(m.id); m.error ? s.reject(new Error(m.error.message)) : s.resolve(m.result); }
});
const ev = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  return r && r.result ? r.result.value : undefined;
};

await send('Page.enable', {});
await send('Network.enable', {});
const cookies = parseCookiesFile('E:/qq-bridge/state/cookies/douyin.txt');
if (cookies.length) {
  await send('Network.setCookies', {
    cookies: cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, ...(c.expires ? { expires: c.expires } : {}) }))
  }).catch(() => {});
}
console.log('cookies 注入：', cookies.length);
await send('Page.navigate', { url: URL_TARGET });
await new Promise((r) => setTimeout(r, 9000));

console.log('URL =', await ev('location.href'));
console.log('TITLE =', await ev('document.title'));
console.log('BODY_LEN =', await ev('document.body ? document.body.innerText.length : 0'));
console.log('webdriver =', await ev('navigator.webdriver'));
console.log('UA =', await ev('navigator.userAgent'));
console.log('--- 验证相关节点 ---');
console.log(await ev(`(function(){
  var keys=['captcha','verify','slide','slider','puzzle','vc-','secsdk','snssdk'];
  var out=[];
  var all=document.querySelectorAll('body *');
  for(var i=0;i<all.length && out.length<40;i++){
    var e=all[i]; var s=(e.id||'')+' '+(typeof e.className==='string'?e.className:'');
    var low=s.toLowerCase();
    var hit=keys.some(function(k){return low.indexOf(k)>=0;});
    if(!hit) continue;
    var r=e.getBoundingClientRect();
    out.push({tag:e.tagName,id:e.id,cls:(typeof e.className==='string'?e.className:'').slice(0,120),w:Math.round(r.width),h:Math.round(r.height),x:Math.round(r.left),y:Math.round(r.top)});
  }
  return JSON.stringify(out,null,1);
})()`));
console.log('--- body 前 900 字 ---');
console.log(String(await ev('document.body?document.body.innerText.slice(0,900):""')));
console.log('--- iframe ---');
console.log(await ev('JSON.stringify(Array.from(document.querySelectorAll("iframe")).map(f=>f.src).slice(0,10),null,1)'));
try {
  const shot = await send('Page.captureScreenshot', { format: 'jpeg', quality: 60 });
  fs.writeFileSync('E:/qq-bridge/state/browse-shots/probe-' + MODE + '.jpg', Buffer.from(shot.data, 'base64'));
  console.log('截图 = E:/qq-bridge/state/browse-shots/probe-' + MODE + '.jpg');
} catch (e) { console.log('截图失败', e.message); }
try { ws.close(); } catch {}
child.kill('SIGKILL');
setTimeout(() => { try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {} process.exit(0); }, 1200);
