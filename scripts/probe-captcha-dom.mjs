// 探针 2：钻进验证码 iframe（OOPIF），把真实 DOM / 图片 / 滑块几何全 dump 出来。
// 用法：node scripts/probe-captcha-dom.mjs [url]
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { parseCookiesFile } from '../src/web-read-cookies.js';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL_TARGET = process.argv[2] || 'https://www.douyin.com/search/%E5%BD%B1%E4%B9%8B%E5%88%83%E9%9B%B6';
const PROFILE = 'E:/qq-bridge/state/probe-captcha-dom-' + Date.now().toString(36);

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
const child = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--window-size=1440,960', '--disable-extensions',
  '--no-first-run', '--no-default-browser-check', '--mute-audio', '--lang=zh-CN',
  '--disable-blink-features=AutomationControlled',
  '--user-data-dir=' + PROFILE, '--remote-debugging-port=' + port, 'about:blank'
], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });

const wsUrl = await waitWs(port, Date.now() + 20000);
if (!wsUrl) { console.log('DevTools 未就绪'); child.kill('SIGKILL'); process.exit(1); }
const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.addEventListener('open', () => res(), { once: true }); ws.addEventListener('error', () => rej(new Error('ws fail')), { once: true }); });

let id = 0;
const pending = new Map();
const send = (method, params, sessionId) => new Promise((resolve, reject) => {
  const my = ++id;
  pending.set(my, { resolve, reject });
  const msg = { id: my, method, params: params || {} };
  if (sessionId) msg.sessionId = sessionId;
  ws.send(JSON.stringify(msg));
  setTimeout(() => { if (pending.has(my)) { pending.delete(my); reject(new Error('timeout ' + method)); } }, 25000);
});
const sessions = [];
ws.addEventListener('message', (ev) => {
  let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
  if (m.id && pending.has(m.id)) { const s = pending.get(m.id); pending.delete(m.id); m.error ? s.reject(new Error(m.error.message)) : s.resolve(m.result); return; }
  if (m.method === 'Target.attachedToTarget') sessions.push(m.params);
});
const ev = async (expr, sessionId) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sessionId);
  return r && r.result ? r.result.value : undefined;
};

await send('Page.enable', {});
await send('Network.enable', {});
await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch((e) => console.log('autoAttach 失败', e.message));
const cookies = parseCookiesFile('E:/qq-bridge/state/cookies/douyin.txt');
await send('Network.setCookies', { cookies: cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, ...(c.expires ? { expires: c.expires } : {}) })) }).catch(() => {});
await send('Page.navigate', { url: URL_TARGET });
await new Promise((r) => setTimeout(r, 8000));

console.log('主页面 URL =', await ev('location.href'));
console.log('主页面 TITLE =', await ev('document.title'));
console.log('iframe 位置 =', await ev('JSON.stringify(Array.from(document.querySelectorAll("iframe")).map(f=>{var r=f.getBoundingClientRect();return {src:f.src.slice(0,90),x:r.x,y:r.y,w:r.width,h:r.height};}),null,1)'));

const targets = await send('Target.getTargets');
const capTarget = (targets.targetInfos || []).find((t) => /rmc\.bytedance\.com|verifycenter|captcha/i.test(String(t.url || '')));
console.log('CAPTCHA TARGET =', capTarget ? capTarget.type + ' ' + capTarget.url.slice(0, 120) : '没找到');
if (!capTarget) { try { ws.close(); } catch {} child.kill('SIGKILL'); process.exit(0); }

let sessionId = (sessions.find((s) => s.targetInfo && s.targetInfo.targetId === capTarget.targetId) || {}).sessionId;
if (!sessionId) { const at = await send('Target.attachToTarget', { targetId: capTarget.targetId, flatten: true }); sessionId = at.sessionId; }
console.log('IFRAME SESSION =', sessionId);
await send('Runtime.enable', {}, sessionId).catch(() => {});

console.log('IFRAME URL =', await ev('location.href', sessionId).catch((e) => 'ERR ' + e.message));
console.log('IFRAME TITLE =', await ev('document.title', sessionId).catch((e) => 'ERR ' + e.message));
console.log('IFRAME 尺寸 =', await ev('JSON.stringify({w:innerWidth,h:innerHeight,dpr:devicePixelRatio})', sessionId).catch((e) => 'ERR ' + e.message));
console.log('--- 图片节点 ---');
console.log(await ev(`(function(){
  var out=[];
  var imgs=document.querySelectorAll('img');
  for(var i=0;i<imgs.length;i++){
    var im=imgs[i], r=im.getBoundingClientRect();
    out.push({i:i,cls:(im.className||'').toString().slice(0,80),src:String(im.src||'').slice(0,90),x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height),nat:im.naturalWidth+'x'+im.naturalHeight});
  }
  var bg=[];
  var all=document.querySelectorAll('div,span,a,button');
  for(var j=0;j<all.length;j++){
    var e=all[j], st=getComputedStyle(e);
    if(st.backgroundImage && st.backgroundImage!=='none'){
      var r2=e.getBoundingClientRect();
      if(r2.width>80 && r2.height>60) bg.push({cls:(e.className||'').toString().slice(0,80),bg:st.backgroundImage.slice(0,90),x:Math.round(r2.x),y:Math.round(r2.y),w:Math.round(r2.width),h:Math.round(r2.height)});
    }
  }
  return JSON.stringify({imgs:out,bgs:bg.slice(0,8)},null,1);
})()`, sessionId).catch((e) => 'ERR ' + e.message));
console.log('--- 交互元素（含 slide 等） ---');
console.log(await ev(`(function(){
  var out=[];
  var all=document.querySelectorAll('*');
  var re=/slide|slider|track|btn|handle|captcha|verify|drag/i;
  for(var i=0;i<all.length && out.length<60;i++){
    var e=all[i], cls=(e.className||'').toString();
    if(!re.test(cls) && !re.test(e.id||'')) continue;
    var r=e.getBoundingClientRect();
    if(r.width<4||r.height<4) continue;
    out.push({tag:e.tagName,cls:cls.slice(0,90),id:e.id||'',x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height),txt:(e.innerText||'').replace(/\\n/g,' ').slice(0,40)});
  }
  return JSON.stringify(out,null,1);
})()`, sessionId).catch((e) => 'ERR ' + e.message));
console.log('--- body 文本 ---');
console.log(await ev('document.body?document.body.innerText.slice(0,600):""', sessionId).catch((e) => 'ERR ' + e.message));
console.log('--- body HTML 片段（前 6000） ---');
console.log(String(await ev('document.body?document.body.innerHTML.slice(0,6000):""', sessionId).catch((e) => 'ERR ' + e.message)));

try {
  const shot = await send('Page.captureScreenshot', { format: 'jpeg', quality: 60 });
  fs.writeFileSync('E:/qq-bridge/state/browse-shots/probe-captcha-dom.jpg', Buffer.from(shot.data, 'base64'));
  console.log('页面截图 = E:/qq-bridge/state/browse-shots/probe-captcha-dom.jpg');
} catch (e) { console.log('截图失败', e.message); }

try { ws.close(); } catch {}
child.kill('SIGKILL');
setTimeout(() => { try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {} process.exit(0); }, 1500);
