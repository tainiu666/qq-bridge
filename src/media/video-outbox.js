export function createVideoOutbox(deps) {
  const {
    path, STATE_DIR, createVideoDownloadScheduler, videoDelivery, gifDeliveryPolicy, videoPlatformName,
    log, cfg, runBiliDownload, runDyxDownload, fs, canonicalV2Key, videoSourceId, readJsonSafe,
    videoDeliveryFile, sanitizeVideoUrl, extractBiliUrls, extractDyxUrls, restoreActiveVideoLinks,
    sendToQQ, captureSendGuard, SELF_GUARD, snowlumaHealth, sendVideoToQQ, appendActivity, biliNoteIntroV2,
    sendBiliIntroNoteV2, nudgeVideoCommentaryV2, VIDEO_DEDUPE_MS,
  } = deps;

  // 视频下载与聊天唤醒独立。文件就绪即落盘并发送，只有并发、限频和故障恢复需要等待。
  const biliPending = new Map();   // key -> [{ file, title, at }]
  const videoFlushTasks = new Map(); // 同一会话的两个下载通道共享发送进度
  const biliFlushing = new Map();  // key -> current pending item
  const clipIntentSources = new Map(); // key -> Map<sourceId, expiresAt>, protected from automatic full-video replay
  const BILI_PENDING_TTL_MS = 30 * 60 * 1000;
  // 【2026-11-17 修·P0】待发队列落盘。原来只在内存里，控制台重启/看门狗重启就整队蒸发
  // （实测 11-16 17:30 那条 b23.tv/ro4G35A 就是这么没的：下载完排队，9 分钟后重启，一条不剩）。
  const PENDING_VIDEO_FILE = path.join(STATE_DIR, 'pending-video.json');
  let pendingVideoLoaded = false;
  const downloads = createVideoDownloadScheduler({
    budget: deps.downloadBudget,
    videoDelivery, gifDeliveryPolicy, hasClipIntent, autoMediaAllowed, notifyVideoGate,
    videoPlatformName, savePendingVideoV2, log,
    getLimits: () => cfg.socialV2?.biliVideo,
    ttlMs: BILI_PENDING_TTL_MS,
    workers: { bili: runBiliDownload, dyx: runDyxDownload },
  });
  const { videoSenderCheck, videoSenderCommit, dropPendingLinkSources } = downloads;

  let pendingVideoSaveScheduled = false;
  let pendingVideoDirty = false;

  /** 待发队列落盘：写临时文件再 rename，避免半截 JSON。 */
  function writePendingVideoNow() {
    try {
      const items = [];
      for (const [key, list] of biliPending) {
        for (const { delivery, ...item } of list) items.push({ key, ...item });
      }
      const { links, active } = downloads.snapshot();
      const now = Date.now();
      const clipIntents = [];
      for (const [key, sources] of clipIntentSources) {
        for (const [source, expiresAt] of sources) {
          if (expiresAt > now) clipIntents.push({ key, source, expiresAt });
        }
      }
      const tmp = PENDING_VIDEO_FILE + '.tmp';
      // clipIntents 为加法字段：旧版读取方忽略它，旧文件没有它时按空数组恢复。
      fs.writeFileSync(tmp, JSON.stringify({ version: 3, items, links, active, clipIntents }));
      fs.renameSync(tmp, PENDING_VIDEO_FILE);
    } catch (error) { log('[video] 待发队列落盘失败：' + (error?.message ?? error)); }
  }

  // 同一 tick 里入队/出队/暂停变更可能连续触发多次写盘；已有文件且仍有待发项时
  // 合并到微任务末尾写一次。首次创建/清空队列仍同步落盘，保证关键边界立即可见。
  function savePendingVideoV2({ immediate = false } = {}) {
    pendingVideoDirty = true;
    const mustSync = immediate || !fs.existsSync(PENDING_VIDEO_FILE) || biliPending.size === 0;
    if (mustSync) {
      pendingVideoDirty = false;
      writePendingVideoNow();
      return;
    }
    if (pendingVideoSaveScheduled) return;
    pendingVideoSaveScheduled = true;
    queueMicrotask(() => {
      pendingVideoSaveScheduled = false;
      if (!pendingVideoDirty) return;
      pendingVideoDirty = false;
      writePendingVideoNow();
    });
  }

  function clipIntentSet(key) {
    const scope = canonicalV2Key(key);
    if (!scope) return null;
    let sources = clipIntentSources.get(scope);
    if (!sources) { sources = new Map(); clipIntentSources.set(scope, sources); }
    return sources;
  }

  /** 重启后只恢复仍在 TTL 内的同源裁剪保护，不改发送账本与未知回执。 */
  function restoreClipIntents(saved, now) {
    let restored = 0;
    for (const entry of Array.isArray(saved) ? saved : []) {
      const scope = canonicalV2Key(entry?.key);
      const source = typeof entry?.source === 'string' ? entry.source : '';
      const savedUntil = Number(entry?.expiresAt);
      if (!scope || !source || !Number.isFinite(savedUntil)) continue;
      // 时钟回拨也不能把保护延长到本次 TTL 之外。
      const expiresAt = Math.min(savedUntil, now + BILI_PENDING_TTL_MS);
      if (expiresAt <= now) continue;
      const intents = clipIntentSet(scope);
      if (!intents) continue;
      if ((intents.get(source) || 0) >= expiresAt) continue;
      intents.set(source, expiresAt);
      if (intents.size > 100) {
        const oldest = [...intents].sort((a, b) => a[1] - b[1]).slice(0, intents.size - 100);
        for (const [expiredSource] of oldest) intents.delete(expiredSource);
      }
      restored++;
    }
    return restored;
  }

  function noteClipIntent(key, urls) {
    const scope = canonicalV2Key(key);
    if (!scope) return;
    ensurePendingVideoLoaded();
    const intents = clipIntentSet(scope);
    for (const url of Array.isArray(urls) ? urls : []) {
      const source = videoSourceId(url);
      if (!source) continue;
      intents.set(source, Date.now() + BILI_PENDING_TTL_MS);
      if (intents.size > 100) {
        const oldest = [...intents].sort((a, b) => a[1] - b[1]).slice(0, intents.size - 100);
        for (const [expiredSource] of oldest) intents.delete(expiredSource);
      }
      const claimed = videoDelivery.claimClipIntent(scope, source);
      if (claimed?.superseded) {
        log(`[video] ${scope} 裁剪要求已取消 ${claimed.superseded} 个尚未发送的整条视频任务`);
      }
      if (claimed?.existing?.status === 'sending' || claimed?.existing?.status === 'unconfirmed') {
        log(`[video] ${scope} 同源视频已发送或回执未确认，保留来源占用并提示先核对`);
      }
    }
    const sources = [...intents].filter(([, expiresAt]) => expiresAt > Date.now()).map(([source]) => source);
    dropPendingVideoSources(scope, sources);
    dropPendingLinkSources(scope, sources);
    savePendingVideoV2();
  }

  function clearClipIntent(key, sourceId) {
    const scope = canonicalV2Key(key);
    const intents = clipIntentSources.get(scope);
    if (!intents) return;
    intents.delete(String(sourceId || ''));
    if (!intents.size) clipIntentSources.delete(scope);
  }

  function hasClipIntent(key, ids) {
    const scope = canonicalV2Key(key);
    const intents = clipIntentSources.get(scope);
    if (!intents) return false;
    const now = Date.now();
    for (const [source, expiresAt] of intents) if (expiresAt <= now) intents.delete(source);
    if (!intents.size) clipIntentSources.delete(scope);
    return (Array.isArray(ids) ? ids : []).some((id) => (intents.get(id) || 0) > now);
  }

  function dropPendingVideoSources(key, sourceIds) {
    const scope = canonicalV2Key(key);
    const blocked = new Set(Array.isArray(sourceIds) ? sourceIds : [sourceIds]);
    if (!scope || !blocked.size) return 0;
    const pending = biliPending.get(scope) || [];
    const kept = [];
    let removed = 0;
    for (const item of pending) {
      if (item === biliFlushing.get(scope)) { kept.push(item); continue; }
      if (!(item.ids || []).some((id) => blocked.has(id))) { kept.push(item); continue; }
      removed++;
      videoDelivery.release(item.delivery);
      try { fs.unlinkSync(item.file); } catch {}
      log(`[video] ${scope} 已取消同源整条视频待发项：${String(item.title || '').slice(0, 40)}`);
    }
    if (removed) {
      if (kept.length) biliPending.set(scope, kept); else biliPending.delete(scope);
      savePendingVideoV2();
    }
    return removed;
  }

  function autoVideoAllowed(key, delivery, sourceIds) {
    if (!hasClipIntent(key, sourceIds)) return true;
    log(`[video] ${key} 检测到同源裁剪请求，阻止整条自动回传`);
    if (delivery?.variantId !== 'clip-intent' && delivery?.status !== 'sending') videoDelivery.release(delivery);
    return false;
  }

  /** 启动后首次用到时加载（不阻塞启动，也不依赖启动时序）。 */
  function loadPendingVideoV2() {
    try {
      if (!fs.existsSync(PENDING_VIDEO_FILE)) return 0;
      let data = null;
      try { data = JSON.parse(fs.readFileSync(PENDING_VIDEO_FILE, 'utf8')); }
      catch (error) {
        try { fs.renameSync(PENDING_VIDEO_FILE, PENDING_VIDEO_FILE + '.bad-' + Date.now()); } catch {}
        log('[video] 待发队列文件损坏，已备份并重置：' + (error?.message ?? error));
        return 0;
      }
      const list = Array.isArray(data?.items) ? data.items : [];
      // 队列活 30 分钟，普通去重只活 10 分钟。进程在移除待发项之前中断时，
      // 仍要认出磁盘上那一次实际投递，避免过了去重窗口就补发。
      const ledger = readJsonSafe(videoDeliveryFile, null);
      const receipts = new Map();
      const rows = Array.isArray(ledger?.records) ? ledger.records : [];
      const recoveryReceipts = Array.isArray(ledger?.recoveryReceipts) ? ledger.recoveryReceipts : [];
      const now = Date.now();
      const savedIntents = Array.isArray(data?.clipIntents) ? data.clipIntents : [];
      const restoredIntents = restoreClipIntents(savedIntents, now);
      for (const row of [...rows, ...recoveryReceipts]) {
        if (!Array.isArray(row?.ids) || !['sending', 'sent', 'fallback', 'unconfirmed'].includes(row.status)) continue;
        if (now - Number(row.at) >= BILI_PENDING_TTL_MS) continue;
        const key = canonicalV2Key(row.key);
        if (!key) continue;
        let ids = receipts.get(key);
        if (!ids) { ids = new Set(); receipts.set(key, ids); }
        for (const id of row.ids) if (String(id).startsWith('queued-video:')) ids.add(id);
      }
      let kept = 0;
      for (const it of list) {
        const key = canonicalV2Key(it?.key);
        const file = String(it?.file || '').trim();
        const at = Number(it?.at || 0);
        if (!key || !file) continue;
        if (!at || now - at >= BILI_PENDING_TTL_MS) { try { fs.unlinkSync(file); } catch {} continue; }
        try { if (!fs.existsSync(file) || fs.statSync(file).size < 1024) continue; } catch { continue; }
        const ids = Array.isArray(it.ids) ? it.ids.filter((id) => typeof id === 'string').slice(0, 8) : [];
        if (['sending', 'sent', 'unconfirmed', 'fallback'].includes(it.status)
            || ids.some((id) => receipts.get(key)?.has(id))) {
          log(`[video] ${key} 恢复时跳过已提交过的待发项，QQ 回执未知时先核对消息`);
          try { fs.unlinkSync(file); } catch {}
          continue;
        }
        const { record: delivery, existing } = videoDelivery.claim(key, ids, 'queued', null, it.asGif ? 'gif' : 'video', it.asGif ? gifDeliveryPolicy() : undefined);
        if (!delivery) {
          const blockedSource = ids.find((id) => hasClipIntent(key, [id]));
          if (blockedSource || existing?.variantId === 'clip-intent') {
            if (blockedSource) {
              dropPendingVideoSources(key, [blockedSource]);
              dropPendingLinkSources(key, [blockedSource]);
            }
            try { fs.unlinkSync(file); } catch {}
            log(`[video] ${key} 重启恢复时移除被来源账本拦截的整条待发项（原状态 ${existing?.status || 'unknown'}）`);
          } else {
            // 账本已有同源任务时，这个磁盘文件只是重复的待发副本。恢复时
            // 不会再有旧进程持有它，必须立即清掉，避免冲突文件一直留到缓存清理。
            try { fs.unlinkSync(file); } catch {}
            log(`[video] ${key} 重启恢复时移除与已有投递冲突的待发副本（原状态 ${existing?.status || 'unknown'}）`);
          }
          continue;
        }
        const cur = biliPending.get(key) || [];
        const biliSource = it.lane === 'bili' || it.sourcePlatform === 'bili'
          || ids.some((id) => String(id).startsWith('bili:'))
          || /^b23_|^BV/i.test(path.basename(file));
        cur.push({ lane: biliSource ? 'bili' : 'dyx', file, title: String(it.title || ''), uploader: String(it.uploader || ''), durationSec: Number(it.durationSec || 0), asGif: it.asGif === true,
          parentSource: it.parentSource, requireAudio: biliSource ? !it.asGif : it.requireAudio === true,
          sourcePlatform: biliSource ? 'bili' : '', at, ids, delivery });
        biliPending.set(key, cur);
        kept++;
      }
      // 同一条视频已确认发过 MP4，仍允许明确要求的 GIF。正在发送或未确认的回执保护所有格式。
      // 先认领成品，再恢复中断下载与等待链接，三者通过同一账本排重。
      function restoreLink(job) {
        const key = canonicalV2Key(job?.key);
        const lane = job?.lane;
        const url = String(job?.url || '').trim();
        const at = Number(job?.at);
        if (!key || !['bili', 'dyx'].includes(lane) || !Number.isFinite(at)
            || Date.now() - at >= BILI_PENDING_TTL_MS || at > Date.now() + 60000
            || (job.status && !['processing', 'queued'].includes(job.status))) return false;
        if (!/^https?:\/\//i.test(url) || sanitizeVideoUrl(url) !== url
            || (lane === 'bili' ? !extractBiliUrls(url).includes(url) : !extractDyxUrls(url, []).includes(url))) return false;
        const source = videoSourceId(url);
        const ids = [...new Set([source, ...(Array.isArray(job.ids) ? job.ids : [])].filter(id => typeof id === 'string' && id))];
        if (!source || hasClipIntent(key, ids)) return false;
        const asGif = job.asGif === true;
        const policy = asGif ? gifDeliveryPolicy() : undefined;
        // 账本常规去重窗口比恢复时间短，仅在该任务开始后留下的投递证据可跨窗口拦截。
        if (rows.some(row => row?.key === key && Number(row.at) >= at
          && ['sending', 'sent', 'fallback', 'unconfirmed'].includes(row?.status)
          && Array.isArray(row.ids) && row.ids.some(id => ids.includes(id))
          && (!asGif || ['sending', 'unconfirmed'].includes(row.status)
              || (row.format === 'gif' && (!row.gifVariant || row.gifVariant === policy.gifVariant))))) return false;
        const { record: delivery } = videoDelivery.claim(key, ids, 'queued', null, asGif ? 'gif' : 'video', policy);
        if (!delivery) return false;
        const completed = Array.isArray(job.completed) ? job.completed.filter(id => typeof id === 'string') : undefined;
        downloads.restore(key, lane, { url, senderId: job.senderId, asGif, at, delivery, completed });
        return true;
      }
      const activeJobs = restoreActiveVideoLinks(data?.active, {
        now: Date.now(), ttlMs: BILI_PENDING_TTL_MS,
      });
      const restoredActive = activeJobs.filter(restoreLink).length;
      const links = Array.isArray(data?.links) ? data.links : [];
      const restoredLinks = links.filter(restoreLink).length;
      if (kept) log('[video] 已恢复重启前待发视频 ' + kept + ' 条');
      if (restoredLinks) log('[video] 已恢复重启前排队链接 ' + restoredLinks + ' 条');
      if (restoredActive) log('[video] 已恢复重启中断的视频下载任务 ' + restoredActive + ' 条');
      if (restoredIntents) log('[video] 已恢复重启前同源裁剪保护 ' + restoredIntents + ' 条');
      if (kept !== list.length || restoredLinks !== links.length || data?.active?.length
          || restoredIntents !== savedIntents.length) savePendingVideoV2();
      if (restoredLinks || restoredActive) downloads.resume();
      return kept + restoredLinks + restoredActive;
    } catch (error) { log('[video] 待发队列加载失败：' + (error?.message ?? error)); return 0; }
  }

  function ensurePendingVideoLoaded() {
    if (pendingVideoLoaded) return;
    pendingVideoLoaded = true;
    loadPendingVideoV2();
  }

  function biliQueuePush(key, item) {
    const list = biliPending.get(key) || [];
    list.push(item);
    // 两个下载通道都会等待同一轮发送完成，不能丢弃已下载的成品。
    biliPending.set(key, list);
    savePendingVideoV2();
  }

  // 2026-11-22：排队满 / 超频 时给群里一句人话，别静默丢（3 分钟冷却防刷）
  const videoNoticeAt = new Map();
  function notifyVideoGate(key, text) {
    try {
      const noticeKey = key + '\n' + String(text || '');
      const last = Number(videoNoticeAt.get(noticeKey) || 0);
      if (Date.now() - last < 180000) return;
      videoNoticeAt.set(noticeKey, Date.now());
      if (videoNoticeAt.size > 500) { for (const [k, at] of videoNoticeAt) if (Date.now() - at >= 180000) videoNoticeAt.delete(k); }
      void sendToQQ(key, text, { ai: true }).catch(() => {});
    } catch {}
  }

  function autoMediaAllowed(key, lane) {
    if (deps.currentMode !== 'reserved2' || cfg.socialV2?.biliVideo?.enabled === false
        || (lane === 'dyx' && cfg.socialV2?.biliVideo?.dyx === false)) return false;
    try { captureSendGuard(key, { ai: true })(); return true; }
    catch { return false; }
  }

  // 登录与模式初始化可能先后完成。重连、启动和恢复暂停时都能继续，不依赖新消息。
  function resumeVideoWorkV2() {
    if (!deps.modeKnown || deps.currentMode !== 'reserved2' || SELF_GUARD.mismatch
        || !snowlumaHealth.connected || snowlumaHealth.accountOnline === false || !deps.selfUserId) return;
    ensurePendingVideoLoaded();
    for (const key of biliPending.keys()) void flushBiliPendingV2(key);
    downloads.resume();
  }

  function flushReadyVideosV2(key) {
    ensurePendingVideoLoaded();
    if (biliPending.has(key)) return flushBiliPendingV2(key);
  }

  function flushBiliPendingV2(key) {
    const current = videoFlushTasks.get(key);
    if (current) return current;
    const task = Promise.resolve().then(() => drainReadyVideosV2(key));
    videoFlushTasks.set(key, task);
    return task;
  }

  async function drainReadyVideosV2(key) {
    biliFlushing.set(key, null);
    try {
      let item;
      while ((item = biliPending.get(key)?.find(entry =>
        Date.now() - entry.at >= BILI_PENDING_TTL_MS || autoMediaAllowed(key, entry.lane)))) {
        biliFlushing.set(key, item);
        let deferred = false;
        try {
          if (Date.now() - item.at >= BILI_PENDING_TTL_MS) {
            try { fs.unlinkSync(item.file); } catch {}
            log('[video] ' + key + ' 待发视频过期丢弃：' + String(item.title || '').slice(0, 40));
          } else {
            const result = await deliverAutoVideo(key, item, item.delivery);
            deferred = result?.sendStatus === 'queued' && item.delivery?.status === 'queued' && !autoMediaAllowed(key, item.lane);
          }
        } catch (error) {
          log('[video] 自动回传异常：' + (error?.message ?? error));
          if (item.delivery?.status !== 'sending' && !['sent', 'unconfirmed', 'fallback'].includes(item.delivery?.status)) {
            await sendToQQ(key, '这条视频处理失败，暂时没有发出来。', { ai: true }).catch(() => {});
          }
        } finally {
          if (!deferred) {
            videoDelivery.release(item.delivery);
            const remaining = (biliPending.get(key) || []).filter((entry) => entry !== item);
            if (remaining.length) biliPending.set(key, remaining);
            else biliPending.delete(key);
          }
          savePendingVideoV2();
        }
      }
    } finally { biliFlushing.delete(key); videoFlushTasks.delete(key); }
  }

  async function deliverAutoVideo(key, item, delivery) {
    // item.asGif 来自这两处：消息里明确说了「发GIF/转GIF」，或待发队列落盘时带着这个意图。
    const asGif = item.asGif === true;
    const sourceIds = (delivery?.ids || []).filter((id) => /^(?:bili:|x:|x-media:|x-gif:|douyin:|url:)/.test(String(id)));
    if (item.parentSource) sourceIds.push(item.parentSource);
    const blockedSource = sourceIds.find((id) => hasClipIntent(key, [id]));
    if (blockedSource) {
      videoDelivery.release(delivery);
      try { fs.unlinkSync(item.file); } catch {}
      dropPendingLinkSources(key, [blockedSource]);
      return { sendStatus: 'failed', sent: false, error: '同源视频正在执行裁剪请求' };
    }
    let noticeStarted = false;
    let finalNoticeStarted = false;
    const retryNotice = media => media + '已重试一次，仍无法确认送达。请先核对群消息，我不会再重发。';
    const onQuiet = async (media, stage) => {
      const label = media === 'image' ? '动图' : '视频';
      if (stage === 'afterRetry') {
        if (finalNoticeStarted) return false;
        finalNoticeStarted = true;
        const suffix = noticeStarted ? '' : VIDEO_DEDUPE_MS / 60000 + ' 分钟内会自动去重。';
        await sendToQQ(key, retryNotice(label) + suffix, { ai: true });
        return true;
      }
      if (noticeStarted) return;
      noticeStarted = true;
      log('[video] 群内暂无后续消息，提前发送原有回执提示，再核对两次');
      await sendToQQ(key, 'QQ 没给' + label + '回执。只有群记录能确认缺失时才会重试一次，无法确认就不重发。' + VIDEO_DEDUPE_MS / 60000 + ' 分钟内会自动去重。', { ai: true });
    };
    const result = await sendVideoToQQ(key, item.file, { own: delivery, onQuiet, asGif, requireAudio: item.requireAudio === true });
    if (result.sent) {
      appendActivity(key + ' [video] 已发出 ' + result.format + ' ' + String(item.title || '').slice(0, 40));
      biliNoteIntroV2(key, { ...item, kind: result.format === 'video' ? 'video' : 'preview' });
      if (result.format === 'video') await sendBiliIntroNoteV2(key, item);
      void nudgeVideoCommentaryV2(key);
    } else if (result.sendStatus === 'unconfirmed') {
      // 回执未知 = 可能已经发出去了。此时换格式补发就是群里两条不同格式的重复内容，
      // 只告知先核对会话，不改格式补发。
      log('[video] ' + key + ' 回执未确认，保持原格式不补发：' + String(result.note || '').slice(0, 80));
      const media = result.format === 'gif' ? '动图' : result.format === 'frames' ? '视频预览' : '视频';
      const chat = key.startsWith('group:') ? '群消息' : '聊天记录';
      if (result.riskHold) {
        // QQ 空回执 = 媒体风控：发送器已按冷却策略处理（冷却结束后最多补发一次），
        // 这里不再承诺额外重发，也不把「未确认」讲成「肯定没发出去」。
        const riskNotice = delivery?.historyRetried
          ? `QQ 空回执（疑似媒体风控），冷却后已按原格式补发一次，仍没有回执。请先核对${chat}，我不会再自动补发。`
          : `QQ 没给${media}回执（空回执，疑似媒体风控）。请先核对${chat}，我不会自动重发。`;
        if (!finalNoticeStarted && (!noticeStarted || delivery?.historyRetried)) {
          const text = noticeStarted || delivery?.historyRetried
            ? riskNotice
            : riskNotice + `${VIDEO_DEDUPE_MS / 60000} 分钟内重贴同一链接会被跳过，确认没收到请等这段时间过后再发。`;
          await sendToQQ(key, text, { ai: true }).catch(() => {});
        }
      } else {
        const notice = delivery?.historyRetried
          ? retryNotice(media)
          : `QQ 没给${media}回执，可能已经发出。请先核对${chat}，我不会自动重发。`;
        if (!finalNoticeStarted && (!noticeStarted || delivery?.historyRetried)) {
          const text = noticeStarted ? notice : notice + `${VIDEO_DEDUPE_MS / 60000} 分钟内重贴同一链接会被跳过，确认没收到请等这段时间过后再发。`;
          await sendToQQ(key, text, { ai: true }).catch(() => {});
        }
      }
    } else if (result.sendStatus === 'failed') {
      if (item.parentSource) downloads.forget(key, item.parentSource);
      for (const source of delivery.ids) {
        downloads.forget(key, source);
      }
      // result.note 是固定阶段文案（转 GIF 失败：…），不带 stderr/路径/URL。
      const why = String(result.note || '').slice(0, 120);
      await sendToQQ(key, asGif
        ? (why || '转 GIF 失败：原因不明') + '\n需要的话我可以再试一次，或者你说一声按视频发。'
        : '这条视频和预览都没发出去，需要的话可以重新发链接。', { ai: true }).catch(() => {});
    }
    return result;
  }

  function sendReadyVideo(key, lane, item, delivery, batch) {
    const queueId = 'queued-video:' + crypto.randomUUID();
    const { record } = videoDelivery.claim(key, [queueId, ...delivery.ids], 'queued', delivery, item.asGif ? 'gif' : 'video', item.asGif ? gifDeliveryPolicy() : undefined);
    if (!record) {
      videoDelivery.release(delivery);
      try { fs.unlinkSync(item.file); } catch {}
      return;
    }
    // 下载任务和成品在同一次落盘中交接，重启时只会恢复其中一份。
    // 多媒体帖仍有后续任务，当前项和父任务进度一起落盘。
    if (batch) batch.item.completed.push(batch.id);
    else downloads.detach(key, lane, delivery);
    const { file, title, uploader, durationSec, asGif, requireAudio, sourcePlatform } = item;
    biliQueuePush(key, { lane, file, title, uploader, durationSec, parentSource: batch?.source, asGif: asGif === true, requireAudio: requireAudio === true,
      sourcePlatform: sourcePlatform === 'bili' ? 'bili' : '', at: Date.now(), ids: [queueId, ...record.ids.filter((id) => id !== queueId)], delivery: record });
    return flushBiliPendingV2(key);
  }

  function getActiveVideo(key) { return biliFlushing.get(key); }

  return {
    downloads, videoSenderCheck, videoSenderCommit, savePendingVideoV2, noteClipIntent, hasClipIntent,
    autoVideoAllowed, ensurePendingVideoLoaded, notifyVideoGate, autoMediaAllowed, resumeVideoWorkV2,
    flushReadyVideosV2, flushBiliPendingV2, sendReadyVideo, getActiveVideo,
  };
}
