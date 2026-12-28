import { normalizeGifOptions } from './video-gif.js';
import { videoFileId, videoSourceId } from './video-delivery.js';

export function looksLikeUnknownSendError(error) {
  if (error?.deliveryStatus) return error.deliveryStatus === 'unconfirmed';
  const code = error?.cause?.code || error?.code;
  if (['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_SOCKET'].includes(code)) return true;
  const msg = String(error?.message ?? error ?? '');
  if (!msg) return false;
  return /receipt|not confirmed|回执/i.test(msg)
    || /超时|timeout|timed out/i.test(msg)
    || /ECONNRESET|EPIPE|ECONNABORTED|socket hang up|WebSocket[^。]{0,20}(?:closed|not open|已断开)|连接[^。]{0,10}(?:关闭|断开|重置)|已断开|未连接/i.test(msg);
}

export function videoDeliveryResult(result, duplicate = false) {
  const notes = {
    queued: '视频已排队，处理完成后自动发送。',
    processing: '桥接正在处理这条视频，请等发送结果。',
    sending: '这条视频正在发送，请等 QQ 回执。',
    sent: '这条媒体已发到本会话。',
    fallback: duplicate ? '本会话已收到这条视频的替代预览。' : '已发出这条视频的替代预览。',
    unconfirmed: '已尝试发送，QQ 回执未确认，请先核对会话消息。',
    failed: '视频和替代预览均未发出。',
  };
  const { status, format, messageId } = result;
  // 明确失败时把真实原因带出去（转 GIF 失败、输入坏、ffmpeg 起不来都不一样），
  // 别让调用方只看到一句「视频和替代预览均未发出」就去猜。
  const detail = typeof result.error === 'string' ? result.error.trim() : '';
  // 风控信号（QQ 空回执）要透传给队列层；提示文案按 willRetry/historyRetried 区分是否真的会补发，不能空口承诺。
  const riskHold = result.riskHold === true;
  const note = status === 'failed' && detail ? detail
    : riskHold ? (result.historyRetried
      ? 'QQ 回执为空（疑似媒体风控），已补发一次仍无回执；请先核对会话消息，不会再自动重发。'
      : Number(result.retryAt) > 0 ? 'QQ 回执为空（疑似媒体风控），媒体发送已暂停且不会自动补发；请先核对会话消息。'
        : 'QQ 回执为空（疑似媒体风控），不会自动重发；请先核对会话消息。')
      : notes[status];
  return { sendStatus: status, sent: !duplicate && (status === 'sent' || status === 'fallback'),
    duplicate, format, messageId, note, error: detail || undefined,
    ...(riskHold ? { riskHold: true, ...(Number(result.retryAt) > 0 ? { retryAt: Number(result.retryAt) } : {}) } : {}) };
}

