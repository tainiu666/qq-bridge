/** Create a per-attempt id so an old restart report cannot finish a new poll. */
export function makeRestartAttempt(now = Date.now(), rand = Math.random) {
  const tail = Math.floor(Math.abs(Number(rand())) * 36 ** 4).toString(36).padStart(4, '0');
  return 'a-' + Number(now).toString(36) + '-' + tail.slice(-4);
}

/** Return a bounded, validated view of the latest restart-task submission. */
export function restartLaunchView(raw, now = Date.now(), staleMs = 10 * 60 * 1000) {
  if (!raw || typeof raw !== 'object') return null;
  const at = Number(raw.at);
  if (!Number.isFinite(at) || at <= 0) return null;
  const age = now - at;
  if (age < 0 || age > staleMs) return null;
  const attempt = typeof raw.attempt === 'string' && /^[a-z0-9-]{1,40}$/.test(raw.attempt) ? raw.attempt : null;
  return {
    attempt,
    ok: raw.ok === true,
    error: typeof raw.error === 'string' ? raw.error.slice(0, 300) : '',
    at
  };
}
