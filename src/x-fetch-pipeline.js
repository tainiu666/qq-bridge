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

const RATE_LIMIT_RE = /HTTP\s*(?:403|409|425|429)|rate.?limit|too many requests/i;
const TRANSIENT_RE = /HTTP\s*(?:408|5\d\d)|timeout|timed out|abort|fetch failed|ECONN|EAI_AGAIN|ETIMEDOUT|socket hang up|请求超时|连接超时/i;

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
  let transientFailures = [];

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
  function cacheSet(key, value, ttlMs, refreshes = 0) {
    if (!(ttlMs > 0)) return;
    cache.delete(key);
    cache.set(key, { value, refreshes, expiresAt: now() + ttlMs });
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
  function cooling(input) {
    const seconds = Math.max(1, Math.ceil((cooldownUntil - now()) / 1000));
    return failed(input, 'X 公共接口冷却中，约 ' + seconds + ' 秒后重试');
  }
  async function run(input, rawOpts, prefix, resolver) {
    if (typeof resolver !== 'function') return failed(input, 'X 探测器缺失');
    const opts = currentOptions();
    const key = keyOf(input, prefix);
    const useCache = !(rawOpts && rawOpts.noCache);
    let refreshes = 0;
    if (useCache) {
      const hit = cacheGet(key);
      // 视频回退前给同帖一次短等待。重新走入口检查缓存、在途请求和全局退避，
      // 不占用其他帖子的请求时隙，也不因定时器提前返回而无限等待。
      if (rawOpts?.waitTransient && hit?.value?.kind === 'unavailable' &&
          TRANSIENT_RE.test(hit.value.error || '') && !isRateLimited(hit.value) &&
          now() >= cooldownUntil && !inflight.has(key)) {
        await sleep(Math.min(3000, Math.max(0, hit.expiresAt - now())));
        return run(input, { ...rawOpts, waitTransient: false }, prefix, resolver);
      }
      // 自动视频在两次不同的回退阶段各允许一次刷新，第三次失败后等缓存过期。
      const refresh = hit?.refreshes < 2 && rawOpts?.refresh404 && hit?.value?.kind === 'unavailable'
        && /\bHTTP\s*404\b/i.test(hit.value.error || '') && !isRateLimited(hit.value);
      if (refresh) refreshes = hit.refreshes + 1;
      if (hit && !refresh) return { ...hit.value, cached: true };
    }
    if (inflight.has(key)) return inflight.get(key);
    if (now() < cooldownUntil) return cooling(input);
    const waitMs = Math.max(0, nextSlotAt - now());
    const jitter = opts.maxGapJitterMs > 0 ? Math.floor(random() * opts.maxGapJitterMs) : 0;
    nextSlotAt = Math.max(now(), nextSlotAt) + opts.minGapMs + jitter;
    const task = (async () => {
      if (waitMs > 0) await sleep(waitMs);
      // 排队期间别的请求可能已收到 429。
      if (now() < cooldownUntil) return cooling(input);
      let result;
      try { result = await resolver(input, rawOpts || {}); }
      catch (error) { result = failed(input, String(error?.message || error)); }
      if (!result || typeof result !== 'object') result = failed(input, 'X 公共接口返回为空');
      if (result.ok === true || result.kind === 'none') {
        // 在途请求晚到的成功结果可以缓存，但不能提前解除限流。
        if (now() >= cooldownUntil) {
          consecutiveFailures = 0;
          cooldownUntil = 0;
          transientFailures = [];
        }
        cacheSet(key, result, result.ok ? opts.cacheTtlMs : Math.min(opts.cacheTtlMs, 5 * 60 * 1000));
      } else if (isRateLimited(result)) {
        consecutiveFailures += 1;
        const backoff = Math.min(opts.maxBackoffMs, opts.backoffMs * Math.pow(2, consecutiveFailures - 1));
        cooldownUntil = Math.max(cooldownUntil, now() + backoff);
        // 退避结束即可重新判断媒体类型，避免同帖继续命中超时结果。
        cacheSet(key, result, Math.min(backoff, opts.failureCacheTtlMs));
      } else if (TRANSIENT_RE.test(String(result.error || ''))) {
        // 单次超时只短暂缓存本帖，30 秒内连续三次异常才对共享接口退避。
        const at = now();
        transientFailures = transientFailures.filter(t => at - t < 30000);
        transientFailures.push(at);
        if (transientFailures.length >= 3) {
          cooldownUntil = Math.max(cooldownUntil, at + Math.min(opts.backoffMs, opts.maxBackoffMs));
          transientFailures = [];
        }
        cacheSet(key, result, Math.min(3000, opts.failureCacheTtlMs, opts.backoffMs), refreshes);
      } else {
        cacheSet(key, result, /\bHTTP\s*404\b/i.test(result.error || '') ? Math.min(3000, opts.failureCacheTtlMs) : opts.failureCacheTtlMs, refreshes);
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
    transientFailures = [];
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
