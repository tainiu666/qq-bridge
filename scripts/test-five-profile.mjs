// 离线回归：profile 队列、renderWithCookies 排队/释放、失败不泄漏锁。
// 运行：node scripts/test-web-read-profile-lock.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { acquireProfile } from '../src/profile-lock.js';
import { renderWithCookies } from '../src/web-read-cookies.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error('等待条件超时');
}

async function withDeadline(promise, ms, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function fakeChild() {
  const child = new EventEmitter();
  child.pid = undefined;
  child.kill = () => true;
  return child;
}

async function test(name, run) {
  await run();
  console.log('PASS', name);
}

await test('profile 锁规范化目录，超时等待不破坏持锁者', async () => {
  const dir = path.resolve('test-profile-lock-' + Date.now(), 'a', 'b');
  const variant = dir.replace(/\\/g, '/') + '/./';
  const release1 = await acquireProfile(dir, 500);
  assert.equal(typeof release1, 'function');

  assert.equal(await acquireProfile(variant, 25), null);

  const queued = acquireProfile(variant, 500);
  release1();
  const release2 = await withDeadline(queued, 1000, '超时 waiter 阻塞后续队列');
  assert.equal(typeof release2, 'function');
  release2();
});

await test('renderWithCookies 同 profileDir 串行，释放后继续', async () => {
  const dir = path.resolve('test-web-read-queue-' + Date.now());
  let spawned = 0;
  let waitCalls = 0;
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });

  const spawnBrowser = () => {
    spawned += 1;
    return fakeChild();
  };
  const waitDevtools = () => {
    waitCalls += 1;
    return waitCalls === 1 ? firstGate : Promise.resolve(null);
  };

  const p1 = renderWithCookies('fake-chrome', 'https://a.test/', {
    profileDir: dir, timeoutMs: 1000, spawnBrowser, waitDevtools,
  });
  await waitFor(() => spawned === 1);

  const p2 = renderWithCookies('fake-chrome', 'https://b.test/', {
    profileDir: dir, timeoutMs: 1000, spawnBrowser, waitDevtools,
  });

  await sleep(50);
  assert.equal(spawned, 1, '持锁期间第二个 Chrome 不得启动');

  releaseFirst(null);
  const [r1, r2] = await withDeadline(Promise.all([p1, p2]), 2500, 'profile 队列死锁');
  assert.equal(r1.ok, false);
  assert.equal(r2.ok, false);
  assert.equal(spawned, 2);
});

await test('renderWithCookies 等锁超时返回 busy，不启动浏览器', async () => {
  const dir = path.resolve('test-web-read-busy-' + Date.now());
  const release = await acquireProfile(dir, 500);
  let spawned = 0;

  const r = await renderWithCookies('fake-chrome', 'https://a.test/', {
    profileDir: dir,
    timeoutMs: 100,
    spawnBrowser: () => { spawned += 1; return fakeChild(); },
    waitDevtools: async () => null,
  });

  release();
  assert.equal(r.ok, false);
  assert.equal(r.busy, true);
  assert.equal(spawned, 0);
});

await test('renderWithCookies 启动异常也释放锁', async () => {
  const dir = path.resolve('test-web-read-throw-' + Date.now());
  const r = await renderWithCookies('fake-chrome', 'https://a.test/', {
    profileDir: dir,
    timeoutMs: 100,
    spawnBrowser: () => { throw new Error('boom'); },
    waitDevtools: async () => null,
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /浏览器启动失败/);

  const release = await acquireProfile(dir, 500);
  assert.equal(typeof release, 'function', '启动异常后锁必须已释放');
  release();
});

console.log('web-read profile lock tests passed');
