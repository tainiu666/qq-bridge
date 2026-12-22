// 网图直看 / 图片搜索：让模型**不需要本地下载**就能看互联网上的图。
//
// 为什么需要：模型只能看"消息里带的图像"，看不见网页里的 <img>。群友丢一句
// "搜张菲比的官方立绘"时，光靠文字搜索结果它永远不知道那图长什么样。所以要有两条路：
//   1) image_search：给你一批候选图的**直链**（标题/尺寸/来源页），不是文字描述；
//   2) image_view  ：抓这条直链的字节 → 归一化（缩到 1280 长边/1MiB 以内）→
//                    以 MCP image content 返回，模型直接"看见"。
//
// 安全边界：
// - image_search 只请求固定的两个图片搜索端点（360 图片 JSON / 必应图片 HTML）；
// - image_view 走 safeFetchBuffer：只允许 http(s)、禁内网/环回、逐跳校验重定向、限量读取；
// - 只放行 Referer 一种自定义头（故意不带 Cookie，避免把登录态发到第三方图床）。
import { safeFetchBuffer } from './safe-fetch.js';
import { safeFetch } from './safe-fetch.js';
import dns from 'node:dns';
import { MEDIA_DEFAULTS, normalizeImageForModel, sniffImage } from './media-normalize.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36';
const MAX_DOWNLOAD_BYTES = 8 * 1024 * 1024;

export const IMAGE_DEFAULTS = Object.freeze({
  limit: 8,
  maxLimit: 20,
  timeoutMs: 15000,
  // 交给 DSH 的单图上限沿用媒体链路的口径（1 MiB / 长边 1280）：既能看清脸，又不炸上下文。
  maxModelBytes: MEDIA_DEFAULTS.maxModelBytes,
  maxLongEdge: MEDIA_DEFAULTS.maxLongEdge
});

function clampLimit(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(IMAGE_DEFAULTS.maxLimit, Math.floor(n)));
}

async function fetchText(url, { timeoutMs = IMAGE_DEFAULTS.timeoutMs, headers = null } = {}) {
  const result = await safeFetch(url, 2 * 1024 * 1024, {
    timeoutMs,
    headers: {
      'user-agent': UA,
      accept: 'text/html,application/json,*/*;q=0.8',
      'accept-language': 'zh-CN,zh;q=0.9',
      ...(headers ?? {})
    },
    lookup: dns.promises.lookup,
    allowHost: (host) => host === 'image.so.com' || host === 'cn.bing.com'
  });
  return { status: result.statusCode, text: result.body, url: result.url };
}

const clean = (value, max = 200) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const num = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};

/** 360 图片搜索：返回 JSON，字段 img / thumb / title / link / dspurl，中文二次元命中率高。 */
async function searchSo360(query, limit) {
  const url = 'https://image.so.com/j?q=' + encodeURIComponent(query) + '&src=srp&sn=0&pn=' + limit;
  const { status, text } = await fetchText(url);
  if (status !== 200) throw new Error('360 图片 HTTP ' + status);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('360 图片返回的不是 JSON（可能被风控）');
  }
  const list = Array.isArray(data?.list) ? data.list : [];
  return list
    .map((it) => ({
      title: clean(it?.title || it?.litetitle, 120),
      imageUrl: clean(it?.img, 600),
      thumbUrl: clean(it?.thumb || it?.thumb_bak, 600),
      width: num(it?.width),
      height: num(it?.height),
      site: clean(it?.dspurl || it?.site, 80),
      pageUrl: clean(it?.link, 600)
    }))
    .filter((it) => /^https?:\/\//i.test(it.imageUrl) || /^https?:\/\//i.test(it.thumbUrl));
}