// 各发送入口共用同一个账本。队列持有待发项，投递模块负责认领和结算。
export function createMediaDelivery({
  videoDelivery, canonicalV2Key, assertCanSend, getActiveItem,
  autoMediaAllowed, hasClipIntent, savePending, gifOptionsFor, log,
}) {
  function gifDeliveryPolicy(options = gifOptionsFor()) {
    const signature = (value) => {
      const { width, fps, maxSeconds, maxBytes, startSec } = normalizeGifOptions(value);
      return [width, fps, maxSeconds, maxBytes, startSec].join(':');
    };
    const gifVariant = signature(options);
    return { format: 'gif', gifVariant, acceptLegacyGif: gifVariant === signature(gifOptionsFor()) };
  }

  async function videoIdsForFile(key, file, urls = []) {
    const hash = await videoFileId(file);
    return [hash, ...videoDelivery.sourceIds(canonicalV2Key(key), hash), ...urls.map(videoSourceId)];
  }

  async function rememberVideoFileSource(key, file, urls) {
    const sourceIds = [...new Set((Array.isArray(urls) ? urls : [urls]).map(videoSourceId).filter(Boolean))];
    if (!sourceIds.length) return;
    try {
      const hash = await videoFileId(file);
      videoDelivery.remember(canonicalV2Key(key), hash, sourceIds);
    } catch (error) {
      log('[video] 关联本地文件与来源失败：' + (error?.message ?? error));
    }
  }

  async function pendingVideoDeliveryForFile(key, file, urls = []) {
    const scope = canonicalV2Key(key);
    let ids = [];
    try { ids = await videoIdsForFile(scope, file, urls); }
    catch { return null; }
    return videoDelivery.pendingFor(scope, ids);
  }

  async function prepareVideoDelivery(key, filePath, urls, own) {
    const scope = canonicalV2Key(key);
    // 旧版保存首项时把整帖 URL 绑定到了文件。批量发送时整帖由父任务持有。
    const active = own && getActiveItem(scope);
    const parent = active?.delivery === own && active?.parentSource;
    const ids = (await videoIdsForFile(scope, filePath, urls)).filter(id => !parent || id !== parent);
    const pending = videoDelivery.pendingFor(scope, ids, own);
    if (pending) return { duplicate: videoDeliveryResult(pending, true) };
    const fileLinkedIds = own?.variantId
      ? (own.ids || []).filter((id) => String(id).startsWith('clip:'))
      : [
          ...(own?.ids || []).filter((id) => /^(?:bili:|x:|x-media:|x-gif:|douyin:|url:)/.test(String(id))),
          ...(own?.lockIds || []),
        ];
    const linkedSources = [
      ...urls.map(videoSourceId),
      ...fileLinkedIds,
    ];
    if (linkedSources.length) {
      try { videoDelivery.remember(scope, ids[0], linkedSources); }
      catch (error) { log('[video] 关联下载文件与来源失败：' + (error?.message ?? error)); }
    }
    return { ids };
  }

  // 记账失败绝不能影响发送结果与去重决策：所有「补记一条事件」的调用都走这一层。
  function recordMediaSafe({ scope, ids = [], status, mediaType, note = '' } = {}) {
    try { videoDelivery.recordMedia({ scope, ids, status, mediaType, note }); }
    catch (error) { log('[video] 记录媒体事件失败：' + (error?.message ?? error)); }
  }

  // 自动回传、手动发文件、GIF 和图集共用同一份发送记录。
  // 显式 GIF 以转换参数区分变体，尚未确认的投递仍锁住同一来源。
  async function sendTrackedVideo(key, ids, deliver, own, mediaType = 'video', policy) {
    const scope = canonicalV2Key(key);
    if (!scope) throw new Error('会话 key 格式应为 group:群号 或 private:QQ号');
    assertCanSend(scope);
    // 自动回传在转码期间仍可恢复，真正提交给 QQ 前才写不可重发的 sending。
    const active = own && getActiveItem(scope);
    const pending = active && active.delivery === own ? active : null;
    const { record, existing } = videoDelivery.claim(scope, ids, pending ? 'processing' : 'sending', own, mediaType, policy);
    if (existing) {
      // 调用方可能已经为队列/裁剪任务持有 own。若真实发送点被另一条记录抢先占用，
      // 释放这条自己的处理中占位，否则它会在账本里挂到 ACTIVE_MS，后续请求一直看到假忙。
      if (own && own !== existing) videoDelivery.release(own);
      return videoDeliveryResult(existing, true);
    }
    function beforeSubmit() {
      if (!pending || pending.status === 'sending') return;
      if (!autoMediaAllowed(scope, pending.lane) || hasClipIntent(scope, record.ids)
          || (pending.parentSource && hasClipIntent(scope, [pending.parentSource]))
          || !videoDelivery.claim(scope, ids, 'sending', record, mediaType, policy).record) {
        throw new Error('视频发送前已暂停、取消或已有投递记录');
      }
      pending.status = 'sending';
      savePending({ immediate: true });
    }
    let result;
    try { result = await deliver(scope, beforeSubmit); }
    catch (error) {
      if (pending && pending.status !== 'sending' && !autoMediaAllowed(scope, pending.lane)
          && !hasClipIntent(scope, record.ids) && videoDelivery.update(record, 'queued', mediaType)) {
        return videoDeliveryResult(record);
      }
      videoDelivery.finish(record, { status: 'failed' }, mediaType);
      throw error;
    }
    videoDelivery.finish(record, result, mediaType);
    return videoDeliveryResult(result);
  }

  return {
    videoIdsForFile, rememberVideoFileSource, pendingVideoDeliveryForFile,
    prepareVideoDelivery, sendTrackedVideo, recordMediaSafe, gifDeliveryPolicy,
  };
}
