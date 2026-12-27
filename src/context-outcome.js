// 回复结果归并与回复任务匹配：纯函数、无 IO、不读取时间或配置。

const RESULT_STATUSES = new Set(['sent', 'queued', 'unconfirmed', 'failed']);
const isSeq = value => Number.isSafeInteger(value) && value > 0;
const isObject = value => value !== null && typeof value === 'object';

export function replyOutcome(results) {
  if (!Array.isArray(results) || results.length === 0) return 'unknown';
  let sent = 0;
  let indexed = 0;
  const seen = new Set();
  for (const item of results) {
    if (!isObject(item) || !RESULT_STATUSES.has(item.status)) return 'unknown';
    if (item.status === 'unconfirmed' || item.status === 'queued') return 'unknown';
    if (item.status === 'sent') sent += 1;
    if (item.index !== undefined) {
      if (!isSeq(item.index) || seen.has(item.index)) return 'unknown';
      seen.add(item.index);
      indexed += 1;
    }
  }
  // 缺项：index 只覆盖了部分条目，或未连续覆盖 1..n。
  if (indexed !== 0 && (indexed !== results.length || Math.max(...seen) !== results.length)) return 'unknown';
  return sent > 0 ? 'confirmed' : 'failed';
}

export function matchReplyTasks(tasks, audience, recent) {
  if (!Array.isArray(tasks) || !isObject(audience)) return [];
  // 只认桥接 seq；audience.targetId/quoteId 是 QQ messageId，不能拿来比对。
  const refs = new Set([audience.seq, audience.targetSeq].filter(isSeq));
  if (refs.size === 0) return [];
  const messages = Array.isArray(recent) ? recent : [];
  const senderOf = seq => {
    const message = messages.find(item => isObject(item) && item.seq === seq);
    return message && message.userId != null ? String(message.userId) : null;
  };
  const audienceUser = audience.userId != null ? String(audience.userId) : null;
  const sameUser = (a, b) => a !== null && b !== null && a === b;
  const result = [];
  for (const task of tasks) {
    if (!isObject(task) || !isSeq(task.targetSeq)) continue;
    const { targetSeq } = task;
    const updateSeq = isSeq(task.updateSeq) && task.updateSeq > targetSeq ? task.updateSeq : null;
    let matched = false;
    if (refs.has(targetSeq)) {
      const targetUser = senderOf(targetSeq);
      matched = audienceUser === null || targetUser === null || targetUser === audienceUser;
    } else if (updateSeq !== null && refs.has(updateSeq)) {
      const targetUser = senderOf(targetSeq);
      const updateUser = senderOf(updateSeq);
      matched = sameUser(targetUser, updateUser) && (audienceUser === null || updateUser === audienceUser);
    }
    if (matched && !result.includes(targetSeq)) result.push(targetSeq);
  }
  return result;
}
