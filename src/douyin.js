// 抖音视频画面直取：绕开 yt-dlp 的一条可用通路。
//
// 为什么 yt-dlp 在本机对抖音不可用（2026-10-31 实测）：
//   1. yt-dlp 的 Douyin 提取器要求 cookie jar 里有 douyin cookie（报 "Fresh cookies
//      (not necessarily logged in) are needed"），只给 --add-header "Cookie: ..." 不算数；
//   2. 一旦给 --cookies <file>，yt-dlp 退出时会**回写**该文件；而本机对这个 exe 的文件写入
//      一律 Permission denied（连 %TEMP% 里自己那份副本都写不了），于是整个进程非 0 退出，
//      上层只能看到「下载失败」。PyInstaller 早期还会直接报
//      "[PYI-xxx:ERROR] Could not create temporary directory!"。
//
// 结论：抖音这条路不能再走 yt-dlp。改成让浏览器把抖音自己的 aweme 详情接口跑出来，
// 从响应体里挖 play_addr.url_list（无水印 mp4 直链）→ 直接 https 取流 → video-frames 抽帧。
// 全程不落盘、不写文件、不需要登录态（网页版直链自带签名）。
//
// 缓存：state/douyin-play.json 存 awemeId → { urls, at }，有效期 30 分钟。
// 刷站（qq_browse）刷到的 play_addr 会顺手写进缓存，之后看同一条视频几乎秒回。

import fs from 'node:fs';
import path from 'node:path';
import { browseWithCookies } from './web-browse.js';
import { getVideoDirect } from './ego-browse.js';
import { safeFetch, safeFetchRawBuffer } from './safe-fetch.js';

export const DOUYIN_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

const CACHE_TTL_MS = 30 * 60 * 1000;
// 只认抖音自己的媒体域，避免把接口里混进来的第三方地址当成视频源去拉。
const MEDIA_HOST_RE = /(^|\.)(douyinvod\.com|douyinpic\.com|douyinstatic\.com|byteicdn\.com|bytecdntp\.com|bytedance\.com)$/i;

/** 从各种抖音链接里抠 aweme_id（视频/图文/带 modal_id 的分享页都吃）。纯短链 v.douyin.com/xxx 抠不出来，要先过 resolveDouyinUrl。 */
export function douyinAwemeId(raw) {
  const s = String(raw || '');
  const m = s.match(/\/(?:video|note|slides)\/(\d{15,25})/) || s.match(/[?&](?:aweme_id|modal_id|vid)=(\d{15,25})/);
  return m ? m[1] : '';
}

/**
 * 分享短链（https://v.douyin.com/xxxx/）自己不带 aweme_id，跟一次 30x 拿落地页 URL。
 * 落地页通常是 .../video/<id> 或带 modal_id 的分享页，douyinAwemeId 就认得出来了。
 */
export async function resolveDouyinUrl(raw, { timeoutMs = 15000, maxHops = 6 } = {}) {
  const first = String(raw || '').trim();
  if (!first) return '';
  try {
    const result = await safeFetch(first, 1024, {
      allowPorts: [80, 443],
      maxRedirects: Math.max(0, Math.min(8, Number(maxHops) || 6)),
      timeoutMs,
      userAgent: DOUYIN_UA,
      allowHost: (host) => /(^|\.)douyin\.com$/i.test(host) || /(^|\.)iesdouyin\.com$/i.test(host),
    });
    return result.url;
  } catch {
    return '';
  }
}

/** 是不是抖音站内的链接（含分享短链 v.douyin.com）。 */
export function isDouyinUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    return /(^|\.)douyin\.com$/i.test(u.hostname) || /(^|\.)iesdouyin\.com$/i.test(u.hostname);
  } catch {
    return false;
  }
}

function decodeJsonUrl(u) {
  return String(u || '')
    .replace(/\\u0026/g, '&')
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&');
}

/** 从一批接口响应体里挖无水印 mp4 直链（play_addr，其次 play_addr_lowbr）。 */
export function extractPlayUrls(apis, limit = 8) {
  const out = [];
  const seen = new Set();
  for (const api of apis || []) {
    const body = String(api?.body || '');
    if (!body || !body.includes('play_addr')) continue;
    for (const key of ['play_addr', 'play_addr_lowbr']) {
      const re = new RegExp(`"${key}":\\{"uri":"[^"]*","url_list":\\[([^\\]]+)\\]`, 'g');
      let m;
      while ((m = re.exec(body))) {
        for (const piece of m[1].split(',')) {
          const url = decodeJsonUrl(piece.trim().replace(/^"|"$/g, ''));
          if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
          try {
            const host = new URL(url).hostname;
            if (!MEDIA_HOST_RE.test(host)) continue;
          } catch { continue; }
          seen.add(url);
          out.push(url);
          if (out.length >= limit) return out;
        }
      }
    }
  }
  return out;
}

