export function registerGroupHistoryRoutes(on, deps) {
  const {
    authorizeGroup, getSocialV2State, unreadMessagesV2, noteModelMessagesV2, readThroughSeqV2,
    requestedReadThroughSeqV2, ownerSleepCommandV2, log, wakeReasonBase, isAgentCall, isSleepingConfigV2,
    preSleepWaitBlockedV2, preSleepObservationMs, saveSocialV2State, acknowledgeMessagesV2, ensureWakeableV2,
    markReadCalledKeys, canonicalV2Key, unreadCountV2, computeWakeSafetyV2, normalizeConvKeyInput,
    resolveReplyInfo
  } = deps;

  on('GET', '/api/socialV2/unread', ({ req, url, sendJson }) => {
    const key = String(url.searchParams.get('key') ?? '').trim();
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 30));
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (!authorizeGroup(req, key, 'getUnread', sendJson)) return;
    const afterRaw = url.searchParams.get('afterSeq');
    const afterSeq = afterRaw === null ? null : Number(afterRaw);
    if (afterRaw !== null && (!/^\d+$/.test(afterRaw) || !Number.isSafeInteger(afterSeq) || afterSeq < 0)) {
      sendJson({ ok: false, error: 'afterSeq 必须是非负安全整数；从最早未读开始请传 0' }, 400);
      return;
    }
    const st = getSocialV2State(key);
    // Preserve the old tail read by default; cursor paging lets a backlog
    // larger than one response be read completely, even outside recent.
    const unread = unreadMessagesV2(st);
    const messages = afterSeq === null ? unread.slice(-limit)
      : unread.filter((m) => Number.isSafeInteger(m.seq) && m.seq > afterSeq).slice(0, limit);
    const readThroughSeq = req.headers['x-agent-token'] ? noteModelMessagesV2(st, messages) : readThroughSeqV2(st);
    sendJson({ ok: true, key, unreadCount: unread.length, messages, readThroughSeq });
  });

  on('GET', '/api/socialV2/recent', ({ req, url, sendJson }) => {
    const key = String(url.searchParams.get('key') ?? '').trim();
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 20));
    const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (!authorizeGroup(req, key, 'getRecent', sendJson)) return;
    const st = getSocialV2State(key);
    const start = Math.max(0, st.recentMessages.length - offset - limit);
    const end = Math.max(0, st.recentMessages.length - offset);
    const messages = st.recentMessages.slice(start, end);
    const readThroughSeq = req.headers['x-agent-token'] ? noteModelMessagesV2(st, messages) : readThroughSeqV2(st);
    sendJson({ ok: true, key, messages, readThroughSeq });
  });

  on('POST', '/api/socialV2/mark-read', async ({ req, readBody, sendJson }) => {
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (!authorizeGroup(req, key, 'markRead', sendJson)) return;
    const st = getSocialV2State(key);
    // 控制台可清空；智能体没有给游标时也只能确认连续展示过的部分。
    const throughSeq = requestedReadThroughSeqV2(st, body, !!req.headers['x-agent-token']);
    // 夹取提示要立刻取走：后面可能被沉睡前闸门挡住提前 return，残留会串到下一条响应里。
    const readClamp = st.readClampNote || null;
    if (readClamp) delete st.readClampNote;
    // 如果当前已经是“潜水”唤醒配置，且最近还有对话/刚被唤醒，不允许用 mark_read 直接回到潜水；
    // 必须先等够沉睡前观察窗口，避免“聊两句又去潜水”。
    // 【2026-11-13】主人亲口叫她去睡 → 跳过闸门，立刻能收尾。
    const ownerSaidSleepOnRead = ownerSleepCommandV2(st);
    if (ownerSaidSleepOnRead) log(`[reserved2] ${key} 主人叫去睡，mark_read 跳过沉睡前观察`);
    // 【2026-11-14 修·活锁】mark_read 的语义是「我看过了」，不是「我要潜水」。
    // 原来它和 set_wake_config 共用沉睡前闸门：群里持续有人说话 → 闸门永不放行
    // → 未读永远清不掉 → 快照只能反复发最旧的同一批 → 水位钉死 → catchup 无限重排。
    // 与 7593 对齐：catchup 回合里的标记读不该被潜水闸门拦。
    const catchupTurnOnRead = wakeReasonBase(st.lastWakeReason) === 'catchup';
    if (catchupTurnOnRead) log(`[reserved2] ${key} catchup 回合标记读，跳过沉睡前观察闸门`);
    if (isAgentCall(req) && isSleepingConfigV2(st.wakeConfig) && !ownerSaidSleepOnRead && !catchupTurnOnRead && preSleepWaitBlockedV2(st)) {
      // 2026-11-14：收尾归桥接管，不再让她自己排等待、不再产生第二轮唤醒。
      const _waitMs = preSleepObservationMs();
      // 【2026-11-14 四次修·主人定「让大肥鱼自己等就行了，别让桥接帮她看」】
      // 桥接彻底退出收尾计时：不量安静窗口、不排队代收尾、没有第 2 次兜底。
      // 没等够就一直挡回去，直到她自己 qq_wait_for_messages 等满一轮。
      st.preSleepBlockAt = Date.now();
      saveSocialV2State();
      sendJson({
        ok: false,
        needWait: true,
        key,
        preSleepWaitMs: _waitMs,
        preSleepWaitRemainingMs: _waitMs,
        message: '还不能收尾：你自己还没等满一轮，桥接不会替你等、也不会替你收尾。现在调 qq_wait_for_messages(purpose="messages", timeoutMs=' + _waitMs + ')：等到人就来接话，等满 ' + Math.round(_waitMs / 1000) + ' 秒都没人说话，再回来调 qq_mark_read(throughSeq=已读水位)。不要把这段提示发到群里或私聊里。',
        nextAction: 'qq_wait_for_messages',
        suggested: { purpose: 'messages', timeoutMs: _waitMs }
      }, 409);
      return;
    }
    const markedCount = acknowledgeMessagesV2(st, throughSeq);
    st.lastActionAt = Date.now();
    st.wakeConfig.noActionCount = 0;
    // 防止“有限潜水被 timeout 唤醒后 sleepUntil 被清空、又 mark_read 收尾”导致无定时器无触发条件的静默态。
    if (!st.wakeConfig.infinite && !st.wakeConfig.sleepUntil) {
      st.wakeConfig.infinite = true;
    }
    ensureWakeableV2(st, { key });
    st.wakeConfig.confirmedAt = Date.now();
    st.wakeConfig.confirmedBy = 'mark_read';
    markReadCalledKeys.add(key); { const _ck = canonicalV2Key(key); if (_ck) markReadCalledKeys.add(_ck); }
    saveSocialV2State();
    log(`[reserved2] 控制台/工具标记 ${key} 未读已读：${markedCount} 条，已确认下一次唤醒配置`);
    sendJson({ ok: true, key, markedCount, readClamp, unreadCount: unreadCountV2(st), readThroughSeq: readThroughSeqV2(st), wakeGuaranteed: computeWakeSafetyV2(st.wakeConfig).guaranteed, wakeSafety: computeWakeSafetyV2(st.wakeConfig), wakeConfig: st.wakeConfig });
  });

  on('GET', '/api/socialV2/my-recent', ({ req, url, sendJson }) => {
    const key = String(url.searchParams.get('key') ?? '').trim();
    const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 10));
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (!authorizeGroup(req, key, 'getMyRecent', sendJson)) return;
    const st = getSocialV2State(key);
    const mine = st.recentMessages.filter((m) => m.isSelf).slice(-limit);
    sendJson({ ok: true, key, messages: mine, readThroughSeq: readThroughSeqV2(st) });
  });

  on('POST', '/api/socialV2/record-sent', ({ sendJson }) => {
    // 内部接口不对外开放：防止持有会话 token 的调用方伪造“我说过…”的历史记录。
    sendJson({ ok: false, error: '该接口仅桥接内部使用，不接受外部调用' }, 403);
  });

  on('GET', '/api/socialV2/message-detail', async ({ req, url, sendJson }) => {
    const key = String(url.searchParams.get('key') ?? '').trim();
    const messageId = String(url.searchParams.get('messageId') ?? '').trim();
    if (!key || !messageId) { sendJson({ ok: false, error: 'key 和 messageId 不能为空' }, 400); return; }
    if (!authorizeGroup(req, key, 'getMessageDetail', sendJson)) return;
    const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
    if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    const kind = keyMatch[1];
    const id = Number(keyMatch[2]);
    try {
      const st = getSocialV2State(key);
      const found = [...st.recentMessages, ...unreadMessagesV2(st)]
        .find((m) => m && (String(m.seq) === messageId || (m.messageId && String(m.messageId) === messageId)));
      const forwardFields = found ? {
        forwardIds: Array.isArray(found.forwardIds) ? found.forwardIds : [],
        hasForward: !!found.hasForward
      } : {};
      let info = null;
      // 如果入参命中本地 seq 且本地存有真实 messageId，优先按 seq 展示，避免与真实 id 冲突。
      if (found?.recalled || (found && found.messageId && String(found.messageId) !== messageId)) {
        info = {
          sender: String(found.sender || ''),
          text: String(found.text || found.plain || '').slice(0, 200),
          userId: found.userId ? String(found.userId) : null,
          messageId: found.messageId ? String(found.messageId) : null,
          seq: found.seq
        };
      } else {
        info = await resolveReplyInfo(kind, id, messageId);
        if (!info && found) {
          info = {
            sender: String(found.sender || ''),
            text: String(found.text || found.plain || '').slice(0, 200),
            userId: found.userId ? String(found.userId) : null,
            messageId: found.messageId ? String(found.messageId) : null,
            seq: found.seq
          };
        }
      }
      // 无论 info 来自本地还是 OneBot，只要本地有 found 就补充转发字段，避免提示词与实现不一致。
      if (info && found) Object.assign(info, forwardFields);
      // 正文本就是 200 字符预览；显式告知截断，避免模型把预览当成全文。
      if (info) info.textTruncated = String(info.text ?? '').length >= 200;
      sendJson({ ok: true, key, messageId, info });
    } catch (error) {
      sendJson({ ok: false, error: `获取消息详情失败：${error?.message ?? error}` }, 500);
    }
  });
  // ── 合并转发消息查询端点（MCP qq_get_forward_msg 走这里） ────────────
}
