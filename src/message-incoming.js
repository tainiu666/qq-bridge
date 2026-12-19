export function createMessageIncoming(deps) {
  const {
    canonicalV2Key, convKey, modeAllowed, log, ignoredSender, incomingRef, recalledMessageRefs,
    inboundMessages, resolveGroupMemberName, resolveReplyInfo, segmentsToText, extractMediaFromSegments,
    quotedSenderIds, isSessionAllowedInCurrentMode, messageMediaStore, MAX_MEDIA_STORE_PER_KEY,
    noteInboundSenderV2, readRoleState, pending, handlePendingAnswer, appendActivity, sendToQQ,
    extractForwardIds, handleChatCommand, receiveGroupMessage,
    feedSlangWindow, roleCardByName, GUEST_ROLE_NAME, sanitizeUntrustedText, mediaHintFor, isSocialEnabled,
    receiveSocialMessage, deliverPrompt, sendQueueHintOnce,
  } = deps;

  // 语音转写、引用解析可以并行，入库和投递按会话内接收顺序执行。
  async function handleIncoming(kind, id, event, cfg) {
    const key = canonicalV2Key(convKey(kind, id)) ?? convKey(kind, id);
    if (!modeAllowed(key, kind, id, cfg, deps.currentMode)) {
      log(`忽略未授权会话 ${key}（当前模式 ${deps.currentMode}，来自 ${event.user_id}）`);
      return;
    }
    if (ignoredSender(event.user_id, cfg)) {
      log(`忽略名单中的发送者消息 ${key}`);
      return;
    }
    const messageRef = String(event.message_id ?? event.msg_id ?? event.message_seq ?? '');
    const ref = incomingRef(key, messageRef);
    if (ref && recalledMessageRefs.has(ref)) return;
    return inboundMessages.receive(key, ref, order =>
      processIncoming(kind, id, event, cfg, { key, messageRef, ...order }));
  }

  async function processIncoming(kind, id, event, cfg, { key, messageRef, incoming, previous, release }) {
    const resolveAtName = async (qq) => {
      // 只有群聊才需要把 @QQ号 解析成群名片/昵称；私聊没有群成员概念
      if (kind !== 'group') return null;
      return resolveGroupMemberName(event.group_id, qq);
    };
    const quoteLookups = new Map();
    const resolveReply = (messageId) => {
      const ref = String(messageId);
      if (!quoteLookups.has(ref)) quoteLookups.set(ref, resolveReplyInfo(kind, id, ref, event.self_id));
      return quoteLookups.get(ref);
    };
    // textContent 带引用对象信息，供 DSH 判断“这句话在对谁说”；
    // plainContent 只保留当前消息自己的文字，用于命令/指向性判断，避免被引用原文干扰。
    // 语音条只在主文本里转写一次；plainContent 不重复跑 ASR（同一条语音转两遍纯浪费）。
    const recordTranscripts = new Map();
    const textContent = await segmentsToText(event.message ?? [], { resolveAtName, resolveReply, messageId: messageRef, recordTranscripts });
    const plainContent = await segmentsToText(event.message ?? [], { resolveAtName, includeReply: false, transcribeVoice: false });
    const mediaList = extractMediaFromSegments(event.message ?? []);
    const quotedSenders = await quotedSenderIds(event.message, resolveReply);
    const emotionSelfId = String(event.self_id ?? '');
    const quoteTargetIsSelf = quotedSenders.has(emotionSelfId);
    // 真正的收件人只看结构化线索：私聊天然算直接对她说；群聊里只认 @ 她本人 / 引用她本人。
    // @ 别人或引用别人时，隐式名字/第二人称兜底必须让路；除非同一句里还有一个真正的收件人是她。
    const emotionRawMessage = event.message ?? [];
    const emotionMessageSegments = Array.isArray(emotionRawMessage)
      ? emotionRawMessage
      : (typeof emotionRawMessage === 'string' ? [{ type: 'text', data: { text: emotionRawMessage } }] : [emotionRawMessage]);
    const emotionAtTargets = [];
    for (const emotionSeg of emotionMessageSegments) {
      if (!emotionSeg || typeof emotionSeg !== 'object' || emotionSeg.type !== 'at') continue;
      const qq = String(emotionSeg.data?.qq ?? emotionSeg.qq ?? '');
      if (qq) emotionAtTargets.push(qq);
    }
    const emotionAtSelf = emotionAtTargets.includes(emotionSelfId);
    // @全体 不是「对某个人说」，不挡隐式点名；@ 任何其他真实成员都会挡。
    const emotionAtOther = emotionAtTargets.some((qq) => qq !== emotionSelfId && qq !== 'all');
    const emotionQuoteTargetIsOther = [...quotedSenders].some((qq) => String(qq) !== emotionSelfId);
    const emotionIsPrivateChat = kind !== 'group';
    const emotionAddressedToSelf = !!(emotionIsPrivateChat || emotionAtSelf || quoteTargetIsSelf);
    const emotionAddressedToOther = !emotionAddressedToSelf && !!(emotionAtOther || emotionQuoteTargetIsOther);
    await previous;
    if (incoming.recalled) return;
    if (!isSessionAllowedInCurrentMode(key) || ignoredSender(event.user_id, cfg)) return;
    if (!plainContent && !quoteTargetIsSelf && !emotionAtSelf) return;
    const seqRef = event.message_seq != null ? String(event.message_seq) : '';
    const refsToStore = [...new Set([messageRef, seqRef].filter(Boolean))];
    if (refsToStore.length > 0 && mediaList.length > 0) {
      let mediaByRef = messageMediaStore.get(key);
      if (!mediaByRef) {
        mediaByRef = new Map();
        messageMediaStore.set(key, mediaByRef);
      }
      for (const ref of refsToStore) mediaByRef.set(ref, mediaList);
      // 防止无限增长：超过上限时删除最旧一条（Map 保持插入序）
      while (mediaByRef.size > MAX_MEDIA_STORE_PER_KEY) {
        const oldestKey = mediaByRef.keys().next().value;
        if (oldestKey === undefined) break;
        mediaByRef.delete(oldestKey);
      }
    }
    // 记下「谁刚说了话 / 哪条消息是谁发的」：语音合成只知道 convKey，要靠这个把听者对上号
    noteInboundSenderV2(key, messageRef, event.user_id);
    const isOwner = String(event.user_id) === String(cfg.ownerQQ ?? '');
    const roleState = readRoleState();

    // 若该会话有挂起的提问/审批，先当作回答处理（用当前消息自己的文字，不含引用原文）。
    //
    // 只有管理员消息能被消费 —— 提问与审批都是这样：
    //   · 审批天然是 owner 的权限（`handlePendingAnswer` 里对非 owner 直接拒绝）；
    //   · 提问原来**没有**这道门：任何群友的一句话都会被当成 agent 提问的权威答案
    //     回执给 agent loop，而那条消息既不会进聊天流、群友也收不到任何回应。
    //     群友因此可以（有意或无意）替 agent 回答它向管理员问的问题。
    // 群友消息不能因为「有挂起」而被吞掉，应继续走正常处理。
    const p = pending.get(key);
    if (p && isOwner) {
      await handlePendingAnswer(p, plainContent, key, isOwner);
      return;
    }

    // 静默模式：群友消息不投递给 agent（只记录）；管理员消息照常
    if (roleState.mode === 'silent' && !isOwner) {
      appendActivity(`${key}（静默模式）群友 ${event.user_id}：${textContent.slice(0, 80)}`);
      log(`静默模式，忽略群友消息 ${key}`);
      return;
    }

    // 控制类话语：仅管理员（ownerQQ）可下达；群友触发直接拦截
    if (!isOwner && /进入角色扮演|退出角色扮演|切换角色|设置角色|改角色|换角色|关闭角色扮演|开启角色扮演/.test(plainContent)) {
      await sendToQQ(key, '角色切换仅管理员可在管理端操作，群内不支持。');
      return;
    }

    const commandText = Array.isArray(event.message)
      ? event.message.filter((seg) => seg?.type === 'text').map((seg) => seg.data?.text || '').join('').trim()
      : String(event.message || '').trim();
    const quotedRef = Array.isArray(event.message)
      ? String(event.message.find((seg) => seg?.type === 'reply')?.data?.id ?? '') : '';
    // 管理命令：仅管理员（ownerQQ）可用，且由桥接直接执行（硬性，不经过模型）
    if (plainContent.startsWith('/')) {
      if (await handleChatCommand({ isOwner, key, plainContent, kind, id, roleState, cfg })) return;
    }

    // 二代仿真模式（reserved2）：唤醒调度
    if (deps.currentMode === 'reserved2') {
      return receiveGroupMessage({
        kind, event, isOwner, quotedSenders, recordTranscripts, incoming, emotionAddressedToSelf,
        emotionAddressedToOther, emotionMessageSegments, key, textContent, plainContent, quoteTargetIsSelf,
        mediaList, commandText, quotedRef, cfg,
      });
    }

    // 黑话学习素材：只从群聊普通消息进入滚动窗口（命令/角色控制语不学；只学当前消息自己的文字，不学引用原文）
    if (kind === 'group') {
      feedSlangWindow(key, event.sender?.card || event.sender?.nickname || String(event.user_id), plainContent);
    }

    // 角色扮演提示注入（仅注入给 agent，不影响群友之间的正常对话语义）
    // 【按对象切人格】管理员走当前角色卡，群友走「小鲸鱼」。
    const roleHint = roleCardByName(isOwner && (String(key || '').startsWith('private:') || cfg.socialV2?.role?.scopeInGroup === true) ? (readRoleState().role || '') : GUEST_ROLE_NAME, 'v1');

    // 群聊里带发送者信息，私聊不用；角色提示注入到消息开头（agent 可见）；
    // 管理员消息带身份标记（供 agent 识别，但其权限仍受工具面硬限制）
    const modelContent = deps.currentMode === 'closed-agent' && isOwner ? textContent : sanitizeUntrustedText(textContent);
    const promptText = (roleHint ? roleHint + '\n\n' : '')
      + (isOwner ? '【管理员】' : '')
      + (kind === 'group'
        ? `${sanitizeUntrustedText(event.sender?.card || event.sender?.nickname || String(event.user_id))}：${modelContent}`
        : modelContent)
      + mediaHintFor(key, messageRef, mediaList);

    appendActivity(`${key} ${isOwner ? '管理员' : '群友'} ${event.sender?.nickname || event.user_id}：${textContent.slice(0, 80)}`);

    // 仿真群友模式：reserved 走状态机（观望/活跃/试探/退场）
    if (isSocialEnabled()) {
      return receiveSocialMessage({
        kind, event, key, textContent, plainContent, quoteTargetIsSelf, isOwner, mediaList, messageRef,
        roleHint, release, cfg,
      });
    }

    // 普通聊天（chat / closed-agent）也走**同一个按会话 FIFO**（promptQueues）。
    //
    // 旧实现把 ensureSession → resolveMediaList → api.sessions.prompt 全写在这个函数里：
    // 先发的图片要等下载/压缩，后到的纯文本没有这段 await，于是先提交给 DSH ——
    // 模型看到的顺序变成「文本 B 在前、图片 A 在后」，QQ 上的回复顺序/上下文也跟着颠倒。
    // 把「媒体解析 + prompt 提交」一起放进同一条队列项，才能在会话内严格按到达顺序提交。
    const submitted = deliverPrompt(key, promptText, { media: mediaList });
    release();
    if (!deps.dshReady) await sendQueueHintOnce(key);
    const result = await submitted;
    if (result?.queued) {
      await sendQueueHintOnce(key);
      log(`DSH 不可用，消息入队 (${key})`);
      return;
    }
    if (result?.retried) return;
    if (result?.ok && !result.command && cfg.ackMessage && deps.currentMode !== 'reserved2') {
      await sendToQQ(key, cfg.ackMessage);
    }
    if (result?.ok) log(`已投递 ${key}: ${promptText.slice(0, 80)}${promptText.length > 80 ? '…' : ''}`);
  }

  return { handleIncoming };
}