/** 从接口响应体里抠每条 aweme 的 id + 标题，用来把直链挂到具体视频上。 */
export function extractAwemes(apis, limit = 40) {
  const out = [];
  const seen = new Set();
  for (const api of apis || []) {
    const body = String(api?.body || '');
    if (!body || !body.includes('aweme_id')) continue;
    const re = /"aweme_id":"(\d{15,25})"[,}]/g;
    let m;
    while ((m = re.exec(body))) {
      const id = m[1];
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ id });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

/**
 * 从接口响应体里精确解析「某条 aweme 自己的 play_addr」。
 *
 * 为什么必须精确：抖音详情页除了主视频，还会把推荐流一起请求回来，
 * play_addr 一大堆，谁先出现谁就被当成主视频 —— 实测直接抓第一条会给出
 * **完全不相干的另一条视频**（点开影之刃零的攻略，抽出来一格子超跑）。
 * 所以先 JSON.parse，再在同一个对象里同时找 aweme_id 和 video.play_addr。
 */
export function awemePlayUrls(body, wantId) {
  const out = [];
  let json;
  try { json = JSON.parse(body); } catch { return out }
  const want = String(wantId || '');
  const seen = new Set();
  const push = (u) => {
    const url = decodeJsonUrl(u);
    if (!/^https?:\/\//i.test(url) || seen.has(url)) return;
    try { if (!MEDIA_HOST_RE.test(new URL(url).hostname)) return; } catch { return }
    seen.add(url);
    out.push(url);
  };
  const walk = (node, depth) => {
    if (!node || depth > 12 || out.length >= 6) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;
    const id = node.aweme_id ?? node.awemeId ?? node.group_id;
    if (id && (!want || String(id) === want)) {
      // bit_rate 里挂着好几档码率，按 data_size 从小到大排：体积小的够抽帧用，
      // 还避开「原片」那种几百 MB 的地址 —— 实测踩到一条 243.5MB 的，
      // 旧实现 arrayBuffer() 一口气读进来直接把整个桥接带走（code=4294967295）。
      const bitRates = Array.isArray(node.video?.bit_rate) ? node.video.bit_rate.slice() : [];
      bitRates.sort((a, b) => {
        const sa = Number(a?.play_addr?.data_size) || 0;
        const sb = Number(b?.play_addr?.data_size) || 0;
        if (!sa && !sb) return 0;
        if (!sa) return 1;   // 没有 data_size 的排最后，别让未知大小的先冲上去
        if (!sb) return -1;
        return sa - sb;
      });
      const lists = [
        ...bitRates.map((br) => br?.play_addr?.url_list),
        node.video?.play_addr?.url_list,
        node.video?.play_addr_lowbr?.url_list,
        node.video?.playAddr?.[0]?.src,
        node.play_addr?.url_list
      ];
      for (const list of lists) {
        if (Array.isArray(list)) {
          for (const u of list) if (typeof u === 'string') push(u);
        }
        else if (typeof list === 'string') push(list);
      }
    }
    for (const key of Object.keys(node)) walk(node[key], depth + 1);
  };
  walk(json, 0);
  return out;
}

/** 从与目标 aweme_id 对应的作品详情响应里提取站点拒绝原因。 */
export function awemeUnavailableReason(apis, wantId) {
  const want = String(wantId || '').trim();
  if (!/^\d{15,25}$/.test(want)) return '';
  for (const api of apis || []) {
    const body = String(api?.body || '');
    let targetRequest = false;
    try {
      const url = new URL(String(api?.url || ''));
      targetRequest = /\/aweme\/v\d+\/web\/aweme\/detail\/?$/i.test(url.pathname)
        && url.searchParams.get('aweme_id') === want;
    } catch {}
    if (!targetRequest) continue;
    let payload;
    try { payload = JSON.parse(body); } catch { continue; }
    const detail = payload?.filter_detail ?? payload?.aweme_detail?.filter_detail;
    if (!detail?.filtered && !detail?.detail_msg && !detail?.filter_reason) continue;
    const reason = String(detail.filter_reason || '').trim();
    if (reason === 'status_self_see') return '该作品因权限限制或已被删除，抖音不提供播放地址';
    const message = String(detail.detail_msg || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    return message ? `抖音返回作品不可见：${message.slice(0, 120)}` : '抖音返回该作品当前不可见';
  }
  return '';
}

/** 从详情响应提取作品标题和作者。抖音同一响应里常混有推荐作品，必须同时匹配 aweme_id。 */
export function extractDouyinMeta(apis, wantId) {
  const want = String(wantId || '').trim();
  if (!/^\d{15,25}$/.test(want)) return { title: '', author: '' };
  let found = null;
  const clean = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  const walk = (node, depth) => {
    if (!node || depth > 12 || found) return;
    if (Array.isArray(node)) { for (const item of node) walk(item, depth + 1); return; }
    if (typeof node !== 'object') return;
    const id = node.aweme_id ?? node.awemeId ?? node.group_id;
    if (id && String(id) === want) {
      const author = node.author_user_info || node.author || node.user || {};
      const share = node.share_info || {};
      const title = clean(node.desc || node.title || node.video?.desc || share.share_desc, 100);
      const name = clean(author.nickname || author.unique_id || author.short_id || node.author_name || node.nickname, 40);
      if (title || name) found = { title, author: name };
    }
    for (const key of Object.keys(node)) walk(node[key], depth + 1);
  };
  for (const api of apis || []) {
    if (found) break;
    try { walk(JSON.parse(String(api?.body || '')), 0); } catch {}
  }
  return found || { title: '', author: '' };
}

/** 把一批直链按顺序挂到 aweme 上（接口里详情对象通常按出现顺序排列，够粗略地配对）。 */
export function pairPlayUrls(apis) {
  const pairs = [];
  const seen = new Set();
  for (const api of apis || []) {
    const body = String(api?.body || '');
    if (!body || !body.includes('play_addr') || !body.includes('aweme_id')) continue;
    let json;
    try { json = JSON.parse(body); } catch { continue }
    const walk = (node, depth) => {
      if (!node || depth > 12 || pairs.length >= 40) return;
      if (Array.isArray(node)) { for (const item of node) walk(item, depth + 1); return; }
      if (typeof node !== 'object') return;
      const id = node.aweme_id ?? node.awemeId;
      if (id) {
        const list = node.video?.play_addr?.url_list || node.video?.play_addr_lowbr?.url_list;
        if (Array.isArray(list)) {
          for (const u of list) {
            const url = decodeJsonUrl(u);
            if (typeof url !== 'string' || seen.has(id + url)) continue;
            try { if (!MEDIA_HOST_RE.test(new URL(url).hostname)) continue; } catch { continue; }
            seen.add(id + url);
            pairs.push({ id: String(id), url });
            if (pairs.length >= 40) return;
          }
        }
      }
      for (const key of Object.keys(node)) walk(node[key], depth + 1);
    };
    walk(json, 0);
  }
  return pairs;
}

// ── 直链缓存 ────────────────────────────────────────────────────────────────
export function makePlayCache(file) {
  let data = {};
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { data = {}; }

  const flush = () => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(data));
    } catch {}
  };

  return {
    get(id) {
      const hit = data[String(id || '')];
      if (!hit || !Array.isArray(hit.urls) || !hit.urls.length) return null;
      if (Date.now() - Number(hit.at || 0) > CACHE_TTL_MS) return null;
      return hit.urls;
    },
    getMeta(id) {
      const hit = data[String(id || '')];
      if (!hit || Date.now() - Number(hit.at || 0) > CACHE_TTL_MS) return null;
      return hit.meta && typeof hit.meta === 'object' ? hit.meta : null;
    },
    put(id, urls, meta = null) {
      const key = String(id || '');
      if (!key || !Array.isArray(urls) || !urls.length) return;
      const old = data[key];
      data[key] = { urls: urls.slice(0, 6), at: Date.now(), ...(meta?.title || meta?.author ? { meta } : {}), ...(old?.meta && !meta ? { meta: old.meta } : {}) };
      // 顺手裁掉过期项，避免文件无限涨
      const now = Date.now();
      for (const k of Object.keys(data)) {
        if (now - Number(data[k]?.at || 0) > CACHE_TTL_MS * 4) delete data[k];
      }
      flush();
    },
    /** 批量吸收一次刷站挖到的 (awemeId, url)。 */
    absorb(pairs) {
      for (const p of pairs || []) {
        if (!p?.id || !p?.url) continue;
        const cur = data[p.id];
        const okFresh = cur && Date.now() - Number(cur.at || 0) <= CACHE_TTL_MS;
        if (okFresh && Array.isArray(cur.urls) && cur.urls.includes(p.url)) continue;
        data[p.id] = { urls: okFresh ? [p.url, ...cur.urls].slice(0, 6) : [p.url], at: Date.now() };
      }
      flush();
    },
    size() { return Object.keys(data).length; }
  };
}

