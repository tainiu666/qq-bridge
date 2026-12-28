import { resolveMediaFfmpegPath } from '../ffmpeg-path.js';
import { checkGroupMedia, inspectAfterRetry } from './verify.js';
import { classifyVideoDelivery } from './receipt.js';

// 视频发送链路（2026-12-27 视频板块重写）：
// - 回执分类：classifyVideoDelivery 区分 sent / unconfirmed / failed，并标出 QQ 空回执风控信号；
// - 媒体风控闸门（mediaRiskGate）：冷却与媒体间隔的等待都在会话发送队列之外完成，
//   队列槽位里只放真正的 postOneBot 提交，冷却期间同会话文本/图片照常发送；
// - 空回执不立即重试：先群历史核对，确认未送达后等冷却结束再原格式补发一次（历史为 possible/unknown 则不补发）；
// - 明确拒绝才降级 GIF/抽帧；回执未确认一律保持原格式。
export function createVideoSender(deps) {
  const {
    confirmedMessageId, sendImageToQQ, looksLikeUnknownSendError, ensurePendingVideoLoaded, canonicalV2Key,
    videoIdsForFile, gifOptionsFor, sendTrackedVideo, videoToGif, log, gifFailureText, videoFileId,
    videoDelivery, fs, gifDeliveryPolicy, prepareVideoDelivery, path, captureSendGuard, messageSendQueue,
    prepareVideoForQq, sendAddressOfKey, messageTransport, deliveryError, definitelyNotSubmitted, process,
    cfg, ROOT, STATE_DIR, runMediaProcess,
  } = deps;
  const riskGate = deps.mediaRiskGate ?? null;
  const waitMediaTurn = async () => { if (riskGate) await riskGate.waitTurn(); };
  // 空回执是 QQ 媒体风控信号：默认不自动补发，必须人工核对后由用户重新发起。
  const retryAfterRisk = () => cfg?.socialV2?.biliVideo?.retryAfterRiskEmptyReceipt === true;
  // 视频发送总开关：biliVideo.enabled=false 时自动回传、AI 工具、控制台、GIF/预览、裁剪上传全部停掉。
  const videoSendDisabled = () => cfg?.socialV2?.biliVideo?.enabled === false;
  const disabledResult = (format = 'video') => {
    const error = '视频发送已临时关闭（socialV2.biliVideo.enabled=false）';
    return { status: 'failed', sendStatus: 'failed', sent: false, duplicate: false, format, note: error, error };
  };

  async function sendVideoPreviewNow(key, buffer, format, status = 'sent', onQuiet) {
    if (videoSendDisabled()) return { status: 'failed', format, error: '视频发送已临时关闭（socialV2.biliVideo.enabled=false）' };
    let retried = false;
    let riskHold = false;
    try {
      // 等待闸门后在同步段内复核并记账：两个并发预览不会都按旧间隔通过。
      let admitted = false;
      for (let round = 0; round < 50; round++) {
        await waitMediaTurn();
        if (riskGate?.needsWait?.()) continue;
        try { riskGate?.noteSubmitted?.(); } catch {}
        admitted = true;
        break;
      }
      if (!admitted) return { status: 'failed', format, error: '媒体风控冷却未结束，本次未提交' };
      const messageId = confirmedMessageId(await sendImageToQQ(key, buffer, {
        onQuiet,
        onRetry: () => { retried = true; },
        // 视频预览/GIF 走发图通道，但空回执时不能再触发发图层的自动重试。
        retryOnEmptyReceipt: false,
        onRiskSignal: (delivery) => {
          riskHold = true;
          try { riskGate?.noteOutcome?.(classifyVideoDelivery(delivery)); } catch {}
        },
      }));
      if (messageId !== null) {
        try { riskGate?.noteOutcome?.({ outcome: 'sent', riskSignal: false }); } catch {}
        return { status, format, messageId };
      }
    } catch (error) {
      if (!looksLikeUnknownSendError(error)) throw error;
    }
    return {
      status: 'unconfirmed', format,
      ...(retried ? { historyRetried: true } : {}),
      ...(riskHold ? { riskHold: true, ...(riskGate?.pausedUntil > 0 ? { retryAt: riskGate.pausedUntil } : {}) } : {}),
    };
  }

  /**
   * 明确要求「发 GIF / 转 GIF」：整条链路只出 GIF。
   *   · 转换失败 → failed + 真实原因，不改发 MP4；
   *   · QQ 回执未知 → unconfirmed，不补发视频或抽帧。
   */
  async function sendGifToQQ(key, filePath, { ids, own, onQuiet, gifOpts = {} } = {}) {
    ensurePendingVideoLoaded();
    const scope0 = canonicalV2Key(key);
    const list = ids || await videoIdsForFile(key, filePath);
    const options = gifOptionsFor(gifOpts);
    return sendTrackedVideo(key, list, async (scope, beforeSubmit) => {
      const gif = await videoToGif(filePath, options);
      if (!gif.ok) {
        log('[video] 转 GIF 失败（明确要求 GIF，不改发视频）：stage=' + (gif.stage || '?')
          + ' attempts=' + (gif.attempts || 0) + ' ' + String(gif.error || '').slice(0, 140));
        return { status: 'failed', format: 'gif', stage: gif.stage || 'unknown', error: gifFailureText(gif.stage) };
      }
      try {
        const gifId = await videoFileId(gif.file);
        videoDelivery.remember(scope0, gifId, list);
        const buffer = fs.readFileSync(gif.file);
        beforeSubmit();
        return await sendVideoPreviewToQQ(scope, buffer, 'gif', 'sent', onQuiet);
      } finally { try { fs.unlinkSync(gif.file); } catch {} }
    }, own, 'gif', gifDeliveryPolicy(options));
  }

  async function sendVideoToQQ(key, filePath, { urls = [], own, asGif = false, onQuiet, gifOpts = {}, requireAudio = false } = {}) {
    ensurePendingVideoLoaded();
    if (videoSendDisabled()) return disabledResult(asGif ? 'gif' : 'video');
    const { ids, duplicate } = await prepareVideoDelivery(key, filePath, urls, own);
    if (duplicate) return duplicate;
    if (asGif || ids.some((id) => String(id).startsWith('x-gif:'))) {
      return sendGifToQQ(key, filePath, { ids, own, onQuiet, gifOpts });
    }
    const fileName = path.basename(filePath);
    const isBiliDownload = /^b23_/i.test(fileName) || /^BV[0-9A-Za-z]{8,12}\./i.test(fileName);
    const audioRequired = requireAudio || isBiliDownload || ids.some((id) => String(id).startsWith('bili:'));
    return sendTrackedVideo(key, ids, (scope, beforeSubmit) => uploadVideoToQQ(scope, filePath, { requireAudio: audioRequired, beforeSubmit, onQuiet }), own);
  }

  function buildVideoSegment(filePath, thumb, meta) {
    // OneBot 的 video 段本身不带 duration/width/height，SnowLuma 退化成 1 秒/封面尺寸，
    // 电脑 QQ 因此画不出气泡；这里用 ffprobe 读真实值一起发出去。
    const data = { file: filePath };
    if (thumb) data.thumb = thumb;
    if (meta.duration) data.duration = meta.duration;
    if (meta.width) data.width = meta.width;
    if (meta.height) data.height = meta.height;
    return { type: 'video', data };
  }

  async function sendFrameFallback(key, filePath, meta, onQuiet, requestedCount) {
    const framePaths = [];
    try {
      const ffmpeg = resolveMediaFfmpegPath(cfg);
      const duration = Number(meta.duration) || 0;
      // 默认只发 1 张预览帧（可配置 1~3；显式设 0 关闭抽帧降级）。
      const frameCount = requestedCount ?? 1;
      if (frameCount <= 0) return { status: 'failed', format: 'video', error: '视频被拒绝，自动抽帧预览已关闭' };
      const positions = frameCount === 1 ? [0.5] : frameCount === 2 ? [0.25, 0.75] : [0.15, 0.5, 0.85];
      const stops = duration > 1 ? positions.map((p) => (duration * p).toFixed(2)) : ['0'];
      const dir = path.join(STATE_DIR, 'bili');
      fs.mkdirSync(dir, { recursive: true });
      const prefix = 'vf-' + crypto.randomUUID();
      const frames = stops.map((stop, i) => ({ stop, file: path.join(dir, `${prefix}-${i}.jpg`) }));
      framePaths.push(...frames.map((frame) => frame.file));
      const extract = async (list, merged) => {
        // 合并模式：每个输入独立 -ss，再按输入顺序 -map 到各自的输出文件。
        const args = merged
          ? ['-y', '-loglevel', 'error', ...list.flatMap(({ stop }) => ['-ss', stop, '-i', filePath]),
            ...list.flatMap(({ file }, i) => ['-map', `${i}:v:0`, '-frames:v', '1', '-q:v', '3', file])]
          : ['-y', '-loglevel', 'error', '-ss', list[0].stop, '-i', filePath, '-frames:v', '1', '-q:v', '3', list[0].file];
        let ok = false;
        try {
          const extracted = await runMediaProcess(ffmpeg, args, { timeoutMs: 30_000, stage: 'video-fallback-frame' });
          ok = extracted.status === 0;
          if (!ok) log('[video] 抽帧失败：' + (extracted.error?.message ?? extracted.status));
        } catch (error) { log('[video] 抽帧失败：' + (error?.message ?? error)); }
        if (!ok) for (const { file } of list) { try { fs.unlinkSync(file); } catch {} }
        return ok;
      };
      // 一次 FFmpeg 内完成全部抽帧；失败（含异常/超时）才退回逐帧独立抽取，半成品先清掉。
      if (frames.length === 1) {
        await extract(frames, false);
      } else if (!await extract(frames, true)) {
        for (const frame of frames) await extract([frame], false);
      }
      let delivered;
      for (const frame of framePaths) {
        try {
          if (!fs.existsSync(frame) || fs.statSync(frame).size <= 2048) continue;
          const sent = await sendVideoPreviewNow(key, fs.readFileSync(frame), 'frames', 'fallback');
          if (sent.messageId == null) return { status: delivered != null ? 'fallback' : 'unconfirmed', format: 'frames', messageId: delivered };
          delivered ??= sent.messageId;
        } catch (error) { log('[video] 抽帧发送失败：' + (error?.message ?? error)); }
      }
      if (delivered != null) return { status: 'fallback', format: 'frames', messageId: delivered };
      return { status: 'failed' };
    } finally {
      for (const frame of framePaths) { try { fs.unlinkSync(frame); } catch {} }
    }
  }

  async function sendFallbackPreview(key, filePath, meta, onQuiet) {
    // 明确被拒绝才降级。GIF 也明确失败时才尝试抽帧；两项都可在风控期显式关闭。
    const bv = cfg?.socialV2?.biliVideo ?? {};
    const allowGif = bv.fallbackToGif !== false;
    const rawFrames = Math.trunc(Number(bv.fallbackFrames));
    const frameCount = Number.isFinite(rawFrames) ? Math.min(3, Math.max(0, rawFrames)) : 1;
    if (allowGif) {
      try {
        const gif = await videoToGif(filePath, {
          ffmpegPath: resolveMediaFfmpegPath(cfg),
          maxBytes: Number(bv.gifMaxBytes) || 6 * 1024 * 1024,
          maxSeconds: Number(bv.gifSeconds) || 8
        });
        if (gif.ok) {
          try {
            return await sendVideoPreviewNow(key, fs.readFileSync(gif.file), 'gif', 'fallback', onQuiet);
          } finally { try { fs.unlinkSync(gif.file); } catch {} }
        }
        log('[video] 转 GIF 未成：' + String(gif.error || '').slice(0, 120));
      } catch (error) { log('[video] 转 GIF 异常：' + (error?.message ?? error)); }
    }
    if (frameCount <= 0) return { status: 'failed', format: 'video', error: '视频被拒绝，自动 GIF/抽帧预览已关闭' };
    return sendFrameFallback(key, filePath, meta, onQuiet, frameCount);
  }

  async function uploadVideoNow(key, filePath, { requireAudio = false, beforeSubmit, onQuiet } = {}) {
    if (videoSendDisabled()) return disabledResult('video');
    const sendGuard = captureSendGuard(key, { ai: true });
    const self = deps.getVideoSelfId?.();
    function guard() {
      sendGuard();
      if (self && deps.getVideoSelfId() !== self) throw new Error('QQ 账号已变化');
    }
    guard();
    let session = null;
    let failure = '';
    let historyRetry = false;
    let riskHold = false;
    let retryAt = 0;
    const unknown = { status: 'unconfirmed', format: 'video' };
    // retryAt 只是风控闸门的暂停截止时刻；最终结果是否已经/将会补发看 historyRetried，不能拿 retryAt 猜。
    const riskFields = () => (riskHold ? { riskHold: true, ...(retryAt > 0 ? { retryAt } : {}) } : {});
    // 转码/探测/元数据在首次提交所在的同一个队列槽位里完成：同群文字仍排在视频之后。
    async function prepareSession() {
      // 【2026-11-28 修】AV1/VP9/H.265 在电脑 QQ 上只出封面，发之前统一转 H.264。
      const preparation = await prepareVideoForQq(filePath, { requireAudio });
      if (!preparation.ok) return { status: 'failed', format: 'video', error: preparation.error };
      const [kind, id] = sendAddressOfKey(key);
      const { thumbnail: thumb, metadata: meta } = preparation;
      const seg = buildVideoSegment(preparation.filePath, thumb, meta);
      if (thumb) log('[bili] 已附带封面 ' + path.basename(thumb) + '（绕开 SnowLuma 坏掉的解码器）');
      log('[bili] 视频元数据：' + meta.duration + '秒 ' + meta.width + 'x' + meta.height);
      session = { prepared: preparation.filePath, cleanup: preparation.cleanup, meta, seg, kind, id };
      return null;
    }
    try {
      let attempts = 0;
      let deferrals = 0;
      while (attempts < 2) {
        // 风控冷却/媒体间隔：在会话发送队列之外等，冷却期间同会话文本/图片不被堵住。
        await waitMediaTurn();
        guard();
        let step;
        try {
          step = await messageSendQueue.enqueue(key, async () => {
            guard();
            if (!session) {
              const failed = await prepareSession();
              if (failed) return { terminal: failed };
            }
            const { kind, id, seg } = session;
            let started;
            const delivery = await messageTransport.postOneBot(kind, id, [seg], {
              timeoutMs: 180000, info: { kind: 'video', preview: '[视频]' },
              beforeSubmit: () => {
                guard();
                // 槽位内最后一道闸：并发请求可能都已在槽位外等过冷却，真正提交前必须仍满足冷却与间隔。
                if (riskGate?.needsWait?.()) {
                  const deferred = new Error('媒体发送冷却或间隔尚未结束');
                  deferred.code = 'MEDIA_GATE_DEFERRED';
                  throw deferred;
                }
                beforeSubmit?.();
                started = Date.now();
                if (historyRetry) unknown.historyRetried = true;
                try { riskGate?.noteSubmitted?.(); } catch {}
              }
            });
            return { delivery, started };
          });
        } catch (error) {
          // 槽位内复核未通过：不占着队列等，释放槽位后在队列外重新等待再入队。
          if (error?.code === 'MEDIA_GATE_DEFERRED') {
            if (deferrals++ < 20) continue;
            log('[video] 媒体发送闸门持续繁忙，本次未提交（冷却/间隔仍未结束）');
            const fields = riskFields();
            if (!fields.retryAt && riskGate?.pausedUntil > 0) fields.retryAt = riskGate.pausedUntil;
            return { status: 'failed', format: 'video', error: '媒体风控冷却未结束，本次未提交', ...fields };
          }
          throw error;
        }
        if (step.terminal) return step.terminal;
        const { delivery, started } = step;
        const { kind, id } = session;
        const isFirst = attempts === 0;
        attempts++;
        const verdict = classifyVideoDelivery(delivery);
        if (verdict.outcome === 'unconfirmed') {
          const allowRiskRetry = retryAfterRisk();
          if (verdict.riskSignal) {
            riskHold = true;
            if (riskGate) riskGate.noteOutcome(verdict);
            if (riskGate) retryAt = riskGate.pausedUntil ?? 0;
            log('[video] QQ 空回执（疑似风控）：不立即重试'
              + (allowRiskRetry ? '（已显式开启冷却后补发）' : '且默认不自动补发，请人工核对')
              + (riskGate ? '；媒体发送暂停 ' + Math.ceil(riskGate.pauseRemaining() / 1000) + 's' : ''));
          } else {
            log('[video] QQ 未确认视频送达：' + String(delivery.error || '回执未知').slice(0, 90));
          }
          // 空回执默认不读历史、不补发：风险信号下任何自动二次上传都可能继续撞风控。
          if (isFirst && kind === 'group' && started && (!verdict.riskSignal || allowRiskRetry)) {
            const check = await checkGroupMedia({ media: 'video', onQuiet, delivery, group: id, self, started, ended: Date.now(),
              read: deps.readVideoHistory, guard, delay: deps.historyDelay });
            if (check === 'absent') {
              log(riskHold && riskGate
                ? '[video] 群历史确认未见本号视频：等风控冷却结束后原格式补发一次'
                : '[video] 两次群历史连续覆盖提交时段且未见本号视频，原格式重试一次');
              historyRetry = true;
              if (riskHold && riskGate) retryAt = riskGate.pausedUntil ?? 0;
              continue;
            }
            log(check === 'possible' ? '[video] 历史已有本号视频，不重复发' : '[video] 群历史证据不足，不重发');
          } else if (isFirst && verdict.riskSignal && !allowRiskRetry) {
            log('[video] 空回执按风控处理：不查询历史补发，保持 unconfirmed 等待人工核对');
          }
          if (historyRetry && started) {
            const state = await inspectAfterRetry({ media: 'video', onQuiet, group: id, self, started, ended: Date.now(),
              read: deps.readVideoHistory, guard, delay: deps.historyDelay });
            log('[video] 重试后复核：' + state + '，不再重发');
          }
          if (riskHold && riskGate) retryAt = riskGate.pausedUntil ?? 0;
          return { ...unknown, ...riskFields() };
        }
        if (historyRetry && verdict.outcome !== 'sent') return { ...unknown, ...riskFields() };
        if (verdict.outcome === 'failed') {
          const error = deliveryError(delivery);
          if (definitelyNotSubmitted(delivery.raw)) {
            const code = delivery.raw?.cause?.code || delivery.raw?.code || '';
            log('[video] QQ 视频请求异常：' + (code || error?.message || '未知错误'));
            // 只有能确认未连接到网关时才安全重试。上传中断、请求超时一律不重发。
            if (isFirst) continue;
            failure = '本地发送通道未连通';
            break;
          }
          // 有 retcode 的响应是网关明确拒绝。HTTP 4xx 的纯错误页也说明请求已被拒绝，
          // 允许沿用既有的 GIF/抽帧预览降级流程。
          if (delivery.raw?.retcode === undefined) {
            const status = Number(delivery.httpStatus);
            if (status >= 400 && status < 500) {
              failure = delivery.error || 'QQ 明确拒绝视频发送';
              break;
            }
            return { status: 'unconfirmed', format: 'video' };
          }
          failure = delivery.error || 'QQ 明确拒绝视频发送';
          break;
        }
        try { riskGate?.noteOutcome?.({ outcome: 'sent', riskSignal: false }); } catch {}
        return { status: 'sent', format: 'video', messageId: delivery.messageId };
      }
      log('[video] 视频发送明确失败，尝试降级：' + failure.slice(0, 90));
      return await sendFallbackPreview(key, session.prepared, session.meta, onQuiet);
    } catch (error) {
      if (historyRetry) {
        // 补发尝试被 guard 等挡下时也要让调用方知道已经核对过历史并尝试过补发。
        unknown.historyRetried = true;
        return { ...unknown, ...riskFields() };
      }
      throw error;
    } finally {
      try { session?.cleanup?.(); } catch {}
    }
  }

  // 同一会话的媒体入口按调用顺序串行：前一条视频/GIF/预览未结束时，后一条在队列外排队等待，
  // 既保证同会话媒体顺序与闸门间隔，也不占用会话文本/图片的发送队列槽位。
  // 降级路径调用内部的 Now 版本，避免在自己的链上等待自己（死锁）。
  const keyTurns = new Map();
  function serializeByKey(key, task) {
    const prev = keyTurns.get(key) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(task);
    const tail = run.catch(() => {});
    keyTurns.set(key, tail);
    tail.then(() => { if (keyTurns.get(key) === tail) keyTurns.delete(key); });
    return run;
  }
  function sendVideoPreviewToQQ(key, buffer, format, status = 'sent', onQuiet) {
    return serializeByKey(key, () => sendVideoPreviewNow(key, buffer, format, status, onQuiet));
  }
  function uploadVideoToQQ(key, filePath, opts = {}) {
    return serializeByKey(key, () => uploadVideoNow(key, filePath, opts));
  }
  return { sendVideoPreviewToQQ, sendVideoToQQ, uploadVideoToQQ };
}
