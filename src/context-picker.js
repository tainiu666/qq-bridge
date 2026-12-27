const TTL_MS = 10 * 60 * 1000;
const STATUSES = new Set(['waiting', 'sending', 'confirmed', 'unknown', 'failed', 'cancelled', 'abandoned']);

function positiveSeq(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function timeMs(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function running(value) {
  if (!value) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value.size === 'number') return value.size > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

function validTask(task) {
  return Boolean(task) && typeof task === 'object' &&
    positiveSeq(task.targetSeq) && positiveSeq(task.updateSeq) && task.updateSeq > task.targetSeq &&
    typeof task.owner === 'boolean' && timeMs(task.at) && timeMs(task.updatedAt) &&
    Number.isInteger(task.blocks) && task.blocks >= 1 && task.blocks <= 99 &&
    (task.attempts === 0 || task.attempts === 1) && STATUSES.has(task.status);
}

function targetMatches(task, messages) {
  const target = messages.find((message) => message && message.seq === task.targetSeq);
  return Boolean(target) && !target.recalled && target.isOwner === task.owner;
}

function yields(st) {
  if (st.pendingWakeTimer || st.catchupNeeded) return true;
  return ['dispatchingWakes', 'pendingWakeReasons', 'rateLimitRetries', 'restartWakes']
    .some((key) => running(st[key]));
}

/** 只读挑选唯一可执行的回复复核任务；不修改 st，也不发送消息。 */
export function pickReplyReview(st, now = Date.now()) {
  if (!st || typeof st !== 'object' || !Number.isFinite(now) || !Array.isArray(st.replyTasks)) return null;
  if (yields(st)) return null;
  const messages = Array.isArray(st.recentMessages) ? st.recentMessages
    : Array.isArray(st.messages) ? st.messages : [];
  const candidates = st.replyTasks.filter((task) =>
    validTask(task) && task.status === 'waiting' && task.attempts === 0 &&
    Number.isFinite(task.due) && task.due <= now && now < task.at + TTL_MS &&
    targetMatches(task, messages)
  );
  candidates.sort((a, b) => a.at - b.at || a.targetSeq - b.targetSeq);
  return candidates[0] ?? null;
}
