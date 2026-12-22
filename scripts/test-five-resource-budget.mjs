import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { createBudget, runBounded } from '../src/resource-budget.js';
import { createVideoDownloadScheduler } from '../src/video-download-scheduler.js';
import { createVideoDeliveryTracker } from '../src/video-delivery.js';

for (const limit of [2, 4, 8]) test('20 conversations share manual and automatic slots: ' + limit, async () => {
  const budget = createBudget(limit);
  const manual = budget.tryAcquire();
  const gate = Promise.withResolvers();
  let entered = 0;
  const worker = async ({ fail }) => { entered++; await gate.promise; fail(); };
  const scheduler = createVideoDownloadScheduler({
    videoDelivery: createVideoDeliveryTracker(), budget, workers: { bili: worker, dyx: worker },
    getLimits: () => ({ senderMaxPer10min: 5, senderWindowMin: 10 }),
    autoMediaAllowed: () => true, hasClipIntent: () => false,
    gifDeliveryPolicy: () => ({ format: 'gif' }), videoPlatformName: () => '',
    savePendingVideoV2() {}, ttlMs: 1800000, notifyVideoGate() {}, log() {}
  });
  for (let k = 0; k < 20; k++) for (const lane of ['bili', 'dyx']) for (let i = 0; i < 2; i++) {
    const url = lane === 'bili' ? 'https://www.bilibili.com/video/av' + (123456+k*2+i)
      : 'https://www.douyin.com/video/' + (7273001230+k*2+i);
    scheduler.start('group:' + (1000+k), lane, url, 5000+k);
  }
  assert.equal(entered, limit - 1);
  manual(); manual();
  await tick();
  assert.equal(entered, limit);
  gate.resolve();
  await tick();
  assert.equal(entered, 80);
  assert.deepEqual(budget.snapshot(), { active: 0, peak: limit, limit });
  assert.deepEqual(scheduler.snapshot(), { active: [], links: [] });
});
test('abort and worker failure return permits without running cancelled work', async () => {
  const budget = createBudget(1);
  const lease = budget.tryAcquire();
  const controller = new AbortController();
  const pending = runBounded(budget, () => assert.fail(), { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  lease();
  await assert.rejects(runBounded(budget, () => { throw Error('failed'); }), /failed/);
  assert.equal(budget.snapshot().active, 0);
});
