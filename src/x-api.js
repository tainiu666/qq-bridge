// X（推特）接口层（2026-11-15 新增）
//
// 为什么要有这层：原来每次 X 搜索都要 renderWithCookies 起一个全新 Chrome 渲染 SPA，
// 单次 8~25 秒，而 findCoserOnX 一条链要串着跑 5~8 个关键词 —— 整轮 30 秒起步，
// 这正是「找鸡慢」的根因。2026-11-15 实测出两条快路：
//   · 认账号：/i/api/1.1/search/typeahead.json  → 1.44s，users=10（要 cookie）
//   · 抓图  ：syndication.twitter.com/srv/timeline-profile/screen-name/<handle>
//             → 0.7~1.5s，A_C 一次给 79 张原图直链（**不需要 cookie**）
// 渲染只在两条快路都失败时兜底。
import fs from 'node:fs';
import path from 'node:path';
import { openChrome } from './cdp-lite.js';
import { httpRequest } from './http-client.js';
import { findBrowser } from './web-read.js';
import { renderWithCookies } from './web-read-cookies.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// X 网页版公开的 OAuth2 bearer（前端固件，不是用户的凭据）。
const X_BEARER = 'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

function unesc(s) {
  return String(s ?? '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}
function stripTags(s) {
  return unesc(String(s ?? '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}
function toOrig(mediaUrl) {
  const base = String(mediaUrl || '').split('?')[0];
  if (!base) return '';
  const fmt = /\.png$/i.test(base) ? 'png' : 'jpg';
  return base + '?format=' + fmt + '&name=orig';
}
function uniqBy(arr, keyFn) {
  const seen = new Set();
  const out = [];
  for (const x of arr) {
    const k = keyFn(x);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(x);
  }
  return out;
}

// ── cookie（认账号接口要）──────────────────────────────────────────────────
let cookieCache = { at: 0, authToken: '', ct0: '', error: '' };
const COOKIE_TTL = 30 * 60 * 1000;

/** 从真档案里读 auth_token / ct0（CDP Network.getAllCookies，一次读 30 分钟有效）。 */
export async function getXCookies(opts = {}) {
  if (!opts.force && cookieCache.authToken && Date.now() - cookieCache.at < COOKIE_TTL) return cookieCache;
  const browserPath = opts.browserPath || findBrowser();
  if (!browserPath) {
    cookieCache = { at: Date.now(), authToken: '', ct0: '', error: '没找到本机 Chrome/Edge' };
    return cookieCache;
  }
  const profileDir = opts.profileDir || 'E:/qq-bridge/state/wb-profile-x';
  let chrome = null;
  try {
    chrome = await openChrome({ browserPath, profileDir, timeoutMs: 25000 });
    await chrome.send('Network.enable');
    const all = await chrome.send('Network.getAllCookies');
    const jar = (all.cookies || []).filter((c) => /(^|\.)x\.com$|(^|\.)twitter\.com$/.test(c.domain));
    const pick = (name) => (jar.find((c) => c.name === name) || {}).value || '';
    const authToken = pick('auth_token');
    const ct0 = pick('ct0');
    // 【2026-11-15 修】只带 auth_token+ct0 会被判 401/403：X 还要 twid 等会话 cookie。
    // 直接把该域下所有 cookie 原样带上（这才是浏览器真实发的样子）。
    const cookieHeader = jar
      .filter((c) => c && c.name && c.value && !/^__utm|_ga$|_gid$/.test(c.name))
      .map((c) => c.name + '=' + c.value)
      .join('; ');
    cookieCache = {
      at: Date.now(),
      authToken,
      ct0,
      cookieHeader,
      error: authToken && ct0 ? '' : 'wb-profile-x 里没有 auth_token/ct0（登录态过期了）'
    };
    return cookieCache;
  } catch (error) {
    cookieCache = { at: Date.now(), authToken: '', ct0: '', error: String(error?.message ?? error).slice(0, 120) };
    return cookieCache;
  } finally {
    if (chrome) { try { chrome.close(); } catch { /* 已关 */ } }
  }
}

function authHeaders(cookie) {
  const headers = {
    'user-agent': UA,
    authorization: 'Bearer ' + X_BEARER,
    'x-twitter-active-user': 'yes',
    'x-twitter-auth-type': 'OAuth2Session',
    'x-twitter-client-language': 'zh-cn',
    accept: 'application/json'
  };
  if (cookie && cookie.authToken) {
    headers['x-csrf-token'] = cookie.ct0;
    headers.cookie = cookie.cookieHeader || ('auth_token=' + cookie.authToken + '; ct0=' + cookie.ct0);
  }
  return headers;
}

// ── 认账号：typeahead ──────────────────────────────────────────────────────
let usersCache = new Map();
const USERS_TTL = 60 * 1000;

/**
 * 按关键词搜 X 用户（认 coser 账号）。实测 1.44s，返回 users=10。
 * 返回 { ok, users:[{handle,name,bio,followers,verified}], via, ms, error }
 */
export async function xSearchUsersApi(query, opts = {}) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, error: 'query 为空', users: [] };
  const cached = usersCache.get(q.toLowerCase());
  if (!opts.noCache && cached && Date.now() - cached.at < USERS_TTL) return { ...cached.data, cached: true };
  const started = Date.now();
  // 【2026-11-25】允许外部直接注入 cookie：X 登录态现在只在 ego 档案里，
  // native 的 wb-profile-x 已退役（里面 0 条 cookie）。让 getXCookiesEgo 读出来的
  // cookieHeader 直接喂进 typeahead，就不用每次去翻那个空档案。
  const cookie = (opts.cookie && opts.cookie.authToken) ? opts.cookie : await getXCookies(opts);
  if (!cookie.authToken) return { ok: false, error: cookie.error || '没有 X 登录态', users: [], ms: Date.now() - started };
  try {
    const url = 'https://x.com/i/api/1.1/search/typeahead.json?q=' + encodeURIComponent(q) + '&src=search_box&result_type=users';
    // 走统一客户端：x.com 属境外，会自动经代理（系统代理模式下裸 fetch 会直接失败）
    const res = await httpRequest(url, { headers: authHeaders(cookie), timeoutMs: Number(opts.timeoutMs) || 12000, noFailover: true });
    if (res.status === 401 || res.status === 403) {
      cookieCache = { at: 0, authToken: '', ct0: '', error: 'X 登录态失效（401/403）' };
      return { ok: false, error: 'X 登录态失效（401/403），需要重新登录 wb-profile-x', users: [], ms: Date.now() - started };
    }
    if (!res.ok) return { ok: false, error: 'HTTP ' + res.status, users: [], ms: Date.now() - started };
    const json = JSON.parse(res.body);
    const users = uniqBy((json.users || []).map((u) => ({
      handle: String(u.screen_name || ''),
      name: String(u.name || ''),
      bio: stripTags(String(u.description || '')).slice(0, 200),
      followers: Number(u.followers_count) || 0,
      verified: Boolean(u.verified || u.is_blue_verified),
      url: 'https://x.com/' + String(u.screen_name || '')
    })).filter((u) => u.handle), (u) => u.handle.toLowerCase());
    const data = { ok: users.length > 0, users, via: 'typeahead', ms: Date.now() - started, error: users.length ? '' : '没有匹配账号' };
    if (users.length) {
      if (usersCache.size > 60) usersCache.clear();
      usersCache.set(q.toLowerCase(), { at: Date.now(), data });
    }
    return data;
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error).slice(0, 120), users: [], ms: Date.now() - started };
  }
}

// ── 在真浏览器里发 X 请求（2026-11-15 加）────────────────────────────────
// 手工拼 auth_token/ct0 打 typeahead 会被判 401/403（X 要求完整会话上下文）。
// 页面内 fetch 由浏览器自己带 cookie / csrf / origin，最接近真人点击，
// 而且一个浏览器会话可以连着发很多次请求，比渲染 SPA 快一个数量级。
export async function xJsonInBrowser(pathAndQuery, opts = {}) {
  const browserPath = opts.browserPath || findBrowser();
  if (!browserPath) return { ok: false, status: 0, error: '没找到本机 Chrome/Edge' };
  const chrome = await openChrome({ browserPath, profileDir: opts.profileDir || 'E:/qq-bridge/state/wb-profile-x', timeoutMs: Number(opts.timeoutMs) || 40000 });
  try {
    await chrome.send('Page.enable');
    await chrome.send('Runtime.enable');
    await chrome.send('Page.navigate', { url: 'https://x.com/notifications' });
    let origin = '';
    for (let i = 0; i < 24; i += 1) {
      await new Promise((r) => setTimeout(r, 400));
      const r = await chrome.send('Runtime.evaluate', { expression: 'location.origin', returnByValue: true }).catch(() => null);
      origin = String(r?.result?.value || '');
      if (origin.includes('x.com')) break;
    }
    if (!origin.includes('x.com')) return { ok: false, status: 0, error: '浏览器没打开到 x.com（代理没开？）' };
    const expr = '(async () => {'
      + ' const m = document.cookie.match(/ct0=([^;]+)/);'
      + ' const ct0 = m ? m[1] : "";'
      // 必须自带 Authorization: Bearer —— 页面自己 fetch 不会帮你加这个头，
      // 少了它 X 会直接 403（2026-11-15 实测）。
      + ' const res = await fetch(' + JSON.stringify(pathAndQuery) + ', { credentials: "include", headers: { "authorization": "Bearer ' + X_BEARER + '", "x-csrf-token": ct0, "x-twitter-active-user": "yes", "x-twitter-auth-type": "OAuth2Session", "x-twitter-client-language": "zh-cn" } });'
      + ' const text = await res.text();'
      + ' return JSON.stringify({ status: res.status, body: text.slice(0, 400000) });'
      + '})()';
    const out = await chrome.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }).catch((e) => ({ __err: String(e?.message ?? e) }));
    if (out && out.__err) return { ok: false, status: 0, error: out.__err };
    const parsed = JSON.parse(String(out?.result?.value || '{}'));
    return { ok: parsed.status === 200, status: parsed.status, body: parsed.body || '' };
  } finally {
    try { chrome.close(); } catch { /* 已关 */ }
  }
}

