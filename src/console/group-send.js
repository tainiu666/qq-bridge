import { normalizeSdkReceipt } from '../message-delivery.js';
import { computeGapsV2, normalizeSendMessages, refundSendQuota, sendMessageHints } from '../group-send-policy.js';

export function registerGroupSendRoutes(on, deps) {
  const {
    authorizeGroup, v2SessionInterjectionError, modeAllowed, normalizeConvKeyInput,
    shouldBlockSilentReply, SENSITIVE_RE, hasKnownTokenFragment, getSocialV2State,
    reserveSendQuota, deliverText, saveSocialV2State, log, appendActivity, resolveReplyTargetV2,
    recentOutboundMessageIds, recallOneBotMessage, outboundMessageLedger, captureSendGuard,
    assertGroupMember, socialV2, bot, cfg
  } = deps;

  function validateMessages(messages, sendCfg, sendJson) {
    const maxMsgs = Math.max(1, Number(sendCfg.burstMaxMessages) || 8);
    const maxChars = Math.max(1, Number(sendCfg.maxMessageChars) || 500);
    if (messages.length > maxMsgs) {
      sendJson({ ok: false, error: `最多发送 ${maxMsgs} 条` }, 400);
      return false;
    }
    for (const msg of messages) {
      if (msg.length > maxChars) {
        sendJson({ ok: false, error: `单条消息不能超过 ${maxChars} 字` }, 400);
        return false;
      }
      if (SENSITIVE_RE.test(msg)) {
        sendJson({ ok: false, error: '消息含敏感信息，已阻止发送' }, 403);
        return false;
      }
    }
    // 拆条后每条单独检查都可能通过，还要检查整批拼接的内容。
    const joinedBatch = messages.join('\n');
    if (SENSITIVE_RE.test(joinedBatch) || hasKnownTokenFragment(joinedBatch)) {
      sendJson({ ok: false, error: '整批消息拼起来含敏感信息，已阻止发送' }, 403);
      return false;
    }
    return true;
  }

  async function sendText({ req, readBody, sendJson }, tool) {
    const burst = tool === 'sendBurst';
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const interjection = v2SessionInterjectionError(req, key, body);
    if (interjection) return sendJson({ ok: false, error: interjection }, 403);
    const messages = normalizeSendMessages(body.messages, { stripAnchor: !burst });
    const replyRef = String(body.replyToMessageId ?? '').trim();
    if (burst && replyRef) {
      return sendJson({ ok: false, error: 'qq_send_burst 暂不支持引用，请使用 qq_reply' }, 400);
    }
    if (!key || !messages.length) return sendJson({ ok: false, error: 'key 和 messages 不能为空' }, 400);
    const sendCfg = cfg.socialV2?.send ?? {};
    if (sendCfg.burstEnabled === false && messages.length > 1) {
      return sendJson({ ok: false, error: '已禁用多条发送，请合并为一条消息' }, 403);
    }
    if (!authorizeGroup(req, key, tool, sendJson)) return;
    if (deps.currentMode !== 'reserved2') return sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403);
    if (!req.headers['x-agent-token']) return sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403);
    const match = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
    if (!match) return sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400);
    const kind = match[1];
    const id = Number(match[2]);
    if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, deps.currentMode)) {
      return sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
    }
    const atUserId = burst ? null : body.atUserId ?? null;
    if (kind === 'private' && atUserId) return sendJson({ ok: false, error: '私聊不需要 @' }, 400);
    if (shouldBlockSilentReply(key)) return sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403);
    if (replyRef && !/^-?[1-9]\d*$/.test(replyRef)) {
      return sendJson({ ok: false, error: 'replyToMessageId 必须是非零整数（消息 id 可能为负数）' }, 400);
    }
    if (!validateMessages(messages, sendCfg, sendJson)) return;

    const delays = burst
      ? computeGapsV2(messages, 'auto', undefined, undefined, sendCfg)
      : computeGapsV2(messages, body.gapMode, Number(body.gapMs), Array.isArray(body.gaps) ? body.gaps.map(Number) : [], sendCfg);
    const receipt = await deliverText({
      key, messages, delays, atUserId, sendJson,
      replyToMessageId: burst ? undefined : body.replyToMessageId,
      targetSeq: burst ? undefined : body.targetSeq,
      resolveQuote: replyRef ? st => resolveReplyTargetV2(st, kind, id, replyRef) : null
    });
    if (!receipt) return;
    const { summary, quoted } = receipt;
    const action = burst ? '工具分条发送' : '工具统一发送';
    log(`[reserved2] ${action} ${key}: 成功 ${summary.sent}/${messages.length} 条`);
    appendActivity(`${key} [reserved2] ${action}：成功 ${summary.sent}/${messages.length} 条`);
    sendJson({ ok: true, key, ...summary, ...(!burst && { delays, quoted }), ...sendMessageHints(messages) });
  }

  on('POST', '/api/socialV2/send-burst', context => sendText(context, 'sendBurst'));
  on('POST', '/api/socialV2/send-message', context => sendText(context, 'sendMessage'));

  // 为什么不让模型自己打 OneBot：MCP 进程只拿会话令牌访问桥接，既够不到 QQ 侧的
  // delete_msg，也不知道「我刚刚发过哪几条」。撤回必须由桥接用出站 id 台账来定位。
  on('POST', '/api/socialV2/recall-message', async ({ req, readBody, sendJson }) => {
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (!authorizeGroup(req, key, 'recallMessage', sendJson)) return;
    if (deps.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
    if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式撤回必须携带 agent token' }, 403); return; }
    const keyMatch = /^(group|private):([0-9]+)$/.exec(key);
    if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    if (!modeAllowed(key, keyMatch[1], Number(keyMatch[2]), cfg, deps.currentMode)) {
      sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
      return;
    }
    const st = getSocialV2State(key);
    const explicit = body.messageId;
    const dryRun = body.dryRun === true;
    const count = Math.min(10, Math.max(1, Number(body.count) || 1));
    const targets = [];
    const seen = new Set();
    const pushTarget = (rawId, text, at) => {
      const id = String(rawId ?? '').trim();
      if (!/^-?[0-9]+$/.test(id) || seen.has(id)) return;
      seen.add(id);
      targets.push({ messageId: id, text: String(text ?? ''), at: Number(at) || null });
    };
    if (explicit !== undefined && explicit !== null && String(explicit).trim() !== '') {
      // 支持直接传 message_id，也支持传 recentMessages 里的本地 seq（模型更容易拿到 seq）。
      const raw = String(explicit).trim();
      const hit = (st.recentMessages || []).find((m) => m && (String(m.seq) === raw || (m.messageId && String(m.messageId) === raw)));
      // 【2026-11-11 修·P0】原来任何正整数都直接 pushTarget → deleteMessage。Bot 若是群管理，
      // delete_msg 连群友的消息也能删，和工具描述「只允许撤回自己近 2 分钟」直接矛盾。
      // 现在：命中本会话记录就要求 isSelf；记不起这条时只认自己的出站台账。
      if (hit) {
        if (!hit.isSelf) { sendJson({ ok: false, error: '只能撤回你自己发的消息' }, 403); return; }
        pushTarget(hit.messageId, hit.text, hit.time);
      } else {
        const mine = recentOutboundMessageIds(key, 50).find((i) => i && String(i.messageId) === raw);
        if (!mine) { sendJson({ ok: false, error: '这个 id 既不在本会话记录里、也不在你的出站台账里，拒绝撤回' }, 403); return; }
        pushTarget(mine.messageId, mine.preview, mine.at);
      }
    } else {
      // 没给 id：撤「我刚发的最近 count 条」。先看出站台账（最准），不够再退回 recentMessages。
      for (const item of recentOutboundMessageIds(key, count)) {
        pushTarget(item.messageId, item.preview, item.at);
        if (targets.length >= count) break;
      }
      if (targets.length < count) {
        // 已经撤过的条目要跳过，否则「再撤一次」会把同一条反复报成功（假回执）。
        const mine = (st.recentMessages || []).filter((m) => m && m.isSelf && m.messageId && !m.recalled).slice().reverse();
        for (const m of mine) {
          if (targets.length >= count) break;
          pushTarget(m.messageId, m.text, m.time ?? null);
        }
      }
    }
    if (!targets.length) {
      sendJson({ ok: false, error: '没找到可撤回的消息：这个会话里没有近期带 message_id 的出站记录。可以显式传 messageId，或先确认消息真的发出去了' }, 404);
      return;
    }
    const stale = targets.filter((t) => t.at && Date.now() - t.at > 115000);
    if (dryRun) {
      sendJson({
        ok: true,
        dryRun: true,
        key,
        targets,
        ...(stale.length ? { hint: '其中部分消息距今已超过 2 分钟，QQ 可能拒绝撤回（普通成员撤回自己消息的窗口约 2 分钟）' } : {})
      });
      return;
    }
    const recalled = [];
    const failed = [];
    let firstRecall = true;
    for (const t of targets) {
      // 【2026-11-11 修·P2】批量撤回原来是一条紧接一条 delete_msg，中间没有任何间隔，
      // 连撤 10 条很容易被网关当刷接口限流。除第一条外每条之间随机停 300~800ms。
      if (!firstRecall) await new Promise((r) => setTimeout(r, 300 + Math.floor(Math.random() * 500)));
      firstRecall = false;
      const res = await recallOneBotMessage(t.messageId);
      if (res.ok) {
        recalled.push({ messageId: t.messageId, text: t.text });
        const entry = (st.recentMessages || []).find((m) => m && m.messageId && String(m.messageId) === t.messageId);
        if (entry) { entry.recalled = true; entry.recalledAt = Date.now(); }
      } else {
        failed.push({ messageId: t.messageId, text: t.text, error: res.error });
      }
    }
    if (recalled.length) {
      outboundMessageLedger.remove(key, recalled.map(item => item.messageId));
      saveSocialV2State();
      log('[撤回] ' + key + ' 成功 ' + recalled.length + '/' + targets.length + ' 条');
      appendActivity(key + ' [撤回] 成功 ' + recalled.length + '/' + targets.length + ' 条');
    }
    sendJson({
      ok: recalled.length > 0,
      key,
      recalled,
      failed,
      ...(failed.length ? { error: failed.map((f) => f.messageId + ': ' + f.error).join('；') } : {}),
      ...(stale.length ? { hint: 'QQ 撤回自己消息的时限约 2 分钟，超时的条目会被网关拒绝（QQ 侧限制，不是桥接问题）' } : {})
    });
  });

  on('POST', '/api/socialV2/send-poke', async ({ req, readBody, sendJson }) => {
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const targetUserId = String(body.targetUserId ?? body.userId ?? '').trim();
    // 【会话内对话·硬拦截】这一轮是主人在 DSH 会话里手打出来的（非桥接投递），不许往群里倒。
    const v2Interject = v2SessionInterjectionError(req, key, body);
    if (v2Interject) { sendJson({ ok: false, error: v2Interject }, 403); return; }
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (deps.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
    if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送拍一拍必须携带 agent token' }, 403); return; }
    if (!authorizeGroup(req, key, 'sendPoke', sendJson)) return;
    if (socialV2.paused) { sendJson({ ok: false, error: '二代 AI 已暂停，不能发送拍一拍' }, 403); return; }
    const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
    if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    const kind = keyMatch[1];
    const id = Number(keyMatch[2]);
    if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, deps.currentMode)) {
      sendJson({ ok: false, error: '当前模式不允许操作该会话' }, 403);
      return;
    }
    if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许拍一拍' }, 403); return; }
    if (kind === 'group' && !targetUserId) {
      sendJson({ ok: false, error: '群聊拍一拍必须指定 targetUserId（要拍的群友 QQ 号）' }, 400);
      return;
    }
    if (targetUserId && !/^[1-9]\d*$/.test(targetUserId)) {
      sendJson({ ok: false, error: 'targetUserId 必须是正整数 QQ 号' }, 400);
      return;
    }
    const sendGuard = captureSendGuard(key, { ai: true });
    // 群聊必须确认目标确实是本群成员（私聊天然只有双方，无需校验）。
    if (kind === 'group') {
      const memberError = await assertGroupMember(id, targetUserId);
      if (memberError) { sendJson({ ok: false, error: memberError }, 403); return; }
    }
    const st = getSocialV2State(key);
    const now = Date.now();
    const reservedAt = reserveSendQuota(key, st, 1, now, sendJson);
    if (reservedAt === false) return;

    // 与文字批次共用同一条会话发送队列：拍一拍不再插队到多消息批次中间。
    const { messageSendQueue } = deps;
    const enqueue = messageSendQueue
      ? (key, task) => messageSendQueue.enqueue(key, task)
      : (key, task) => task();
    await enqueue(key, async () => {
      // 成员校验是异步的（要问 OneBot）；期间操作者可能切模式/改白名单/开静默。
      // 拍一拍此前完全没有发送守卫，这里补上：真正发之前再确认一次。
      try {
        sendGuard();
        if (shouldBlockSilentReply(key)) {
          const blocked = new Error('静默模式已开启，当前不允许拍一拍');
          blocked.statusCode = 403;
          throw blocked;
        }
      } catch (error) {
        // 尚未提交给网关：按明确失败退回预占额度，保持原有错误/状态码语义。
        refundSendQuota(st, reservedAt, 1);
        saveSocialV2State();
        log(`[reserved2] 工具拍一拍失败 ${key}:`, error?.message ?? error);
        sendJson({ ok: false, error: error?.message ?? String(error) }, error?.statusCode ?? 500);
        return;
      }

      try {
        if (kind === 'group') {
          await bot.raw('group_poke', { group_id: id, user_id: Number(targetUserId) });
        } else {
          // 私聊拍一拍：send_poke 自动路由到当前私聊对象
          await bot.raw('send_poke', { user_id: id });
        }
      } catch (error) {
        // 断连/超时可能已经提交给 QQ：与文字发送统一按未确认处理，不重试、不退额度。
        const delivery = normalizeSdkReceipt(null, error);
        if (delivery.status === 'unconfirmed') {
          saveSocialV2State();
          log(`[reserved2] 工具拍一拍回执未确认 ${key}:`, error?.message ?? error);
          sendJson({
            ok: false, key, sendStatus: 'unconfirmed', sent: 0, failed: 0, unconfirmed: 1,
            error: 'QQ 回执未确认，请先核对会话消息，避免重复拍一拍。'
          }, 502);
          return;
        }
        // 明确失败（如连接被拒绝、网关明确拒绝）：退回预占并保留失败语义。
        refundSendQuota(st, reservedAt, 1);
        saveSocialV2State();
        log(`[reserved2] 工具拍一拍失败 ${key}:`, error?.message ?? error);
        sendJson({ ok: false, error: `拍一拍失败：${error?.message ?? error}` }, error?.statusCode ?? 500);
        return;
      }

      try {
        st.lastActionAt = now;
        st.lastAiReplyAt = now;
        st.wakeConfig.noActionCount = 0;
        const pokeText = kind === 'group'
          ? `[拍一拍] 我拍了拍 ${targetUserId}`
          : '[拍一拍] 我拍了拍你';
        st.recentMessages.push({
          messageId: null,
          sender: '我',
          text: pokeText,
          plain: pokeText,
          tail: pokeText,
          kind: 'poke',
          quoteTargetIsSelf: false,
          isOwner: false,
          ownerLabel: '',
          isSelf: true,
          media: [],
          hasMedia: false,
          forwardIds: [],
          hasForward: false,
          poke: { targetId: targetUserId || String(id), targetIsSelf: false, groupId: kind === 'group' ? String(id) : null },
          time: Date.now()
        });
        const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
        if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
        st.preSleepWaitSatisfiedAt = 0;
        st.preSleepWaitObservedAt = 0;
        st.preSleepWaitAccumMs = 0;
        saveSocialV2State();
      } catch (error) {
        // 已提交给网关，不能因为本地记账失败回退额度或报发送失败。
        log(`[reserved2] 工具拍一拍后记账失败 ${key}:`, error?.message ?? error);
      }
      log(`[reserved2] 工具拍一拍 ${key}${kind === 'group' ? ' -> ' + targetUserId : ''}`);
      appendActivity(`${key} [reserved2] 工具拍一拍${kind === 'group' ? ' -> ' + targetUserId : ''}`);
      sendJson({ ok: true, key, kind, targetUserId: targetUserId || String(id) });
    });
  });
}
