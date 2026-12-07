// 识图 / 找图：给一张图 URL 反查它到底是谁、哪部作品、原始出处在哪；给一个名字去 X 搜真实推文。
//
// 两条腿走：
//   1) Yandex 反查（纯 fetch，4~5 秒）—— 来源站标题、同图的高清副本、关键词
//   2) Google Lens（真浏览器渲染，约 10 秒）—— 直接给 x.com 账号
// 另加一个 X 搜索（带 state/cookies/X.txt 的登录 cookie 真渲染）—— 拿到真实 handle + 推文 + 原图直链。
//
// 【2026-11-15 定论】外部源为什么"用不了"分四类，别混为一谈：
//   1) 指纹/头部被判机器人 → 换 curl 引擎能过（ascii2d、cn.bing.com 实测 node 403 / curl 200），
//      已收口到 src/http-client.js 的 fetch→curl 自动兜底。
//   2) IP 信誉/限速 → Google Lens 永远 challenge、syndication 429，换引擎没用，只能换出口节点 + 降频退避。
//   3) 服务端人机校验 → iqdb 返回 botcheck=failed、ascii2d 上传页要 token：已弃用，不进主链路。
//   4) 接口改版/下线 → Yandex 反查 JSON 空块、X v1.1 user_timeline 404：换源，别硬刚。
// 体检入口：npm run net:doctor（写 state/net-status.json，10 分钟 TTL）。
//
// 为什么必须用真浏览器：Google 对 curl 直连返 JS 挑战页（display:none + 混淆脚本），
// 拿到的 HTML 里没有任何结果；X 是 SPA，静态 HTML 里一条推文都没有。
// 为什么用 renderWithCookies 而不是 puppeteer：项目里已经有这套 CDP 实现（web-read-cookies.js），
// 它把 Netscape cookie 用 Network.setCookies 明文注入，绕开 Chrome 127+ 的 App-Bound 加密。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { renderWithCookies } from './web-read-cookies.js';
import { findBrowser } from './web-read.js';
import { yandexReverseEgo } from './reverse-engines-ego.js';
// 2026-11-15 新增的两条快路：X 接口层（typeahead 认账号 / syndication 抓图）、
// 以及真正能用的出处引擎（百度识图 = 真人图，SauceNAO = 二次元插画）。
import { httpRequest, httpBuffer, httpPost } from './http-client.js';
import { looksLikeImageBuffer, safeFetchBuffer } from './safe-fetch.js';
import { runSearchAttempt } from './search-deadline.js';
import { xSearchUsersApi, xUserMediaApi, xUserMediaRender } from './x-api.js';
import { xSearchUsersEgo, xUserMediaEgo, getXCookiesEgo } from './x-api-ego.js';
import { egoPageHtml } from './ego-page.js';
import { baiduImageUpload, saucenaoSearch, ascii2dSearch, iqdbSearch, traceMoeSearch, imageUploadFile } from './reverse-engines.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// ── Bing 多 host 取页（2026-11-14 实测）─────────────────────────────────────
// cn.bing.com 直连现在已经回 403（根路径和 /images/async 都是），而 www.bing.com
// 同一路径 200 且能解析出 35 个结果块。原来所有 Bing 请求都写死 cn.bing.com，
// 「找鸡」的图片兜底和「反查」的来源站解析因此全军覆没。这里统一收口：
// 先 www 再 cn，成功过的 host 记 10 分钟优先用，全失败才如实报错。
const BING_HOSTS = ['www.bing.com', 'cn.bing.com'];
const BING_HOST_TTL = 10 * 60 * 1000;
let bingHostOk = { host: '', at: 0 };

/** 取一页 Bing（path 需自带前导 /）。返回 { ok, html, finalUrl, host, error }。 */
export async function fetchBingHtml(pathAndQuery, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) || 20000;
  const fresh = bingHostOk.host && Date.now() - bingHostOk.at < BING_HOST_TTL;
  const order = fresh ? [bingHostOk.host, ...BING_HOSTS.filter((h) => h !== bingHostOk.host)] : [...BING_HOSTS];
  let lastError = '';
  for (const host of order) {
    // 走统一客户端：fetch 被指纹拦时（cn.bing.com 实测 node 403 / curl 301）自动换 curl 重试一次。
    const res = await httpRequest('https://' + host + pathAndQuery, {
      timeoutMs,
      referer: opts.referer,
      accept: 'text/html,application/xhtml+xml',
      headers: opts.headers || {}
    });
    if (res.ok && res.body && res.body.length >= 200) {
      bingHostOk = { host, at: Date.now() };
      return { ok: true, html: res.body, finalUrl: res.finalUrl || ('https://' + host + pathAndQuery), host, via: res.via };
    }
    lastError = (res.error || ('HTTP ' + res.status)) + ' @' + host;
  }
  return { ok: false, html: '', finalUrl: '', host: '', error: lastError || 'Bing 不可达' };
}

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
  // 2026-11-25：反查的浏览器腿已全面走 ego，state 下不再保留常驻档案目录。
  // 这里只剩「ego 不可用时的原生渲染兜底」，档案放系统临时目录，别在 state 里长草。
  const profileDir = String(opts.profileDir || path.join(os.tmpdir(), 'qqb-lookup-profile')).replace(/\\/g, '/');
  let html = '';
  let via = '';
  // 【2026-11-06 实测】yandex.com 对中国大陆 IP 只回约 1.7KB 空壳（<title> 只有 "Yandex"、data-state 0 块、加不加 JS 都一样），
  // 而 yandex.ru 同一路径正常返回 200KB+ 完整结果页（3 个 data-state 块）。所以先用 .ru 直连，拿不到厚页面再上真浏览器。
  const tryHost = async (host) => {
    const u = 'https://' + host + '/images/search?rpt=imageview&url=' + encodeURIComponent(imageUrl);
    const res = await httpRequest(u, {
      acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8,ru;q=0.7',
      accept: 'text/html,application/xhtml+xml',
      timeoutMs
    });
    if (!res.ok) return '';
    return res.body;
  };
  for (const host of ['yandex.ru', 'yandex.com']) {
    if (html && html.length > 20000) break;
    try {
      const t = await tryHost(host);
      if (t && t.length > (html || '').length) { html = t; via = 'http:' + host; }
    } catch { /* 换下一个 */ }
  }
  if (!html || html.length < 20000) {
    // ego 优先（替代原生浏览器渲染腿），失败再回落原生
    if (opts.ego !== false) {
      try {
        const eg = await yandexReverseEgo(imageUrl, opts);
        if (eg && eg.ok) {
          const bestDup = (eg.dups || []).find((d) => (d.size?.w || 0) >= 600) || (eg.dups || [])[0] || null;
          return {
            ok: true, sites: eg.sites || [], dups: eg.dups || [],
            bestImage: bestDup ? bestDup.url : '',
            bestSize: bestDup && bestDup.size ? bestDup.size.w + 'x' + bestDup.size.h : '',
            via: 'ego:yandex'
          };
        }
      } catch { /* 回落原生 */ }
    }
    const browser = opts.browser || findBrowser();
    if (browser && opts.render !== false) {
      try {
        const r = await renderWithCookies(browser, 'https://yandex.ru/images/search?rpt=imageview&url=' + encodeURIComponent(imageUrl), { profileDir, timeoutMs });
        if (r.ok && r.html && r.html.length > (html || '').length) { html = r.html; via = 'browser'; }
      } catch { /* 留给下面的空结果 */ }
    }
  }
  if (!html) return { ok: false, error: '抓取失败：yandex.ru / yandex.com 都没响', sites: [], dups: [] };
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
    bestSize: best && best.size ? best.size.w + 'x' + best.size.h : '',
    via
  };
}

/** Google Lens 反查（真浏览器）。返回 { ok, handles, links, text, error }。 */
export async function googleLens(imageUrl, opts = {}) {
  const browser = opts.browser || findBrowser();
  if (!browser) return { ok: false, error: '没找到本机 Chrome/Edge', handles: [], links: [] };
  const profileDir = String(opts.profileDir || path.join(os.tmpdir(), 'qqb-lookup-profile')).replace(/\\/g, '/');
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
/** 解析反查要用的浏览器 profile 目录。
 *
 * 【2026-11-11 统一】原来 xSearch 写死 state/_xprofile，而 qq_browse 用的是
 * state/wb-profile-x —— 同一个 X 账号存两份登录态：在 browse 里登过了，反查这边
 * 照样是未登录（反之亦然）。现在优先复用 browse 那份（它才是真登录过的），
 * 只有它不存在时才退回 _xprofile。登录一次，两条路都通。
 */
// 用模块自身位置定位 state，**不要用 process.cwd()**：
// 桥接进程的 cwd 一旦不是 E:\qq-bridge，路径就会算歪，
// 表现是「X 搜索跑 100 秒返回 posts=0」（2026-11-12 实测踩过）。
const STATE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'state');

function sharedXProfileDir() {
  // 【2026-11-13 爸爸要求】X 只用有登录态的那个档案（wb-profile-x），
  // 不再留 state/_xprofile 兜底。那个兜底档案没有登录态，只能匿名打开搜索页，
  // 正是「qq_x_search 搜 60 秒 0 条还不报错」的元凶；留着只会被当成新档案悄悄生成。
  return path.join(STATE_DIR, 'wb-profile-x');
}

