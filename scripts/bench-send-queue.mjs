// No sockets, storage, QQ or DSH. Measure only the local process.
import assert from 'node:assert/strict';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { createMessageSendQueue } from '../src/message-send-queue.js';

const percentile = (values, p) => +values.toSorted((a, b) => a - b)[Math.ceil(p * values.length) - 1].toFixed(3);

async function replay(keys, latencyMs) {
  const queue = createMessageSendQueue({ maxPending: 512 });
  const next = Array(keys).fill(0);
  const jobs = [], waits = [], ends = [];
  const lag = monitorEventLoopDelay({ resolution: 1 });
  lag.enable();
  await sleep(5);
  const cpu = process.cpuUsage();
  const start = performance.now();
  for (let i = 0; i < 400; i++) {
    const key = i % keys;
    const queued = performance.now();
    jobs.push(queue.enqueue(key, async () => {
      waits.push(performance.now() - queued);
      assert.equal(next[key], Math.floor(i / keys));
      if (latencyMs) await sleep(latencyMs);
      next[key]++;
      if (i % 37 === 0) throw Error('synthetic failure');
    }).finally(() => ends.push(performance.now() - queued)));
  }
  const results = await Promise.allSettled(jobs);
  const elapsed = performance.now() - start;
  const { user, system } = process.cpuUsage(cpu);
  await sleep(5);
  lag.disable();
  assert.equal(next.reduce((sum, n) => sum + n), 400);
  const failures = results.filter(r => r.status === 'rejected');
  assert.equal(failures.length, 11);
  for (const r of failures) assert.equal(r.reason.message, 'synthetic failure');
  assert.equal(queue.pending, 0);
  console.log(JSON.stringify({ keys, latencyMs, jobs: jobs.length, failures: failures.length,
    elapsedMs: +elapsed.toFixed(2), cpuMs: (user + system) / 1000,
    waitP95Ms: percentile(waits, .95), completionP95Ms: percentile(ends, .95),
    loopP95Ms: lag.percentile(95) / 1e6, loopP99Ms: lag.percentile(99) / 1e6,
    queue: queue.snapshot() }));
}

for (const keys of [1, 20]) {
  await replay(keys, 0);
  await replay(keys, 5);
}
