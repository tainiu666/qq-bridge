// 识图 / 找图：给一张图 URL 反查它到底是谁、哪部作品、原始出处在哪；给一个名字去 X 搜真实推文。
//
// 两条腿走：
//   1) Yandex 反查（纯 fetch，4~5 秒）—— 来源站标题、同图的高清副本、关键词
//   2) Google Lens（真浏览器渲染，约 10 秒）—— 直接给 x.com 账号
// 另加一个 X 搜索（带 state/cookies/X.txt 的登录 cookie 真渲染）—— 拿到真实 handle + 推文 + 原图直链。
//
// 为什么必须用真浏览器：Google 对 curl 直连返 JS 挑战页（display:none + 混淆脚本），
// 拿到的 HTML 里没有任何结果；X 是 SPA，静态 HTML 里一条推文都没有。
// 为什么用 renderWithCookies 而不是 puppeteer：项目里已经有这套 CDP 实现（web-read-cookies.js），
// 它把 Netscape cookie 用 Network.setCookies 明文注入，绕开 Chrome 127+ 的 App-Bound 加密。
import path from 'node:path';
import { renderWithCookies } from './web-read-cookies.js';
import { findBrowser } from './web-read.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const ENTITIES = [['&quot;', '"'], ['&#34;', '"'], ['&apos;', "'"], ['&#39;', "'"], ['&amp;', '&'], ['&lt;', '<'], ['&gt;', '>'], ['&nbsp;', ' ']];
function unesc(s) {
  let out = String(s ?? '');
  for (const [a, b] of ENTITIES) out = out.split(a).join(b);
  return out;
}
function stripTags(s) {
  return unesc(String(s ?? '').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}
function uniq(arr, keyFn) {
  const seen = new Set();
  const out = [];
  for (const x of arr) {
    const k = keyFn ? keyFn(x) : String(x);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(x);
  }
  return out;
}
function parseSize(text) {
  const m = String(text || '').match(/(\d{2,4})\s*(?:×|x|X|на|х)\s*(\d{2,4})/);
  if (!m) return null;
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (!w || !h) return null;
  return { w, h, px: w * h };
}

/** Yandex 反查。返回 { ok, sites, dups, bestImage, error }。 */
export async function yandexReverse(imageUrl, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) || 30000;
  const url = 'https://yandex.com/images/search?rpt=imageview&url=' + encodeURIComponent(imageUrl);
  let html = '';
  try {
    const res = await fetch(url, {
      headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8', accept: 'text/html,application/xhtml+xml' },
      signal: AbortSignal.timeout(timeoutMs)
    });
    html = await res.text();
    if (!res.ok) return { ok: false, error: 'HTTP ' + res.status, sites: [], dups: [] };
  } catch (error) {
    return { ok: false, error: '请求失败：' + (error?.message ?? error), sites: [], dups: [] };
  }
  const sites = [];
  const dups = [];
  const blocks = html.match(/data-state="[^"]{500,}"/g) || [];
  for (const blk of blocks) {
    const raw = unesc(blk.slice(12, -1));
    // 相似站点：title / description / url / domain 四连
    const siteRe = /"title":"([^"]{2,200})","description":"([^"]{0,300})","url":"(https?:[^"]{5,400})","domain":"([^"]{2,120})"/g;
    let m;
    while ((m = siteRe.exec(raw))) {
      sites.push({ title: stripTags(m[1]).slice(0, 160), desc: stripTags(m[2]).slice(0, 200), url: m[3], domain: m[4] });
    }
    // 同图副本：group / 尺寸 / url
    const dupRe = /"group":"([a-z_]+)","text":"([^"]{0,30})","description":"([^"]{0,60})","url":"(https?:[^"]{5,400})"/g;
    while ((m = dupRe.exec(raw))) {
      const size = parseSize(m[2]) || parseSize(m[3]);
      dups.push({ group: m[1], size, url: m[4] });
    }
  }
  const cleanSites = uniq(sites.filter((s) => s.url && !/yandex\./.test(s.domain)), (s) => s.url).slice(0, 12);
  const cleanDups = uniq(dups.filter((d) => d.url), (d) => d.url).sort((a, b) => (b.size?.px || 0) - (a.size?.px || 0)).slice(0, 10);
  const best = cleanDups.find((d) => (d.size?.w || 0) >= 600) || cleanDups[0] || null;
  return {
    ok: cleanSites.length + cleanDups.length > 0,
    sites: cleanSites,
    dups: cleanDups,
    bestImage: best ? best.url : '',
    bestSize: best && best.size ? best.size.w + 'x' + best.size.h : ''
  };
}

