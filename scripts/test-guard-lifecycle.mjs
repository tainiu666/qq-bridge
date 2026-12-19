import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import {
  BRIDGE_EXIT_CODE_2_RESTART_DELAY_MS,
  BRIDGE_FAST_EXIT_THRESHOLD_MS,
  BRIDGE_FAST_RESTART_DELAY_MS,
  BRIDGE_RESTART_DELAY_MS,
  BRIDGE_SKIP_LOG_INTERVAL_MS,
  BRIDGE_SPAWN_ERROR_RESTART_DELAY_MS,
  BRIDGE_STOP_WAIT_MS,
  bridgeAlreadyRunning,
  createBridgeLifecycle,
  waitChildExit
} from '../src/guard-lifecycle.js';

class FakeClock {
  constructor(start = 1_000_000) {
    this.current = start;
    this.nextId = 1;
    this.timers = new Map();
  }
  now() { return this.current; }
  setTimeout(fn, ms) {
    const id = this.nextId++;
    this.timers.set(id, { id, at: this.current + ms, fn });
    return id;
  }
  clearTimeout(id) { this.timers.delete(id); }
  get pending() { return this.timers.size; }
  async flushMicrotasks(rounds = 12) {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  }
  async advance(ms) {
    assert.ok(Number.isFinite(ms) && ms >= 0);
    const target = this.current + ms;
    await this.flushMicrotasks();
    for (;;) {
      let next = null;
      for (const timer of this.timers.values()) {
        if (timer.at <= target && (!next || timer.at < next.at || (timer.at === next.at && timer.id < next.id))) next = timer;
      }
      if (!next) break;
      this.timers.delete(next.id);
      this.current = next.at;
      next.fn();
      await this.flushMicrotasks();
    }
    this.current = target;
    await this.flushMicrotasks();
  }
}

class FakeProcess extends EventEmitter {
  constructor(pid, { onKill = null, killError = null } = {}) {
    super();
    this.pid = pid;
    this.exitCode = null;
    this.signalCode = null;
    this.kills = [];
    this.onKill = onKill;
    this.killError = killError;
  }
  kill(signal) {
    this.kills.push(signal ?? null);
    if (this.killError) throw this.killError;
    if (this.onKill) this.onKill(this, signal);
    return true;
  }
  exit(code = 0, signal = null) {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
  }
}

function createHarness({ now = 1_000_000, url = 'http://127.0.0.1:7001', updated = false } = {}) {
  const clock = new FakeClock(now);
  const logs = [];
  const spawned = [];
  const spawnCalls = [];
  const resolveCalls = [];
  let nextPid = 4100;
  const env = {
    url,
    updated,
    rawLock: undefined,
    port: undefined,
    alive: () => false,
    isBridge: () => false,
    listening: () => false,
    spawnImpl: null,
    killImpl: null,
    resolveImpl: null,
    nextProcess: null
  };
  const lifecycle = createBridgeLifecycle({
    clock,
    log: (message) => logs.push(message),
    spawnBridge: (ctx) => {
      spawnCalls.push({ at: clock.now(), dshUrl: ctx?.dshUrl });
      let proc;
      if (env.spawnImpl) proc = env.spawnImpl(ctx);
      else if (env.nextProcess) proc = env.nextProcess;
      else proc = new FakeProcess(nextPid++);
      env.nextProcess = null;
      if (proc) spawned.push(proc);
      return proc;
    },
    readRawLock: () => env.rawLock,
    readConsolePort: () => env.port,
    alive: (pid) => env.alive(pid),
    isBridge: (pid) => env.isBridge(pid),
    listening: (port) => env.listening(port),
    killBridge: (proc) => env.killImpl ? env.killImpl(proc) : proc.kill(),
    resolveDshUrl: async () => {
      resolveCalls.push(clock.now());
      if (env.resolveImpl) return await env.resolveImpl();
      return { url: env.url, updated: env.updated };
    }
  });
  return { clock, logs, spawned, spawnCalls, resolveCalls, env, lifecycle };
}

