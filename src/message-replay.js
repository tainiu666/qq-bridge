import { reasonKindOf } from './dsh-turn-collector.js';

export function createMessageReplay(deps) {
  const {
    eventSeq, isSendToolName, toolSendBlocksFallback, canReplyToQQ, shouldBlockSilentReply, cfg, socialV2,
    groupReplyUpdateV2, wakeReasonSeq, parseVoiceMarkersV2, parseStickerMarkers, isSilentMarker,
    isInternalNarration, sendToQQ, isCurrentSession, socialState, recordSentMessagesV2, reverse,
    deliveryCursors, markTurnDelivered, log, replyOrigins, appendActivity, mdToPlain, shouldAuditKey,
    SENSITIVE_RE, hasKnownTokenFragment, markTurnForRetry, runWithDeliveryLock, recordSessionSnapshot,
    pendingDeliveryReplays,
  } = deps;

  /**
   * 从快照 records 重建「已完成回合」：按 turn/start → assistant/message → turn/end 折叠，
   * 并记录该回合里是否成功调用过 QQ 发送类 MCP 工具（那种回合已由工具发出，不能再补发）。
   * 只认有 turn/end 的回合；开放回合交给 rebuildInFlightCollector。
   */
  function completedTurnsFromRecords(records, cursor) {
    if (!Array.isArray(records) || records.length === 0) return [];
    const turns = [];
    const pendingSends = new Set();
    const events = records.map(entry => entry?.type === 'event' ? entry.event : entry);
    const first = events.find(event => event?.data?.turn != null);
    if (cursor?.inflightTurn && first && first.type !== 'turn/start' && String(first.data.turn) === cursor.inflightTurn) {
      records = [{ type: 'turn/start', data: { turn: cursor.inflightTurn } }, ...records];
    }
    let current = null;
    for (const entry of records) {
      const event = entry?.type === 'event' ? entry.event : entry;
      if (!event || typeof event !== 'object') continue;
      const seq = eventSeq(entry?.seq ?? event.seq);
      if (event.type === 'turn/start') {
        const turn = String(event.data?.turn ?? '');
        current = turn
          ? { turn, text: '', reasonKind: '', sendToolSucceeded: false, maxSeq: seq, endSeq: -1 }
          : null;
        pendingSends.clear();
        if (current) {
          turns.push(current);
          if (turn === cursor?.inflightTurn) {
            current.sendToolSucceeded = cursor.sentByTool === true;
            for (const id of cursor.pendingSends ?? []) pendingSends.add(id);
          }
        }
        continue;
      }
      if (!current) continue;
      if (seq >= 0) current.maxSeq = Math.max(current.maxSeq, seq);
      if (event.type === 'assistant/message') {
        if (String(event.data?.turn ?? '') !== current.turn) continue;
        for (const block of event.data?.message?.content ?? []) {
          if (block?.type === 'text' && typeof block.text === 'string') current.text += block.text;
        }
      } else if (event.type === 'tool/call') {
        const callId = event.data?.callId;
        if (callId != null && isSendToolName(event.data?.name)) pendingSends.add(String(callId));
      } else if (event.type === 'tool/result') {
        const callId = event.data?.message?.source?.callId;
        const wasSend = callId != null && pendingSends.delete(String(callId));
        if (wasSend && toolSendBlocksFallback(event.data.message)) current.sendToolSucceeded = true;
      } else if (event.type === 'turn/end') {
        if (String(event.data?.turn ?? '') !== current.turn) continue;
        // 与实时 collector 共用判定：兼容字符串 completed，畸形/缺失归 unknown。
        current.reasonKind = reasonKindOf(event.data?.reason ?? event.reason);
        current.endSeq = Math.max(current.maxSeq, seq);
        current = null;
        pendingSends.clear();
      }
    }
    // 只保留可识别的完成/失败/中止；unknown（缺失/畸形）不当作可补发的已完成回合。
    return turns.filter((turn) => turn.reasonKind && turn.reasonKind !== 'unknown');
  }

  function fallbackReplyTextV2(key, plain, origin) {
    if (!canReplyToQQ(origin) || shouldBlockSilentReply(key) || cfg.socialV2?.fallbackSend === false || socialV2.paused ||
        cfg.socialV2?.enabled === false) return '';
    const isPrivate = key.startsWith('private:');
    const reason = String(origin.wakeReason ?? '');
    const directed = isPrivate ? /^private@seq\d+$/ : /^(atMention|reply)@seq\d+$/;
    if (!directed.test(reason) || Date.now() - origin.at > 180000) return '';
    if (!isPrivate) {
      const seq = wakeReasonSeq(reason);
      const tasks = socialV2.conversations?.get(key)?.replyTasks;
      if (tasks?.some(t => t.targetSeq === seq || t.updateSeq === seq)) return '';
      if (groupReplyUpdateV2(key, { seq })) return '';
    }
    const reply = parseVoiceMarkersV2(parseStickerMarkers(plain).text).text.trim();
    if (reply.length < 2 || reply.length > (isPrivate ? 1000 : 120) || isSilentMarker(reply) || isInternalNarration(reply)) return '';
    return reply;
  }

  async function sendFallbackReplyV2(key, sessionId, reply) {
    const result = await sendToQQ(key, reply, { ai: true });
    if (result.sent && isCurrentSession(key, sessionId)) {
      socialState(key).lastAiReplyAt = Date.now();
      recordSentMessagesV2(key, result.texts.map((text, i) => ({ text, messageId: result.messageIds[i] })));
    }
    return result;
  }

  // 只补发有 QQ 来源证据的回复。二代沿用实时发送的定向兜底规则。
  async function replayCompletedTurns(sessionId, records) {
    const isV2 = deps.currentMode === 'reserved2';
    if (deps.currentMode !== 'chat' && deps.currentMode !== 'closed-agent' && !isV2) return;
    const key = reverse.get(sessionId);
    if (!key || !isCurrentSession(key, sessionId)) return;
    const cursor = deliveryCursors.get(sessionId);
    const completed = completedTurnsFromRecords(records, cursor);
    if (completed.length === 0) return;

    const watermark = cursor && cursor.deliveredSeq >= 0 ? cursor.deliveredSeq : null;
    const hasAllSeqs = completed.every((turn) => turn.endSeq >= 0);
    let missed = null;
    if (watermark != null && hasAllSeqs) {
      // 首选 seq 水位：即使旧游标已经掉出快照窗口，窗口内 endSeq > 水位的回合仍然是新的。
      missed = completed.filter((turn) => turn.endSeq > watermark);
    } else if (cursor?.deliveredTurn) {
      // 旧版游标（或事件没有 seq）：退回 turn id 锚点。
      const index = completed.findIndex((turn) => turn.turn === cursor.deliveredTurn);
      if (index >= 0) {
        missed = completed.slice(index + 1);
      } else if (completed.length > 0 && (cursor.inflightTurn || cursor.inflightSeq >= 0)) {
        // 已交付锚点掉出窗口，但窗口里的已完成回合都晚于它；若只从 inflight
        // 起点截取会漏掉 inflight 之前已完成、尚未交付的回合，这里全量纳入。
        missed = completed;
      }
    } else if (cursor?.inflightTurn || cursor?.inflightSeq >= 0) {
      // 没有 deliveredTurn 锚点（首次升级/首轮崩溃）：由 inflight 起点兜底。
      if (cursor.inflightTurn) {
        const index = completed.findIndex((turn) => turn.turn === cursor.inflightTurn);
        if (index >= 0) missed = completed.slice(index);
      }
      if (missed == null && cursor.inflightSeq >= 0 && hasAllSeqs) {
        missed = completed.filter((turn) => turn.endSeq >= cursor.inflightSeq);
      }
    }
    if (missed == null && !cursor?.retryTurns?.size) {
      // 没有任何锚点 = 升级前就存在、无法证明哪条还没交付的历史。绝不整窗重发；
      // 把游标推进到窗口里最后一个已完成回合，后续快照就不会反复扫描这段历史。
      if (!isV2 && !cursor?.deliveredTurn && watermark == null) {
        const last = completed[completed.length - 1];
        markTurnDelivered(sessionId, last.turn, last.endSeq);
        log(`重连快照：初始化 ${key} 的交付游标（跳过窗口内 ${completed.length} 个历史回合）`);
      }
      return;
    }

    const newTurns = new Set(missed ?? []);
    const { completed: origins } = replyOrigins.snapshot(sessionId, records);
    for (const turn of completed) {
      if (!newTurns.has(turn) && !cursor?.retryTurns?.has(turn.turn)) continue;
      if (!isCurrentSession(key, sessionId)) return;
      const completeDelivery = () => {
        replyOrigins.consume(sessionId, turn.turn);
        markTurnDelivered(sessionId, turn.turn, turn.endSeq, { advanceAnchor: newTurns.has(turn) || !cursor?.deliveredTurn });
      };
      if (!canReplyToQQ(origins.get(turn.turn))) {
        // 与收尾路径统一用 [来源丢失] 前缀：一个 grep 就能把「所有正文没发出去的回合」扫出来。
        const lostReason = origins.get(turn.turn)?.silent ? '静默轮' : '来源丢失';
        log(`[来源丢失] 重连补发跳过 ${key} turn ${turn.turn}（${lostReason}，seq ${turn.endSeq ?? '-'}）`);
        if (lostReason === '来源丢失') {
          appendActivity(`${key} 重连补发跳过 turn ${turn.turn}：该回合来源无从确认，正文未发 QQ`);
        }
        completeDelivery();
        continue;
      }
      if (turn.reasonKind !== 'completed' || !turn.text.trim()) {
        completeDelivery();
        continue;
      }
      const plain = mdToPlain(turn.text);
      if (!plain.trim() || isSilentMarker(plain)) {
        if (isSilentMarker(plain)) log(`重连补发跳过 ${key} turn ${turn.turn}：模型选择了静默标记`);
        completeDelivery();
        continue;
      }
      if (turn.sendToolSucceeded) {
        log(`重连补发跳过 ${key} turn ${turn.turn}：该回合已有工具投递记录`);
        completeDelivery();
        continue;
      }
      if (shouldBlockSilentReply(key)) {
        log(`静默模式，重连补发跳过在途回复 (${key})`);
        completeDelivery();
        continue;
      }
      if (shouldAuditKey(key) && (SENSITIVE_RE.test(plain) || hasKnownTokenFragment(plain))) {
        log(`⚠️ 断线期间的回复被安全策略拦截 (${key})，未补发`);
        appendActivity(`${key} 断线期间 agent 回复被拦截（疑似敏感信息/会话令牌）`);
        completeDelivery();
        continue;
      }
      const reply = isV2 ? fallbackReplyTextV2(key, plain, origins.get(turn.turn)) : plain;
      if (reply) {
        log(`重连补发断线期间完成的回复 (${key}, turn ${turn.turn}, seq ${turn.endSeq}, ${reply.length} 字)`);
        let result;
        try {
          result = isV2 ? await sendFallbackReplyV2(key, sessionId, reply) : await sendToQQ(key, reply, { ai: true });
        } catch (error) {
          // sendToQQ 抛错：无法排除消息已经到达 QQ；按未确认处理并停止自动补发，
          // 不能直接重试造成同一段正文重复发送。
          log(`重连补发发送异常，结果未确认，停止自动重发 (${key}, turn ${turn.turn}): ${error?.message ?? error}`);
          completeDelivery();
          continue;
        }
        if (!isCurrentSession(key, sessionId)) return;
        if (!result.sent && result.unconfirmed) {
          // 网关没有给出确定回执：可能已经送达。推进游标、不再自动重发。
          log(`重连补发回执未确认，停止自动重发 (${key}, turn ${turn.turn})`);
          completeDelivery();
          continue;
        }
        if (!result.sent) {
          // 明确失败（未送达）才保留重试标记，等下一次快照安全重试。
          markTurnForRetry(sessionId, turn.turn);
          log(`重连补发发送失败，保留交付游标待重试 (${key}, turn ${turn.turn})`);
          return;
        }
        appendActivity(`${key} 重连补发 agent 回复：${reply.slice(0, 80)}${reply.length > 80 ? '…' : ''}`);
      }
      completeDelivery();
    }
  }

  async function handleSessionSnapshot(sessionId, snapshot) {
    try {
      await runWithDeliveryLock(sessionId, async () => {
        recordSessionSnapshot(sessionId, snapshot);
        const records = snapshot?.records;
        if (snapshot?.hasMore === true) {
          log(`⚠️ 会话快照被截断（hasMore=true，已收 ${Array.isArray(records) ? records.length : 0} 条），`
            + `更早的回合不会补发；如需完整历史请调大 FOLLOW_SNAPSHOT_MESSAGES 或改用 session/page 分页`);
        }
        if (!deps.modeKnown) {
          // 当前模式尚未确定，先按已绑定的会话收集。模式相关策略在实际补发时判断。
          if (reverse.has(sessionId) && Array.isArray(records) && records.length) {
            pendingDeliveryReplays.set(sessionId, records);
          }
          return;
        }
        await replayCompletedTurns(sessionId, records);
      });
    } catch (error) {
      // 补发失败不能把 DSH 事件流打断（否则重连风暴会放大成持续掉线）。
      log(`重连补发快照失败 ${sessionId}: ${error?.message ?? error}`);
    }
  }

  async function replayDeferredDeliveries() {
    if (!deps.modeKnown || pendingDeliveryReplays.size === 0) return;
    const pending = [...pendingDeliveryReplays.keys()];
    await Promise.all(pending.map(sessionId =>
      runWithDeliveryLock(sessionId, () => {
        // 排队等锁时，会话可能已退出，或另一轮重连已经消费该快照。
        const records = pendingDeliveryReplays.get(sessionId);
        if (!pendingDeliveryReplays.delete(sessionId)) return;
        return replayCompletedTurns(sessionId, records);
      }).catch(error => log('暂存快照补发失败', sessionId, error?.message ?? error))));
  }

  return { handleSessionSnapshot, replayDeferredDeliveries, fallbackReplyTextV2, sendFallbackReplyV2 };
}
