import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createBridgeLifecycle } from '../src/bridge-lifecycle.js';
import { registerRestartRoutes } from '../src/console/restart.js';
import { createConsoleRouter } from '../src/console/router.js';

function fixture({ loaded = true, fail = '' } = {}) {
  const proc = new EventEmitter();
  const calls = [];
  const step = name => () => {
    calls.push(name);
    if (fail === name) throw new Error('fixture failure');
  };
  proc.exit = code => calls.push('exit-' + code);
  const lifecycle = createBridgeLifecycle({
    process: proc, log() {}, flushEmotionStore: step('emotion'), saveState: step('sessions'),
    releaseLock: step('unlock'), traceExit: step('trace'),
  });
  lifecycle.listen();
  if (loaded) lifecycle.setGroupSaver(step('groups'));
  return { proc, lifecycle, calls };
}

test('重启等异步存储落盘后才释放锁，重复请求不重复退出', async () => {
  const calls = [];
  let resolve;
  const pending = new Promise(done => { resolve = done; });
  const lifecycle = createBridgeLifecycle({
    process: { exit: code => calls.push(code) }, log() {}, flushEmotionStore() {}, saveState() {},
    flushAsyncWrites: () => pending, releaseLock: () => calls.push('unlock'),
  });
  const restart = lifecycle.restart();
  lifecycle.restart();
  await Promise.resolve();
  assert.deepEqual(calls, []);
  resolve();
  await restart;
  assert.deepEqual(calls, ['unlock', 0]);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  test(signal + ' 状态写入失败仍保存后续状态，重复退出只执行一次', () => {
    const { proc, lifecycle, calls } = fixture({ fail: 'sessions' });
    proc.emit(signal);
    lifecycle.restart();
    assert.deepEqual(calls, ['emotion', 'sessions', 'groups', 'unlock', 'exit-0']);
  });
}

test('群聊加载前收到退出信号时只保存已有状态', () => {
  const { proc, calls } = fixture({ loaded: false });
  proc.emit('SIGTERM');
  assert.deepEqual(calls, ['emotion', 'sessions', 'unlock', 'exit-0']);
});

test('断线交给 SDK 重连，未捕获的业务错误触发失败退出，直接退出也释放锁', () => {
  const { proc, calls } = fixture();
  proc.emit('uncaughtException', { stack: 'undici #onSocketClose', message: '' });
  assert.deepEqual(calls, []);
  proc.emit('uncaughtException', new Error('fixture error'));
  assert.deepEqual(calls, ['sessions', 'unlock', 'exit-1']);
  const other = fixture({ fail: 'trace' });
  other.proc.emit('exit', 1);
  assert.deepEqual(other.calls, ['trace', 'unlock']);
});

test('控制台重启先返回请求，只有守护在运行时才走本地退出', async () => {
  const { lifecycle, calls } = fixture();
  const routes = createConsoleRouter();
  let guarded = false, registered = false, timer, response;
  const attempts = [];
  registerRestartRoutes(routes.on, {
    bootSnapshot: () => ({ pid: 42, startedAt: 125 }), guardAlreadyRunning: () => guarded,
    restartTaskRegistered: () => registered, armRestartTask: (...args) => attempts.push(args),
    setTimeout(fn, ms) { timer = fn; assert.equal(ms, 500); }, log() {}, restartBridge: lifecycle.restart,
  });
  const request = () => routes.dispatch({
    req: { method: 'POST' }, url: { pathname: '/api/restart' },
    sendJson(body, status = 200) { response = { body, status }; },
  });
  await request();
  assert.equal(response.status, 500);
  assert.equal(timer, undefined);
  registered = true;
  await request();
  assert.equal(response.body.upgraded, true);
  assert.deepEqual(attempts, [['bridge', response.body.attempt]]);
  assert.equal(timer, undefined);
  guarded = true;
  await request();
  assert.equal(response.body.old.pid, 42);
  assert.deepEqual(calls, []);
  timer();
  assert.deepEqual(calls, ['emotion', 'sessions', 'groups', 'unlock', 'exit-0']);
});
