// 反查出处引擎适配层（2026-11-15 新增）
//
// 为什么要有这一层：原来 lookupImage 只有 Bing / Yandex / Lens 三条腿，而 2026-11-15 实测：
//   · 谷歌 Lens（真浏览器）19.7s 后仍是 challenge 人机挑战页，handles=0 → 不可用
//   · Yandex JSON 形态回 631 字节空块（无 cbir_id），HTML 形态 0 站点 → 不可用
//   · 百度识图 fetch 直连（即使带 BAIDUID）→ {"status":1,"msg":"Reject"}
//   · IQDB 超时、ascii2d 403
//   · SauceNAO 200 / 2.5s / 24 结果块 → **可用**，二次元出处（画师 / pixiv 作品号 / 推特）最准
// 所以这里补上真正能用的引擎，并把已废的两条腿默认关掉，不再让群里白等十几秒。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { openChrome } from './cdp-lite.js';
import { baiduImageUploadEgo } from './baidu-ego.js';
import { httpPost } from './http-client.js';
import { findBrowser } from './web-read.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const STATE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'state');
const TRACE_QUOTA_FILE = path.join(STATE_DIR, 'trace-moe-quota.json');

export function imageUploadFile(buffer, field) {
  const type = buffer[0] === 0xff ? 'jpeg'
    : buffer[0] === 0x47 ? 'gif' : buffer[0] === 0x52 ? 'webp' : 'png';
  return { field, filename: 'lookup.' + type, type: 'image/' + type, buffer };
}

