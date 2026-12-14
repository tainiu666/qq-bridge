import { videoSourceId } from './video-delivery.js';

const DEDUPE_MS = 10 * 60 * 1000;
const VIDEO_FAIL_COOLDOWN_MS = 60 * 1000;

// 每个会话按下载通道串行运行。成品交接后不再参与下载恢复，但仍占用通道直到任务退出。
export function createVideoDownloadScheduler({
  videoDelivery, gifDeliveryPolicy, hasClipIntent, autoMediaAllowed, notifyVideoGate,
  videoPlatformName, savePendingVideoV2, log, getLimits, ttlMs, workers,
}) {
  const videoLinkPending = new Map();
  const videoLinkActive = new Map();
  const videoLinkDrainTimers = new Map();
  const busy = new Set();
  const videoSenderHits = new Map();
  const recent = { bili: new Map(), dyx: new Map() };
  const videoFailCooldown = new Map();

  function snapshot() {
    function serialize(queueKey, item) {
      const [key, lane] = queueKey.split('|');
      const { url, senderId, asGif, at, delivery } = item;
      return { key, lane, url, senderId, asGif, at, ids: delivery.ids };
    }
    const links = [];
    for (const [queueKey, list] of videoLinkPending) {
      for (const item of list) links.push(serialize(queueKey, item));
    }
    const active = [];
    for (const [queueKey, item] of videoLinkActive) {
      active.push({ ...serialize(queueKey, item), status: item.status });
    }
    return { links, active };
  }

  function restore(key, lane, item) {
    const queueKey = key + '|' + lane;
    const list = videoLinkPending.get(queueKey) || [];
    list.push(item);
    videoLinkPending.set(queueKey, list);
  }

  function resume() {
    for (const queueKey of videoLinkPending.keys()) {
      const [key, lane] = queueKey.split('|');
      if (!videoLinkDrainTimers.has(queueKey) && !busy.has(queueKey) && autoMediaAllowed(key, lane)) {
        scheduleVideoLinkDrain(key, lane, 25);
      }
    }
  }

  function detach(key, lane) {
    videoLinkActive.delete(key + '|' + lane);
  }

  function forget(key, source) {
    for (const cache of Object.values(recent)) {
      cache.delete(key + '|' + source);
      cache.delete(key + '|' + source + '|gif');
    }
  }

  function videoSenderLimits() {
    const c = getLimits() || {};
    const max = Math.max(1, Math.min(20, Math.round(Number(c.senderMaxPer10min) || 6)));
    const winMin = Math.max(1, Math.min(120, Math.round(Number(c.senderWindowMin) || 10)));
    return { max, winMin, windowMs: winMin * 60 * 1000 };
  }

  /** 只查不记：还有没有额度。 */
  function videoSenderCheck(key, senderId, lane) {
    const uid = String(senderId ?? '').trim();
    const { max, winMin, windowMs } = videoSenderLimits();
    if (!uid) return { allowed: true, used: 0, max, winMin }; // 拿不到发送者就不拦（消息本身已有去重）
    const k = String(key) + '|' + String(lane || 'bili') + '|' + uid;
    const now = Date.now();
    const list = (videoSenderHits.get(k) || []).filter((x) => now - x < windowMs);
    videoSenderHits.set(k, list);
    return {
      allowed: list.length < max,
      used: list.length,
      max,
      winMin,
      retryAfterMs: list.length >= max ? Math.max(25, windowMs - (now - list[0]) + 25) : 0,
    };
  }

  /** 真正开始干活才记账：失败、被去重、并发排队都不占额度（原来是先记账后干活，一次失败顶掉后面正常链接）。 */
  function videoSenderCommit(key, senderId, lane) {
    const uid = String(senderId ?? '').trim();
    if (!uid) return () => {};
    const { windowMs } = videoSenderLimits();
    const k = String(key) + '|' + String(lane || 'bili') + '|' + uid;
    const now = Date.now();
    const list = (videoSenderHits.get(k) || []).filter((x) => now - x < windowMs);
    list.push(now);
    videoSenderHits.set(k, list);
    if (videoSenderHits.size > 300) {
      for (const [kk, v] of videoSenderHits) if (!v.some((x) => now - x < windowMs)) videoSenderHits.delete(kk);
    }
    let rolledBack = false;
    return () => {
      if (rolledBack) return;
      rolledBack = true;
      const hits = videoSenderHits.get(k);
      const index = hits?.indexOf(now) ?? -1;
      if (index >= 0) hits.splice(index, 1);
    };
  }

  function dropPendingLinkSources(scope, sourceIds) {
    const blocked = new Set(Array.isArray(sourceIds) ? sourceIds : [sourceIds]);
    if (!scope || !blocked.size) return 0;
    let removed = 0;
    for (const [laneKey, list] of [...videoLinkPending.entries()]) {
      const [laneScope] = laneKey.split('|', 1);
      if (laneScope !== scope) continue;
      const kept = [];
      for (const item of list) {
        if (!blocked.has(videoSourceId(item.url))) { kept.push(item); continue; }
        removed++;
        videoDelivery.release(item.delivery);
      }
      if (kept.length) videoLinkPending.set(laneKey, kept); else videoLinkPending.delete(laneKey);
    }
    if (removed) savePendingVideoV2();
    return removed;
  }

  function scheduleVideoLinkDrain(key, lane, delayMs) {
    const queueKey = key + '|' + lane;
    const old = videoLinkDrainTimers.get(queueKey);
    if (old) clearTimeout(old);
    const timer = setTimeout(() => {
      videoLinkDrainTimers.delete(queueKey);
      drainVideoLinkQueue(key, lane);
    }, Math.max(25, Number(delayMs) || 25));
    timer.unref?.();
    videoLinkDrainTimers.set(queueKey, timer);
  }

  function liveVideoLinks(k) {
    const list = videoLinkPending.get(k) || [];
    const valid = list.filter(item => {
      if (Date.now() - item.at < ttlMs) return true;
      videoDelivery.release(item.delivery);
      return false;
    });
    if (valid.length !== list.length) {
      if (valid.length) videoLinkPending.set(k, valid);
      else videoLinkPending.delete(k);
      savePendingVideoV2();
    }
    return valid;
  }

  function videoLinkPush(key, lane, url, senderId, asGif, queuedItem) {
    const k = key + '|' + lane;
    const source = videoSourceId(url);
    if (hasClipIntent(key, [source])) return;
    const record = queuedItem?.delivery ?? videoDelivery.claim(key, [source], 'queued', null,
      asGif ? 'gif' : 'video', asGif ? gifDeliveryPolicy() : undefined).record;
    if (!record) return;
    const list = liveVideoLinks(k);
    if (list.some(item => item.delivery === record)) return true;
    if (list.length >= 8) {
      videoDelivery.release(record);
      log('[video] ' + k + ' 链接排队已满，未加入本条');
      notifyVideoGate(key, '视频链接排队已满（8 条），这条没有加入队列，请稍后重新发送。');
      return false;
    }
    list.push(queuedItem || { url, senderId, asGif: asGif === true, at: Date.now(), delivery: record });
    videoLinkPending.set(k, list);
    savePendingVideoV2();
    log('[video] ' + k + ' 已有任务在跑，链接排队（' + list.length + ' 条）：' + String(url).slice(0, 90));
    return true;
  }

  function videoLinkShift(key, lane) {
    const k = key + '|' + lane;
    const list = liveVideoLinks(k);
    if (!list.length) return null;
    // 单人额度耗尽时保留其顺序，同时放行其他群员的任务。
    let delay = Infinity;
    const index = list.findIndex(item => {
      const gate = videoSenderCheck(key, item.senderId, lane);
      if (gate.allowed) return true;
      delay = Math.min(delay, gate.retryAfterMs, item.at + ttlMs - Date.now());
      return false;
    });
    if (index < 0) {
      scheduleVideoLinkDrain(key, lane, delay);
      return null;
    }
    const [item] = list.splice(index, 1);
    if (list.length) videoLinkPending.set(k, list); else videoLinkPending.delete(k);
    return item;
  }

  function drainVideoLinkQueue(key, lane) {
    const queueKey = key + '|' + lane;
    if (busy.has(queueKey) || !autoMediaAllowed(key, lane)) return;
    let next;
    while ((next = videoLinkShift(key, lane))) {
      if (start(key, lane, next.url, next.senderId, next.asGif, next)) return;
      if (videoLinkPending.get(queueKey)?.includes(next)) return;
      videoDelivery.release(next.delivery);
      savePendingVideoV2();
    }
  }

  function start(key, lane, url, senderId, asGif = false, queuedItem = null) {
    const queueKey = key + '|' + lane;
    const source = videoSourceId(url);
    // 恢复定时器尚未触发时，也让队列中最早有额度的任务先启动。
    if (!queuedItem && videoLinkPending.has(queueKey) && !busy.has(queueKey)) {
      drainVideoLinkQueue(key, lane);
    }
    const jobId = key + '|' + (source || url) + (asGif ? '|gif' : '');
    const gifPolicy = asGif ? gifDeliveryPolicy() : undefined;
    const queuedDelivery = queuedItem?.delivery;
    const existing = videoDelivery.lookup(key, [source], queuedDelivery, gifPolicy);
    if (existing) {
      videoDelivery.recordDedupe(existing, [source], lane + '-job');
      return false;
    }
    const now = Date.now();
    const cache = recent[lane];
    if (now - cache.get(jobId) < DEDUPE_MS) {
      log('[video] ' + key + ' 同一链接 10 分钟内已处理，跳过：' + url.slice(0, 90));
      return false;
    }
    if (now - videoFailCooldown.get(jobId) < VIDEO_FAIL_COOLDOWN_MS) {
      log('[video] ' + key + ' 链接在失败冷却中，跳过：' + url.slice(0, 90));
      return false;
    }
    if (hasClipIntent(key, [source])) return false;
    if (busy.has(queueKey)) {
      videoLinkPush(key, lane, url, senderId, asGif, queuedItem);
      return false;
    }
    const gate = videoSenderCheck(key, senderId, lane);
    if (!gate.allowed) {
      if (!videoLinkPush(key, lane, url, senderId, asGif, queuedItem)) return false;
      scheduleVideoLinkDrain(key, lane, 25);
      const platform = lane === 'bili' ? ' B 站' : videoPlatformName(url);
      notifyVideoGate(key, '这条' + platform + '链接已排队，当前处理达到频率上限，额度恢复后会继续处理。');
      return false;
    }
    const { record: delivery } = videoDelivery.claim(key, [source], 'processing', queuedDelivery, asGif ? 'gif' : 'video', gifPolicy);
    if (!delivery) return false;
    const rollbackQuota = videoSenderCommit(key, senderId, lane);
    cache.set(jobId, now);
    if (cache.size > 200) {
      for (const [id, at] of cache) if (now - at >= DEDUPE_MS) cache.delete(id);
    }
    function fail() {
      rollbackQuota();
      cache.delete(jobId);
      videoFailCooldown.set(jobId, Date.now());
      if (videoFailCooldown.size > 200) {
        for (const [id, at] of videoFailCooldown) {
          if (Date.now() - at >= VIDEO_FAIL_COOLDOWN_MS) videoFailCooldown.delete(id);
        }
      }
    }
    function claimResolved(resolvedSource, sendAsGif = asGif) {
      const policy = sendAsGif ? gifPolicy ?? gifDeliveryPolicy() : undefined;
      const claimed = videoDelivery.claim(key, [resolvedSource], 'processing', delivery,
        sendAsGif ? 'gif' : 'video', policy);
      if (claimed.record) return true;
      rollbackQuota();
      return false;
    }
    const item = { url, senderId, asGif, at: queuedItem?.at ?? now, delivery, status: 'processing' };
    busy.add(queueKey);
    videoLinkActive.set(queueKey, item);
    savePendingVideoV2();
    void execute();
    return true;

    async function execute() {
      try {
        await workers[lane]({ key, item, source, claimResolved, fail, forgetRecent: () => cache.delete(jobId) });
      } catch (error) {
        fail();
        log('[video] 下载任务异常：' + (error?.message ?? error));
      } finally {
        if (delivery.status !== 'queued') videoDelivery.release(delivery);
        if (videoLinkActive.delete(queueKey)) savePendingVideoV2();
        busy.delete(queueKey);
        drainVideoLinkQueue(key, lane);
      }
    }
  }

  return {
    start, restore, resume, snapshot, detach, forget,
    dropPendingLinkSources, videoSenderCheck, videoSenderCommit,
  };
}
