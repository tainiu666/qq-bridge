// 细测：拿到服务器对滑块的判定（verify 接口响应），并给出拖动前后的截图。
// 用法：node scripts/test-captcha-verify.mjs [url]
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { parseCookiesFile } from '../src/web-read-cookies.js';
import { createCaptchaSolver } from '../src/web-captcha.js';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL_TARGET = process.argv[2] || 'https://www.douyin.com/search/%E5%BD%B1%E4%B9%8B%E5%88%83%E9%9B%B6';
const PROFILE = 'E:/qq-bridge/state/test-verify-' + Date.now().toString(36);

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
const hits = [];
const sendRaw = (sessionId, method, params) => new Promise((resolve, reject) => {
  const my = ++id;
  pending.set(my, { resolve, reject });
  const msg = { id: my, method, params: params || {} };
  if (sessionId) msg.sessionId = sessionId;
  ws.send(JSON.stringify(msg));
  setTimeout(() => { if (pending.has(my)) { pending.delete(my); reject(new Error('timeout ' + method)); } }, 20000);
});
const bodies = new Map();
ws.addEventListener('message', (evt) => {
  let m; try { m = JSON.parse(typeof evt.data === 'string' ? evt.data : String(evt.data)); } catch { return; }
  if (m.id && pending.has(m.id)) { const s = pending.get(m.id); pending.delete(m.id); m.error ? s.reject(new Error(m.error.message)) : s.resolve(m.result); return; }
  if (m.method === 'Network.responseReceived') {
    const p = m.params || {}; const r = p.response || {};
    if (/verify|zijieapi|captcha|snssdk/i.test(String(r.url || '')) && /json/i.test(String(r.mimeType || ''))) {
      hits.push({ url: r.url, status: r.status, sid: m.sessionId || 'main' });
      bodies.set(p.requestId, r.url);
    }
  }
});
const evaluate = async (expr, sessionId) => {
  const r = await sendRaw(sessionId, 'Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  return r && r.result ? r.result.value : undefined;
};
const shotClip = async (clip, file) => {
  try {
    const s = await sendRaw(null, 'Page.captureScreenshot', { format: 'jpeg', quality: 80, clip: { ...clip, scale: 2 } });
    fs.writeFileSync(file, Buffer.from(s.data, 'base64'));
    console.log('截图', file);
  } catch (e) { console.log('截图失败', e.message); }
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
console.log('frame =', frame && frame.url ? String(frame.url).slice(0, 80) : 'none');
if (!frame) { child.kill('SIGKILL'); process.exit(0); }
const at = await sendRaw(null, 'Target.attachToTarget', { targetId: frame.targetId, flatten: true });
const sid = at.sessionId;
await sendRaw(sid, 'Network.enable', {}).catch(() => {});
await sendRaw(sid, 'Runtime.enable', {}).catch(() => {});

const pos = await evaluate(`(function(){var f=Array.from(document.querySelectorAll('iframe')).find(function(x){return /rmc\\.bytedance\\.com|verifycenter|captcha/i.test(x.src||'');});if(!f)return null;var r=f.getBoundingClientRect();return {x:r.left,y:r.top,w:r.width,h:r.height};})()`);
console.log('iframe 位置 =', pos);
await shotClip({ x: pos.x, y: pos.y, width: pos.w, height: pos.h }, 'E:/qq-bridge/state/browse-shots/verify-before.png');

const gap = await evaluate(solver.GAP_EXPR, sid).catch((e) => ({ ok: false, err: e.message }));
console.log('gap =', JSON.stringify(gap));
if (gap && gap.ok) {
  console.log('建议位移 CSS =', gap.dxCss.toFixed(1), '| 自然 dx =', gap.dxN, '| scale =', (gap.cssW / gap.bgW).toFixed(4), '| 滑块 =', JSON.stringify(gap.btn));
}

const res = await solver.solve({ tries: 1 });
console.log('solve =', JSON.stringify(res));
await new Promise((r) => setTimeout(r, 4000));
await shotClip({ x: pos.x, y: pos.y, width: pos.w, height: pos.h }, 'E:/qq-bridge/state/browse-shots/verify-after.png');
console.log('标题后 =', await evaluate('document.title'));

console.log('--- verify 相关请求 ---');
for (const h of hits) {
  let body = '';
  try {
    const got = await sendRaw(h.sid === 'main' ? null : h.sid, 'Network.getResponseBody', { requestId: [...bodies.entries()].find(([, u]) => u === h.url)?.[0] });
    body = got ? (got.base64Encoded ? Buffer.from(got.body, 'base64').toString('utf8') : String(got.body)) : '';
  } catch (e) { body = '（取不到 body：' + e.message + '）'; }
  console.log('*', h.status, String(h.url).slice(0, 110), '\n   ', body.slice(0, 400));
}

try { ws.close(); } catch {}
child.kill('SIGKILL');
setTimeout(() => { try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {} process.exit(0); }, 1500);