/** Google Lens 反查（真浏览器）。返回 { ok, handles, links, text, error }。 */
export async function googleLens(imageUrl, opts = {}) {
  const browser = opts.browser || findBrowser();
  if (!browser) return { ok: false, error: '没找到本机 Chrome/Edge', handles: [], links: [] };
  const profileDir = String(opts.profileDir || path.join(process.cwd(), 'state', '_lookup-profile')).replace(/\\/g, '/');
  const target = 'https://lens.google.com/uploadbyurl?url=' + encodeURIComponent(imageUrl) + '&hl=zh-CN';
  const res = await renderWithCookies(browser, target, { profileDir, timeoutMs: Number(opts.timeoutMs) || 45000 });
  if (!res.ok) return { ok: false, error: res.error || '渲染失败', handles: [], links: [] };
  const html = unesc(res.html || '');
  const handles = uniq([...html.matchAll(/https?:\/\/(?:www\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{2,20})(?![A-Za-z0-9_\/])/g)].map((m) => m[1]))
    .filter((h) => !['i', 'home', 'search', 'explore', 'intent', 'share', 'hashtag', 'settings'].includes(h.toLowerCase()));
  const links = uniq([...html.matchAll(/https?:\/\/(?:www\.)?(?:x|twitter)\.com\/[A-Za-z0-9_]{2,20}(?:\/status\/\d+)?/g)].map((m) => m[0])).slice(0, 12);
  const text = stripTags(html).slice(0, 1200);
  return { ok: handles.length + links.length > 0, handles, links, text, challenge: /display:none/.test(html.slice(0, 4000)) };
}

/** 把推文里的媒体 URL 规范化成原图。 */
function toOrig(mediaUrl) {
  const base = String(mediaUrl || '').split('?')[0];
  if (!base) return '';
  const fmt = /\.png$/i.test(base) ? 'png' : 'jpg';
  return base + '?format=' + fmt + '&name=orig';
}

/** X 搜索（真浏览器 + 登录 cookie）。返回 { ok, posts:[{handle,tweetId,url,images,text}], images, error }。 */
export async function xSearch(query, opts = {}) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, error: 'query 为空', posts: [], images: [] };
  const browser = opts.browser || findBrowser();
  if (!browser) return { ok: false, error: '没找到本机 Chrome/Edge', posts: [], images: [] };
  const cookiesFile = opts.cookiesFile || path.join(process.cwd(), 'state', 'cookies', 'X.txt');
  const profileDir = String(opts.profileDir || path.join(process.cwd(), 'state', '_xprofile')).replace(/\\/g, '/');
  const media = opts.media !== false;
  const target = 'https://x.com/search?q=' + encodeURIComponent(q) + '&src=typed_query' + (media ? '&f=media' : '');
  const res = await renderWithCookies(browser, target, { profileDir, timeoutMs: Number(opts.timeoutMs) || 50000, cookiesFile });
  if (!res.ok) return { ok: false, error: res.error || '渲染失败', posts: [], images: [] };
  const html = unesc(res.html || '');
  // X 的媒体搜索页是网格布局：每个格子 <li id="verticalGridItem-N-search-grid-M">，
  // 里面一个 <a href="/handle/status/ID/photo/1"> 加图片。用格子切块，handle 和图片才对得上。
  // 注意别用 <article>：新版搜索页里一个都没有（旧的解析就是栽在这）。
  let cells = html.split(/<li[^>]*id="verticalGridItem-/i).slice(1);
  if (!cells.length) cells = html.split(/data-testid="cellInnerDiv"/i).slice(1);
  const posts = [];
  for (const chunk of cells) {
    const seg = chunk.slice(0, 30000);
    const idm = /\/([A-Za-z0-9_]{2,20})\/status\/(\d{15,25})/.exec(seg);
    const imgs = [...new Set([...seg.matchAll(/https:\/\/pbs\.twimg\.com\/media\/[A-Za-z0-9_-]+/g)].map((m) => m[0]))].map(toOrig);
    if (!idm || !imgs.length) continue;
    const textBits = stripTags(seg).slice(0, 300);
    posts.push({ handle: idm[1], tweetId: idm[2], url: 'https://x.com/' + idm[1] + '/status/' + idm[2], images: imgs.slice(0, 4), text: textBits });
  }
  const uniqPosts = uniq(posts, (p) => p.tweetId);
  return {
    ok: uniqPosts.length > 0,
    posts: uniqPosts.slice(0, 12),
    images: uniq(uniqPosts.flatMap((p) => p.images), (x) => x).slice(0, 24),
    total: uniqPosts.length
  };
}