test('lifecycle timing constants preserve the guard contract', () => {
  assert.equal(BRIDGE_FAST_EXIT_THRESHOLD_MS, 15_000);
  assert.equal(BRIDGE_RESTART_DELAY_MS, 5_000);
  assert.equal(BRIDGE_FAST_RESTART_DELAY_MS, 15_000);
  assert.equal(BRIDGE_EXIT_CODE_2_RESTART_DELAY_MS, 30_000);
  assert.equal(BRIDGE_SPAWN_ERROR_RESTART_DELAY_MS, 15_000);
  assert.equal(BRIDGE_STOP_WAIT_MS, 8_000);
  assert.equal(BRIDGE_SKIP_LOG_INTERVAL_MS, 600_000);
});

test('startup lock checks a verified lock PID first, then configured or default console port', async () => {
  const asked = [];
  assert.equal(bridgeAlreadyRunning({
    rawLock: JSON.stringify({ pid: 42, startedAt: 1 }), port: 4321,
    alive: (pid) => pid === 42, isBridge: (pid) => pid === 42,
    listening: (port) => { asked.push(port); return false; }
  }), true);
  assert.deepEqual(asked, []);
  assert.equal(bridgeAlreadyRunning({
    rawLock: '42', port: 4321, alive: () => true, isBridge: () => false,
    listening: (port) => { asked.push(port); return port === 4321; }
  }), true);
  assert.equal(bridgeAlreadyRunning({
    rawLock: '42', port: undefined, alive: () => false, isBridge: () => false,
    listening: (port) => { asked.push(port); return false; }
  }), false);
  assert.deepEqual(asked, [4321, 3100]);

  const h = createHarness();
  const alive = [];
  const isBridge = [];
  const listening = [];
  h.env.rawLock = JSON.stringify({ pid: 77 });
  h.env.port = 4321;
  h.env.alive = (pid) => { alive.push(pid); return pid === 77; };
  h.env.isBridge = (pid) => { isBridge.push(pid); return pid === 77; };
  h.env.listening = (port) => { listening.push(port); return false; };
  assert.equal(h.lifecycle.startBridge().action, 'existing');
  assert.equal(h.spawnCalls.length, 0);
  assert.deepEqual(alive, [77]);
  assert.deepEqual(isBridge, [77]);
  assert.deepEqual(listening, []);

  h.env.rawLock = undefined;
  h.env.alive = () => false;
  h.env.isBridge = () => false;
  h.env.listening = (port) => { listening.push(port); return port === 4321; };
  const skipLogs = () => h.logs.filter((line) => line.includes('检测到已有桥接在运行')).length;
  assert.equal(h.lifecycle.startBridge().action, 'existing');
  assert.equal(skipLogs(), 1);
  await h.clock.advance(BRIDGE_SKIP_LOG_INTERVAL_MS);
  assert.equal(h.lifecycle.startBridge().action, 'existing');
  assert.equal(skipLogs(), 1);
  await h.clock.advance(1);
  assert.equal(h.lifecycle.startBridge().action, 'existing');
  assert.equal(skipLogs(), 2);
  assert.equal(h.spawnCalls.length, 0);
  assert.equal(h.clock.pending, 0);
});

