// X 公共内容探测的统一门面：内存缓存 + 同帖并发去重 + 请求间隔 + 失败退避。
// 只包住公开接口探测（fxtwitter / getxbot）；不碰登录态 cookie，也不启动登录态浏览器。
import { xStatusId, xVideoNumber } from './x-video-fx.js';

const DEFAULT_OPTIONS = Object.freeze({
  cacheTtlMs: 10 * 60 * 1000,
  failureCacheTtlMs: 45 * 1000,
  minGapMs: 100,
  maxGapJitterMs: 50,
  backoffMs: 30 * 1000,
  maxBackoffMs: 10 * 60 * 1000,
});

const RATE_LIMIT_RE = /HTTP\s*(?:403|408|409|425|429|5\d\d)|rate.?limit|too many requests|timeout|timed out|aborted|abort|fetch failed|ECONN|EAI_AGAIN|ETIMEDOUT|socket hang up/i;

function normalizeOptions(raw) {
  const out = { ...DEFAULT_OPTIONS };
  if (!raw || typeof raw !== 'object') return out;
  for (const key of Object.keys(DEFAULT_OPTIONS)) {
    const n = Number(raw[key]);
    if (Number.isFinite(n) && n >= 0) out[key] = n;
  }
  return out;
}

export function createXFetchPipeline({ getOptions = () => ({}), now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), random = Math.random, maxCacheEntries = 120 } = {}) {
  const cache = new Map();
  const inflight = new Map();
  let nextSlotAt = 0;
  let consecutiveFailures = 0;
  let cooldownUntil = 0;

  function currentOptions() {
    return normalizeOptions(typeof getOptions === 'function' ? getOptions() : getOptions);
  }
  function keyOf(input, prefix) {
    const raw = String(input ?? '');
    return prefix + '|' + (xStatusId(raw) || raw) + '|' + (xVideoNumber(raw) || 0);
  }
  function cacheGet(key) {
    const hit = cache.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= now()) { cache.delete(key); return null; }
    return hit;
  }
  function cacheSet(key, value, ttlMs) {
    if (!(ttlMs > 0)) return;
    cache.delete(key);
    cache.set(key, { value, expiresAt: now() + ttlMs });
    while (cache.size > maxCacheEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
  function isRateLimited(result) {
    if (!result || result.ok === true) return false;
    if (result.kind === 'none') return false;
    return RATE_LIMIT_RE.test(String(result.error || ''));
  }
  function failed(input, message) {
    return { ok: false, kind: 'unavailable', id: xStatusId(input), videos: [], photos: [], title: '', author: '', error: message };
  }
  async function run(input, rawOpts, prefix, resolver) {
    if (typeof resolver !== 'function') return failed(input, 'X 探测器缺失');
    const opts = currentOptions();
    const key = keyOf(input, prefix);
    const useCache = !(rawOpts && rawOpts.noCache);
    if (useCache) {
      const hit = cacheGet(key);
      if (hit) return { ...hit.value, cached: true };
    }
    if (inflight.has(key)) return inflight.get(key);
    if (useCache && now() < cooldownUntil) {
      const seconds = Math.max(1, Math.ceil((cooldownUntil - now()) / 1000));
      return failed(input, 'X 公共接口冷却中，约 ' + seconds + ' 秒后重试');
    }
    const waitMs = Math.max(0, nextSlotAt - now());
    const jitter = opts.maxGapJitterMs > 0 ? Math.floor(random() * opts.maxGapJitterMs) : 0;
    nextSlotAt = Math.max(now(), nextSlotAt) + opts.minGapMs + jitter;
    const task = (async () => {
      if (waitMs > 0) await sleep(waitMs);
      let result;
      try { result = await resolver(input, rawOpts || {}); }
      catch (error) { result = failed(input, String(error?.message || error)); }
      if (!result || typeof result !== 'object') result = failed(input, 'X 公共接口返回为空');
      if (result.ok === true) {
        consecutiveFailures = 0;
        cooldownUntil = 0;
        cacheSet(key, result, opts.cacheTtlMs);
      } else if (isRateLimited(result)) {
        consecutiveFailures += 1;
        const backoff = Math.min(opts.maxBackoffMs, opts.backoffMs * Math.pow(2, consecutiveFailures - 1));
        cooldownUntil = now() + backoff;
        cacheSet(key, result, opts.failureCacheTtlMs);
      } else if (result.kind === 'none') {
        consecutiveFailures = 0;
        cooldownUntil = 0;
        cacheSet(key, result, Math.min(opts.cacheTtlMs, 5 * 60 * 1000));
      } else {
        cacheSet(key, result, opts.failureCacheTtlMs);
      }
      return result;
    })().finally(() => { inflight.delete(key); });
    inflight.set(key, task);
    return task;
  }
  function probeMedia(input, rawOpts = {}, resolver) {
    return run(input, rawOpts, 'media', resolver);
  }
  function probeVideo(input, rawOpts = {}, resolver) {
    return run(input, rawOpts, 'video', resolver);
  }
  function reset() {
    cache.clear();
    inflight.clear();
    nextSlotAt = 0;
    consecutiveFailures = 0;
    cooldownUntil = 0;
  }
  function stats() {
    return { cacheEntries: cache.size, inflight: inflight.size, consecutiveFailures, cooldownUntil, nextSlotAt };
  }
  return { probeMedia, probeVideo, reset, stats };
}

export { DEFAULT_OPTIONS as DEFAULT_X_PIPELINE_OPTIONS };
