// Keep caller deadlines independent of provider failures and clear finished timers.
export async function runSearchAttempt(source, deadline, run) {
  const start = Date.now();
  const remaining = deadline - start;
  let timer;
  let result;
  if (remaining > 0) {
    try {
      result = await Promise.race([
        new Promise((resolve) => { timer = setTimeout(resolve, remaining); }),
        Promise.resolve().then(() => run(remaining))
      ]);
    } catch (error) {
      result = { ok: false, error: String(error?.message ?? error).slice(0, 140) };
    } finally {
      clearTimeout(timer);
    }
  }
  const status = result?.ok ? 'match' : (result?.status || (result ? 'error' : 'timeout'));
  return {
    result,
    attempt: { source, ok: status === 'match', status, ms: Date.now() - start,
      error: result?.error || (status === 'timeout' ? '超时' : '') }
  };
}
