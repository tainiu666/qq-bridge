import test from 'node:test';
import assert from 'node:assert/strict';
import { createMessageSendQueue } from '../src/message-send-queue.js';

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
};

test('积压计数、有界背压、重入豁免、失败释放', async () => {
  const events = [];
  const metrics = {
    enqueue() { events.push('enqueue'); return {}; },
    start() { events.push('start'); return {}; },
    finish(_, outcome) { events.push(outcome); },
  };
  const q = createMessageSendQueue({ metrics, maxPending: 2 });
  const started = deferred(), allow = deferred(), gate = deferred();
  let nested;
  const first = q.enqueue('a', async () => {
    started.resolve();
    await allow.promise;
    nested = await q.enqueue('a', () => 'nested');
    await gate.promise;
    throw new Error('boom');
  });
  await started.promise;
  const second = q.enqueue('a', () => 'second');
  assert.equal(q.pending, 2);
  assert.equal(q.backlog, 1);
  assert.equal(q.peakPending, 2);
  await assert.rejects(q.enqueue('a', () => 'blocked'), e => e.code === 'QUEUE_FULL');
  assert.deepEqual(q.snapshot(), { pending: 2, backlog: 1, peakPending: 2, rejected: 1, limit: 2 });
  allow.resolve();
  await new Promise(r => setImmediate(r));
  assert.equal(nested, 'nested');
  assert.equal(q.pending, 2);
  assert.deepEqual(events, ['enqueue', 'start', 'enqueue']);
  gate.resolve();
  await assert.rejects(first, /boom/);
  assert.equal(await second, 'second');
  assert.equal(q.pending, 0);
  assert.equal(q.backlog, 0);
  assert.deepEqual(events, ['enqueue', 'start', 'enqueue', 'failure', 'start', 'success']);
  await new Promise(r => setImmediate(r));
  assert.equal(q.size, 0);
  assert.equal(await q.enqueue('a', () => 'after'), 'after');
  assert.throws(() => createMessageSendQueue({ maxPending: 0 }), RangeError);
});
