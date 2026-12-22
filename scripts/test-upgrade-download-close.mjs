// 离线回归：超时 kill 后等 close 释放下载配额，close 丢失由兜底定时器释放。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import test from 'node:test';
import {
  DOWNLOAD_CLOSE_GRACE_MS, DOWNLOAD_TIMEOUT_MS, registerDownloadRoutes,
} from '../src/media/download-routes.js';

const settle = () => new Promise((resolve) => setImmediate(resolve));

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.pid = 4242;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.killed = [];
  }
  kill(signal) { this.killed.push(signal); return true; }
}

function createFixture() {
  const handlers = new Map();
  const timers = [];
  const children = [];
  const logs = [];
  let active = 0;
  let released = 0;
  const budget = {
    tryAcquire() {
      if (active >= 1) return null;
      active++;
      let done = false;
      return () => { if (done) return; done = true; active--; released++; };
    },
  };
  registerDownloadRoutes((method, pathname, fn) => handlers.set(method + ' ' + pathname, fn), {
    cfg: { comfyModelsDir: 'C:/fixture-models' },
    spawn: () => { const child = new FakeChild(); children.push(child); return child; },
    fs: {
      existsSync: () => false,
      statSync: () => { throw new Error('ENOENT'); },
    },
    path,
    os: { homedir: () => '/home/fixture' },
    agentTokenOk: () => true,
    isLiveAgentToken: () => true,
    v2SessionAllowed: () => true,
    normalizeConvKeyInput: (value) => String(value ?? '').trim(),
    sendToQQ: async () => {},
    logger: (...args) => logs.push(args),
    downloadBudget: budget,
    setTimeout(fn, ms) {
      const timer = { fn, ms, cleared: false, unrefed: false, unref() { this.unrefed = true; return this; } };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) { if (timer) timer.cleared = true; },
  });
  const start = async (filename = 'slow.bin') => {
    const response = {};
    await handlers.get('POST /api/download/start')({
      req: { headers: {} },
      readBody: async () => ({
        key: 'group:456', type: 'checkpoints', source: 'hf:owner/repo/model.bin',
        filename, token: 'fixture-token',
      }),
      sendJson: (data, status = 200) => { response.status = status; response.data = data; },
    });
    return response;
  };
  return { start, timers, children, logs, get active() { return active; }, get released() { return released; } };
}

test('超时 kill 后等 close 释放配额，close 前拒绝新任务', async () => {
  const f = createFixture();
  assert.equal((await f.start('one.bin')).status, 200);
  assert.equal(f.active, 1);
  const [timeoutTimer] = f.timers;
  assert.equal(timeoutTimer.ms, DOWNLOAD_TIMEOUT_MS);
  timeoutTimer.fn();
  const child = f.children[0];
  assert.deepEqual(child.killed, ['SIGKILL']);
  assert.equal(f.active, 1, 'kill 后 close 前配额仍占用');
  const fallback = f.timers[1];
  assert.equal(fallback.ms, DOWNLOAD_CLOSE_GRACE_MS);
  assert.equal(fallback.unrefed, true);
  const res = await f.start('two.bin');
  assert.equal(res.status, 429);
  assert.equal(res.data.error, '下载资源已满，请稍后重试');
  assert.equal(f.children.length, 1);
  child.emit('close', 1);
  await settle();
  assert.equal(f.active, 0);
  assert.equal(f.released, 1);
  assert.equal(fallback.cleared, true);
  fallback.fn();
  assert.equal(f.released, 1, '兜底定时器不重复释放');
});

test('close 丢失时兜底释放配额，迟到 close 不重复释放', async () => {
  const f = createFixture();
  assert.equal((await f.start('lost.bin')).status, 200);
  f.timers[0].fn();
  const fallback = f.timers[1];
  assert.equal(f.active, 1);
  fallback.fn();
  assert.equal(f.active, 0);
  assert.equal(f.released, 1);
  f.children[0].emit('close', 1);
  await settle();
  assert.equal(f.released, 1);
  assert.ok(f.logs.some((args) => args.some((arg) => String(arg).includes('兜底释放配额'))));
});