test('a child is spawned once and stale old events cannot disturb its replacement', async () => {
  const h = createHarness();
  assert.equal((await h.lifecycle.pollDsh()).action, 'started');
  assert.deepEqual(h.spawnCalls, [{ at: 1_000_000, dshUrl: 'http://127.0.0.1:7001' }]);
  assert.equal(h.lifecycle.state().pid, 4100);
  assert.equal(h.lifecycle.startBridge().action, 'already-spawned');
  assert.equal(h.spawnCalls.length, 1);

  const old = h.spawned[0];
  old.exit(1, null);
  assert.equal(h.lifecycle.state().hasChild, false);
  assert.equal(h.lifecycle.state().retryScheduled, true);
  assert.equal(h.clock.pending, 1);
  assert.equal(h.lifecycle.startBridge().action, 'backoff');
  assert.equal(h.spawnCalls.length, 1);
  await h.clock.advance(BRIDGE_FAST_RESTART_DELAY_MS);
  assert.equal(h.spawnCalls.length, 2);
  assert.equal(h.lifecycle.state().pid, 4101);
  assert.equal(h.clock.pending, 0);

  old.exit(1, null);
  old.emit('error', new Error('old process error'));
  assert.match(h.logs.at(-1), /旧桥接 PID 4100 的退出事件已过期，忽略/);
  assert.equal(h.lifecycle.state().pid, 4101);
  assert.equal(h.lifecycle.state().hasChild, true);
  assert.equal(h.lifecycle.state().retryScheduled, false);
  assert.equal(h.clock.pending, 0);
  assert.equal(h.spawnCalls.length, 2);
  assert.equal(h.lifecycle.startBridge().action, 'already-spawned');
  assert.equal(h.spawnCalls.length, 2);
});

test('crash restarts back off 15s when fast and 5s after surviving the threshold', async () => {
  const h = createHarness();
  assert.equal(h.lifecycle.startBridge().action, 'started');
  const first = h.spawned[0];
  await h.clock.advance(14_999);
  first.exit(1, null);
  assert.equal(h.lifecycle.state().retryDueAt, h.clock.now() + 15_000);
  assert.equal(h.lifecycle.startBridge().action, 'backoff');
  await h.clock.advance(14_999);
  assert.equal(h.spawnCalls.length, 1);
  await h.clock.advance(1);
  assert.equal(h.spawnCalls.length, 2);
  assert.match(h.logs.join('\n'), /桥接退出 code=1 signal=null，15 秒后重拉/);

  const second = h.spawned[1];
  await h.clock.advance(15_000);
  second.exit(1, null);
  assert.equal(h.lifecycle.state().retryDueAt, h.clock.now() + 5_000);
  assert.equal(h.lifecycle.startBridge().action, 'backoff');
  await h.clock.advance(4_999);
  assert.equal(h.spawnCalls.length, 2);
  await h.clock.advance(1);
  assert.equal(h.spawnCalls.length, 3);
  assert.match(h.logs.join('\n'), /桥接退出 code=1 signal=null，5 秒后重拉/);
  assert.equal(h.clock.pending, 0);
});

test('exit code 2 cannot be bypassed by an early tick and retries after 30 seconds', async () => {
  const h = createHarness();
  h.lifecycle.startBridge();
  h.spawned[0].exit(2, null);
  assert.equal(h.lifecycle.state().retryDueAt, h.clock.now() + BRIDGE_EXIT_CODE_2_RESTART_DELAY_MS);
  await h.clock.advance(15_000);
  assert.equal(h.lifecycle.startBridge().action, 'backoff');
  assert.equal(h.spawnCalls.length, 1);
  await h.clock.advance(14_999);
  assert.equal(h.spawnCalls.length, 1);
  await h.clock.advance(1);
  assert.equal(h.spawnCalls.length, 2);
  assert.match(h.logs.join('\n'), /桥接退出 code=2（端口或单实例锁被占用），30 秒后重试/);
  assert.equal(h.clock.pending, 0);
});

test('asynchronous spawn errors schedule one 15s retry without duplicate timers', async () => {
  const h = createHarness();
  h.lifecycle.startBridge();
  const failed = h.spawned[0];
  failed.emit('error', new Error('spawn EACCES'));
  assert.equal(h.lifecycle.state().hasChild, false);
  assert.equal(h.lifecycle.state().retryDueAt, h.clock.now() + 15_000);
  assert.equal(h.clock.pending, 1);
  assert.match(h.logs.at(-1), /拉起桥接失败：spawn EACCES，15 秒后重试/);
  failed.emit('error', new Error('duplicate error'));
  assert.equal(h.clock.pending, 1);
  assert.equal(h.spawnCalls.length, 1);
  await h.clock.advance(14_999);
  assert.equal(h.spawnCalls.length, 1);
  await h.clock.advance(1);
  assert.equal(h.spawnCalls.length, 2);
  assert.equal(h.lifecycle.state().pid, 4101);
  assert.equal(h.clock.pending, 0);
});

