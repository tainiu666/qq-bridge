import { MULTI_PLATFORM_VIDEO_RE, videoMessageText, videoSegmentTexts } from './share-card.js';
import { classifyVideoFailure } from './video-failure.js';

/** Start every unique video URL extracted from one incoming message.
 *  Invoke in input order; isolate one failing URL so later links still start.
 *  Do not retry a failed URL and do not wait on async jobs, so queue order stays intact.
 */
export function dispatchVideoLinkBatch(urls, startJob, onError = () => {}) {
  if (!Array.isArray(urls) || typeof startJob !== 'function') return 0;
  const report = typeof onError === 'function' ? onError : () => {};
  let started = 0;
  const seen = new Set();
  for (const value of urls) {
    const url = String(value || '').trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    try {
      const pending = startJob(url);
      started++;
      if (pending && typeof pending.then === 'function') {
        Promise.resolve(pending).catch((error) => {
          try { report(error, url); } catch {}
        });
      }
    } catch (error) {
      try { report(error, url); } catch {}
    }
  }
  return started;
}

/** Restore interrupted downloads as queued jobs while honoring delivery evidence. */
export function restoreActiveVideoLinks(active, { now = Date.now(), ttlMs, protectedSources = new Set() } = {}) {
  if (!Array.isArray(active)) return [];
  const seen = new Set();
  const restored = [];
  for (const item of active) {
    const key = String(item?.key || '').trim();
    const lane = String(item?.lane || '').trim();
    const url = String(item?.url || '').trim();
    const at = Number(item?.at || 0);
    if (!key || !['bili', 'dyx'].includes(lane) || !/^https?:\/\//i.test(url)
      || !at || now - at > ttlMs || (item.status && !['queued', 'processing'].includes(item.status))) continue;
    const jobKey = key + '|' + lane + '|' + url;
    if (seen.has(jobKey)) continue;
    const ids = Array.isArray(item.ids) ? item.ids.filter((id) => typeof id === 'string') : [];
    if (ids.some((id) => protectedSources.has(key + '|' + id))) continue;
    seen.add(jobKey);
    restored.push({ key, lane, url, senderId: item.senderId, asGif: item.asGif === true, at, ids, completed: item.completed });
  }
  return restored;
}

/** Extract the multi-platform URLs used by the automatic incoming-message path. */
export function extractMultiPlatformVideoUrls(text, segments, sanitize, onSanitized = () => {}) {
  if (typeof sanitize !== 'function') return [];
  const candidates = [videoMessageText(text, segments), ...videoSegmentTexts(segments)];
  const urls = [];
  for (const candidate of candidates) {
    for (const match of String(candidate).matchAll(MULTI_PLATFORM_VIDEO_RE)) {
      const raw = match[0].trim();
      const url = sanitize(raw);
      if (!url) continue;
      if (url !== raw) onSanitized(raw, url);
      if (!urls.includes(url)) urls.push(url);
    }
  }
  return urls;
}

/** Report a rejected download through the same audience-facing path as its bridge job. */
export async function reportVideoJobFailure({ error, url, platform, isDouyin, sendToQQ, handoff, log = () => {} }) {
  const reason = String(error?.message ?? error).slice(0, 120) || '内部处理异常';
  log(reason);
  if (isDouyin) {
    const safe = reason.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    const detail = /因权限限制或已被删除|作品权限或已被删除/.test(safe)
      ? '该作品因权限限制或已被删除，抖音不提供播放地址'
      : /^[\u4e00-\u9fff，。、]{1,60}$/.test(safe) ? safe : '未取得指定作品，请稍后重试';
    await sendToQQ('抖音视频处理时出了问题，这条没有发出来：' + detail + '\n' + url);
    return 'reported';
  }
  const { kind, label } = classifyVideoFailure(reason, url);
  await handoff(url, platform, kind === 'unknown' ? reason : label + '：' + reason);
  return 'handed-off';
}
