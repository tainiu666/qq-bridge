import { validateFetchUrl } from './safe-fetch.js';

const CACHE_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 500;
const cache = new Map();

/** Validate each browser request and redirect target, sharing DNS checks briefly per origin. */
export async function validateBrowserRequest(rawUrl) {
  let url;
  try { url = new URL(String(rawUrl)); }
  catch { throw new Error('浏览器请求 URL 无效'); }
  if (['data:', 'blob:', 'about:', 'chrome-extension:'].includes(url.protocol)) return url;
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('浏览器请求协议不允许');
  if (url.username || url.password) throw new Error('浏览器请求 URL 不能包含凭据');
  const key = `${url.protocol}//${url.hostname.toLowerCase()}:${url.port || (url.protocol === 'https:' ? 443 : 80)}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    if (cached.error) throw new Error(cached.error);
    return url;
  }
  let error = '';
  try { await validateFetchUrl(url.toString(), { allowPorts: [80, 443, 8080, 8443] }); }
  catch (cause) { error = String(cause?.message ?? cause); }
  if (cache.size >= MAX_CACHE_ENTRIES) {
    for (const [entry, value] of cache) if (Date.now() - value.at >= CACHE_TTL_MS) cache.delete(entry);
    while (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
  }
  cache.set(key, { at: Date.now(), error });
  if (error) throw new Error(error);
  return url;
}

/** Top-level browser navigations must be public HTTP(S) destinations. */
export async function validateBrowserNavigation(rawUrl) {
  let url;
  try { url = new URL(String(rawUrl)); }
  catch { throw new Error('浏览器导航 URL 无效'); }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('浏览器导航仅允许 HTTP(S)');
  }
  return validateBrowserRequest(url.toString());
}