function unesc(s) {
  return String(s ?? '')
    .replace(/&quot;/g, '"').replace(/&#34;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ');
}
function stripTags(s) {
  return unesc(String(s ?? '').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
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

/** Buffer / Uint8Array / 本地路径 → Buffer。 */
export function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input);
  if (typeof input === 'string' && input) {
    try { return fs.readFileSync(input); } catch { return null; }
  }
  return null;
}

// ── SauceNAO（saucenao）────────────────────────────────────────────────────
// 命中率最高、而且免费无需 key。有速率限制（官方约每 30 秒 4 次），所以做全局节流。
let saucenaoLastAt = 0;
let saucenaoCoolingUntil = 0;
const SAUCENAO_MIN_GAP = 2200;

/**
 * 反查二次元插画/同人图出处。
 * 返回 { ok, results:[{similarity,title,url,artist,artistUrl,source,pixivId,handle}], best, ms, error }
 */
export async function saucenaoSearch(input, opts = {}) {
  const buf = toBuffer(input);
  if (!buf?.length) return { ok: false, error: '图片数据为空', results: [], ms: 0 };
  const minSim = Number(opts.minSimilarity) || 50;
  const started = Date.now();
  const deadline = started + (Number(opts.timeoutMs) || 9500);
  if (started < saucenaoCoolingUntil) {
    return { ok: false, status: 'rate_limited', error: 'SauceNAO 限速冷却中', results: [], ms: 0 };
  }
  const gap = SAUCENAO_MIN_GAP - (Date.now() - saucenaoLastAt);
  if (gap > 0) {
    if (gap + 500 >= deadline - Date.now()) return { ok: false, status: 'rate_limited', error: 'SauceNAO 请求间隔过短', results: [], ms: 0 };
    saucenaoLastAt = Date.now() + gap;
    await new Promise((r) => setTimeout(r, gap));
  } else {
    saucenaoLastAt = Date.now();
  }
  if (Date.now() < saucenaoCoolingUntil) {
    return { ok: false, status: 'rate_limited', error: 'SauceNAO 限速冷却中', results: [], ms: Date.now() - started };
  }
  let html = '';
  try {
    // 走统一客户端：saucenao 是境外站，系统代理模式下裸 fetch POST 必然失败。
    const res = await httpPost('https://saucenao.com/search.php', {
      fields: { db: String(opts.db ?? 999) },
      file: imageUploadFile(buf, 'file'),
      referer: 'https://saucenao.com/',
      timeoutMs: Math.max(1, deadline - Date.now())
    });
    if (res.status === 429) saucenaoCoolingUntil = Date.now() + 30000;
    if (!res.ok) return { ok: false, status: res.status === 429 ? 'rate_limited' : 'error', error: res.error || 'HTTP ' + res.status, results: [], ms: Date.now() - started };
    html = res.body;
  } catch (error) {
    return { ok: false, error: '请求失败：' + String(error?.message ?? error).slice(0, 100), results: [], ms: Date.now() - started };
  }
  if (/Too many requests|rate limit|Search limite?d/i.test(html)) {
    saucenaoCoolingUntil = Date.now() + 30000;
    return { ok: false, status: 'rate_limited', error: 'SauceNAO 限速了', results: [], ms: Date.now() - started };
  }
  const results = [];
  for (const block of html.split('<div class="result">').slice(1)) {
    const chunk = block.slice(0, 4000);
    const simM = /resultsimilarityinfo">([\d.]+)%/.exec(chunk);
    if (!simM) continue;
    const similarity = Number(simM[1]);
    if (!(similarity >= minSim)) continue;
    const titleM = /resulttitle"><strong><a href="([^"]+)"[^>]*>([\s\S]{0,300}?)<\/a>/.exec(chunk);
    const creatorM = /<strong>\s*(?:Creator|Author|Member|Artist)\s*:?\s*<\/strong>\s*<a[^>]*href="([^"]*)"[^>]*>([\s\S]{0,120}?)<\/a>/i.exec(chunk);
    const indexM = /title="Index #\d+: ([^"-]{2,20})\s*-/.exec(chunk);
    const url = titleM ? unesc(titleM[1]) : '';
    const title = titleM ? stripTags(titleM[2]) : '';
    const artist = creatorM ? stripTags(creatorM[2]) : '';
    const artistUrl = creatorM ? unesc(creatorM[1]) : '';
    const links = uniqBy([...chunk.matchAll(/\bhref="([^"]+)"/g)].map((m) => unesc(m[1])), (link) => link).slice(0, 20);
    const pixivM = /pixiv\.net\/(?:[a-z]{2}\/)?artworks\/(\d+)/i.exec(url + ' ' + title)
      || /Pixiv #(\d+)/i.exec(title)
      || /pixiv #(\d+)/i.exec(chunk);
    const handleM = /(?:twitter|x)\.com\/([A-Za-z0-9_]{2,20})/.exec(url + ' ' + artistUrl);
    results.push({
      similarity,
      title,
      url: pixivM ? 'https://www.pixiv.net/artworks/' + pixivM[1] : url,
      artist,
      artistUrl,
      links,
      source: indexM ? indexM[1].trim() : '',
      pixivId: pixivM ? pixivM[1] : '',
      handle: handleM ? handleM[1] : ''
    });
  }
  const sorted = results.sort((a, b) => b.similarity - a.similarity);
  const best = sorted.find((r) => r.url || r.title || r.artist || r.pixivId) || null;
  return {
    ok: Boolean(best),
    status: best ? 'match' : /resultsimilarityinfo|No (?:results|matches)/i.test(html) ? 'no_match' : 'error',
    results: uniqBy(sorted, (r) => r.url || r.title).slice(0, 6),
    best,
    // 只有高相似度才敢当"就是这张"用；50~70% 之间只当"可能是同一作者"
    confident: Boolean(best && best.similarity >= Number(opts.strongAt ?? 80)),
    ms: Date.now() - started,
    error: best ? '' : 'SauceNAO 没给出匹配结果'
  };
}

// ── 百度识图（真浏览器上传）────────────────────────────────────────────────
/**
 * 百度识图上传反查。国内真人图（微博/小红书图）它命中率最高，
 * 但 fetch 直连必被 Reject，只能起真浏览器把文件塞进 file input。
 * 返回 { ok, href, sources:[{url,text}], text, error }。
 */