/**
 * 找鸡用：按名字去 X 搜真实 coser 推文，挑一条带大图的。
 * 优先「handle 里含名字/账号」的那条，否则挑第一条有竖图的。
 */
export async function findCoserOnX(name, opts = {}) {
  const keyword = String(name || '').trim();
  if (!keyword) return { ok: false, error: 'name 为空' };
  // 依次换关键词试。顺序有讲究：account 是纯 handle（Aqua_Cosplay 这种）就先搜它，
  // 否则先搜纯名字——中文名直接搜出来的第一条通常就是本尊，加 cosplay 反而会拐到不相关的人。
  const account = String(opts.account || '').replace(/^@/, '').trim();
  const acctIsHandle = /^[A-Za-z0-9_]{2,20}$/.test(account);
  const tries = uniq([
    acctIsHandle ? account : null,
    keyword,
    opts.query,
    acctIsHandle ? null : account,
    keyword + ' cosplay',
    keyword + ' コスプレ'
  ].filter(Boolean), (x) => String(x).toLowerCase());
  const errors = [];
  for (const q of tries) {
    const res = await xSearch(q, opts);
    if (res.ok) {
      const picked = pickPost(res, account || keyword, q);
      if (picked.ok) return picked;
      errors.push(q + ': 有页面无可用推文');
    } else {
      errors.push(q + ': ' + (res.error || '无结果'));
    }
  }
  return { ok: false, error: '都没搜到（' + errors.join('；') + '）', tried: tries };
}

function pickPost(res, keyword, q) {
  const posts = res.posts || [];
  const norm = String(keyword).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, '');
  // 同一个 handle 在结果里出现好几次，基本就是这个人（比只取第一条准）；
  // 中文名跟 handle 对不上字母，所以"名字命中 handle"只在英文名时才有用。
  const count = new Map();
  for (const p of posts) count.set(p.handle, (count.get(p.handle) || 0) + 1);
  const scored = posts.map((p) => {
    const h = String(p.handle || '').toLowerCase();
    let score = 0;
    if (norm && h.replace(/[^a-z0-9]/g, '').includes(norm)) score += 8;
    score += ((count.get(p.handle) || 1) - 1) * 3;
    if (/cos|cosplay/.test(h)) score += 2;
    if ((p.images || []).length) score += 1;
    return { p, score };
  }).sort((a, b) => (b.score - a.score) || ((b.p.images || []).length - (a.p.images || []).length));
  const best = scored[0]?.p;
  if (!best) return { ok: false, error: '搜到页面但没有可用推文', posts: posts.slice(0, 6), query: q };
  return { ok: true, query: q, handle: best.handle, tweetId: best.tweetId, url: best.url, image: best.images[0], images: best.images, posts: posts.slice(0, 8) };
}

