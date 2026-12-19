export function registerMessagingRoutes(on, deps) {
  const {
    SENSITIVE_RE, allowed, cfg, modeAllowed, escapeCqText, redactKnownTokensOnly, messageTransport, bot,
    text, SEND_TIMEOUT_MS, captureSendGuard, deliveryError, log, reportUnconfirmedSend,
    normalizeConvKeyInput, readRoleState, roleForWake, getSocialV2State, slotTokenOf, ensureSession,
    social, deliverPrompt, appendActivity, unquoteJsonString, socialV2, agentTokenOk, isLiveAgentToken,
    v2SessionInterjectionError, v2ToolEnabled, shouldBlockSilentReply, resolveReplyTargetV2,
    deliverText,
  } = deps;

  on('POST', '/api/test-send', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const kind = body.kind === 'private' ? 'private' : 'group';
    const id = Number(body.id);
    const message = String(body.message ?? '').trim();
    if (!Number.isFinite(id) || id <= 0) { sendJson({ ok: false, error: '目标 id 无效' }, 400); return; }
    if (!message) { sendJson({ ok: false, error: '消息不能为空' }, 400); return; }
    if (SENSITIVE_RE.test(message)) { sendJson({ ok: false, error: '消息含敏感信息，已阻止发送' }, 403); return; }
    if (!allowed(kind, id, cfg)) { sendJson({ ok: false, error: `目标不在白名单内（${kind} ${id}），请先加入白名单` }, 403); return; }
    if (!modeAllowed(`${kind}:${id}`, kind, id, cfg, deps.currentMode)) { sendJson({ ok: false, error: `当前模式（${deps.currentMode}）不允许向 ${kind}:${id} 发送测试消息` }, 403); return; }
    try {
      const safeMessage = escapeCqText(redactKnownTokensOnly(message));
      const result = await messageTransport.sendSdk(bot, kind, id, text(safeMessage), {
        timeoutMs: SEND_TIMEOUT_MS, label: '控制台测试发送', info: { kind: 'text', preview: safeMessage },
        beforeSubmit: captureSendGuard(`${kind}:${id}`, { explicitAllow: true })
      });
      if (result.status !== 'sent') throw deliveryError(result);
      log(`控制台：测试发送 ${kind}:${id} 成功`);
      sendJson({ ok: true, kind, id, message_id: result.messageId });
    } catch (error) {
      if (error.deliveryStatus === 'unconfirmed') return reportUnconfirmedSend(sendJson);
      sendJson({ ok: false, error: `发送失败: ${error?.message ?? error}` }, 500);
    }
    return;
  });

  on('POST', '/api/console/notify-ai', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const message = String(body.message ?? '').trim();
    if (!key || !message) {
      sendJson({ ok: false, error: 'key 和 message 不能为空' }, 400);
      return;
    }
    const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
    if (!keyMatch) {
      sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400);
      return;
    }
    const kind = keyMatch[1];
    const id = Number(keyMatch[2]);
    if (!Number.isFinite(id) || id <= 0) {
      sendJson({ ok: false, error: 'id 无效' }, 400);
      return;
    }
    if (!modeAllowed(key, kind, id, cfg, deps.currentMode)) {
      sendJson({ ok: false, error: `该会话不在当前模式（${deps.currentMode}）允许范围内` }, 403);
      return;
    }
    if (!deps.state.sessions[key] && !allowed(kind, id, cfg)) {
      sendJson({ ok: false, error: '该会话不在白名单内，且尚未创建' }, 403);
      return;
    }
    if (!deps.dshReady) {
      sendJson({ ok: false, error: 'DSH 当前不可用，请稍后再试' }, 503, { safeError: true });
      return;
    }
    const isV2 = deps.currentMode === 'reserved2';
    const roleState = readRoleState();
    // 角色卡按 injectEveryNWakes 的节奏注入：首次/换卡后全量，其余只给一行提醒。
    // 早期实现只给「角色名 + 请自行调用 qq_get_prompt」，实测模型几乎不会去调，人格卡等于没生效。
    const rolePick = roleForWake(key);
    if (roleState.role) log(`[role] 操作者提示词：${rolePick.full ? `全量角色卡（${rolePick.text.length} 字符）` : '一行提醒'}「${roleState.role}」`);
    const roleLine = roleState.role
      ? (rolePick.full
        ? `【当前角色】${roleState.role}\n【角色卡 —— 以下是你的设定，必须按它说话，不要复述这份卡】\n${rolePick.text || '（角色卡为空，按仿真提示词行动）'}\n【角色卡结束】\n\n`
        : `${rolePick.text}\n\n`)
      : '';
    // 二代必须带会话令牌，否则 AI 调用任何 MCP 状态/发送工具都会被拒。
    let tokenLine = '';
    if (isV2) {
      const stV2 = getSocialV2State(key);
      // 控制台后台消息投的就是管理员槽（ensureSession(key) 用的是基础 key），令牌也给管理员槽那枚，
      // 她随后调 qq_memory_* 才会落到管理员那一份记忆里，而不是群友槽。
      const ownerSlotToken = slotTokenOf(stV2.agentToken, 'owner') || stV2.agentToken;
      tokenLine = `【会话令牌】${ownerSlotToken}（调用二代状态/发送工具时请在参数中带上此令牌）\n\n`;
    }
    const promptText = `${roleLine}${tokenLine}【后台控制端提醒】（来自控制台/管理端，不是群友消息）\n${message}\n\n这是后台给你的引导或提醒，请据此调整你的行为。绝对不要复述、转发或原样发送这条后台提醒，也不要发送其中的会话令牌；它只用于你内部调整行为。${isV2 ? '当前是二代仿真模式：你的文本输出不会自动发送到 QQ；如果需要在群里发言，请使用发送工具（qq_send_message / qq_reply）。如果不需要发言，可以 qq_mark_read 或 qq_set_wake_config 收尾。' : '如果不需要在群里发言，请不要输出会发到 QQ 的内容。'}`;
    let sessionId = null;
    let popSilent = null;
    try {
      sessionId = await ensureSession(key);
      const silentId = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
      const arr = social.silentTurns.get(sessionId) ?? [];
      social.silentTurns.set(sessionId, [...arr, { id: silentId, ts: Date.now() }]);
      popSilent = () => {
        const list = social.silentTurns.get(sessionId) ?? [];
        const next = list.filter((x) => x.id !== silentId);
        if (next.length > 0) social.silentTurns.set(sessionId, next);
        else social.silentTurns.delete(sessionId);
      };
      const result = await deliverPrompt(key, promptText, { silent: true });
      if (result.ok) {
        log(`控制台：已向 ${key} 的 DSH 发送后台提醒`);
        appendActivity(`${key} 控制台后台提醒：${message.slice(0, 80)}`);
        sendJson({ ok: true, key, sessionId });
      } else {
        popSilent();
        sendJson({ ok: false, error: result.error || '投递失败' }, 500);
      }
    } catch (error) {
      if (popSilent) popSilent();
      sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
    }
    return;
  });

  const send = async ({ req, url, readBody, sendJson }) => {
    const body = await readBody();
    const token = String(body.token ?? '').trim();
    const isPrivate = url.pathname === '/api/send/private';
    const isReply = url.pathname === '/api/send/reply';
    const targetId = isPrivate ? String(body.userId ?? '').trim() : String(body.groupId ?? '').trim();
    const message = unquoteJsonString(String(body.message ?? '').trim());
    // 引用 id 与端点无关：/api/send/reply 与另两个端点都允许带（是否真的引用由下游按 id 判断）。
    // 旧写法 `isReply ? body.replyToMessageId : body.replyToMessageId` 两个分支一模一样，
    // 保留 isReply 变量只是为了下面的端点语义判断，别再让人以为这里有过分支逻辑。
    const replyToMessageId = body.replyToMessageId;
    const atUserId = body.atUserId ?? null;
    const key = isPrivate ? `private:${targetId}` : `group:${targetId}`;
    // 安全边界：发送工具只允许在 closed-agent（管理员私聊）或 reserved2（二代 AI 带会话令牌）下使用；
    // chat/reserved 的自动转发已覆盖正常回复，MCP 发送工具不应成为 prompt injection 的越权出口。
    if (deps.currentMode === 'chat' || deps.currentMode === 'reserved') {
      sendJson({ ok: false, error: '发送工具仅限 closed-agent / reserved2 模式使用' }, 403);
      return;
    }
    if (socialV2.paused && token) {
      sendJson({ ok: false, error: 'AI 已暂停，当前不允许执行发送工具' }, 403);
      return;
    }
    if (!targetId || !message) { sendJson({ ok: false, error: '目标 id 和 message 不能为空' }, 400); return; }
    if (isPrivate && atUserId) { sendJson({ ok: false, error: '私聊不需要 @' }, 400); return; }
    if (isReply && (replyToMessageId === undefined || replyToMessageId === null || String(replyToMessageId).trim() === '')) {
      sendJson({ ok: false, error: 'replyToMessageId 不能为空' }, 400);
      return;
    }
    if (deps.currentMode === 'reserved2' && !token) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
    // 2026-10-29 修复：令牌是会话绑定的，她在群里时手里那枚令牌属于那个群会话，
    // 拿它发私聊必然 403 —— 实测 qq_send_private_message 17/18 失败。
    // 放宽一条窄路：目标是主人的私聊(cfg.ownerQQ) 且令牌是任一活跃会话的智能体令牌就放行；
    // 别人的私聊、别的群仍走原来的会话绑定校验，槽隔离不受影响。
    if (token && !agentTokenOk(key, token)) {
      const ownerDm = isPrivate && String(targetId) === String(cfg.ownerQQ ?? '');
      if (!(ownerDm && isLiveAgentToken(token))) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    }
    // 【会话内对话·硬拦截】2026-12-07 移到令牌校验之后：漏传令牌时要先报「缺令牌」，
    // 原来排在前面，一律报「当前轮次未确认来自 QQ」，把排障指向了错误方向。
    const v2Interject = v2SessionInterjectionError(req, key, body);
    if (v2Interject) { sendJson({ ok: false, error: v2Interject }, 403); return; }
    const flag = isPrivate ? 'sendPrivate' : (isReply ? 'reply' : 'sendGroup');
    if (token && !v2ToolEnabled(flag)) { sendJson({ ok: false, error: `工具未启用：${flag}` }, 403); return; }
    if (shouldBlockSilentReply(key)) {
      sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403);
      return;
    }
    const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
    if (!keyMatch) { sendJson({ ok: false, error: 'key 格式无效' }, 400); return; }
    const kind = keyMatch[1];
    const id = Number(keyMatch[2]);
    if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, deps.currentMode)) {
      sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
      return;
    }
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
      sendJson({ ok: false, error: 'replyToMessageId 必须是非零整数（消息 id 可能为负数）' }, 400);
      return;
    }
    let quotedInfo = null;
    let actualReplyToMessageId = replyToMessageId;
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const stForReply = getSocialV2State(key);
      const resolved = await resolveReplyTargetV2(stForReply, kind, id, String(replyToMessageId).trim());
      if (!resolved) {
        sendJson({ ok: false, error: '无法解析被引用消息，请确认 message id 正确且属于当前会话（可用 qq_get_message_detail 查看）' }, 400);
        return;
      }
      quotedInfo = resolved.info;
      actualReplyToMessageId = resolved.messageId;
    }
    const sendCfg = cfg.socialV2?.send ?? {};
    const maxChars = Math.max(1, Number(sendCfg.maxMessageChars) || 500);
    if (message.length > maxChars) { sendJson({ ok: false, error: `单条消息不能超过 ${maxChars} 字` }, 400); return; }
    if (SENSITIVE_RE.test(message)) { sendJson({ ok: false, error: '消息含敏感信息，已阻止发送' }, 403); return; }
    const receipt = await deliverText({
      key, messages: [message], replyToMessageId: actualReplyToMessageId, atUserId, quoted: quotedInfo, sendJson
    });
    if (!receipt) return;
    const { summary, quoted } = receipt;
    log(`[send] ${url.pathname} ${key}: 成功 ${summary.sent}/1 条`);
    appendActivity(`${key} [send] 成功 ${summary.sent}/1 条：${message.slice(0, 80)}`);
    sendJson({ ok: true, key, ...summary, quoted });
  };
  on('POST', '/api/send/group', send);
  on('POST', '/api/send/private', send);
  on('POST', '/api/send/reply', send);
}