/**
 * x.com 可达性预检（2026-11-12 加）。
 *
 * 为什么需要：代理没开时，渲染层会先等 CDP 导航超时、再被桥接重试一次，
 * 一次搜索白等 100 秒才回 posts=0，而用户完全不知道是"网不通"还是"没这个号"。
 * 这里花 1~2 秒先说清楚，比让人干等两分钟强。
 */
async function xReachable(timeoutMs = 2500) {
  try {
    // 走统一客户端：x.com 属境外，系统代理模式下裸 fetch 会直接失败（曾误判成"网不通"）。
    const r = await httpRequest('https://x.com/robots.txt', { method: 'HEAD', timeoutMs, noFailover: true });
    return r.status > 0 && r.status < 500;
  } catch {
    return false;
  }
}

// 【2026-11-15 主人明确要求：不要依赖缓存】
// 反复查同一个词 / 同一张图时，缓存会把「N 次里只真跑了一次」伪装成「N 次都成功」，
// 看起来命中率很高，真实成功率反而完全看不到。所以下面两个开关**默认关**：
//   · ENABLE_X_SEARCH_CACHE  → xSearch 的同关键词结果缓存
//   · ENABLE_LOOKUP_CACHE    → lookupImage 的 7 天图片反查缓存
// 关掉之后每次都真跑，热查同一张图会慢一些 —— 这是主人要的取舍，别自己改回 true。
const ENABLE_X_SEARCH_CACHE = false;


/** 【2026-11-24】ego 的 xUserMediaEgo 只回 images 字符串数组，而 image-lookup 内部认 posts[]。
 *  这里补一层薄适配，让同一个 mapPosts 能同时吃两种结构。 */
function postsFromEgoMedia(handle, m) {
  if (!m || !m.ok) return m || { ok: false, posts: [] };
  if (Array.isArray(m.posts) && m.posts.length) return m;
  const h = String(handle || '').replace(/^@/, '');
  const imgs = (Array.isArray(m.images) ? m.images : [])
    .filter((u) => /^https:\/\/pbs\.twimg\.com\/media\//i.test(String(u)));
  return { ...m, posts: imgs.length ? [{ handle: h, url: 'https://x.com/' + h + '/media', images: imgs, text: '' }] : [] };
}

// 同关键词结果缓存：X 搜索结果 5 分钟内基本不变，重复搜直接回上次的。
const X_CACHE_TTL = 5 * 60 * 1000;
const xCache = new Map();

export async function xSearch(query, opts = {}) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, error: 'query 为空', posts: [], images: [] };
  // 【2026-11-24】X 统一走 ego：登录态在 ego 里（wb-profile-X 实测 0 条 cookie），
  // 要回退旧的 Chrome 渲染路径，设 QQB_X_BACKEND=native。
  const xBackend = String(process.env.QQB_X_BACKEND || 'ego').toLowerCase();
  const browser = xBackend === 'native' ? (opts.browser || findBrowser()) : '';
  if (xBackend === 'native' && !browser) return { ok: false, error: '没找到本机 Chrome/Edge', posts: [], images: [] };
  const media = opts.media !== false;
  const cacheKey = q.toLowerCase() + '|' + (media ? 'media' : 'all');

  // 【2026-11-15 主人明确要求：不要依赖缓存】
  // 反复查同一个词/同一张图时，缓存会把「N 次里只真跑了一次」伪装成「N 次都成功」，
  // 看起来命中率很高，实际真实成功率完全看不到。所以默认一律不读缓存，每次都真跑。
  // 连续热查同一张图确实会慢，这是主人要的取舍；要恢复缓存把 ENABLE_X_SEARCH_CACHE 改 true。
  if (ENABLE_X_SEARCH_CACHE && opts.noCache !== true) {
    const hit = xCache.get(cacheKey);
    if (hit && Date.now() - hit.at < X_CACHE_TTL) {
      return { ...hit.data, cached: true };
    }
  }

  if (opts.skipReachCheck !== true && !(await xReachable())) {
    return {
      ok: false,
      error: '连不上 x.com：代理没开或线路不通。先开 FlClash 再搜（这次没有白等两分钟）。',
      posts: [],
      images: [],
      unreachable: true,
    };
  }

  const target = 'https://x.com/search?q=' + encodeURIComponent(q) + '&src=typed_query' + (media ? '&f=media' : '');
  let html = '';
  if (xBackend === 'native') {
    const cookiesFile = opts.cookiesFile || path.join(STATE_DIR, 'cookies', 'X.txt');
    const profileDir = String(opts.profileDir || sharedXProfileDir()).replace(/\\/g, '/');
    // 超时从 50s 收到 25s：X 搜索页正常 3~8 秒就 load 完了，
    // 等 50 秒只是让失败更难受。
    const res = await renderWithCookies(browser, target, { profileDir, timeoutMs: Number(opts.timeoutMs) || 25000, cookiesFile });
    if (!res.ok) return { ok: false, error: res.error || '渲染失败', posts: [], images: [] };
    html = unesc(res.html || '');
  } else {
    const page = await egoPageHtml(target, { timeoutMs: Math.max(60000, Number(opts.timeoutMs) || 90000), waitMs: 7000, scrolls: 1 });
    if (!page.ok) return { ok: false, error: page.error || 'ego 取页失败', posts: [], images: [] };
    html = unesc(page.html || '');
  }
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
    // 搜索页每个格子里 <li id="verticalGridItem-N-search-grid-M" style="width: ...">
    // 会被 stripTags 留下一串 "N-search-grid-M" style="width: calc(...)" 的残渣。
    // 那是布局噪声不是推文内容，去掉，别让它混进 handle 后面的正文里。
    // 图片的 alt / aria-label 里常写着「@某人 / 角色名 / 描述」，
    // 而 stripTags 会把属性丢掉。中文名对不上 handle 时全靠这里命中
    // （2026-11-12：搜"水淼"原先完全匹配不到正文，补上 alt 才有信号）。
    const alts = [...seg.matchAll(/(?:alt|aria-label)="([^"]{2,160})"/g)]
      .map((m) => m[1])
      .join(' ')
      .replace(/&[a-z#0-9]+;/gi, ' ');
    const textBits = (stripTags(seg) + ' ' + alts)
      .replace(/\d+-search-grid-\d+[^\s]*/g, ' ')
      .replace(/style=\s*"[^"]*"/gi, ' ')
      .replace(/width:\s*calc\([^)]*\);?/gi, ' ')
      // 【2026-11-15】X 的搜索结果页不渲染推文正文，格子里只有一坨布局残渣和
      // 敏感内容遮罩（实测 text 全是「>」「> 内容警告：敏感内容」「> 0:14」）。
      // 这些不是正文，留着只会让调用方以为拿到了推文内容，所以整段清掉。
      .replace(/^\s*>+\s*/g, ' ')
      .replace(/(内容警告|Content warning|警告)\s*[:：][\s\S]*/gi, ' ')
      .replace(/\b\d{1,2}:\d{2}\b/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .slice(0, 400);
    posts.push({ handle: idm[1], tweetId: idm[2], url: 'https://x.com/' + idm[1] + '/status/' + idm[2], images: imgs.slice(0, 4), text: textBits });
  }
  const uniqPosts = uniq(posts, (p) => p.tweetId);
  const result = {
    ok: uniqPosts.length > 0,
    posts: uniqPosts.slice(0, 12),
    images: uniq(uniqPosts.flatMap((p) => p.images), (x) => x).slice(0, 24),
    // total 是去重后的真实条数，posts 只回前 12 条 —— 加个 truncated 说明，
    // 省得再把「回 12 条但 total 写 40」当成 bug（2026-11-15）。
    total: uniqPosts.length,
    truncated: uniqPosts.length > 12
  };
  // 只缓存真拿到结果的：posts=0 可能是限流或页面结构临时变动，
  // 缓存空结果会让接下来 5 分钟都搜不出来，反而更坑。
  if (ENABLE_X_SEARCH_CACHE && uniqPosts.length > 0) {
    if (xCache.size > 40) xCache.clear();
    xCache.set(cacheKey, { at: Date.now(), data: result });
  }
  return result;
}

/**
 * 按名字搜「用户」结果（f=user），返回候选账号。
 *
 * 为什么需要：媒体搜索（f=media）只能按关键词命中的推文找，
 * 中文名根本没有信号——实测搜「水淼」媒体结果 0 条可用，
 * 但用户结果第一条就是 aqua_cosplay 本人。所以找人应该先找账号再抓图。
 */