// ── 取流 ────────────────────────────────────────────────────────────────────
/** 直接用 https 拉一份抖音直链（带 Referer + 桌面 UA，否则 403/空流）。 */
export async function fetchPlayUrl(url, { maxBytes = 40 * 1024 * 1024, timeoutMs = 60000 } = {}) {
  try {
    const fetched = await safeFetchRawBuffer(url, maxBytes, {
      allowPorts: [80, 443],
      timeoutMs,
      referer: 'https://www.douyin.com/',
      userAgent: DOUYIN_UA,
      allowHost: (host) => MEDIA_HOST_RE.test(host),
    });
    const buf = fetched.buffer;
    if (!buf.length) return { ok: false, error: '直链返回空流' };
    const isMp4 = buf.subarray(4, 8).toString('latin1') === 'ftyp';
    // 不是 mp4 就当失败：抖音的 play_addr 偶尔会回一页 HTML（反爬/失效），
    // 这种数据丢给 ffmpeg 只会得到一句看不懂的报错。
    if (!isMp4) return { ok: false, error: `直链拿回来的不是 mp4（开头 ${JSON.stringify(buf.subarray(0, 12).toString('latin1'))}），多半是反爬拦截或地址失效` };
    return { ok: true, buffer: buf, bytes: buf.length, mimeType: 'video/mp4' };
  } catch (error) {
    return { ok: false, error: `直链取流失败：${error?.message || error}` };
  }
}

