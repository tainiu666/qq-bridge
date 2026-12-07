// 多平台视频解析 + 下载（ego lite 版，与 dyx-video.js 并存，互不依赖）
//
// 为什么迁到 ego（2026-11-19 实测结论）：
//   ① 站点已上 Cloudflare Turnstile：首页表单里有 <input name="cf-turnstile-response">，
//      提交时前端把 token 塞进 X-Turnstile-Token 头打 POST /api/parse，没有 token 直接 403
//      「安全验证未通过」。这不是 headless 能绕的东西，需要真浏览器把 widget 跑起来。
//   ② ego 是真 Chromium：Turnstile 托管模式自动过验，实测拿得到 7.xxx 开头的 token，/api/parse 回 200。
//   ③ 原实现那个本地 CONNECT 转发代理是给「Chrome 拿到 DNS 伪地址判 ERR_ADDRESS_INVALID」用的权宜
//      之计；ego 直接走系统网络，实测裸开 dyxhsdownloader.com 一次就通（无挑战页、无代理），
//      所以本文件**不含代理**，也不需要有头窗口挪屏幕外那套。
//
// 链路拆成两段，只有第一段需要浏览器：
//   解析：ego 打开首页 → 填分享链接 → 等 Turnstile token → 点「解析」→ 钩住 /api/parse 响应
//   下载：普通 Node fetch 打站点自己的代理端点
//         GET /api/download?source=<原链接>&kind=video&download=1
//         实测（无 cookie、无 token、无 Referer）直接 200 video/mp4，首字节 ftyp，约 4s 出数据。
//         站点自己处理平台防盗链/签名，比碰直链稳。
//
// 兜底顺序：站点端点 → 解析出的直链（带 Referer）→ 页面内 fetch（浏览器带 cookie，最后手段）。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { findEgoExe } from './ego-browse.js';

export const DYX_SITE = 'https://dyxhsdownloader.com/';

export const DYX_EGO_LIMITS = Object.freeze({
  gotoMs: 45000,       // 首页导航超时
  readyMs: 25000,      // 等输入框挂载（Cloudflare 静默验证期间 DOM 会晚到）
  turnstileMs: 25000,  // 等 Turnstile token（托管模式一般 3~8s 出）
  parseMs: 60000,      // 点解析后等 /api/parse 响应
  tries: 2,            // 挑战页/超时重试次数
  retryDelayMs: 8000,
  maxBytes: 100 * 1024 * 1024,
  downloadMs: 300000
});

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MARKER = '__DYX_EGO__';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 同一时刻只跑一个浏览器会话：ego 的 taskSpace 不适合并发抢同一个站点。
let chain = Promise.resolve();
function withLock(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

/** 跑一段 ego 脚本（走 stdin），stdout+stderr 合并后再找标记行。 */
function runEgoScript(exe, script, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(exe, ['nodejs'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ ok: false, out: '', err: '启动 ego-browser 失败：' + String((e && e.message) || e) });
      return;
    }
    let out = '';
    let err = '';
    let settled = false;
    const finish = (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish({ ok: false, out, err: 'ego 超时（' + Math.round(timeoutMs / 1000) + 's）' }); }, timeoutMs);
    child.stdout.on('data', (c) => { out += c; if (out.length > 4000000) out = out.slice(-4000000); });
    child.stderr.on('data', (c) => { err += c; if (err.length > 400000) err = err.slice(-400000); });
    child.on('error', (e) => finish({ ok: false, out, err: String((e && e.message) || e) }));
    child.on('close', (code) => finish({ ok: code === 0, out, err, code }));
    try { child.stdin.write(script); child.stdin.end(); } catch {}
  });
}

/** 从合并输出里取标记行并 JSON.parse。ego 的 console.log 有时走 stderr，必须两边都看。 */
function pickMarker(out, err, marker) {
  const combined = String(out || '') + '\n' + String(err || '');
  const line = combined.split('\n').reverse().find((l) => l.indexOf(marker) >= 0);
  if (!line) return null;
  try { return JSON.parse(line.slice(line.indexOf(marker) + marker.length)); } catch { return null; }
}

