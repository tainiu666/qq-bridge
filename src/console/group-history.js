import { historyDetail, historyPage } from '../chat-core.js';
import { preSleepWaitPlan } from '../group-wake.js';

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
    const messages = historyPage(unread, limit, afterSeq);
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
    const agentToken = !!req.headers['x-agent-token'];
    const agentCall = isAgentCall(req);
    const lastUnreadSeq = Number(st.lastUnreadSeq) || 0;
    const lastReadSeq = Number(st.lastReadThroughSeq) || 0;
    const safeSeq = readThroughSeqV2(st);
    const ceiling = Math.min(safeSeq, lastUnreadSeq);
    const hasThrough = Object.prototype.hasOwnProperty.call(body, 'throughSeq');
    const requestedSeq = body.throughSeq;
    // 校验口径与共享校验器一致：非法水位直接交给它抛出 400（带 readThroughSeq / nextAction）；
    // 合法但越过安全水位的仍按夹取处理。这里只计算「会确认到哪个水位」，不落任何状态。
    if (hasThrough && (!Number.isSafeInteger(requestedSeq) || requestedSeq < 0 || requestedSeq > lastUnreadSeq)) {
      requestedReadThroughSeqV2(st, body, agentToken);
      return;
    }
    const effectiveSeq = !hasThrough
      ? (agentToken ? safeSeq : null)
      : (agentToken ? Math.min(requestedSeq, ceiling) : requestedSeq);
    const readClamp = hasThrough && agentToken && requestedSeq > ceiling && requestedSeq <= lastUnreadSeq
      ? { requested: requestedSeq, applied: ceiling, kept: Math.max(0, requestedSeq - ceiling) }
      : null;
    const unreadAll = unreadMessagesV2(st);
    const hasUnread = unreadAll.length > 0;
    // 如果当前已经是“潜水”唤醒配置，且最近还有对话/刚被唤醒，不允许用 mark_read 直接回到潜水；
    // 必须先等够沉睡前观察窗口，避免“聊两句又去潜水”。
    // 【2026-11-13】主人亲口叫她去睡 → 跳过闸门，立刻能收尾。
    const ownerSaidSleepOnRead = ownerSleepCommandV2(st);
    if (ownerSaidSleepOnRead) log('[reserved2] ' + key + ' 主人叫去睡，mark_read 跳过沉睡前观察');
    // 【2026-11-14 修·活锁】mark_read 的语义是「我看过了」，不是「我要潜水」。
    // 与 7593 对齐：catchup 回合里的标记读不该被潜水闸门拦。
    const catchupTurnOnRead = wakeReasonBase(st.lastWakeReason) === 'catchup';
    if (catchupTurnOnRead) log('[reserved2] ' + key + ' catchup 回合标记读，跳过沉睡前观察闸门');

    // 幂等 no-op：队列已空且没有水位可推进时，重复 mark_read 直接成功，不再撞沉睡前闸门。
    // 以前这会反复 409，水位既推不动也形不成进展（活锁）；这里不碰水位、不改唤醒配置、不落盘。
    const wouldAdvance = effectiveSeq !== null && effectiveSeq > lastReadSeq;
    if (!hasUnread && !wouldAdvance) {
      markReadCalledKeys.add(key); { const _ck = canonicalV2Key(key); if (_ck) markReadCalledKeys.add(_ck); }
      const wakeSafety = computeWakeSafetyV2(st.wakeConfig);
      sendJson({
        ok: true, key, markedCount: 0, idempotent: true, noOp: true, readClamp,
        unreadCount: unreadCountV2(st), readThroughSeq: safeSeq,
        wakeGuaranteed: wakeSafety.guaranteed, wakeSafety, wakeConfig: st.wakeConfig
      });
      return;
    }

    if (hasUnread && agentCall && isSleepingConfigV2(st.wakeConfig) && !ownerSaidSleepOnRead && !catchupTurnOnRead && preSleepWaitBlockedV2(st)) {
      // 【2026-11-14 四次修·主人定「让大肥鱼自己等就行了，别让桥接帮她看」】
      // 桥接彻底退出收尾计时：不量安静窗口、不排队代收尾、没有第 2 次兜底。
      // 没等够就一直挡回去，直到她自己 qq_wait_for_messages 等满一轮。
      const now = Date.now();
      const _waitMs = preSleepObservationMs();
      const prevEpisode = Math.max(Number(st.preSleepBlockAt) || 0, Number(st.preSleepWaitAccumMs) || 0);
      const plan = preSleepWaitPlan(st, { blocked: true, totalMs: _waitMs, now, episodeStart: prevEpisode });
      // 同一轮观察里重复调用必须幂等：不重写起点、不重复落盘；起点持久化在 preSleepWaitAccumMs，
      // 重启后仍是同一轮（等待工具完成真实等待时会把它清零，正好开启下一轮）。
      const alreadyBlocked = prevEpisode > 0 && prevEpisode === plan.episodeStart;
      if (!alreadyBlocked) {
        st.preSleepBlockAt = plan.episodeStart;
        st.preSleepWaitAccumMs = plan.episodeStart;
        saveSocialV2State();
      } else if (st.preSleepBlockAt !== plan.episodeStart) {
        st.preSleepBlockAt = plan.episodeStart;
      }
      sendJson({
        ok: false,
        needWait: true,
        key,
        idempotent: true,
        alreadyBlocked,
        waitId: plan.waitId,
        blockedSince: plan.episodeStart,
        readClamp,
        readThroughSeq: safeSeq,
        unreadCount: unreadCountV2(st),
        preSleepWaitMs: plan.totalMs,
        preSleepWaitRemainingMs: plan.remainingMs,
        remainingMs: plan.remainingMs,
        message: '还不能收尾：你自己还没等满一轮，桥接不会替你等、也不会替你收尾。现在调 qq_wait_for_messages(purpose="messages", timeoutMs=' + plan.totalMs + ')：等到人就来接话，等满 ' + Math.round(plan.totalMs / 1000) + ' 秒都没人说话，再回来调 qq_mark_read(throughSeq=已读水位)。重复调用 qq_mark_read 不会推进水位。不要把这段提示发到群里或私聊里。',
        nextAction: 'qq_wait_for_messages',
        nextActionArgs: plan.suggested,
        suggested: plan.suggested
      }, 409);
      return;
    }

    // 控制台可清空；智能体没有给游标时也只能确认连续展示过的部分。
    const throughSeq = requestedReadThroughSeqV2(st, body, agentToken);
    // 夹取提示要立刻取走：后面可能被沉睡前闸门挡住提前 return，残留会串到下一条响应里。
    const readClampNote = st.readClampNote || null;
    if (readClampNote) delete st.readClampNote;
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
    log('[reserved2] 控制台/工具标记 ' + key + ' 未读已读：' + markedCount + ' 条，已确认下一次唤醒配置');
    const wakeSafety = computeWakeSafetyV2(st.wakeConfig);
    sendJson({
      ok: true, key, markedCount,
      ...(markedCount === 0 ? { idempotent: true } : {}),
      readClamp: readClampNote ?? readClamp,
      unreadCount: unreadCountV2(st), readThroughSeq: readThroughSeqV2(st),
      wakeGuaranteed: wakeSafety.guaranteed, wakeSafety, wakeConfig: st.wakeConfig
    });
  });

  on('GET', '/api/socialV2/my-recent', ({ req, url, sendJson }) => {
    const key = String(url.searchParams.get('key') ?? '').trim();
    const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 10));
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (!authorizeGroup(req, key, 'getMyRecent', sendJson)) return;
    const st = getSocialV2State(key);
    const mine = historyPage(st.recentMessages, limit, null, true);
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
      const findLocal = () => historyDetail([...st.recentMessages, ...unreadMessagesV2(st)], messageId);
      const localInfo = (m) => ({
        sender: String(m.sender || ''),
        text: String(m.text || m.plain || '').slice(0, 200),
        userId: m.userId ? String(m.userId) : null,
        messageId: m.messageId ? String(m.messageId) : null,
        seq: m.seq
      });
      let found = findLocal();
      let info = null;
      // 如果入参命中本地 seq 且本地存有真实 messageId，优先按 seq 展示，避免与真实 id 冲突。
      if (found?.recalled || (found && found.messageId && String(found.messageId) !== messageId)) {
        info = localInfo(found);
      } else {
        info = await resolveReplyInfo(kind, id, messageId);
        // await 期间可能发生撤回并已替换为本地占位：重新读取当前状态，避免返回过期正文/转发引用。
        found = findLocal();
        if (found?.recalled) info = localInfo(found);
        else if (!info && found) info = localInfo(found);
      }
      // 无论 info 来自本地还是 OneBot，只要本地有 found 就补充转发字段，避免提示词与实现不一致。
      if (info && found) {
        Object.assign(info, {
          forwardIds: Array.isArray(found.forwardIds) ? found.forwardIds : [],
          hasForward: !!found.hasForward
        });
      }
      // 正文本就是 200 字符预览；显式告知截断，避免模型把预览当成全文。
      if (info) info.textTruncated = String(info.text ?? '').length >= 200;
      sendJson({ ok: true, key, messageId, info });
    } catch (error) {
      sendJson({ ok: false, error: `获取消息详情失败：${error?.message ?? error}` }, 500);
    }
  });
  // ── 合并转发消息查询端点（MCP qq_get_forward_msg 走这里） ────────────
}