/**
 * 抖音视频主入口：优先缓存，缓存没有再开一次浏览器把详情接口跑出来。
 * @returns {Promise<{ok:boolean, buffer?:Buffer, bytes?:number, mimeType?:string, via?:string, note?:string, error?:string}>}
 */
export async function downloadDouyinVideo(rawUrl, opts = {}) {
  const cache = opts.cache || null;
  const maxBytes = Number(opts.maxBytes) || 40 * 1024 * 1024;
  // 崩溃取证用：桥接收到 code=4294967295 时没有 JS 堆栈，只能靠「最后一行到了哪步」判断。
  const step = (m) => { try { opts.onStep?.(m); } catch {} };

  // 群里分享的八成是 https://v.douyin.com/xxxx/ 短链，URL 里根本没有 aweme_id。
  // 先跟一次 30x 到落地页（比开浏览器便宜一个数量级），落地页 URL 里就带着 /video/<id>。
  let id = douyinAwemeId(rawUrl);
  let resolvedUrl = String(rawUrl || '');
  if (!id) {
    step('短链解析开始 ' + String(rawUrl).slice(0, 80));
    resolvedUrl = await resolveDouyinUrl(rawUrl, { timeoutMs: Number(opts.resolveTimeoutMs) || 15000 });
    id = douyinAwemeId(resolvedUrl);
  }
  step('aweme_id=' + (id || '(空)'));
  // 【2026-11-19 修】图文/图集（/note/、/slides/）没有视频可下：以前拿它的 play_addr 会抽出背景音乐
  // （开头 ID3 的音频），被当成「不是 mp4」报错。这里早点识别成「不是视频」，交给上图集通道。
  const postKind = douyinPostKind(resolvedUrl);
  if (postKind === 'note' || postKind === 'slides') {
    return { ok: false, kind: 'images', error: '抖音图文/图集（/note/、/slides/），不是可下载的视频' };
  }
  const sourceUrl = () => id ? `https://www.douyin.com/video/${id}` : resolvedUrl || rawUrl;

  // 1) 缓存命中：秒回
  if (id) {
    const cached = cache?.get(id);
    const cachedMeta = cache?.getMeta?.(id) || { title: '', author: '' };
    step('缓存' + (cached ? `命中 ${cached.length} 条` : '未命中'));
    if (cached) {
      for (const u of cached.slice(0, 3)) {
        const got = await fetchPlayUrl(u, { maxBytes, timeoutMs: opts.fetchTimeoutMs || 45000 });
        if (got.ok) return { ...got, ...cachedMeta, via: 'cache', sourceUrl: sourceUrl() };
      }
    }
  }

  // 1.5) ego 后端：直接从页面 video.currentSrc 拿直链（免开原生 Chrome，2026-11-19）
  if (opts.ego && id) {
    try {
      const eg = await getVideoDirect(resolvedUrl || rawUrl, { timeoutMs: Number(opts.browseTimeoutMs) || 60000, awemeId: id });
      step('ego 取直链 ' + (eg.ok && eg.src ? 'ok' : '未成：' + String(eg.error || '').slice(0, 60)));
      if (eg.ok && eg.src && id && eg.awemeId === id) {
        const got = await fetchPlayUrl(eg.src, { maxBytes, timeoutMs: opts.fetchTimeoutMs || 45000 });
        if (got.ok) return { ...got, title: String(eg.title || '').trim(), author: String(eg.author || '').trim(), via: 'ego', sourceUrl: sourceUrl() };
        step('ego 直链取流失败：' + String(got.error || '').slice(0, 100) + '，回落原生');
      }
    } catch (e) { step('ego 异常：' + (e && e.message ? e.message : e)); }
  }

  // 2) 开浏览器跑详情页，挖 play_addr。没有 id 时直接开原始短链，让浏览器自己跟跳。
  const browser = opts.browser;
  if (!browser) return { ok: false, error: '没找到 Chrome/Edge，抖音直链解不出来' };
  const target = id ? `https://www.douyin.com/video/${id}` : String(rawUrl);
  step('开浏览器 ' + target.slice(0, 100));
  const r = await browseWithCookies(browser, target, {
    cookiesFile: opts.cookiesFile || null,
    profileDir: opts.profileDir || null,
    profileUnique: false,
    scrolls: 1,
    screenshot: false,
    timeoutMs: Number(opts.browseTimeoutMs) || 55000
  });
  if (!r.ok) return { ok: false, error: `打开抖音详情页失败：${r.error || '未知错误'}` };
  step(`浏览器回来 ok=1 接口=${(r.apis || []).length} 条 body合计=${((r.apis || []).reduce((n, a) => n + String(a?.body || '').length, 0) / 1048576).toFixed(1)}MB`);

  // 短链是浏览器跳过去的，落地页 URL 里这时才有真 id
  if (!id) {
    id = douyinAwemeId(r.url || '') || douyinAwemeId(String(r.finalUrl || ''));
    if (!id) return { ok: false, error: '短链落地页里认不出 aweme_id（可能跳到了主页/图文/已删除）' };
  }

  const pairs = pairPlayUrls(r.apis || []);
  if (pairs.length && cache) cache.absorb(pairs);
  const meta = extractDouyinMeta(r.apis || [], id);

  // 精确路线：只认「aweme_id === 这个 id」那个对象里的 play_addr。
  let exact = [];
  for (const api of r.apis || []) {
    const body = String(api?.body || '');
    if (!body.includes(id)) continue;
    exact = exact.concat(awemePlayUrls(body, id));
    if (exact.length >= 6) break;
  }
  exact = [...new Set(exact)];

  if (!exact.length) {
    const reason = awemeUnavailableReason(r.apis || [], id);
    return { ok: false, error: `抖音详情页没有目标作品的播放地址（抓到 ${(r.apis || []).length} 个接口）${reason ? '：' + reason : ''}` };
  }
  if (cache) cache.put(id, exact, meta);

  let last = null;
  for (const u of exact.slice(0, 4)) {
    const got = await fetchPlayUrl(u, { maxBytes, timeoutMs: opts.fetchTimeoutMs || 45000 });
    if (got.ok) {
      return { ...got, ...meta, via: 'browse', sourceUrl: sourceUrl() };
    }
    last = got.error;
  }
  return { ok: false, error: `挖到 ${exact.length} 条直链但都取不到流：${last || '未知原因'}` };
}
/** 判断抖音落地页是视频还是图文/图集（/note/、/slides/）。 */
export function douyinPostKind(raw) {
  const s = String(raw || '');
  if (/\/note\//i.test(s)) return 'note';
  if (/\/slides\//i.test(s)) return 'slides';
  if (/\/video\//i.test(s)) return 'video';
  return '';
}

/**
 * 从接口响应体里精确解析「某条 aweme 自己的图集地址」（图文/笔记用）。
 * 只认抖音图片域，取匹配 aweme_id（或任意）的 images / image_post_info 里的 url_list。
 */
export function awemeImageUrls(body, wantId, limit = 20) {
  const out = [];
  let json;
  try { json = JSON.parse(body); } catch { return out; }
  const want = String(wantId || '');
  const seen = new Set();
  const push = (u) => {
    const url = decodeJsonUrl(u);
    if (!/^https?:\/\//i.test(url) || seen.has(url)) return;
    try { if (!MEDIA_HOST_RE.test(new URL(url).hostname)) return; } catch { return; }
    seen.add(url);
    out.push(url);
  };
  const collectFromImage = (img) => {
    if (!img) return;
    const lists = [img.url_list, img.download_url_list, img.display_image && img.display_image.url_list,
      img.owner_watermark_image && img.owner_watermark_image.url_list, img.thumbnail && img.thumbnail.url_list];
    for (const l of lists) if (Array.isArray(l)) for (const u of l) push(u);
  };
  const walk = (node, depth) => {
    if (!node || depth > 12 || out.length >= limit) return;
    if (Array.isArray(node)) { for (const it of node) walk(it, depth + 1); return; }
    if (typeof node !== 'object') return;
    const id = node.aweme_id ?? node.awemeId ?? node.group_id;
    if (id && (!want || String(id) === want)) {
      if (Array.isArray(node.images)) for (const im of node.images) collectFromImage(im);
      const postImages = node.image_post_info && node.image_post_info.images;
      if (Array.isArray(postImages)) for (const im of postImages) { collectFromImage(im); if (im) collectFromImage(im.display_image); }
      if (Array.isArray(node.image_infos)) for (const im of node.image_infos) collectFromImage(im);
    }
    for (const key of Object.keys(node)) walk(node[key], depth + 1);
  };
  walk(json, 0);
  return out;
}

/**
 * 抖音图文/图集取图：开一页（笔记页）把接口跑出来，抽出图集直链。
 * @returns {Promise<{ok:boolean, images?:string[], title?:string, error?:string}>}
 */
export async function downloadDouyinImages(targetUrl, opts = {}) {
  const raw = String(targetUrl || '').trim();
  if (!raw) return { ok: false, error: '缺少链接' };
  const step = (m) => { try { opts.onStep?.(m); } catch {} };
  let id = douyinAwemeId(raw);
  let target = raw;
  if (!id) {
    const r0 = await resolveDouyinUrl(raw, { timeoutMs: Number(opts.resolveTimeoutMs) || 15000 });
    id = douyinAwemeId(r0);
    if (r0) target = r0;
  }
  const browser = opts.browser;
  if (!browser) return { ok: false, error: '没找到 Chrome/Edge，抖音图文解不出来' };
  step('开浏览器取图 ' + String(target).slice(0, 100));
  const r = await browseWithCookies(browser, target, {
    cookiesFile: opts.cookiesFile || null,
    profileDir: opts.profileDir || null,
    profileUnique: false,
    scrolls: 2,
    screenshot: false,
    timeoutMs: Number(opts.browseTimeoutMs) || 55000
  });
  if (!r.ok) return { ok: false, error: '打开抖音图文页失败：' + (r.error || '未知错误') };
  const limit = Math.max(1, Math.min(20, Number(opts.limit) || 9));
  let images = [];
  for (const api of r.apis || []) {
    const body = String(api?.body || '');
    if (!body || !/image|url_list/.test(body)) continue;
    if (id && !body.includes(id)) continue;
    for (const u of awemeImageUrls(body, id, limit)) if (!images.includes(u)) images.push(u);
    if (images.length >= limit) break;
  }
  if (!images.length) {
    for (const api of r.apis || []) {
      const body = String(api?.body || '');
      if (!body || !/url_list/.test(body)) continue;
      for (const u of awemeImageUrls(body, '', limit)) if (!images.includes(u)) images.push(u);
      if (images.length >= limit) break;
    }
  }
  images = images.slice(0, limit);
  step('抽出图集 ' + images.length + ' 张');
  if (!images.length) return { ok: false, error: '抖音图文页没吐出图片地址（可能是验证码/登录墙）' };
  return { ok: true, images };
}