let baiduBusy = false;
export async function baiduImageUpload(input, opts = {}) {
  const buf = toBuffer(input);
  if (!buf || buf.length < 2000) return { ok: false, error: '图片数据为空或太小', sources: [] };
  // ego 优先（真浏览器上传腿迁 ego），失败再回落原生 CDP
  if (opts.ego !== false) {
    try {
      const eg = await baiduImageUploadEgo(buf, opts);
      if (eg && (eg.ok || eg.guess)) return { ...eg, via: 'ego:graph.baidu.com' };
    } catch { /* 回落原生 */ }
  }
  const browserPath = opts.browserPath || findBrowser();
  if (!browserPath) return { ok: false, error: '没找到本机 Chrome/Edge', sources: [] };
  const tmpDir = path.join(STATE_DIR, 'tmp');
  let tmpFile = '';
  let chrome = null;
  const started = Date.now();
  const deadline = started + (Number(opts.timeoutMs) || 12000);
  if (baiduBusy) return { ok: false, status: 'busy', error: '百度识图已有查询在运行', sources: [] };
  baiduBusy = true;
  let timer;
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    tmpFile = path.join(tmpDir, 'baidu-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6) + '-' + imageUploadFile(buf).filename);
    fs.writeFileSync(tmpFile, buf);
    chrome = await openChrome({ browserPath, profileDir: path.join(os.tmpdir(), 'qqb-lookup-profile'), timeoutMs: Math.max(1, deadline - Date.now()) });
    timer = setTimeout(() => { try { chrome.close(); } catch {} }, Math.max(1, deadline - Date.now()));
    const { send } = chrome;
    await send('Page.enable');
    await send('Runtime.enable');
    await send('DOM.enable');
    await send('Page.navigate', { url: 'https://graph.baidu.com/pcpage/index?tpl_from=pc' });
    // 等页面出 file input
    let nodeId = 0;
    while (!nodeId && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 400));
      try {
        const doc = await send('DOM.getDocument', { depth: -1, pierce: true });
        const q = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: 'input[type=file]' });
        nodeId = q && q.nodeId ? q.nodeId : 0;
      } catch { /* 再等 */ }
    }
    if (!nodeId) return { ok: false, error: '百度识图页面上没找到文件输入框（页面结构可能变了）', sources: [], ms: Date.now() - started };
    await send('DOM.setFileInputFiles', { nodeId, files: [tmpFile] });
    // 等跳转到 /s? 结果页
    let href = '';
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        const r = await send('Runtime.evaluate', { expression: 'location.href', returnByValue: true });
        href = String(r?.result?.value || '');
        if (/graph\.baidu\.com\/s\?/.test(href)) break;
      } catch { /* 导航中 */ }
    }
    if (!/graph\.baidu\.com\/s\?/.test(href)) {
      return { ok: false, error: '上传后没跳转到结果页（可能是识别失败或被风控）', sources: [], href, ms: Date.now() - started };
    }
    // 结果卡片是异步渲染的：必须等 innerText 里出现「图片来源 / 相似图片 / 图中可能是」再取，
    // 早一步只能拿到空壳（2026-11-15 实测：等早了 sources=0，页面 67KB 却一条来源都没有）。
    let inner = '';
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 600));
      try {
        const r = await send('Runtime.evaluate', { expression: 'document.body ? document.body.innerText : ""', returnByValue: true });
        inner = String(r?.result?.value || '');
        if (/图片来源|相似图片|图中(?:可能|是)/.test(inner) && inner.length > 120) break;
      } catch { /* 再等 */ }
    }
    // ① 结论行：百度识图会直接写「图中可能是鲸鱼娘」
    const guessM = /图中(?:可能|大概)?是\s*([^\n]{1,40})/.exec(inner);
    const guess = guessM ? guessM[1].trim() : '';
    // ② 来源站：innerText 里「图片来源」到「相似图片」之间是「标题 / 站点名」成对出现
    const lines = inner.split('\n').map((x) => x.trim()).filter(Boolean);
    const startIdx = lines.findIndex((x) => x === '图片来源');
    let endIdx = -1;
    if (startIdx >= 0) {
      for (let i = startIdx + 2; i < lines.length; i += 1) {
        if (/相似图片|相关商品|辅助模式/.test(lines[i])) { endIdx = i; break; }
      }
    }
    const pairs = [];
    if (startIdx >= 0) {
      const slice = lines.slice(startIdx + 1, endIdx > startIdx ? endIdx : startIdx + 13);
      for (let i = 0; i + 1 < slice.length; i += 2) pairs.push({ title: slice[i], site: slice[i + 1] });
    }
    // Only associate links present on the matching source card; page-wide links can be ads.
    const anchors = await send('Runtime.evaluate', {
      expression: 'Array.from(document.querySelectorAll("a[href]"), a => ({title: a.innerText.trim(), url: a.href})).filter(a => a.title)',
      returnByValue: true
    }).catch(() => null);
    const links = anchors?.result?.value || [];
    const sources = pairs.slice(0, 10).map((p) => ({
      ...p, url: links.find((a) => a.title === p.title && /^https?:/i.test(a.url) &&
        !/^(?:https?:\/\/)([^/]+\.)?baidu\.com(?:\/|$)/i.test(a.url))?.url || ''
    }));
    return {
      ok: Boolean(guess) || sources.length > 0,
      guess,
      href,
      sources,
      text: inner.slice(0, 600),
      via: 'browser:graph.baidu.com',
      ms: Date.now() - started,
      error: sources.length || guess ? '' : '结果页里没解析出结论或来源（可能识别失败）'
    };
  } catch (error) {
    return { ok: false, error: '百度识图失败：' + String(error?.message ?? error).slice(0, 120), sources: [], ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
    if (chrome) { try { chrome.close(); } catch { /* 已关 */ } }
    if (tmpFile) { try { fs.unlinkSync(tmpFile); } catch { /* 清不掉算了 */ } }
    baiduBusy = false;
  }
}


