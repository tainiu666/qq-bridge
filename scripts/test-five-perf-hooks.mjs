import assert from 'node:assert/strict';
import test from 'node:test';
import { createPerfHooks } from '../src/perf-hooks.js';

function fakeHistogram() {
  const state = { enabled: false, disabled: 0, resets: 0 };
  return {
    state,
    get mean() { return 50e6; },
    get max() { return 200e6; },
    percentile: p => ({ 50: 40e6, 95: 90e6, 99: 120e6 }[p]),
    enable() { state.enabled = true; },
    disable() { state.disabled++; state.enabled = false; },
    reset() { state.resets++; },
  };
}

test('快照换算延迟/CPU/ELU/内存并重置直方图', () => {
  let clock = 1000;
  let cpu = { user: 0, system: 0 };
  let elu = { idle: 0, active: 0, utilization: 0 };
  const histogram = fakeHistogram();
  const hooks = createPerfHooks({
    intervalMs: 5000, now: () => clock, monitor: () => histogram,
    cpuUsage: () => cpu,
    memoryUsage: () => ({ rss: 100, heapUsed: 40, heapTotal: 64, external: 8, arrayBuffers: 4 }),
    perf: { eventLoopUtilization: (a, b) => b ? { idle: a.idle - b.idle, active: a.active - b.active, utilization: 0.25 } : elu },
    setInterval: () => ({ unref() {} }), clearInterval: () => {},
  });
  hooks.sample();
  assert.equal(histogram.state.resets, 1);
  clock = 3000;
  cpu = { user: 1_500_000, system: 500_000 };
  elu = { idle: 100, active: 50, utilization: 0.33 };
  const s = hooks.sample();
  assert.deepEqual(s.eventLoopDelayMs, { meanMs: 50, p50Ms: 40, p95Ms: 90, p99Ms: 120, maxMs: 200 });
  assert.equal(s.cpu.percent, 100);
  assert.equal(s.cpu.userMs, 1500);
  assert.equal(s.cpu.systemMs, 500);
  assert.equal(s.cpu.windowMs, 2000);
  assert.equal(s.eventLoopUtilization.idleMs, 100);
  assert.equal(s.eventLoopUtilization.activeMs, 50);
  assert.equal(s.eventLoopUtilization.utilization, 0.25);
  assert.equal(s.memory.rssBytes, 100);
  assert.equal(s.uptimeMs, 2000);
  assert.equal(s.ts, 3000);
});

test('定时器 unref、start 幂等、stop 清理', () => {
  let ticks = null, unrefs = 0;
  const cleared = [];
  const histogram = fakeHistogram();
  const hooks = createPerfHooks({
    intervalMs: 1000, now: () => 0, monitor: () => histogram,
    cpuUsage: () => ({ user: 0, system: 0 }), memoryUsage: () => ({}),
    perf: { eventLoopUtilization: () => ({ idle: 0, active: 0, utilization: 0 }) },
    setInterval: (fn, ms) => { ticks = fn; assert.equal(ms, 1000); return { unref() { unrefs++; } }; },
    clearInterval: t => cleared.push(t),
  });
  assert.equal(hooks.start(), true);
  assert.equal(typeof ticks, 'function');
  assert.equal(hooks.start(), true);
  assert.equal(unrefs, 1);
  assert.equal(histogram.state.enabled, true);
  hooks.stop();
  assert.equal(cleared.length, 1);
  assert.equal(histogram.state.disabled, 1);
  assert.equal(hooks.start(), true);
  assert.equal(unrefs, 2);
  hooks.stop();
});

test('依赖抛错时返回带 error 的空快照而不抛出', () => {
  const hooks = createPerfHooks({
    now: () => 5,
    monitor: () => ({ get mean() { throw new Error('lag'); }, get max() { return 0; }, percentile() { return 0; } }),
    cpuUsage: () => { throw new Error('cpu'); },
    memoryUsage: () => { throw new Error('mem'); },
    perf: { eventLoopUtilization: () => { throw new Error('elu'); } },
  });
  const s = hooks.snapshot();
  assert.equal(typeof s.error, 'string');
  assert.equal(s.memory.rssBytes, null);
  assert.equal(s.cpu.percent, null);
  assert.equal(s.eventLoopDelayMs.meanMs, null);
  assert.equal(s.eventLoopUtilization.idleMs, null);
});
