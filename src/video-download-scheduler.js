import { createBudget, DOWNLOAD_LIMIT } from './resource-budget.js';
import { VIDEO_DEDUPE_MS, videoSourceId } from './video-delivery.js';

const VIDEO_FAIL_COOLDOWN_MS = 60 * 1000;
const LANE_LIMIT = 4;
const MAX_WAITING_LINKS = 16;

// 每个会话每通道最多四个任务并行下载，按启动顺序交接。成品交接后不再参与下载恢复，但仍占用通道直到任务退出。
export function createVideoDownloadScheduler({
  videoDelivery, gifDeliveryPolicy, hasClipIntent, autoMediaAllowed, notifyVideoGate,
  videoPlatformName, savePendingVideoV2, log, getLimits, ttlMs, workers, budget = createBudget(DOWNLOAD_LIMIT), maxPending = 128,
}) {
  const videoLinkPending = new Map();
  const videoLinkActive = new Map();
  const videoLinkDrainTimers = new Map();
  const full = k => budget.full || (videoLinkActive.get(k)?.length ?? 0) >= LANE_LIMIT;
  const videoSenderHits = new Map();
  const recent = { bili: new Map(), dyx: new Map() };
  const videoFailCooldown = new Map();

  // Give other lanes first choice when a slot opens. Each pass takes at
  // most one item per lane, skipping paused and quota-limited senders.
  let lastGranted = '';
  budget.onAvailable(() => {
    if (budget.full) return;
    const lanes = [...videoLinkPending.keys()];
    const startAt = lanes.indexOf(lastGranted) + 1;
    for (const k of [...lanes.slice(startAt), ...lanes.slice(0, startAt)]) {
      if (budget.full) break;
      const [key, lane] = k.split('|');
      drainVideoLinkQueue(key, lane, true);
    }
  });

  function snapshot() {
    function serialize(queueKey, item) {
      const [key, lane] = queueKey.split('|');
      const { url, senderId, asGif, at, delivery } = item;
      return { key, lane, url, senderId, asGif, at, ids: delivery.ids, completed: item.completed };
    }
    const links = [];
    for (const [queueKey, list] of videoLinkPending) {
      for (const item of list) links.push(serialize(queueKey, item));
    }
    const active = [];
    for (const [queueKey, slots] of videoLinkActive) {
      for (const { item, detached } of slots) {
        if (detached) continue;
        active.push({ ...serialize(queueKey, item), status: item.status });
      }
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
      if (!videoLinkDrainTimers.has(queueKey) && !full(queueKey) && autoMediaAllowed(key, lane)) {
        scheduleVideoLinkDrain(key, lane, 25);
      }
    }
  }

  function detach(key, lane, delivery) {
    const slot = videoLinkActive.get(key + '|' + lane)?.find(s => s.item.delivery === delivery);
    if (slot) slot.detached = true;
  }

  function forget(key, source) {
    for (const cache of Object.values(recent)) {
      cache.delete(key + '|' + source);
      cache.delete(key + '|' + source + '|gif');
    }
  }

  function videoSenderLimits() {
    const c = getLimits() || {};
    const max = Math.max(1, Math.min(20, Math.round(Number(c.senderMaxPer10min) || 12)));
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
      const [key] = k.split('|');
      log('[video] ' + k + ' 链接排队过期 ' + (list.length - valid.length) + ' 条');
      notifyVideoGate(key, '有 ' + (list.length - valid.length) + ' 条链接等待超时，未能处理，请重新发送。');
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
    if (!queuedItem && [...videoLinkPending.values()].reduce((n, items) => n + items.length, 0) >= maxPending) {
      videoDelivery.release(record);
      notifyVideoGate(key, '全局下载队列已满，本条未入队，请稍后重试。');
      return false;
    }
    if (list.length >= MAX_WAITING_LINKS) {
      videoDelivery.release(record);
      log('[video] ' + k + ' 链接排队已满，未加入本条');
      notifyVideoGate(key, '视频链接排队已满（' + MAX_WAITING_LINKS + ' 条），超出的链接没有加入队列，请稍后重新发送。');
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
      if (!videoLinkDrainTimers.has(k)) {
        const minutes = Math.max(1, Math.ceil(delay / 60000));
        notifyVideoGate(key, '排队的链接已达到发送者频率上限，约 ' + minutes + ' 分钟后继续检查队列。');
      }
      scheduleVideoLinkDrain(key, lane, delay);
      return null;
    }
    const [item] = list.splice(index, 1);
    if (list.length) videoLinkPending.set(k, list); else videoLinkPending.delete(k);
    return item;
  }

  function drainVideoLinkQueue(key, lane, single = false) {
    const queueKey = key + '|' + lane;
    if (full(queueKey) || !autoMediaAllowed(key, lane)) return;
    let next;
    while (!full(queueKey) && (next = videoLinkShift(key, lane))) {
      if (start(key, lane, next.url, next.senderId, next.asGif, next)) { if (single) return; continue; }
      if (videoLinkPending.get(queueKey)?.includes(next)) return;
      videoDelivery.release(next.delivery);
      savePendingVideoV2();
    }
  }

  function start(key, lane, url, senderId, asGif = false, queuedItem = null) {
    const queueKey = key + '|' + lane;
    const source = videoSourceId(url);
    // 恢复定时器尚未触发时，也让队列中最早有额度的任务先启动。
    if (!queuedItem && videoLinkPending.has(queueKey) && !full(queueKey)) {
      drainVideoLinkQueue(key, lane);
    }
    const jobId = key + '|' + (source || url) + (asGif ? '|gif' : '');
    const gifPolicy = asGif ? gifDeliveryPolicy() : undefined;
    const queuedDelivery = queuedItem?.delivery;
    const existing = videoDelivery.lookup(key, [source], queuedDelivery, gifPolicy);
    if (existing) {
      videoDelivery.recordDedupe(existing, [source], lane + '-job');
      if (!queuedItem) {
        const status = String(existing.status || '');
        const note = status === 'unconfirmed' ? '上一条的回执还没确认，可能已经发出，请先核对记录；我不会自动重发。'
          : status === 'sent' || status === 'fallback' ? `这条链接最近已发过，${VIDEO_DEDUPE_MS / 60000} 分钟内不重复下载。`
          : status === 'failed' ? `这条链接最近处理失败，${VIDEO_DEDUPE_MS / 60000} 分钟内不重复处理；确认要重试请稍后再发。`
          : '这条链接正在处理中，请稍候。';
        notifyVideoGate(key, note);
      }
      return false;
    }
    const now = Date.now();
    const cache = recent[lane];
    if (now - cache.get(jobId) < VIDEO_DEDUPE_MS) {
      log(`[video] ${key} 同一链接 ${VIDEO_DEDUPE_MS / 60000} 分钟内已处理，跳过：` + url.slice(0, 90));
      if (!queuedItem) notifyVideoGate(key, `同一链接 ${VIDEO_DEDUPE_MS / 60000} 分钟内已处理过，先不重复下载；确认没收到请稍后再发。`);
      return false;
    }
    if (now - videoFailCooldown.get(jobId) < VIDEO_FAIL_COOLDOWN_MS) {
      log('[video] ' + key + ' 链接在失败冷却中，跳过：' + url.slice(0, 90));
      if (!queuedItem) {
        const left = Math.max(1, Math.ceil((VIDEO_FAIL_COOLDOWN_MS - (now - videoFailCooldown.get(jobId))) / 1000));
        notifyVideoGate(key, `刚才这条链接处理失败，${left} 秒后可重试。`);
      }
      return false;
    }
    if (hasClipIntent(key, [source])) return false;
    if (full(queueKey)) {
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
    const release = budget.tryAcquire();
    if (!release) {
      videoLinkPush(key, lane, url, senderId, asGif, queuedItem);
      return false;
    }
    const { record: delivery } = videoDelivery.claim(key, [source], 'processing', queuedDelivery, asGif ? 'gif' : 'video', gifPolicy);
    if (!delivery) { release(); return false; }
    const rollbackQuota = videoSenderCommit(key, senderId, lane);
    cache.set(jobId, now);
    if (cache.size > 200) {
      for (const [id, at] of cache) if (now - at >= VIDEO_DEDUPE_MS) cache.delete(id);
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
    const item = { url, senderId, asGif, at: queuedItem?.at ?? now, delivery, status: 'processing', completed: queuedItem?.completed };
    const slots = videoLinkActive.get(queueKey) ?? [];
    const batch = slots.at(-1)?.batch ?? Symbol();
    const turn = slots.at(-1)?.done;
    const { promise: done, resolve } = Promise.withResolvers();
    lastGranted = queueKey;
    const slot = { item, done, batch, detached: false };
    slots.push(slot);
    videoLinkActive.set(queueKey, slots);
    savePendingVideoV2();
    void execute();
    return true;

    // 图集和浏览器任务尚无成品可交接。等待期间暂停时放回队首，保留原到达时间。
    function deferIfPaused() {
      if (autoMediaAllowed(key, lane)) return false;
      rollbackQuota();
      cache.delete(jobId);
      if (!hasClipIntent(key, delivery.ids) && videoDelivery.update(delivery, 'queued', item.asGif ? 'gif' : 'video')) {
        // 同批任务按 turn 依次返回。插在已退回任务之后，不能反复插到首位。
        const pending = videoLinkPending.get(queueKey) || [];
        const index = pending.findIndex(entry => entry.deferredBatch !== batch);
        item.deferredBatch = batch;
        pending.splice(index < 0 ? pending.length : index, 0, item);
        videoLinkPending.set(queueKey, pending);
      }
      return true;
    }

    async function execute() {
      try {
        await workers[lane]({ key, item, turn, deferIfPaused, source, claimResolved, fail, forgetRecent: () => cache.delete(jobId) });
      } catch (error) {
        fail();
        log('[video] 下载任务异常：' + (error?.message ?? error));
      } finally {
        // 提前失败或去重退出也不能让第三项越过第一项。
        if (turn) await turn;
        slots.shift();
        if (!slots.length) videoLinkActive.delete(queueKey);
        release();
        resolve();
        if (delivery.status !== 'queued') videoDelivery.release(delivery);
        if (!slot.detached) savePendingVideoV2();
        // The shared budget wakes pending lanes after this turn.
      }
    }
  }

  return {
    start, restore, resume, snapshot, detach, forget,
    dropPendingLinkSources, videoSenderCheck, videoSenderCommit,
  };
}
