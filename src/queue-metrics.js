// Shared, memory-bounded queue telemetry for the message send / prompt queues.
// Only numeric aggregates and timestamps are kept; message bodies and session
// identifiers are never stored.

const DEFAULT_WINDOW_SIZE = 256;
const DEFAULT_QUEUE_NAMES = ['message-prompt', 'message-send'];

function ring() {
  return { values: [], next: 0 };
}

function pushSample(buffer, value, limit) {
  if (buffer.values.length < limit) {
    buffer.values.push(value);
    return;
  }
  buffer.values[buffer.next] = value;
  buffer.next = (buffer.next + 1) % limit;
}

function percentile95(values) {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const rank = Math.ceil(sorted.length * 0.95) - 1;
  return sorted[Math.max(0, rank)];
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

export function createQueueMetrics({ now = () => Date.now(), windowSize = DEFAULT_WINDOW_SIZE, queues = DEFAULT_QUEUE_NAMES } = {}) {
  const limit = Number.isInteger(windowSize) && windowSize > 0 ? windowSize : DEFAULT_WINDOW_SIZE;
  const byName = new Map();

  function ensure(name) {
    const queueName = String(name);
    let state = byName.get(queueName);
    if (!state) {
      state = {
        waiting: 0,
        running: 0,
        enqueued: 0,
        started: 0,
        succeeded: 0,
        failed: 0,
        cancelled: 0,
        peakBacklog: 0,
        peakRunning: 0,
        waitTotal: 0,
        waitPeak: 0,
        execTotal: 0,
        execPeak: 0,
        waits: ring(),
        execs: ring(),
      };
      byName.set(queueName, state);
    }
    return state;
  }

  for (const name of Array.isArray(queues) ? queues : []) ensure(name);

  function enqueue(name) {
    const state = ensure(name);
    state.waiting += 1;
    state.enqueued += 1;
    if (state.waiting > state.peakBacklog) state.peakBacklog = state.waiting;
    return { name: String(name), waitingSince: now() };
  }

  function start(handle) {
    const state = ensure(handle.name);
    const startedAt = now();
    if (state.waiting > 0) state.waiting -= 1;
    state.running += 1;
    state.started += 1;
    if (state.running > state.peakRunning) state.peakRunning = state.running;
    const waited = Math.max(0, startedAt - handle.waitingSince);
    state.waitTotal += waited;
    if (waited > state.waitPeak) state.waitPeak = waited;
    pushSample(state.waits, waited, limit);
    return { name: handle.name, startedAt };
  }

  function finish(handle, outcome) {
    const state = ensure(handle.name);
    const finishedAt = now();
    if (state.running > 0) state.running -= 1;
    const elapsed = Math.max(0, finishedAt - handle.startedAt);
    state.execTotal += elapsed;
    if (elapsed > state.execPeak) state.execPeak = elapsed;
    pushSample(state.execs, elapsed, limit);
    if (outcome === 'failure') state.failed += 1;
    else if (outcome === 'cancelled') state.cancelled += 1;
    else state.succeeded += 1;
  }

  function cancelWaiting(handle) {
    const state = ensure(handle.name);
    if (state.waiting > 0) state.waiting -= 1;
    state.cancelled += 1;
  }

  function snapshot() {
    const queuesOut = {};
    for (const name of [...byName.keys()].sort()) {
      const s = byName.get(name);
      queuesOut[name] = {
        backlog: s.waiting,
        running: s.running,
        peakBacklog: s.peakBacklog,
        peakRunning: s.peakRunning,
        enqueued: s.enqueued,
        started: s.started,
        succeeded: s.succeeded,
        failed: s.failed,
        cancelled: s.cancelled,
        completed: s.succeeded + s.failed + s.cancelled,
        waitingMs: {
          total: s.waitTotal,
          peak: s.waitPeak,
          p95: percentile95(s.waits.values),
          samples: s.waits.values.length,
        },
        executionMs: {
          total: s.execTotal,
          peak: s.execPeak,
          p95: percentile95(s.execs.values),
          samples: s.execs.values.length,
        },
      };
    }
    return deepFreeze({
      at: now(),
      windowSize: limit,
      queues: queuesOut,
    });
  }

  return { enqueue, start, finish, cancelWaiting, snapshot };
}

export const defaultQueueMetrics = createQueueMetrics();

export function queueMetricsSnapshot() {
  return defaultQueueMetrics.snapshot();
}