export async function xSearchUsers(query, opts = {}) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, error: 'query 为空', users: [] };
  // 【2026-11-24】ego 优先：X 登录态只在 ego 里，native 的 wb-profile-X 已退役。
  if (String(process.env.QQB_X_BACKEND || 'ego').toLowerCase() !== 'native') {
    try {
      const r = await xSearchUsersEgo(q, { timeoutMs: Math.max(45000, Number(opts.timeoutMs) || 60000), noCache: true });
      return { ...r, users: Array.isArray(r.users) ? r.users : [] };
    } catch (error) {
      return { ok: false, error: 'ego 搜索异常：' + String(error?.message ?? error).slice(0, 120), users: [] };
    }
  }
  const browser = opts.browser || findBrowser();
  if (!browser) return { ok: false, error: '没找到本机 Chrome/Edge', users: [] };
  if (opts.skipReachCheck !== true && !(await xReachable())) {
    return { ok: false, error: '连不上 x.com：代理没开或线路不通', users: [], unreachable: true };
  }
  const target = 'https://x.com/search?q=' + encodeURIComponent(q) + '&src=typed_query&f=user';
  const res = await renderWithCookies(browser, target, {
    profileDir: String(opts.profileDir || sharedXProfileDir()).replace(/\\/g, '/'),
    timeoutMs: Number(opts.timeoutMs) || 25000,
    cookiesFile: opts.cookiesFile || path.join(STATE_DIR, 'cookies', 'X.txt'),
  });
  if (!res.ok) return { ok: false, error: res.error || '渲染失败', users: [] };
  const html = unesc(res.html || '');
  const SKIP = new Set(['i', 'search', 'home', 'explore', 'notifications', 'messages', 'settings', 'compose', 'login', 'signup', 'tos', 'privacy']);
  const users = [];
  const seen = new Set();
  for (const chunk of html.split(/data-testid="UserCell"/i).slice(1)) {
    const seg = chunk.slice(0, 8000);
    const hm = /href="\/([A-Za-z0-9_]{2,20})"/.exec(seg);
    if (!hm) continue;
    const handle = hm[1];
    if (SKIP.has(handle.toLowerCase()) || seen.has(handle.toLowerCase())) continue;
    seen.add(handle.toLowerCase());
    const bio = stripTags(seg)
      .replace(/@[A-Za-z0-9_]{2,20}/g, ' ')
      // 【2026-11-15】页面上的 `<button type="button">水淼Aqua 关注 点击 关注</button>`
      // 这类 UI 过 stripTags 会留下 `type="button">` 和「关注 点击」残渣，实测 bio
      // 直接吐成 `type="button"> 水淼Aqua 关注 点击 关注 …`。这里把属性残渣和按钮词清掉。
      .replace(/[A-Za-z-]+="[^"]*"\s*>?/g, ' ')
      .replace(/(关注中|已关注|关注|点击|Follow|Following|Subscribe|翻译|显示更多|查看更多)/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .slice(0, 200);
    users.push({ handle, bio, url: 'https://x.com/' + handle });
  }
  return { ok: users.length > 0, users, total: users.length };
}

/** 给候选账号打分：简介里明说在 cosplay 的最可信。 */
export function rankXUsers(users, keyword) {
  const norm = String(keyword || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, '');
  return (users || [])
    .map((u, i) => {
      const h = String(u.handle || '').toLowerCase();
      const bio = String(u.bio || '').toLowerCase();
      const why = [];
      let score = 0;
      if (/cosplay|cosplayer|コスプレ|coser|レイヤー|写真|グラビア/.test(bio)) { score += 8; why.push('简介写着cosplay'); }
      if (norm && bio.includes(norm)) { score += 10; why.push('简介含名字'); }
      if (norm && /^[a-z0-9]+$/.test(norm)) {
        if (h.replace(/[^a-z0-9]/g, '') === norm) { score += 14; why.push('handle完全一致'); }
        else if (h.includes(norm)) { score += 5; why.push('handle包含'); }
      }
      // 搜索页的排序本身就是相关度，靠前的更可信
      score += Math.max(0, 6 - i * 1.5);
      return { ...u, score: Number(score.toFixed(1)), why };
    })
    .sort((a, b) => b.score - a.score);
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
    keyword + ' coser',
    keyword + ' コスプレ',
    keyword + ' 写真'
  ].filter(Boolean), (x) => String(x).toLowerCase());
  const errors = [];

  // 第 0 步：先按「用户」搜找到本人账号，再抓 ta 的图。
  // 中文名在媒体搜索里毫无信号，但用户结果里第一条往往就是本人
  // （2026-11-12 实测：搜"水淼"媒体 0 条，用户结果直接命中 aqua_cosplay）。
  if (opts.skipUserSearch !== true) {
    try {
      const found = await xSearchUsers(acctIsHandle ? account : keyword, opts);
      if (found.ok && found.users?.length) {
        const ranked = rankXUsers(found.users, account || keyword);
        const top = ranked[0];
        if (top && top.score >= 8) {
          const res = await xSearch(top.handle, { ...opts, skipReachCheck: true, noCache: true });
          if (res.ok && res.posts?.length) {
            const picked = pickPost(res, top.handle, keyword);
            if (picked.ok) {
              return {
                ...picked,
                via: 'user-search',
                viaDetail: '先搜到账号 @' + top.handle + '（' + (top.why || []).join('、') + '）再抓图',
                account: { handle: top.handle, score: top.score, bio: top.bio },
                accountCandidates: ranked.slice(0, 3).map((u) => ({ handle: u.handle, score: u.score, why: u.why })),
              };
            }
          }
        } else {
          errors.push('用户搜索: 没有足够像的账号（最佳 ' + (top ? top.handle + '/' + top.score : '无') + '）');
        }
      }
    } catch (err) {
      errors.push('用户搜索失败: ' + String(err?.message || err).slice(0, 80));
    }
  }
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

/**
 * 给一条推文打分：找鸡的准确率全靠这里（2026-11-12 重写）。
 *
 * 旧版的判据是 handle.includes(名字) 一把梭，搜 "aqua" 时
 * aquarius_fan / aquarium_love 一样能拿 8 分，于是经常找错人。
 * 现在分四档：完全相等 > 词边界 > 近似 > 只是包含，并且把
 * "转发/抽奖/聚合号"往下压，把"正文真的在发 cosplay"往上抬。
 */
function scoreCoserPost(p, keyword, count) {
  const h = String(p.handle || '').toLowerCase();
  const hn = h.replace(/[^a-z0-9]/g, '');
  const text = String(p.text || '').toLowerCase();
  const norm = String(keyword || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, '');
  const isAscii = /^[a-z0-9]+$/.test(norm);
  const why = [];
  let score = 0;

  if (isAscii) {
    if (hn === norm) {
      score += 18; why.push('handle完全一致');
    } else if (new RegExp('(^|[^a-z0-9])' + norm + '([^a-z0-9]|$)').test(h)
      || new RegExp('^' + norm + '[0-9_]+$').test(h)
      || new RegExp('^[0-9_]+' + norm + '$').test(h)) {
      score += 10; why.push('handle词边界命中');
    } else if (hn.includes(norm)) {
      // 只是包含：可能对，也可能是 aquarius 这种近似词，给低分
      score += 2; why.push('handle仅包含');
    }
  } else if (norm && text.includes(norm)) {
    // 中文/日文名对不上 handle，只能看正文有没有这个名字
    score += 9; why.push('正文出现名字');
  }

  const repeat = (count.get(p.handle) || 1) - 1;
  if (repeat > 0) { score += Math.min(repeat, 3) * 4; why.push('同号出现' + (repeat + 1) + '次'); }

  if (/cosplay|cosplayer|コスプレ|写真|coser|レイヤー/.test(text)) { score += 4; why.push('正文在发cosplay'); }
  if (/retweet|\brt\b|转发|抽选|プレゼント|giveaway|follow.*like.*rt/.test(text)) { score -= 6; why.push('疑似转发/抽奖号'); }
  if (/(bot|news|gallery|collection|まとめ|matome|まとめサイト|daily_?post)$/.test(h)) { score -= 5; why.push('疑似聚合号'); }
  if (/^(nsfw|18|adult)[_-]?/.test(h)) { score -= 1; why.push('NSFW号轻微降权'); }

  score += Math.min((p.images || []).length, 4) * 0.8;
  return { score, why };
}

function pickPost(res, keyword, q) {
  const posts = res.posts || [];
  // 同一个 handle 在结果里出现好几次，基本就是这个人（比只取第一条准）；
  // 中文名跟 handle 对不上字母，所以"名字命中 handle"只在英文名时才有用。
  const count = new Map();
  for (const p of posts) count.set(p.handle, (count.get(p.handle) || 0) + 1);
  const scored = posts
    .map((p) => {
      const { score, why } = scoreCoserPost(p, keyword, count);
      return { p, score, why };
    })
    .sort((a, b) => (b.score - a.score) || ((b.p.images || []).length - (a.p.images || []).length));
  const best = scored[0];
  if (!best) return { ok: false, error: '搜到页面但没有可用推文', posts: posts.slice(0, 6), query: q };
  // 多给两个候选：分数接近时让人自己挑，比闷头选第一条强。
  const candidates = scored.slice(0, 3).map((s) => ({
    handle: s.p.handle,
    url: s.p.url,
    score: Number(s.score.toFixed(1)),
    why: s.why,
    image: s.p.images?.[0] || null,
    imageCount: (s.p.images || []).length,
  }));
  return {
    ok: true,
    query: q,
    handle: best.p.handle,
    tweetId: best.p.tweetId,
    url: best.p.url,
    image: best.p.images[0],
    images: best.p.images,
    score: Number(best.score.toFixed(1)),
    why: best.why,
    candidates,
    posts: posts.slice(0, 8),
  };
}

