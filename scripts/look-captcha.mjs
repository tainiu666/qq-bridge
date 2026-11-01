// 只看一眼：把背景图和拼图块单独放大截出来，人眼确认缺口在哪。
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { parseCookiesFile } from '../src/web-read-cookies.js';
import { createCaptchaSolver } from '../src/web-captcha.js';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL_TARGET = process.argv[2] || 'https://www.douyin.com/search/%E5%BD%B1%E4%B9%8B%E5%88%83%E9%9B%B6';
const PROFILE = 'E:/qq-bridge/state/test-look-' + Date.now().toString(36);
function pickPort() { return new Promise((res, rej) => { const s = net.createServer(); s.unref(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); }); }
function httpJson(u, t) { return new Promise((res) => { const r = http.get(u, { timeout: t || 2000 }, (x) => { let b = ''; x.on('data', (c) => { b += c; }); x.on('end', () => { try { res(JSON.parse(b)); } catch { res(null); } }); }); r.on('error', () => res(null)); r.on('timeout', () => { r.destroy(); res(null); }); }); }
async function waitWs(port, dl) { while (Date.now() < dl) { const l = await httpJson('http://127.0.0.1:' + port + '/json/list', 1500); if (Array.isArray(l)) { const p = l.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl); if (p) return p.webSocketDebuggerUrl; } await new Promise((r) => setTimeout(r, 250)); } return ''; }

const port = await pickPort();
const child = spawn(CHROME, ['--headless=new', '--disable-gpu', '--window-size=1440,960', '--disable-extensions', '--no-first-run', '--no-default-browser-check', '--mute-audio', '--lang=zh-CN', '--disable-blink-features=AutomationControlled', '--user-data-dir=' + PROFILE, '--remote-debugging-port=' + port, 'about:blank'], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });
const wsUrl = await waitWs(port, Date.now() + 20000);
const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.addEventListener('open', () => res(), { once: true }); ws.addEventListener('error', () => rej(new Error('ws')), { once: true }); });
let id = 0; const pending = new Map();
const sendRaw = (sessionId, method, params) => new Promise((resolve, reject) => {
  const my = ++id; pending.set(my, { resolve, reject });
  const msg = { id: my, method, params: params || {} }; if (sessionId) msg.sessionId = sessionId;
  ws.send(JSON.stringify(msg));
  setTimeout(() => { if (pending.has(my)) { pending.delete(my); reject(new Error('timeout ' + method)); } }, 20000);
});
ws.addEventListener('message', (evt) => {
  let m; try { m = JSON.parse(typeof evt.data === 'string' ? evt.data : String(evt.data)); } catch { return; }
  if (m.id && pending.has(m.id)) { const s = pending.get(m.id); pending.delete(m.id); m.error ? s.reject(new Error(m.error.message)) : s.resolve(m.result); }
});
const evaluate = async (expr, sessionId) => { const r = await sendRaw(sessionId, 'Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); return r && r.result ? r.result.value : undefined; };

await sendRaw(null, 'Page.enable', {});
const cookies = parseCookiesFile('E:/qq-bridge/state/cookies/douyin.txt');
await sendRaw(null, 'Network.enable', {});
await sendRaw(null, 'Network.setCookies', { cookies: cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, ...(c.expires ? { expires: c.expires } : {}) })) }).catch(() => {});
await sendRaw(null, 'Page.navigate', { url: URL_TARGET });
await new Promise((r) => setTimeout(r, 6500));

const targets = (await sendRaw(null, 'Target.getTargets')).targetInfos;
const fr = targets.find((t) => /rmc\.bytedance|verifycenter|captcha/i.test(String(t.url)));
if (!fr) { console.log('没验证码'); child.kill('SIGKILL'); process.exit(0); }
const at = await sendRaw(null, 'Target.attachToTarget', { targetId: fr.targetId, flatten: true });
const sid = at.sessionId;
await sendRaw(sid, 'Runtime.enable', {});

const solver = createCaptchaSolver({ send: sendRaw, evaluate, getTargets: async () => (await sendRaw(null, 'Target.getTargets')).targetInfos });
const gap = await evaluate(solver.GAP_EXPR, sid).catch((e) => ({ ok: false, err: e.message }));
console.log('gap =', JSON.stringify(gap));
const srcs = await evaluate(`JSON.stringify({bg:(document.getElementById('captcha_verify_image')||{}).src, pc:(document.getElementById('captcha-verify_img_slide')||{}).src, urls:Array.from(document.images).map(function(i){return i.src;})})`, sid);
console.log('srcs =', String(srcs).slice(0, 500));

const off = await evaluate(`(function(){var f=Array.from(document.querySelectorAll('iframe')).find(function(x){return /rmc\.bytedance\.com|verifycenter|captcha/i.test(x.src||'');});if(!f)return null;var r=f.getBoundingClientRect();return {x:r.left,y:r.top};})()`);
console.log('iframe offset =', JSON.stringify(off));
const ox = off ? off.x : 0, oy = off ? off.y : 0;
const save = async (clip, file) => {
  try {
    const s = await sendRaw(null, 'Page.captureScreenshot', { format: 'jpeg', quality: 92, clip: { x: ox + clip.x, y: oy + clip.y, width: clip.width, height: clip.height, scale: clip.scale } });
    fs.writeFileSync(file, Buffer.from(s.data, 'base64'));
    console.log('存', file);
  } catch (e) { console.log('截图失败', file, e.message); }
};
await save({ x: 20, y: 69, width: 340, height: 212, scale: 3 }, 'E:/qq-bridge/state/browse-shots/look-bg.jpg');
await save({ x: 20, y: 113, width: 68, height: 68, scale: 6 }, 'E:/qq-bridge/state/browse-shots/look-piece.jpg');
await save({ x: 0, y: 60, width: 380, height: 240, scale: 2 }, 'E:/qq-bridge/state/browse-shots/look-full.jpg');
console.log('pieceTx =', await evaluate(`(function(){var e=document.querySelector('.verify-image .dragger-item');if(!e)return 'none';var t=getComputedStyle(e).transform;return t+'|'+(e.getBoundingClientRect().left)+','+(e.getBoundingClientRect().top);})()`, sid));
try { ws.close(); } catch {}
child.kill('SIGKILL');
setTimeout(() => { try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {} process.exit(0); }, 1200);
