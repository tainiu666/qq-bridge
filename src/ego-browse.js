// ego(lite) 浏览后端适配：把一次「打开页面→取内容」交给 ego-browser 的 Node 运行时。
// 返回结构对齐 web-browse.browseWithCookies：{ ok, url, title, text, apis, cards, shots, note }
// 其中 cards=[{text,href}] 会被 bridge 的 qq_browse 端点转成条目；shots=base64 截图数组。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { humanLevel } from './human-drive.js';
import { validateBrowserNavigation, validateBrowserRequest } from './web-request-guard.js';

import { findEgoExe } from './ego-executable.js';

export { findEgoExe };

export async function handleEgoRequestEvent(page, event, requestValidator = validateBrowserRequest) {
  if (event?.method !== 'Fetch.requestPaused') return 'ignored';
  const params = event.params || {};
  const url = String(params.request?.url || '');
  try {
    if (params.resourceType === 'Document') {
      const parsed = new URL(url);
      if (parsed.href !== 'about:blank' && !['http:', 'https:'].includes(parsed.protocol)) {
        throw new Error('浏览器导航仅允许 HTTP(S)');
      }
    }
    await requestValidator(url);
    await page.cdp('Fetch.continueRequest', { requestId: params.requestId });
    return 'continued';
  } catch {
    const blockedNavigation = params.resourceType === 'Document';
    await page.cdp('Fetch.failRequest', {
      requestId: params.requestId,
      errorReason: 'BlockedByClient',
    }).catch(() => {});
    return blockedNavigation ? 'blocked-navigation' : 'blocked';
  }
}

