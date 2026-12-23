import { runChat } from './chat-core.js';
import { relevantGroupUpdate } from './group-context.js';
import { findV2MessageBySeq, unreadMessagesV2 } from './group-history.js';
import { isGroupReplyCancellation } from './group-send-policy.js';
import { confirmedMessageId } from './video-delivery.js';

function contextChangedError({ read, readTool, readArgs, updateSeq, targetSeq }) {
  const message = `整批未发。先调 ${read} 补读到 seq=${updateSeq}，结合原话判断。仍需回答时改写后再发送一次，不要原样重试。明确拒绝、撤回、已答、回执未知时禁止补发。`;
  return Object.assign(new Error(message), {
    code: 'qq_context_changed', updateSeq,
    reread: { tool: readTool, args: readArgs, targetSeq, autoReplay: false }
  });
}

export function createGroupDelivery({
  getMode, getSocialV2State, v2ToolEnabled, canonicalV2Key, incomingRef, recalledMessageRefs,
  resolveReplyAudienceV2, captureSendGuard, messageSendQueue, sendAddressOfKey, onebotSend,
  qqNoteRiskReply, log, sleep
}) {
  // targetSeq 属于桥接，QQ messageId 属于网关。不能拿一个数字在两种编号里猜。
  function recalledGroupTargetV2(key, st, audience) {
    if (!key.startsWith('group:') || !audience) return null;
    const recalled = [audience.seq, audience.targetSeq].some(seq => findV2MessageBySeq(st, seq)?.recalled)
      || [audience.targetId, audience.quoteId].some(id => id != null && (
        recalledMessageRefs.has(incomingRef(canonicalV2Key(key), String(id)))
        || st.recentMessages.some(m => m.recalled && String(m.messageId) === String(id))));
    if (!recalled) return null;
    return Object.assign(new Error('原消息已撤回，整批未发。放弃这条回复，不要改成无引用重发。'),
      { code: 'qq_target_recalled' });
  }

  // 同群队列轮到本批时先查，媒体准备及节流结束后在首条提交前复查。
  function groupReplyUpdateV2(key, audience) {
    if (!key.startsWith('group:') || getMode() !== 'reserved2') return null;
    const st = getSocialV2State(key);
    const withdrawn = recalledGroupTargetV2(key, st, audience);
    if (withdrawn) return withdrawn;
    const canReadUnread = v2ToolEnabled('getUnread');
    if (!canReadUnread && !v2ToolEnabled('getRecent')) return null;
    const shown = m => m.seq <= st.lastReadThroughSeq || st.modelSeenSeqs?.has(m.seq);
    const target = findV2MessageBySeq(st, audience?.seq)
      ?? st.recentMessages.findLast(m => !m.isSelf && !m.recalled && m.seq && shown(m)
        && (!audience?.userId || m.userId === audience.userId));
    if (!target || target.isSelf || target.recalled) return null;
    // 只在未读缓冲内检查，已移出缓冲的消息不能再通过补读取得展示回执。
    const recent = canReadUnread ? null : new Set(st.recentMessages.slice(-30).map(m => m.seq));
    const unread = unreadMessagesV2(st);
    const candidates = runChat('context', () => {
      const seen = st.modelSeenSeqs ?? new Set();
      const data = [target.seq, st.lastReadThroughSeq ?? 0, seen.size];
      for (const seq of seen) data.push(Number.isSafeInteger(seq) ? seq : 0);
      data.push(recent?.size ?? 0);
      if (recent) {
        if (!recent.size) return null;
        for (const seq of recent) data.push(Number.isSafeInteger(seq) ? seq : 0);
      }
      for (const m of unread) {
        if (!Number.isSafeInteger(m.seq)) return null;
        data.push(m.seq, (m.isSelf ? 1 : 0) | (m.recalled ? 2 : 0));
      }
      return data;
    }, () => {
      const indices = [];
      for (const [i, m] of unread.entries()) {
        if (m.isSelf || m.recalled || m.seq <= target.seq || shown(m)) continue;
        if (!recent || recent.has(m.seq)) indices.push(i);
      }
      return indices;
    });
    const updateIndex = candidates.find(i => {
      const m = unread[i];
      const prev = m.previousBySender && findV2MessageBySeq(st, m.previousBySender);
      return relevantGroupUpdate(target, m, prev);
    });
    if (updateIndex === undefined) return null;
    const update = unread[updateIndex];
    // 连同纠正之前的铺垫一起补读，保证该页包含触发拦截的消息。
    const start = unread.find(m => m.seq > target.seq && m.seq >= update.seq - 9 && !shown(m)) ?? update;
    const readTool = canReadUnread ? 'qq_get_unread_messages' : 'qq_get_recent_messages';
    const readArgs = canReadUnread ? { afterSeq: start.seq - 1, limit: 30 } : { limit: 30 };
    const read = canReadUnread
      ? `qq_get_unread_messages(afterSeq=${readArgs.afterSeq}, limit=30)`
      : 'qq_get_recent_messages(limit=30)';
    log(`[群聊] ${key} 回复 seq=${target.seq} 前有未展示的补充 seq=${update.seq}，整批未发`);
    // 只告诉调用方如何补读。未真正读到正文前不能推进 modelSeenSeqs 或已读水位。
    return contextChangedError({ read, readTool, readArgs, updateSeq: update.seq, targetSeq: target.seq });
  }

  function sendMessagesV2(key, messages, delays, replyToMessageId, atUserId = null, audience = resolveReplyAudienceV2(key, { replyToMessageId, atUserId })) {
    const assertSendAllowed = captureSendGuard(key, { ai: true });
    function assertReplyCurrent() {
      assertSendAllowed();
      const review = groupReplyUpdateV2(key, audience);
      if (review) throw review;
    }
    return messageSendQueue.enqueue(key, async () => {
      const [kind, id] = sendAddressOfKey(key);
      const sent = [];
      const results = [];
      let firstFailure;
      for (const [i, msg] of messages.entries()) {
        const index = i + 1;
        try {
          // 只有首条可退回整批，已开送后继续逐条检查会话状态。
          const beforeSubmit = i === 0 ? assertReplyCurrent : assertSendAllowed;
          beforeSubmit();
          const data = await onebotSend(kind, id, msg, i === 0 ? replyToMessageId : null,
            i === 0 ? atUserId : null, audience, beforeSubmit);
          const messageId = confirmedMessageId(data);
          if (data?.queued === true) {
            results.push({ index, status: 'queued' });
          } else if (data?.sendStatus === 'unconfirmed' || messageId === null) {
            results.push({ index, status: 'unconfirmed' });
          } else {
            results.push({ index, status: 'sent', messageId });
            sent.push({ text: msg, messageId, ...(audience?.seq ? { inReplyToSeq: audience.seq } : {}) });
          }
        } catch (error) {
          if (isGroupReplyCancellation(error)) throw error;
          if (error?.deliveryStatus === 'unconfirmed') {
            results.push({ index, status: 'unconfirmed' });
          } else {
            try { qqNoteRiskReply(error?.message ?? error); } catch {}
            log('QQ 发送失败', key, error?.message ?? error);
            firstFailure ??= error;
            results.push({ index, status: 'failed' });
          }
        }
        if (i < delays.length) await sleep(delays[i]);
      }
      if (firstFailure || results.some(item => item.status === 'unconfirmed')) {
        throw Object.assign(new Error(firstFailure?.message ?? 'QQ 回执未确认'), { sent, results });
      }
      return { sent, results };
    });
  }

  return { groupReplyUpdateV2, sendMessagesV2 };
}
