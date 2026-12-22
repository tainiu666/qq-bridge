import assert from 'node:assert/strict';
import { dispatchVideoLinkBatch, restoreActiveVideoLinks } from '../src/video-link-batch.js';

const p1 = 'https://www.bilibili.com/video/BV1wGsw6gE1Q?p=1';
const p2 = 'https://www.bilibili.com/video/BV1wGsw6gE2Q?p=2';
const p3 = 'https://www.bilibili.com/video/BV1wGsw6gE3Q?p=3';

// 同步异常隔离：失败的单条不计数，后续不同链接按原顺序继续启动，重复链接不重试
const calls = [];
const errors = [];
const count = dispatchVideoLinkBatch([p1, p2, p1, p3], (url) => {
  calls.push(url);
  if (url === p2) throw new Error('boom');
}, (error, url) => errors.push([url, error.message]));
assert.equal(count, 2);
assert.deepEqual(calls, [p1, p2, p3]);
assert.deepEqual(errors, [[p2, 'boom']]);

// 多链接/分P 位次：不同 p 参数不合并，精确重复才去重，调用顺序与入参一致
const ordered = [];
dispatchVideoLinkBatch([p3, p1, p2, p1, p3], (url) => ordered.push(url));
assert.deepEqual(ordered, [p3, p1, p2]);

// 异步启动拒绝不阻断后续链接
const asyncCalls = [];
const asyncErrors = [];
const asyncCount = dispatchVideoLinkBatch([p1, p2], (url) => {
  asyncCalls.push(url);
  return url === p1 ? Promise.reject(new Error('async boom')) : Promise.resolve();
}, (error, url) => asyncErrors.push([url, error.message]));
assert.equal(asyncCount, 2);
assert.deepEqual(asyncCalls, [p1, p2]);
await new Promise((resolve) => setImmediate(resolve));
assert.deepEqual(asyncErrors, [[p1, 'async boom']]);

// 错误回调自身抛错也不影响后续投递
const handled = [];
dispatchVideoLinkBatch([p1, p2], (url) => {
  if (url === p1) throw new Error('first boom');
  handled.push(url);
}, () => { throw new Error('reporter boom'); });
assert.deepEqual(handled, [p2]);

// 未确认策略不变：回执未知的活动任务重启恢复时仍不重新执行
const restored = restoreActiveVideoLinks([
  { key: 'group:1', lane: 'dyx', url: 'https://v.douyin.com/qe4kuKK7IVs/', at: 1000, status: 'unconfirmed' },
], { now: 2000, ttlMs: 3000 });
assert.equal(restored.length, 0);

console.log('test-video-link-batch-isolation: PASS');
