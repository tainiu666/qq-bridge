// 把 /captcha/get 的完整响应用来看：答案到底泄不泄露。
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { parseCookiesFile } from '../src/web-read-cookies.js';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL_TARGET = 'https://www.douyin.com/search/%E5%BD%B1%E4%B9%8B%E5%88%83%E9%9B%B6';
const PROFILE = 'E:/qq-bridge/state/test-get-' + Date.now().toString(36);
function pickPort() { return new Promise((res, rej) => { const s = net.createServer(); s.unref(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); }); }
function httpJson(u, t) { return new Promise((res) => { const r = http.get(u, { timeout: t || 2000 }, (x) => { let b = ''; x.on('data', (c) => { b += c; }); x.on('end', () => { try { res(JSON.parse(b)); } catch { res(null); } }); }); r.on('error', () => res(null)); r.on('timeout', () => { r.destroy(); res(null); }); }); }
async function waitWs(port, dl) { while (Date.now() < dl) { const l = await httpJson('http://127.0.0.1:' + port + '/json/list', 1500); if (Array.isArray(l)) { const p = l.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl); if (p) return p.webSocketDebuggerUrl; } await new Promise((r) => setTimeout(r, 250)); } return ''; }

const port = await pickPort();
const child = spawn(CHROME, ['--headless=new', '--disable-gpu', '--window-size=1440,960', '--disable-extensions', '--no-first-run', '--no-default-browser-check', '--mute-audio', '--lang=zh-CN', '--disable-blink-features=AutomationControlled', '--user-data-dir=' + PROFILE, '--remote-debugging-port=' + port, 'about:blank'], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });
const wsUrl = await waitWs(port, Date.now() + 20000);
const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.addEventListener('open', () => res(), { once: true }); ws.addEventListener('error', () => rej(new Error('ws')), { once: true }); });
let id = 0; const pending = new Map(); const gets = []; const gotBody = new Map();
const sendRaw = (sessionId, method, params) => new Promise((resolve, reject) => {
  const my = ++id; pending.set(my, { resolve, reject });
  const msg = { id: my, method, params: params || {} }; if (sessionId) msg.sessionId = sessionId;
  ws.send(JSON.stringify(msg));
  setTimeout(() => { if (pending.has(my)) { pending.delete(my); reject(new Error('timeout ' + method)); } }, 20000);
});
ws.addEventListener('message', (evt) => {
  let m; try { m = JSON.parse(typeof evt.data === 'string' ? evt.data : String(evt.data)); } catch { return; }
  if (m.id && pending.has(m.id)) { const s = pending.get(m.id); pending.delete(m.id); m.error ? s.reject(new Error(m.error.message)) : s.resolve(m.result); return; }
  if (m.method === 'Network.responseReceived') {
    const p = m.params || {}; const u = String((p.response || {}).url || '');
    if (/captcha\/get|verifycenter\/captcha\/v2|rmc\.bytedance/.test(u)) gets.push({ id: p.requestId, sid: m.sessionId || null, url: u, status: (p.response || {}).status });
  }
});
const evaluate = async (expr, sessionId) => { const r = await sendRaw(sessionId, 'Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); return r && r.result ? r.result.value : undefined; };

await sendRaw(null, 'Page.enable', {}); await sendRaw(null, 'Network.enable', {});
const cookies = parseCookiesFile('E:/qq-bridge/state/cookies/douyin.txt');
await sendRaw(null, 'Network.setCookies', { cookies: cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, ...(c.expires ? { expires: c.expires } : {}) })) }).catch(() => {});
await sendRaw(null, 'Page.navigate', { url: URL_TARGET });
await new Promise((r) => setTimeout(r, 9000));
// 顺便点一下刷新，逼它再拉一次 get，确保抓到
const targets = (await sendRaw(null, 'Target.getTargets')).targetInfos;
const fr = targets.find((t) => /rmc\.bytedance|verifycenter|captcha/i.test(String(t.url)));
let fsid = '';
if (fr) { const at = await sendRaw(null, 'Target.attachToTarget', { targetId: fr.targetId, flatten: true }); fsid = at.sessionId; await sendRaw(fsid, 'Network.enable', {}).catch(() => {}); await sendRaw(fsid, 'Runtime.enable', {}).catch(() => {}); }
// 重新加载验证码 iframe，确保 /captcha/get 在 Network.enable 之后才发
if (fsid) {
  try { await sendRaw(fsid, 'Page.navigate', { url: fr.url }); } catch (e) { console.log('重载失败', e.message); }
}
await new Promise((r) => setTimeout(r, 8000));
console.log('抓到', gets.length, '条');
for (const g of gets) {
  let body = '';
  try { const b = await sendRaw(g.sid, 'Network.getResponseBody', { requestId: g.id }); body = b ? (b.base64Encoded ? Buffer.from(b.body, 'base64').toString('utf8') : String(b.body)) : ''; } catch (e) { body = '（取不到:' + e.message + '）'; }
  console.log('\n=====', g.status, String(g.url).slice(0, 90));
  console.log(body.slice(0, 2500));
}
try { ws.close(); } catch {}
child.kill('SIGKILL');
setTimeout(() => { try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {} process.exit(0); }, 1200);