/** 识图总入口：Yandex + Google Lens 并行。 */
export async function lookupImage(imageUrl, opts = {}) {
  const url = String(imageUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: '要一张 http(s) 图片直链' };
  const [yandex, lens] = await Promise.all([
    yandexReverse(url, opts).catch((e) => ({ ok: false, error: String(e?.message ?? e), sites: [], dups: [] })),
    opts.google === false ? Promise.resolve({ ok: false, handles: [], links: [] }) : googleLens(url, opts).catch((e) => ({ ok: false, error: String(e?.message ?? e), handles: [], links: [] }))
  ]);
  const BAD_HANDLE = new Set(['i', 'home', 'search', 'explore', 'intent', 'share', 'hashtag', 'settings', 'vod', 'image', 'images', 'photo', 'video', 'status', 'tos', 'privacy', 'login', 'signup', 'download', 'media', 'p', 'about', 'help', 'en', 'zh', 'ja']);
  const handles = uniq([...(lens.handles || []), ...(yandex.sites || []).flatMap((s) => {
    const m = /(?:x|twitter)\.com\/([A-Za-z0-9_]{2,20})(?![A-Za-z0-9_])/.exec(String(s.url || ''));
    return m ? [m[1]] : [];
  })], (x) => x.toLowerCase()).filter((h) => !BAD_HANDLE.has(String(h).toLowerCase()));
  return {
    ok: Boolean(yandex.ok || lens.ok || handles.length),
    image: url,
    handles,
    bestImage: yandex.bestImage || '',
    bestSize: yandex.bestSize || '',
    sites: yandex.sites || [],
    dups: yandex.dups || [],
    lensLinks: lens.links || [],
    lensText: (lens.text || '').slice(0, 600),
    yandexError: yandex.error || '',
    lensError: lens.error || ''
  };
}

export default { lookupImage, yandexReverse, googleLens, xSearch, findCoserOnX };

// ── Bing 图片搜索（不走 MCP，桥接自己抓）────────────────────────────────────
// 用途：点名找某个 coser 时 X 上搜不到（中文名在 X 基本搜不着），退回这条能拿到国内图库的图。
// Bing 的 async 接口每个结果是一个 <a class="iusc" m="{murl,turl,purl,...}">，按 m=" 切块才不会把图、页面对错位。
export async function bingImageSearch(query, { count = 30, timeoutMs = 20000 } = {}) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, error: '关键词为空', images: [] };
  const endpoint = 'https://cn.bing.com/images/async?q=' + encodeURIComponent(q) + '&first=1&count=' + Math.min(Math.max(count, 10), 50) + '&adlt=off&mmasync=1';
  try {
    const res = await fetch(endpoint, {
      headers: {
        'user-agent': UA,
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        referer: 'https://cn.bing.com/images/search?q=' + encodeURIComponent(q)
      },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return { ok: false, error: 'HTTP ' + res.status, images: [] };
    const html = await res.text();
    const unesc = (s) => String(s).replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\\\//g, '/');
    const images = [];
    const seen = new Set();
    for (const block of html.split(/m="\{/).slice(1)) {
      const chunk = block.slice(0, 5000);
      const mu = /murl&quot;:&quot;(.*?)&quot;/.exec(chunk);
      if (!mu) continue;
      const url = unesc(mu[1]);
      if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
      seen.add(url);
      const pu = /purl&quot;:&quot;(.*?)&quot;/.exec(chunk);
      images.push({ url, page: pu ? unesc(pu[1]) : '' });
    }
    return { ok: true, query: q, images };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error), images: [] };
  }
}

// 候选图里挑一张真能用的：逐张真下载，扔掉太小（缩略图/图标）、太大（QQ 收不了）和防盗链失败的，
// 剩下的按字节数取最大——字节大通常就是原图，比按 URL 猜尺寸可靠。
export async function pickBestImage(urls, { probe = 6, timeoutMs = 12000 } = {}) {
  const list = (urls || []).filter(Boolean).slice(0, Math.max(1, probe));
  const good = [];
  for (const url of list) {
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': UA, referer: 'https://cn.bing.com/', accept: 'image/avif,image/webp,image/png,image/*,*/*;q=0.8' },
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 30000 || buf.length > 8 * 1024 * 1024) continue;
      const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
      const isJpg = buf[0] === 0xff && buf[1] === 0xd8;
      const isWebp = buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
      if (!isPng && !isJpg && !isWebp) continue;
      good.push({ url, bytes: buf.length });
    } catch { /* 单张失败不影响其它 */ }
  }
  if (!good.length) return null;
  // 封面/海报/壁纸这类图通常最大但最没用（不是 cos 照），有干净的就先挑干净的。
  const JUNK = /封面|海报|壁纸|宣传|logo|icon|avatar|头像|表情|cover|poster|wallpaper|banner/i;
  const clean = good.filter((g) => !JUNK.test(g.url));
  const pool = clean.length ? clean : good;
  pool.sort((a, b) => b.bytes - a.bytes);
  return pool[0];
}