test('synchronous spawn throws are contained and retried after 15s', async () => {
  const h = createHarness();
  let attempts = 0;
  h.env.spawnImpl = () => {
    attempts += 1;
    if (attempts === 1) throw new Error('EMFILE');
    return new FakeProcess(5201);
  };
  assert.equal(h.lifecycle.startBridge().action, 'spawn-failed');
  assert.equal(h.lifecycle.state().hasChild, false);
  assert.equal(h.lifecycle.state().retryDueAt, h.clock.now() + 15_000);
  assert.match(h.logs.at(-1), /拉起桥接失败：EMFILE，15 秒后重试/);
  await h.clock.advance(14_999);
  assert.equal(attempts, 1);
  await h.clock.advance(1);
  assert.equal(attempts, 2);
  assert.equal(h.lifecycle.state().pid, 5201);
  assert.equal(h.clock.pending, 0);
});

test('DSH port change waits for old exit and immediately starts a replacement with the new URL', async () => {
  const h = createHarness({ url: 'http://127.0.0.1:7101' });
  const old = new FakeProcess(4100, { onKill: (proc) => proc.exit(0, 'SIGTERM') });
  h.env.nextProcess = old;
  h.lifecycle.startBridge();
  h.env.nextProcess = new FakeProcess(4202);
  h.env.url = 'http://127.0.0.1:7102';
  h.env.updated = true;
  const result = await h.lifecycle.pollDsh();
  assert.equal(result.action, 'started');
  assert.equal(result.url, 'http://127.0.0.1:7102');
  assert.equal(result.updated, true);
  assert.deepEqual(old.kills, [null]);
  assert.equal(h.spawnCalls.length, 2);
  assert.equal(h.spawnCalls[1].dshUrl, 'http://127.0.0.1:7102');
  assert.equal(h.lifecycle.state().pid, 4202);
  assert.equal(h.lifecycle.state().desiredUrl, 'http://127.0.0.1:7102');
  assert.equal(h.lifecycle.state().childDshUrl, 'http://127.0.0.1:7102');
  assert.equal(h.lifecycle.state().stoppingOnPurpose, false);
  assert.equal(h.lifecycle.state().retryScheduled, false);
  assert.equal(h.clock.pending, 0);
  const logText = h.logs.join('\n');
  assert.ok(logText.includes('DSH 地址确认为 http://127.0.0.1:7102，config.json 已更新'));
  assert.match(logText, /DSH 端口变了，先停旧桥接再拉新（避免抢锁）/);
  assert.match(logText, /旧桥接已按计划退出/);
  const steady = await h.lifecycle.pollDsh();
  assert.equal(steady.action, 'running');
  assert.equal(h.spawnCalls.length, 2);
  assert.deepEqual(old.kills, [null]);
  await h.clock.advance(120_000);
  assert.equal(h.spawnCalls.length, 2);
  assert.equal(h.lifecycle.state().pid, 4202);
  assert.equal(h.clock.pending, 0);
});

