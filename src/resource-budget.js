import { mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, isAbsolute } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// Each slot has its own empty SQLite file. An uncommitted write transaction
// reserves it until close, including OS cleanup on abrupt process termination.
function reserve(directory, name, limit) {
  const { DatabaseSync } = require('node:sqlite');
  for (let i = 0; i < limit; i++) {
    const db = new DatabaseSync(join(directory, name + '-' + i + '.sqlite'));
    try {
      db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
      return () => db.close();
    } catch (error) {
      db.close();
      if (error.errcode !== 5 && error.errcode !== 6) throw error;
    }
  }
}

function localResourceDirectory() {
  if (process.env.QQB_RESOURCE_DIR !== undefined) return process.env.QQB_RESOURCE_DIR;
  if (process.env.QQ_BRIDGE_TEST_LIVE === '0') return;
  const root = new URL('../state/performance/', import.meta.url);
  if (existsSync(new URL('shared-slots.enabled', root))) return fileURLToPath(new URL('slots/', root));
}

export function createBudget(limit, name = '', directory = name ? localResourceDirectory() : undefined) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('invalid resource limit');
  const shared = Boolean(directory && name);
  if (shared) {
    if (!isAbsolute(directory) || !/^[a-z0-9-]+$/.test(name)) throw Error('invalid shared resource location');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  let active = 0, peak = 0, retry;
  const listeners = new Set();
  const stats = { shared, collisions: 0, queued: 0, rejected: 0, cancelled: 0, maxWaitMs: 0 };
  function notify() {
    clearTimeout(retry);
    retry = null;
    for (const wake of listeners) queueMicrotask(wake);
  }
  function tryAcquire() {
    if (active >= limit) return null;
    const release = shared ? reserve(directory, name, limit) : null;
    if (shared && !release) {
      stats.collisions++;
      retry ??= setTimeout(notify, 150);
      return null;
    }
    peak = Math.max(peak, ++active);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      active--;
      try { release?.(); } finally { notify(); }
    };
  }
  const budget = {
    tryAcquire, get full() { return active >= limit; },
    onAvailable(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    snapshot: () => ({ active, peak, limit }),
    pressure: () => ({ ...stats, pending: waiters.get(budget)?.size ?? 0 }),
  };
  counters.set(budget, stats);
  return budget;
}
const counters = new WeakMap();

export const DOWNLOAD_LIMIT = 8;
export const downloadBudget = createBudget(DOWNLOAD_LIMIT, 'download');
export const transcodeBudget = createBudget(3, 'transcode');

export function runBounded(budget, work, { signal, pending = 64 } = {}) {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const release = budget.tryAcquire();
  if (release) return execute(work, release);
  const queue = waiters.get(budget) ?? new Set();
  const stats = counters.get(budget);
  if (queue.size >= pending) {
    if (stats) stats.rejected++;
    return Promise.reject(Object.assign(new Error('资源队列已满'), { code: 'QUEUE_FULL' }));
  }
  if (stats) stats.queued++;
  const started = performance.now();
  waiters.set(budget, queue);
  return new Promise((resolve, reject) => {
    const remove = () => {
      queue.delete(wake);
      if (stats) stats.maxWaitMs = Math.max(stats.maxWaitMs, Math.ceil(performance.now() - started));
      unsubscribe();
      signal?.removeEventListener('abort', abort);
    };
    const abort = () => { if (stats) stats.cancelled++; remove(); reject(signal.reason); };
    const wake = () => {
      if (!queue.has(wake) || queue.values().next().value !== wake) return;
      let done;
      try { done = budget.tryAcquire(); } catch (error) {
        remove();
        reject(error);
        if (queue.size) queueMicrotask(queue.values().next().value);
        return;
      }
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

// Call from the timeout handler. The close event still owns normal settlement.
export function terminateAndWait(child, onMissingClose, signal = 'SIGKILL', graceMs = 5000) {
  const timer = setTimeout(onMissingClose, graceMs);
  child.once('close', () => clearTimeout(timer));
  try { child.kill(signal); } catch { /* error or close may follow */ }
  return timer;
}
