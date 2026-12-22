import { randomBytes } from 'node:crypto';
import { refundSendQuota } from '../group-send-policy.js';

export function registerGroupStickerRoutes(on, deps) {
  const {
    agentTokenOk, v2SessionAllowed, v2ToolEnabled, stickerEnabled, unifiedAgentToken,
    v2SessionInterjectionError, normalizeConvKeyInput, modeAllowed, shouldBlockSilentReply,
    getSocialV2State, resolveReplyTargetV2, resolveReplyAudienceV2, reserveSendQuota,
    sendStickerV2, collectStickerV2, getStickerImageData, syncStickerLibrary,
    formatStickerList, applyStickerNoteV2, setStickerRemarkV2, stickerForScope,
    safeFetchBuffer, MAX_MEDIA_BYTES, MEDIA_FETCH_ALLOW_PORTS, getImageDimensions, MAX_MEDIA_PIXELS,
    mimeFromBuffer, mimeFromUrl, toModelMedia, emotionReplay, truncateText,
    saveSocialV2State, scheduleReplyCheckV2, reportUnconfirmedSend, isPrivateSendExemptV2,
    log, appendActivity, cfg
  } = deps;

  on('GET', '/api/socialV2/sticker-image', async ({ req, url, sendJson }) => {
    if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
    const key = String(url.searchParams.get('key') ?? '').trim();
    const stickerId = String(url.searchParams.get('stickerId') ?? '').trim();
    if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('getStickerImage')) { sendJson({ ok: false, error: '工具未启用：qq_get_sticker_image' }, 403); return; }
    try {
      const entry = stickerForScope(await getStickerImageData(stickerId, key), key);
      const fetched = await safeFetchBuffer(entry.url, MAX_MEDIA_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
      const dims = getImageDimensions(fetched.buffer);
      if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) {
        sendJson({ ok: false, error: `表情图片像素超限（${dims.width}x${dims.height}），已拒绝` }, 400);
        return;
      }
      const mimeType = mimeFromBuffer(fetched.buffer) || mimeFromUrl(entry.url);
      const prep = await toModelMedia(fetched.buffer, mimeType, `收藏表情 ${entry.id}`);
      if (!prep.ok) {
        sendJson({ ok: false, error: `表情图片无法提供给模型：${prep.error}` }, 413);
        return;
      }
      sendJson({
        ok: true,
        key,
        sticker: {
          id: entry.id,
          desc: entry.desc || '',
          localNote: entry.localNote || '',
          tags: entry.tags || [],
          url: entry.url,
          md5: entry.md5
        },
        image: { mimeType: prep.mimeType, data: prep.buffer.toString('base64') },
        ...(prep.note ? { note: prep.note } : {})
      });
    } catch (error) {
      sendJson({ ok: false, error: `获取表情图片失败：${error?.message ?? error}` }, 500);
    }
  });

  on('POST', '/api/socialV2/sticker-note', async ({ req, readBody, sendJson }) => {
    if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const stickerId = String(body.stickerId ?? '').trim();
    if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return; }
    const tokenInfo = unifiedAgentToken(req, body);
    if (tokenInfo.error) { sendJson({ ok: false, error: tokenInfo.error }, 403); return; }
    if (tokenInfo.token && !agentTokenOk(key, tokenInfo.token)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (tokenInfo.token && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (tokenInfo.token && !v2ToolEnabled('stickerNote')) { sendJson({ ok: false, error: '工具未启用：qq_sticker_note' }, 403); return; }
    const note = body.note !== undefined && body.note !== null ? String(body.note).trim().slice(0, 200) : undefined;
    const tags = body.tags !== undefined && body.tags !== null ? (Array.isArray(body.tags) ? body.tags.map(String).map(s => s.trim()).filter(Boolean).slice(0, 20) : []) : undefined;
    const usage = body.usage !== undefined && body.usage !== null ? String(body.usage).trim().slice(0, 200) : undefined;
    const entry = await applyStickerNoteV2(stickerId, note, tags, usage, key);
    if (!entry) { sendJson({ ok: false, error: `找不到表情 ${stickerId}` }, 404); return; }
    log(`[sticker] 更新表情本地认知 ${key}: ${entry.id}`);
    sendJson({ ok: true, key, sticker: stickerForScope(entry, key) });
  });

  on('POST', '/api/socialV2/sticker-remark', async ({ req, readBody, sendJson }) => {
    if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const stickerId = String(body.stickerId ?? '').trim();
    if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return; }
    const tokenInfo = unifiedAgentToken(req, body);
    if (tokenInfo.error) { sendJson({ ok: false, error: tokenInfo.error }, 403); return; }
    if (tokenInfo.token && !agentTokenOk(key, tokenInfo.token)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (tokenInfo.token && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (tokenInfo.token && !v2ToolEnabled('setStickerRemark')) { sendJson({ ok: false, error: '工具未启用：qq_set_sticker_remark' }, 403); return; }
    try {
      const entry = await setStickerRemarkV2(stickerId, String(body.remark ?? ''));
      log(`[sticker] 修改 QQ 收藏表情备注 ${key}: ${entry.id} -> ${entry.desc}`);
      sendJson({ ok: true, key, sticker: stickerForScope(entry, key) });
    } catch (error) {
      sendJson({ ok: false, error: `修改备注失败：${error?.message ?? error}` }, 500);
    }
  });

  on('POST', '/api/socialV2/send-sticker', async ({ req, readBody, sendJson, closedAgentMedia }) => {
    if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const interjection = v2SessionInterjectionError(req, key, body);
    if (interjection) { sendJson({ ok: false, error: interjection }, 403); return; }
    const stickerId = String(body.stickerId ?? '').trim();
    const caption = String(body.message ?? body.caption ?? '').trim();
    const replyToMessageId = body.replyToMessageId;
    const atUserId = body.atUserId ?? null;
    if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return; }
    if (caption) {
      sendJson({ ok: false, error: '表情消息不能附带文字；请先用 qq_send_message / qq_reply 把想说的话作为单独气泡发送，再单独 qq_send_sticker 发表情' }, 400);
      return;
    }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('sendSticker')) { sendJson({ ok: false, error: '工具未启用：qq_send_sticker' }, 403); return; }
    if (deps.currentMode !== 'reserved2' && !closedAgentMedia) { sendJson({ ok: false, error: '该接口仅 reserved2 或管理员私聊模式可用' }, 403); return; }
    if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: '发送表情必须携带 agent token' }, 403); return; }
    const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
    if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    const kind = keyMatch[1];
    const id = Number(keyMatch[2]);
    if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, deps.currentMode)) {
      sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
      return;
    }
    if (kind === 'private' && atUserId) { sendJson({ ok: false, error: '私聊不需要 @' }, 400); return; }
    if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return; }
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
      sendJson({ ok: false, error: 'replyToMessageId 必须是非零整数（消息 id 可能为负数）' }, 400);
      return;
    }
    let quotedInfo = null;
    let actualReplyToMessageId = replyToMessageId;
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const resolved = await resolveReplyTargetV2(getSocialV2State(key), kind, id, String(replyToMessageId).trim());
      if (!resolved) {
        sendJson({ ok: false, error: '无法解析被引用消息，请确认 message id 正确且属于当前会话（可用 qq_get_message_detail 查看）' }, 400);
        return;
      }
      quotedInfo = resolved.info;
      actualReplyToMessageId = resolved.messageId;
    }
    const st = getSocialV2State(key);
    const now = Date.now();
    const reservedAt = reserveSendQuota(key, st, 1, now, sendJson);
    if (reservedAt === false) return;
    try {
      const audience = resolveReplyAudienceV2(key, { atUserId, replyToMessageId: actualReplyToMessageId, quotedUserId: quotedInfo?.userId, targetSeq: body.targetSeq });
      if (deps.mediaBlocked?.(key,'sticker',audience,true)) {
        refundSendQuota(st,reservedAt,1);
        return sendJson({ok:false,error:'对方已拒绝表情包，请使用文字'},409);
      }
      const sent = await sendStickerV2(key, stickerId, { audience, replyToMessageId: actualReplyToMessageId, atUserId });
      emotionReplay.reply(key, audience, 'sticker');
      const label = sent.entry?.desc || sent.entry?.localNote || '表情包';
      const text = `[表情包:${label}]`;
      st.recentMessages.push({
        messageId: sent.messageId != null ? String(sent.messageId) : null,
        sender: '我', text: truncateText(text, 200), plain: truncateText(text, 200),
        quoteTargetIsSelf: false, isOwner: false, ownerLabel: '', isSelf: true,
        media: [], hasMedia: false, forwardIds: [], hasForward: false,
        sticker: { id: sent.entry?.id || stickerId, desc: sent.entry?.desc || '', localNote: sent.entry?.localNote || '' },
        time: Date.now()
      });
      const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
      if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
      st.lastAiReplyAt = now;
      st.lastActionAt = now;
      st.wakeConfig.noActionCount = 0;
      st.preSleepWaitSatisfiedAt = 0;
      st.preSleepWaitObservedAt = 0;
      st.preSleepWaitAccumMs = 0;
      saveSocialV2State();
      scheduleReplyCheckV2(key);
      log(`[sticker] 工具发送表情 ${key}: ${sent.entry?.id || stickerId}`);
      appendActivity(`${key} [sticker] 工具发送表情：${label}`);
      sendJson({ ok: true, key, sticker: sent.entry, messageId: sent.messageId, sent: 1, failed: 0, quoted: quotedInfo });
    } catch (error) {
      if (error.deliveryStatus === 'unconfirmed') {
        saveSocialV2State();
        return reportUnconfirmedSend(sendJson);
        return;
      }
      refundSendQuota(st, reservedAt, 1);
      saveSocialV2State();
      log(`[sticker] 工具发送表情失败 ${key}: ${error?.message ?? error}`);
      sendJson({ ok: false, error: `发送表情失败：${String(error?.message ?? error).replace(/^发送表情失败：/, '')}` }, 500);
    }
  });

  on('POST', '/api/socialV2/collect-sticker', async ({ req, readBody, sendJson }) => {
    if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const messageRef = String(body.messageId ?? body.seq ?? '').trim();
    const remark = String(body.remark ?? '').trim();
    if (!key || !messageRef) { sendJson({ ok: false, error: 'key 和 messageId/seq 不能为空' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('collectSticker')) { sendJson({ ok: false, error: '工具未启用：qq_collect_sticker' }, 403); return; }
    const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
    if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    const st = getSocialV2State(key);
    const collectCfg = cfg.socialV2?.sticker?.collect ?? {};
    if (collectCfg.enabled === false) { sendJson({ ok: false, error: 'AI 收藏表情功能已关闭' }, 403); return; }
    const now = Date.now();
    const maxPerMinute = Math.max(1, Number(collectCfg.maxPerMinute) || 10);
    const maxPerHour = Math.max(0, Number(collectCfg.maxPerHour) || 0);
    const collectAt = value => (typeof value === 'number' ? value : Number(value && value.at) || 0);
    const recentMinute = (st.stickerCollectTimes || []).filter(value => now - collectAt(value) < 60000).length;
    const recentHour = (st.stickerCollectTimes || []).filter(value => now - collectAt(value) < 3600000).length;
    if (!isPrivateSendExemptV2(key) && ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour))) {
      sendJson({ ok: false, error: '收藏表情太频繁了，请过一会儿再偷图' }, 429);
      return;
    }
    st.stickerCollectTimes = st.stickerCollectTimes || [];
    const collectStamp = { at: now, id: randomBytes(4).toString('hex') };
    st.stickerCollectTimes.push(collectStamp);
    if (st.stickerCollectTimes.length > 500) st.stickerCollectTimes = st.stickerCollectTimes.slice(-500);
    try {
      const result = await collectStickerV2(key, messageRef, remark);
      saveSocialV2State();
      log(`[sticker] AI 收藏表情 ${key}: ${result.emojiId}${result.remark ? '（备注：' + result.remark + '）' : ''}`);
      appendActivity(`${key} [sticker] AI 收藏表情：${result.remark || result.emojiId}`);
      sendJson({ ok: true, key, sticker: result.entry, emojiId: result.emojiId, remark: result.remark });
    } catch (error) {
      const index = st.stickerCollectTimes.findIndex(value => value && value.id === collectStamp.id);
      if (index >= 0) st.stickerCollectTimes.splice(index, 1);
      if (st.stickerCollectTimes.length > 500) st.stickerCollectTimes = st.stickerCollectTimes.slice(-500);
      saveSocialV2State();
      log(`[sticker] AI 收藏表情失败 ${key}: ${error?.message ?? error}`);
      sendJson({ ok: false, error: `收藏表情失败：${error?.message ?? error}` }, 500);
    }
  });

  async function sendStickerList({ req, url, readBody, sendJson }, method) {
    if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
    const body = method === 'POST' ? await readBody() : null;
    const key = String(body?.key ?? url.searchParams.get('key') ?? '').trim();
    const query = String(body?.query ?? url.searchParams.get('query') ?? '').trim();
    const rawCount = body?.count ?? url.searchParams.get('count');
    const maxCount = Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100);
    const count = Math.min(500, Math.max(1, Math.min(Number(rawCount) || 48, maxCount)));
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('listStickers')) { sendJson({ ok: false, error: '工具未启用：qq_list_stickers' }, 403); return; }
    let force = method === 'POST' && body.refresh === true;
    if (req.headers['x-agent-token'] && force) {
      const now = Date.now();
      if (now - deps.lastForcedAgentStickerSync < 10000) force = false;
      else deps.lastForcedAgentStickerSync = now;
    }
    try {
      const synced = await syncStickerLibrary(force);
      const list = formatStickerList(synced?.entries ?? deps.stickerEntries, query, count, key);
      sendJson({ ok: true, key, ...list, syncedAt: synced?.syncedAt ?? deps.stickerSyncedAt, fromCache: synced?.fromCache ?? false });
    } catch (error) {
      sendJson({ ok: false, error: `获取表情列表失败：${error?.message ?? error}` }, 500);
    }
  }

  on('GET', '/api/socialV2/sticker-list', context => sendStickerList(context, 'GET'));
  on('POST', '/api/socialV2/sticker-list', context => sendStickerList(context, 'POST'));
}
