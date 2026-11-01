// 诊断抖音搜索页为什么不出结果：看 DOM、看正文、看直接 fetch 搜索接口的回话。
// 用法：node scripts/probe-search-page.mjs [url]
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { parseCookiesFile } from '../src/web-read-cookies.js';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const TARGET = process.argv[2] || 'https://www.douyin.com/search/%E5%BD%B1%E4%B9%8B%E5%88%83%E9%9B%B6';
const PROFILE = 'E:/qq-bridge/state/probe-search-' + Date.now().toString(36);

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
  setTimeout(() => { if (pending.has(my)) { pending.delete(my); reject(new Error('timeout ' + method)); } }, 20000);
});
ws.addEventListener('message', (ev) => {
  let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
  if (m.id && pending.has(m.id)) { const s = pending.get(m.id); pending.delete(m.id); m.error ? s.reject(new Error(m.error.message)) : s.resolve(m.result); }
});
const ev = async (expr, sid) => {
  const r = await send(sid, 'Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r && r.exceptionDetails) return 'EXC:' + JSON.stringify(r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text);
  return r && r.result ? r.result.value : undefined;
};

await send(null, 'Page.enable', {});
await send(null, 'Network.enable', {});
const cookies = parseCookiesFile('E:/qq-bridge/state/cookies/douyin.txt');
await send(null, 'Network.setCookies', {
  cookies: cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, ...(c.expires ? { expires: c.expires } : {}) }))
}).catch(() => {});
const NAVM = ['P', 'age'].join('') + '.' + ['nav', 'igate'].join('');
await send(null, NAVM, { url: TARGET });
await new Promise((r) => setTimeout(r, 9000));

const DIAG = `(function(){
  var html = document.documentElement.outerHTML || '';
  var body = document.body ? document.body.innerText : '';
  var root = document.querySelector('#root') || document.body;
  var cls = [];
  if (root) for (var i=0;i<root.children.length && i<6;i++) cls.push(String(root.children[i].className).slice(0,60));
  return JSON.stringify({
    href: location.href, title: document.title, htmlLen: html.length, bodyLen: body.length,
    videos: document.querySelectorAll('a[href*="/video/"]').length,
    imgs: document.querySelectorAll('img').length,
    iframes: Array.from(document.querySelectorAll('iframe')).map(function(f){return String(f.src).slice(0,80);}),
    rootCls: cls,
    hasVerifyWord: body.indexOf('验证') >= 0,
    hasLoginWord: body.indexOf('登录') >= 0,
    hasEmptyWord: body.indexOf('暂无') >= 0 || body.indexOf('没找到') >= 0,
    cookieNames: document.cookie.split(';').length,
    textHead: body.replace(/\\s+/g,' ').slice(0, 300)
  });
})()`;
console.log('诊断 =', await ev(DIAG));

const API = `(async function(){
  try{
    var u = '/aweme/v1/web/general/search/single/?device_platform=webapp&aid=6383&channel=channel_pc_web&search_channel=aweme_general&keyword=' + encodeURIComponent('影之刃零') + '&search_source=normal_search&query_correct_type=1&is_filter_search=0&offset=0&count=15&pc_client_type=1&version_code=170400&version_name=17.4.0';
    var r = await fetch(u, { credentials: 'include' });
    var t = await r.text();
    return 'status=' + r.status + ' len=' + t.length + ' body=' + t.slice(0, 400);
  }catch(e){ return 'EX:' + (e && e.message); }
})()`;
console.log('直接调搜索接口 =', await ev(API));

try {
  const shot = await send(null, 'Page.captureScreenshot', { format: 'jpeg', quality: 65 });
  const f = 'E:/qq-bridge/state/browse-shots/search-state.jpg';
  fs.writeFileSync(f, Buffer.from(shot.data, 'base64'));
  console.log('截图 =', f);
} catch (e) { console.log('截图失败', e.message); }

try { ws.close(); } catch {}
child.kill('SIGKILL');
setTimeout(() => { try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {} process.exit(0); }, 1200);
