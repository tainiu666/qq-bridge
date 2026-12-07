// X（推特）ego(lite) 真浏览器版（2026-11-19 新增，独立文件，绝不改 x-api.js）
//
// 只迁「必须靠真浏览器」的三条腿（纯 HTTP 的 typeahead / syndication 不在这里重复造）：
//   1) getXCookiesEgo  —— page.cdp('Network.getAllCookies') 读 x.com/twitter.com 域 cookie
//   2) xSearchUsersEgo —— https://x.com/search?q=<q>&f=user 抽 [data-testid="UserCell"]
//   3) xUserMediaEgo   —— https://x.com/<handle>/media 抽 pbs.twimg.com 图
//
// 驱动方式与 src/reverse-engines-ego.js / src/ego-browse.js 一致：
// 把一段 ESM 脚本写进 ego-browser 的 stdin，结尾 await task.finish({keep:[]})；
// ego 的 console.log 有时走 stderr，解析要把 stdout/stderr 合并后再找 marker。
import { spawn } from 'node:child_process';

import { findEgoExe } from './ego-executable.js';

export { findEgoExe };

// 脚本走 stdin，stdout/stderr 两路都收（ego 的 console.log 有时落到 stderr）。
function runEgo(exe, script, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(exe, ['nodejs'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { resolve({ ok: false, out: '', err: '启动 ego-browser 失败：' + (e && e.message ? e.message : e) }); return; }
    let out = ''; let err = ''; let settled = false;
    const finish = (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* */ } finish({ ok: false, out, err: 'ego 超时' }); }, timeoutMs);
    child.stdout.on('data', (c) => { out += c; if (out.length > 6000000) out = out.slice(-6000000); });
    child.stderr.on('data', (c) => { err += c; if (err.length > 8000000) err = err.slice(-8000000); });
    child.on('error', (e) => finish({ ok: false, out, err: String(e && e.message ? e.message : e) }));
    child.on('close', (code) => finish({ ok: code === 0, out, err, code }));
    try { child.stdin.write(script); child.stdin.end(); } catch { /* */ }
  });
}

function parseMarker(r, marker) {
  const combined = String(r.out || '') + '\n' + String(r.err || '');
  const line = combined.split('\n').reverse().find((l) => l.indexOf(marker) >= 0);
  if (!line) return null;
  try { return JSON.parse(line.slice(line.indexOf(marker) + marker.length)); } catch { return null; }
}

