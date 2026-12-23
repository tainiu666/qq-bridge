import { resolveMediaFfmpegPath } from '../ffmpeg-path.js';
import { checkGroupMedia, inspectAfterRetry } from './video-history.js';

export function createVideoSender(deps) {
  const {
    confirmedMessageId, sendImageToQQ, looksLikeUnknownSendError, ensurePendingVideoLoaded, canonicalV2Key,
    videoIdsForFile, gifOptionsFor, sendTrackedVideo, videoToGif, log, gifFailureText, videoFileId,
    videoDelivery, fs, gifDeliveryPolicy, prepareVideoDelivery, path, captureSendGuard, messageSendQueue,
    prepareVideoForQq, sendAddressOfKey, messageTransport, deliveryError, definitelyNotSubmitted, process,
    cfg, ROOT, STATE_DIR, runMediaProcess,
  } = deps;

  async function sendVideoPreviewToQQ(key, buffer, format, status = 'sent', onQuiet) {
    let retried = false;
    try {
      const messageId = confirmedMessageId(await sendImageToQQ(key, buffer, { onQuiet, onRetry: () => { retried = true; } }));
      if (messageId !== null) return { status, format, messageId };
    } catch (error) {
      if (!looksLikeUnknownSendError(error)) throw error;
    }
    return { status: 'unconfirmed', format, ...(retried ? { historyRetried: true } : {}) };
  }

  /**
   * 明确要求「发 GIF / 转 GIF」：整条链路只出 GIF。
   *
   * 【2026-12-07 新增】线上复现：群员把 X 链接和「发GIF」贴在一起，桥接按 MP4 发了。
   * 这里把「明确要 GIF」的语义钉死：
   *   · 转换失败（ffmpeg 起不来 / 输入坏 / 真超限）→ failed + 真实原因，**不改发 MP4**；
   *   · QQ 回执未知 → unconfirmed，**不再补发视频或抽帧**，先让人核对群消息。
   */
  async function sendGifToQQ(key, filePath, { ids, own, onQuiet, gifOpts = {} } = {}) {
    ensurePendingVideoLoaded();
    const scope0 = canonicalV2Key(key);
    const list = ids || await videoIdsForFile(key, filePath);
    const options = gifOptionsFor(gifOpts);
    return sendTrackedVideo(key, list, async (scope, beforeSubmit) => {
      const gif = await videoToGif(filePath, options);
      if (!gif.ok) {
        // 原始 stderr / 路径 / 下载 URL 只进内部日志；对外（QQ 文本、接口、MCP 回执）
        // 一律用固定阶段文案，别把内部细节漏出去。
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

  async function uploadVideoToQQ(key, filePath, { requireAudio = false, beforeSubmit, onQuiet } = {}) {
    const sendGuard = captureSendGuard(key, { ai: true });
    return messageSendQueue.enqueue(key, () => uploadVideoToQQNow(key, filePath, { requireAudio, beforeSubmit, onQuiet }, sendGuard));
  }

  async function uploadVideoToQQNow(key, filePath, { requireAudio, beforeSubmit, onQuiet }, sendGuard) {
    sendGuard();
    // 【2026-11-28 修】AV1/VP9/H.265 在电脑 QQ 上只出封面，发之前统一转 H.264
    const origPath = filePath;
    const preparation = await prepareVideoForQq(origPath, { requireAudio });
    if (!preparation.ok) return { status: 'failed', format: 'video', error: preparation.error };
    filePath = preparation.filePath;
    const dropTranscoded = preparation.cleanup;
    const [kind, id] = sendAddressOfKey(key);
    // 【2026-11-12 修·PC QQ 空白】OneBot 的 video 段本身不带 duration/width/height，
    // SnowLuma 会退化成 duration=1、宽高取封面尺寸 —— 手机 QQ 自己解码照常播，
    // 电脑 QQ 依赖这些服务端元数据画气泡，收到「1 秒的视频」就画不出画面。
    // SnowLuma 已打过 tools/patch-snowluma-video-meta.py 补丁（透传这三个字段），
    // 所以这里用 ffprobe 读真实值一起发出去。
    const { thumbnail: thumb, metadata: meta } = preparation;
    const data = { file: filePath };
    if (thumb) data.thumb = thumb;
    if (meta.duration) data.duration = meta.duration;
    if (meta.width) data.width = meta.width;
    if (meta.height) data.height = meta.height;
    const seg = { type: 'video', data };
    if (thumb) log('[bili] 已附带封面 ' + path.basename(thumb) + '（绕开 SnowLuma 坏掉的解码器）');
    log('[bili] 视频元数据：' + meta.duration + '秒 ' + meta.width + 'x' + meta.height);
    let failure = '';
    let historyRetry = false;
    const unknown = { status: 'unconfirmed', format: 'video' };
    const self = deps.getVideoSelfId?.();
    function guard() {
      sendGuard();
      if (self && deps.getVideoSelfId() !== self) throw new Error('QQ 账号已变化');
    }
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        guard();
        let started;
        const delivery = await messageTransport.postOneBot(kind, id, [seg], {
          timeoutMs: 180000, info: { kind: 'video', preview: '[视频]' },
          beforeSubmit: () => {
            guard();
            beforeSubmit?.();
            started = Date.now();
            if (historyRetry) unknown.historyRetried = true;
          }
        });
        if (delivery.status === 'unconfirmed') {
          log('[video] QQ 未确认视频送达：' + String(delivery.error || '回执未知').slice(0, 90));
          if (kind === 'group' && attempt === 0) {
            const check = await checkGroupMedia({ media: 'video', onQuiet, delivery, group: id, self, started, ended: Date.now(),
              read: deps.readVideoHistory, guard, delay: deps.historyDelay });
            if (check === 'absent') {
              log('[video] 两次群历史连续覆盖提交时段且未见本号视频，原格式重试一次');
              historyRetry = true;
              continue;
            }
            log(check === 'possible' ? '[video] 历史已有本号视频，不重复发' : '[video] 群历史证据不足，不重发');
          }
          if (historyRetry && started) {
            const state = await inspectAfterRetry({ media: 'video', onQuiet, group: id, self, started, ended: Date.now(),
              read: deps.readVideoHistory, guard, delay: deps.historyDelay });
            log('[video] 重试后复核：' + state + '，不再重发');
          }
          return unknown;
        }
        if (historyRetry && delivery.status !== 'sent') return unknown;
        if (delivery.status === 'failed') {
          const error = deliveryError(delivery);
          if (definitelyNotSubmitted(delivery.raw)) {
            const code = delivery.raw?.cause?.code || delivery.raw?.code || '';
            log('[video] QQ 视频请求异常：' + (code || error?.message || '未知错误'));
            // 只有能确认未连接到网关时才安全重试。上传中断、请求超时一律不重发。
            if (attempt === 0) continue;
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
        return { status: 'sent', format: 'video', messageId: delivery.messageId };
      }
      log('[video] 视频发送明确失败，尝试降级：' + failure.slice(0, 90));
      // 明确被拒绝才降级。GIF 也明确失败时才尝试抽帧。
      try {
        const gif = await videoToGif(filePath, {
          ffmpegPath: resolveMediaFfmpegPath(cfg),
          maxBytes: Number(cfg.socialV2?.biliVideo?.gifMaxBytes) || 6 * 1024 * 1024,
          maxSeconds: Number(cfg.socialV2?.biliVideo?.gifSeconds) || 8
        });
        if (gif.ok) {
          try {
            return await sendVideoPreviewToQQ(key, fs.readFileSync(gif.file), 'gif', 'fallback', onQuiet);
          } finally { try { fs.unlinkSync(gif.file); } catch {} }
        }
        log('[video] 转 GIF 未成：' + String(gif.error || '').slice(0, 120));
      } catch (error) { log('[video] 转 GIF 异常：' + (error?.message ?? error)); }
      const framePaths = [];
      try {
        const ffmpeg = resolveMediaFfmpegPath(cfg);
        const duration = Number(meta.duration) || 0;
        const stops = duration > 1 ? [0.15, 0.5, 0.85].map((p) => (duration * p).toFixed(2)) : ['0'];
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
        // 发送阶段仍按 framePaths 顺序逐帧发送，每帧只读一次、只发一次。
        if (frames.length === 1) {
          await extract(frames, false);
        } else if (!await extract(frames, true)) {
          for (const frame of frames) await extract([frame], false);
        }
        let delivered;
        for (const frame of framePaths) {
          try {
            if (!fs.existsSync(frame) || fs.statSync(frame).size <= 2048) continue;
            const sent = await sendVideoPreviewToQQ(key, fs.readFileSync(frame), 'frames', 'fallback');
            if (sent.messageId == null) return { status: delivered != null ? 'fallback' : 'unconfirmed', format: 'frames', messageId: delivered };
            delivered ??= sent.messageId;
          } catch (error) { log('[video] 抽帧发送失败：' + (error?.message ?? error)); }
        }
        if (delivered != null) return { status: 'fallback', format: 'frames', messageId: delivered };
      } finally {
        for (const frame of framePaths) { try { fs.unlinkSync(frame); } catch {} }
      }
      return { status: 'failed' };
    } catch (error) {
      if (historyRetry) return unknown;
      throw error;
    } finally {
      dropTranscoded();
    }
  }

  return { sendVideoPreviewToQQ, sendVideoToQQ, uploadVideoToQQ };
}