// ── 抓某账号的图：syndication（免 cookie、免渲染）────────────────────────────
/** 在 __NEXT_DATA__ 里递归找带 media 的推文对象。 */
function collectFromNextData(node, handle, out, depth = 0) {
  if (!node || depth > 14 || out.length > 120) return;
  if (Array.isArray(node)) {
    for (const x of node) collectFromNextData(x, handle, out, depth + 1);
    return;
  }
  if (typeof node !== 'object') return;
  const idm = node.id_str || node.rest_id || (typeof node.id === 'string' ? node.id : '');
  const author = String(node.user?.screen_name || node.user?.legacy?.screen_name || node.core?.user_results?.result?.legacy?.screen_name || '');
  const media = (node.extended_entities && node.extended_entities.media) || (node.entities && node.entities.media) || [];
  if (idm && author.toLowerCase() === handle.toLowerCase() && Array.isArray(media) && media.length) {
    const images = uniqBy(
      media.map((m) => toOrig(m.media_url_https || m.media_url || '')).filter(Boolean),
      (x) => x
    );
    if (images.length) {
      out.push({
        handle,
        displayName: node.user?.name || node.user?.legacy?.name || node.core?.user_results?.result?.legacy?.name || '',
        tweetId: String(idm),
        url: 'https://x.com/' + handle + '/status/' + String(idm),
        images,
        text: stripTags(String(node.full_text || node.text || '')).slice(0, 300)
      });
    }
  }
  for (const key of Object.keys(node)) {
    const v = node[key];
    if (v && typeof v === 'object') collectFromNextData(v, handle, out, depth + 1);
  }
}