/** 生成解析脚本：填链接 → 等 token → 点解析 → 钩 /api/parse。 */
function buildParseScript(link, opts) {
  const gotoMs = Number(opts.gotoMs) || DYX_EGO_LIMITS.gotoMs;
  const readyMs = Number(opts.readyMs) || DYX_EGO_LIMITS.readyMs;
  const turnstileMs = Number(opts.turnstileMs) || DYX_EGO_LIMITS.turnstileMs;
  const parseMs = Number(opts.parseMs) || DYX_EGO_LIMITS.parseMs;
  return [
    'try {',
    '  const task = await taskSpace("dyx-parse-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7));',
    '  const page = task.page("p1");',
    '  const RES = { gotoErr: "", stage: "", ready: false, fill: "", token: "", submitted: false, net: [], dom: null, ms: {} };',
    '  const t0 = Date.now();',
    '  try { await page.goto(' + JSON.stringify(DYX_SITE) + ', { timeout: ' + gotoMs + ' }); } catch (e) { RES.gotoErr = String((e && e.message) || e); }',
    // 等输入框就绪，同时识别 Cloudflare 挑战页
    '  const PROBE = () => { const i = document.querySelector(".input-wrap input, input[type=text]"); if (i) return "ready"; const t = String(document.title || ""); if (/Just a moment|Attention Required|Checking your browser|请稍候/i.test(t) || document.querySelector("#challenge-form,.cf-error-details")) return "challenge"; return "wait"; };',
    '  for (let i = 0; i < ' + Math.ceil(readyMs / 500) + '; i++) {',
    '    await page.waitForTimeout(500);',
    '    let st = "wait"; try { st = await page.evaluate(PROBE); } catch (e) {}',
    '    if (st === "ready") { RES.ready = true; break; }',
    '    if (st === "challenge") { RES.stage = "challenge"; break; }',
    '  }',
    '  RES.ms.ready = Date.now() - t0;',
    '  if (RES.ready) {',
    // 填链接：先走真实 fill，失败再退回原生 setter + input/change 事件
    '    try { await page.fill(".input-wrap input", ' + JSON.stringify(String(link)) + '); } catch (e) { RES.fill = "fill:" + String((e && e.message) || e).slice(0, 80); }',
    '    let val = "";',
    '    try { val = await page.evaluate(() => { const i = document.querySelector(".input-wrap input"); return i ? String(i.value || "") : ""; }); } catch (e) {}',
    '    if (!val) {',
    '      try {',
    '        val = await page.evaluate((t) => {',
    '          const i = document.querySelector(".input-wrap input, input[type=text]");',
    '          if (!i) return "";',
    '          const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;',
    '          set.call(i, t);',
    '          i.dispatchEvent(new Event("input", { bubbles: true }));',
    '          i.dispatchEvent(new Event("change", { bubbles: true }));',
    '          return String(i.value || "");',
    '        }, ' + JSON.stringify(String(link)) + ');',
    '      } catch (e) { RES.fill += ";setter:" + String((e && e.message) || e).slice(0, 80); }',
    '    }',
    '    RES.fill = RES.fill || (val ? "ok" : "empty");',
    // 点亮按钮：token 到了按钮才 enabled，但实测 token 为空也能 200，
    // 所以最多等 6s 就走，不把整个解析预算压在 Turnstile 上（否则每次白等 25s）。
    '    const ts0 = Date.now();',
    '    for (let i = 0; i < 12; i++) {',
    '      let st = null;',
    '      try {',
    '        st = await page.evaluate(() => {',
    '          const b = document.querySelector("button.btn-primary");',
    '          const t = document.querySelector("input[name=cf-turnstile-response]");',
    '          return { token: t ? String(t.value || "").slice(0, 60) : "", enabled: b ? !b.disabled : false };',
    '        });',
    '      } catch (e) {}',
    '      if (st && st.token) { RES.token = st.token; break; }',
    '      if (st && st.enabled) break;',
    '      await page.waitForTimeout(500);',
    '    }',
    '    RES.ms.turnstile = Date.now() - ts0;',
    // 挂 fetch/XHR 钩子，抓 /api/parse 的请求与响应
    '    try {',
    '      await page.evaluate(() => {',
    '        window.__DYX_NET = [];',
    '        const of = window.fetch;',
    '        window.fetch = async function (input, init) {',
    '          const url = typeof input === "string" ? input : ((input && input.url) || "");',
    '          const opt = init || {};',
    '          const rec = { url: String(url), method: opt.method || "GET", hdrs: null, body: null, status: 0, resp: "", err: "" };',
    '          if (/\\/api\\//.test(rec.url)) {',
    '            try { rec.hdrs = opt.headers ? JSON.parse(JSON.stringify(opt.headers)) : null; } catch (e) {}',
    '            rec.body = typeof opt.body === "string" ? opt.body.slice(0, 600) : null;',
    '            window.__DYX_NET.push(rec);',
    '          }',
    '          try {',
    '            const r = await of.apply(this, arguments);',
    '            rec.status = r.status;',
    '            try { rec.resp = (await r.clone().text()).slice(0, 8000); } catch (e) {}',
    '            return r;',
    '          } catch (e) { rec.err = String((e && e.message) || e).slice(0, 200); throw e; }',
    '        };',
    '        const oo = XMLHttpRequest.prototype.open, os = XMLHttpRequest.prototype.send;',
    '        XMLHttpRequest.prototype.open = function (m, u) { this.__dxm = m; this.__dxu = u; return oo.apply(this, arguments); };',
    '        XMLHttpRequest.prototype.send = function (b) {',
    '          const url = String(this.__dxu || "");',
    '          if (/\\/api\\//.test(url)) {',
    '            const rec = { url, method: this.__dxm, hdrs: null, body: typeof b === "string" ? b.slice(0, 600) : null, status: 0, resp: "", err: "" };',
    '            window.__DYX_NET.push(rec);',
    '            this.addEventListener("load", () => { rec.status = this.status; try { rec.resp = String(this.responseText || "").slice(0, 8000); } catch (e) {} });',
    '          }',
    '          return os.apply(this, arguments);',
    '        };',
    '      });',
    '    } catch (e) {}',
    // 点解析
    '    try {',
    '      RES.submitted = await page.evaluate(() => {',
    '        const b = document.querySelector("button.btn-primary");',
    '        if (!b) return false;',
    '        if (b.disabled) { try { b.disabled = false; } catch (e) {} }',
    '        b.click();',
    '        return true;',
    '      });',
    '    } catch (e) { RES.submitted = false; }',
    // 轮询等响应
    '    const ps0 = Date.now();',
    '    for (let i = 0; i < ' + Math.ceil(parseMs / 1000) + '; i++) {',
    '      await page.waitForTimeout(1000);',
    '      let snap = null;',
    '      try {',
    '        snap = await page.evaluate(() => ({',
    '          net: (window.__DYX_NET || []).map((r) => ({ url: String(r.url).slice(0, 300), method: r.method, hdrs: r.hdrs, body: r.body, status: r.status, resp: String(r.resp || "").slice(0, 8000), err: r.err })),',
    '          author: (function () { const e = document.querySelector(".author"); if (!e) return ""; const ls = String(e.innerText || "").split(String.fromCharCode(10)).map((s) => s.trim()).filter((s) => s.length > 0); return ls.length ? ls[ls.length - 1] : ""; })(),',
    '          video: (function () { const v = document.querySelector("video"); return v ? String(v.currentSrc || v.src || "") : ""; })(),',
    '          dlBtn: !!document.querySelector("button.dl-btn.primary"),',
    '          imgs: Array.from(document.images || []).map((i) => String(i.src || "")).filter((s) => /^https?:/.test(s)).slice(0, 24)',
    '        }));',
    '      } catch (e) { continue; }',
    '      if (snap && snap.net && snap.net.length) {',
    '        RES.net = snap.net;',
    '        RES.dom = { author: snap.author, video: snap.video, dlBtn: snap.dlBtn, imgs: snap.imgs };',
    // 竞态：status 先到，resp 要等 clone().text() 才填；必须等正文非空再收工，
    // 否则会把 200 + 空正文当成「解析结果为空」。
    '        const hit = snap.net.find((r) => r.status > 0);',
    '        if (hit) {',
    '          if (String(hit.resp || "").length > 0) break;',
    '          if (!RES.__st) RES.__st = Date.now();',
    '          if (Date.now() - RES.__st > 6000) break;',
    '        }',
    '      }',
    '    }',
    // 真被 Turnstile 拒（403）才回头等 token 重提一次；实测多数情况根本不需要 token。
    '    const firstStatus = (RES.net.find((r) => r.status > 0) || {}).status || 0;',
    '    if (firstStatus === 403) {',
    '      for (let i = 0; i < ' + Math.ceil(turnstileMs / 500) + '; i++) {',
    '        let tk = "";',
    '        try { tk = await page.evaluate(() => { const e = document.querySelector("input[name=cf-turnstile-response]"); return e ? String(e.value || "") : ""; }); } catch (e) {}',
    '        if (tk) { RES.token = tk.slice(0, 60); break; }',
    '        await page.waitForTimeout(500);',
    '      }',
    '      if (RES.token) {',
    '        try { await page.evaluate(() => { window.__DYX_NET = []; }); } catch (e) {}',
    '        try { await page.evaluate(() => { const b = document.querySelector("button.btn-primary"); if (b) { if (b.disabled) { try { b.disabled = false; } catch (e) {} } b.click(); } }); } catch (e) {}',
    '        RES.retried = true;',
    '        const rs0 = Date.now();',
    '        for (let i = 0; i < ' + Math.ceil(parseMs / 1000) + '; i++) {',
    '          await page.waitForTimeout(1000);',
    '          let snap2 = null;',
    '          try { snap2 = await page.evaluate(() => (window.__DYX_NET || []).map((r) => ({ url: String(r.url).slice(0, 300), method: r.method, hdrs: r.hdrs, body: r.body, status: r.status, resp: String(r.resp || "").slice(0, 8000), err: r.err }))); } catch (e) { continue; }',
    '          if (snap2 && snap2.some((r) => r.status > 0 && String(r.resp || "").length > 0)) { RES.net = snap2; break; }',
    '        }',
    '        RES.ms.retryParse = Date.now() - rs0;',
    '      }',
    '    }',
    '    RES.ms.parse = Date.now() - ps0;',
    '    if (!RES.net.length) RES.stage = RES.stage || "timeout";',
    '  }',
    '  console.log(' + JSON.stringify(MARKER) + ' + JSON.stringify(RES));',
    '  await task.finish({ keep: [] });',
    '} catch (e) {',
    '  console.log(' + JSON.stringify(MARKER) + ' + JSON.stringify({ fatal: String((e && e.message) || e) }));',
    '}'
  ].join('\n');
}

