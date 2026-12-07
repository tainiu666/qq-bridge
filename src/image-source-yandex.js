import { imageUploadFile } from './reverse-engines.js';

const ROOTS = ['https://yandex.ru', 'https://yandex.com'];
const decode = (text) => text.replace(/&quot;|&#34;/g, '"').replace(/&amp;/g, '&')
  .replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

export function parseYandexImageSources(html) {
  for (const match of html.matchAll(/\bdata-state="([^"]+)"/g)) {
    let state;
    try { state = JSON.parse(decode(match[1])).initialState; } catch { continue; }
    if (!state?.cbirPreview?.cbirId || !state.cbirSites) continue;
    const rows = [...(state.cbirSites.sites || []), ...(state.cbirSitesList?.sites || [])];
    const seen = new Set();
    const pages = [];
    for (const row of rows) {
      for (const item of Array.isArray(row?.items) ? row.items : [row]) {
        const url = item?.url || item?.pageUrl || item?.link || item?.href;
        if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
        seen.add(url);
        const image = typeof item.originalImage?.url === 'string' ? item.originalImage.url : '';
        pages.push({
          url, title: String(item.title || item.name || '').slice(0, 200),
          description: String(item.description || '').slice(0, 240),
          imageUrl: image.startsWith('//') ? 'https:' + image : image
        });
      }
    }
    return { pages: pages.slice(0, 40), parsed: true };
  }
  return { pages: [], parsed: false };
}

const challenge = /showcaptcha|smartcaptcha|verify you are human|<title>[^<]*(?:captcha|robot check)/i;

async function queryHost(buffer, root, timeoutMs, fetcher) {
  const signal = AbortSignal.timeout(Math.max(1, timeoutMs));
  const rejectHttp = (response, stage) => {
    const location = response.headers?.get('location') || '';
    if (response.status === 429) return { ok: false, status: 'rate_limited', error: 'Yandex 限流' };
    if ([401, 403].includes(response.status) || challenge.test(location)) {
      return { ok: false, status: 'blocked', error: 'Yandex 要求人工验证或拒绝访问' };
    }
    return { ok: false, status: 'error', retryable: response.status >= 500, error: 'Yandex ' + stage + ' HTTP ' + response.status };
  };
  try {
    const upload = new URL('/images/touch/search', root);
    upload.search = new URLSearchParams({ rpt: 'imageview', format: 'json',
      request: JSON.stringify({ blocks: [{ block: 'cbir-uploader__get-cbir-id' }] }) });
    const file = imageUploadFile(buffer, 'upfile');
    const body = new FormData();
    body.append(file.field, new Blob([buffer], { type: file.type }), file.filename);
    const response = await fetcher(upload, {
      method: 'POST', body, signal, redirect: 'manual',
      headers: { accept: 'application/json', referer: root + '/images/', 'x-requested-with': 'XMLHttpRequest' }
    });
    if (!response.ok) return rejectHttp(response, '上传');
    const payload = await response.text();
    if (challenge.test(payload.slice(0, 6000))) {
      return { ok: false, status: 'blocked', error: 'Yandex 要求人工验证' };
    }
    let params;
    try { params = JSON.parse(payload)?.blocks?.[0]?.params; } catch { /* unsupported regional response */ }
    if (!params?.cbirId || !params.originalImageUrl) return { ok: false, status: 'error', retryable: true, error: 'Yandex 未返回图片检索 ID' };
    const page = new URL('/images/search', root);
    page.search = new URLSearchParams({ rpt: 'imageview', cbir_id: params.cbirId, tabInt: '1', url: params.originalImageUrl });
    const result = await fetcher(page, { signal, redirect: 'manual' });
    if (!result.ok) return rejectHttp(result, '结果页');
    const html = await result.text();
    const { pages, parsed } = parseYandexImageSources(html);
    if (!parsed) return challenge.test(html.slice(0, 6000))
      ? { ok: false, status: 'blocked', error: 'Yandex 要求人工验证' }
      : { ok: false, status: 'error', retryable: true, error: 'Yandex 结果页不可读' };
    return { ok: pages.length > 0, status: pages.length ? 'match' : 'no_match', pages };
  } catch {
    return { ok: false, status: signal.aborted ? 'timeout' : 'error', retryable: true, error: 'Yandex 图片查询未完成' };
  }
}

export async function yandexImageSources(buffer, { timeoutMs = 8500, fetcher = fetch } = {}) {
  const started = Date.now();
  const primary = await queryHost(buffer, ROOTS[0], Math.max(1, Math.min(timeoutMs, 5800)), fetcher);
  const remaining = timeoutMs - (Date.now() - started);
  // A regional outage can use the alternate endpoint. Stop on an explicit
  // limit or verification challenge from Yandex.
  if (!primary.retryable || remaining < 1500) return primary;
  return queryHost(buffer, ROOTS[1], remaining, fetcher);
}
