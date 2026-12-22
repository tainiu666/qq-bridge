import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPerfHooks } from '../src/perf-hooks.js';
import { withDispatchAdmission } from '../src/dsh-dispatch.mjs';

test('process peak memory uses bytes and missing counters cannot break sampling', () => {
  const sample = resourceUsage => createPerfHooks({ resourceUsage, monitor: () => null }).sample();
  assert.equal(sample(() => ({ maxRSS: 2048 })).memory.peakRssBytes, 2097152);
  const degraded = sample(() => { throw Error('unsupported'); });
  assert.equal(degraded.memory.peakRssBytes, null);
  assert.ok(degraded.memory.rssBytes > 0);
});

test('admission reports contention and removes the waiting ticket after timeout', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'admission-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const opts = { ticketDir: root, sleep: async () => {} };
  await withDispatchAdmission(root, async (_, context) => {
    assert.equal(context.retries, 0);
    await assert.rejects(withDispatchAdmission(root, () => assert.fail(), { ...opts, timeoutMs: 0 }),
      e => e.code === 'DISPATCH_ADMISSION_TIMEOUT' && e.retries === 1 && e.inFlight >= 2);
    assert.equal(context.inFlight, 1);
  }, opts);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('delayed loop windows accumulate independently of snapshot reads', () => {
  let max = 150e6;
  const hooks = createPerfHooks({ monitor: () => ({
    get max() { return max; }, percentile: () => 0, reset: () => { max = 0; }
  }) });
  assert.equal(hooks.sample().loopStalls.delayedWindows, 1);
  assert.equal(hooks.snapshot().loopStalls.delayedWindows, 1);
  assert.equal(hooks.sample().loopStalls.delayedWindows, 1);
  max = 100e6;
  assert.equal(hooks.sample().loopStalls.delayedWindows, 2);
});