/** 统一 /api/parse 的返回结构。 */
export function normalizeParse(json) {
  if (!json || typeof json !== 'object') return { ok: false, error: '解析结果为空' };
  if (json.error) return { ok: false, error: String(json.error).slice(0, 200) };
  if (json.success === false) return { ok: false, error: String(json.message || json.error || '解析失败').slice(0, 200) };
  const d = json.data || {};
  const videoUrl = String(d.videoUrl || d.video_url || d.playUrl || d.url || '').trim();
  const altUrl = String(d.videoUrlAlt || d.playUrlAlt || d.backupUrl || '').trim();
  const cover = String(d.cover || d.coverUrl || d.thumbnail || '').trim();
  const images = [];
  const rawImages = d.images || d.imageList || d.pics || d.photos || [];
  if (Array.isArray(rawImages)) {
    for (const it of rawImages) {
      const u = typeof it === 'string' ? it : String((it && (it.url || it.src || it.imageUrl)) || '');
      if (u) images.push(u);
    }
  }
  if (!videoUrl && !altUrl && !images.length) return { ok: false, error: '返回里没有可下载地址' };
  return {
    ok: true,
    provider: String(json.provider || d.platform || '').trim(),
    type: String(d.type || (videoUrl || altUrl ? 'video' : 'images')).trim(),
    title: String(d.title || d.desc || d.text || '').trim(),
    author: String(d.author || d.nickname || d.uploader || d.userName || '').trim(),
    durationSec: Math.round(Number(d.duration || d.durationSec || 0) || 0),
    cover,
    videoUrl,
    altUrl,
    images: images.slice(0, 20)
  };
}

