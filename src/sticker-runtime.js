export function createStickerRuntime(deps) {
  if (!deps || typeof deps !== 'object') throw new TypeError('createStickerRuntime 需要 deps 对象');

  // force=true 时忽略 TTL 强制刷新；失败时返回 null（调用方决定是否使用缓存）。
  async function syncStickerLibrary(force = false) {
    const cfg = deps.cfg;
    if (cfg.socialV2?.sticker?.enabled === false) return null;
    const rawTtl = Number(cfg.socialV2?.sticker?.syncTtlMs);
    const ttl = Number.isFinite(rawTtl) ? Math.max(0, rawTtl) : 60000;
    const now = Date.now();
    const syncedAt = deps.getStickerSyncedAt();
    if (!force && syncedAt && now - syncedAt < ttl) {
      return { entries: deps.getStickerEntries(), syncedAt, fromCache: true };
    }
    try {
      const count = Math.min(500, Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100));
      let response;
      let via = 'ws';
      try {
        response = await deps.bot.request('fetch_custom_face_detail', { count });
        if (!response || response.status !== 'ok' || response.retcode !== 0) {
          throw new Error(`fetch_custom_face_detail 失败: ${response?.wording || response?.retcode || 'unknown'}`);
        }
      } catch (wsError) {
        // WS 失败 ⇒ 立刻用 HTTP 再问一次同一个 action（语义相同，token 可能不同但同一账号）。
        deps.log(`[sticker] WS 同步不可用（${wsError?.message ?? wsError}），改走 OneBot HTTP 兜底`);
        response = await deps.onebotHttpAction('fetch_custom_face_detail', { count });
        via = 'http';
      }
      // 只有拿到合法数组才允许合并；data 缺失/异常时不能拿空数组清空本地 QQ 表情库。
      if (!Array.isArray(response.data)) {
        throw new Error('fetch_custom_face_detail 返回 data 不是数组，已放弃同步');
      }
      const fetched = response.data;
      deps.setStickerEntries(deps.mergeStickerLibrary(deps.getStickerEntries(), fetched, { complete: fetched.length < count }));
      deps.setStickerSyncedAt(Date.now());
      await deps.saveStickerStoreSafe();
      deps.log(`[sticker] 已同步 QQ 收藏表情 ${fetched.length} 个（本地库 ${deps.getStickerEntries().length} 条，via ${via}）`);
      return { entries: deps.getStickerEntries(), syncedAt: deps.getStickerSyncedAt(), fromCache: false, via };
    } catch (error) {
      deps.log(`[sticker] 同步收藏表情失败: ${error?.message ?? error}`);
      return null;
    }
  }

  async function sendStickerV2Now(key, stickerRef, options, assertSendAllowed) {
    // 发送前强制同步一次，确保“刚新增的表情能立即用、刚删除的表情不会继续发”。
    const synced = await syncStickerLibrary(true);
    const entry = deps.resolveStickerEntry(synced?.entries ?? deps.getStickerEntries(), stickerRef);
    const url = entry.url;
    if (!url) throw new Error(`表情 ${entry.id} 没有可发送的图片地址`);
    const [kind, id] = deps.sendAddressOfKey(key);
    const segments = [];
    const replyToMessageId = options.replyToMessageId;
    const atUserId = options.atUserId;
    // 仿真常识：一条消息只能是一张表情，不能在同一气泡里附带文字说明。
    // 想说的话请用 qq_send_message / qq_reply 作为单独气泡发送。
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const rid = String(replyToMessageId).trim();
      if (!/^-?[1-9]\d*$/.test(rid)) throw new Error('replyToMessageId 必须是非零整数（消息 id 可能为负数）');
      segments.push({ type: 'reply', data: { id: rid } });
    }
    if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
      const at = String(atUserId).trim();
      if (!/^\d+$/.test(at)) throw new Error('atUserId 必须是正整数 QQ 号，且不能为 all');
      segments.push({ type: 'at', data: { qq: at } });
    }
    // 在桥接内完成带 DNS 固定、逐跳校验和大小限制的下载；不能把 URL 交给网关重新抓取。
    let image;
    try {
      image = await deps.safeFetchBuffer(url, deps.MAX_MEDIA_BYTES, { allowPorts: deps.MEDIA_FETCH_ALLOW_PORTS });
    } catch (error) {
      // 别一失败就甩给「网络异常」：把真实原因带上（超大小上限 / HTTP 状态 / DNS 拦截等），
      // 模型和群里的人才知道该重发一张小图、还是链路真的不通。
      throw new Error(`表情 ${entry.id} 的图片下载失败：${error?.message ?? error}`);
    }
    segments.push({ type: 'image', data: { file: 'base64://' + image.buffer.toString('base64') } });
    await deps.sleep(deps.randInt(800, 2000));
    assertSendAllowed();
    const delivery = await deps.messageTransport.postOneBot(kind, id, segments, {
      timeoutMs: 15000, info: { kind: 'sticker', preview: '[表情包]' }, beforeSubmit: ()=>{
        assertSendAllowed();
        if (deps.mediaBlocked(key,'sticker',options.audience)) throw Error('表情授权已失效');
      }
    });
    if (delivery.status !== 'sent') throw deps.deliveryError(delivery);
    // 更新本地使用统计
    const updated = deps.markStickerUsed(deps.getStickerEntries(), entry.id, 'sticker');
    deps.setStickerEntries(updated.entries);
    await deps.saveStickerStoreSafe();
    return { entry: deps.stickerForScope(updated.entry, key), messageId: delivery.messageId };
  }

  return { syncStickerLibrary, sendStickerV2Now };
}