/** Google 可达性探测（5 分钟缓存）。被墙时每次白等 45 秒，先花 3 秒探一下。 */
let _googleUp = { at: 0, up: false };
async function googleReachable(opts = {}) {
  const ttl = 5 * 60 * 1000;
  if (Date.now() - _googleUp.at < ttl) return _googleUp.up;
  let up = false;
  try {
    // 常量探测，不走失败切换（否则每次探活都要多等一个来回）
    const res = await httpRequest('https://lens.google.com/', { method: 'HEAD', timeoutMs: Number(opts.probeTimeoutMs) || 3000, noFailover: true });
    up = res.status > 0;
  } catch { up = false; }
  _googleUp = { at: Date.now(), up };
  return up;
}

/**
 * Bing 视觉搜索反查（URL 直查）。返回 { ok, sites, dups, via, error }。
 *
 * 【2026-11-11 实测】Yandex 的 `?rpt=imageview&url=` 入口已经不再返回结果页了
 * （yandex.ru 照样回 200/230KB，但整页 0 个 "domain" 键、0 条站点，只有 UI 标签），
 * Google Lens 又被「若要继续，请在网络浏览器中」的人机挑战挡住 —— 两条腿同时断。
 * 实测 cn.bing.com 的 searchbyimage 正常：35 个 m="..." 结果块，每块带
 * purl(来源页)/murl(同图直链)/t(标题)/desc(摘要)，正好是反查要的三样。
 * 所以把它提成主力，Yandex/Lens 降级为备用。
 */
// 人名候选抽取 + 投票：反查真正要回答的是「这是谁」，而来源站标题里几乎总写着人名
// （「水淼Aqua 写真合集263套」）。单个标题容易被 trim 搞坏，但同一批结果里
// 多个站点反复出现同一个词，就是强信号 —— 这是「认得出人」的关键一步。
// 【2026-11-15 扩】原来只拦「景点/旅游/攻略」这类资讯词，实测漏得很凶：
// 一张 Q 版表情被必应匹配到天坛的图，来源站清一色是素材库，投票投出来的第一名
// 是「图库」「昵图网」「建筑园林」——这些都被当成人名塞进了 verdict.name。
// 所以这里补三类：① 图库/素材/商城等站点词；② 建筑园林/地理名胜词；
// ③ 手办周边/电商词。判定是 test（部分含即丢），宁可少给名字，也不给人名。
const NAME_STOP = /(景点|旅游|攻略|推荐|必去|排行|大全|资讯|新闻|知乎|百科|报价|价格|怎么样|什么|如何|为什么|教程|方法|盘点|清单|名单|排行榜|合集|套图|图集|高清|原图|壁纸|图片|摄影|作品|全套|福利|视频|下载|在线|最新|热门|相关|搜索|更多|首页|登录|注册|官方|网站|微博|推特|探一下|查看|了解|点击|详情|广告|推广|进入|打开|看看|前往|图库|图网|摄图|素材|模板|手办|维基|商城|店铺|旗舰|预售|拆盒|一番赏|评测|开箱|贴吧|论坛|博客|主页|建筑|园林|公园|景区|寺院|寺庙|宫殿|广场|古城|古镇|天坛|故宫|长城|颐和园|外滩|西湖|黄山|泰山|海滩|沙漠|雪山|草原|森林|日出|日落|夜景|风景|世界|北京|上海|广州|深圳|景区图|视觉|识别|算法|文档|专利|装置|部署|训练|接口|框架|原理|思路|方案|演示|介绍|教程网)/;
const NAME_TRIM = /(写真|cosplay|coser|コスプレ|レイヤー|グラビア|套图|全集|合集|图集|图片|壁纸|高清|原图|摄影|作品|在线|视频|下载|photo|photos|gallery|album|set)/gi;

function nameCandidatesFrom(text) {
  const out = [];
  for (const part of String(text || '').split(/[-–—|_｜:：·\/,，、+＋【】\[\]()（）「」]/)) {
    const t = part.replace(NAME_TRIM, ' ').replace(/\d+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!t || t.length < 2 || t.length > 18) continue;
    if (NAME_STOP.test(t)) continue;
    if (!/[\u4e00-\u9fa5A-Za-z]/.test(t)) continue;
    out.push(t);
  }
  return out;
}

/** 域名权重：社交/本体站高于素材站和聚合站。 */
function domainWeight(domain) {
  const d = String(domain || '').toLowerCase().replace(/^www\./, '');
  if (/^(x|twitter)\.com$|^weibo\.(com|cn)$|^bilibili\.com$|^douyin\.com$|^t\.me$|^instagram\.com$|^tiktok\.com$/.test(d)) return 3;
  if (/(taotucat|58pic|sucai|nipic|zcool|duitang|huaban|pixiv|danbooru|gelbooru|yande\.re)/.test(d)) return 1;
  return 2;
}

/** 站点标题人名投票。返回 [{name,hits,weight,domains}]（weight 降序）。 */
export function voteNames(sites, dups, seeds = []) {
  // 【2026-11-15】整批污染检测（这才是拦住「凯基特」的正确位置）。
  // 实测一张真人写真，必应返回的 12 条来源全是 ClickHouse 文档、抖音博主页、专利页、
  // 36氪模型快讯——是**整批**跑偏（它把图匹配成了「视觉搜索」这个产品概念），
  // 这时候任何一个词反复出现都没有意义。判据：过半标题命中「跑偏词」就整批作废。
  // 注意别为此收紧单条召回——上一版收紧 trusted 的后果是「完全不可用」。
  const OFF_TOPIC = /视觉搜索|Google Lens|Bing\s*视觉|点击搜索|专利|装置|文档|文档站|教程|框架|接口|部署|训练|数据集|模型发布|大模型|人工智能|AI\s*(?:搜索|视觉|模型|训练)|产品|发布|实测|测评|介绍|原理/i;
  const titles = (sites || []).map((s) => String((s && s.title) || ''));
  const offCount = titles.filter((t) => OFF_TOPIC.test(t)).length;
  const batchPolluted = titles.length >= 4 && offCount >= Math.ceil(titles.length * 0.5);
  const counter = new Map();
  const bump = (name, weight, domain) => {
    const key = String(name || '').trim();
    if (!key) return;
    const rec = counter.get(key.toLowerCase()) || { name: key, hits: 0, weight: 0, domains: new Set() };
    rec.hits += 1;
    rec.weight += weight;
    if (domain) rec.domains.add(String(domain).replace(/^www\./, ''));
    counter.set(key.toLowerCase(), rec);
  };
  for (const s of sites || []) {
    const w = domainWeight(s.domain) + 1;
    for (const n of nameCandidatesFrom(s.title)) bump(n, w, s.domain);
  }
  // 只从「来源站标题」投票，不从图片直链投票：直链里全是 https/www/jpg 这类词，
  // 实测会把 "https" 顶成第一名（2026-11-14 干跑踩到）。
  for (const seed of seeds || []) bump(seed, 2, '');
  const ranked = [...counter.values()]
    .map((r) => {
      const domains = [...r.domains].slice(0, 4);
      const uniqDomains = [...new Set(domains)];
      // 【2026-11-15 回调】上一版要求「必须两个不同域名互证」太严，把召回砍没了：
      // X 上的图往往只出一堆 x.com 页面（同一个域名），于是 hits 够、域名不够，
      // 直接被判不可信 → name 空 → 表现就是「完全不可用」。现在放宽回「社交站/画师站
      // 出现 ≥2 次即算可信」，把误判的收尾交给函数开头的整批污染检测。
      const social = uniqDomains.filter((d) => domainWeight(d) >= 3);
      const trusted = social.length >= 1 && r.hits >= 2;
      return { name: r.name, hits: r.hits, weight: Number(r.weight.toFixed(1)), domains, trusted };
    })
    .filter((r) => r.hits >= 2 || r.weight >= 6)
    // 兜住域名/后缀/泛词这类噪声，剩下的才可能是人名
    .filter((r) => !/^(https?|www|com|cn|net|org|jpg|jpeg|png|webp|gif|image|images|photo|pic|media|html|index)$/i.test(r.name))
    .filter((r) => /[一-龥]/.test(r.name) || (/^[A-Za-z][A-Za-z0-9_.]{2,}$/.test(r.name) && r.name.length >= 4))
    .sort((a, b) => b.weight - a.weight || b.hits - a.hits)
    .slice(0, 5);
  // 整批跑偏时，投票结果一律作废（2026-11-15）
  return batchPolluted ? [] : ranked;
}