// ── ascii2d（2026-11-15 招一：二次元专杀，免费无 key）──────────────────────────
// 为什么补这条：SauceNAO 一没匹配，整条链路就只剩百度识图（真人向），
// 二次元同人/表情包在那边基本等于瞎。ascii2d 是日本站的二次元反查，
// 特点是它能直接把**推特原帖**列出来（带 @handle 和 status id），
// 这正是「找鸡」最缺的一步——从图直接落到人。
/** 解析 ascii2d 结果页 HTML（HTTP 与浏览器两条路共用）。 */
function parseAscii2dHtml(html, started, finalUrl = '') {
  const handles = [];
  const matches = [];
  for (const m of String(html || '').matchAll(/https?:\/\/(?:www\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{2,20})\/status\/(\d+)/g)) {
    if (!handles.some((h) => h.toLowerCase() === m[1].toLowerCase())) handles.push(m[1]);
    matches.push({ kind: 'twitter', handle: m[1], tweetId: m[2], url: m[0] });
  }
  for (const m of String(html || '').matchAll(/https?:\/\/(?:www\.)?(?:danbooru\.donmai\.us|gelbooru\.com|yande\.re|konachan\.com|pixiv\.net)[^"'\s<>]*/gi)) {
    if (!matches.some((x) => x.url === m[0])) matches.push({ kind: 'art', url: m[0] });
  }
  return {
    ok: handles.length + matches.length > 0,
    handles: handles.slice(0, 5),
    matches: matches.slice(0, 10),
    url: finalUrl,
    ms: Date.now() - started
  };
}

/**
 * ascii2d 走真浏览器（2026-11-15）。
 *
 * 为什么必须这样：ascii2d 前面挂着 Cloudflare 人机挑战，裸 POST 一律 403
 * （返回的是「Just a moment...」那一页），带 cookie/referer 也没用——实测 curl
 * 拿到 714KB 的挑战页、状态码 403。真浏览器能自己过 JS 挑战，之后上传才会成功。
 * 代价是一次多开几秒浏览器，但它是唯一能「从图直接落到推特原帖」的免费引擎。
 */
export async function ascii2dByBrowser(input, opts = {}) {
  const buf = toBuffer(input);
  if (!buf || buf.length < 2000) return { ok: false, error: '图片数据为空或太小', handles: [], matches: [], ms: 0 };
  const browserPath = opts.browserPath || findBrowser();
  if (!browserPath) return { ok: false, error: '没找到本机 Chrome/Edge', handles: [], matches: [], ms: 0 };
  const tmpDir = path.join(STATE_DIR, 'tmp');
  let tmpFile = '';
  let chrome = null;
  const started = Date.now();
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    tmpFile = path.join(tmpDir, 'a2d-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6) + '.png');
    fs.writeFileSync(tmpFile, buf);
    chrome = await openChrome({ browserPath, profileDir: path.join(os.tmpdir(), 'qqb-lookup-profile'), timeoutMs: Number(opts.timeoutMs) || 45000 });
    const { send } = chrome;
    await send('Page.enable');
    await send('Runtime.enable');
    await send('DOM.enable');
    await send('Page.navigate', { url: 'https://ascii2d.net/' });
    // 等 Cloudflare 挑战过掉、页面上出现上传框
    let nodeId = 0;
    for (let i = 0; i < 50 && !nodeId; i += 1) {
      await new Promise((r) => setTimeout(r, 400));
      try {
        const doc = await send('DOM.getDocument', { depth: -1, pierce: true });
        const q = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: 'input[type=file]' });
        nodeId = q && q.nodeId ? q.nodeId : 0;
      } catch { /* 挑战还没过 */ }
    }
    if (!nodeId) return { ok: false, error: 'ascii2d 上传框一直没出现（人机挑战没过去）', handles: [], matches: [], ms: Date.now() - started };
    await send('DOM.setFileInputFiles', { nodeId, files: [tmpFile] });
    // 上传后会跳 /search/<hash>。原来只认纯 hex 的 hash，实际 hash 可能带别的字符，
    // 于是永远匹配不上、白等到超时（2026-11-15 实测 22 秒白等）。
    // 现在放宽判据：只要离开首页进入 /search/ 就算到站，并且每轮先看页面里有没有结果条目。
    let html = '';
    let finalUrl = '';
    for (let i = 0; i < 24; i += 1) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        const r = await send('Runtime.evaluate', { expression: 'location.href', returnByValue: true });
        finalUrl = String(r?.result?.value || '');
        const onResult = /ascii2d\.net\/search\//i.test(finalUrl);
        if (onResult) {
          const h = await send('Runtime.evaluate', { expression: 'document.documentElement.outerHTML', returnByValue: true });
          html = String(h?.result?.value || '');
          // 有 item-box / twitter 链接就说明结果已经渲染出来了，立刻收工
          if (/item-box|twitter\.com\/[A-Za-z0-9_]+\/status|danbooru|pixiv\.net/i.test(html)) break;
        }
      } catch { /* 导航中 */ }
    }
    if (!html) return { ok: false, error: 'ascii2d 没跳到结果页（超时）', handles: [], matches: [], ms: Date.now() - started };
    const parsed = parseAscii2dHtml(html, started, finalUrl);
    return { ...parsed, via: 'browser:ascii2d.net' };
  } catch (error) {
    return { ok: false, error: 'ascii2d 浏览器失败：' + String(error?.message ?? error).slice(0, 120), handles: [], matches: [], ms: Date.now() - started };
  } finally {
    if (chrome) { try { chrome.close(); } catch { /* 已关 */ } }
    if (tmpFile) { try { fs.unlinkSync(tmpFile); } catch { /* 清不掉算了 */ } }
  }
}

