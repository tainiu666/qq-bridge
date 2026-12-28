import { videoCommandText } from './share-card.js';
import { confirmedMessageId } from './video-delivery.js';
import { looksLikeUnknownSendError } from './media-delivery.js';

// 自动图集共用一条回执提示。提示不替代历史核对，也不作为图片送达凭据。
export function albumQuietNotice(key, sendToQQ, suffix = '') {
  let started = false, messageId = null;
  return {
    get started() { return started; },
    get messageId() { return messageId; },
    async onQuiet() {
      if (started) return;
      started = true;
      const text = '图集有图片没拿到 QQ 回执，正在逐张核对。只有确认缺失的图片才会重试一次，请先别重复贴链接。' + suffix;
      const sent = await sendToQQ(key, text, { ai: true });
      messageId = sent?.messageIds?.[0] ?? null;
    },
  };
}

export function createAlbumDelivery({
  videoDelivery, recordMediaSafe, canonicalV2Key, sendImageToQQ, sendToQQ, log,
  getConfig, fetchPhoto, acceptImageBuffer, xPhotoOrigUrl, getXMediaViaFx,
  statusIdFromLink, downloads, notifyVideoGate, onContinued,
}) {
  // 图片下载可以并发，认领和提交之间必须同步。tried 也可能是重启前已提交的图片。
  async function sendAlbumImage(key, albumId, hash, buffer, onQuiet) {
    const scope = canonicalV2Key(key);
    const tracked = scope && albumId && hash;
    if (tracked) {
      const prior = videoDelivery.albumStatus(scope, albumId, hash);
      if (prior && prior !== 'failed') {
        recordMediaSafe({ scope, status: 'deduped', mediaType: 'gallery' });
        return { duplicate: true, status: prior === 'sent' ? 'sent' : 'unconfirmed' };
      }
      videoDelivery.albumMark(scope, albumId, hash, 'tried');
    }

    let status;
    let failure;
    try {
      const receipt = await sendImageToQQ(key, buffer, { gallery: true, onQuiet });
      status = confirmedMessageId(receipt) === null ? 'unconfirmed' : 'sent';
    } catch (error) {
      status = looksLikeUnknownSendError(error) ? 'unconfirmed' : 'failed';
      failure = error;
    }
    // 状态更新与媒体事件紧接着一起写，合并为一次全量落盘。
    if (tracked) videoDelivery.albumMark(scope, albumId, hash, status, { save: false });
    const note = status === 'unconfirmed' ? 'QQ 回执未确认' : status === 'failed' ? '发送失败（未重发）' : '';
    recordMediaSafe({ scope, status, mediaType: 'gallery', note });
    if (status === 'unconfirmed') log('[gallery] 图片按未确认处理（不重发）');
    if (status === 'failed') throw failure;
    return { status, duplicate: false };
  }

  async function downloadPhoto(target) {
    const orig = xPhotoOrigUrl(target);
    // 先取原图；原图超单图上限（默认 8MB，X 原图常见 >8MB）或取失败，退 2048 的 large，再退 medium
    const tries = [orig, orig.replace(/([?&])name=[^&]*/i, '$1name=large'), orig.replace(/([?&])name=[^&]*/i, '$1name=medium')];
    for (const u of tries) {
      try {
        const fetched = await fetchPhoto(u);
        const buf = Buffer.isBuffer(fetched) ? fetched : fetched?.buffer;
        if (!buf || buf.length < 1024) continue;
        if (!acceptImageBuffer(buf, 'X 图集')) continue;
        return buf;
      } catch (e) { /* 这张这个档位失败，继续下一档 */ }
    }
    return null;
  }

  async function sendXPhotosV2(key, photos, { albumId = '', mode = 'initial' } = {}) {
    const scope = canonicalV2Key(key);
    const images = new Map();
    for (const photo of Array.isArray(photos) ? photos : []) {
      const url = String(photo?.url || '');
      if (!/^https?:\/\//i.test(url)) continue;
      const hash = videoDelivery.albumImageHash(scope, albumId, url);
      if (!images.has(hash)) images.set(hash, url);
    }
    const tracked = scope && albumId;
    if (tracked) videoDelivery.albumBegin(scope, albumId, { total: images.size });
    const wanted = [...images].filter(([hash]) => !tracked || videoDelivery.albumWanted(scope, albumId, hash));
    const cap = mode === 'continue'
      ? wanted.length
      : Math.max(1, Math.min(9, Number(getConfig()?.xAlbumMax) || 4));
    const list = wanted.slice(0, cap);
    const notice = getConfig()?.xAlbumNote === false ? null : albumQuietNotice(key, sendToQQ,
      '原帖共 ' + images.size + ' 张。' + (tracked ? '本轮结束后如需补齐，请引用这条说「都发」。' : ''));
    let sent = 0;
    let unconfirmed = 0;
    let tried = 0;
    const failed = [];
    // 当前图片等待 QQ 回执时最多预取下一张，提交仍按顺序逐张认领。
    const preload = index => index < list.length ? downloadPhoto(list[index][1]).catch(() => null) : null;
    let next = preload(0);
    for (const [index, [hash, target]] of list.entries()) {
      const buffer = await next;
      next = preload(index + 1);
      if (!buffer) {
        // 等待下载时其他入口可能已提交，迟到的下载失败不能覆盖投递结果。
        if (tracked && !videoDelivery.albumWanted(scope, albumId, hash)) continue;
        if (tracked) videoDelivery.albumMark(scope, albumId, hash, 'failed');
        failed.push(target.slice(0, 60));
        log('[dyx] X 图集单张三档都失败：' + target.slice(0, 80));
        continue;
      }
      try {
        const result = await sendAlbumImage(key, albumId, hash, buffer, notice?.onQuiet);
        if (result.duplicate) continue;
        if (result.status === 'sent') sent++;
        else unconfirmed++;
      } catch (error) {
        failed.push(target.slice(0, 60));
        log('[dyx] X 图集发送失败：' + String(error?.message ?? error).slice(0, 110));
      }
      tried++;
    }
    const skipped = wanted.length - list.length;
    if (tracked && notice?.messageId != null) videoDelivery.albumNote(scope, albumId, notice.messageId);
    const summary = tracked ? videoDelivery.albumSummary(scope, albumId, [...images.keys()]) : null;
    return {
      sent, unconfirmed, total: images.size, tried, failed, skipped,
      ...(notice?.started ? { quietNotice: true } : {}),
      remaining: summary?.remaining ?? skipped,
      albumSent: summary?.sent ?? sent,
      albumUnconfirmed: (summary?.unconfirmed ?? unconfirmed) + (summary?.tried ?? 0),
    };
  }

  /**
   * 图集说明消息：写清「这次发了几张 / 还剩几张 / 哪张没回执」，
   * 并把这条说明的 messageId 记到账本上 —— 群员引用它说「都发」才能对上同一组图。
   */
  async function sendXAlbumNoteV2(key, albumId, album, { mixed = false } = {}) {
    if (album.quietNotice) return null;
    // 说明消息可以用 socialV2.biliVideo.xAlbumNote=false 关掉（关掉就没有可引用的锚点，
    // 续发仍可用「链接 + 都发」，只是少了「引用这条」的便利）。
    if (getConfig()?.xAlbumNote === false) return null;
    const scope = canonicalV2Key(key);
    const sentNow = Number(album.sent) || 0;
    const unconf = Number(album.albumUnconfirmed) || 0;
    const failN = (album.failed || []).length;
    const left = Math.max(0, Number(album.remaining) || 0);
    const parts = [mixed
      ? '这条 X 是「图+视频」混合帖；图 ' + Number(album.total || 0) + ' 张，这次发了 ' + sentNow + ' 张'
      : '这条 X 是图集，不是视频；原帖 ' + Number(album.total || 0) + ' 张，这次发了 ' + sentNow + ' 张'];
    if (failN) parts.push(failN + ' 张取不到');
    if (unconf) parts.push(unconf + ' 张回执未确认（先核对群消息，别急着重发）');
    if (left) parts.push('还剩 ' + left + ' 张，要全部发就引用这条说「都发」');
    const text = parts.join('，') + '。';
    let mid = null;
    try { mid = (await sendToQQ(key, text, { ai: true }))?.messageIds?.[0] ?? null; }
    catch (error) { log('[dyx] 图集说明发送失败：' + String(error?.message ?? error).slice(0, 90)); }
    if (mid !== null && mid !== undefined && scope && albumId) videoDelivery.albumNote(scope, albumId, mid);
    return mid;
  }

  const albumBusy = new Set(); // scope|albumId 正在续发

  /** 「都发 / 剩下的 / 补齐」这类续发指令（短句、不反问才认）。 */
  function matchXAlbumContinueV2(text) {
    const s = String(text ?? '').replace(/[\s，。,.!！~～、]/g, '');
    if (!s || s.length > 16) return false;
    if (/[?？]|吗|嘛|么|呢|没有|是不是|发过/.test(s)) return false;
    return /^(?:(?:都|全|全部|所有|剩下的|剩下|其余的|其余|还有|别的)(?:的)?(?:发|发吧|发了吧|发了|发一下|发完|发全|补|补齐|补上|一起发|都发|给我发)?|(?:继续|接着)发(?:吧|一下|完|下去)?|补(?:齐|上|完))$/.test(s);
  }

  /**
   * 认领「都发」。
   * @param {string} text 本条消息**自己的文字**（commandText：已去掉 @ 段和引用原文）
   * @param {object} [opts] mentionsOther：这条 @ 的是别人就不是给她的指令，直接不认领
   */
  function claimXAlbumContinueV2(key, text, senderId, quotedRef, opts = {}) {
    if (getConfig()?.enabled === false) return null;
    const scope = canonicalV2Key(key);
    if (!scope || !matchXAlbumContinueV2(videoCommandText(text))) return null;
    const links = String(text ?? '').match(/https?:\/\/[^\s<>"']+/gi) || [];
    const ids = new Set(links.map(statusIdFromLink).filter(Boolean));
    const quotedAlbum = quotedRef ? videoDelivery.albumByNote(scope, String(quotedRef)) : '';
    // 已识别的续发指令被拦截时，也要阻止同一链接回落到普通分享入口。
    // 多个新链接 +「都发」走普通批处理。引用和定向限制仍然生效。
    if (ids.size > 1) return quotedRef || opts.mentionsOther ? { skipped: true, reason: 'multiple-links' } : null;
    if (quotedAlbum && ids.size && !ids.has(quotedAlbum)) return { skipped: true, reason: 'quoted-mismatch', quotedAlbum };
    const albumId = quotedAlbum || [...ids][0];
    if (!albumId) return null;
    if (opts.mentionsOther || (quotedRef && !quotedAlbum)) return { skipped: true, reason: opts.mentionsOther ? 'mentions-other' : 'quoted-not-album' };
    const sum = videoDelivery.albumSummary(scope, albumId);
    if (!quotedAlbum && !sum.attempted) return null;
    const gate = downloads.videoSenderCheck(key, senderId, 'dyx');
    if (!gate.allowed) {
      log('[dyx] ' + key + ' 续发请求过频，跳过（' + gate.winMin + ' 分钟内上限 ' + gate.max + ' 次）');
      notifyVideoGate(key, '续发太频繁了（' + gate.winMin + ' 分钟内最多 ' + gate.max + ' 次），过会儿再说。');
      return { skipped: true };
    }
    const busyKey = scope + '|' + albumId;
    if (albumBusy.has(busyKey)) {
      log('[dyx] ' + key + ' 同一组图正在续发，忽略重复请求：album=' + albumId);
      return { skipped: true };
    }
    albumBusy.add(busyKey);
    downloads.videoSenderCommit(key, senderId, 'dyx');
    log('[dyx] ' + key + ' 图集续发请求：album=' + albumId + ' 已发=' + sum.sent + ' 未确认=' + sum.unconfirmed + ' 失败=' + sum.failed + ' 记录总数=' + sum.total);
    return { scope, albumId };
  }

  async function runXAlbumContinuationV2(key, request) {
    const { scope, albumId } = request || {};
    if (!scope || !albumId) return;
    const busyKey = scope + '|' + albumId;
    try {
      // getXMediaViaFx 直接吃推文 id：不依赖消息里还留着链接，也不怕链接带参被净化。
      let probe = null;
      try { probe = await getXMediaViaFx(albumId, { timeoutMs: 12000 }); }
      catch (error) { probe = { ok: false, photos: [], error: String(error?.message ?? error) }; }
      const photos = Array.isArray(probe?.photos) ? probe.photos : [];
      if (!photos.length) {
        const why = String(probe?.error || '接口没返回图片').slice(0, 80);
        log('[dyx] 图集续发抓不到图：album=' + albumId + ' ' + why);
        await sendToQQ(key, '这条图集我现在抓不到图了（' + why + '），没办法补齐；抓得到时我再补。', { ai: true }).catch(() => {});
        return;
      }
      const album = await sendXPhotosV2(key, photos, { albumId, mode: 'continue' });
      const sum = videoDelivery.albumSummary(scope, albumId);
      if (album.sent > 0 || album.unconfirmed > 0) {
        onContinued(key, album, probe.author);
        await sendXAlbumNoteV2(key, albumId, album);
        return;
      }
      if (!album.tried && !album.failed.length) {
        const pending = album.albumUnconfirmed;
        const message = '这条 X 图集已确认发送 ' + sum.sent + ' 张'
          + (pending ? '，另有 ' + pending + ' 张回执没确认，先核对群消息' : '，没有需要补发的图片') + '。';
        await sendToQQ(key, message, { ai: true }).catch(() => {});
        return;
      }
      log('[dyx] 图集续发这次一张都没发出去：album=' + albumId + ' 试过 ' + album.tried + ' 张，取不到 ' + (album.failed || []).length + ' 张');
      await sendToQQ(key, '这次一张都没发出去（试了 ' + album.tried + ' 张，取不到 ' + (album.failed || []).length + ' 张）；原帖 ' + album.total + ' 张，累计已发 ' + sum.sent + ' 张。', { ai: true }).catch(() => {});
    } catch (error) {
      log('[dyx] 图集续发异常：' + String(error?.message ?? error).slice(0, 140));
    } finally {
      albumBusy.delete(busyKey);
    }
  }

  return { sendAlbumImage, sendXPhotosV2, sendXAlbumNoteV2, claimXAlbumContinueV2, runXAlbumContinuationV2 };
}
