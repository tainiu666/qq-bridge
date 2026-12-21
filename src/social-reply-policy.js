// 主动社交排程的纯策略守卫：只判断「到点时这条排程还能不能发」，不碰定时器、文件、网络与日志。
// 桥接在真正 setTimeout 前创建 guard，延时触发时用当前状态重新核对：
//   · 会话被清理/退租（sessionExists=false 或 sessionId 变了）；
//   · 排程被 cancelSocialTimers/leaveActive 取消（cancelled=true）；
//   · 延时期间群里来了新消息（latestMessageAt 变大）或阶段已变化；
// 任一命中就丢弃这条过时的主动排程，避免旧话题在别人已经聊起来之后突然插嘴。
// 普通回应/冷场试探/收尾退场不走这道主动守卫（kind 不是 proactive），保持原有回访语义。

/** 排程类型：只有 proactive 会受「新消息/阶段变化」守卫约束。 */
export const SOCIAL_SCHEDULE_KINDS = Object.freeze({
  proactive: 'proactive',
  reply: 'reply',
  probe: 'probe',
  exit: 'exit',
});

/** 排程发起时拍的只读快照；cancelled 由取消路径置位。 */
export function createScheduledGuard({
  kind = SOCIAL_SCHEDULE_KINDS.reply,
  key = '',
  sessionId = '',
  phase = '',
  latestMessageAt = 0,
  now = Date.now(),
} = {}) {
  return {
    kind: String(kind || SOCIAL_SCHEDULE_KINDS.reply),
    key: String(key || ''),
    sessionId: String(sessionId || ''),
    phase: String(phase || ''),
    latestMessageAt: Number(latestMessageAt) || 0,
    scheduledAt: Number(now) || Date.now(),
    cancelled: false,
  };
}

export function cancelScheduledGuard(guard) {
  if (guard && typeof guard === 'object') guard.cancelled = true;
  return guard;
}

/**
 * 到点投递前复核。
 * current: { cancelled, sessionExists, sessionId, phase, latestMessageAt }
 * @returns {{ok: boolean, reason: string}}
 */
export function evaluateScheduledDelivery(guard, current = {}) {
  if (!guard || typeof guard !== 'object') return { ok: true, reason: '' };
  if (guard.cancelled === true || current.cancelled === true) return { ok: false, reason: 'cancelled' };
  if (current.sessionExists === false) return { ok: false, reason: 'session-gone' };
  if (guard.sessionId && current.sessionId !== undefined && String(current.sessionId || '') !== guard.sessionId) {
    return { ok: false, reason: 'session-changed' };
  }
  if (guard.kind !== SOCIAL_SCHEDULE_KINDS.proactive) return { ok: true, reason: '' };
  if (String(current.phase ?? '') !== guard.phase) return { ok: false, reason: 'phase-changed' };
  const latest = Number(current.latestMessageAt) || 0;
  if (latest > guard.latestMessageAt) return { ok: false, reason: 'new-message' };
  return { ok: true, reason: '' };
}