// 备用 JSON 里的 URL 可能带 JSON 转义（\/、\u0026 等），解析前先还原。
const decodeJsonUrl = (value, max = 600) => {
  const raw = clean(value, max);
  try {
    return clean(JSON.parse('"' + raw + '"'), max);
  } catch {
    return clean(raw.replace(/\\\//g, '/'), max);
  }
};

/** 必应图片（HTML 异步列表）：murl 是原图，turl 是缩略图。360 挂了时兜底。 */
async function searchBing(query, limit) {
  const url = 'https://cn.bing.com/images/search?q=' + encodeURIComponent(query) + '&form=HDRSC2&first=1';
  const { status, text } = await fetchText(url, { headers: { referer: 'https://cn.bing.com/images/' } });
  if (status !== 200) throw new Error('必应图片 HTTP ' + status);
  const out = [];
  const seen = new Set();
  const push = (murl, turl, title, pageUrl) => {
    const image = decodeJsonUrl(murl, 600);
    const thumb = decodeJsonUrl(turl, 600);
    const page = decodeJsonUrl(pageUrl, 600);
    const key = image.toLowerCase();
    if (!/^https?:\/\//i.test(image) || seen.has(key) || out.length >= limit) return;
    seen.add(key);
    let site = '';
    try { site = new URL(page || image).hostname; } catch {}
    out.push({
      title: clean(title, 120),
      imageUrl: image,
      thumbUrl: /^https?:\/\//i.test(thumb) ? thumb : image,
      width: 0,
      height: 0,
      site,
      pageUrl: /^https?:\/\//i.test(page) ? page : ''
    });
  };
  // 必应把每条结果塞在 &quot; 转义的 JSON 片段里；m= 的 murl/turl 是稳定的锚点。
  const re = /murl&quot;:&quot;(.*?)&quot;[\s\S]{0,400}?turl&quot;:&quot;(.*?)&quot;/gi;
  let m;
  while ((m = re.exec(text)) !== null) push(m[1], m[2], '', '');
  if (!out.length) {
    const re2 = /"murl":"((?:\\.|[^"\\])*)"[\s\S]{0,400}?"turl":"((?:\\.|[^"\\])*)"/gi;
    while ((m = re2.exec(text)) !== null) push(m[1], m[2], '', '');
  }
  return out;
}

/**
 * 图片搜索：拿到一批**图片直链**（配合 image_view 用）。
 * @param {string} query 搜索词，中文要带限定词（"鸣潮 菲比 立绘"）
 * @param {{limit?:number, engine?:'auto'|'360'|'bing'}} [opts]
 */
export async function imageSearch(query, opts = {}) {
  const q = clean(query, 120);
  if (!q) return { ok: false, error: '搜索词为空' };
  const limit = clampLimit(opts.limit, IMAGE_DEFAULTS.limit);
  const engine = String(opts.engine || 'auto').toLowerCase();
  const order = engine === '360' ? ['360'] : engine === 'bing' ? ['bing'] : ['360', 'bing'];
  const errors = [];
  for (const name of order) {
    try {
      const results = (name === '360' ? await searchSo360(q, limit) : await searchBing(q, limit)).slice(0, limit);
      if (!results.length) {
        errors.push(name + '：没解析到结果');
        continue;
      }
      return {
        ok: true,
        query: q,
        engine: name,
        count: results.length,
        results,
        hint: '想直接看就把结果的 imageUrl（大图/慢、可能防盗链）或 thumbUrl（小图/稳）丢给 image_view'
      };
    } catch (error) {
      errors.push(name + '：' + (error?.message ?? error));
    }
  }
  return { ok: false, query: q, error: '图片搜索全部失败', errors };
}

/**
 * 把一条网图 URL 变成模型能直接看的图像。
 * @param {string} urlString 图片直链
 * @param {{referer?:string}} [opts] 防盗链站点传来源页
 * @returns {Promise<{ok:boolean, buffer?:Buffer, mimeType?:string, dataUrlText?:string, width?:number, height?:number, bytes?:number, note?:string, error?:string}>}
 */
export async function imageView(urlString, opts = {}) {
  const target = clean(urlString, 1024);
  if (!/^https?:\/\//i.test(target)) return { ok: false, error: '只支持 http/https 图片直链（要图片本身，不是网页）' };
  let fetched;
  try {
    fetched = await safeFetchBuffer(target, MAX_DOWNLOAD_BYTES, { referer: clean(opts.referer, 512) });
  } catch (error) {
    const msg = String(error?.message ?? error);
    return {
      ok: false,
      error: msg,
      hint: /不是有效图片/.test(msg)
        ? '这条 URL 返回的不是图片。可能是网页地址、防盗链 403、或是需要登录的图床；换搜索结果里的 thumbUrl 再试，或把 referer 填成图片来源页。'
        : undefined
    };
  }
  const originalBytes = fetched.buffer.length;
  const originalInfo = sniffImage(fetched.buffer);
  const normalized = await normalizeImageForModel(fetched.buffer, originalInfo ? 'image/' + originalInfo.format : 'image/jpeg', {
    maxModelBytes: IMAGE_DEFAULTS.maxModelBytes,
    maxLongEdge: IMAGE_DEFAULTS.maxLongEdge
  });
  if (!normalized.ok) {
    return { ok: false, error: normalized.error || '图片无法压缩到可用大小', original: { bytes: originalBytes, width: originalInfo?.width, height: originalInfo?.height } };
  }
  const outInfo = sniffImage(normalized.buffer);
  const mimeType = normalized.mimeType || (outInfo ? 'image/' + outInfo.format : 'image/jpeg');
  return {
    ok: true,
    buffer: normalized.buffer,
    mimeType,
    bytes: normalized.buffer.length,
    width: outInfo?.width || originalInfo?.width || 0,
    height: outInfo?.height || originalInfo?.height || 0,
    original: { bytes: originalBytes, width: originalInfo?.width, height: originalInfo?.height },
    finalUrl: fetched.url,
    note: normalized.note || ''
  };
}