export async function ascii2dSearch(input, opts = {}) {
  const buf = toBuffer(input);
  if (!buf || buf.length < 2000) return { ok: false, error: '图片数据为空或太小', handles: [], matches: [], ms: 0 };
  const started = Date.now();
  let res;
  try {
    res = await httpPost('https://ascii2d.net/search/file', {
      file: { field: 'file', filename: 'lookup.png', type: 'image/png', buffer: buf },
      referer: 'https://ascii2d.net/',
      timeoutMs: Number(opts.timeoutMs) || 25000
    });
  } catch (error) {
    return { ok: false, error: '请求失败：' + String(error?.message ?? error).slice(0, 100), handles: [], matches: [], ms: Date.now() - started };
  }
  // 403 / 挑战页 → 立刻改走真浏览器（这是 ascii2d 的常态，不是异常）
  const body = String(res?.body || '');
  if (!res || !res.ok || /Just a moment|cf-browser-verification|challenge-platform/i.test(body)) {
    if (opts.browser === false) {
      return { ok: false, error: 'HTTP ' + (res?.status || 0) + '（Cloudflare 挑战，已禁用浏览器回落）', handles: [], matches: [], ms: Date.now() - started };
    }
    return ascii2dByBrowser(buf, opts);
  }
  const parsed = parseAscii2dHtml(body, started, res.finalUrl || '');
  if (!parsed.ok && /no (?:match|result)|該当[^<]{0,10}(?:あり|なし)/i.test(body)) {
    return { ...parsed, error: 'ascii2d 没有匹配结果' };
  }
  return parsed;
}

