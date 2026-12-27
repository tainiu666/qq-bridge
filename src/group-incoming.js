import { chatAttention } from './chat-attention.js';
import { localEmotionHint } from './emotion/model.js';
import { analyzeMeaning } from './emotion/semantics.js';

export function createGroupIncoming(deps) {
  const {
    segmentsToText, groupAddress, appendSocialV2Message, extractForwardIds, groupCorrection, log,
    videoMessageText, videoDirectives, logSanitizedVideoUrl, noteClipIntent, flushReadyVideosV2,
    claimXAlbumContinueV2, runXAlbumContinuationV2, xStatusIdOfV2, maybeHandleBiliShareV2,
    maybeHandleDyxShareV2, recordEmotionV2, feedSlangWindow, socialV2, appendActivity,
    getSocialV2State, scheduleWakeV2, evaluateWakeTriggerV2,
  } = deps;

  async function receiveGroupMessage({
    kind, event, isOwner, quotedSenders, recordTranscripts, incoming, emotionAddressedToSelf,
    emotionAddressedToOther, emotionMessageSegments, key, textContent, plainContent, quoteTargetIsSelf,
    mediaList, commandText, quotedRef, cfg,
  }) {
    const sender = kind === 'group' ? (event.sender?.card || event.sender?.nickname || String(event.user_id)) : '私聊';
    const ownerId = String(cfg.ownerQQ ?? '');
    const targetsOwner = kind === 'group' && !isOwner && ownerId !== '' && (quotedSenders.has(ownerId)
      || (Array.isArray(event.message) && event.message.some(seg => seg?.type === 'at' && String(seg.data?.qq) === ownerId)));
    // 情绪：谁在骂她、谁在撩她、她说完没人接，都在这里记一笔（管理员豁免）。只影响提示词，不改消息流。
    // 记账文本只取这条消息自己的文字：@昵称与引用原文都不算 ——
    // 群里有人名字里带「丑八怪/垃圾/蠢」，@ 他一下不该让她白记一笔。
    // 只把文字/ markdown / 已缓存的语音转写交给 segmentsToText：卡片标题、贴纸名、
    // 文件元数据都不参与打分；缓存里没有的语音直接跳过，绝不为了记账重新转写。
    const emotionSegments = Array.isArray(event.message)
      ? event.message.filter((seg) => seg?.type === 'text' || seg?.type === 'markdown'
        || (seg?.type === 'record' && recordTranscripts.get(seg)))
      : (typeof event.message === 'string' ? event.message : []);
    const emotionText = await segmentsToText(emotionSegments, { includeReply: false, includeAt: false, recordTranscripts });
    if (incoming.recalled) return;
    const address = kind === 'group'
      ? groupAddress(emotionText, deps.selfNickname, emotionAddressedToSelf, emotionAddressedToOther) : null;
    const replyId = emotionMessageSegments.find(seg => seg?.type === 'reply')?.data?.id;
    const appended = appendSocialV2Message(key, sender, textContent, plainContent, quoteTargetIsSelf, isOwner,
      event.message_id ?? event.msg_id ?? null, mediaList, event.user_id ?? null, extractForwardIds(event.message ?? []), targetsOwner,
      address, replyId, kind === 'group' && groupCorrection(emotionText),
      emotionMessageSegments.filter(seg => seg?.type === 'at' && seg.data?.qq != null)
        .map(seg => String(seg.data.qq)).slice(0, 64));
    if (appended === false) {
      // 2026-11-04 审计修复：messageId 去重早退的返回值原来被丢弃，
      // WS 重连 / 网关重投同一条消息照样往下走 → 重复记情绪 + 重复 scheduleWakeV2，
      // 表现为「同一句话她答两遍」。去重命中就直接结束这次入站处理。
      log(`[reserved2] 重复消息已忽略（messageId 处理过）：${key} ${String(textContent).slice(0, 40)}`);
      return;
    }
    // 裁剪意图必须先登记，再打开自动回传队列。否则同一条入站消息带着“发前十秒”时，
    // 冷启动补发可能在意图登记前抢先把整条视频发出去。
    const videoText = videoMessageText(plainContent, event.message);
    const directives = videoDirectives(videoText, event.message ?? [], logSanitizedVideoUrl);
    if (directives.clips.size) noteClipIntent(key, [...directives.clips]);
    void flushReadyVideosV2(key);
    // 【2026-12-07 新增】图集续发：群员引用桥接那条「已发 N 张」的说明说「都发」时，补剩下的图。
    // 认领是同步的（只查账本，不碰网络），真正抓图/发图异步跑，绝不阻塞这条消息投递。
    // 续发成功时只从多平台指令里剔除本次图集的推文链接：同一组图不会被「续发」和「重新分享」各发一遍；
    // 同条消息里另外的 B 站 / X / 多平台视频链接照常自动回传，不能被图集认领整条吞掉。
    let albumContinue = null;
    try {
      // 一律用 commandText（只含本条消息的文字段）：@昵称和引用原文都不该参与指令判定 ——
      // 「@她 都发」与「引用她的说明 + 都发」都要认；@ 了别人（mentionsOther）就不认。
      // @ 了别的成员 = 这话不是说给她听的；@全体不算（不是「对某个人说话」）。
      const albumAtOthers = Array.isArray(event.message) && event.message.some((seg) => {
        if (seg?.type !== 'at') return false;
        const qq = String(seg.data?.qq ?? seg.qq ?? '');
        return qq && qq !== String(event.self_id) && qq !== 'all';
      });
      albumContinue = claimXAlbumContinueV2(key, commandText, event.user_id, quotedRef, { mentionsOther: albumAtOthers });
    } catch (error) { log('[dyx] 图集续发认领异常：' + (error?.message ?? error)); }
    let restDirectives = directives;
    if (albumContinue) {
      if (!albumContinue.skipped) void runXAlbumContinuationV2(key, albumContinue);
      if (!albumContinue.skipped && albumContinue.albumId) {
        // 续发成功：只剔除本次图集的推文链接，其它 X/多平台链接继续自动回传。
        const albumId = String(albumContinue.albumId);
        restDirectives = { ...directives, multi: directives.multi.filter((url) => xStatusIdOfV2(url) !== albumId) };
      } else if (albumContinue.skipped && albumContinue.reason !== 'quoted-mismatch') {
        // 其它 skipped 原因保持原保护：不把同一组图回落普通分享入口。
        restDirectives = { ...directives, multi: [] };
      }
    }
    // 【2026-11-12 新增】B站分享自动回传：主人发链接或 QQ 小程序分享，桥接自己去下、把视频发回来。
    // B 站链接与 X 图集互不相干：即使本条被认领为图集续发，也要照常自动回传。
    // 放在去重之后（重复投递不会重复下载）、情绪记账之前（它是旁路，不该影响情绪判定）。
    try { maybeHandleBiliShareV2(key, videoText, event.message ?? [], event.user_id, restDirectives); } catch (error) { log('[bili] 触发异常：' + (error?.message ?? error)); }
    // 同一条消息也可能是抖音/小红书等其它平台（B 站链接不会命中这套正则，互不抢）。
    // 认领成功但只包含本次图集链接时 restDirectives.multi 为空，这里不会重新回传同一组图。
    if (!albumContinue || restDirectives.multi.length) {
      try { maybeHandleDyxShareV2(key, videoText, event.message ?? [], event.user_id, restDirectives); } catch (error) { log('[dyx] 触发异常：' + (error?.message ?? error)); }
    }
    // 只认「冲着她来的」话：私聊、@她本人或引用她 → 直接算；否则只在没有明确对别人说话时，
    // 用 emotionText（说话人自己的文字）去认名字/第二人称。引用原文和展开的 @ 昵称不参与兜底。
    // 纯表情/纯图也算一次互动：表情包递的是情绪、图片递的是分享欲。
    // 这里用段类型判断，而不是把「[表情]」「[图片]」这类占位文本当正文喂给打分。
    const isEmotionSticker = (media) => media.kind === 'face' || media.kind === 'sticker'
      || (media.kind === 'image' && (media.emojiId || media.emojiPackageId || media.subType === '1'));
    const hasSticker = mediaList.some(isEmotionSticker);
    const hasMedia = mediaList.some((media) => !isEmotionSticker(media));
    const config = cfg.socialV2?.emotion;
    const previous = socialV2.conversations?.get(key)?.recentMessages?.findLast(m =>
      m.seq < appended.seq && !m.recalled && !m.isSelf && String(m.userId) === String(event.user_id)
      && Date.now() - m.time < 120000);
    // 只延续明确的语气提示，不把上一句普通笑声或引用原文当成本句的免责理由。
    const context = previous?.plain?.match(/^(?:我在|接下来|刚才是)?(开玩笑|说反话|反讽|阴阳|逗你玩)[啊呀呢啦。！!~～]*$/)?.[1] || '';
    let hint;
    if (config?.model?.enabled && config.enabled !== false && config.mode !== 'legacy' &&
        kind === 'group' && !socialV2.paused && !emotionAddressedToOther &&
        analyzeMeaning({text:emotionText,context,targeted:emotionAddressedToSelf}).uncertain) {
      hint = await localEmotionHint(config.model,emotionText);
      if (incoming.recalled) return;
    }
    recordEmotionV2(cfg, key, {
      context, hint,
      seq: appended.seq,
      messageId: appended.messageId,
      userId: event.user_id,
      name: sender,
      text: emotionText,
      isOwner,
      addressedToSelf: emotionAddressedToSelf,
      addressedToOther: emotionAddressedToOther,
      hasMedia,
      stickerOnly: hasSticker && !hasMedia && !emotionText.trim()
    });
    // 二代同样收集群聊黑话学习素材（AI 自主提交之外，桥接仍自动提取高频陌生词）
    if (kind === 'group') feedSlangWindow(key, sender, plainContent);
    if (socialV2.paused) {
      appendActivity(`${key} [reserved2] AI 已暂停，消息仅入库不唤醒：${textContent.slice(0, 80)}`);
      return;
    }
    const st = getSocialV2State(key);
    if (!st.bootstrapSent && kind === 'group' &&
        (address === 'declined' || (!quoteTargetIsSelf && (address === 'other' || address === 'discussion')))) {
      // 首次建会话也尊重收件人，下一条有效输入仍能触发 bootstrap。
      return;
    }
    if (!st.bootstrapSent) {
      scheduleWakeV2(key, 'bootstrap', { seq: appended.seq, owner: isOwner });
    } else {
      let reason = evaluateWakeTriggerV2(key, st, event, kind, textContent, plainContent, quoteTargetIsSelf, directives, address);
      if (reason && kind === 'group') {
        const attention = chatAttention({ recent: st.recentMessages, message: appended, reason, now: Date.now() });
        if (attention === 'quiet') reason = null;
        if (attention === 'followup') {
          // 连发不等于在追问机器人。只有上一句确实找她，或她已接话，才占用定向额度。
          const last = st.recentMessages.findLast(m => !m.isSelf && !m.recalled && m.seq < appended.seq);
          const engaged = last && (last.address === 'self' || last.address === 'name' || last.quoteTargetIsSelf ||
            st.recentMessages.some(m => m.isSelf && !m.recalled && m.time >= last.time &&
              (m.inReplyToSeq === last.seq || (!m.inReplyToSeq && m.time <= appended.time))));
          if (engaged) reason = 'followup';
        }
      }
      if (reason) {
        // 触发消息是不是管理员发的，入站这一行已经算好了：直接带下去。
        // @ 她 = 进管理员槽（专属人格）；群友 @ 才是 #guest 槽，两者不再靠事后反查猜。
        scheduleWakeV2(key, reason, { seq: appended.seq, owner: isOwner });
      }
    }
    appendActivity(`${key} [reserved2] 消息已入未读：${textContent.slice(0, 80)}`);
    return;
  }

  // 启用异步分类时同群按原顺序处理，独立群不会互相等待。
  const pending = new Map();
  return { receiveGroupMessage(input) {
    const {key, cfg, kind} = input;
    const previous = pending.get(key);
    if (!previous && (kind !== 'group' || !cfg.socialV2?.emotion?.model?.enabled))
      return receiveGroupMessage(input);
    const task = (previous || Promise.resolve()).catch(() => {}).then(() => {
      if (!input.incoming.recalled) return receiveGroupMessage(input);
    }).finally(() => { if (pending.get(key) === task) pending.delete(key); });
    pending.set(key, task);
    return task;
  } };
}
