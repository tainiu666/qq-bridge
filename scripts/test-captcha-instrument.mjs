// 深挖：拖完之后验证码页面到底收没收到事件、发没发 verify 请求。
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { parseCookiesFile } from '../src/web-read-cookies.js';
import { createCaptchaSolver } from '../src/web-captcha.js';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL_TARGET = process.argv[2] || 'https://www.douyin.com/search/%E5%BD%B1%E4%B9%8B%E5%88%83%E9%9B%B6';
const PROFILE = 'E:/qq-bridge/state/test-instr-' + Date.now().toString(36);

function pickPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref(); srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}
function httpJson(url, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs || 2000 }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve(null); } });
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
const netlog = [];
const verifyIds = [];
const sendRaw = (sessionId, method, params) => new Promise((resolve, reject) => {
  const my = ++id;
  pending.set(my, { resolve, reject });
  const msg = { id: my, method, params: params || {} };
  if (sessionId) msg.sessionId = sessionId;
  ws.send(JSON.stringify(msg));
  setTimeout(() => { if (pending.has(my)) { pending.delete(my); reject(new Error('timeout ' + method)); } }, 20000);
});
ws.addEventListener('message', (evt) => {
  let m; try { m = JSON.parse(typeof evt.data === 'string' ? evt.data : String(evt.data)); } catch { return; }
  if (m.id && pending.has(m.id)) { const s = pending.get(m.id); pending.delete(m.id); m.error ? s.reject(new Error(m.error.message)) : s.resolve(m.result); return; }
  if (m.method === 'Network.responseReceived') {
    const p = m.params || {};
    if (/captcha\/(verify|get)/i.test(String((p.response||{}).url||''))) verifyIds.push({ id: p.requestId, sid: m.sessionId || null, url: (p.response||{}).url, status: (p.response||{}).status });
  }
  if (m.method === 'Network.requestWillBeSent') {
    const r = m.params.request || {};
    if (/verify|zijieapi|snssdk|captcha|\/api\//i.test(String(r.url || ''))) netlog.push({ u: r.url, m: r.method, body: String(r.postData || '').slice(0, 300) });
  }
});
const evaluate = async (expr, sessionId) => {
  const r = await sendRaw(sessionId, 'Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  return r && r.result ? r.result.value : undefined;
};
const shotClip = async (clip, file) => {
  const s = await sendRaw(null, 'Page.captureScreenshot', { format: 'jpeg', quality: 82, clip: { ...clip, scale: 2 } });
  fs.writeFileSync(file, Buffer.from(s.data, 'base64'));
  console.log('截图', file);
};

await sendRaw(null, 'Page.enable', {});
await sendRaw(null, 'Network.enable', {});
const cookies = parseCookiesFile('E:/qq-bridge/state/cookies/douyin.txt');
await sendRaw(null, 'Network.setCookies', { cookies: cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, ...(c.expires ? { expires: c.expires } : {}) })) }).catch(() => {});
await sendRaw(null, 'Page.navigate', { url: URL_TARGET });
await new Promise((r) => setTimeout(r, 6000));
console.log('落地：', await evaluate('document.title'));

const solver = createCaptchaSolver({
  send: sendRaw, evaluate,
  getTargets: async () => (await sendRaw(null, 'Target.getTargets')).targetInfos,
  log: (m) => console.log(m),
  pageSessionId: null
});
const frame = await solver.findFrame();
if (!frame) { console.log('没验证码'); child.kill('SIGKILL'); process.exit(0); }
const at = await sendRaw(null, 'Target.attachToTarget', { targetId: frame.targetId, flatten: true });
const sid = at.sessionId;
await sendRaw(sid, 'Network.enable', {}).catch(() => {});
await sendRaw(sid, 'Runtime.enable', {}).catch(() => {});

const pos = await evaluate(`(function(){var f=Array.from(document.querySelectorAll('iframe')).find(function(x){return /rmc\\.bytedance\\.com|verifycenter|captcha/i.test(x.src||'');});if(!f)return null;var r=f.getBoundingClientRect();return {x:r.left,y:r.top,w:r.width,h:r.height};})()`);
console.log('iframe =', pos);
await shotClip({ x: pos.x, y: pos.y, width: pos.w, height: pos.h }, 'E:/qq-bridge/state/browse-shots/instr-before.png');

// 装探针：请求 + 事件
const INJECT = `(function(){
  window.__probe = { reqs: [], evts: [] };
  var P = window.__probe;
  try { var of = window.fetch; window.fetch = function(u,o){ try{ P.reqs.push({k:'fetch', u:String(u), m:(o&&o.method)||'GET', b: o&&o.body?String(o.body).slice(0,400):''}); }catch(e){} return of.apply(this, arguments); }; } catch(e){}
  try { var oo = XMLHttpRequest.prototype.open, os = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function(m,u){ this.__u=String(u); this.__m=m; return oo.apply(this, arguments); };
    XMLHttpRequest.prototype.send = function(b){ try{ P.reqs.push({k:'xhr', u:this.__u, m:this.__m, b:b?String(b).slice(0,400):''}); }catch(e){} return os.apply(this, arguments); };
  } catch(e){}
  try { var sb = navigator.sendBeacon; navigator.sendBeacon = function(u,d){ try{P.reqs.push({k:'beacon',u:String(u),b:String(d).slice(0,400)});}catch(e){} return sb.apply(navigator, arguments); }; } catch(e){}
  ['mousedown','mouseup','pointerdown','pointerup','touchstart','touchend'].forEach(function(t){
    document.addEventListener(t, function(e){ if(P.evts.length<30) P.evts.push({t:t, x:Math.round(e.clientX||0), y:Math.round(e.clientY||0), b:e.buttons, tgt:(e.target&&e.target.className)?String(e.target.className).slice(0,40):''}); }, true);
  });
  var mv = 0;
  document.addEventListener('mousemove', function(e){ if(mv<12){ mv++; P.evts.push({t:'mousemove', x:Math.round(e.clientX||0), y:Math.round(e.clientY||0), b:e.buttons}); } }, true);
  return 'ok';
})()`;
console.log('探针 =', await evaluate(INJECT, sid));

const gap = await evaluate(solver.GAP_EXPR, sid).catch((e) => ({ ok: false, err: e.message }));
console.log('gap =', JSON.stringify(gap));

const res = await solver.solve({ tries: 1 });
console.log('solve =', JSON.stringify(res));
await new Promise((r) => setTimeout(r, 3000));
await shotClip({ x: pos.x, y: pos.y, width: pos.w, height: pos.h }, 'E:/qq-bridge/state/browse-shots/instr-after.png');
console.log('页面内探针 =', String(await evaluate('JSON.stringify(window.__probe)', sid) || '').slice(0, 3000));
console.log('--- verify 响应 ---');
await new Promise((r) => setTimeout(r, 1200));
for (const v of verifyIds) {
  let body = '';
  try {
    const got = await sendRaw(v.sid, 'Network.getResponseBody', { requestId: v.id });
    body = got ? (got.base64Encoded ? Buffer.from(got.body, 'base64').toString('utf8') : String(got.body)) : '';
  } catch (e) { body = '（取不到：' + e.message + '）'; }
  console.log('*', v.status, String(v.url).slice(0, 100), '||', body.slice(0, 600));
}
console.log('--- 网络 ---');
for (const n of netlog) console.log('*', n.m, String(n.u).slice(0, 120), n.body ? ('| ' + n.body.slice(0, 200)) : '');

try { ws.close(); } catch {}
child.kill('SIGKILL');
setTimeout(() => { try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {} process.exit(0); }, 1500);