/**
 * 抓某个 handle 的媒体推文（syndication 时间线）。实测 0.7~1.5s，一次给几十张原图。
 * 返回 { ok, posts, images, via, ms, error }
 */
const mediaCache = new Map();
// coser 的时间线半小时不会变，缓存久一点就能把限速额度省下来
const MEDIA_TTL = 30 * 60 * 1000;
let syndicationLastAt = 0;
// 429 之后别继续砸：记 60 秒静默期，期间直接返回「限速」，让调用方走 Bing 兜底。
let syndicationBlockedUntil = 0;

export async function xUserMediaApi(handle, opts = {}) {
  const h = String(handle || '').replace(/^@/, '').trim();
  if (!/^[A-Za-z0-9_]{2,20}$/.test(h)) return { ok: false, error: 'handle 不合法', posts: [], images: [] };
  const hit = mediaCache.get(h.toLowerCase());
  if (!opts.noCache && hit && Date.now() - hit.at < MEDIA_TTL) return { ...hit.data, cached: true };
  const started = Date.now();
  if (Date.now() < syndicationBlockedUntil) {
    return { ok: false, error: 'syndication 限速静默期内（已降级到渲染/必应）', posts: [], images: [], ms: 0, rateLimited: true };
  }
  // syndication 是公开端点，**按 IP 限速且窗口很硬**（2026-11-15 实测：连发十几次后
  // 连续 429，静默一两分钟才恢复）。所以做全局节流，配合 5 分钟结果缓存与 429 静默期。
  //
  // 【2026-11-15 修】原来固定等 20 秒，实测把一次找鸡拖到 17 秒（用户要的是一张图，不是等窗口）。
  // 现在：间隔降到 8 秒；若需要等的时间超过调用方给的 maxWaitMs，就**立刻返回 throttled**，
  // 让上层直接用必应结果，绝不空等（throttled 与 429 不同：API 本身没被拦，只是我们自己让步）。
  const gap = Math.max(0, 8000 - (Date.now() - syndicationLastAt));
  const maxWait = Number(opts.maxWaitMs ?? 6000);
  if (gap > maxWait) {
    return { ok: false, error: 'syndication 节流中（还需 ' + Math.ceil(gap / 1000) + 's，先用必应结果）', posts: [], images: [], ms: 0, throttled: true };
  }
  if (gap > 0) await new Promise((r) => setTimeout(r, gap));
  syndicationLastAt = Date.now();
  let html = '';
  try {
    const syndUrl = 'https://syndication.twitter.com/srv/timeline-profile/screen-name/' + h + '?_=' + Date.now();
    // 走统一客户端：境外 → 自动经代理（裸 fetch 在系统代理模式下 10 秒超时）
    // noFailover：syndication 的 429 是 IP 级，换代理/直连都一样，白试一遍要多花 3 秒。
    const res = await httpRequest(syndUrl, { accept: 'text/html', timeoutMs: Number(opts.timeoutMs) || 15000, noFailover: true });
    if (res.status === 429) {
      // 2026-11-15 定论：syndication 的 429 窗口要一两分钟才放，**重试纯粹浪费 5 秒**，
      // 实测把一次找鸡从 9 秒拖到 18 秒。直接认输并静默 5 分钟，让上层用必应/渲染。
      syndicationBlockedUntil = Date.now() + 5 * 60 * 1000;
      return { ok: false, error: 'syndication 限速（429），5 分钟内不再重试', posts: [], images: [], ms: Date.now() - started, rateLimited: true };
    } else if (!res.ok) {
      return { ok: false, error: 'HTTP ' + res.status, posts: [], images: [], ms: Date.now() - started };
    } else {
      html = res.body;
    }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error).slice(0, 100), posts: [], images: [], ms: Date.now() - started };
  }
  const posts = [];
  const nextM = /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  if (nextM) {
    try { collectFromNextData(JSON.parse(unesc(nextM[1])), h, posts); } catch { /* 结构变了就走正则兜底 */ }
  }
  const deduped = uniqBy(posts, (p) => (p.images || []).join('|') || p.tweetId).slice(0, 24);
  const images = uniqBy(deduped.flatMap((p) => p.images || []), (x) => x).slice(0, 40);
  const data = {
    ok: images.length > 0,
    posts: deduped,
    images,
    via: 'syndication',
    ms: Date.now() - started,
    error: images.length ? '' : 'syndication 时间线里没有媒体推文'
  };
  if (data.ok) {
    if (mediaCache.size > 40) mediaCache.clear();
    mediaCache.set(h.toLowerCase(), { at: Date.now(), data });
  }
  return data;
}

