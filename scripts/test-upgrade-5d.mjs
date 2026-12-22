import assert from 'node:assert/strict';
import { createQueueMetrics, defaultQueueMetrics, queueMetricsSnapshot } from '../src/queue-metrics.js';
import { createMessageSendQueue } from '../src/message-send-queue.js';
import { createMessagePromptQueue } from '../src/message-prompt-queue.js';

function makeClock(start) {
  let current = start;
  return { now: () => current, tick(ms) { current += ms; } };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

const passed = [];
async function check(name, fn) {
  try {
    await fn();
    passed.push(name);
    process.stdout.write(`ok - ${name}\n`);
  } catch (error) {
    process.stderr.write(`not ok - ${name}\n`);
    throw error;
  }
}

function makePromptDeps(metrics, overrides = {}) {
  const promptQueues = new Map();
  const counts = { submit: 0, retry: 0, audit: 0, failureReport: 0 };
  const deps = {
    isSessionAllowedInCurrentMode: () => true,
    socialV2: { paused: false, conversations: new Map() },
    cfg: { socialV2: { enabled: true } },
    releasePendingWakeKey: () => {},
    disarmPendingWakeLease: () => {},
    slotKeyForScope: (key) => String(key),
    baseKeyOfConv: (key) => String(key),
    queued: new Map(),
    QUEUE_MAX: 10,
    log: () => {},
    ensureSession: async (key) => `session:${key}`,
    enqueueForRetry: () => { counts.retry += 1; },
    getSocialV2State: () => ({ agentToken: 'token', bootstrapSent: true, needsSessionBootstrap: false, messages: [], recent: [] }),
    wakeReasonSeq: () => 0,
    buildWakePromptSafeV2: (key, reason) => `wake:${reason}`,
    buildWakeSnapshotV2: () => null,
    v2ToolEnabled: () => false,
    usesCompactGroupWakeV2: () => false,
    isDirectedWakeReason: () => false,
    scopeOwnerFor: () => false,
    groupOwnerOpeningV2: () => '',
    hotTrendHint: () => '',
    withSlangContext: (text) => text,
    resolveMediaList: async () => [],
    forwardHintsForWake: async () => ({ texts: [], media: [] }),
    isCurrentSession: () => true,
    social: { exitingSessions: new Set() },
    submitBridgePrompt: async () => ({ result: { ok: true, value: {} } }),
    shouldAuditKey: () => false,
    SENSITIVE_RE: /TOKEN/,
    reportTurnFailure: async () => { counts.failureReport += 1; },
    canonicalV2Key: (key) => String(key),
    noteModelMessagesV2: () => {},
    saveSocialV2State: () => {},
    auditAndSend: async () => { counts.audit += 1; },
    mdToPlain: (text) => text,
    promptQueues,
    metrics,
    dshReady: true,
    currentMode: 'normal',
    ...overrides,
  };
  return { deps, promptQueues, counts };
}

async function main() {
  await check('queue-metrics counts waiting/execution/backlog/peak/outcomes', async () => {
    const clock = makeClock(1000);
    const metrics = createQueueMetrics({ now: clock.now, windowSize: 4 });
    const h1 = metrics.enqueue('message-prompt');
    clock.tick(100);
    const e1 = metrics.start(h1);
    clock.tick(50);
    metrics.finish(e1, 'success');
    clock.tick(10);
    const h2 = metrics.enqueue('message-prompt');
    const h3 = metrics.enqueue('message-prompt');
    clock.tick(30);
    const e2 = metrics.start(h2);
    clock.tick(20);
    metrics.finish(e2, 'failure');
    metrics.cancelWaiting(h3);
    clock.tick(5);
    const snap = metrics.snapshot();
    const q = snap.queues['message-prompt'];
    assert.equal(q.backlog, 0);
    assert.equal(q.running, 0);
    assert.equal(q.peakBacklog, 2);
    assert.equal(q.peakRunning, 1);
    assert.equal(q.enqueued, 3);
    assert.equal(q.started, 2);
    assert.equal(q.succeeded, 1);
    assert.equal(q.failed, 1);
    assert.equal(q.cancelled, 1);
    assert.equal(q.completed, 3);
    assert.equal(q.waitingMs.total, 130);
    assert.equal(q.waitingMs.peak, 100);
    assert.equal(q.waitingMs.samples, 2);
    assert.equal(q.waitingMs.p95, 100);
    assert.equal(q.executionMs.total, 70);
    assert.equal(q.executionMs.peak, 50);
    assert.equal(q.executionMs.samples, 2);
    assert.equal(q.executionMs.p95, 50);
    assert.equal(snap.at, 1215);
    assert.equal(snap.windowSize, 4);

    const cm = createQueueMetrics({ now: clock.now });
    const ch = cm.enqueue('x');
    const ce = cm.start(ch);
    cm.finish(ce, 'cancelled');
    const x = cm.snapshot().queues.x;
    assert.equal(x.cancelled, 1);
    assert.equal(x.succeeded, 1 - 1);
    assert.equal(x.running, 0);
  });

  await check('queue-metrics bounded window p95 and immutable snapshot without identifiers', async () => {
    const clock = makeClock(5000);
    const metrics = createQueueMetrics({ now: clock.now, windowSize: 3 });
    for (const [waitMs, execMs] of [[10, 1], [20, 2], [30, 3], [40, 4], [50, 5]]) {
      const h = metrics.enqueue('message-send');
      clock.tick(waitMs);
      const e = metrics.start(h);
      clock.tick(execMs);
      metrics.finish(e, 'success');
    }
    const q = metrics.snapshot().queues['message-send'];
    assert.equal(q.waitingMs.samples, 3);
    assert.equal(q.executionMs.samples, 3);
    assert.equal(q.waitingMs.p95, 50);
    assert.equal(q.executionMs.p95, 5);
    assert.equal(q.waitingMs.peak, 50);
    assert.equal(q.executionMs.peak, 5);

    const snap = metrics.snapshot();
    assert.equal(Object.isFrozen(snap), true);
    assert.equal(Object.isFrozen(snap.queues), true);
    assert.equal(Object.isFrozen(q), true);
    assert.equal(Object.isFrozen(q.waitingMs), true);
    assert.equal(Object.isFrozen(q.executionMs), true);
    assert.throws(() => { snap.queues['message-send'].succeeded = 99; }, TypeError);
    const text = JSON.stringify(snap);
    assert.equal(text.includes('conv-secret'), false);
    assert.deepEqual(Object.keys(q).sort(), [
      'backlog', 'cancelled', 'completed', 'enqueued', 'executionMs', 'failed',
      'peakBacklog', 'peakRunning', 'running', 'started', 'succeeded', 'waitingMs',
    ]);

    const def = queueMetricsSnapshot();
    assert.equal(typeof def, 'object');
    assert.equal(Object.isFrozen(def), true);
    assert.ok(def.queues['message-prompt']);
    assert.ok(def.queues['message-send']);
    // 两次采样可能跨毫秒。单独检查采样时间，完整比较其余快照字段。
    const { at, ...data } = def;
    const { at: directAt, ...directData } = defaultQueueMetrics.snapshot();
    assert.ok(Number.isFinite(at) && Number.isFinite(directAt));
    assert.deepEqual(data, directData);
  });

  await check('send queue keeps per-key order, parallel keys, nested sends, detached sends and metrics', async () => {
    const clock = makeClock(10000);
    const metrics = createQueueMetrics({ now: clock.now, windowSize: 8 });
    const queue = createMessageSendQueue({ metrics });
    const gateA = deferred();
    const gateB = deferred();
    const order = [];
    let nestedValue;
    let detachedPromise;
    const p1 = queue.enqueue('conv-secret-a', async () => {
      order.push('a1-start');
      nestedValue = await queue.enqueue('conv-secret-a', async () => {
        order.push('a1-nested');
        return 'nested-ok';
      });
      order.push('a1-wait-gate');
      detachedPromise = queue.runDetached(() => queue.enqueue('conv-secret-a', async () => {
        order.push('a1-detached');
        return 'detached-ok';
      }));
      await gateA.promise;
      order.push('a1-end');
      return 'a1';
    });
    const p2 = queue.enqueue('conv-secret-a', async () => {
      order.push('a2');
      return 'a2';
    });
    const p3 = queue.enqueue('conv-secret-b', async () => {
      order.push('b1-start');
      await gateB.promise;
      order.push('b1-end');
      return 'b1';
    });
    await tick();
    assert.equal(order.includes('a1-end'), false);
    assert.equal(order.includes('a2'), false);
    assert.equal(order.includes('b1-end'), false);
    assert.ok(order.indexOf('a1-start') < order.indexOf('b1-start'));
    assert.ok(order.indexOf('a1-nested') < order.indexOf('a1-wait-gate'));
    const during = metrics.snapshot().queues['message-send'];
    assert.equal(during.running, 2);
    assert.equal(during.backlog, 2);
    assert.equal(during.peakBacklog, 3);
    assert.equal(during.peakRunning, 2);

    clock.tick(150);
    gateA.resolve();
    assert.equal(await p1, 'a1');
    assert.equal(nestedValue, 'nested-ok');
    assert.equal(await p2, 'a2');
    assert.equal(await detachedPromise, 'detached-ok');
    assert.deepEqual(order.slice(-3), ['a1-end', 'a2', 'a1-detached']);
    gateB.resolve();
    assert.equal(await p3, 'b1');
    assert.equal(order[order.length - 1], 'b1-end');

    let snap = metrics.snapshot().queues['message-send'];
    assert.equal(snap.enqueued, 4);
    assert.equal(snap.started, 4);
    assert.equal(snap.succeeded, 4);
    assert.equal(snap.failed, 0);
    assert.equal(snap.cancelled, 0);
    assert.equal(snap.backlog, 0);
    assert.equal(snap.running, 0);
    assert.equal(snap.peakBacklog, 3);
    assert.equal(snap.peakRunning, 2);
    assert.equal(snap.waitingMs.total, 300);
    assert.equal(snap.waitingMs.peak, 150);
    assert.equal(snap.waitingMs.p95, 150);
    assert.equal(snap.executionMs.total, 300);
    assert.equal(snap.executionMs.peak, 150);
    assert.equal(snap.executionMs.p95, 150);

    await assert.rejects(queue.enqueue('conv-secret-c', async () => {
      clock.tick(7);
      throw new Error('boom');
    }), /boom/);
    assert.equal(await queue.enqueue('conv-secret-c', async () => 'after'), 'after');
    snap = metrics.snapshot().queues['message-send'];
    assert.equal(snap.failed, 1);
    assert.equal(snap.succeeded, 5);
    assert.equal(snap.backlog, 0);
    assert.equal(snap.running, 0);
    await tick();
    assert.equal(queue.size, 0);
    assert.equal(JSON.stringify(metrics.snapshot()).includes('conv-secret'), false);
  });

  await check('prompt queue keeps per-key order, parallel keys, fake-clock metrics and success outcome', async () => {
    const clock = makeClock(20000);
    const metrics = createQueueMetrics({ now: clock.now, windowSize: 8 });
    const gates = {
      'session:group:1': [deferred(), deferred()],
      'session:group:2': [deferred()],
    };
    const positions = new Map();
    const calls = [];
    const { deps } = makePromptDeps(metrics, {
      submitBridgePrompt: async (sessionId) => {
        const list = gates[sessionId];
        const index = positions.get(sessionId) ?? 0;
        positions.set(sessionId, index + 1);
        calls.push(`start:${sessionId}:${index}`);
        await list[index].promise;
        calls.push(`end:${sessionId}:${index}`);
        return { result: { ok: true, value: {} } };
      },
    });
    const promptQueue = createMessagePromptQueue(deps);
    const a = promptQueue.deliverPrompt('group:1', 'first', {});
    const b = promptQueue.deliverPrompt('group:1', 'second', {});
    const c = promptQueue.deliverPrompt('group:2', 'other', {});
    await tick();
    assert.deepEqual(calls, ['start:session:group:1:0', 'start:session:group:2:0']);
    clock.tick(40);
    gates['session:group:1'][0].resolve();
    assert.deepEqual(await a, { ok: true, command: false });
    await tick();
    assert.deepEqual(calls, ['start:session:group:1:0', 'start:session:group:2:0', 'end:session:group:1:0', 'start:session:group:1:1']);
    clock.tick(10);
    gates['session:group:1'][1].resolve();
    assert.deepEqual(await b, { ok: true, command: false });
    clock.tick(5);
    gates['session:group:2'][0].resolve();
    assert.deepEqual(await c, { ok: true, command: false });
    assert.deepEqual(calls, [
      'start:session:group:1:0', 'start:session:group:2:0',
      'end:session:group:1:0', 'start:session:group:1:1',
      'end:session:group:1:1', 'end:session:group:2:0',
    ]);
    const snap = metrics.snapshot().queues['message-prompt'];
    assert.equal(snap.enqueued, 3);
    assert.equal(snap.started, 3);
    assert.equal(snap.succeeded, 3);
    assert.equal(snap.failed, 0);
    assert.equal(snap.cancelled, 0);
    assert.equal(snap.backlog, 0);
    assert.equal(snap.running, 0);
    assert.equal(snap.peakBacklog, 2);
    assert.equal(snap.peakRunning, 2);
    assert.equal(snap.waitingMs.total, 40);
    assert.equal(snap.waitingMs.p95, 40);
    assert.equal(snap.executionMs.total, 105);
    assert.equal(snap.executionMs.peak, 55);
    assert.equal(snap.executionMs.p95, 55);
    assert.equal(JSON.stringify(metrics.snapshot()).includes('group:'), false);
  });

  await check('prompt queue classifies rejected result and thrown failure, keeps success and audit behavior', async () => {
    const clock = makeClock(30000);
    const metrics = createQueueMetrics({ now: clock.now, windowSize: 8 });
    let submitCount = 0;
    const { deps, counts } = makePromptDeps(metrics, {
      submitBridgePrompt: async () => {
        submitCount += 1;
        if (submitCount === 1) return { result: { ok: false, error: { code: 'E', message: 'nope' } } };
        if (submitCount === 2) throw new Error('transport');
        return { result: { ok: true, value: { command: { text: '/status' } } } };
      },
    });
    const promptQueue = createMessagePromptQueue(deps);
    assert.deepEqual(await promptQueue.deliverPrompt('group:3', 'bad-result', {}), { ok: false, error: 'E: nope' });
    await assert.rejects(promptQueue.deliverPrompt('group:3', 'throws', {}), /transport/);
    assert.deepEqual(await promptQueue.deliverPrompt('group:3', 'command', {}), { ok: true, command: true });
    const snap = metrics.snapshot().queues['message-prompt'];
    assert.equal(snap.enqueued, 3);
    assert.equal(snap.started, 3);
    assert.equal(snap.succeeded, 1);
    assert.equal(snap.failed, 2);
    assert.equal(snap.cancelled, 0);
    assert.equal(snap.backlog, 0);
    assert.equal(snap.running, 0);
    assert.equal(counts.failureReport, 1);
    assert.equal(counts.audit, 1);
  });

  await check('prompt queue drain cancels waiting items once and preserves running item completion', async () => {
    const clock = makeClock(40000);
    const metrics = createQueueMetrics({ now: clock.now, windowSize: 8 });
    const gate = deferred();
    const { deps } = makePromptDeps(metrics, {
      submitBridgePrompt: async () => {
        await gate.promise;
        return { result: { ok: true, value: {} } };
      },
    });
    const promptQueue = createMessagePromptQueue(deps);
    const p1 = promptQueue.deliverPrompt('group:9', 'one', {});
    const p2 = promptQueue.deliverPrompt('group:9', 'two', {});
    const p3 = promptQueue.deliverPrompt('group:9', 'three', {});
    p2.catch(() => {});
    p3.catch(() => {});
    await tick();
    clock.tick(25);
    promptQueue.drainPromptQueue('group:9', 'reset');
    await assert.rejects(p2, /reset/);
    await assert.rejects(p3, /reset/);
    let snap = metrics.snapshot().queues['message-prompt'];
    assert.equal(snap.backlog, 0);
    assert.equal(snap.cancelled, 2);
    assert.equal(snap.running, 1);
    assert.equal(snap.started, 1);
    assert.equal(snap.peakBacklog, 2);
    gate.resolve();
    assert.deepEqual(await p1, { ok: true, command: false });
    clock.tick(15);
    snap = metrics.snapshot().queues['message-prompt'];
    assert.equal(snap.running, 0);
    assert.equal(snap.succeeded, 1);
    assert.equal(snap.cancelled, 2);
    assert.equal(snap.failed, 0);
    assert.equal(snap.backlog, 0);
    assert.equal(snap.executionMs.total, 25);
    assert.equal(snap.executionMs.peak, 25);
  });

  await check('prompt queue drainAll cancels waiting items across keys and retry path stays intact', async () => {
    const clock = makeClock(50000);
    const metrics = createQueueMetrics({ now: clock.now, windowSize: 8 });
    const gates = new Map();
    const { deps, counts } = makePromptDeps(metrics, {
      ensureSession: async (key) => {
        if (key === 'retry-key') throw new Error('会话创建期间已重置');
        return `session:${key}`;
      },
      submitBridgePrompt: async (sessionId) => {
        let gate = gates.get(sessionId);
        if (!gate) { gate = deferred(); gates.set(sessionId, gate); }
        await gate.promise;
        return { result: { ok: true, value: {} } };
      },
    });
    const promptQueue = createMessagePromptQueue(deps);
    assert.deepEqual(await promptQueue.deliverPrompt('retry-key', 'retry-me', {}), { ok: true, retried: true });
    assert.equal(counts.retry, 1);
    const p1 = promptQueue.deliverPrompt('group:10', 'one', {});
    const p2 = promptQueue.deliverPrompt('group:10', 'two', {});
    const p3 = promptQueue.deliverPrompt('group:11', 'one', {});
    const p4 = promptQueue.deliverPrompt('group:11', 'two', {});
    p2.catch(() => {});
    p4.catch(() => {});
    await tick();
    assert.equal(gates.size, 2);
    promptQueue.drainAllPromptQueues('all-reset');
    await assert.rejects(p2, /all-reset/);
    await assert.rejects(p4, /all-reset/);
    let snap = metrics.snapshot().queues['message-prompt'];
    assert.equal(snap.cancelled, 2);
    assert.equal(snap.running, 2);
    assert.equal(snap.backlog, 0);
    assert.equal(snap.succeeded, 1);
    for (const gate of gates.values()) gate.resolve();
    assert.deepEqual(await p1, { ok: true, command: false });
    assert.deepEqual(await p3, { ok: true, command: false });
    snap = metrics.snapshot().queues['message-prompt'];
    assert.equal(snap.running, 0);
    assert.equal(snap.succeeded, 3);
    assert.equal(snap.cancelled, 2);
    assert.equal(snap.backlog, 0);
  });

  process.stdout.write(`test-upgrade-5d: ${passed.length} checks passed\n`);
}

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
