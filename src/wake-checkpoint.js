import { SEQ_WAKE_BASES, isDirectedWakeReason, wakePriority, wakeReasonBase, wakeReasonSeq } from './group-wake.js';

const allowed = new Set([...SEQ_WAKE_BASES, 'bootstrap', 'poke']);

// 仅从已有调度记录提取触发信息。序号必须仍有对应消息，不能凭未读量生成任务。
export function captureWakeCheckpoint(st, now = Date.now()) {
  if (!st || !(st.restartWakes?.length || st.pendingWakeTimer || st.pendingWakeReasons?.length ||
      st.rateLimitRetries?.size || st.dispatchingWakes?.size)) return [];
  const eligible = new Map();
  for (const list of [st.unread, st.pendingCatchup]) {
    for (const m of list ?? []) {
      if (!m || m.isSelf || m.recalled || m.rejected || m.address === 'declined' ||
          m.seq <= (st.lastReadThroughSeq || 0) || m.seq <= (st.maxDeliveredSeq || 0) ||
          st.modelSeenSeqs?.has?.(m.seq)) continue;
      eligible.set(m.seq, m);
    }
  }
  const bySeq = new Map();
  function add(item, owner = item?.owner, due = item?.due) {
    if (typeof item?.reason !== 'string' || !Number.isSafeInteger(due) || due <= 0) return;
    const raw = item.reason.trim();
    const reason = wakeReasonBase(raw);
    const seq = item.seq ?? wakeReasonSeq(raw);
    if (!allowed.has(reason) || !Number.isSafeInteger(seq) || seq <= 0 || !eligible.has(seq)) return;
    const prior = bySeq.get(seq);
    if (prior) {
      const rank = r => Number(isDirectedWakeReason(r)) * 1000 + wakePriority(r);
      if (rank(reason) < rank(prior.reason) || rank(reason) === rank(prior.reason) && due >= prior.due) return;
    }
    bySeq.set(seq, { reason, seq, owner: owner === true, due });
  }
  for (const item of st.restartWakes ?? []) add(item);
  if (st.pendingWakeTimer) add({ ...st.pendingWakeTrigger, reason: st.pendingWakeReason, due: st.pendingWakeDueAt });
  for (const item of st.pendingWakeReasons ?? []) {
    add(item, item?.owner, item?.due ?? eligible.get(item?.seq)?.time ?? now);
  }
  for (const [lane, item] of st.rateLimitRetries ?? []) add(item, lane.endsWith(':owner'));
  // 限频记录的到期时刻优先于同一消息刚进入调度时的时间。
  for (const item of st.dispatchingWakes?.values() ?? []) {
    if (!bySeq.has(item.seq)) add(item);
  }
  return [...bySeq.values()].sort((a, b) => a.due - b.due || b.seq - a.seq).slice(0, 20);
}
