import { confirmedMessageId } from './video-delivery.js';

const UNCERTAIN_RECEIPT = /receipt|not confirmed|回执|timeout|timed out|超时|fetch failed|socket hang up|connection (?:reset|closed)|WebSocket.*closed|连接(?:断开|重置|关闭)|ECONNRESET|EPIPE|ECONNABORTED/i;
const UNKNOWN_SEND_CODES = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNABORTED', 'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ABORT_ERR'
]);
const NOT_SUBMITTED_CODES = new Set(['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

function result(status, { messageId = null, data = null, raw = null, httpStatus = null, error = '', riskSignal = false } = {}) {
  return riskSignal
    ? { status, messageId, data, raw, httpStatus, error, riskSignal: true }
    : { status, messageId, data, raw, httpStatus, error };
}

/** Normalize a SnowLuma/OneBot API envelope without interpreting caller-specific retries. */
export function normalizeOneBotReceipt(response, body, action = 'send message') {
  if (!body || typeof body !== 'object') {
    const status = Number(response?.status);
    if (status >= 400 && status < 500) {
      const hint = status === 426
        ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口，请检查 OneBot HTTP API 地址）'
        : '';
      return result('failed', { raw: body ?? null, httpStatus: status, error: `OneBot ${action} 被 HTTP ${status} 拒绝${hint}` });
    }
    return result('unconfirmed', { raw: body ?? null, error: 'OneBot 回执缺失或无法解析' });
  }
  if (body.status === 'async' || body.retcode === 1) {
    return result('unconfirmed', { raw: body, error: 'QQ 回执未确认' });
  }
  if (!response?.ok || body?.status !== 'ok' || body?.retcode !== 0) {
    const wording = String(body?.wording || body?.message || body?.retcode || response?.status || 'unknown error');
    if (UNCERTAIN_RECEIPT.test(wording)) return result('unconfirmed', { raw: body, error: wording, riskSignal: /returned no message receipt/i.test(wording) });
    if ((!Number.isInteger(body.retcode) || body.retcode === 0) && (response?.ok || Number(response?.status) >= 500)) {
      return result('unconfirmed', { raw: body, error: `OneBot ${action} 回执未确认: ${wording}` });
    }
    const hint = Number(response?.status) === 426
      ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口，请检查 OneBot HTTP API 地址）'
      : '';
    return result('failed', { raw: body, httpStatus: Number(response?.status) || null, error: `OneBot ${action} 失败: ${wording}${hint}` });
  }

  const messageId = confirmedMessageId(body.data);
  if (messageId === null) {
    return result('unconfirmed', { data: body.data ?? null, raw: body, error: 'QQ 回执缺少合法 message_id' });
  }
  return result('sent', { messageId, data: body.data, raw: body });
}

/** Interpret SDK errors conservatively. A timeout or broken connection can mean QQ accepted the send. */
export function normalizeSdkReceipt(receipt, error = null) {
  if (error) {
    const code = error?.cause?.code || error?.code;
    const message = String(error?.message ?? error);
    const receipt = error.receipt ?? (error.response?.retcode != null ? error.response : error.response?.data) ?? error.data;
    if (receipt && typeof receipt === 'object'
        && (receipt.status === 'async' || receipt.retcode === 1 || UNCERTAIN_RECEIPT.test(String(receipt.wording || receipt.message || '')))) {
      return result('unconfirmed', { raw: error, error: message || 'QQ 回执未确认',
        riskSignal: /returned no message receipt/i.test(String(receipt.wording || receipt.message || message)) });
    }
    if (definitelyNotSubmitted(error)) return result('failed', { raw: error, error: message });
    if (UNKNOWN_SEND_CODES.has(code) || /^(?:SnowLuma)?(?:Abort|Timeout|Connection|Parse|Transport)Error$/.test(error.name)
        || error.deliveryStatus === 'unconfirmed'
        || UNCERTAIN_RECEIPT.test(message)) {
      return result('unconfirmed', { error: message });
    }
    return result('failed', { error: message });
  }
  if (receipt && typeof receipt === 'object' && ('status' in receipt || 'retcode' in receipt)) {
    return normalizeOneBotReceipt({ ok: true, status: 200 }, receipt, 'SDK send');
  }
  const messageId = confirmedMessageId(receipt);
  return messageId === null
    ? result('unconfirmed', { raw: receipt ?? null, error: 'QQ 回执缺少合法 message_id' })
    : result('sent', { messageId, data: receipt, raw: receipt });
}

export function normalizeTransportError(error) {
  return { ...normalizeSdkReceipt(null, error), raw: error ?? null };
}

export function definitelyNotSubmitted(error) {
  const code = error?.cause?.code || error?.code || error?.raw?.cause?.code || error?.raw?.code;
  return NOT_SUBMITTED_CODES.has(code);
}

function timeout(promise, ms, label) {
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`操作超时(${ms}ms)：${label}`)), ms);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