/**
 * 兜底：真浏览器渲染该账号的 /media 单页（8~15s）。
 * syndication 被限速、又必须拿到「确定属于这个账号」的图时用它。
 * 返回结构跟 xUserMediaApi 一致，候选的 handle 是确定的。
 */
// 渲染兜底的失败冷却（2026-11-15 加）。
// 为什么：渲染一次 9~15 秒，而它失败的原因是**持续性状态**——profile 被别的 Chrome 占着、
// 或 X 登录态掉了（打开成功但 0 张图）。每轮都重试等于每轮白等十几秒，实测把找鸡拖到 18 秒。
// 冷却是**跨进程**的：桥接重启、探针每次都换进程，只放内存里等于每次重新白等（实测 18s）。
// 所以落盘 state/x-render-blocked.json，进程启动时读回。
const RENDER_BLOCK_FILE = 'E:/qq-bridge/state/x-render-blocked.json';
let renderBlockedUntil = (() => {
  try {
    const j = JSON.parse(fs.readFileSync(RENDER_BLOCK_FILE, 'utf8'));
    return Number(j.until) || 0;
  } catch { return 0; }
})();
function setRenderBlocked(ms, reason) {
  renderBlockedUntil = Date.now() + ms;
  try {
    fs.mkdirSync(path.dirname(RENDER_BLOCK_FILE), { recursive: true });
    fs.writeFileSync(RENDER_BLOCK_FILE, JSON.stringify({ until: renderBlockedUntil, reason: String(reason || '').slice(0, 120), at: Date.now() }));
  } catch { /* 写不进就只在内存里冷却 */ }
}
function profileLooksLocked(dir) {
  try {
    return fs.existsSync(path.join(dir, 'SingletonLock')) || fs.existsSync(path.join(dir, 'lockfile'));
  } catch { return false; }
}