/** 单次解析（不重试）。 */
async function parseOnce(link, opts) {
  const exe = String(opts.egoExe || '').trim() || findEgoExe();
  if (!exe) return { ok: false, stage: 'setup', error: '找不到 ego-browser.exe（ego lite 未安装或路径变了）' };
  const gotoMs = Number(opts.gotoMs) || DYX_EGO_LIMITS.gotoMs;
  const readyMs = Number(opts.readyMs) || DYX_EGO_LIMITS.readyMs;
  const turnstileMs = Number(opts.turnstileMs) || DYX_EGO_LIMITS.turnstileMs;
  const parseMs = Number(opts.parseMs) || DYX_EGO_LIMITS.parseMs;
  const budget = gotoMs + readyMs + turnstileMs + parseMs + 45000;
  const script = buildParseScript(link, opts);
  const r = await runEgoScript(exe, script, budget);
  const payload = pickMarker(r.out, r.err, MARKER);
  if (!payload) {
    const tail = String((r.err || r.out) || '').replace(/\s+/g, ' ').slice(-240);
    return { ok: false, stage: 'ego', error: 'ego 无有效输出' + (tail ? '（' + tail + '）' : '') };
  }
  if (payload.fatal) return { ok: false, stage: 'ego', error: 'ego 异常：' + String(payload.fatal).slice(0, 200) };
  if (!payload.ready) {
    if (payload.stage === 'challenge') return { ok: false, stage: 'challenge', error: '站点被 Cloudflare 拦（挑战页），稍后重试' };
    return { ok: false, stage: 'timeout', error: '首页输入框没挂载' + (payload.gotoErr ? '（' + String(payload.gotoErr).slice(0, 120) + '）' : '') };
  }
  const net = Array.isArray(payload.net) ? payload.net : [];
  const hit = net.find((x) => x && x.status > 0) || net[net.length - 1];
  if (!hit) return { ok: false, stage: 'timeout', error: '解析超时（' + Math.round(parseMs / 1000) + 's 内没有 /api/parse 响应）' };
  if (hit.status === 403) return { ok: false, stage: 'challenge', error: '安全验证未通过（Turnstile token 被拒），重试或稍后再试' };
  if (hit.status === 429 || hit.status === 503) return { ok: false, stage: 'timeout', error: '站点限流（HTTP ' + hit.status + '），稍后重试' };
  let json = null;
  try { json = JSON.parse(String(hit.resp || '')); } catch {}
  const norm = normalizeParse(json);
  if (!norm.ok) {
    const hint = String(hit.resp || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    return { ...norm, stage: 'site', error: (norm.error || '解析失败') + (hint ? '（站点返回：' + hint + '）' : ''), status: hit.status };
  }
  const dom = payload.dom || {};
  const author = String(dom.author || '').trim();
  const clean = author && author !== '—' && author !== '·' ? author : '';
  return {
    ...norm,
    author: norm.author || clean,
    turnstileToken: String(payload.token || ''),
    elapsedMs: payload.ms || {}
  };
}

/** 带退避重试的解析：挑战页/超时/限流才重试，站点明确说抓不到就不重试。 */
export async function parseViaEgo(link, opts = {}) {
  const target = String(link || '').trim();
  if (!target) return { ok: false, error: '缺少链接' };
  const tries = Math.max(1, Math.min(3, Number(opts.tries) || DYX_EGO_LIMITS.tries));
  const onLog = typeof opts.log === 'function' ? opts.log : () => {};
  return withLock(async () => {
    let last = null;
    for (let i = 0; i < tries; i++) {
      last = await parseOnce(target, opts);
      if (last && last.ok) return last;
      const retryable = !!last && (last.stage === 'challenge' || last.stage === 'timeout');
      if (!retryable || i === tries - 1) return last;
      const waitMs = Number(opts.retryDelayMs) || DYX_EGO_LIMITS.retryDelayMs;
      onLog('[dyx-ego] 第 ' + (i + 1) + ' 次解析失败（' + String(last.error || '').slice(0, 60) + '），' + Math.round(waitMs / 1000) + 's 后重试');
      await sleep(waitMs);
    }
    return last;
  });
}

/** 站点自己的下载代理端点（前端按钮就是拼这个地址）。 */
export function siteDownloadUrl(sourceLink, kind = 'video') {
  return DYX_SITE + 'api/download?source=' + encodeURIComponent(String(sourceLink || '')) + '&kind=' + encodeURIComponent(kind) + '&download=1';
}

/** 按 provider 给直链配 Referer（只在直链兜底时用）。 */
export function refererForUrl(videoUrl, provider) {
  const p = String(provider || '').toLowerCase();
  const u = String(videoUrl || '');
  if (p === 'bilibili' || /bilivideo|bilibili/i.test(u)) return 'https://www.bilibili.com/';
  if (p === 'douyin' || /douyin|iesdouyin|amemv/i.test(u)) return 'https://www.douyin.com/';
  if (p === 'xiaohongshu' || /xhscdn|xhs\.com/i.test(u)) return 'https://www.xiaohongshu.com/';
  if (p === 'weibo' || /weibo/i.test(u)) return 'https://weibo.com/';
  if (p === 'kuaishou' || /kuaishou/i.test(u)) return 'https://www.kuaishou.com/';
  return '';
}

/** 流式下载（站点端点 / 直链都走这里）。超限中断、非 2xx 自动补 Range 重试。 */
export async function downloadToFile(url, opts = {}) {
  const dir = String(opts.dir || '').trim();
  const target = String(url || '').trim();
  if (!dir) return { ok: false, error: '缺少下载目录' };
  if (!target) return { ok: false, error: '缺少下载地址' };
  fs.mkdirSync(dir, { recursive: true });
  const maxBytes = Number(opts.maxBytes) || DYX_EGO_LIMITS.maxBytes;
  const timeoutMs = Number(opts.downloadMs) || DYX_EGO_LIMITS.downloadMs;
  const referer = String(opts.referer || '');
  const ext = (() => {
    try {
      const m = /\.(mp4|m4v|mov|webm|mkv|flv|m3u8)$/i.exec(new URL(target).pathname);
      return m ? '.' + m[1].toLowerCase() : '.mp4';
    } catch { return '.mp4'; }
  })();
  const file = path.join(dir, 'dyx-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + ext);
  const ac = new AbortController();
  const timer = setTimeout(() => { try { ac.abort(); } catch {} }, timeoutMs);
  try {
    const headers = { 'user-agent': UA, accept: '*/*' };
    if (referer) { headers.referer = referer; headers.origin = referer.replace(/\/$/, ''); }
    let res = await fetch(target, { headers, signal: ac.signal, redirect: 'follow' });
    if (!res.ok) {
      try { await res.body?.cancel(); } catch {}
      res = await fetch(target, { headers: { ...headers, range: 'bytes=0-' }, signal: ac.signal, redirect: 'follow' });
    }
    if (!res.ok) return { ok: false, error: '返回 HTTP ' + res.status };
    const total = Number(res.headers.get('content-length') || 0);
    if (total > maxBytes) return { ok: false, error: '文件 ' + (total / 1048576).toFixed(0) + 'MB，超过上限' };
    if (!res.body) return { ok: false, error: '响应没有正文' };
    let written = 0;
    const counter = new TransformStream({
      transform(chunk, ctrl) {
        written += chunk.length;
        if (written > maxBytes) { try { ac.abort(); } catch {} ctrl.error(new Error('超过体积上限')); return; }
        ctrl.enqueue(chunk);
      }
    });
    await pipeline(Readable.fromWeb(res.body.pipeThrough(counter)), fs.createWriteStream(file));
    const bytes = fs.existsSync(file) ? fs.statSync(file).size : 0;
    if (!bytes || bytes < 1024) { try { fs.unlinkSync(file); } catch {} return { ok: false, error: '下载完成但文件异常（' + bytes + 'B）' }; }
    return { ok: true, file, bytes, contentType: String(res.headers.get('content-type') || '') };
  } catch (error) {
    try { fs.unlinkSync(file); } catch {}
    return { ok: false, error: '下载失败：' + String((error && error.message) || error).slice(0, 160) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 浏览器内下载兜底：让 ego 页面自己 fetch 站点端点（带站点 cookie），直接 saveAs 落盘。
 * 正常用不到；只有站点对 Node 侧裸请求加了 cookie/指纹校验时才需要。
 */
export async function downloadInEgo(url, opts = {}) {
  const outFile = String(opts.file || '').trim();
  if (!outFile) return { ok: false, error: '缺少落盘路径' };
  const exe = String(opts.egoExe || '').trim() || findEgoExe();
  if (!exe) return { ok: false, error: '找不到 ego-browser.exe' };
  const timeoutMs = Number(opts.downloadMs) || DYX_EGO_LIMITS.downloadMs;
  const script = [
    'try {',
    '  const task = await taskSpace("dyx-dl-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7));',
    '  const page = task.page("p1");',
    '  let gotoErr = "";',
    '  try { await page.goto(' + JSON.stringify(DYX_SITE) + ', { timeout: ' + (Number(opts.gotoMs) || DYX_EGO_LIMITS.gotoMs) + ' }); } catch (e) { gotoErr = String((e && e.message) || e); }',
    '  await page.waitForTimeout(2500);',
    '  let r = null, err = "";',
    '  try {',
    '    const res = await page.fetch(' + JSON.stringify(String(url)) + ', { saveAs: ' + JSON.stringify(outFile) + ', timeout: ' + timeoutMs + ' });',
    '    r = { ok: res.ok, status: res.status, ct: (res.headers || {})["content-type"] || "" };',
    '  } catch (e) { err = String((e && e.message) || e); }',
    '  console.log(' + JSON.stringify(MARKER) + ' + JSON.stringify({ gotoErr, r, err }));',
    '  await task.finish({ keep: [] });',
    '} catch (e) { console.log(' + JSON.stringify(MARKER) + ' + JSON.stringify({ fatal: String((e && e.message) || e) })); }'
  ].join('\n');
  const run = await runEgoScript(exe, script, timeoutMs + 90000);
  const payload = pickMarker(run.out, run.err, MARKER);
  if (!payload) return { ok: false, error: 'ego 无有效输出' };
  if (payload.fatal) return { ok: false, error: 'ego 异常：' + String(payload.fatal).slice(0, 200) };
  if (payload.err || !payload.r || !payload.r.ok) return { ok: false, error: '页面下载失败：' + String((payload.err || (payload.r && payload.r.status)) || '').slice(0, 160) };
  let bytes = 0;
  try { bytes = fs.statSync(outFile).size; } catch {}
  if (!bytes || bytes < 1024) return { ok: false, error: '页面下载完成但文件异常（' + bytes + 'B）' };
  return { ok: true, file: outFile, bytes, contentType: String(payload.r.ct || '') };
}

/**
 * 完整流程：ego 解析拿元数据 → Node fetch 走站点代理端点下载 → 直链兜底 → 页面内下载兜底。
 * @returns {Promise<{ok:boolean, file?:string, bytes?:number, title?:string, author?:string, provider?:string, source?:string, error?:string}>}
 */
export async function fetchVideoViaEgo(link, opts = {}) {
  const target = String(link || '').trim();
  if (!target) return { ok: false, error: '缺少链接' };
  const outDir = String(opts.dir || '').trim();
  if (!outDir) return { ok: false, error: '缺少下载目录' };
  const onLog = typeof opts.log === 'function' ? opts.log : () => {};
  const meta = await parseViaEgo(target, opts);
  if (!meta.ok) return meta;
  onLog('[dyx-ego] 解析成功：' + String(meta.title || '').slice(0, 40) + '｜作者：' + (meta.author || '未知'));

  const dl = await downloadToFile(siteDownloadUrl(target), { dir: outDir, maxBytes: opts.maxBytes, downloadMs: opts.downloadMs });
  if (dl.ok) return { ok: true, file: dl.file, bytes: dl.bytes, title: meta.title, author: meta.author, provider: meta.provider, source: 'site' };
  onLog('[dyx-ego] 站点端点下载失败：' + dl.error + '，改用直链兜底');

  const direct = meta.videoUrl || meta.altUrl;
  if (direct) {
    const fb = await downloadToFile(direct, { dir: outDir, referer: refererForUrl(direct, meta.provider), maxBytes: opts.maxBytes, downloadMs: opts.downloadMs });
    if (fb.ok) return { ok: true, file: fb.file, bytes: fb.bytes, title: meta.title, author: meta.author, provider: meta.provider, source: 'direct' };
    onLog('[dyx-ego] 直链下载失败：' + fb.error + '，改用浏览器内下载');
  }

  const inEgo = await downloadInEgo(siteDownloadUrl(target), { file: path.join(outDir, 'dyx-ego-' + Date.now() + '.mp4'), egoExe: opts.egoExe, gotoMs: opts.gotoMs, downloadMs: opts.downloadMs });
  if (inEgo.ok) return { ok: true, file: inEgo.file, bytes: inEgo.bytes, title: meta.title, author: meta.author, provider: meta.provider, source: 'ego' };
  return { ok: false, error: inEgo.error || dl.error, title: meta.title, author: meta.author, provider: meta.provider };
}

export { findEgoExe };

/**
 * 交给外部下载器（IDM / aria2 / curl / 迅雷）的任务：纯 HTTP GET，不需要浏览器、不需要 cookie。
 * 实测：GET /api/download?source=<分享链接>&kind=video&download=1 → 200 video/mp4，带 content-disposition。
 */
export function buildDownloadTask(link, opts = {}) {
  const target = String(link || '').trim();
  if (!target) return { ok: false, error: '缺少链接' };
  const kind = String(opts.kind || 'video');
  return {
    ok: true,
    url: siteDownloadUrl(target, kind),
    method: 'GET',
    referer: DYX_SITE,
    suggestedName: 'dyx-' + Date.now() + (kind === 'video' ? '.mp4' : '.zip'),
    aria2: 'aria2c -x 8 -o out.mp4 "' + siteDownloadUrl(target, kind) + '"',
    idm: '把 url 粘进 IDM 的「添加 URL」，或直接浏览器打开该地址'
  };
}

// CLI：node src/dyx-video-ego.js <分享链接> [输出目录]
//   只给链接 → 只解析，打印元数据 + 可交给 IDM 的直连地址（不下载）
//   给目录   → 解析 + 下载，打印落盘路径
const invokedDirectly = (() => {
  try {
    const a = String(process.argv[1] || '').replace(/\\/g, '/');
    return /\/dyx-video-ego\.js$/.test(a);
  } catch { return false; }
})();

if (invokedDirectly) {
  const link = String(process.argv[2] || '').trim();
  const dir = String(process.argv[3] || '').trim();
  if (!link) {
    console.error('用法: node src/dyx-video-ego.js <分享链接> [输出目录]');
    process.exitCode = 2;
  } else if (!dir) {
    const meta = await parseViaEgo(link, { log: (m) => console.error(m) });
    console.log(JSON.stringify({ ...meta, download: buildDownloadTask(link) }, null, 2));
    if (!meta.ok) process.exitCode = 1;
  } else {
    const r = await fetchVideoViaEgo(link, { dir, log: (m) => console.error(m) });
    console.log(JSON.stringify(r, null, 2));
    if (!r.ok) process.exitCode = 1;
  }
}