// ── IQDB（2026-11-15 招一：二次元图库反查）─────────────────────────────────────
// 它比对 danbooru/gelbooru/konachan 那批图库，给出相似度 + 作品/角色 tag。
// 对「同人插画、表情包、番剧截图」比百度准得多，拿到的 tag 还能反哺搜索。
export async function iqdbSearch(input, opts = {}) {
  const buf = toBuffer(input);
  if (!buf || buf.length < 2000) return { ok: false, error: '图片数据为空或太小', matches: [], ms: 0 };
  const started = Date.now();
  let res;
  try {
    res = await httpPost('https://iqdb.org/', {
      file: { field: 'file', filename: 'lookup.png', type: 'image/png', buffer: buf },
      referer: 'https://iqdb.org/',
      timeoutMs: Number(opts.timeoutMs) || 25000
    });
  } catch (error) {
    return { ok: false, error: '请求失败：' + String(error?.message ?? error).slice(0, 100), matches: [], ms: Date.now() - started };
  }
  if (!res || !res.ok) return { ok: false, error: 'HTTP ' + (res?.status || 0), matches: [], ms: Date.now() - started };
  const html = String(res.body || '');
  if (/No relevant matches|No results|Could not find/i.test(html)) {
    return { ok: false, error: 'IQDB 没有匹配结果', matches: [], ms: Date.now() - started };
  }
  const minSim = Number(opts.minSimilarity) || 70;
  const matches = [];
  for (const block of html.split('<div>').slice(1)) {
    const chunk = block.slice(0, 3000);
    const simM = /(\d{1,3})\s*%/.exec(chunk);
    if (!simM) continue;
    const similarity = Number(simM[1]);
    if (!(similarity >= minSim)) continue;
    const svcM = /<th>([A-Za-z][A-Za-z0-9 ._-]{2,24})<\/th>/.exec(chunk);
    const linkM = /<a href="([^"]+)"/.exec(chunk);
    const tagsM = /Tags<\/th>\s*<td[^>]*>([\s\S]{0,300}?)<\/td>/i.exec(chunk);
    matches.push({
      service: svcM ? stripTags(svcM[1]) : '',
      similarity,
      url: linkM ? unesc(linkM[1]) : '',
      tags: tagsM ? stripTags(tagsM[1]).slice(0, 200) : ''
    });
  }
  return { ok: matches.length > 0, matches: matches.slice(0, 6), ms: Date.now() - started };
}


