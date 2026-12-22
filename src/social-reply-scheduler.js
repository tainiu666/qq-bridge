export function createSocialReplyScheduler(deps) {
  const {
    social,
    getState,
    log,
    boundedTimerDelay,
    randInt,
    evaluateScheduledDelivery,
    deliverPrompt,
  } = deps;
  const scheduleTimeout = deps.setTimeout ?? globalThis.setTimeout;

  function scheduleSocialReply(key, promptText, minDelay, maxDelay, label, farewell = false, media = null, guard = null) {
    const delay = boundedTimerDelay(randInt(
      boundedTimerDelay(minDelay, 2000), boundedTimerDelay(maxDelay, 8000)
    ), 2000);
    log(`社交模式：${label} ${key}，延迟 ${Math.round(delay / 1000)}s 后投递`);
    const timer = scheduleTimeout(() => {
      const timers = social.pendingTimers.get(key);
      if (timers) {
        timers.delete(timer);
        if (timers.size === 0) social.pendingTimers.delete(key);
      }
      if (guard) {
        const guards = social.pendingGuards.get(key);
        if (guards) {
          guards.delete(guard);
          if (guards.size === 0) social.pendingGuards.delete(key);
        }
        const arr = social.recentMessages.get(key) ?? [];
        let latestMessageAt = 0;
        for (const m of arr) {
          const t = Number(m?.time) || 0;
          if (t > latestMessageAt) latestMessageAt = t;
        }
        const st = social.states.get(key);
        const verdict = evaluateScheduledDelivery(guard, {
          cancelled: guard.cancelled === true,
          sessionExists: !!st,
          sessionId: String(getState().sessions?.[key] ?? ''),
          phase: st?.phase ?? '',
          latestMessageAt
        });
        if (!verdict.ok) {
          log(`社交模式：丢弃过时的${label} ${key}（${verdict.reason}）`);
          return;
        }
      }
      deliverPrompt(key, promptText, { farewell, media: media ?? [] }).catch((error) => log(`社交投递异常 ${key}: ${error?.message ?? error}`));
    }, delay);
    const timers = social.pendingTimers.get(key) ?? new Set();
    timers.add(timer);
    social.pendingTimers.set(key, timers);
    if (guard) {
      const guards = social.pendingGuards.get(key) ?? new Set();
      guards.add(guard);
      social.pendingGuards.set(key, guards);
    }
  }

  return { scheduleSocialReply };
}