export async function bingReverse(imageUrl, opts = {}) {
  const url = String(imageUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) {
    return { ok: false, error: 'Bing 反查需要公网图片直链（本机文件请走 trace.moe）', sites: [], dups: [] };
  }
  const timeoutMs = Number(opts.timeoutMs) || 20000;
  const H = { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8', accept: 'text/html,application/xhtml+xml' };

  // ── 第 1 步：识别这张图是什么（2026-11-12 重做）──────────────────────
  // 【踩坑记录】cn.bing.com 的 /images/searchbyimage?cbir=sbi&imgurl= 已经彻底失效：
  // 它完全忽略 imgurl，200 重定向到 images/search?q=世界旅游胜地，
  // 于是任何图都返回同一批风景照——表现就是"反查有结果但全是无关图"。
  // www.bing.com 的国际站反过来：识别很准（实测认出
  // "Fate/Grand Order 宫本武藏 正装ver. Cosplay"），但只回普通搜索页。
  // 所以改成：国际站认内容 → 拿识别词去国内站搜图 → 解析来源站。
  let identifiedAs = '';
  let identHtml = '';
  {
    const r = await fetchBingHtml(
      '/images/search?view=detailv2&iss=sbi&FORM=SBIIDP&sbisrc=UrlPaste&q=imgurl:' + encodeURIComponent(url),
      { timeoutMs: Math.min(timeoutMs, 25000), headers: H }
    );
    if (r.ok) {
      identHtml = r.html || '';
      const q = decodeURIComponent((/[?&]q=([^&]+)/.exec(r.finalUrl || '') || [])[1] || '').trim();
      // 没认出来时会回原图地址或 imgurl: 这类，当作识别失败
      if (q && !/^imgurl:/i.test(q) && !q.includes('sinaimg') && !q.includes('twimg')) identifiedAs = q;
      // 识别词拿不到时，从识别页标题里捞一个当搜索词（识别页标题常是「xxx - 必应图像」）
      if (!identifiedAs) {
        const tt = /<title>([^<]{4,90})<\/title>/i.exec(identHtml);
        const g = tt ? stripTags(tt[1]).split(/[-–—|]/)[0].trim() : '';
        if (g && g.length >= 2 && !/bing|必应|图像|图片|搜索/i.test(g)) identifiedAs = g.slice(0, 60);
      }
    }
  }

  const path = identifiedAs
    ? '/images/search?q=' + encodeURIComponent(identifiedAs) + '&FORM=HDRSC2'
    : '/images/searchbyimage?cbir=sbi&imgurl=' + encodeURIComponent(url);
  const page = await fetchBingHtml(path, { timeoutMs, headers: H });
  // 认不出来时识别页本身可能就是结果页（sbi 会重定向到 /images?FORM=SBIIDP），
  // 别白丢一次已经花掉的识别请求。
  const html = page.ok && page.html.length >= 5000 ? page.html : (identHtml || page.html || '');
  if (!html) return { ok: false, error: 'Bing 请求失败：' + (page.error || '未知'), sites: [], dups: [] };
  const sites = [];
  const dups = [];
  // 每条结果是 <a class="iusc" m="{...json...}">，JSON 里的引号被转义成 &quot;
  for (const blk of html.match(/\bm="(\{[^"]{20,}\})"/g) || []) {
    let json;
    try { json = JSON.parse(unesc(blk.slice(3, -1))); } catch { continue; }
    const purl = String(json.purl || '');
    const murl = String(json.murl || '');
    const title = stripTags(String(json.t || '')).slice(0, 160);
    const desc = stripTags(String(json.desc || '')).slice(0, 200);
    let domain = '';
    try { domain = new URL(purl).hostname.replace(/^www\./, ''); } catch {}
    if (purl && domain) sites.push({ title, desc, url: purl, domain });
    if (murl) {
      const size = parseSize(json.t || '') || null;
      dups.push({ group: 'bing', size, url: murl });
    }
  }
  const cleanSites = uniq(sites, (s) => s.url).slice(0, 12);
  const cleanDups = uniq(dups, (d) => d.url).slice(0, 10);

  // ── 从反查结果里认 X 账号（2026-11-12 补）────────────────────────────
  // 之前 handles 只有 Google Lens 那条腿会填，而 Lens 基本不可达，
  // 于是"反查到了图却永远说不出是谁"——找鸡最需要的那一步恰好是空的。
  // Bing 少给 X 链接（X 屏蔽爬虫），但给了就一定要吃到；给不出来时，
  // 从来源站标题里猜人名，交给 X 用户搜索去认人。
  const handles = [];
  for (const s of cleanSites) {
    const m = /(?:^|\/\/|\.)(?:x|twitter)\.com\/([A-Za-z0-9_]{2,20})(?![A-Za-z0-9_\/])/.exec(String(s.url || ''));
    if (m) handles.push(m[1]);
    // 【2026-11-15 招二】标题里经常直接带 handle：「水淼Aqua (@aqua_cosplay) / X」
    // 「@xxx 的推特」。原来只从 URL 抽，而 X 屏蔽爬虫、URL 反而很少直接给出来，
    // 等于把最值钱的那条线索漏掉了。这里补一道标题抽取。
    // 前后都要求不是字母数字下划线，避免把邮箱（@qq.com）和长句里的 @ 算进来。
    for (const h of String(s.title || '').matchAll(/(?:^|[^A-Za-z0-9_.])@([A-Za-z0-9_]{2,20})(?![A-Za-z0-9_.])/g)) {
      handles.push(h[1]);
    }
  }
  for (const d of cleanDups) {
    const m = /(?:^|\/\/|\.)(?:x|twitter)\.com\/([A-Za-z0-9_]{2,20})(?![A-Za-z0-9_\/])/.exec(String(d.url || ''));
    if (m) handles.push(m[1]);
  }
  const fromX = cleanDups.some((d) => /pbs\.twimg\.com/i.test(String(d.url || '')))
    || cleanSites.some((s) => /twimg|^(x|twitter)$/i.test(String(s.domain || '').replace(/^www\./, '')));

  // 从标题猜人名：「水淼Aqua - 写真合集263套」→ 水淼Aqua
  // 注意别把「20个全球旅游必去景点」这种资讯标题也当人名——第一版就是这么翻车的，
  // 所以这里既要有正例特征（写真/cosplay），也要排掉明显的资讯/攻略类词。
  const TRIM = /(写真|合集|套图|图集|高清|原图|cosplay|コスプレ|壁纸|图片|摄影|作品|全套|福利|视频|下载|在线|\.jpg|\.png)/gi;
  const NOT_A_NAME = /(景点|旅游|攻略|推荐|必去|排行|大全|资讯|新闻|知乎|百科|报价|价格|多少钱|怎么样|什么|如何|为什么|教程|方法|盘点|清单|名单|排行榜)/;
  const nameGuesses = [];
  for (const s of cleanSites) {
    const raw = String(s.title || '');
    if (NOT_A_NAME.test(raw)) continue;
    const head = raw
      .split(/[-–—|_｜:：·]/)[0]
      .replace(TRIM, ' ')
      .replace(/[()（）\[\]【】]/g, ' ')
      .replace(/\d+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!head || head.length > 20) continue;
    const cjkOnly = /^[\u4e00-\u9fa5]{2,8}$/.test(head);
    const latinName = /^[A-Za-z][A-Za-z0-9_.]{2,20}$/.test(head);
    // 中日文名常和英文混写：水淼Aqua / えなこ
    const mixed = /^[\u4e00-\u9fa5A-Za-z0-9_.]{2,18}$/.test(head) && /[\u4e00-\u9fa5A-Za-z]/.test(head);
    if (cjkOnly || latinName || mixed) nameGuesses.push(head);
  }

  return {
    ok: cleanSites.length + cleanDups.length > 0,
    sites: cleanSites,
    dups: cleanDups,
    bestImage: cleanDups[0]?.url || '',
    bestSize: '',
    handles: uniq(handles, (h) => h.toLowerCase()),
    fromX,
    // 这张图被认成了什么（角色/作品/cosplay），给人一个能继续查的抓手
    identifiedAs,
    nameGuesses: uniq(nameGuesses, (n) => n.toLowerCase()).slice(0, 5),
    // 人名投票：多个来源站反复出现同一个名字，才是「这图是谁」的可靠答案
    topNames: voteNames(cleanSites, cleanDups, nameGuesses),
    via: 'http:bing',
    error: cleanSites.length + cleanDups.length ? '' : 'Bing 页面里没解析出结果块（可能被风控或结构又变了）'
  };
}

/** 识图总入口：多源回退（Bing → Yandex → Google Lens）。 */
// 给单条反查链路设硬上限：群里等图不能超过十几秒，慢的那个直接放弃。

const IMAGE_LOOKUP_MAX_BYTES = 10 * 1024 * 1024;