test('a timed-out DSH stop keeps the child record, retries, and recovers when the old child exits', async () => {
  const h = createHarness({ url: 'http://127.0.0.1:7201' });
  h.lifecycle.startBridge();
  const old = h.spawned[0];
  h.env.nextProcess = new FakeProcess(4302);
  h.env.url = 'http://127.0.0.1:7202';
  const first = h.lifecycle.pollDsh();
  await h.clock.flushMicrotasks();
  assert.deepEqual(old.kills, [null]);
  assert.equal(h.clock.pending, 1);
  assert.equal(h.lifecycle.state().pid, 4100);
  assert.equal(h.lifecycle.state().stoppingOnPurpose, true);
  await h.clock.advance(BRIDGE_STOP_WAIT_MS - 1);
  assert.equal(h.spawnCalls.length, 1);
  await h.clock.advance(1);
  const firstResult = await first;
  assert.equal(firstResult.action, 'waiting-for-old-exit');
  assert.equal(h.spawnCalls.length, 1);
  assert.equal(h.clock.pending, 0);
  assert.equal(h.lifecycle.state().pid, 4100);
  assert.equal(h.lifecycle.state().hasChild, true);
  assert.equal(h.lifecycle.state().stoppingOnPurpose, true);
  assert.equal(h.lifecycle.state().retryScheduled, false);
  assert.match(h.logs.at(-1), /旧桥接尚未确认退出，保留进程记录和锁，下次检查再试/);

  const second = h.lifecycle.pollDsh();
  await h.clock.flushMicrotasks();
  assert.deepEqual(old.kills, [null, null]);
  assert.equal(h.clock.pending, 1);
  old.exit(1, 'SIGTERM');
  const secondResult = await second;
  assert.equal(secondResult.action, 'started');
  assert.equal(secondResult.url, 'http://127.0.0.1:7202');
  assert.equal(h.spawnCalls.length, 2);
  assert.equal(h.spawnCalls[1].dshUrl, 'http://127.0.0.1:7202');
  assert.equal(h.lifecycle.state().pid, 4302);
  assert.equal(h.lifecycle.state().hasChild, true);
  assert.equal(h.lifecycle.state().stoppingOnPurpose, false);
  assert.equal(h.clock.pending, 0);
  assert.match(h.logs.join('\n'), /旧桥接已按计划退出/);
  await h.clock.advance(60_000);
  assert.equal(h.spawnCalls.length, 2);
});

test('a timed-out stop recovers on the next poll when the old process exits in between', async () => {
  const h = createHarness({ url: 'http://127.0.0.1:7301' });
  h.lifecycle.startBridge();
  const old = h.spawned[0];
  h.env.nextProcess = new FakeProcess(4402);
  h.env.url = 'http://127.0.0.1:7302';
  const first = h.lifecycle.pollDsh();
  await h.clock.advance(BRIDGE_STOP_WAIT_MS);
  assert.equal((await first).action, 'waiting-for-old-exit');
  assert.equal(h.lifecycle.state().hasChild, true);
  assert.equal(h.clock.pending, 0);
  old.exit(1, 'SIGTERM');
  assert.equal(h.lifecycle.state().hasChild, false);
  assert.equal(h.lifecycle.state().stoppingOnPurpose, false);
  const recovered = await h.lifecycle.pollDsh();
  assert.equal(recovered.action, 'started');
  assert.equal(h.spawnCalls.length, 2);
  assert.equal(h.spawnCalls[1].dshUrl, 'http://127.0.0.1:7302');
  assert.equal(h.lifecycle.state().pid, 4402);
  assert.equal(h.clock.pending, 0);
});

test('shutdown cancels a pending retry and blocks all later starts or discovery', async () => {
  const h = createHarness();
  h.lifecycle.startBridge();
  h.spawned[0].exit(1, null);
  assert.equal(h.clock.pending, 1);
  assert.equal(h.lifecycle.state().retryScheduled, true);
  const stopped = h.lifecycle.shutdown('SIGINT');
  assert.equal(stopped.action, 'idle');
  assert.equal(h.clock.pending, 0);
  assert.equal(h.lifecycle.state().retryScheduled, false);
  assert.equal(h.lifecycle.state().disposed, true);
  await h.clock.advance(120_000);
  assert.equal(h.spawnCalls.length, 1);
  assert.equal((await h.lifecycle.pollDsh()).action, 'stopped');
  assert.equal(h.resolveCalls.length, 0);
  assert.equal(h.spawnCalls.length, 1);
});

