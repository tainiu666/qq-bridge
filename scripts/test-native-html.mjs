import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createHtmlExtractor } from '../src/native-html.js';
import { createNativePipe } from '../src/native-pipe.js';

const page = '中'.repeat(90000);
const hello = () => Buffer.from('qq-perf/1');
const fixture = (convert, request = hello) => ({ request, convert, close() {} });

test('小页、超限、不完整 Unicode 和未启用模式均不启动子进程', async () => {
  let starts = 0;
  for (const mode of ['native', 'shadow', 'js', 'invalid']) {
    const c = createHtmlExtractor(() => 'JS', { mode, open() { starts++; } });
    for (const input of ['a', page.repeat(8), page + '\ud800']) assert.equal(await c.extract(input), 'JS');
    if (mode === 'js' || mode === 'invalid') assert.equal(await c.extract(page), 'JS');
  }
  assert.equal(starts, 0);
});

test('握手期间并发请求不排队，健康进程只握手一次', async () => {
  const ready = Promise.withResolvers();
  let handshakes = 0;
  const c = createHtmlExtractor(() => 'JS', { mode: 'native',
    open: () => fixture(() => 'Rust', () => { handshakes++; return ready.promise; }) });
  const pending = c.extract(page);
  assert.equal(await c.extract(page), 'JS');
  ready.resolve(hello());
  assert.equal(await pending, 'Rust');
  assert.equal(await c.extract(page), 'Rust');
  assert.equal(handshakes, 1);
  assert.equal(c.stats().bypassed, 1);
});

test('协议不匹配时不发送正文，冷却期后恢复', async () => {
  let now = 0, attempts = 0, conversions = 0;
  const c = createHtmlExtractor(() => 'JS', { mode: 'native', now: () => now,
    open: () => fixture(() => { conversions++; return 'Rust'; },
      () => ++attempts === 1 ? Buffer.from('bad') : hello()) });
  assert.equal(await c.extract(page), 'JS');
  now = 59999;
  assert.equal(await c.extract(page), 'JS');
  assert.equal(attempts, 1);
  assert.equal(conversions, 0);
  now++;
  assert.equal(await c.extract(page), 'Rust');
  assert.equal(c.stats().failures, 1);
});

test('对照模式只返回 JS，不记录原文', async () => {
  const c = createHtmlExtractor(() => 'JS', { mode: 'shadow', open: () => fixture(() => 'Rust') });
  assert.equal(await c.extract(page), 'JS');
  assert.deepEqual(c.stats(), { mode: 'shadow', native: 0, compared: 1, mismatches: 1, failures: 0, bypassed: 0 });
});

test('子进程超时回退，空闲回收后可以重新启动', async () => {
  const mock = (code, timeoutMs) => createNativePipe({
    binary: process.execPath, args: ['-e', code], idleMs: 25, timeoutMs
  });
  const c = createHtmlExtractor(() => 'JS', { mode: 'native',
    open: () => mock('setInterval(()=>{},1000)', 100) });
  try {
    assert.equal(await c.extract(page), 'JS');
    assert.equal(c.stats().failures, 1);
  } finally { c.close(); }

  let starts = 0, last;
  const echo = createHtmlExtractor(() => 'JS', { mode: 'native', open: () => {
    starts++;
    last = mock(`
      let bytes = Buffer.alloc(0);
      process.stdin.on('data', chunk => {
        bytes = Buffer.concat([bytes,chunk]);
        if (bytes.length < 5 || bytes.length < 5 + bytes.readUInt32BE(1)) return;
        const reply = Buffer.from(bytes[0] ? 'ok' : 'qq-perf/1');
        bytes = Buffer.alloc(0);
        process.stdout.write(Buffer.from([0,0,0,reply.length]));
        process.stdout.write(reply);
      });
    `, 5000);
    return last;
  } });
  try {
    assert.equal(await echo.extract(page), 'ok');
    await delay(100);
    assert.ok(last.stopped);
    assert.equal(await echo.extract(page), 'ok');
    assert.equal(starts, 2);
  } finally { echo.close(); }
});
