export function createSocialIncoming(deps) {
  const {
    appendRecentMessage, socialState, appendSummary, log, triggerActiveDurationExit, mediaHintFor,
    scheduleSocialReply, isDirectAddress, enterActive, sanitizeUntrustedText, DIRECTION_HINT,
    SPACE_SPLIT_HINT, SILENT_MARKER, buildContextBlock, deliverPrompt,
  } = deps;

  async function receiveSocialMessage({
    kind, event, key, textContent, plainContent, quoteTargetIsSelf, isOwner, mediaList, messageRef,
    roleHint, release, cfg,
  }) {
    const sender = kind === 'group' ? (event.sender?.card || event.sender?.nickname || String(event.user_id)) : '私聊';
    appendRecentMessage(key, sender, textContent, plainContent, quoteTargetIsSelf, isOwner, mediaList, messageRef); // AI 始终感知
    const st = socialState(key);

    // 退场中：收尾发言发出前不再接话，新消息进入摘要
    if (st.phase === 'exiting') {
      appendSummary(key, sender, textContent, plainContent, isOwner, mediaList, messageRef);
      log(`社交模式：${key} 退场中，新消息转入摘要`);
      return;
    }

    // 活跃超时：即使群里一直有人说话，到达随机上限后也主动收尾退场
    if (st.phase === 'active' && triggerActiveDurationExit(key, st, Date.now())) {
      appendSummary(key, sender, textContent, plainContent, isOwner, mediaList, messageRef);
      log(`社交模式：${key} 活跃超时退场中，新消息转入摘要`);
      return;
    }

    // 活跃 / 试探中：有新消息 → 保持活跃（或从试探回到活跃）
    if (st.phase === 'active' || st.phase === 'probing') {
      st.phase = 'active';
      st.lastActiveMessageAt = Date.now();
      st.probeDeadline = 0;
      // 私聊：发给你就是叫你，直接即时投递，不等轮询、不参与沉默
      if (kind === 'private') {
        const promptText = `${roleHint ? roleHint + '\n\n' : ''}${isOwner ? '【管理员】' : ''}${textContent}${mediaHintFor(key, messageRef, mediaList)}`;
        scheduleSocialReply(
          key, promptText,
          Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
          Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
          '私聊即时回应',
          false,
          mediaList
        );
        log(`社交模式：${key} 私聊活跃中收到消息，即时投递`);
        return;
      }
      log(`社交模式：${key} 活跃中收到消息，等待批量检测`);
      return;
    }

    // 启动阶段（观望）：触发条件 ① 明确对 AI 说（含引用机器人自己） ② 普通消息小概率
    // 指向性判断只基于当前消息自己的文字，不把引用原文算作“在叫 AI”
    const direct = isDirectAddress(plainContent, event, kind) || quoteTargetIsSelf;
    const randomTrigger = Math.random() < Number(cfg.social?.triggerProbability ?? 0.15);
    if (!direct && !randomTrigger) {
      appendSummary(key, sender, textContent, plainContent, isOwner, mediaList, messageRef);
      log(`社交模式：观望中未触发 ${key}（${sender}：${plainContent.slice(0, 40)}）`);
      return;
    }

    // 触发成功：进入活跃，贴最近上下文 + 当前消息 + 人格（仅此一次），让 AI 回复
    enterActive(key);
    const currentLine = (isOwner && kind === 'private') ? `【管理员】${sanitizeUntrustedText(sender)}：${sanitizeUntrustedText(textContent)}` : `${sanitizeUntrustedText(sender)}：${sanitizeUntrustedText(textContent)}`;
    const directionHint = textContent.includes('[引用') ? DIRECTION_HINT + '\n' : '';
    const replyInstruction = direct
      ? `请回复消息。\n${directionHint}${SPACE_SPLIT_HINT}`
      : `请根据情况决定是否回复。如果不需要回应、想潜水/不接话，请只输出 ${SILENT_MARKER}；否则正常回复。\n${directionHint}${SPACE_SPLIT_HINT}`;
    const promptText = `${roleHint ? roleHint + '\n\n' : ''}【群聊上下文】\n${buildContextBlock(key)}\n【当前消息】${currentLine}${mediaHintFor(key, messageRef, mediaList)}\n\n${replyInstruction}`;
    if (isOwner && kind === 'private') {
      log(`社交模式：管理员私聊触发，立即投递 ${key}`);
      const submitted = deliverPrompt(key, promptText, { media: mediaList });
      release();
      await submitted;
    } else {
      scheduleSocialReply(
        key, promptText,
        Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
        Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
        '触发进入活跃',
        false,
        mediaList
      );
    }
    return;
  }

  return { receiveSocialMessage };
}
