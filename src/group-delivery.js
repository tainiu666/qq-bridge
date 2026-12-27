import { revisionPlan } from './chat-revision.js';
import { runChat } from './chat-core.js';
import { chatLatency } from './chat-observer.js';
import { contextImpact } from './context-impact.js';
import { noteBlocked, reserveReplies, settleReplies, releaseReservation } from './context-replies.js';
import { findV2MessageBySeq, unreadMessagesV2 } from './group-history.js';
import { isGroupReplyCancellation } from './group-send-policy.js';
import { confirmedMessageId } from './video-delivery.js';

function contextChangedError({ read, readTool, readArgs, updateSeq, targetSeq, obsolete = false }) {
  const message = obsolete
    ? `旧回复批次已过期，最新消息已合并。先调 ${read} 补读到 seq=${updateSeq}，结合原话判断。仍需回答时改写后再发送一次，不要原样重试。`
    : `整批未发。先调 ${read} 补读到 seq=${updateSeq}，结合原话判断。仍需回答时改写后再发送一次，不要原样重试。明确拒绝、撤回、已答、回执未知时禁止补发。`;
  return Object.assign(new Error(message), {
    code: 'qq_context_changed', updateSeq,
    obsolete,
    coalesced: obsolete,
    reread: { tool: readTool, args: readArgs, targetSeq, autoReplay: false }
  });
}

export function createGroupDelivery({
  getMode, getSocialV2State, v2ToolEnabled, canonicalV2Key, incomingRef, recalledMessageRefs,
  resolveReplyAudienceV2, captureSendGuard, messageSendQueue, sendAddressOfKey, onebotSend,
  qqNoteRiskReply, log, sleep, saveSocialV2State = () => true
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
    let impact;
    const index = candidates.find(i => {
      const m = unread[i];
      const prev = m.previousBySender && findV2MessageBySeq(st, m.previousBySender);
      impact = contextImpact(target, m, prev);
      return impact === 'review' || impact === 'cancel';
    });
    if (index === undefined) return null;
    const update = unread[index];
    // 连同纠正之前的铺垫一起补读，保证该页包含触发拦截的消息。
    const start = unread.find(m => m.seq > target.seq && m.seq >= update.seq - 9 && !shown(m)) ?? update;
    const readTool = canReadUnread ? 'qq_get_unread_messages' : 'qq_get_recent_messages';
    const readArgs = canReadUnread ? { afterSeq: start.seq - 1, limit: 30 } : { limit: 30 };
    const read = canReadUnread
      ? `qq_get_unread_messages(afterSeq=${readArgs.afterSeq}, limit=30)`
      : 'qq_get_recent_messages(limit=30)';
    const obsolete = impact !== 'cancel';
    log(`[群聊] ${obsolete ? '丢弃过期回复批次并合并最新补充' : '停止当前回复'} ${key} seq=${target.seq} -> seq=${update.seq}`);
    // 只告诉调用方如何补读。未真正读到正文前不能推进 modelSeenSeqs 或已读水位。
    const conflict = contextChangedError({ read, readTool, readArgs, updateSeq: update.seq, targetSeq: target.seq, obsolete });
    const plan = revisionPlan(st.recentMessages, { targetSeq: target.seq, updateSeq: update.seq });
    const advice = {
      drop: '核实是否已经回答、撤回或取消，若是则停止。',
      clarify: '先确认补充是谁说的，指向不清时不要替别人改口。',
      revise: '保留仍有效的部分，只按原提问者的补充修正。',
      reread: '区分旁支话题与原问题，核实原问题是否仍待回答。'
    };
    const focus = [...new Set([target.seq, ...plan.focusSeqs.slice(-4), update.seq])];
    conflict.message += ` 原问题 seq=${target.seq}，补读重点 ${focus.join('、')}。${advice[plan.action]}`;
    if (impact === 'cancel') conflict.cancelled = true;
    return conflict;
  }

  function sendMessagesV2(key, messages, delays, replyToMessageId, atUserId = null, audience = resolveReplyAudienceV2(key, { replyToMessageId, atUserId })) {
    const assertSendAllowed = captureSendGuard(key, { ai: true });
    const traceSeq = chatLatency.target(key, audience, getSocialV2State);
    function assertReplyCurrent() {
      assertSendAllowed();
      const review = groupReplyUpdateV2(key, audience);
      if (review) throw review;
    }
    return messageSendQueue.enqueue(key, async () => {
      const [kind, id] = sendAddressOfKey(key);
      const state = kind === 'group' && getMode() === 'reserved2' ? getSocialV2State(key) : null;
      let reserved = [];
      const sent = [];
      const results = [];
      let firstFailure;
      for (const [i, msg] of messages.entries()) {
        const index = i + 1;
        try {
          // 只有首条可退回整批，已开送后继续逐条检查会话状态。
          const check = i === 0 ? assertReplyCurrent : assertSendAllowed;
          check();
          if (i === 0 && state) reserved = reserveReplies(state, audience, saveSocialV2State);
          // 媒体准备、限速期间仍可能取消。通过最终校验后才算提交。
          const beforeSubmit = () => {
            check();
            if (i === 0) chatLatency.mark(key, traceSeq, 'submit');
          };
          const data = await onebotSend(kind, id, msg, i === 0 ? replyToMessageId : null,
            i === 0 ? atUserId : null, audience, beforeSubmit);
          const messageId = confirmedMessageId(data);
          if (data?.queued === true) {
            results.push({ index, status: 'queued' });
          } else if (data?.sendStatus === 'unconfirmed' || messageId === null) {
            results.push({ index, status: 'unconfirmed' });
          } else {
            results.push({ index, status: 'sent', messageId });
            if (i === 0) chatLatency.mark(key, traceSeq, 'confirmed');
            sent.push({ text: msg, messageId, confirmedAt: Date.now(), ...(audience?.seq ? { inReplyToSeq: audience.seq } : {}) });
          }
        } catch (error) {
          if (isGroupReplyCancellation(error)) {
            if (state) {
              releaseReservation(state, reserved, error, saveSocialV2State);
              if (error.code === 'qq_context_changed') noteBlocked(state, error, saveSocialV2State);
            }
            throw error;
          }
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
      if (state) settleReplies(state, reserved, results, audience, saveSocialV2State);
      if (firstFailure || results.some(item => item.status === 'unconfirmed')) {
        throw Object.assign(new Error(firstFailure?.message ?? 'QQ 回执未确认'), { sent, results });
      }
      return { sent, results };
    });
  }

  return { groupReplyUpdateV2, sendMessagesV2 };
}
