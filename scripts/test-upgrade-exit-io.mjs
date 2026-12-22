import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { createBridgeLifecycle } from '../src/bridge-lifecycle.js';
import { createAsyncConfigWriter } from '../src/config-store.js';

const fakeFile = path.join(os.tmpdir(), 'qq-bridge-lifecycle-slow.json');

function exitHarness(writer, overrides = {}) {
  const calls = [];
  const logs = [];
  let timeoutCalls = 0;
  const lifecycle = createBridgeLifecycle({
    process: { exit: code => calls.push(code) },
    log: (...args) => logs.push(args.join(' ')),
    flushEmotionStore() {},
    saveState() {},
    releaseLock: () => calls.push('unlock'),
    flushAsyncWrites: () => writer.flush(),
    flushTimeoutMs: 30,
    onFlushTimeout: () => { timeoutCalls += 1; },
    ...overrides,
  });
  return { lifecycle, calls, logs, timeouts: () => timeoutCalls };
}

test('慢盘未确认：退出超时释放锁一次，迟到落盘不重复退出', async () => {
  const gates = [];
  const writer = createAsyncConfigWriter({
    writeText: () => new Promise((resolve, reject) => gates.push({ resolve, reject })),
  });
  const write = writer.writeText(fakeFile, '{"synthetic":true}\n');
  assert.equal(gates.length, 1);
  assert.equal(writer.diagnostics().runningFiles, 1);

  let timer = null;
  const { lifecycle, calls, logs, timeouts } = exitHarness(writer, {
    setTimeout: fn => { timer = fn; return 1; },
    clearTimeout: () => { timer = null; },
  });
  const shutdown = lifecycle.restart();
  assert.equal(typeof timer, 'function');
  timer();
  await shutdown;

  assert.deepEqual(calls, ['unlock', 0]);
  assert.equal(timeouts(), 1);
  assert.equal(lifecycle.getShutdownState().timedOut, true);
  assert.ok(logs.some(line => line.includes('等待异步存盘超时')));

  gates[0].resolve();
  await write;
  const flushed = await writer.flush();
  assert.equal(flushed.ok, true);
  await lifecycle.restart();
  assert.deepEqual(calls, ['unlock', 0]);
});

test('写盘失败留下未确认文件：退出记录未确认数且不算超时', async () => {
  const writer = createAsyncConfigWriter({
    writeText: async () => {
      const error = new Error('synthetic EIO');
      error.code = 'EIO';
      throw error;
    },
  });
  await assert.rejects(writer.writeText(fakeFile, 'x'), /synthetic EIO/);
  assert.equal(writer.diagnostics().failed, 1);
  assert.equal(writer.diagnostics().unconfirmedFiles, 1);

  const { lifecycle, calls, logs, timeouts } = exitHarness(writer);
  const flushed = await writer.flush();
  assert.equal(flushed.ok, false);
  assert.equal(flushed.unconfirmedFiles, 1);
  assert.equal(flushed.lastFailureCode, 'EIO');

  await lifecycle.restart();
  assert.deepEqual(calls, ['unlock', 0]);
  assert.equal(timeouts(), 0);
  assert.equal(lifecycle.getShutdownState().timedOut, false);
  assert.ok(logs.some(line => line.includes('异步写入未确认文件数')));
});
