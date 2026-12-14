export function registerGroupWaitRoutes(on, deps) {
  const {
    authorizeGroup, agentTokenOk, v2SessionAllowed, v2ToolEnabled, socialV2, getSocialV2State,
    readThroughSeqV2, unreadCountV2, cfg, canonicalV2Key, GROUP_REPLY_WAIT_MAX_MS, isAgentCall, pendingWaits,
    ACTIVE_WAIT_LEASE_MS, activeWaits, log, waitQuietV2, GROUP_WAIT_BATCH_MS, cancelPendingWakeV2,
    cancelReplyCheckV2, unreadMessagesV2, sleep, preSleepObservationMs, saveSocialV2State,
    preSleepWaitBlockedV2, noteModelMessagesV2, looksLikeUnfinished, GROUP_REPLY_TONE_V2
  } = deps;

  on('POST', '/api/socialV2/wait', async ({ req, res, readBody, sendJson }) => {
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (body.purpose !== undefined && !['messages', 'reply'].includes(body.purpose)) {
      sendJson({ ok: false, error: 'purpose 必须是 messages（等后续消息）或 reply（回复前短静默）' }, 400);
      return;
    }
    const replyWait = body.purpose === 'reply';
    if (!authorizeGroup(req, key, 'waitMessages', sendJson)) return;
    if (socialV2.paused) {
      const st = getSocialV2State(key);
      sendJson({ ok: true, key, paused: true, arrived: false, timeout: false, waitedMs: 0, newMessages: [], readThroughSeq: readThroughSeqV2(st), unreadCount: unreadCountV2(st) });
      return;
    }
    const waitCfg = cfg.socialV2?.wait ?? {};
    const conversationKey = canonicalV2Key(key) ?? key;
    const groupWait = conversationKey.startsWith('group:');
    const shortGroupReply = groupWait && replyWait;
    const minNew = Math.max(1, Math.round(Number(body.minNewMessages) || 1));
    const defaultMs = Number(waitCfg.defaultMs) || 30000;
    const requestCap = shortGroupReply ? GROUP_REPLY_WAIT_MAX_MS : isAgentCall(req) ? 560000 : Infinity;
    const minMs = shortGroupReply ? 100 : Math.min(requestCap, Math.max(100, Number(waitCfg.minMs) || 5000));
    const maxMs = Math.min(requestCap, Math.max(minMs, Number(waitCfg.maxMs) || 600000));
    const timeoutMs = Math.min(maxMs, Math.max(minMs, Math.round(Number(body.timeoutMs) || defaultMs)));
    const st = getSocialV2State(key);
    // 同会话同用途合并。首答检查有自己的预算，不能并入等下文或睡前观察。
    const leaseKey = replyWait ? `${conversationKey}/reply` : conversationKey;
    const waitAuthorized = () => socialV2.conversations.get(conversationKey) === st &&
      (!req.headers['x-agent-token'] || (deps.currentMode === 'reserved2' && !socialV2.paused && cfg.socialV2?.enabled !== false
        && agentTokenOk(key, req.headers['x-agent-token']) && v2SessionAllowed(key) && v2ToolEnabled('waitMessages')));
    const resetPayload = { ok: false, error: '等待期间会话已重置或权限已变化，请重新读取会话' };
    const inflightWait = pendingWaits.get(leaseKey);
    if (inflightWait && Date.now() - inflightWait.startedAt < ACTIVE_WAIT_LEASE_MS) {
      // 并入已有等待，而不是 429：429 只会让模型立刻重试，形成空转。
      // 注意这里 **不** 动 preSleep 状态、也不提前 mark，结果完全由第一次等待决定；
      // 只是把同一份返回体再发一遍（对同一个 agent 是幂等的）。
      try {
        const shared = await inflightWait.promise;
        if (!waitAuthorized() || shared?.waitInvalidated) {
          sendJson(resetPayload, 403);
        } else if (shared && shared.ok !== false) {
          sendJson({ ...shared, joined: true, note: '另有一个 qq_wait_for_messages 正在进行，本次已并入并直接返回它的结果；不要立刻重试。' });
        } else {
          sendJson(shared ?? { ok: false, error: '另一个等待没有返回结果，请重新调用' }, shared ? 200 : 500);
        }
      } catch (error) {
        sendJson({ ok: false, error: `等待失败：${error?.message ?? error}` }, 500);
      }
      return;
    }
    const leaseStamp = Date.now();
    activeWaits.set(leaseKey, leaseStamp);
    let resolveShared = null;
    let sharedSettled = false;
    const sharedPromise = new Promise((resolve) => { resolveShared = resolve; });
    pendingWaits.set(leaseKey, {
      promise: sharedPromise,
      startedAt: leaseStamp,
      resolve: (payload) => { try { resolveShared?.(payload); } catch { /* ignore */ } }
    });
    const settleShared = (payload) => {
      if (sharedSettled) return;
      sharedSettled = true;
      if (pendingWaits.get(leaseKey)?.startedAt === leaseStamp) pendingWaits.delete(leaseKey);
      try { resolveShared?.(payload); } catch { /* 并入方已断开，忽略 */ }
    };
    // 只由「自己那一份租约」负责删除：超时接管后，旧等待结束时不能把新租约删掉。
    //
    // 顺带把「客户端提前断开」单独记一笔：MCP 客户端（mcp-snowluma-safe.js 的
    // agentApiLongPoll）有自己的看门狗，预算到点就本地抛 `等待超时（Ns）` 并掐断连接。
    // 那条错误只存在于模型侧，桥接日志里原来一点痕迹都没有 —— 出问题根本查不下去。
    // 正常返回时这行会先被下面的 finishWait() 调用删掉租约（lease 不匹配），所以只有
    // 「请求挂到客户端放弃」这一种情况才会落到这里。
    const releaseWait = () => {
      if (activeWaits.get(leaseKey) === leaseStamp) activeWaits.delete(leaseKey);
    };
    let aborted = false;
    const onResponseClose = () => {
      aborted = !res.writableEnded;
      if (activeWaits.get(leaseKey) !== leaseStamp) return;
      releaseWait();
      if (!aborted) {
        settleShared({ ok: false, error: '等待未完成，请重新调用 qq_wait_for_messages' });
        return;
      }
      const waitedMs = Date.now() - leaseStamp;
      let wp = '';
      try { wp = `（客户端预算 timeoutMs=${Math.round(Number(body.timeoutMs) || 0)}ms quietMs=${Math.round(Number(body.quietMs) || 0)}ms purpose=${String(body.purpose || 'messages')}）`; } catch { /* body 尚未解析 */ }
      log(`[wait] 客户端提前断开（未收到响应）：${key} 已等 ${Math.round(waitedMs / 1000)}s${wp}`);
      // 并把"已并入的等待"放掉，否则并入方会一直挂在这儿（比 429 更糟）。
      settleShared({ ok: false, error: '前一次等待被发起方中断（连接断开），请重新调用 qq_wait_for_messages' });
    };
    // 请求体正常读完也会触发 req.close；应跟踪响应是否在完成前关闭。
    res.once('close', onResponseClose);
    const { quietMs, suggestedQuietMs } = waitQuietV2(st, body.quietMs, groupWait ? GROUP_WAIT_BATCH_MS : Infinity);
    cancelPendingWakeV2(st);
    cancelReplyCheckV2(key); // AI 正在主动等待，取消回复检查定时器避免重复唤醒
    // A reply wait must also include messages received while the model
    // was reading/thinking after its snapshot, before this HTTP request.
    const requestSeq = st.lastUnreadSeq || 0;
    // 【2026-11-14 六次修·她死等却漏消息】基线原来是 lastUnreadSeq（收到的最大序号），
    // 于是「已到达但从没展示给她看」的消息被当成"已经给过她了"，等多久都等不到：
    // 实测 15:22:35 开始等，seq34/35 早在 15:22:31 就到了，结果满 180 秒返回 arrived=false，
    // 那两条还被丢进补看退避 1 分钟。现在基线改用 readThroughSeqV2 = 真正交给模型看过的水位，
    // 未展示的消息一律算新消息，一进等待就交给她。
    const shownSeq = readThroughSeqV2(st);
    const baseline = Math.min(requestSeq, Number.isFinite(shownSeq) ? shownSeq : requestSeq);
    // 2026-11-22：等待开始时记下收到水位——之后只要有人说话（水位上涨）就算"到达"，
    // 不再依赖 modelSeenSeqs（那会把快照已投递的新消息过滤掉，导致硬等 180s）。
    const waitStartSeq = st.lastUnreadSeq || 0;
    const pendingMessages = () => [...new Map([
      // unreadMessagesV2 同时包含本轮未读和等待补读的消息，两者共用 getUnread 开关。
      ...(v2ToolEnabled('getUnread') ? unreadMessagesV2(st) : []),
      ...(v2ToolEnabled('getRecent') ? st.recentMessages : [])
    ].filter((m) => m && !m.isSelf && m.seq > baseline && !st.modelSeenSeqs?.has(m.seq))
      .map((m) => [m.seq, m])).values()];
    const start = Date.now();
    const deadline = start + timeoutMs;
    const incomingAt = () => {
      const value = Number(st.lastIncomingAt);
      return Number.isFinite(value) && value > 0 ? Math.min(value, Date.now()) : start;
    };
    let arrived = false;
    let lastNewAt = 0;
    const initialCount = replyWait ? 0 : pendingMessages().length;
    if (initialCount) log(`[等待] ${key} 开始时还有 ${initialCount} 条未展示消息（已看到 ${baseline}，已收到 ${requestSeq}）`);
    if (!replyWait && initialCount >= minNew) {
      arrived = true;
      lastNewAt = groupWait ? incomingAt() : start;
    } else if (replyWait) {
      while (!aborted && waitAuthorized()) {
        const remaining = Math.min(deadline, incomingAt() + quietMs) - Date.now();
        if (remaining <= 0) break;
        await sleep(Math.min(100, remaining));
      }
      lastNewAt = incomingAt();
    } else if (groupWait) {
      // 目标条数只用于合批。只要有实际可交付的消息，最多合批 4 秒，群一直有人说也会返回。
      let observedSeq = waitStartSeq;
      let count = initialCount;
      let firstAvailableAt = initialCount ? incomingAt() : 0;
      lastNewAt = firstAvailableAt;
      while (!aborted && waitAuthorized()) {
        const seq = st.lastUnreadSeq || 0;
        if (seq !== observedSeq) {
          observedSeq = seq;
          count = pendingMessages().length;
          if (count > 0) {
            lastNewAt = incomingAt();
            firstAvailableAt ||= lastNewAt;
          }
        }
        // quietMs=0 且仍未凑够时留一点时间接收紧随其后的分条。
        const batchQuietMs = count >= minNew ? quietMs : Math.max(500, quietMs);
        const batchEnd = firstAvailableAt ? Math.min(firstAvailableAt + GROUP_WAIT_BATCH_MS, lastNewAt + batchQuietMs) : Infinity;
        const remaining = Math.min(deadline, batchEnd) - Date.now();
        if (remaining <= 0) break;
        await sleep(Math.min(100, remaining));
      }
    } else while (Date.now() - start < timeoutMs && !aborted) {
      let nowSeq = st.lastUnreadSeq || 0;
      if (nowSeq > waitStartSeq && nowSeq - baseline >= minNew) {
        arrived = true;
        lastNewAt = Date.now();
        // 【修·活跃群干等 2026-11-20】原来等到新消息后还死等 quietMs（最长到 timeoutMs+maxQuietMs=305s），
        // 群一活跃永远凑不满静默，她就卡满 5 分钟、看不到新消息。现在最多再收一撮：
        // 最后一条之后 4 秒内无新消息，或距首次到达满 10 秒，就立即返回，让她及时看/接话。
        const arrivedAt = Date.now();
        const gatherQuiet = Math.min(quietMs, 4000);
        while (Date.now() - lastNewAt < gatherQuiet && Date.now() - arrivedAt < 10000 && !aborted) {
          if ((st.lastUnreadSeq || 0) > nowSeq) {
            nowSeq = st.lastUnreadSeq || 0;
            lastNewAt = Date.now();
          }
          await sleep(150);
        }
        break;
      }
      await sleep(Math.max(1, Math.min(300, timeoutMs - (Date.now() - start))));
    }
    if (aborted || res.destroyed) return;
    const waitedMs = Date.now() - start;
    if (!waitAuthorized()) {
      settleShared({ ...resetPayload, waitInvalidated: true });
      releaseWait();
      sendJson(resetPayload, 403);
      return;
    }
    // 【2026-11-22 边界补判】消息可能在循环最后一次 sleep 与这里之间入库：
    // 只要水位比等待开始时高，就补判"到达"，避免踩边界被判干等。
    if (!arrived && !replyWait && !groupWait && (st.lastUnreadSeq || 0) > waitStartSeq) {
      arrived = true;
      lastNewAt = Date.now();
    }
    const fullPending = pendingMessages().sort((a, b) => a.seq - b.seq);
    if (replyWait || groupWait) arrived = fullPending.length > 0;
    else if (!arrived) arrived = fullPending.length >= minNew;
    if (arrived && !lastNewAt) lastNewAt = Number(st.lastIncomingAt) || Date.now();
    const preSleepWaitMs = preSleepObservationMs();
    // 这次等待「算不算沉睡前观察」：闸门只认单次 timeoutMs ≥ 观察窗口的调用。
    // 实测踩过：模型用 timeoutMs=90000 等了 90 秒，以为完成了观察，结果闸门不认，
    // 只能再补一次 180 秒 —— 白花一轮。所以要在返回里把这件事说破，而不是让它自己悟。
    const preSleepCountsAsObservation = !replyWait && timeoutMs >= preSleepWaitMs;
    const quiet = (replyWait || (arrived && quietMs > 0)) && (Date.now() - lastNewAt >= quietMs);
    // 单次等待预算达到当前观察窗口，才算一次沉睡前观察尝试。
    // 只有这种尝试里等到新消息，才会把“已观察并看到新消息”标记下来，允许 AI 看过新消息后直接决定不参与并沉睡。
    const preSleepAttempt = !replyWait && timeoutMs >= preSleepWaitMs;
    // 只有“没等到新消息且总时长达到观察窗口”或“最后一条新消息之后安静满了观察窗口”才算满足沉睡前等待；
    // 不能因为总时长到了但最后一条消息才刚过 10 秒就误判满足。
    const preSleepSatisfiedNow = !replyWait && waitedMs >= preSleepWaitMs && (!arrived
      ? !groupWait || (st.lastUnreadSeq || 0) === waitStartSeq
      : quiet && (Date.now() - lastNewAt) >= preSleepWaitMs);
    if (preSleepSatisfiedNow) {
      st.preSleepWaitSatisfiedAt = Date.now();
      log(`[等待] ${key} 她自己等满观察窗口 ${Math.round(waitedMs / 1000)}s，收尾闸门对她放行`);
      st.preSleepWaitObservedAt = 0;
      st.preSleepWaitAccumMs = 0;
    } else if (!replyWait && !arrived) {
      // 短等待不累计：必须单次等满观察窗口（或实际安静时间已足够时由 preSleepWaitBlockedV2 放行）
      st.preSleepWaitAccumMs = 0;
    } else if (!replyWait) {
      // 等待期间有新消息：
      // - 如果这是一次够长的沉睡前观察尝试，则标记“已观察”，AI 看过 newMessages 后可自行决定是否参与；
      // - 否则只清空累计，不算完成沉睡前观察。
      if (preSleepAttempt) {
        st.preSleepWaitObservedAt = Date.now();
      }
      st.preSleepWaitAccumMs = 0;
    }
    if (!replyWait) saveSocialV2State();
    const preSleepBlocked = preSleepWaitBlockedV2(st);
    const preSleepRemainingMs = preSleepBlocked ? preSleepWaitMs : 0;
    // 有上限：一次倒 30 条旧账会把上下文挤爆。**必须从最老的开始取**（连续，
    // 水位才推得动）；被截断时 partial=true，提示模型用 unread 工具续读。
    const waitCap = Math.min(100, Math.max(12, Number(cfg.socialV2?.context?.unreadLimit) || 30));
    const pending = fullPending.length > waitCap ? fullPending.slice(0, waitCap) : fullPending;
    const pendingTruncated = fullPending.length > pending.length;
    const newMessages = arrived ? pending : [];
    const readThroughSeq = req.headers['x-agent-token'] ? noteModelMessagesV2(st, newMessages) : readThroughSeqV2(st);
    const lastNew = newMessages.length ? newMessages[newMessages.length - 1]
      : replyWait ? [...st.recentMessages].reverse().find((m) => m && !m.isSelf) : null;
    const lastMessageUnfinished = lastNew ? looksLikeUnfinished(String(lastNew.tail || lastNew.plain || lastNew.text || '')) : false;
    const waitPayload = {
      ok: true,
      key,
      purpose: replyWait ? 'reply' : 'messages',
      arrived,
      quiet,
      quietMs,
      suggestedQuietMs,
      speakerLikelyDone: quiet,
      lastMessageUnfinished,
      timeout: replyWait ? !quiet : !arrived || (quietMs > 0 && !quiet && Date.now() - start >= timeoutMs),
      waitedMs,
      preSleepWaitSatisfied: preSleepSatisfiedNow,
      preSleepWaitObserved: !replyWait && !!st.preSleepWaitObservedAt,
      // 补发被上限截断时告诉模型「还有更老的没给」，它才知道要用 unread(afterSeq=readThroughSeq) 续读。
      ...(pendingTruncated ? { partial: true } : {}),
      // A reply check has no sleep countdown; showing one here suggests
      // the model should complete sleep observation before its first reply.
      ...(!replyWait ? { preSleepWaitMs, preSleepWaitRemainingMs: preSleepRemainingMs } : {}),
      // ── 直接说「现在能不能收尾、该怎么收」 ────────────────────────────
      //
      // 为什么不能只给 preSleepWaitRemainingMs 让模型自己解读：实测它会用一次
      // timeoutMs=90000 的等待去凑 180 秒的观察窗口（闸门根本不认），然后再补一次 180 秒，
      // 白花一轮。这里把闸门的判断结果和**该发的参数**直接写给它，
      // 并且**只在闸门真的放行时**才说「可以收尾」——绝不诱导它提前设置潜水
      // （那会被桥接 400 拒绝，反而更慢）。
      ...(!replyWait ? {
        canSleepNow: !preSleepBlocked,
        countsAsObservation: preSleepCountsAsObservation,
        hint: preSleepBlocked
          // 【2026-11-14 修·矛盾话】这里原来在劝阻长等待，与闸门真实判据
          // （只认单次 timeoutMs ≥ preSleepWaitMs）直接冲突：她 318 次等待全用 150000/180000，
          // 观察位从未成立，于是 mark_read / set_wake_config 反复被 400 挡回（台账 92 次）。
          ? `还不够收尾：群里还需安静约 ${Math.ceil(preSleepRemainingMs / 1000)} 秒。先调 qq_wait_for_messages(purpose="messages", timeoutMs=${preSleepWaitMs}) 等一轮——等到人就来接话，等满 ${Math.round(preSleepWaitMs / 1000)} 秒都没人说话再回来 qq_mark_read / qq_set_wake_config。`
          : '现在可以直接收尾：qq_mark_read(throughSeq=已读水位) 或 qq_set_wake_config(throughSeq=已读水位, config=…)。不用再等一轮。',
        // 【2026-11-14 新增】把「本次等待算不算沉睡前观察」当场说破，别让她自己悟。
        observationHint: preSleepCountsAsObservation
          ? (preSleepSatisfiedNow
            ? `本次 ${Math.round(timeoutMs)}ms 已达到沉睡前观察，可以收尾。`
            : '本次已计入沉睡前观察，但期间来了新消息：看过 newMessages 后可自行决定收不收尾；若你参与了回复，下次收尾前要重新观察。')
          : `本次 ${Math.round(timeoutMs)}ms 不计入沉睡前观察（桥接只认单次 ≥ ${preSleepWaitMs}ms 的 purpose="messages" 等待）。再等一轮：qq_wait_for_messages(purpose="messages", timeoutMs=${preSleepWaitMs})，等到人就来接话，等满就能收尾；被挡回来别硬设潜水。`
      } : {}),
      newMessages,
      ...(groupWait && (newMessages.length || lastNew?.isOwner)
        ? { replyStyle: GROUP_REPLY_TONE_V2 } : {}),
      readThroughSeq,
      unreadCount: unreadCountV2(st)
    };
    // 正常收尾必须：先交付结果给「并入方」，再清租约，最后才发响应。
    // 顺序反了会让并入方拿到 finishWait 里的"已中断"错误（那只是断开路径的兜底）。
    settleShared(waitPayload);
    releaseWait();
    log(`[wait] ${key} 结束 purpose=${replyWait ? 'reply' : 'messages'} 用时 ${Math.round((Date.now() - leaseStamp) / 1000)}s arrived=${arrived} quiet=${quiet} 可收尾=${preSleepSatisfiedNow} seen=${baseline} latest=${st.lastUnreadSeq || 0} start=${waitStartSeq} unread=${(st.unread || []).length} pending=${(st.pendingCatchup || []).length} recent=${(st.recentMessages || []).length}`);
    sendJson(waitPayload);
  });

  on('POST', '/api/socialV2/check-send', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const tool = String(body.tool ?? '').trim();
    const token = String(body.token ?? '').trim();
    if (!key || !tool || !token) {
      sendJson({ ok: false, error: 'key/tool/token 不能为空' }, 400);
      return;
    }
    if (!agentTokenOk(key, token)) {
      sendJson({ ok: false, error: 'agent token 无效' }, 403);
      return;
    }
    if (!v2SessionAllowed(key)) {
      sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
      return;
    }
    const flagMap = { sendGroup: 'sendGroup', sendPrivate: 'sendPrivate', reply: 'reply' };
    const flag = flagMap[tool];
    if (!flag) {
      sendJson({ ok: false, error: 'tool 必须是 sendGroup/sendPrivate/reply' }, 400);
      return;
    }
    if (!v2ToolEnabled(flag)) {
      sendJson({ ok: false, error: `工具未启用：qq_${tool === 'sendGroup' ? 'send_group_message' : tool === 'sendPrivate' ? 'send_private_message' : 'reply'}` }, 403);
      return;
    }
    sendJson({ ok: true, key, tool });
  });
}
