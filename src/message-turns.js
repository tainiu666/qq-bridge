import { reconcileReplies } from './context-replies.js';
import { drawResultFields } from './draw-stats.js';
import { reasonKindOf } from './dsh-turn-collector.js';

export function corruptStoredSession(error) {
  const message = String(error?.message ?? error ?? '');
  const match = /stored session "(qqb-[gp]-\d+(?:-[a-f0-9]{32})?)" is corrupt: session "\1": stored log is corrupt:/i.exec(message);
  if (!match || (error?.details?.sessionId && error.details.sessionId !== match[1])) return '';
  return match[1];
}

/** turn/end 的 reason 可能缺失或畸形：与快照重放共用 reasonKindOf，兼容字符串 completed，其余归 unknown。 */
function turnEndReasonKind(reason) {
  return reasonKindOf(reason);
}

export function createMessageTurns(deps) {
  const {
    isSendToolName, pendingSendToolCalls, toolSendBlocksFallback, sendToolSucceededSessions,
    deliveryCursors, saveDeliveryCursors, markTurnStarted, collectors, createTurnCollector,
    ensureDefaultVoiceV2, v2TurnStartAt, restoredTurnSessions = new Set(), turnLeaseNoted, handleSessionSnapshot, runWithDeliveryLock, log,
    recordSessionUsage, reverse, learnerSessions, learnerCollectors, learnerWaiters, clearTimeout, api,
    modelAppliedSessions, isCurrentSession, replyOrigins, v2LastTurnEndAt, sanitizeToolArgs, appendToolLog,
    toolCallNames, canReplyToQQ, getSocialV2State, cfg, defaultWakeConfigV2, saveSocialV2State, social,
    SILENT_TURN_TIMEOUT_MS, pendingWakeKeys, disarmPendingWakeLease, wakeConfigUpdatedKeys,
    markReadCalledKeys, ensureWakeableV2, wakeConfigMissCount, armPendingWakeLease, deliverPrompt,
    buildWakeReminderPromptV2, scopeOwnerForSession, configWakeConfigForV2, pickWakeTriggersV2, mdToPlain,
    socialState, appendActivity, isSilentMarker, SILENT_MARKER, hasKnownTokenFragment, shouldAuditKey,
    SENSITIVE_RE, sendToQQ, isSocialEnabled, shouldBlockSilentReply, planSocialTimeline, sendBurstToQQ,
    fallbackReplyTextV2, sendFallbackReplyV2, wakeReasonSeq, parseStickerMarkers,
    scheduleTransientTurnRetry, reportTurnFailure, markTurnDelivered, autoAckDisplayedV2, markTurnForRetry,
    replayPendingWakeReasonsV2, scheduleCatchupWakeV2, cancelPendingEntry, registerPending,
    retireSessionOne,
  } = deps;

  function trackSendToolEvent(sessionId, event) {
    if (event.type === 'tool/call' && isSendToolName(event.data?.name) && event.data.callId != null) {
      const pending = pendingSendToolCalls.get(sessionId) ?? new Set();
      pending.add(String(event.data.callId));
      pendingSendToolCalls.set(sessionId, pending);
      return true;
    }
    if (event.type !== 'tool/result') return;
    const message = event.data?.message;
    const pending = pendingSendToolCalls.get(sessionId);
    if (!pending?.delete(String(message?.source?.callId))) return;
    if (!pending.size) pendingSendToolCalls.delete(sessionId);
    if (toolSendBlocksFallback(message)) sendToolSucceededSessions.add(sessionId);
    return true;
  }

  function saveTurnSendState(sessionId) {
    const cursor = deliveryCursors.get(sessionId);
    if (!cursor?.inflightTurn) return;
    const sent = sendToolSucceededSessions.has(sessionId);
    const pending = [...(pendingSendToolCalls.get(sessionId) ?? [])];
    if (Boolean(cursor.sentByTool) === sent && pending.length === (cursor.pendingSends?.length ?? 0)
        && pending.every((id, index) => id === cursor.pendingSends[index])) return;
    cursor.sentByTool = sent;
    cursor.pendingSends = pending;
    saveDeliveryCursors();
  }

  function trackTurnEvent(sessionId, event) {
    if (event?.type === 'turn/start') markTurnStarted(sessionId, event.data?.turn, event.seq);
    let collector = collectors.get(sessionId);
    if (!collector && event?.type === 'turn/start') {
      collector = createTurnCollector();
      collectors.set(sessionId, collector);
    }
    const ended = collector ? collector.push(event) : null;
    if (ended) {
      // 学完别人/唱完歌必须切回默认嗓：每轮收尾归位一次（无漂移时是纯比较，不写盘）
      try { ensureDefaultVoiceV2(); } catch { /* 归位失败不许影响收尾 */ }
      // 回合正常收尾：collector 立刻释放。v2TurnStartAt 留给调用方（无行动判定要用它），
      // 调用方在 `if (ended)` 分支里用完再删。
      if (!collector?.size?.()) collectors.delete(sessionId);
    } else if (event?.type === 'turn/end' && (!collector || collector.size?.() === 0)) {
      collectors.delete(sessionId);
      restoredTurnSessions.delete(sessionId);
      v2TurnStartAt.delete(sessionId);
      turnLeaseNoted.delete(sessionId);
    }
    return { collector, ended };
  }

  function dispatchDshFrame(envelope) {
    const frame = envelope?.payload;
    if (!frame) return Promise.resolve();
    const sessionId = frame.sessionId ?? '';
    if (frame.type === 'session/snapshot') return handleSessionSnapshot(sessionId, frame.snapshot);
    return runWithDeliveryLock(sessionId, () => handleDshFrame(envelope))
      .catch(error => log('DSH 事件处理失败', sessionId, error?.message ?? error));
  }

  async function handleDshFrame(envelope) {
    const frame = envelope.payload;
    if (frame.type === 'session/event') {
      // Token 记账放在最前面：无论会话是否仍属当前模式/是否学习会话，
      // 花掉的钱都是真的，都必须入账（归属由 resolveKey 决定）。
      recordSessionUsage(frame.sessionId, frame.event);
      const key = reverse.get(frame.sessionId);
      if (!key) {
        // 黑话学习会话：只收集 turn，不发送 QQ，并唤醒等待中的学习任务。
        if (learnerSessions.has(frame.sessionId)) {
          // 与主 collector 同样的道理（issue #26 的补充）：**只有 turn/start 才建** collector。
          // 迟到事件（session/end-seed、session/title、model/selection…）不会有 turn/end，
          // 若在这里顺手建一个，它会永远留在 learnerCollectors 里并吞掉后续 turn 事件，
          // 等待者要么拿不到结果、要么拿到错位的文本。
          let learnerCollector = learnerCollectors.get(frame.sessionId) ?? null;
          if (!learnerCollector && frame.event.type === 'turn/start') {
            learnerCollector = createTurnCollector();
            learnerCollectors.set(frame.sessionId, learnerCollector);
          }
          const learnerEnded = learnerCollector ? learnerCollector.push(frame.event) : null;
          if (learnerEnded) {
            learnerCollectors.delete(frame.sessionId);
            const waiters = learnerWaiters.get(frame.sessionId) ?? [];
            const waiter = waiters.shift();
            if (waiters.length === 0) learnerWaiters.delete(frame.sessionId);
            if (waiter) {
              clearTimeout(waiter.timer);
              const learnerKind = turnEndReasonKind(learnerEnded.reason);
              if (learnerKind === 'completed' && learnerEnded.text.trim()) {
                waiter.resolve(learnerEnded.text);
              } else {
                waiter.reject(new Error(`学习会话 turn 未正常完成：${learnerKind}`));
              }
            }
            // 旧学习会话 turn 结束后从集合移除，避免残留
            if (frame.sessionId !== deps.slangLearnerSessionId) {
              learnerSessions.delete(frame.sessionId);
              api.events.forget?.(frame.sessionId);
              modelAppliedSessions.delete(frame.sessionId);
            }
          }
        }
        return;
      }
      if (!isCurrentSession(key, frame.sessionId)) return;
      if (frame.event?.type === 'compaction/end') deps.invalidateRoleAfterCompaction?.(key);
      if (trackSendToolEvent(frame.sessionId, frame.event)) saveTurnSendState(frame.sessionId);
      const endedTurn = replyOrigins.observe(frame.sessionId, frame.event);
      const endedOrigin = endedTurn?.origin;
      if (frame.event.type === 'turn/end') v2LastTurnEndAt.set(key, Date.now());
      // 只有“发送成功”才跳过自动转发；如果工具调用失败，仍允许 AI 的文本正常发出。
      if (frame.event.type === 'turn/start') {
        sendToolSucceededSessions.delete(frame.sessionId);
        pendingSendToolCalls.delete(frame.sessionId);
        restoredTurnSessions.delete(frame.sessionId);
        v2TurnStartAt.set(frame.sessionId, Date.now());
        turnLeaseNoted.delete(frame.sessionId);

      }
      if (frame.event.type === 'tool/call') {
        const toolName = String(frame.event.data?.name ?? '');
        const callId = frame.event.data?.callId;
        const args = sanitizeToolArgs(frame.event.data?.arguments ?? frame.event.data?.input ?? frame.event.data);
        appendToolLog({ type: 'call', time: new Date().toISOString(), key, sessionId: frame.sessionId, tool: toolName, args });
        if (callId != null) {
          let nameMap = toolCallNames.get(frame.sessionId);
          if (!nameMap) {
            nameMap = new Map();
            toolCallNames.set(frame.sessionId, nameMap);
          }
          // 【2026-11-18 修·P2】条目只在 tool/result 分支被删：工具报错 / 被中止 / 回合被杀时
          // 永远等不到 result，callId 就一个个烂在这张表里。加个上限，丢最旧的。
          if (nameMap.size >= 200) {
            const oldest = nameMap.keys().next();
            if (!oldest.done) nameMap.delete(oldest.value);
          }
          nameMap.set(String(callId), { name: toolName, started: Date.now() });
        }
      }
      if (frame.event.type === 'tool/result') {
        const callId = frame.event.data?.message?.source?.callId;
        const call = callId != null ? toolCallNames.get(frame.sessionId)?.get(String(callId)) : null;
        const toolName = typeof call === 'string' ? call : call?.name ?? '';
        const resultBlock = frame.event.data?.message?.content?.[0];
        const resultError = frame.event.data?.message?.isError === true || resultBlock?.isError === true;
        // 不能用 String()：resultBlock.error 常常是 {code, message} 对象，
        // String(对象) 会变成 "[object Object]"，真错因被彻底吞掉
        // （2026-10-28 审计：tool-calls.jsonl 里 8 条 qq_wait_for_messages 的
        //  "Error: [object Object]" 全部由此产生，排查时等于零信息）。
        const rawResultError = resultBlock?.text ?? resultBlock?.error ?? frame.event.data?.message?.error ?? '';
        const errorText = resultError
          ? (typeof rawResultError === 'string'
            ? rawResultError
            : (rawResultError?.message ?? rawResultError?.code ?? (() => {
              try { return JSON.stringify(rawResultError); } catch { return String(rawResultError); }
            })()))
          : '';
        appendToolLog({
          type: 'result',
          time: new Date().toISOString(),
          key,
          sessionId: frame.sessionId,
          tool: toolName,
          ...drawResultFields(toolName, rawResultError, call?.started ? Date.now() - call.started : undefined),
          ok: !resultError,
          error: errorText ? sanitizeToolArgs(errorText) : null
        });
        if (callId != null) {
          toolCallNames.get(frame.sessionId)?.delete(String(callId));
        }
      }
      // collector 生命周期见 trackTurnEvent()：只为 turn/start 建、空壳 turn/end 即清。
      const { ended } = trackTurnEvent(frame.sessionId, frame.event);
      if (ended) {
        let finishWake = false;
        let delivered = true;
        let unconfirmed = false;
        let skipRetry = false;
        const endedKind = turnEndReasonKind(ended.reason);
        try {
          // reserved2 无行动兜底：普通唤醒回合若既没发消息、也没 mark_read / set_wake_config，
          // 则累计 noActionCount；达到阈值后自动重置 WakeConfig，避免 AI 卡死。
          const isSilentTurn = endedOrigin?.silent === true;
          if (deps.currentMode === 'reserved2' && key && canReplyToQQ(endedOrigin)) {
            const st = getSocialV2State(key);
            const turnStart = v2TurnStartAt.get(frame.sessionId) ?? 0;
            const sendToolHit = sendToolSucceededSessions.has(frame.sessionId);
            // turn/start 丢了（重连后由快照补发的回合）就无从判断「这一轮有没有行动」：
            // 此时记 miss 会冤枉 AI，连续 3 次就把 AI 自己设的唤醒配置重置成默认值。
            if ((!restoredTurnSessions.has(frame.sessionId) && turnStart > 0) || sendToolHit) {
              const actionTaken = sendToolHit || (turnStart > 0 && st.lastActionAt >= turnStart);
              if (actionTaken) {
                st.wakeConfig.noActionCount = 0;
              } else {
                st.wakeConfig.noActionCount = (st.wakeConfig.noActionCount || 0) + 1;
                const limit = Number(cfg.socialV2?.wake?.noActionLimit) || 3;
                if (st.wakeConfig.noActionCount >= limit) {
                  log(`[reserved2] ${key} 连续 ${st.wakeConfig.noActionCount} 次唤醒无行动，重置唤醒配置`);
                  st.wakeConfig = defaultWakeConfigV2();
                  st.wakeConfig.noActionCount = 0;
                }
              }
              saveSocialV2State();
            } else {
              log(`[reserved2] ${key} 回合结束但缺少 turn/start（重连补发），跳过无行动计数`);
            }
          }
          if ((collectors.get(frame.sessionId)?.size?.() ?? 0) === 0) {
            v2TurnStartAt.delete(frame.sessionId);
            collectors.delete(frame.sessionId);
            turnLeaseNoted.delete(frame.sessionId);
            restoredTurnSessions.delete(frame.sessionId);
          }
          const sendToolSucceeded = sendToolSucceededSessions.has(frame.sessionId);
          sendToolSucceededSessions.delete(frame.sessionId);
          pendingSendToolCalls.delete(frame.sessionId);
          toolCallNames.delete(frame.sessionId);
          // 标记本次 turn 是否为“活跃超时退场”发言（用于准确回到观望，避免把旧回复误判为退场）
          const isFarewell = endedOrigin?.farewell === true;
          if (isFarewell) social.exitingSessions.delete(frame.sessionId);
          // 摘要投喂触发的 turn：回复静默（不发送到 QQ）。
          // 用 FIFO 时间戳队列 + 超时回收，避免计数残留吞掉后续正常回复。
          const silentQueue = social.silentTurns.get(frame.sessionId) ?? [];
          const silentNow = Date.now();
          while (silentQueue.length && silentNow - silentQueue[0].ts > SILENT_TURN_TIMEOUT_MS) silentQueue.shift();
          if (isSilentTurn) {
            silentQueue.shift();
            if (silentQueue.length > 0) social.silentTurns.set(frame.sessionId, silentQueue);
            else social.silentTurns.delete(frame.sessionId);
            log(`摘要投喂 turn 结束，静默 (${key})`);
            return;
          }
          // reserved2 防遗忘：每次唤醒回合结束时，若 AI 没有调用 qq_set_wake_config 设置下一次唤醒条件，
          // 则发送提醒；连续未设置达到上限后重置为默认唤醒配置。静默/后台提醒回合已在上方 continue，不触发。
          // 【2026-11-17 修·在途标记泄漏】原来要求这一轮必须带 wakeReason/wakeFollowup 才清理，
          // 一旦那轮原因丢了（桌面插话混轮 / 会话映射重置 / origin 丢失），标记就删不掉，
          // 该会话会被当成「还有一轮没结束」，新消息在 30 分钟租约到期前都不再投递。
          // 回合结束就是结束：只要有在途标记就清掉，不再看原因。
          if (pendingWakeKeys.has(key)) {
            pendingWakeKeys.delete(key);
            disarmPendingWakeLease(key);
            finishWake = true;
            if (wakeConfigUpdatedKeys.has(key) || markReadCalledKeys.has(key)) {
              ensureWakeableV2(getSocialV2State(key), { key });
              wakeConfigUpdatedKeys.delete(key);
              markReadCalledKeys.delete(key);
              wakeConfigMissCount.delete(key);
            } else {
              const currentMiss = (wakeConfigMissCount.get(key) ?? 0) + 1;
              const maxReminders = Number(cfg.socialV2?.wake?.maxWakeConfigReminders) || 1;
              if (currentMiss < maxReminders) {
                wakeConfigMissCount.set(key, currentMiss);
                pendingWakeKeys.add(key);
                armPendingWakeLease(key);
                deliverPrompt(key, buildWakeReminderPromptV2(key, scopeOwnerForSession(key, frame.sessionId)), { skipSlang: true, wakeFollowup: true }).then((result) => {
                  if (result && result.ok === false) {
                    pendingWakeKeys.delete(key);
                    disarmPendingWakeLease(key);
                  }
                }).catch((error) => {
                  pendingWakeKeys.delete(key);
                  disarmPendingWakeLease(key);
                  log(`[reserved2] ${key} 唤醒提醒投递失败: ${error?.message ?? error}`);
                });
                log(`[reserved2] ${key} 未设置唤醒条件，发送提醒 (${currentMiss}/${maxReminders})`);
              } else {
                const st = getSocialV2State(key);
                // 【2026-11-13 修】这是「连续 N 次唤醒都没设置唤醒条件」的兜底重置。
                // 原实现直接塞 defaultWakeConfigV2()，会把主人/控制台显式设过的东西
                // （盯人的 speakerIds、有限潜水的 sleepUntil、概率）一起抹掉——
                // 今天 10:26~10:58 就被重置了 8 次，设置白做。
                // 现在以 config.json 里那份为准；只有 config 里没这条会话才回落到默认值。
                const cfgWakeReset = configWakeConfigForV2(cfg, key);
                const fallbackReset = defaultWakeConfigV2();
                const keepReset = st.wakeConfig ?? {};
                st.wakeConfig = cfgWakeReset
                  ? {
                      ...fallbackReset,
                      ...cfgWakeReset,
                      triggers: pickWakeTriggersV2({ ...(fallbackReset.triggers ?? {}), ...(cfgWakeReset.triggers ?? {}) }, fallbackReset.triggers),
                      lastWakeAt: keepReset.lastWakeAt || 0,
                      wakeCount: keepReset.wakeCount || 0,
                      noActionCount: 0,
                      confirmedAt: Date.now(),
                      confirmedBy: 'config'
                    }
                  : fallbackReset;
                saveSocialV2State();
                wakeConfigMissCount.delete(key);
                log(`[reserved2] ${key} 连续未设置唤醒条件，已重置为${cfgWakeReset ? ' config.json 里的配置（保留盯人/潜水设置）' : '默认唤醒配置'}`);
              }
            }
          }
          if (endedKind === 'completed' && ended.text.trim()) {
            const plain = mdToPlain(ended.text);
            // 纯 Markdown/空白输出按“无文本”处理，避免后续 planSocialTimeline 拿空串崩溃。
            if (!plain.trim()) {
              log(`agent 回复为空（仅格式/空白）(${key})`);
              if (isFarewell) {
                const st = socialState(key);
                if (st.phase === 'exiting') {
                  st.phase = 'idle';
                  st.activeDeadlineAt = 0;
                  st.activeExitAt = 0;
                  log(`社交模式：${key} 空退场回合，回到观望`);
                }
              }
              return;
            }
            if (!canReplyToQQ(endedOrigin)) {
              // 分类留痕：原来只有一句话，分不清「桌面手打」和「重启后来源丢了」。
              const lostReason = endedOrigin?.silent
                ? '静默轮'
                : endedTurn?.recovered
                  ? '来源恢复后仍判否'
                  : endedTurn
                    ? '桌面手打'
                    : '来源丢失';
              log(`[会话内对话] ${key} 本轮未确认由 QQ 桥接触发（${lostReason}），正文留在 DSH`);
              if (lostReason === '来源丢失') {
                appendActivity(`${key} 正文未能发 QQ：回合来源丢失（重启/重连后未认回），仅留在 DSH`);
              }
              return;
            }
            // 社交模式静默标记：AI 主动选择“潜水/不接话”，不发送到 QQ
            if (isSilentMarker(plain)) {
              log(`社交模式：AI 选择静默（${SILENT_MARKER}）(${key})`);
              if (isFarewell) {
                const st = socialState(key);
                if (st.phase === 'exiting') {
                  st.phase = 'idle';
                  st.activeDeadlineAt = 0;
                  st.activeExitAt = 0;
                  log(`社交模式：${key} 退场选择静默，回到观望`);
                }
              }
              return;
            }
            // 部分投递和未确认回执也要阻止整段自动转发。
            if (sendToolSucceeded) {
              log(`已有工具投递记录，跳过自动转发 (${key})`);
              if (isFarewell) {
                const st = socialState(key);
                if (st.phase === 'exiting') {
                  st.phase = 'idle';
                  st.activeDeadlineAt = 0;
                  st.activeExitAt = 0;
                  log(`社交模式：${key} 工具发送后退场完成，回到观望`);
                }
              }
              return;
            }
            // 审计（对完整文本执行，避免截断漏判；这里只判断，不发送，避免双重发送）
            const hasKnownToken = hasKnownTokenFragment(plain);
            if (shouldAuditKey(key) && (SENSITIVE_RE.test(plain) || hasKnownToken)) {
              log(`⚠️ 回复被安全策略拦截 (${key})，疑似包含敏感信息${hasKnownToken ? '（含会话令牌）' : ''}`);
              appendActivity(`${key} agent 回复被拦截（疑似敏感信息${hasKnownToken ? '/会话令牌' : ''}）`);
              if (cfg.security?.interceptNotify !== false) {
    await sendToQQ(key, '⚠️ 本条回复因疑似包含敏感信息（路径/凭据/会话令牌）被安全策略拦截，已记录并通知管理员。');
              }
              if (isFarewell) {
                const st = socialState(key);
                if (st.phase === 'exiting') {
                  st.phase = 'idle';
                  st.activeDeadlineAt = 0;
                  st.activeExitAt = 0;
                  log(`社交模式：${key} 退场发言被拦截，回到观望`);
                }
              }
              return;
            }
            // 仿真群友模式：时间线多段发送（主回复 + 可选二次补刀）
            if (isSocialEnabled()) {
              if (shouldBlockSilentReply(key)) {
                log(`静默模式，拦截在途回复 (${key})`);
                appendActivity(`${key} 静默模式，拦截在途回复`);
                if (isFarewell) {
                  const st = socialState(key);
                  if (st.phase === 'exiting') {
                    st.phase = 'idle';
                    st.activeDeadlineAt = 0;
                    st.activeExitAt = 0;
                    log(`社交模式：${key} 静默模式下退场回合被拦截，回到观望`);
                  }
                }
                return;
              }
              const timeline = planSocialTimeline(plain, cfg.social);
              const messages = timeline.main;
              log(`agent 回复 (${key}) ${plain.length} 字 → ${messages.length} 条`);
              appendActivity(`${key} agent 回复：${messages[0].slice(0, 80)}${messages.length > 1 ? '（分' + messages.length + '条）' : ''}${messages[0].length > 80 ? '…' : ''}`);
              const result = messages.length > 1
                ? await sendBurstToQQ(key, messages, cfg.social)
                : await sendToQQ(key, messages[0], { ai: true });
              delivered = (Array.isArray(result.sent) ? result.sent.length : result.sent) > 0;
              unconfirmed = result.unconfirmed > 0;
              if (!delivered && !unconfirmed) log('QQ 发送失败，保留交付游标', key, ended.turn);
              // 发言后刷新活跃时间，并调度可能的二次补刀
              const st = socialState(key);
              if (isFarewell) {
                // 确认为退场发言：不再刷新活跃时间、不调度补刀，直接进入观望
                st.phase = 'idle';
                st.activeDeadlineAt = 0;
                st.activeExitAt = 0;
                log(`社交模式：${key} 退场发言完成，进入观望`);
              } else if (st.phase === 'exiting') {
                // 退场期间有旧回复恰好完成：照常发出，但不把它当作退场，也不调度补刀
                log(`社交模式：${key} 退场期间旧回复完成，保持退场状态`);
              } else {
                if (delivered) {
                  st.lastActiveMessageAt = Date.now();
                  st.lastAiReplyAt = Date.now();
                  log(`社交模式：发言完成，刷新活跃时间 (${key})`);
                } else {
                  // 发送其实失败了（网关报错/超时/被限流）。旧代码照样刷新时间戳，
                  // 于是「我说过话了」这个判断被写进状态：主动发言概率被压低、
                  // 活跃调度往前走，而群里根本没收到消息。这里不刷新，让下一轮照常补上。
                  log(`社交模式：${key} 本轮发言未送达（QQ 发送失败），不刷新活跃时间`);
                }
              }
            } else if (deps.currentMode === 'reserved2') {
              const fallback = fallbackReplyTextV2(key, plain, endedOrigin);
              if (fallback) {
                const result = await sendFallbackReplyV2(key, frame.sessionId, fallback);
                delivered = result.sent > 0;
                unconfirmed = result.unconfirmed > 0;
                if (delivered) {
                  appendActivity(`${key} [reserved2] 兜底发言：${fallback.slice(0, 60)}`);
                } else if (!unconfirmed) {
                  if (isCurrentSession(key, frame.sessionId)) {
                    const st = getSocialV2State(key);
                    st.modelSeenSeqs?.delete(wakeReasonSeq(endedOrigin.wakeReason));
                  }
                  log('[reserved2] 兜底回复发送失败，保留交付游标', key, ended.turn);
                }
              } else {
                log(`[reserved2] AI 内部输出（不自动转发）(${key}): ${plain.slice(0, 80)}`);
                appendActivity(`${key} [reserved2] AI 内部输出：${plain.slice(0, 80)}${plain.length > 80 ? '…' : ''}`);
              }
            } else {
              if (shouldBlockSilentReply(key)) {
                log(`静默模式，拦截在途回复 (${key})`);
                appendActivity(`${key} 静默模式，拦截在途回复`);
                return;
              }
              const plainClean = parseStickerMarkers(String(plain || '')).text.trim();
              log(`agent 回复 (${key}) ${plainClean.length} 字`);
              const result = await sendToQQ(key, plain, { ai: true });
              delivered = result.sent > 0;
              unconfirmed = result.unconfirmed > 0;
              if (delivered) appendActivity(`${key} agent 回复：${plainClean.slice(0, 80)}${plainClean.length > 80 ? '…' : ''}`);
              else if (!unconfirmed) log('QQ 发送失败，保留交付游标', key, ended.turn);
            }
          } else if (endedKind === 'error') {
            if (canReplyToQQ(endedOrigin)) {
              try { scheduleTransientTurnRetry(key, ended.reason?.error, endedOrigin); } catch { /* 重试本身不许影响收尾 */ }
            }
            await reportTurnFailure(key, 'error', ended.reason?.error, canReplyToQQ(endedOrigin));
            if (isFarewell) {
              const st = socialState(key);
              if (st.phase === 'exiting') {
                st.phase = 'idle';
                st.activeDeadlineAt = 0;
                st.activeExitAt = 0;
                log(`社交模式：${key} 退场发言出错，回到观望`);
              }
            }
          } else if (endedKind === 'aborted') {
            await reportTurnFailure(key, 'aborted');
            if (isFarewell) {
              const st = socialState(key);
              if (st.phase === 'exiting') {
                st.phase = 'idle';
                st.activeDeadlineAt = 0;
                st.activeExitAt = 0;
                log(`社交模式：${key} 退场发言中止，回到观望`);
              }
            }
          } else if (endedKind === 'unknown') {
            // reason 缺失或畸形：按未完成结算并清理，不发送、不重发，也不当作正常成功更新交付游标。
            delivered = false;
            skipRetry = true;
            log(`回合结束但 reason 缺失或畸形，按未完成结算 (${key})`);
          } else if (!ended.text.trim()) {
            // completed 但没文本（纯工具调用回合）
            log(`回合完成但无文本 (${key})`);
            if (isFarewell) {
              const st = socialState(key);
              if (st.phase === 'exiting') {
                st.phase = 'idle';
                st.activeDeadlineAt = 0;
                st.activeExitAt = 0;
                log(`社交模式：${key} 退场回合无文本，回到观望`);
              }
            }
          }
        } catch (error) {
          delivered = false;
          throw error;
        } finally {
          if (isCurrentSession(key, frame.sessionId)) {
            // 游标只决定能否重放。未知回执禁止重发，不能代替成功回执更新已读。
            if (delivered || unconfirmed) {
              markTurnDelivered(frame.sessionId, ended.turn, frame.event.seq);
              if (delivered && finishWake) autoAckDisplayedV2(getSocialV2State(key), key);
            } else if (!skipRetry) {
              markTurnForRetry(frame.sessionId, ended.turn);
            }
              if (deps.currentMode === 'reserved2' && key.startsWith('group:') && canReplyToQQ(endedOrigin)) {
                reconcileReplies(getSocialV2State(key), saveSocialV2State, {
                  finished: endedOrigin?.wakeReason === 'contextReview'
                });
              }
              replayPendingWakeReasonsV2(key);
              scheduleCatchupWakeV2(key);
          }
        }
      }
    } else if ((frame.type === 'question/requested' || frame.type === 'approval/requested') && learnerSessions.has(frame.sessionId)) {
      // 黑话学习会话不应向用户提问/请求审批；自动跳过，避免阻塞学习任务。
      try {
        if (frame.type === 'question/requested') {
          await api.respond({
            clientId: frame.clientId,
            eventId: frame.eventId,
            outcome: { kind: 'result', value: { answers: frame.questions.map((q) => ({ id: q.id, selected: [], custom: '' })) } }
          });
        } else {
          await api.respond({
            clientId: frame.clientId,
            eventId: frame.eventId,
            outcome: { kind: 'result', value: 'rejected' }
          });
        }
        log('黑话学习会话自动跳过提问/审批');
      } catch (error) {
        log('自动响应学习会话提问/审批失败:', error?.message ?? error);
      }
    } else if (frame.type === 'question/requested') {
      const key = reverse.get(frame.sessionId);
      if (!key) return;
      if (!isCurrentSession(key, frame.sessionId)) { await cancelPendingEntry({ ...frame, kind: 'question' }); return; }
      if (!canReplyToQQ(replyOrigins.current(frame.sessionId))) return; // 交回桌面处理
      const lines = frame.questions.map((q, i) => {
        const qText = String(q.question ?? '');
        const sensitive = shouldAuditKey(key) && SENSITIVE_RE.test(qText);
        if (sensitive) log(`⚠️ 提问文本含敏感信息，已隐藏 (${key})`);
        const safeQuestion = sensitive ? '（含敏感信息，已隐藏）' : qText;
        let s = `${i + 1}. ${safeQuestion}`;
        if (q.options?.length) {
          const opts = q.options.map((o) => {
            const label = String(o.label ?? '');
            const optSensitive = shouldAuditKey(key) && SENSITIVE_RE.test(label);
            if (optSensitive) log(`⚠️ 提问选项含敏感信息，已隐藏 (${key})`);
            return `「${optSensitive ? '（含敏感信息，已隐藏）' : label}」`;
          });
          s += '\n   ' + opts.join(' ');
        }
        return s;
      });
      await sendToQQ(key, '❓ agent 需要你回答：\n' + lines.join('\n') + '\n（直接回复选项文字或输入你的回答）');
      await registerPending(key, { kind: 'question', rpcId: envelope.rpcId, sessionId: frame.sessionId, clientId: frame.clientId, eventId: frame.eventId, questions: frame.questions });
    } else if (frame.type === 'approval/requested') {
      const key = reverse.get(frame.sessionId);
      if (!key) return;
      if (!isCurrentSession(key, frame.sessionId)) { await cancelPendingEntry({ ...frame, kind: 'approval' }); return; }
      if (!canReplyToQQ(replyOrigins.current(frame.sessionId))) return; // 交回桌面处理
      // 【审批锁死在会话内 2026-11-09】主人要求：审批请求与审批报错一律不许发到 QQ
      // （群聊、私聊都是）。默认直接给 DSH 一个拒绝回执，她的回合立刻拿到结果继续跑，
      // 群里一个字的审批文案都不会出现；要恢复“发到 QQ 等主人点通过”，才把
      // config.security.approvalForwardToQQ 显式设成 true。
      if (cfg.security?.approvalForwardToQQ !== true) {
        log(`[审批] 已在会话内自动拒绝（不发 QQ）：${key} tool=${String(frame.toolName ?? '?').slice(0, 60)}`);
        await cancelPendingEntry({ ...frame, kind: 'approval' });
        return;
      }
      const rawReason = frame.reason ?? '';
      const sensitiveReason = shouldAuditKey(key) && SENSITIVE_RE.test(rawReason);
      if (sensitiveReason) log(`⚠️ 审批理由含敏感信息，已隐藏 (${key})`);
      const safeReason = sensitiveReason ? '（含敏感信息，已隐藏）' : rawReason;
      const reason = safeReason ? `\n理由：${safeReason}` : '';
      const rawToolName = frame.toolName ?? '';
      const sensitiveTool = shouldAuditKey(key) && SENSITIVE_RE.test(rawToolName);
      if (sensitiveTool) log(`⚠️ 审批工具名含敏感信息，已隐藏 (${key})`);
      const safeToolName = sensitiveTool ? '（含敏感信息，已隐藏）' : rawToolName;
      await sendToQQ(key, `🔐 agent 请求审批：${safeToolName}${reason}\n回复「通过」或「拒绝」`);
      await registerPending(key, { kind: 'approval', rpcId: envelope.rpcId, sessionId: frame.sessionId, clientId: frame.clientId, eventId: frame.eventId, toolName: frame.toolName });
    } else if (frame.type === 'stream/error') {
      const corrupt = corruptStoredSession(frame.error);
      if (corrupt && (!frame.sessionId || frame.sessionId === corrupt)) {
        const slot = Object.keys(deps.state.sessions).find(k => deps.state.sessions[k] === corrupt);
        if (slot) {
          retireSessionOne(slot, corrupt, { preserveConversation: true, keepStoredLog: true });
          log('[自愈] DSH 会话日志损坏，已解除单个映射，保留旧日志和群上下文');
        } else api.events.forget?.(corrupt);
        return;
      }
      log('事件流错误:', frame.error);
      // [selfheal] 宿主侧会话消失（DSH 重启/归档/换端口）：那个回合永远不会有 turn/end，
      // 忙标记和 30 分钟租约就白等着——整段时间里这个会话的 @ 全被当成「繁忙」暂存。
      // 既然宿主明说 not-found，就直接退役该槽，下次唤醒会自己重建会话。
      try {
        const error = frame.error;
        const message = String(error?.message ?? error ?? '');
        const named = message.match(/\bsession "([^"]+)"/i)?.[1];
        if (error?.code === 'session/not-found' || (!error?.code && /session\/not-found|\bsession "[^"]+" not found/i.test(message))) {
          const ids = [frame.sessionId, error?.details?.sessionId, named].filter(Boolean);
          if (new Set(ids).size !== 1 || typeof ids[0] !== 'string') return;
          const gone = ids[0];
          let hitKey = '';
          if (gone) {
            for (const [k, sid] of Object.entries(deps.state.sessions || {})) { if (String(sid) === gone) { hitKey = k; break; } }
          }
          if (hitKey) {
            log(`[自愈] 宿主侧会话已消失（${gone}）：退役 ${hitKey}，下次唤醒自动重建`);
            try { retireSessionOne(hitKey, gone, { preserveConversation: true }); } catch (error) { log('[自愈] 退役失败:', error?.message ?? error); }
          } else if (gone) {
            restoredTurnSessions.delete(gone);
            v2TurnStartAt.delete(gone);
            log(`[自愈] 宿主侧会话已消失（${gone}）：本地无映射，仅清回合记录`);
          }
        }
      } catch (error) { log('[自愈] 处理会话消失失败:', error?.message ?? error); }
    }
  }

  return { trackSendToolEvent, saveTurnSendState, trackTurnEvent, dispatchDshFrame };
}