export async function xUserMediaRender(handle, opts = {}) {
  const h = String(handle || '').replace(/^@/, '').trim();
  if (!/^[A-Za-z0-9_]{2,20}$/.test(h)) return { ok: false, error: 'handle 不合法', posts: [], images: [] };
  const cached = mediaCache.get(h.toLowerCase());
  if (!opts.noCache && cached && Date.now() - cached.at < MEDIA_TTL) return { ...cached.data, cached: true };
  if (Date.now() < renderBlockedUntil) {
    return { ok: false, error: '渲染兜底冷却中（' + Math.ceil((renderBlockedUntil - Date.now()) / 1000) + 's），先用必应结果', posts: [], images: [], ms: 0, renderBlocked: true };
  }
  const profDir = String(opts.profileDir || 'E:/qq-bridge/state/wb-profile-x');
  if (profileLooksLocked(profDir)) {
    setRenderBlocked(5 * 60 * 1000, 'profile 被占用');
    return { ok: false, error: 'X 浏览器档案被占用（另一个 Chrome 在用），已跳过渲染兜底', posts: [], images: [], ms: 0, renderBlocked: true };
  }
  const browserPath = opts.browserPath || findBrowser();
  if (!browserPath) return { ok: false, error: '没找到本机 Chrome/Edge', posts: [], images: [] };
  const started = Date.now();
  let html = '';
  // 错误页判定：Chromium 的错误页没有 react-root / data-testid，且带 HTTP ERROR 或 ERR_ 标记。
  const isErrPage = (h) => !h || /main-frame-error|HTTP ERROR|ERR_[A-Z_]+/.test(h) || !/react-root|data-testid/i.test(h);
  try {
    const r = await renderWithCookies(browserPath, 'https://x.com/' + h + '/media', {
      profileDir: opts.profileDir || 'E:/qq-bridge/state/wb-profile-x',
      timeoutMs: Number(opts.timeoutMs) || 22000,
      // 拿到第一条推文链接就收工，不必等正文稳定（实测能省 4~6 秒）
      waitForSelectorCount: 'a[href*="/status/"]',
      waitForMin: 2
    });
    if (!r || !r.ok) {
      const msg = String((r && r.error) || '渲染失败');
      if (/DevTools|占用|超时|启动|没找到/.test(msg)) setRenderBlocked(5 * 60 * 1000, msg);
      return { ok: false, error: msg.slice(0, 110), posts: [], images: [], ms: Date.now() - started };
    }
    html = String(r.html || '');
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error).slice(0, 110), posts: [], images: [], ms: Date.now() - started };
  }
  // 【2026-11-15 修】渲染出来的 /media 页里**图片是懒加载的**，静态 HTML 里只有头像，
  // 实测 pbs.twimg.com/media/* 出现 0 次（旧正则因此恒返回 0 张）。但推文链接是有的。
  // 所以改成：渲染只负责拿推文 id → 用公开的单推接口取媒体（实测 200，带 mediaDetails）。
  const ids = uniqBy([...html.matchAll(/\/([A-Za-z0-9_]{2,20})\/status\/(\d{15,25})/g)]
    .filter((m) => m[1].toLowerCase() === h.toLowerCase()).map((m) => ({ user: m[1], id: m[2] })), (t) => t.id);
  const byTweet = [];
  const queue = ids.slice(0, Number(opts.maxTweets) || 8);
  const CONC = 4;
  for (let i = 0; i < queue.length; i += CONC) {
    const batch = queue.slice(i, i + CONC);
    const got = await Promise.all(batch.map(async (t) => {
      const r = await httpRequest('https://cdn.syndication.twimg.com/tweet-result?id=' + t.id + '&lang=en&token=a', { timeoutMs: 10000, noFailover: true });
      if (!r.ok) return null;
      try {
        const j = JSON.parse(r.body);
        if (String(j.user?.screen_name || '').toLowerCase() !== h.toLowerCase()) return null;
        const media = (j.mediaDetails || []).map((m) => m.media_url_https || m.media_url || '').filter(Boolean);
        if (!media.length) return null;
        return { handle: h, displayName: j.user?.name || '', tweetId: t.id,
          url: 'https://x.com/' + (t.user || h) + '/status/' + t.id,
          images: media.map((u) => toOrig(u)), text: String(j.text || '').slice(0, 200) };
      } catch { return null; }
    }));
    for (const g of got) if (g) byTweet.push(g);
  }
  const posts = byTweet;
  const data = {
    ok: posts.length > 0,
    posts: uniqBy(posts, (p) => (p.images || []).join('|')).slice(0, 24),
    images: uniqBy(posts.flatMap((p) => p.images), (x) => x).slice(0, 40),
    via: 'render-media',
    ms: Date.now() - started,
    error: posts.length ? '' : '渲染到了页面但没有图片（可能要重新登录）'
  };
  if (data.ok) {
    if (mediaCache.size > 40) mediaCache.clear();
    mediaCache.set(h.toLowerCase(), { at: Date.now(), data });
  } else {
    // 打开成功但 0 张图 = X 登录态掉了，重试不会变好 → 冷却 30 分钟（重新登录后自然恢复）
    setRenderBlocked(30 * 60 * 1000, 'X 登录态掉线（渲染 0 图）');
  }
  return data;
}

export default { getXCookies, xSearchUsersApi, xUserMediaApi, xUserMediaRender };