// ── trace.moe（2026-11-15 招四：动画截图按帧匹配）──────────────────────────────
// 只对「动画截图」有效，但它能把结论精确到「哪部番 第几集 第几秒」，
// 比从来源站标题里猜人名可靠得多。免费、无 key、JSON 接口。
// 限速保守：免费额度按分钟算，所以只在前面的腿全都没结果时才会调用。

let traceMoeLastAt = 0;
let traceMoeCoolingUntil = 0;
export async function traceMoeSearch(input, opts = {}) {
  const buf = toBuffer(input);
  if (!buf?.length) return { ok: false, error: '图片数据为空', results: [] };
  try {
    traceMoeCoolingUntil = Math.max(traceMoeCoolingUntil, Number(JSON.parse(fs.readFileSync(TRACE_QUOTA_FILE, 'utf8')).until) || 0);
  } catch {}
  if (Date.now() < traceMoeCoolingUntil) {
    return { ok: false, status: 'rate_limited', error: 'trace.moe 额度冷却中', results: [] };
  }
  const started = Date.now();
  const timeoutMs = Number(opts.timeoutMs) || 8000;
  const gap = Math.max(0, (Number(opts.minGapMs) || 4000) - (started - traceMoeLastAt));
  if (gap > 0) return { ok: false, status: 'rate_limited', error: 'trace.moe 请求间隔过短', results: [] };
  traceMoeLastAt = started;
  const res = await httpPost('https://api.trace.moe/search?anilistInfo&cutBorders', {
    file: imageUploadFile(buf, 'image'),
    referer: 'https://trace.moe/',
    timeoutMs
  });
  let data;
  try { data = JSON.parse(res.body); } catch {}
  const error = data?.error || res.error || ('HTTP ' + res.status);
  if ([402, 429].includes(res.status) || (data?.error && /quota/i.test(data.error))) {
    traceMoeCoolingUntil = Date.now() + (res.status === 429 ? 60000 : 3 * 3600e3);
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      const tmp = TRACE_QUOTA_FILE + '.tmp-' + process.pid;
      fs.writeFileSync(tmp, JSON.stringify({ until: traceMoeCoolingUntil }));
      fs.renameSync(tmp, TRACE_QUOTA_FILE);
    } catch {}
    return { ok: false, status: 'rate_limited', error: 'trace.moe 额度冷却中', results: [] };
  }
  if (!res.ok || data?.error || !Array.isArray(data?.result)) {
    return { ok: false, status: 'error', error, results: [] };
  }
  const results = data.result.flatMap((r) => {
    const sim = Number(r?.similarity);
    const an = r?.anilist;
    const title = an?.title;
    if (!(sim >= (opts.minSimilarity ?? 0.85)) || !title || !Object.values(title).some(Boolean)) return [];
    return [{
      similarity: Math.round(sim * 1000) / 1000, confidence: 'high', title,
      episode: r.episode ?? null, at: typeof r.from === 'number' ? Math.floor(r.from / 60) + ':' + String(Math.floor(r.from % 60)).padStart(2, '0') : null,
      from: r.from, to: r.to, anilist: an.id ?? null, isAdult: an.isAdult ?? null,
      image: r.image || '', video: r.video || ''
    }];
  }).sort((a, b) => b.similarity - a.similarity).slice(0, 3);
  return { ok: results.length > 0, status: results.length ? 'match' : 'no_match', results, ms: Date.now() - started };
}

/**
 * 读反查引擎的 API key（2026-11-15）。
 * 为什么放配置里而不是写死：这两个引擎是付费/限额服务，key 属于凭据，
 * 换 key 不该改代码。优先级：函数 opts.apiKey > config.json > 环境变量。
 */