export async function lookupImage(imageUrl, opts = {}) {
  const url = String(imageUrl || '').trim();
  const started = Date.now();
  const deadline = started + Math.max(1, Math.min(30000, Number(opts.totalBudgetMs) || 15000));
  const providers = {
    download: safeFetchBuffer, saucenao: saucenaoSearch, tracemoe: traceMoeSearch,
    baidu: baiduImageUpload, bing: bingReverse, bingUpload: bingReverseByUpload, ascii2d: ascii2dSearch,
    iqdb: iqdbSearch, yandex: yandexReverse, lens: googleLens, ...opts.providers
  };
  const attempts = [];
  const record = async (source, cap, fn) => {
    const { result, attempt } = await runSearchAttempt(source, Math.min(deadline, Date.now() + cap), fn);
    attempts.push(attempt);
    return [source, result];
  };
  const fail = (status, error) => ({
    ok: false, status, error, attempts, results: [], sites: [], dups: [], handles: [],
    verdict: { confidence: 0 }, totalMs: Date.now() - started
  });
  let buffer = opts.imageBuffer != null ? Buffer.from(opts.imageBuffer) : null;
  if (!buffer) {
    if (!/^https?:\/\//i.test(url)) return fail('input_error', '需要图片文件、图片字节或 http(s) 图片直链');
    const downloaded = await record('download', 6500, async () => {
      const { buffer } = await providers.download(url, IMAGE_LOOKUP_MAX_BYTES);
      return { ok: true, buffer };
    });
    if (!downloaded?.[1]?.ok) return fail('input_error', '图片取不到：链接可能已过期，请重新发原图');
    buffer = downloaded[1].buffer;
  }
  if (buffer.length > IMAGE_LOOKUP_MAX_BYTES || !looksLikeImageBuffer(buffer)) {
    return fail('input_error', '只接受 10 MB 以内的 PNG、JPEG、GIF 或 WebP 图片');
  }

  const legs = [];
  const add = (source, cap, input = buffer) => {
    legs.push(record(source, cap, (timeoutMs) => providers[source](input, { timeoutMs, minSimilarity: source === 'tracemoe' ? 0.85 : undefined })));
  };
  if (opts.traceMoe !== false) add('tracemoe', 8000);
  if (!opts.animeOnly) {
    if (opts.engines !== false) {
      if (opts.saucenao !== false) add('saucenao', 9500);
      if (opts.baidu !== false) add('baidu', 12000);
      if (opts.ascii2d === true) add('ascii2d', 10000);
      if (opts.iqdb === true) add('iqdb', 10000);
    }
    // Bing's upload endpoint can return 404; don't depend on it for QQ or local files.
    if (opts.bing !== false && url && !opts.imageBuffer) add('bing', 7500, url);
    if (opts.bingUpload === true) add('bingUpload', 7500);
    // Opt-in URL providers do not receive QQ's signed message URLs.
    if (url && !opts.imageBuffer && opts.yandex === true) add('yandex', 10000, url);
    if (url && !opts.imageBuffer && opts.google === true) add('lens', 10000, url);
  }
  const hits = Object.fromEntries(await Promise.all(legs));
  const sauce = hits.saucenao?.ok ? hits.saucenao : null;
  const art = sauce?.best;
  const baidu = hits.baidu?.ok ? hits.baidu : null;
  const results = (hits.tracemoe?.results || []).slice(0, opts.maxResults ?? 3);
  const anime = results[0];
  const web = hits.bing?.ok ? hits.bing : hits.bingUpload;
  const animeTitle = anime?.title?.chinese || anime?.title?.native || anime?.title?.romaji || anime?.title?.english || '';
  const guess = String(baidu?.guess || '').trim();
  const artwork = art?.pixivId ? 'pixiv #' + art.pixivId : (art?.title || '');
  const animeWork = animeTitle && (anime.episode != null ? animeTitle + ' 第' + anime.episode + '集' : animeTitle);
  const asSite = (s) => {
    try {
      const u = new URL(s.url);
      if (!['http:', 'https:'].includes(u.protocol)) return null;
      return { title: s.title || '', url: u.href, domain: u.hostname };
    } catch { return null; }
  };
  const artSite = asSite({ url: art?.url, title: artwork });
  const animeSite = anime?.anilist ? asSite({ url: 'https://anilist.co/anime/' + anime.anilist, title: animeWork }) : null;
  const sites = uniq([
    artSite, animeSite, ...(baidu?.sources || []).map(asSite),
    ...(web?.sites || []).map(asSite), ...(hits.yandex?.sites || []).map(asSite)
  ].filter(Boolean), (s) => s.url).slice(0, 12);
  const dups = uniq([...(web?.dups || []), ...(hits.yandex?.dups || [])], (d) => d.url).slice(0, 10);
  const ascii2d = hits.ascii2d?.matches || [];
  const iqdb = hits.iqdb?.matches || [];
  const handles = uniq([art?.handle, ...(hits.ascii2d?.handles || [])].filter(Boolean), (h) => h.toLowerCase());
  const confirmed = Boolean(animeWork || (sauce?.confident && (artwork || art?.artist || artSite)));
  const via = animeWork ? 'tracemoe' : (artwork || art?.artist || artSite) ? 'saucenao'
    : (guess || baidu?.sources?.length) ? 'baidu' : ascii2d.length ? 'ascii2d' : iqdb.length ? 'iqdb'
      : web?.ok ? 'bing' : hits.yandex?.ok ? 'yandex' : hits.lens?.ok ? 'lens' : '';
  if (!via) {
    return attempts.some((a) => a.source !== 'download' && a.status === 'no_match')
      ? fail('no_match', '已查询，没找到可靠出处')
      : fail('unavailable', '反查服务暂时不可用，稍后再试');
  }
  return {
    ok: true, status: confirmed ? 'matched' : 'clues', via, attempts, results, tracemoe: results,
    sites, dups, handles, ascii2d, iqdb, lensLinks: hits.lens?.links || [],
    sourceTitles: (baidu?.sources || []).map((s) => s.title).filter(Boolean).slice(0, 5),
    topNames: [], bestImage: '', degraded: !confirmed,
    verdict: {
      engine: via,
      name: via === 'baidu' ? guess : '',
      guess: via === 'baidu' ? guess : '', artist: via === 'saucenao' ? (art?.artist || '') : '', anime: animeWork || '',
      works: animeWork || artwork,
      sourceUrl: (animeWork ? animeSite?.url : artSite?.url) || '',
      handle: !animeWork && sauce?.confident ? (art?.handle || '') : '',
      confidence: animeWork ? anime.similarity : sauce?.confident ? art.similarity / 100 : 0
    },
    note: confirmed ? '出处来自匹配引擎；动画作品名不是画中角色名'
      : '只找到候选线索，不能当成确定的作者、人物或原图',
    totalMs: Date.now() - started
  };
}

export default { lookupImage, bingReverse, yandexReverse, googleLens, xSearch, findCoserOnX };

// ── Bing 图片搜索（不走 MCP，桥接自己抓）────────────────────────────────────
// 用途：点名找某个 coser 时 X 上搜不到（中文名在 X 基本搜不着），退回这条能拿到国内图库的图。
// Bing 的 async 接口每个结果是一个 <a class="iusc" m="{murl,turl,purl,...}">，按 m=" 切块才不会把图、页面对错位。
export async function bingImageSearch(query, { count = 30, timeoutMs = 20000 } = {}) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, error: '关键词为空', images: [] };
  const path = '/images/async?q=' + encodeURIComponent(q) + '&first=1&count=' + Math.min(Math.max(count, 10), 50) + '&adlt=strict&mmasync=1';
  const page = await fetchBingHtml(path, { timeoutMs, referer: 'https://www.bing.com/images/search?q=' + encodeURIComponent(q) });
  if (!page.ok) return { ok: false, error: page.error || 'Bing 取页失败', images: [] };
  const html = page.html;
  const unescB = (s) => String(s).replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\\\//g, '/');
  const images = [];
  const seen = new Set();
  for (const block of html.split(/m="\{/).slice(1)) {
    const chunk = block.slice(0, 6000);
    // 两种引号形态都要吃：cn.bing.com 用 &quot;，www.bing.com 有时是裸 "（2026-11-14 修）
    const mu = /murl&quot;:&quot;(.*?)&quot;/.exec(chunk)
      || /murl":"(.*?)"/.exec(chunk)
      || /&quot;murl&quot;:&quot;(.*?)&quot;/.exec(chunk);
    if (!mu) continue;
    const url = unescB(mu[1]);
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    const pu = /purl&quot;:&quot;(.*?)&quot;/.exec(chunk) || /purl":"(.*?)"/.exec(chunk);
    const tu = /&quot;t&quot;:&quot;(.*?)&quot;/.exec(chunk) || /"t":"(.*?)"/.exec(chunk);
    // Bing 把真实宽高写在相邻的 <img class="mimg"> 属性里，拿来筛竖图/挑大图，
    // 比「按下载字节数猜」可靠得多（字节最大的往往是拼接壁纸）。
    let w = 0;
    let h = 0;
    const imgTag = (/<img[^>]*class="mimg"[^>]*>/.exec(chunk) || /<img[^>]+>/.exec(chunk) || [''])[0];
    for (const dim of imgTag.matchAll(/(?:^|[">\s])(width|height)="(\d{2,5})"/g)) {
      if (dim[1] === 'width') w = Number(dim[2]);
      else h = Number(dim[2]);
    }
    images.push({
      url,
      page: pu ? unescB(pu[1]) : '',
      title: tu ? stripTags(unescB(tu[1])).slice(0, 160) : '',
      w,
      h,
      ratio: w && h ? Number((w / h).toFixed(3)) : 0
    });
  }
  return { ok: Boolean(images.length), status: images.length ? 'match' : 'no_match', query: q, host: page.host, images };
}

// 候选图里挑一张真能用的：逐张真下载，扔掉太小（缩略图/图标）、太大（QQ 收不了）和防盗链失败的，
// 剩下的按字节数取最大——字节大通常就是原图，比按 URL 猜尺寸可靠。
export async function pickBestImage(urls, { probe = 6, timeoutMs = 12000 } = {}) {
  const list = (urls || []).filter(Boolean).slice(0, Math.max(1, probe));
  const good = [];
  for (const url of list) {
    try {
      const got = await httpBuffer(url, { referer: 'https://cn.bing.com/', timeoutMs });
      if (!got.ok || !got.buffer) continue;
      const buf = got.buffer;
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

export function buildVerdict({ identifiedAs, topNames, handles, fromX }) {
  const evidence = [];
  let name = '';
  let confidence = 0;
  const top = (topNames || [])[0];
  // 【2026-11-15 重写】原来只要 topNames 里有词就无条件给 0.78（0.3 + 4×0.12），
  // 于是「图库」这种素材站噪声也拿 0.78 的置信度，等于把噪声当结论。现在分档：
  //   社交站/画师站的投票 → 0.5~0.8；素材库/资讯站 → 只当线索，不当名字；
  //   有 X 账号 → 0.85；有引擎实体识别词 → 0.6。
  if (top) {
    if (top.trusted !== false) {
      name = top.name;
      confidence = Math.min(0.8, 0.5 + Math.min(top.hits, 4) * 0.06 + (top.weight >= 12 ? 0.1 : 0));
      evidence.push('来源站 ' + top.hits + ' 次出现「' + top.name + '」');
    } else {
      confidence = Math.max(confidence, 0.15);
      evidence.push('「' + top.name + '」只在单一站点出现，不足以当人名');
    }
  }
  const handle = (handles || [])[0] || '';
  if (handle) {
    confidence = Math.max(confidence, 0.85);
    evidence.push('X 账号 @' + handle);
    if (!name) name = '@' + handle;
  }
  if (identifiedAs) {
    evidence.push('Bing/百度 识别为「' + identifiedAs + '」');
    confidence = Math.max(confidence, 0.6);
    if (!name) name = identifiedAs;
  }
  const text = String(identifiedAs || '');
  const kind = /cosplay|coser|写真|コスプレ|レイヤー/i.test(text) || /\.(jpg|jpeg|png|webp)$/i.test(text)
    ? 'coser'
    : (identifiedAs ? 'photo-or-art' : (handle ? 'coser' : 'unknown'));
  return {
    kind,
    name,
    handle,
    works: identifiedAs || '',
    fromX: Boolean(fromX),
    confidence: Number(confidence.toFixed(2)),
    evidence: evidence.slice(0, 4)
  };
}

/**
 * 本地图片反查（2026-11-14 加）。
 *
 * 为什么需要：QQ 消息里的图有时只有本地文件（没有公网直链），而 Bing 的
 * 反查入口只吃 URL。这里直接把二进制 POST 给 Bing 的上传接口，成功后返回
 * 它给的结果页 HTML，解析逻辑复用 bingReverse 的 iusc 块。
 * 注意：失败要如实报原因，不要静默降级成「没认出来」。
 */
export async function bingReverseByUpload(bufferOrPath, opts = {}) {
  let buf = bufferOrPath;
  if (typeof bufferOrPath === 'string') {
    try { buf = fs.readFileSync(bufferOrPath); } catch (error) {
      return { ok: false, error: '读不到本地文件：' + String(error?.message ?? error).slice(0, 80), sites: [], dups: [] };
    }
  }
  if (!buf || !Buffer.isBuffer(buf) || buf.length < 2000) return { ok: false, error: '图片数据为空或太小', sites: [], dups: [] };
  const timeoutMs = Number(opts.timeoutMs) || 25000;
  const order = [bingHostOk.host, ...BING_HOSTS].filter(Boolean);
  let lastError = '';
  for (const host of new Set(order)) {
    try {
      const res = await httpPost('https://' + host + '/images/searchbyimage/upload', {
        fields: { imgurl: '', cbir: 'sbi' },
        file: imageUploadFile(buf, 'imageBin'),
        referer: 'https://' + host + '/images/search',
        acceptLanguage: 'zh-CN,zh;q=0.9',
        timeoutMs
      });
      const html = res.body;
      if (!res.ok) { lastError = 'HTTP ' + res.status + ' @' + host; continue; }
      if (!html || html.length < 5000) { lastError = '上传后没拿到结果页 @' + host; continue; }
      bingHostOk = { host, at: Date.now() };
      const sites = [];
      const dups = [];
      for (const blk of html.match(/\bm="(\{[^"]{20,}\})"/g) || []) {
        let json;
        try { json = JSON.parse(unesc(blk.slice(3, -1))); } catch { continue; }
        const purl = String(json.purl || '');
        const murl = String(json.murl || '');
        const title = stripTags(String(json.t || '')).slice(0, 160);
        const desc = stripTags(String(json.desc || '')).slice(0, 200);
        let domain = '';
        try { domain = new URL(purl).hostname.replace(/^www\./, ''); } catch {}
        if (purl && domain && domain !== host) sites.push({ title, desc, url: purl, domain });
        if (murl) dups.push({ group: 'bing-upload', size: parseSize(json.t || ''), url: murl });
      }
      const cleanSites = uniq(sites, (s) => s.url).slice(0, 12);
      const cleanDups = uniq(dups, (d) => d.url).slice(0, 10);
      return {
        ok: cleanSites.length + cleanDups.length > 0,
        sites: cleanSites,
        dups: cleanDups,
        bestImage: cleanDups[0]?.url || '',
        handles: [],
        topNames: voteNames(cleanSites, cleanDups, []),
        identifiedAs: '',
        via: 'upload:' + host,
        error: cleanSites.length + cleanDups.length ? '' : '上传成功但页面里没解析出结果块'
      };
    } catch (error) {
      lastError = String(error?.message ?? error).slice(0, 120) + ' @' + host;
    }
  }
  return { ok: false, error: 'Bing 上传反查失败：' + (lastError || '未知'), sites: [], dups: [] };
}

// ── 找鸡候选打分（2026-11-14 重写）──────────────────────────────────────────
const IMG_JUNK = /封面|海报|壁纸|宣传|logo|icon|avatar|头像|表情|cover|poster|wallpaper|banner|截图|表情包|水印/i;

/** 给一个候选（X 推文图 或 Bing 图搜图）打分。 */
export function scoreCoserCandidate(c, keyword) {
  const why = [];
  let score = 0;
  const norm = String(keyword || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, '');
  const title = String(c.title || '') + ' ' + String(c.page || '');
  const text = title.toLowerCase();
  if (norm) {
    if (text.replace(/[^a-z0-9\u4e00-\u9fa5]/g, '').includes(norm)) { score += 9; why.push('标题含名字'); }
    const handle = String(c.handle || '').toLowerCase();
    if (handle && /^[a-z0-9_.]+$/.test(norm)) {
      const hn = handle.replace(/[^a-z0-9]/g, '');
      if (hn === norm) { score += 12; why.push('handle完全一致'); }
      else if (hn.includes(norm)) { score += 4; why.push('handle包含'); }
    }
  }
  // 图像本身：竖图 + 足尺寸才是 cos 照；横图/小图/壁纸直接压下去
  const w = Number(c.w) || 0;
  const h = Number(c.h) || 0;
  const ratio = w && h ? w / h : 0;
  if (ratio >= 0.5 && ratio <= 0.85) { score += 6; why.push('竖图'); }
  else if (ratio > 1.2) { score -= 4; why.push('横图'); }
  // 注意：Bing 图搜给的 w/h 是**缩略图**尺寸（网格图元），不是原图尺寸。
  // 只拿它判横竖，绝不能拿它判「够不够大」——否则好图全被扣成"太小"（2026-11-14 踩过）。
  if (w >= 800) { score += 4; why.push('尺寸够'); }
  if (IMG_JUNK.test(String(c.image || '') + ' ' + title)) { score -= 10; why.push('疑似壁纸/封面'); }
  if (c.source === 'x') { score += 3; why.push('真实推文'); }
  // 走 typeahead/syndication 拿到的候选带着确定的账号：这比"必应标题里出现名字"可信得多
  // （2026-11-15：必应分 15 会压过真实推文，结果发出去没有账号可写）。
  if (c.source === 'x' && c.handle) { score += 8; why.push('账号由 X 认人得出'); }
  if (/taotucat|58pic|sucai|nipic/.test(String(c.page || ''))) { score -= 2; why.push('素材站'); }
  return { score: Number(score.toFixed(1)), why };
}


const coserNameKey = (value) => String(value || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const xHandle = (value) => /^[A-Za-z0-9_]{1,15}$/.test(value) ? value : '';

function hasCoserName(value, keyword) {
  const name = coserNameKey(keyword);
  if (name.length < 2) return false;
  const normalized = String(value || '').normalize('NFKC').toLowerCase();
  if (!/^[a-z0-9]+$/.test(name)) return coserNameKey(normalized).includes(name);
  return normalized.split(/[^\p{L}\p{N}_]+/u).some((word) => coserNameKey(word) === name);
}

export async function verifyCandidateAgainstName(imageUrl, name, opts = {}) {
  const { result } = await runSearchAttempt('bing', Date.now() + (opts.timeoutMs || 4500),
    (timeoutMs) => bingReverse(imageUrl, { timeoutMs }));
  const hit = result?.topNames?.find((x) => x.trusted === true && hasCoserName(x.name, name));
  return hit ? { verdict: 'positive', evidence: ['来源页提到「' + hit.name + '」'] } : { verdict: 'unknown', evidence: [] };
}

export async function getCoserImage(candidate, { timeoutMs = 5000, download = safeFetchBuffer, accept } = {}) {
  const { result } = await runSearchAttempt('image', Date.now() + timeoutMs, async () => {
    const { buffer } = await download(candidate.image, 8 * 1024 * 1024, { referer: candidate.page });
    if (!looksLikeImageBuffer(buffer) || (typeof accept === 'function' && !accept(buffer))) return { ok: false };
    return { ok: true, buffer };
  });
  return result?.ok ? result.buffer : null;
}

/** Search public posts and image indexes; require evidence relating each named result to the query. */
export async function findCoserAnywhere(name, opts = {}) {
  const keyword = String(name || '').trim();
  const explicit = xHandle(keyword.startsWith('@') ? keyword.slice(1) : '');
  const knownAccount = xHandle(String(opts.account || '').replace(/^@/, '')) || explicit;
  const requested = explicit || keyword;
  const named = Boolean(requested || knownAccount);
  const started = Date.now();
  // 2026-11-25：X 腿预算提上来后 28s 的总闸不够（认账号 16s + 抓图 16s），天花板放到 42s。
  const deadline = started + Math.max(1, Math.min(42000, Number(opts.budgetMs) || 18000));
  const searchDeadline = deadline - Math.min(5000, (deadline - started) / 3);
  // 【2026-11-24】X 三路统一换成 ego 版：用户搜索/媒体抓取/兜底渲染全部不碰 Chrome profile。
  // xUserMediaEgo 只回 images 字符串，而下面的 mapPosts 认 posts[]，这里补一层适配。
  const useEgoX = String(process.env.QQB_X_BACKEND || 'ego').toLowerCase() !== 'native';
  // 【2026-11-25】认账号走「ego 读 cookie → typeahead 直查」而不是 ego 渲染搜索页：
  // ego 光启动就要 11 秒，渲染搜索页再等 3.5s+选择器，一次 15-20 秒；
  // 而 typeahead 只要一份 cookie，命中后 1.4 秒就回。cookie 由 getXCookiesEgo 读一次缓存 30 分钟。
  // 拿不到 cookie 或 typeahead 401 时才回落 ego 渲染（慢，但能兜）。
  const usersViaEgoCookie = async (q, o) => {
    try {
      const c = await getXCookiesEgo({ timeoutMs: Math.max(30000, Number(o?.timeoutMs) || 0) });
      if (c && c.authToken) {
        const r = await xSearchUsersApi(q, { timeoutMs: o?.timeoutMs, cookie: c, noCache: true });
        if (r.ok) return { ...r, via: 'typeahead+ego' };
        if (r.users && !/401|403|登录态/.test(String(r.error || ''))) return r;
      }
    } catch { /* 落到 ego 渲染 */ }
    return xSearchUsersEgo(q, { timeoutMs: Math.max(30000, Number(o?.timeoutMs) || 0), noCache: true });
  };
  const xProviders = useEgoX
    ? {
        users: usersViaEgoCookie,
        media: async (h, o) => postsFromEgoMedia(h, await xUserMediaEgo(h, { timeoutMs: o?.timeoutMs, scrolls: 2, noCache: true })),
        render: async (h, o) => postsFromEgoMedia(h, await xUserMediaEgo(h, { timeoutMs: o?.timeoutMs, scrolls: 3, noCache: true }))
      }
    : { users: xSearchUsersApi, media: xUserMediaApi, render: xUserMediaRender };
  const providers = { ...xProviders,
    bing: bingImageSearch, download: safeFetchBuffer, ...opts.providers };
  const attempts = [];
  const call = async (name, cap, fn) => {
    const { attempt, result } = await runSearchAttempt(name, Math.min(searchDeadline, Date.now() + cap), fn);
    attempts.push(attempt);
    return result;
  };
  const findX = async () => {
    let handle = knownAccount;
    let displayName = '';
    if (!handle && keyword) {
      // 2026-11-25 实测结论：X 的 v1.1 typeahead 已下线（所有变体 404 / code 34），
      // ego 渲染搜索页 7.6s 能回但返回的是推荐位账号，跟搜索词无关（精确名字比对会滤掉，
      // 所以不会发错人，只是白等）。给 8000 刚好覆盖 ego 一次的启动开销，认不到就快速放弃，
      // 不拖慢必应那条真能出图的腿。
      const users = await call('x-users', 8000, (timeoutMs) => providers.users(keyword, { profileDir: opts.profileDir, timeoutMs }));
      const exact = (users?.users || []).filter((u) =>
        [u.handle, u.name].some((v) => coserNameKey(v) === coserNameKey(keyword)));
      // Multiple accounts with the same display name aren't enough to choose an identity.
      const account = exact.find((u) => coserNameKey(u.handle) === coserNameKey(keyword)) ||
        (exact.length === 1 ? exact[0] : null);
      handle = xHandle(account?.handle || '');
      displayName = account?.name || '';
    }
    if (!handle) return [];
    const mediaOptions = (timeoutMs) => ({ profileDir: opts.profileDir, timeoutMs, maxWaitMs: 0 });
    const mapPosts = (m) => (m?.posts || []).flatMap((p) => {
      if (String(p.handle || '').toLowerCase() !== handle.toLowerCase()) return [];
      return (p.images || []).map((image) => ({
        image, page: p.url, title: p.text, source: 'x', handle, displayName: p.displayName || displayName,
        verifiedSource: true, verify: 'account', query: handle
      })).filter((c) => /^https:\/\/pbs\.twimg\.com\/media\//i.test(c.image));
    });
    // 2026-11-25：媒体抓取同步收到 8000（ego 抓图 8s 起跳，认到账号时才有意义）。
    const media = await call('x-media', 8000, (timeoutMs) => providers.media(handle, mediaOptions(timeoutMs)));
    const posts = mapPosts(media);
    if (posts.length || opts.renderFallback !== true || searchDeadline - Date.now() < 2500) return posts;
    return mapPosts(await call('x-render', Math.min(Number(opts.xCapMs) || 8500, 10000),
      (timeoutMs) => providers.render(handle, { ...mediaOptions(timeoutMs), maxTweets: 4 })));
  };
  const queries = uniq(named ? [
    ...(requested ? [requested + ' cosplay'] : []),
    ...(knownAccount && coserNameKey(knownAccount) !== coserNameKey(requested) ? [knownAccount + ' cosplay'] : [requested])
  ].filter(Boolean) : ['cosplay coser'], (q) => q.toLowerCase());
  const legs = opts.x === false ? [] : [findX()];
  if (opts.bing !== false) {
    for (const [index, query] of queries.entries()) {
      legs.push((async () => {
        const found = await call('bing-' + (index + 1), 8000,
          (timeoutMs) => providers.bing(query, { count: 24, timeoutMs }));
        return (found?.images || []).filter((im) => !named ||
          [requested, knownAccount].some((n) => n && hasCoserName(im.title, n))).map((im) => ({
          ...im, image: im.url, source: 'bing', query, verify: 'unknown'
        }));
      })());
    }
  }
  const settled = await Promise.all(legs);
  const ranked = settled.flat()
    .filter((c) => /^https?:\/\//i.test(c.image || '') && !opts.exclude?.(c.image))
    .map((c) => ({ ...c, ...scoreCoserCandidate(c, requested) }))
    .sort((a, b) => Number(Boolean(b.verifiedSource)) - Number(Boolean(a.verifiedSource)) || b.score - a.score);
  const candidates = uniq(ranked, (c) => c.image).slice(0, 8);
  const ready = await selectCoserImage(candidates, {
    deadline, download: providers.download, accept: opts.accept
  });
  if (candidates.length) attempts.push({ source: 'download', ok: Boolean(ready), status: ready ? 'match' : 'error',
    error: ready ? '' : '候选图片无法下载或格式无效' });
  const best = ready?.candidate || null;
  const searched = attempts.some((a) => a.ok || a.status === 'no_match');
  return {
    ok: Boolean(best), status: best ? 'matched' : candidates.length ? 'download_failed' : searched ? 'no_match' : 'unavailable',
    best, imageBuffer: ready?.buffer, candidates, confident: Boolean(best?.verifiedSource),
    matched: Boolean(best?.verifiedSource), attempts, ms: Date.now() - started,
    error: best ? '' : candidates.length ? '找到候选，但图片暂时下载不了' : !searched ? '搜图服务暂时不可用'
      : named ? '没找到与这个名字对应的图片' : '没找到可用的 Cosplay 图片'
  };
}

export async function selectCoserImage(candidates, { deadline = Date.now() + 5000, ...opts } = {}) {
  // Try in small batches. A dead first link must not stop the next usable result.
  for (let i = 0; i < candidates.length && Date.now() < deadline; i += 3) {
    const batch = candidates.slice(i, i + 3);
    const perImage = Math.min(2600, deadline - Date.now());
    const pending = batch.map((candidate) => getCoserImage(candidate, { ...opts, timeoutMs: perImage }));
    for (let j = 0; j < batch.length; j++) {
      const buffer = await pending[j];
      if (buffer) return { candidate: batch[j], buffer };
    }
  }
  return null;
}
