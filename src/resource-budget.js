// Per-process capacity. Admission is synchronous so a caller can persist a queued
// receipt BEFORE any external work starts. Lease release is idempotent.
export function createBudget(limit) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('invalid resource limit');
  let active = 0, peak = 0;
  const listeners = new Set();
  function tryAcquire() {
    if (active >= limit) return null;
    peak = Math.max(peak, ++active);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      active--;
      for (const wake of listeners) queueMicrotask(wake);
    };
  }
  return {
    tryAcquire, get full() { return active >= limit; },
    onAvailable(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    snapshot: () => ({ active, peak, limit }),
  };
}

export const downloadBudget = createBudget(4);
export const transcodeBudget = createBudget(2);

export function runBounded(budget, work, { signal, pending = 64 } = {}) {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const release = budget.tryAcquire();
  if (release) return execute(work, release);
  const queue = waiters.get(budget) ?? new Set();
  if (queue.size >= pending) return Promise.reject(Object.assign(new Error('资源队列已满'), { code: 'QUEUE_FULL' }));
  waiters.set(budget, queue);
  return new Promise((resolve, reject) => {
    const remove = () => {
      queue.delete(wake);
      unsubscribe();
      signal?.removeEventListener('abort', abort);
    };
    const abort = () => { remove(); reject(signal.reason); };
    const wake = () => {
      if (!queue.has(wake) || queue.values().next().value !== wake) return;
      const done = budget.tryAcquire();
      if (!done) return;
      remove();
      execute(work, done).then(resolve, reject);
    };
    queue.add(wake);
    const unsubscribe = budget.onAvailable(wake);
    signal?.addEventListener('abort', abort, { once: true });
  });
}
const waiters = new WeakMap();

async function execute(work, release) {
  try { return await work(); } finally { release(); }
}