function unesc(s) {
  return String(s ?? '').replace(/&quot;/g, '"').replace(/&#34;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ');
}
function stripTags(s) {
  return unesc(String(s ?? '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}
function uniqBy(arr, keyFn) {
  const seen = new Set(); const out = [];
  for (const x of arr) { const k = keyFn(x); if (!k || seen.has(k)) continue; seen.add(k); out.push(x); }
  return out;
}
function toOrig(mediaUrl) {
  const base = String(mediaUrl || '').split('?')[0];
  if (!base) return '';
  const fmt = /\.png$/i.test(base) ? 'png' : 'jpg';
  return base + '?format=' + fmt + '&name=orig';
}

// ── 页面内抽取函数（用 String(fn) 原样塞进 ego 脚本，正则不会被模板串吃掉）──
function extractUserCellsInPage() {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const out = [];
  const cells = Array.from(document.querySelectorAll('[data-testid="UserCell"]'));
  for (const cell of cells) {
    let handle = '';
    for (const a of Array.from(cell.querySelectorAll('a[href]'))) {
      const href = a.getAttribute('href') || '';
      const m = /^\/([A-Za-z0-9_]{1,15})$/.exec(href);
      if (m) { handle = m[1]; break; }
    }
    const all = norm(cell.innerText || cell.textContent || '');
    if (!handle) {
      const m = /@([A-Za-z0-9_]{1,15})/.exec(all);
      if (m) handle = m[1];
    }
    if (!handle) continue;
    // 2026-11-19 实测：X 的 UserCell 已经没有 User-Name / UserDescription 这两个 testid，
    // 只能按 innerText 行拆：第 1 行昵称，第 2 行 @handle，之后是「关注」按钮文字 + 简介。
    const lines = String(cell.innerText || '').split('\n').map((s) => norm(s)).filter(Boolean);
    let name = '';
    for (const ln of lines) {
      if (ln === '@' + handle) continue;
      if (/^(关注|正在关注|Following|Follow|Follows you|回关)$/.test(ln)) continue;
      if (/^(由\s*Grok\s*翻译|Translated from)/i.test(ln)) continue;
      name = ln;
      break;
    }
    const handleIdx = lines.findIndex((ln) => ln === '@' + handle);
    const tail = handleIdx >= 0 ? lines.slice(handleIdx + 1) : lines.slice(1);
    const bioLines = [];
    for (const ln of tail) {
      if (/^(关注|正在关注|Following|Follow|Follows you|回关)$/.test(ln)) continue;
      if (/^(由\s*Grok\s*翻译|Translated from)/i.test(ln)) continue;
      bioLines.push(ln);
    }
    const bio = bioLines.join(' ').slice(0, 200);
    let followers = 0;
    const fm = /([0-9][0-9.,]*\s*[KMB]?)\s*(?:Followers?|关注者|位关注者)/i.exec(all);
    if (fm) {
      const raw = fm[1].replace(/,/g, '').trim();
      const unit = /([KMB])$/i.exec(raw);
      let n = parseFloat(raw) || 0;
      if (unit) {
        const u = unit[1].toUpperCase();
        n *= (u === 'K' ? 1e3 : u === 'M' ? 1e6 : 1e9);
      }
      followers = Math.round(n) || 0;
    }
    const verified = Boolean(cell.querySelector('[data-testid="icon-verified"], svg[aria-label*="erified"], [aria-label*="erified"]'));
    out.push({ handle, name, bio, followers, verified, url: 'https://x.com/' + handle });
  }
  return out;
}

function extractMediaInPage() {
  const decode = (s) => String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x2F;/g, '/').replace(/&#47;/g, '/');
  const seen = new Set();
  const out = [];
  const add = (raw) => {
    let u = decode(String(raw || '').trim());
    if (!u) return;
    const m = /https?:\/\/pbs\.twimg\.com\/[^\s"'<>\\]+/i.exec(u);
    if (!m) return;
    u = m[0].replace(/[,)]+$/, '');
    // 2026-11-19 实测：/media 网格的图挂在 background-image 上，路径除了 /media/ 还有
    // ext_tw_video_thumb（视频封面）、amplify_video_thumb、tweet_video_thumb，都得认。
    if (!/\/(media|ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\//i.test(u)) return;
    if (/\/profile_images\//i.test(u) || /\/profile_banners\//i.test(u)) return;
    if (/[?&]name=orig\b/i.test(u)) return;
    const key = u.split('?')[0];
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(u);
  };
  for (const img of Array.from(document.querySelectorAll('img'))) {
    add(img.getAttribute('src') || img.currentSrc || '');
    add(img.getAttribute('srcset') || '');
  }
  for (const el of Array.from(document.querySelectorAll('[style*="background-image"]'))) {
    add(el.getAttribute('style') || '');
  }
  const html = document.documentElement ? document.documentElement.innerHTML : '';
  const re = /https?:\/\/pbs\.twimg\.com\/[^\s"'<>\\]+/gi;
  let hit;
  let guard = 0;
  while ((hit = re.exec(html)) && guard < 5000) { guard += 1; add(hit[0]); }
  return out;
}

// ── 1) cookie：CDP Network.getAllCookies ─────────────────────────────────────
let cookieCache = { at: 0, authToken: '', ct0: '', cookieHeader: '', error: '' };
const COOKIE_TTL = 30 * 60 * 1000;

/**
 * ego 版 getXCookies：打开 x.com/home → page.cdp('Network.getAllCookies') → 过滤域。
 * 返回与 x-api.js 的 getXCookies 对齐：{ at, authToken, ct0, cookieHeader, error }（多一个 via）
 */
export async function getXCookiesEgo(opts = {}) {
  if (!opts.force && cookieCache.authToken && Date.now() - cookieCache.at < COOKIE_TTL) return cookieCache;
  const exe = findEgoExe();
  if (!exe) {
    cookieCache = { at: Date.now(), authToken: '', ct0: '', cookieHeader: '', error: '找不到 ego-browser.exe', via: 'ego' };
    return cookieCache;
  }
  const timeoutMs = Math.max(20000, Math.min(120000, Number(opts.timeoutMs) || 60000));
  const marker = '__XCOOKIE__';
  const script = [
    'try {',
    '  const task = await taskSpace("xcookie-" + Date.now());',
    '  const page = task.page("p1");',
    '  let ge = "";',
    '  try { await page.goto("https://x.com/home", { timeout: 45000 }); } catch (e) { ge = e && e.message ? e.message : String(e); }',
    '  await page.waitForTimeout(2500);',
    '  let href = ""; try { href = await page.url(); } catch (e) {}',
    '  let cookies = []; let cerr = ""; let total = 0;',
    '  try {',
    '    const c = await page.cdp("Network.getAllCookies", {});',
    '    const all = (c && c.cookies) ? c.cookies : [];',
    '    total = all.length;',
    '    cookies = all.filter((k) => k && k.name && /(^|\\.)x\\.com$|(^|\\.)twitter\\.com$/i.test(String(k.domain || ""))).map((k) => ({ name: k.name, value: k.value, domain: k.domain, path: k.path, httpOnly: k.httpOnly, secure: k.secure }));',
    '  } catch (e) { cerr = e && e.message ? e.message : String(e); }',
    '  console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ ge: ge, href: href, cerr: cerr, total: total, cookies: cookies }));',
    '  await task.finish({ keep: [] });',
    '} catch (e) { console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ fatal: e && e.message ? e.message : String(e) })); }',
  ].join('\n');
  const r = await runEgo(exe, script, timeoutMs + 30000);
  const p = parseMarker(r, marker);
  if (!p) {
    cookieCache = { at: Date.now(), authToken: '', ct0: '', cookieHeader: '', error: 'ego 无输出或解析失败', via: 'ego' };
    return cookieCache;
  }
  if (p.fatal) {
    cookieCache = { at: Date.now(), authToken: '', ct0: '', cookieHeader: '', error: String(p.fatal).slice(0, 160), via: 'ego' };
    return cookieCache;
  }
  const jar = (p.cookies || []).filter((c) => c && c.name && /(^|\.)x\.com$|(^|\.)twitter\.com$/i.test(String(c.domain || '')));
  // 同名 cookie 在两个域各有一份（.x.com / .twitter.com），去重时优先 .x.com
  const picked = new Map();
  for (const c of jar) {
    const name = String(c.name);
    const prev = picked.get(name);
    if (!prev || (/\.x\.com$/i.test(String(c.domain || '')) && !/\.x\.com$/i.test(String(prev.domain || '')))) picked.set(name, c);
  }
  const pick = (name) => (picked.get(name) || {}).value || '';
  const authToken = pick('auth_token');
  const ct0 = pick('ct0');
  const cookieHeader = [...picked.values()]
    .filter((c) => c && c.name && c.value && !/^__utm|^_ga$|^_gid$/.test(String(c.name)))
    .map((c) => c.name + '=' + c.value)
    .join('; ');
  cookieCache = {
    at: Date.now(),
    authToken,
    ct0,
    cookieHeader,
    error: authToken && ct0 ? '' : 'ego 里没有 auth_token/ct0（X 登录态过期了）',
    via: 'ego',
    href: String(p.href || ''),
    cookies: picked.size,
  };
  return cookieCache;
}

// ── 2) 认账号：真浏览器搜索页 ────────────────────────────────────────────────
let usersCache = new Map();
const USERS_TTL = 60 * 1000;

/**
 * ego 版认账号：打开 /search?q=<q>&f=user，抽 UserCell。
 * 返回 { ok, users:[{handle,name,bio,followers,verified,url}], via:'ego', ms, error }
 */
export async function xSearchUsersEgo(query, opts = {}) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, error: 'query 为空', users: [], via: 'ego', ms: 0 };
  const cached = usersCache.get(q.toLowerCase());
  if (!opts.noCache && cached && Date.now() - cached.at < USERS_TTL) return { ...cached.data, cached: true };
  const started = Date.now();
  const exe = findEgoExe();
  if (!exe) return { ok: false, error: '找不到 ego-browser.exe', users: [], via: 'ego', ms: 0 };
  const timeoutMs = Math.max(20000, Math.min(150000, Number(opts.timeoutMs) || 60000));
  const target = 'https://x.com/search?q=' + encodeURIComponent(q) + '&f=user';
  const marker = '__XSEARCH__';
  const scrolls = Math.max(0, Math.min(4, Number(opts.scrolls ?? 1)));
  const script = [
    'try {',
    '  const task = await taskSpace("xsearch-" + Date.now());',
    '  const page = task.page("p1");',
    '  let ge = "";',
    '  try { await page.goto(' + JSON.stringify(target) + ', { timeout: 45000 }); } catch (e) { ge = e && e.message ? e.message : String(e); }',
    '  await page.waitForTimeout(3500);',
    '  try { await page.waitForSelector("[data-testid=\\"UserCell\\"]", { state: "attached", timeout: 15000 }); } catch (e) {}',
    '  for (let i = 0; i < ' + scrolls + '; i += 1) {',
    '    await page.evaluate(() => { window.scrollBy(0, 1400); });',
    '    await page.waitForTimeout(1800);',
    '  }',
    '  const users = await page.evaluate(' + String(extractUserCellsInPage) + ');',
    '  let href = ""; try { href = await page.url(); } catch (e) {}',
    '  console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ ge: ge, href: href, users: users }));',
    '  await task.finish({ keep: [] });',
    '} catch (e) { console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ fatal: e && e.message ? e.message : String(e) })); }',
  ].join('\n');
  const r = await runEgo(exe, script, timeoutMs + 30000);
  const p = parseMarker(r, marker);
  if (!p) return { ok: false, error: 'ego 无输出或解析失败', users: [], via: 'ego', ms: Date.now() - started };
  if (p.fatal) return { ok: false, error: String(p.fatal).slice(0, 200), users: [], via: 'ego', ms: Date.now() - started };
  const users = uniqBy((p.users || []).map((u) => ({
    handle: String(u.handle || ''),
    name: String(u.name || ''),
    bio: stripTags(String(u.bio || '')).slice(0, 200),
    followers: Number(u.followers) || 0,
    verified: Boolean(u.verified),
    url: 'https://x.com/' + String(u.handle || ''),
  })).filter((u) => u.handle), (u) => u.handle.toLowerCase());
  const data = {
    ok: users.length > 0,
    users,
    via: 'ego',
    ms: Date.now() - started,
    href: String(p.href || ''),
    error: users.length ? '' : (p.ge ? '页面打开失败：' + String(p.ge).slice(0, 120) : '搜索页没有 UserCell（可能要重新登录 X）'),
  };
  if (users.length) {
    if (usersCache.size > 60) usersCache.clear();
    usersCache.set(q.toLowerCase(), { at: Date.now(), data });
  }
  return data;
}

// ── 3) 抓某账号的图：真浏览器 /media 页 ─────────────────────────────────────
const mediaCache = new Map();
const MEDIA_TTL = 30 * 60 * 1000;

/**
 * ego 版抓图：打开 /<handle>/media，滚几屏，抽 pbs.twimg.com 的图。
 * 排除 profile_images 与 name=orig 原图变体（同一张图只留一份，默认渲染尺寸）。
 * 返回 { ok, images:[url], via:'ego', ms, error }；opts.orig=true 时额外给 imagesOrig。
 */
export async function xUserMediaEgo(handle, opts = {}) {
  const h = String(handle || '').replace(/^@/, '').trim();
  if (!/^[A-Za-z0-9_]{2,20}$/.test(h)) return { ok: false, error: 'handle 不合法', images: [], via: 'ego', ms: 0 };
  const hit = mediaCache.get(h.toLowerCase());
  if (!opts.noCache && hit && Date.now() - hit.at < MEDIA_TTL) return { ...hit.data, cached: true };
  const started = Date.now();
  const exe = findEgoExe();
  if (!exe) return { ok: false, error: '找不到 ego-browser.exe', images: [], via: 'ego', ms: 0 };
  const timeoutMs = Math.max(20000, Math.min(150000, Number(opts.timeoutMs) || 60000));
  const target = 'https://x.com/' + h + '/media';
  const marker = '__XMEDIA__';
  const scrolls = Math.max(0, Math.min(8, Number(opts.scrolls ?? 3)));
  const script = [
    'try {',
    '  const task = await taskSpace("xmedia-" + Date.now());',
    '  const page = task.page("p1");',
    '  let ge = "";',
    '  try { await page.goto(' + JSON.stringify(target) + ', { timeout: 45000 }); } catch (e) { ge = e && e.message ? e.message : String(e); }',
    '  await page.waitForTimeout(5000);',
    '  try { await page.waitForSelector("[data-testid=\\"tweetPhoto\\"]", { state: "attached", timeout: 12000 }); } catch (e) {}',
    '  for (let i = 0; i < ' + scrolls + '; i += 1) {',
    '    await page.evaluate(() => { window.scrollBy(0, 1600); });',
    '    await page.waitForTimeout(2200);',
    '  }',
    '  await page.evaluate(() => { document.querySelectorAll("[data-testid=\\"tweetPhoto\\"]").forEach((e) => e.scrollIntoView({ block: "center" })); });',
    '  await page.waitForTimeout(3000);',
    '  const images = await page.evaluate(' + String(extractMediaInPage) + ');',
    '  const meta = await page.evaluate(() => { const t = document.querySelector("[data-testid=\\"UserName\\"]"); return { title: document.title, name: t ? String(t.textContent || "").slice(0, 80) : "" }; });',
    '  let href = ""; try { href = await page.url(); } catch (e) {}',
    '  console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ ge: ge, href: href, images: images, meta: meta }));',
    '  await task.finish({ keep: [] });',
    '} catch (e) { console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ fatal: e && e.message ? e.message : String(e) })); }',
  ].join('\n');
  const r = await runEgo(exe, script, timeoutMs + 30000);
  const p = parseMarker(r, marker);
  if (!p) return { ok: false, error: 'ego 无输出或解析失败', images: [], via: 'ego', ms: Date.now() - started };
  if (p.fatal) return { ok: false, error: String(p.fatal).slice(0, 200), images: [], via: 'ego', ms: Date.now() - started };
  const images = uniqBy((p.images || []).map((u) => String(u || '')).filter((u) => /^https?:\/\/pbs\.twimg\.com\/(?:media|ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\//i.test(u) && !/\/profile_images\//i.test(u)), (u) => u.split('?')[0]).slice(0, 60);
  const data = {
    ok: images.length > 0,
    handle: h,
    images,
    via: 'ego',
    ms: Date.now() - started,
    href: String(p.href || ''),
    error: images.length ? '' : (p.ge ? '页面打开失败：' + String(p.ge).slice(0, 120) : 'media 页没有图（可能要重新登录 X，或这个号没有媒体）'),
  };
  if (opts.orig) data.imagesOrig = images.map((u) => toOrig(u));
  if (data.ok) {
    if (mediaCache.size > 40) mediaCache.clear();
    mediaCache.set(h.toLowerCase(), { at: Date.now(), data });
  }
  return data;
}

export default { findEgoExe, getXCookiesEgo, xSearchUsersEgo, xUserMediaEgo };

// ── 自测入口：node src/x-api-ego.js [cookies|search <q>|media <handle>|all] ──
async function main() {
  const which = (process.argv[2] || 'all').toLowerCase();
  const arg = process.argv[3];
  const out = {};
  if (which === 'all' || which === 'cookies') {
    const c = await getXCookiesEgo({ force: true });
    out.cookies = { at: c.at, authTokenLen: String(c.authToken || '').length, ct0Len: String(c.ct0 || '').length, headerLen: String(c.cookieHeader || '').length, error: c.error, cookies: c.cookies, href: c.href };
  }
  if (which === 'all' || which === 'search') {
    const s = await xSearchUsersEgo(arg || 'coser', { noCache: true });
    out.search = { ok: s.ok, count: (s.users || []).length, ms: s.ms, error: s.error, href: s.href, sample: (s.users || []).slice(0, 5) };
  }
  if (which === 'all' || which === 'media') {
    const m = await xUserMediaEgo(arg || 'coser_karina', { noCache: true });
    out.media = { ok: m.ok, count: (m.images || []).length, ms: m.ms, error: m.error, href: m.href, sample: (m.images || []).slice(0, 6) };
  }
  console.log(JSON.stringify(out, null, 2));
}
if (process.argv[1] && /x-api-ego\.js$/.test(process.argv[1].replace(/\\/g, '/'))) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