/** Shared SnowLuma SDK and OneBot HTTP send adapters with one receipt contract. */
export function createMessageTransport({
  fetchImpl = globalThis.fetch, getHttpBaseUrl, getAccessToken, sendQueue, ledger, paceHttp, onApiError
} = {}) {
  function submit(kind, id, operation, info) {
    const key = `${kind}:${id}`;
    async function deliver() {
      const delivery = await operation();
      if (delivery.status === 'sent') ledger?.record(key, delivery, info);
      return delivery;
    }
    return sendQueue ? sendQueue.enqueue(key, deliver) : deliver();
  }

  async function sendSdkNow(bot, kind, id, message, { timeoutMs = 30000, label = 'QQ 发送', beforeSubmit } = {}) {
    beforeSubmit?.();
    try {
      const signal = AbortSignal.timeout(timeoutMs);
      const send = kind === 'private'
        ? bot.sendPrivateMessage(Number(id), message, { timeoutMs, signal })
        : bot.sendGroupMessage(Number(id), message, { timeoutMs, signal });
      const receipt = await timeout(send, timeoutMs, `${label} ${kind}:${id}`);
      return normalizeSdkReceipt(receipt);
    } catch (error) {
      return normalizeTransportError(error);
    }
  }

  function sendSdk(bot, kind, id, message, options = {}) {
    return submit(kind, id, () => sendSdkNow(bot, kind, id, message, options), options.info);
  }

  async function postOneBotNow(kind, id, segments, { timeoutMs = 20000, signal, beforeSubmit } = {}) {
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private'
      ? { user_id: Number(id), message: segments }
      : { group_id: Number(id), message: segments };
    // Pacing may outlast the original session. Bind the request and start its
    // timeout only after the wait, retaining any caller cancellation.
    if (paceHttp) await paceHttp(segments);
    if (signal?.aborted) return result('failed', { error: '发送已取消' });
    beforeSubmit?.();
    const baseUrl = String(getHttpBaseUrl?.() ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const token = getAccessToken?.();
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    try {
      const response = await fetchImpl(`${baseUrl}/${action}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {})
        },
        body: JSON.stringify(params),
        signal: requestSignal
      });
      let body;
      try { body = await response.json(); }
      catch { body = null; }
      if (Number.isFinite(body?.retcode) && body.retcode !== 0) {
        onApiError?.(body.message || body.wording || `retcode ${body.retcode}`);
      }
      return normalizeOneBotReceipt(response, body, action);
    } catch (error) {
      return normalizeTransportError(error);
    }
  }

  function postOneBot(kind, id, segments, options = {}) {
    return submit(kind, id, () => postOneBotNow(kind, id, segments, options), options.info);
  }

  return { sendSdk, postOneBot };
}

export function deliveryError(delivery) {
  const error = new Error(delivery?.error || 'QQ 消息发送失败');
  error.deliveryStatus = delivery?.status || 'failed';
  error.messageId = delivery?.messageId ?? null;
  error.raw = delivery?.raw ?? null;
  return error;
}

// MCP marks a partially delivered batch as an error. Replaying its full text
// could duplicate either a confirmed message or one still awaiting a receipt.
export function toolSendBlocksFallback(message) {
  const block = message?.content?.[0];
  if (message?.isError !== true && block?.isError !== true) return true;
  let detail = block?.text ?? block?.error ?? message?.error;
  if (typeof detail === 'string') {
    try { detail = JSON.parse(detail); } catch { return false; }
  }
  return detail?.code === 'qq_delivery_incomplete' && Array.isArray(detail.results)
    && detail.results.some(item => ['sent', 'queued', 'unconfirmed'].includes(item?.status));
}

/** Common outbound message-id bookkeeping with per-conversation bounds and stable-ID dedupe. */
export function createOutboundMessageLedger({ canonicalKey = key => String(key ?? ''), limit = 40, maxConversations = 2000 } = {}) {
  const byConversation = new Map();
  const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? limit : 40;
  const safeMaxConversations = Number.isSafeInteger(maxConversations) && maxConversations > 0 ? maxConversations : 2000;

  function touch(scope, list) {
    byConversation.delete(scope);
    byConversation.set(scope, list);
    if (byConversation.size > safeMaxConversations) {
      byConversation.delete(byConversation.keys().next().value);
    }
  }

  function record(key, receipt, info = {}) {
    if (receipt?.status != null && receipt.status !== 'sent') return false;
    const messageId = confirmedMessageId({ message_id: receipt?.messageId ?? receipt?.message_id ?? receipt });
    if (messageId === null) return false;
    const scope = String(canonicalKey(key) ?? '');
    const list = byConversation.get(scope) ?? [];
    const id = String(messageId);
    const duplicate = list.find(item => item.messageId === id);
    if (duplicate) {
      duplicate.at = Date.now();
      duplicate.kind = String(info.kind ?? duplicate.kind);
      duplicate.preview = String(info.preview ?? duplicate.preview).slice(0, 60);
      list.splice(list.indexOf(duplicate), 1);
      list.push(duplicate);
      touch(scope, list);
      return false;
    }
    list.push({
      messageId: id,
      at: Date.now(),
      kind: String(info.kind ?? 'text'),
      preview: String(info.preview ?? '').slice(0, 60)
    });
    if (list.length > safeLimit) list.splice(0, list.length - safeLimit);
    touch(scope, list);
    return true;
  }

  function recent(key, count = 10) {
    const scope = String(canonicalKey(key) ?? '');
    const list = byConversation.get(scope) ?? [];
    const safeCount = Number.isFinite(count) ? Math.max(1, Math.floor(count)) : 10;
    return list.slice(-safeCount).reverse();
  }

  function remove(key, messageIds) {
    const scope = String(canonicalKey(key) ?? '');
    const list = byConversation.get(scope);
    if (!list) return 0;
    const ids = new Set((Array.isArray(messageIds) ? messageIds : [messageIds]).map(String));
    const kept = list.filter(item => !ids.has(item.messageId));
    if (kept.length) byConversation.set(scope, kept);
    else byConversation.delete(scope);
    return list.length - kept.length;
  }

  return { record, recent, remove, clear: () => byConversation.clear(), get size() { return byConversation.size; } };
}

// Separate histories for accepted events and stored chat entries. A synthetic
// entry without an ID must never suppress another entry with the same text.
export function createMessageIdHistory(limit = 500) {
  const recent = new Set();
  function has(ref) {
    if (!ref || !recent.delete(ref)) return false;
    recent.add(ref);
    return true;
  }
  function remember(ref) {
    if (!ref) return;
    recent.add(ref);
    if (recent.size > limit) recent.delete(recent.values().next().value);
  }
  return { has, remember, clear: () => recent.clear() };
}

/** Start media parsing concurrently, but commit in arrival order within a conversation. */
export function createInboundMessageQueue() {
  const tails = new Map();
  const pending = new Map();
  const accepted = createMessageIdHistory();

  async function receive(key, ref, process) {
    if (ref && (pending.has(ref) || accepted.has(ref))) return;
    const incoming = { recalled: false };
    if (ref) pending.set(ref, incoming);
    const previous = tails.get(key) ?? Promise.resolve();
    const { promise, resolve: release } = Promise.withResolvers();
    const tail = previous.then(() => promise);
    tails.set(key, tail);
    void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
    try {
      await process({ incoming, previous, release });
      accepted.remember(ref);
    } finally {
      if (ref) pending.delete(ref);
      release();
    }
  }

  function recall(ref) {
    const incoming = pending.get(ref);
    if (incoming) incoming.recalled = true;
    return !!incoming;
  }

  return { receive, recall, clearHistory: accepted.clear };
}
