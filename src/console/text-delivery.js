import { isGroupReplyCancellation, refundSendQuota, tryReserveSendQuota } from '../group-send-policy.js';

export function reportUnconfirmedSend(sendJson) {
  sendJson({
    ok: false, sendStatus: 'unconfirmed', sent: 0, failed: 0, unconfirmed: 1,
    error: 'QQ 回执未确认，请先核对会话消息，避免重复发送。'
  }, 502);
}

function summarizeV2Delivery(results) {
  const counts = { sent: 0, failed: 0, queued: 0, unconfirmed: 0 };
  for (const item of results) counts[item.status] += 1;
  return { ...counts, results };
}

// 旧版单发与二代文字接口共用一次预占、投递和结算。路由各自负责入参、授权及响应扩展。
export function createTextDelivery({
  cfg, getSocialV2State, saveSocialV2State, sendMessagesV2, recordSentMessagesV2,
  resolveReplyAudienceV2, scheduleReplyCheckV2, log
}) {
  // 私聊发送豁免：主人 2026-11-09 要求「给私聊写个豁免」，私聊不再吃 send 的全局限频，
  // 群聊仍然限。可用 socialV2.send.privateExempt=false 关掉。
  function isPrivateSendExemptV2(key) {
    const sendCfg = cfg.socialV2?.send ?? {};
    if (sendCfg.privateExempt === false) return false;
    return typeof key === 'string' && key.startsWith('private:');
  }

  function reserveSendQuota(key, st, count, now, sendJson) {
    const sendCfg = cfg.socialV2?.send ?? {};
    const reservedAt = tryReserveSendQuota(st, count, now, sendCfg, isPrivateSendExemptV2(key));
    if (reservedAt !== false) return reservedAt;
    sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
    return false;
  }

  function reportV2DeliveryFailure(sendJson, key, state, reservedAt, requested, error) {
    const delivery = error?.results ? summarizeV2Delivery(error.results) : null;
    // 先退回明确失败的额度，再把成功记录、用量和参与时间写进同一份快照。
    refundSendQuota(state, reservedAt, delivery?.failed ?? requested);
    if (error?.sent?.length) {
      recordSentMessagesV2(key, error.sent, { actionAt: reservedAt });
      scheduleReplyCheckV2(key);
    } else {
      saveSocialV2State();
    }
    if (isGroupReplyCancellation(error)) {
      sendJson({ ok: false, key, code: error.code, sent: 0, updateSeq: error.updateSeq,
        ...(error.code === 'qq_context_changed' && error.reread ? { reread: error.reread } : {}), error: error.message }, 409);
      return;
    }
    if (!delivery) {
      sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
      return;
    }
    log(`QQ 发送未全部确认 (${key})：${error.message}`);
    const message = delivery.unconfirmed
      ? 'QQ 有回执未确认，请先核对会话。仅对明确失败的条目决定是否补发。'
      : delivery.sent || delivery.queued
        ? '仅部分条目失败。请按 results 的序号核对，仅补明确失败的条目。'
        : '操作失败，请查看本机 state/bridge.log 排查。';
    sendJson({ ok: false, key, code: 'qq_delivery_incomplete', ...delivery, error: message }, 500, { safeError: true });
  }

  async function deliverText({
    key, messages, delays = [], replyToMessageId, atUserId = null, targetSeq,
    quoted = null, resolveQuote, sendJson
  }) {
    const st = getSocialV2State(key);
    const now = Date.now();
    const reservedAt = reserveSendQuota(key, st, messages.length, now, sendJson);
    if (reservedAt === false) return null;
    let receipt;
    try {
      // 统一发送先占额度再查引用。旧版发送在入参检查期间已解析好引用。
      if (resolveQuote) {
        const resolved = await resolveQuote(st);
        if (!resolved) {
          refundSendQuota(st, reservedAt, messages.length);
          saveSocialV2State();
          sendJson({ ok: false, error: '无法解析被引用消息，请确认 message id 正确且属于当前会话（可用 qq_get_message_detail 查看）' }, 400);
          return null;
        }
        quoted = resolved.info;
        replyToMessageId = resolved.messageId;
      }
      const audience = resolveReplyAudienceV2(key, {
        atUserId, replyToMessageId, quotedUserId: quoted?.userId, targetSeq
      });
      receipt = await sendMessagesV2(key, messages, delays, replyToMessageId, atUserId, audience);
    } catch (error) {
      reportV2DeliveryFailure(sendJson, key, st, reservedAt, messages.length, error);
      return null;
    }
    // 网关已经受理。后续落盘、日志或 HTTP 响应异常都不能把已送达的条目退回。
    const saved = recordSentMessagesV2(key, receipt.sent, { actionAt: now, shareSave: true });
    if (receipt.sent.length > 0) scheduleReplyCheckV2(key);
    await saved;
    return { summary: summarizeV2Delivery(receipt.results), quoted };
  }

  return { deliverText, reserveSendQuota, isPrivateSendExemptV2 };
}
