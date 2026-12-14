import test from 'node:test';
import assert from 'node:assert/strict';
import { createMessageSendQueue } from '../src/message-send-queue.js';

function flush() {
  return new Promise(resolve => setImmediate(resolve));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('同一会话别名共享队列尾，不同会话保持独立', async () => {
  const queue = createMessageSendQueue({ keyOf: key => String(key).replace(/\.guest$/, '') });
  const groupTail = deferred();
  const otherTail = deferred();

  queue.remember('group:456', groupTail.promise);
  queue.remember('private:123', otherTail.promise);

  const groupCurrent = queue.current('group:456.guest');
  const privateCurrent = queue.current('private:123');
  const groupBarrier = queue.current('group:456');
  const privateBarrier = queue.current('private:123');
  assert.notEqual(groupBarrier, privateBarrier);
  assert.notEqual(groupCurrent, groupTail.promise, 'current 返回不传播失败的等待屏障');
  groupTail.resolve();
  otherTail.resolve();
  await Promise.all([groupBarrier, privateBarrier]);
  assert.equal(queue.size, 0);
});

test('旧发送链完成时不会清除后来追加的链尾', async () => {
  const queue = createMessageSendQueue();
  const oldTail = deferred();
  const newTail = deferred();

  queue.remember('group:1', oldTail.promise);
  queue.remember('group:1', newTail.promise);
  oldTail.resolve();
  await oldTail.promise;
  await Promise.resolve();

  let afterNewTail = false;
  const current = queue.current('group:1').then(() => { afterNewTail = true; });
  await Promise.resolve();
  assert.equal(afterNewTail, false, '当前屏障仍等待新尾完成');
  assert.equal(queue.size, 1);

  newTail.reject(new Error('transport failed'));
  await assert.rejects(newTail.promise, /transport failed/);
  await current;
  await Promise.resolve();
  assert.equal(queue.size, 0);
  assert.equal(await queue.current('group:1'), undefined);
});

test('多个排队操作仍按追加顺序执行，另一会话不等待它们', async () => {
  const queue = createMessageSendQueue();
  const order = [];
  const gate = deferred();

  let first = queue.current('group:2').then(async () => {
    order.push('first-start');
    await gate.promise;
    order.push('first-end');
  });
  queue.remember('group:2', first);

  first = queue.current('group:2').then(() => order.push('second'));
  queue.remember('group:2', first);

  const independent = queue.current('group:3').then(() => order.push('independent'));
  queue.remember('group:3', independent);

  await independent;
  assert.deepEqual(order, ['first-start', 'independent']);
  gate.resolve();
  await Promise.all([first, queue.current('group:2')]);
  assert.deepEqual(order, ['first-start', 'independent', 'first-end', 'second']);
  assert.equal(queue.size, 0);
});

test('同会话队列操作内允许嵌套发送，队列外同会话请求仍等待', async () => {
  const queue = createMessageSendQueue();
  const order = [];
  const gate = deferred();
  const nestedDone = deferred();

  const first = queue.enqueue('group:4', async () => {
    order.push('batch-start');
    await queue.enqueue('group:4', async () => {
      order.push('nested-send');
      nestedDone.resolve();
    });
    await gate.promise;
    order.push('batch-end');
  });
  const second = queue.enqueue('group:4', async () => order.push('next-batch'));

  await nestedDone.promise;
  assert.deepEqual(order, ['batch-start', 'nested-send']);
  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['batch-start', 'nested-send', 'batch-end', 'next-batch']);
});

test('前一项拒绝后，同会话排队操作仍会执行', async () => {
  const queue = createMessageSendQueue();
  const order = [];
  const first = queue.enqueue('group:5', async () => {
    order.push('failed');
    throw new Error('transport failed');
  });
  const second = queue.enqueue('group:5', () => order.push('next'));

  await assert.rejects(first, /transport failed/);
  await second;
  assert.deepEqual(order, ['failed', 'next']);
  await flush();
  assert.equal(queue.size, 0);
});

test('上一批留下的异步回调和后台出站任务都要等待当前批次', async () => {
  const queue = createMessageSendQueue();
  const gate = deferred();
  const started = deferred();
  const callback = deferred();
  const order = [];
  let late;
  let background;
  await queue.enqueue('group:4', () => {
    late = callback.promise.then(() => queue.enqueue('group:4', () => order.push('late')));
  });
  const batch = queue.enqueue('group:4', async () => {
    background = queue.runDetached(() => queue.enqueue('group:4', () => order.push('background')));
    started.resolve();
    await gate.promise;
    order.push('batch');
    throw new Error('batch failed');
  });
  await started.promise;
  callback.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, []);
  gate.resolve();
  await assert.rejects(batch, /batch failed/);
  await Promise.all([late, background]);
  assert.deepEqual(order, ['batch', 'background', 'late']);
  assert.equal(queue.size, 0);
});
