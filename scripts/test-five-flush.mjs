import assert from 'node:assert/strict';
import test from 'node:test';
import { createBridgeLifecycle } from '../src/bridge-lifecycle.js';

function timerStubs() {
  const scheduled = [];
  const cleared = [];
  return {
    scheduled, cleared,
    setTimeout: (fn, ms) => { const timer = { fn, ms }; scheduled.push(timer); return timer; },
    clearTimeout: timer => cleared.push(timer),
  };
}

test('异步 flush 完成即释放锁并退出，清除超时计时器且不报超时', async () => {
  const calls = [];
  const logs = [];
  const timeouts = [];
  const { scheduled, cleared, ...timers } = timerStubs();
  let release;
  const lifecycle = createBridgeLifecycle({
    process: { exit: code => calls.push(code) },
    log: (...args) => logs.push(args.join(' ')),
    flushEmotionStore() {}, saveState() {}, releaseLock: () => calls.push('unlock'),
    flushAsyncWrites: () => new Promise(done => { release = done; }),
    flushTimeoutMs: 25,
    onFlushTimeout: info => timeouts.push(info),
    ...timers,
  });
  const pending = lifecycle.restart();
  await new Promise(r => setImmediate(r));
  assert.ok(release, 'flushAsyncWrites 应已开始');
  assert.deepEqual(calls, []);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 25);
  release();
  await pending;
  assert.deepEqual(calls, ['unlock', 0]);
  assert.deepEqual(cleared, [scheduled[0]]);
  assert.equal(timeouts.length, 0);
  assert.ok(!logs.some(line => line.includes('超时')));
});

test('异步 flush 挂起时超时退出，超时可观测且重复调用不重复退出', async () => {
  const calls = [];
  const logs = [];
  const timeouts = [];
  const { scheduled, cleared, ...timers } = timerStubs();
  const lifecycle = createBridgeLifecycle({
    process: { exit: code => calls.push(code) },
    log: (...args) => logs.push(args.join(' ')),
    flushEmotionStore() {}, saveState() {}, releaseLock: () => calls.push('unlock'),
    flushAsyncWrites: () => new Promise(() => {}),
    flushTimeoutMs: 25,
    onFlushTimeout: info => timeouts.push(info),
    ...timers,
  });
  const first = lifecycle.restart();
  assert.equal(lifecycle.restart(), first);
  await new Promise(r => setImmediate(r));
  assert.deepEqual(calls, []);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 25);
  scheduled[0].fn();
  await first;
  assert.deepEqual(calls, ['unlock', 0]);
  assert.equal(timeouts.length, 1);
  assert.deepEqual({ reason: timeouts[0].reason, timeoutMs: timeouts[0].timeoutMs }, { reason: 'restart', timeoutMs: 25 });
  assert.ok(logs.some(line => line.includes('超时') && line.includes('25ms')));
  assert.equal(lifecycle.getShutdownState().timedOut, true);
  assert.equal(cleared.length, 0);
  lifecycle.restart();
  assert.deepEqual(calls, ['unlock', 0]);
});

test('异步 flush 拒绝时记录失败并照常单次退出，不误报超时', async () => {
  const calls = [];
  const logs = [];
  const timeouts = [];
  const { scheduled, cleared, ...timers } = timerStubs();
  const lifecycle = createBridgeLifecycle({
    process: { exit: code => calls.push(code) },
    log: (...args) => logs.push(args.join(' ')),
    flushEmotionStore() {}, saveState() {}, releaseLock: () => calls.push('unlock'),
    flushAsyncWrites: () => Promise.reject(new Error('disk full')),
    flushTimeoutMs: 30,
    onFlushTimeout: info => timeouts.push(info),
    ...timers,
  });
  const pending = lifecycle.restart();
  await pending;
  lifecycle.restart();
  assert.deepEqual(calls, ['unlock', 0]);
  assert.deepEqual(cleared, [scheduled[0]]);
  assert.equal(timeouts.length, 0);
  assert.equal(lifecycle.getShutdownState().timedOut, false);
  assert.ok(logs.some(line => line.includes('等待异步写入失败') && line.includes('disk full')));
});
