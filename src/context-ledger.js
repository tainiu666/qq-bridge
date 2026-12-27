const TTL = 10 * 60 * 1000;
const MAX_TASKS = 32;
const STATUSES = new Set(['waiting', 'sending', 'confirmed', 'unknown', 'failed', 'cancelled', 'abandoned']);
const TERMINAL = new Set(['confirmed', 'unknown', 'failed', 'cancelled', 'abandoned']);

const isSeq = (v) => Number.isSafeInteger(v) && v > 0;
const isTime = (v) => Number.isSafeInteger(v) && v >= 0;
const isTask = (t, now) =>
  t !== null && typeof t === 'object' && !Array.isArray(t) &&
  isSeq(t.targetSeq) && isSeq(t.updateSeq) && t.updateSeq > t.targetSeq &&
  typeof t.owner === 'boolean' && isTime(t.at) && isTime(t.updatedAt) &&
  t.updatedAt >= t.at && t.updatedAt <= now && now - t.at < TTL &&
  Number.isInteger(t.blocks) && t.blocks >= 1 && t.blocks <= 99 &&
  (t.attempts === 0 || t.attempts === 1) && STATUSES.has(t.status);
const pick = (t) => ({
  targetSeq: t.targetSeq, updateSeq: t.updateSeq, owner: t.owner, at: t.at,
  updatedAt: t.updatedAt, blocks: t.blocks, attempts: t.attempts, status: t.status,
});

export function normalizeReplyTasks(value, now = Date.now()) {
  if (!Array.isArray(value) || !isTime(now)) return [];
  const byTarget = new Map();
  for (const raw of value) {
    if (!isTask(raw, now)) continue;
    const t = pick(raw);
    const prev = byTarget.get(t.targetSeq);
    if (!prev) { byTarget.set(t.targetSeq, t); continue; }
    const terminal = TERMINAL.has(t.status);
    const prevTerminal = TERMINAL.has(prev.status);
    if (terminal !== prevTerminal) {
      if (terminal) byTarget.set(t.targetSeq, t);
    } else if (t.updateSeq > prev.updateSeq || (t.updateSeq === prev.updateSeq && t.updatedAt > prev.updatedAt)) {
      byTarget.set(t.targetSeq, t);
    }
  }
  return [...byTarget.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt || b.at - a.at || b.targetSeq - a.targetSeq)
    .slice(0, MAX_TASKS);
}

export function blockReply(tasks, params = {}, now = Date.now()) {
  const { targetSeq, updateSeq, owner } = params ?? {};
  const list = normalizeReplyTasks(tasks, now);
  if (!isTime(now) || !isSeq(targetSeq) || !isSeq(updateSeq) || updateSeq <= targetSeq || typeof owner !== 'boolean') {
    return list;
  }
  const i = list.findIndex((t) => t.targetSeq === targetSeq);
  if (i < 0) {
    list.push({ targetSeq, updateSeq, owner, at: now, updatedAt: now, blocks: 1, attempts: 0, status: 'waiting' });
  } else {
    const old = list[i];
    if (!TERMINAL.has(old.status) && old.status !== 'sending' && updateSeq > old.updateSeq) {
      list[i] = { ...old, updateSeq, updatedAt: now, blocks: Math.min(99, old.blocks + 1) };
    }
  }
  return normalizeReplyTasks(list, now);
}