export function egoBrowserScriptPaths(links = []) {
  return (Array.isArray(links) ? links : []).map((link) => {
    const pathname = String(link?.url || '').split(/[?#]/, 1)[0];
    return { pathname, type: String(link?.type || '') };
  }).filter((item) => item.pathname && /^(?:\.m?js|\.cjs|\.css|\.png|\.jpe?g|\.webp|\.svg|\.woff2?)$/i.test(pathnameExtension(item.pathname)));
}

function pathnameExtension(pathname) {
  const dot = String(pathname).lastIndexOf('.');
  return dot >= 0 ? pathname.slice(dot).toLowerCase() : '';
}

export function egoPopupPolicy(event) {
  return event === 'popup' ? 'block' : 'allow-download-only';
}

function requestGuardLines(requestGuardModuleUrl) {
  return [
    '  const { validateBrowserNavigation, validateBrowserRequest } = await import(' + JSON.stringify(requestGuardModuleUrl) + ');',
    '  const handleRequestEvent = ' + handleEgoRequestEvent.toString() + ';',
    '  guardActive = true;',
    '  guardLoop = (async () => {',
    '    while (guardActive) {',
    '      const events = await page.events();',
    '      for (const event of Array.isArray(events) ? events : []) {',
    '        const outcome = await handleRequestEvent(page, event, validateBrowserRequest);',
    '        if (outcome === "blocked-navigation") blockedNavigations += 1;',
    '      }',
    '      if (guardActive) await page.waitForTimeout(20);',
    '    }',
    '  })().catch(() => { if (guardActive) blockedNavigations += 1; guardActive = false; });',
  ];
}

function runEgo(exe, script, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(exe, ['nodejs'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { resolve({ ok: false, out: '', err: '启动 ego-browser 失败：' + (e && e.message ? e.message : e) }); return; }
    let out = '', err = '', settled = false;
    const finish = (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => { try { child.kill(); } catch (e) {} finish({ ok: false, out, err: 'ego 超时' }); }, timeoutMs);
    child.stdout.on('data', (c) => { out += c; if (out.length > 2000000) out = out.slice(-2000000); });
    child.stderr.on('data', (c) => { err += c; if (err.length > 200000) err = err.slice(-200000); });
    child.on('error', (e) => finish({ ok: false, out, err: String(e && e.message ? e.message : e) }));
    child.on('close', (code) => finish({ ok: code === 0, out, err, code }));
    try { child.stdin.write(script); child.stdin.end(); } catch (e) {}
  });
}

// —— 拟人层（2026-11-21）：同站最小间隔 + 随机停顿/滚动/鼠标轨迹，降低"机器刷页"特征 ——
const humanState = new Map();
const humanSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rndInt = (a, b) => a + Math.floor(Math.random() * (b - a + 1));

export async function browseViaEgo(url, opts) {
  opts = opts || {};
  const target = String(url || '').trim();
  if (!target) return { ok: false, error: '缺少 url', apis: [], shots: [] };
  try { await validateBrowserNavigation(target); }
  catch (error) { return { ok: false, error: '浏览器地址被拒绝：' + error.message, apis: [], shots: [] }; }
  const exe = findEgoExe();
  if (!exe) return { ok: false, error: '找不到 ego-browser.exe（ego lite 未安装或路径变了）', apis: [], shots: [] };
  const timeoutMs = Math.max(15000, Math.min(180000, Number(opts.timeoutMs) || 60000));
  const human = String(process.env.QQB_HUMAN ?? '1') !== '0';
  const humanLevelNum = human ? humanLevel() : 0;
  let host = '';
  try { host = new URL(target).hostname.toLowerCase(); } catch (e) {}
  if (human && host) {
    const isX = /(^|\.)x\.com$|twitter\.com$/.test(host);
    const gapMs = isX ? 9000 : 3000;
    const last = humanState.get(host) || 0;
    const wait = gapMs - (Date.now() - last);
    if (wait > 0 && wait < 60000) await humanSleep(wait);
    humanState.set(host, Date.now());
  }
  const steps = human ? rndInt(2, 4) : 2;
  const humanModuleUrl = new URL('./human-drive.js', import.meta.url).href;
  const requestGuardModuleUrl = new URL('./web-request-guard.js', import.meta.url).href;
  const shotPath = path.join(os.tmpdir(), 'ego-shot-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7) + '.jpg');
  const marker = '__EGO_RESULT__';
  const script = [
    'let task = null, page = null, guardActive = false, guardLoop = Promise.resolve(), blockedNavigations = 0;',
    'try {',
    '  task = await taskSpace("qqbrowse-" + Date.now() + "-" + Math.random().toString(36).slice(2,7));',
    '  page = task.page("p1");',
    '  const popupWait = page.waitForEvent("popup").then(async (popup) => { try { await popup.close(); } catch (e) {} }).catch(() => {});',
    ...requestGuardLines(requestGuardModuleUrl),
    '  await page.cdp("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });',
    '  const H = await import(' + JSON.stringify(humanModuleUrl) + ');',
    '  try { await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: H.STEALTH_SOURCE }); } catch (e) {}',
    '  let gotoErr = "";',
    '  try { await page.goto(' + JSON.stringify(target) + ', { timeout: ' + timeoutMs + ' }); } catch (e) { gotoErr = e && e.message ? e.message : String(e); }',
    '  try { await validateBrowserNavigation(page.url()); } catch (e) { gotoErr = "浏览导航被安全策略阻止"; }',
    '  const drv = H.egoDriver(page);',
    '  try { const vp = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })); if (vp && vp.width) drv.viewport = vp; } catch (e) {}',
    '  let humanStats = null;',
    '  try { humanStats = await H.humanizePage(drv, { level: ' + humanLevelNum + ', screens: ' + steps + ', detail: ' + (humanLevelNum >= 2) + ' }); } catch (e) {}',
    '  let data = null;',
    '  try {',
    '    data = await page.evaluate(() => {',
    '      const bodyText = (() => {',
    '        const t = document.body ? document.body.innerText : "";',
    '        let full = "";',
    '        try {',
    '          const clone = document.body.cloneNode(true);',
    '          clone.querySelectorAll("script,style,noscript,template,svg,canvas").forEach(n => { try { n.remove(); } catch (e) {} });',
    '          clone.querySelectorAll("div,section,article,li,p,br,h1,h2,h3,h4,tr").forEach(n => { try { n.appendChild(document.createTextNode("\\n")); } catch (e) {} });',
    '          full = (clone.textContent || "").replace(/[ \\t]{2,}/g, " ").replace(/\\n{2,}/g, "\\n").trim();',
    '        } catch (e) {}',
    '        if (!t) return full;',
    '        if (full.length > t.length * 5 && t.length < 4000) return full;',
    '        return t;',
    '      })();',
    '      const anchors = Array.from(document.querySelectorAll("a[href]")).map(a => ({ text: (a.innerText || a.textContent || "").trim().slice(0, 90), href: a.href })).filter(x => x.text && x.href && x.text.length >= 2);',
    '      const seen = {}; const cards = [];',
    '      for (const a of anchors) { if (seen[a.href]) continue; seen[a.href] = 1; cards.push(a); if (cards.length >= 60) break; }',
    '      const imgs = Array.from(document.images || []).map(i => i.src).filter(Boolean).slice(0, 40);',
    '      return { title: document.title, href: location.href, text: bodyText.slice(0, 14000), cards, imgs };',
    '    });',
    '  } catch (e) { data = { evalErr: e && e.message ? e.message : String(e) }; }',
    '  let extraText = "";',
    '  try {',
    '    extraText = await page.evaluate(() => {',
    '      const t = document.body ? document.body.innerText : "";',
    '      const seen = []; const parts = [];',
    '      const nodes = document.querySelectorAll("section,article,li,[class*=note],[class*=card],[class*=feed]");',
    '      for (const el of nodes) {',
    '        const s = String(el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();',
    '        if (!s || s.length < 8) continue;',
    '        const key = s.slice(0, 40);',
    '        if (t.indexOf(key) >= 0 || seen.indexOf(key) >= 0) continue;',
    '        seen.push(key); parts.push(s);',
    '        if (parts.length >= 40) break;',
    '      }',
    '      return parts.join("\\n");',
    '    });',
    '  } catch (e) {}',
    '  if (extraText) data.text = String(data.text || "") + "\\n\\n[补充文本]\\n" + extraText;',
    '  let shotOk = false;',
    '  try { await page.screenshot({ path: ' + JSON.stringify(shotPath) + ' }); shotOk = true; } catch (e) {}',
    '  guardActive = false;',
    '  await guardLoop.catch(() => {});',
    '  console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ gotoErr, data, shotOk, blockedNavigations, spaceId: task.spaceId, humanStats }));',
    '  await task.finish({ keep: [] });',
    '} catch (e) {',
    '  guardActive = false;',
    '  await guardLoop.catch(() => {});',
    '  try { await task?.finish({ keep: [] }); } catch (cleanupError) {}',
    '  console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ fatal: e && e.message ? e.message : String(e) }));',
    '}',
  ].join('\n');

  const r = await runEgo(exe, script, timeoutMs + 25000);
  const removeShot = () => { try { fs.unlinkSync(shotPath); } catch {} };
  const combined = (String(r.out || '') + '\n' + String(r.err || '')) + '\n' + String(r.err || '');
  const line = combined.split('\n').reverse().find((l) => l.indexOf(marker) >= 0);
  if (!line) { removeShot(); return { ok: false, error: 'ego 无输出（' + String((r.err || r.out) || '').slice(-200) + '）', apis: [], shots: [] }; }
  let payload = null;
  try { payload = JSON.parse(line.slice(line.indexOf(marker) + marker.length)); } catch (e) { removeShot(); return { ok: false, error: 'ego 输出解析失败', apis: [], shots: [] }; }
  if (payload.fatal) { removeShot(); return { ok: false, error: 'ego 异常：' + String(payload.fatal).slice(0, 200), apis: [], shots: [] }; }
  if (payload.blockedNavigations > 0 || payload.gotoErr === '浏览导航被安全策略阻止') {
    removeShot();
    return { ok: false, error: 'ego 的导航或重定向目标被安全策略阻止', apis: [], shots: [] };
  }
  const d = payload.data || {};
  if (!d.title && !d.text && !(d.cards && d.cards.length)) {
    removeShot();
    return { ok: false, error: 'ego 页面没取到内容' + (payload.gotoErr ? '（' + String(payload.gotoErr).slice(0, 120) + '）' : ''), apis: [], shots: [] };
  }
  const shots = [];
  try { if (payload.shotOk && fs.existsSync(shotPath)) shots.push(fs.readFileSync(shotPath).toString('base64')); } catch (e) {}
  removeShot();
  const baseCards = Array.isArray(d.cards) ? d.cards.slice() : [];
  const imgs = Array.isArray(d.imgs) ? d.imgs : [];
  const imgCards = [];
  for (const src of imgs) {
    if (!src || String(src).indexOf('http') !== 0) continue;
    const low = String(src).toLowerCase();
    if (low.indexOf('pbs.twimg.com/profile_images') >= 0) continue;
    if (!(low.indexOf('pbs.twimg.com') >= 0 || low.indexOf('.jpg') >= 0 || low.indexOf('.jpeg') >= 0 || low.indexOf('.png') >= 0 || low.indexOf('.webp') >= 0 || low.indexOf('/media/') >= 0)) continue;
    let href = String(src);
    if (low.indexOf('pbs.twimg.com') >= 0) {
      const i = href.indexOf('name=');
      if (i >= 0) href = href.slice(0, i) + 'name=orig';
      else href = href + (href.indexOf('?') >= 0 ? '&' : '?') + 'name=orig';
    }
    imgCards.push({ text: 'IMG ' + String(src).split('/').pop().split('?')[0].slice(0, 48), href: href });
    if (imgCards.length >= 24) break;
  }
  const cards = baseCards.concat(imgCards);
  let text = String(d.text || '');
  if (imgCards.length) text += '\n\n[图片直链]\n' + imgCards.map((c) => c.href).join('\n');
  const head = String(text).slice(0, 4000);
  const wallStrong = /扫码登录|请先登录|安全验证|滑动验证|访问过于频繁|访问异常|登录后查看|登录后可见/.test(head);
  const wallHit = wallStrong || (String(text).length < 2500 && /登录/.test(head));
  return {
    ok: true,
    backend: 'ego',
    wall: wallHit,
    url: String(d.href || target),
    title: String(d.title || ''),
    text: text,
    apis: [],
    cards: cards,
    images: imgs,
    shots,
    stats: payload.humanStats || null,
    note: 'ego 后端'
  };
}

// 直接从页面 <video> 的 currentSrc 取可下载的直链（抖音等，免开原生 Chrome）。
export async function getVideoDirect(url, opts) {
  opts = opts || {};
  const target = String(url || '').trim();
  if (!target) return { ok: false, error: '缺少 url' };
  try { await validateBrowserNavigation(target); }
  catch (error) { return { ok: false, error: '浏览器地址被拒绝：' + error.message }; }
  const exe = findEgoExe();
  if (!exe) return { ok: false, error: '找不到 ego-browser.exe' };
  const timeoutMs = Math.max(15000, Math.min(150000, Number(opts.timeoutMs) || 60000));
  const requestGuardModuleUrl = new URL('./web-request-guard.js', import.meta.url).href;
  const marker = '__EGO_VID__';
  const script = [
    'let task = null, page = null, guardActive = false, guardLoop = Promise.resolve(), blockedNavigations = 0;',
    'try {',
    '  task = await taskSpace("qqvid-" + Date.now() + "-" + Math.random().toString(36).slice(2,7));',
    '  page = task.page("p1");',
    '  const popupWait = page.waitForEvent("popup").then(async (popup) => { try { await popup.close(); } catch (e) {} }).catch(() => {});',
    ...requestGuardLines(requestGuardModuleUrl),
    '  await page.cdp("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });',
    '  let ge=""; try { await page.goto(' + JSON.stringify(target) + ', { timeout: ' + timeoutMs + ' }); } catch(e){ ge=e&&e.message?e.message:String(e); }',
    '  try { await page.waitForTimeout(2600); } catch(e){}',
    '  try { await validateBrowserNavigation(page.url()); } catch (e) { ge = "浏览导航被安全策略阻止"; }',
    '  const info = await page.evaluate((targetId) => {',
    '    const vs = Array.from(document.querySelectorAll("video"));',
    '    let src = "";',
    '    let awemeId = "";',
    '    for (const v of vs) {',
    '      const id = v.closest("[data-aweme-id]")?.getAttribute("data-aweme-id") || /^\\/video\\/(\\d+)(?:[/?#]|$)/.exec(v.closest("a[href]")?.getAttribute("href") || "")?.[1] || "";',
    '      if (targetId && id !== targetId) continue;',
    '      const s = String(v.currentSrc || v.src || "");',
    '      if (s && !s.startsWith("blob:")) { src = s; awemeId = id; break; }',
    '    }',
    '    return { src, awemeId, title: document.title, url: location.href };',
    '  }, ' + JSON.stringify(String(opts.awemeId || '')) + ');',
    '  guardActive = false;',
    '  await guardLoop.catch(() => {});',
    '  console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ ge, info, blockedNavigations, spaceId: task.spaceId }));',
    '  await task.finish({ keep: [] });',
    '} catch(e){ guardActive = false; await guardLoop.catch(() => {}); try { await task?.finish({ keep: [] }); } catch (cleanupError) {} console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ fatal: e&&e.message?e.message:String(e) })); }',
  ].join('\n');
  const r = await runEgo(exe, script, timeoutMs + 25000);
  const line = (String(r.out || '') + '\n' + String(r.err || '')).split('\n').reverse().find((l) => l.indexOf(marker) >= 0);
  if (!line) return { ok: false, error: 'ego 无输出（' + String(r.err || '').slice(-240) + '）' };
  let p = null; try { p = JSON.parse(line.slice(line.indexOf(marker) + marker.length)); } catch(e){ return { ok: false, error: 'ego 输出解析失败' }; }
  if (p.fatal) return { ok: false, error: String(p.fatal).slice(0, 200) };
  if (p.blockedNavigations > 0 || p.ge === '浏览导航被安全策略阻止') return { ok: false, error: 'ego 的导航或重定向目标被安全策略阻止' };
  const info = p.info || {};
  if (!info.src) return { ok: false, error: '页面没找到 <video> 直链' + (p.ge ? '（' + String(p.ge).slice(0, 100) + '）' : '') };
  return { ok: true, src: info.src, awemeId: String(info.awemeId || ''), title: String(info.title || ''), url: String(info.url || target) };
}