function readEngineKeys() {
  let cfg = {};
  try {
    const raw = fs.readFileSync(path.join(STATE_DIR, '..', 'config.json'), 'utf8').replace(/^\uFEFF/, '');
    cfg = JSON.parse(raw);
  } catch { /* 没配置就返回空，由调用方报「未配置」 */ }
  const sec = (cfg && cfg.imageLookup) || {};
  return {
    googleVision: String(sec.googleVisionKey || process.env.GOOGLE_VISION_KEY || '').trim(),
    azureVision: String(sec.azureVisionKey || process.env.AZURE_VISION_KEY || '').trim()
  };
}

/**
 * Google Cloud Vision —— Web Detection（2026-11-15 接入）。
 *
 * 为什么是它：2026-11-15 实测下来，免费的以图搜图引擎全死了（ascii2d / IQDB / TinEye
 * 一律 Cloudflare「Just a moment」，Google Lens 与 Yandex 人机挑战），能通的必应对
 * 人物图按配色跑偏（一张 cos 写真被认成「视觉搜索」这个产品概念）、百度只回
 * 「相似图里出现过的人」而不是结论。我们缺的正是它：**这张图出现在哪些页面上**。
 * Web Detection 直接回 pagesWithMatchingImages（含图页面）+ webEntities（实体及置信度）
 * + bestGuessLabels，页面标题通常就写着是谁/什么作品。
 *
 * 免费额度：每月前 1000 次。key 填 config.json → imageLookup.googleVisionKey。
 */
export async function googleVisionWebDetection(input, opts = {}) {
  const empty = { entities: [], pages: [], similar: [], labels: [] };
  const key = String(opts.apiKey || readEngineKeys().googleVision || '');
  if (!key) return { ok: false, error: '未配置 Google Vision key（config.json → imageLookup.googleVisionKey）', ...empty, ms: 0 };
  const buf = toBuffer(input);
  if (!buf || buf.length < 500) return { ok: false, error: '图片数据为空或太小', ...empty, ms: 0 };
  const started = Date.now();
  try {
    const res = await fetch('https://vision.googleapis.com/v1/images:annotate?key=' + encodeURIComponent(key), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requests: [{
          image: { content: buf.toString('base64') },
          features: [{ type: 'WEB_DETECTION', maxResults: 30 }]
        }]
      }),
      signal: AbortSignal.timeout(Number(opts.timeoutMs) || 20000)
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* 非 JSON，下面统一报错 */ }
    const apiErr = data?.responses?.[0]?.error?.message || data?.error?.message || '';
    if (apiErr) return { ok: false, error: String(apiErr).slice(0, 180), ...empty, ms: Date.now() - started };
    if (!res.ok) return { ok: false, error: 'HTTP ' + res.status, ...empty, ms: Date.now() - started };
    const web = (data?.responses?.[0]?.webDetection) || {};
    const entities = (web.webEntities || [])
      .filter((e) => e && e.description)
      .map((e) => ({ name: String(e.description), score: Number(e.score) || 0 }));
    const pages = (web.pagesWithMatchingImages || []).map((p) => ({
      url: String(p.url || ''),
      title: String(p.pageTitle || ''),
      fullMatches: (p.fullMatchingImages || []).map((i) => String(i.url || '')).filter(Boolean),
      partialMatches: (p.partialMatchingImages || []).map((i) => String(i.url || '')).filter(Boolean)
    }));
    const similar = (web.visuallySimilarImages || []).map((i) => String(i.url || '')).filter(Boolean);
    const labels = (web.bestGuessLabels || []).map((l) => String(l.label || '')).filter(Boolean);
    return {
      ok: Boolean(entities.length || pages.length || similar.length || labels.length),
      status: entities.length || pages.length || similar.length || labels.length ? 'match' : 'no_match',
      entities,
      pages,
      similar,
      labels,
      ms: Date.now() - started
    };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error).slice(0, 180), ...empty, ms: Date.now() - started };
  }
}

export default { saucenaoSearch, baiduImageUpload, ascii2dSearch, ascii2dByBrowser, iqdbSearch, traceMoeSearch, googleVisionWebDetection, toBuffer };