test('shutdown of a live child is intentional: one kill, no retry, late exit is planned', async () => {
  const h = createHarness();
  h.lifecycle.startBridge();
  const child = h.spawned[0];
  assert.equal(h.lifecycle.shutdown('SIGINT').action, 'stopping');
  assert.deepEqual(child.kills, [null]);
  assert.match(h.logs.at(-1), /收到 SIGINT，停止守护并结束桥接 PID 4100/);
  assert.equal(h.clock.pending, 0);
  assert.equal(h.lifecycle.shutdown('exit').action, 'already-shutting-down');
  assert.deepEqual(child.kills, [null]);
  assert.equal(h.logs.filter((line) => line.includes('收到 ')).length, 1);
  child.exit(1, 'SIGTERM');
  assert.equal(h.lifecycle.state().hasChild, false);
  assert.equal(h.lifecycle.state().stoppingOnPurpose, false);
  assert.equal(h.clock.pending, 0);
  assert.match(h.logs.at(-1), /旧桥接已按计划退出/);
  await h.clock.advance(120_000);
  assert.equal(h.spawnCalls.length, 1);
  assert.equal((await h.lifecycle.pollDsh()).action, 'stopped');
  assert.equal(h.spawnCalls.length, 1);
});

test('a child error during shutdown cancels retry instead of treating it as a crash', async () => {
  const h = createHarness();
  h.lifecycle.startBridge();
  const child = h.spawned[0];
  h.lifecycle.shutdown('SIGINT');
  child.emit('error', new Error('kill failed'));
  assert.equal(h.clock.pending, 0);
  assert.equal(h.lifecycle.state().hasChild, false);
  assert.equal(h.lifecycle.state().stoppingOnPurpose, false);
  assert.match(h.logs.at(-1), /拉起桥接失败：kill failed，已取消重试/);
  await h.clock.advance(120_000);
  assert.equal(h.spawnCalls.length, 1);
});

test('first poll without a discovered DSH still starts once with an empty target', async () => {
  const h = createHarness({ url: null });
  const first = await h.lifecycle.pollDsh();
  assert.equal(first.action, 'started');
  assert.equal(h.spawnCalls.length, 1);
  assert.equal(h.spawnCalls[0].dshUrl, '');
  assert.match(h.logs.join('\n'), /暂未发现 DSH（等它启动）/);
  const second = await h.lifecycle.pollDsh();
  assert.equal(second.action, 'running');
  assert.equal(h.spawnCalls.length, 1);
  assert.equal(h.clock.pending, 0);
});

test('waitChildExit uses the injected clock, cleans listeners and timers, and requires real exit', async () => {
  assert.equal(await waitChildExit(null), true);
  const clock = new FakeClock(5_000);
  const already = new FakeProcess(1);
  already.exitCode = 0;
  assert.equal(await waitChildExit(already, BRIDGE_STOP_WAIT_MS, clock), true);
  assert.equal(clock.pending, 0);
  assert.equal(already.listenerCount('exit'), 0);
  const signaled = new FakeProcess(2);
  signaled.signalCode = 'SIGTERM';
  assert.equal(await waitChildExit(signaled, BRIDGE_STOP_WAIT_MS, clock), true);
  assert.equal(clock.pending, 0);
  const timedOut = new FakeProcess(3);
  let settled = false;
  const waiting = waitChildExit(timedOut, BRIDGE_STOP_WAIT_MS, clock).then((value) => { settled = true; return value; });
  await clock.flushMicrotasks();
  assert.equal(settled, false);
  assert.equal(timedOut.listenerCount('exit'), 1);
  assert.equal(clock.pending, 1);
  await clock.advance(BRIDGE_STOP_WAIT_MS - 1);
  assert.equal(settled, false);
  await clock.advance(1);
  assert.equal(await waiting, false);
  assert.equal(settled, true);
  assert.equal(clock.pending, 0);
  assert.equal(timedOut.listenerCount('exit'), 0);
  const exiting = new FakeProcess(4);
  const waitingForExit = waitChildExit(exiting, BRIDGE_STOP_WAIT_MS, clock);
  assert.equal(exiting.listenerCount('exit'), 1);
  assert.equal(clock.pending, 1);
  exiting.exit(0, null);
  assert.equal(await waitingForExit, true);
  assert.equal(clock.pending, 0);
  assert.equal(exiting.listenerCount('exit'), 0);
});
