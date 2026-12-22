// 重启后唤醒恢复选择：只做纯选择，不读写状态、不排定时器、不触碰真实 QQ 链路。
// 返回 { keep, next }：
//   · keep：仍需保留的唤醒（所有有效项，真正提交后才移除）；
//   · next：已到期项中按「定向优先、再最新 seq」选出的唯一一条，没有则为 null。

const ONE_HOUR_MS = 60 * 60 * 1000;

// 约定中 reason 已经去掉 @seq 与 keyword:/speaker: 动态参数，只接受这些基础类型。
const ALLOWED_WAKE_REASONS = new Set([
  'anyMessage', 'atMention', 'nameMention', 'private', 'poke',
  'videoClip', 'question', 'probability', 'keyword', 'speaker', 'bootstrap'
]);

// 与 group-wake.js 的 isDirectedWakeReason 保持一致。
const DIRECTED_WAKE_REASONS = new Set(['private', 'atMention', 'videoClip', 'poke', 'nameMention']);

const isPositiveSafeInt = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const asList = (value) => (Array.isArray(value) ? value : []);

function seqSetOf(value) {
  const out = new Set();
  if (value instanceof Set) {
    for (const seq of value) if (isPositiveSafeInt(seq)) out.add(seq);
  } else if (Array.isArray(value)) {
    for (const seq of value) if (isPositiveSafeInt(seq)) out.add(seq);
  }
  return out;
}

function activeMessagesOf(st) {
  const bySeq = new Map();
  // 待补看与未读都算「还在这条消息上」；同一 seq 以后出现的未读副本为准。
  for (const list of [st.pendingCatchup, st.unread]) {
    for (const msg of asList(list)) {
      if (msg && typeof msg === 'object' && isPositiveSafeInt(msg.seq)) bySeq.set(msg.seq, msg);
    }
  }
  return bySeq;
}

function answeredSeqsOf(st) {
  const answered = new Set();
  for (const list of [st.recentMessages, st.unread, st.pendingCatchup]) {
    for (const msg of asList(list)) {
      if (msg?.isSelf && isPositiveSafeInt(msg.inReplyToSeq)) {
        answered.add(msg.inReplyToSeq);
      }
    }
  }
  return answered;
}

/**
 * 从 st.restartWakes 里选出重启后真正可以恢复的唤醒。
 *
 * 过滤规则：按 seq 精确去重；必须仍在 unread/pendingCatchup 中；撤回、拒绝、已读、
 * 模型已见、已被 inReplyToSeq 答复、已过投递水位、自己发的、消息超过一小时、字段非法，
 * 一律丢弃。owner 只认真实消息的 isOwner，不信任队列里自带的提权声明。
 */
export function planWakeRecovery(st, now = Date.now()) {
  const at = isFiniteNumber(now) ? now : Date.now();
  const state = st && typeof st === 'object' ? st : {};
  const restartWakes = asList(state.restartWakes);
  const active = activeMessagesOf(state);
  const modelSeen = seqSetOf(state.modelSeenSeqs);
  const answered = answeredSeqsOf(state);
  const lastReadThroughSeq = isFiniteNumber(state.lastReadThroughSeq) ? state.lastReadThroughSeq : 0;
  const maxDeliveredSeq = isFiniteNumber(state.maxDeliveredSeq) ? state.maxDeliveredSeq : 0;

  const valid = [];
  const seenSeq = new Set();
  for (const item of restartWakes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const { reason, seq, owner, due } = item;
    if (typeof reason !== 'string' || !ALLOWED_WAKE_REASONS.has(reason)) continue;
    if (!isPositiveSafeInt(seq)) continue;
    if (typeof owner !== 'boolean') continue;
    if (!isPositiveSafeInt(due)) continue;
    if (seenSeq.has(seq)) continue;

    const msg = active.get(seq);
    if (!msg) continue;
    if (msg.recalled || msg.rejected || msg.address === 'declined') continue;
    if (msg.isSelf === true) continue;
    if (seq <= lastReadThroughSeq || seq <= maxDeliveredSeq) continue;
    if (modelSeen.has(seq) || answered.has(seq)) continue;
    if (!isFiniteNumber(msg.time)) continue;
    if (msg.time > at + 60000 || at - msg.time > ONE_HOUR_MS) continue;

    seenSeq.add(seq);
    // 身份以真实消息为准：队列里的 owner=true 不能给非主人消息提权。
    valid.push({ reason, seq, owner: msg.isOwner === true, due });
  }

  let next = null;
  for (const item of valid) {
    if (item.due > at) continue;
    if (!next) {
      next = item;
      continue;
    }
    const itemDirected = DIRECTED_WAKE_REASONS.has(item.reason);
    const nextDirected = DIRECTED_WAKE_REASONS.has(next.reason);
    if (itemDirected !== nextDirected) {
      if (itemDirected) next = item;
      continue;
    }
    // 同类里选最新：seq 是会话内单调序号，同 seq 已在上方去重。
    if (item.seq > next.seq) next = item;
  }

  const keep = valid;
  return { keep, next };
}
