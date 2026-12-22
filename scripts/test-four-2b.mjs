// 离线行为回归（四项 2b）：跨会话并发 / 同会话排队、取消等待、未确认投递指标行为。
// 运行：node scripts/test-four-2b.mjs（仅 Node 内置库 + 本仓库冻结源码；不联网、不读写真实配置/服务）。
import assert from 'node:assert/strict';
import { createMessageSendQueue } from '../src/message-send-queue.js';
import { createQueueMetrics } from '../src/queue-metrics.js';
import {
  createMessageTransport,
  createOutboundMessageLedger,
  normalizeOneBotReceipt,
  normalizeSdkReceipt
} from '../src/message-delivery.js';

const tick = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function snapshotOf(metrics) {
  return metrics.snapshot().queues['message-send'];
}

async function testSameConversationSerializesWithCanonicalKey() {
  const metrics = createQueueMetrics({ now: () => 1000 });
  const queue = createMessageSendQueue({
    keyOf: key => String(key).split(':').slice(0, 2).join(':'),
    metrics
  });
  const events = [];
  const gate = deferred();
  const first = queue.enqueue('group:100:alpha', async () => {
    events.push('start:1');
    await gate.promise;
    events.push('end:1');
    return 'one';
  });
  const second = queue.enqueue('group:100:beta', async () => {
    events.push('start:2');
    events.push('end:2');
    return 'two';
  });
  await tick();
  assert.deepEqual(events, ['start:1'], '同会话不同后缀归一后应排队，第二单不得先启动');
  assert.equal(queue.size, 1);
  let snap = snapshotOf(metrics);
  assert.equal(snap.enqueued, 2);
  assert.equal(snap.started, 1);
  assert.equal(snap.backlog, 1);
  assert.equal(snap.running, 1);
  assert.equal(snap.peakBacklog, 2);
  assert.equal(snap.peakRunning, 1);
  gate.resolve();
  assert.deepEqual(await Promise.all([first, second]), ['one', 'two']);
  assert.deepEqual(events, ['start:1', 'end:1', 'start:2', 'end:2']);
  await tick();
  assert.equal(queue.size, 0);
  snap = snapshotOf(metrics);
  assert.equal(snap.backlog, 0);
  assert.equal(snap.running, 0);
  assert.equal(snap.started, 2);
  assert.equal(snap.succeeded, 2);
  assert.equal(snap.failed, 0);
  assert.equal(snap.completed, 2);
  assert.equal(snap.peakRunning, 1);
  assert.equal(snap.waitingMs.samples, 2);
  assert.equal(snap.executionMs.samples, 2);
}

async function testCrossConversationRunsConcurrently() {
  const metrics = createQueueMetrics({ now: () => 2000 });
  const queue = createMessageSendQueue({ metrics });
  const events = [];
  const gates = { a: deferred(), b: deferred() };
  const a = queue.enqueue('group:1', async () => {
    events.push('start:a');
    await gates.a.promise;
    events.push('end:a');
    return 'a';
  });
  const b = queue.enqueue('private:2', async () => {
    events.push('start:b');
    await gates.b.promise;
    events.push('end:b');
    return 'b';
  });
  await tick();
  assert.deepEqual(events, ['start:a', 'start:b'], '不同会话应并发启动，互不阻塞');
  let snap = snapshotOf(metrics);
  assert.equal(snap.backlog, 0);
  assert.equal(snap.running, 2);
  assert.equal(snap.peakRunning, 2);
  assert.equal(snap.peakBacklog, 2);
  assert.equal(snap.started, 2);
  gates.b.resolve();
  assert.equal(await b, 'b');
  snap = snapshotOf(metrics);
  assert.equal(snap.running, 1, '另一会话仍可继续运行');
  assert.equal(snap.succeeded, 1);
  gates.a.resolve();
  assert.equal(await a, 'a');
  await tick();
  assert.deepEqual(events, ['start:a', 'start:b', 'end:b', 'end:a']);
  snap = snapshotOf(metrics);
  assert.equal(snap.running, 0);
  assert.equal(snap.backlog, 0);
  assert.equal(snap.succeeded, 2);
  assert.equal(snap.failed, 0);
  assert.equal(snap.completed, 2);
  assert.equal(queue.size, 0);
}

async function testNestedReuseAndDetachedSerialization() {
  const metrics = createQueueMetrics();
  const queue = createMessageSendQueue({ metrics });
  const events = [];
  let bg;
  const outer = queue.enqueue('group:7', async () => {
    events.push('outer:start');
    const nested = await queue.enqueue('group:7', async () => {
      events.push('nested');
      return 'nested';
    });
    assert.equal(nested, 'nested', '批次内 await 的子发送应复用会话槽，不能自锁');
    queue.runDetached(() => {
      bg = queue.enqueue('group:7', async () => {
        events.push('detached');
        return 'bg';
      });
    });
    await tick();
    assert.equal(events.includes('detached'), false, 'runDetached 的后台任务应排在当前批次之后');
    return 'outer';
  });
  assert.equal(await outer, 'outer');
  assert.equal(await bg, 'bg');
  assert.deepEqual(events, ['outer:start', 'nested', 'detached']);
  await tick();
  const snap = snapshotOf(metrics);
  assert.equal(snap.enqueued, 2, '嵌套复用不应重复计 enqueue，独立后台任务单独计一次');
  assert.equal(snap.started, 2);
  assert.equal(snap.succeeded, 2);
  assert.equal(snap.failed, 0);
  assert.equal(snap.running, 0);
  assert.equal(snap.peakRunning, 1);
  assert.equal(queue.size, 0);
}

async function testRejectionDoesNotPoisonQueue() {
  const metrics = createQueueMetrics();
  const queue = createMessageSendQueue({ metrics });
  const boom = new Error('transport boom');
  const first = queue.enqueue('group:9', async () => { throw boom; });
  const second = queue.enqueue('group:9', async () => 'recovered');
  await assert.rejects(first, error => error === boom);
  assert.equal(await second, 'recovered');
  await tick();
  const snap = snapshotOf(metrics);
  assert.equal(snap.enqueued, 2);
  assert.equal(snap.started, 2);
  assert.equal(snap.succeeded, 1);
  assert.equal(snap.failed, 1);
  assert.equal(snap.completed, 2);
  assert.equal(snap.running, 0);
  assert.equal(snap.backlog, 0);
  assert.equal(queue.size, 0);
}

async function testMetricsCancelWaiting() {
  const metrics = createQueueMetrics({ now: () => 5000, windowSize: 4 });
  const first = metrics.enqueue('message-send');
  const second = metrics.enqueue('message-send');
  let snap = snapshotOf(metrics);
  assert.equal(snap.backlog, 2);
  assert.equal(snap.peakBacklog, 2);
  const running = metrics.start(first);
  metrics.cancelWaiting(second);
  snap = snapshotOf(metrics);
  assert.equal(snap.backlog, 0, '取消等待应释放 backlog 名额');
  assert.equal(snap.running, 1);
  assert.equal(snap.started, 1);
  assert.equal(snap.cancelled, 1);
  assert.equal(snap.succeeded, 0);
  assert.equal(snap.completed, 1);
  assert.equal(snap.waitingMs.samples, 1, '被取消的等待不应产生等待样本');
  assert.equal(snap.executionMs.samples, 0);
  metrics.finish(running, 'success');
  snap = snapshotOf(metrics);
  assert.equal(snap.running, 0);
  assert.equal(snap.succeeded, 1);
  assert.equal(snap.cancelled, 1);
  assert.equal(snap.completed, 2);
  assert.equal(snap.enqueued, 2);
  const third = metrics.start(metrics.enqueue('message-send'));
  metrics.finish(third, 'cancelled');
  snap = snapshotOf(metrics);
  assert.equal(snap.succeeded, 1);
  assert.equal(snap.failed, 0);
  assert.equal(snap.cancelled, 2);
  assert.equal(snap.completed, 3);
  assert.equal(snap.running, 0);
  assert.equal(snap.backlog, 0);
}

async function testCancelWaitingInQueueAndPacing() {
  const metrics = createQueueMetrics();
  const queue = createMessageSendQueue({ metrics });
  const ledger = createOutboundMessageLedger({ canonicalKey: key => String(key) });
  const fetchCalls = [];
  const paceCalls = [];
  const beforeSubmit = [];
  const paceGate = deferred();
  let nextId = 9000;
  const transport = createMessageTransport({
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, body: JSON.parse(init.body) });
      nextId += 1;
      return { ok: true, status: 200, async json() { return { status: 'ok', retcode: 0, data: { message_id: nextId } }; } };
    },
    getHttpBaseUrl: () => 'http://onebot.invalid',
    getAccessToken: () => 'test-token',
    sendQueue: queue,
    ledger,
    paceHttp: async () => { paceCalls.push(1); await paceGate.promise; }
  });
  const segments = text => [{ type: 'text', data: text }];

  // 第一单占住会话槽并停在限速等待；第二单同会话排队，排队期间取消。
  const first = transport.postOneBot('group', 300, segments('first'), {
    beforeSubmit: () => beforeSubmit.push('first'),
    info: { kind: 'text', preview: 'first' }
  });
  const cancelSecond = new AbortController();
  const second = transport.postOneBot('group', 300, segments('second'), {
    signal: cancelSecond.signal,
    beforeSubmit: () => beforeSubmit.push('second'),
    info: { kind: 'text', preview: 'second' }
  });
  await tick();
  assert.equal(paceCalls.length, 1, '第一单进入限速等待，第二单仍在排队');
  assert.equal(fetchCalls.length, 0);
  let snap = snapshotOf(metrics);
  assert.equal(snap.backlog, 1);
  assert.equal(snap.running, 1);
  cancelSecond.abort(new Error('caller cancelled'));
  paceGate.resolve();
  const firstResult = await first;
  const secondResult = await second;
  assert.equal(firstResult.status, 'sent');
  assert.equal(firstResult.messageId, 9001);
  assert.equal(secondResult.status, 'failed');
  assert.match(secondResult.error, /发送已取消/);
  assert.deepEqual(fetchCalls.map(call => call.body.message[0].data), ['first'], '被取消的排队发送不得发起请求');
  assert.deepEqual(beforeSubmit, ['first']);
  assert.equal(fetchCalls[0].url, 'http://onebot.invalid/send_group_msg');
  assert.deepEqual(ledger.recent('group:300').map(item => item.messageId), ['9001']);
  snap = snapshotOf(metrics);
  assert.equal(snap.enqueued, 2);
  assert.equal(snap.started, 2);
  assert.equal(snap.running, 0);
  assert.equal(snap.backlog, 0);
  assert.equal(snap.succeeded, 2, '解析为 failed 回执的取消仍按队列成功完成计数');
  assert.equal(snap.failed, 0);
  await tick();
  assert.equal(queue.size, 0);

  // 限速等待期间才取消：取消状态必须保留到限速结束之后，不得提交请求。
  const pMetrics = createQueueMetrics();
  const pQueue = createMessageSendQueue({ metrics: pMetrics });
  const pLedger = createOutboundMessageLedger();
  const pGate = deferred();
  const pFetch = [];
  const pBefore = [];
  const pacing = createMessageTransport({
    fetchImpl: async () => { pFetch.push(1); throw new Error('不应发起请求'); },
    getHttpBaseUrl: () => 'http://onebot.invalid',
    sendQueue: pQueue,
    ledger: pLedger,
    paceHttp: async () => { await pGate.promise; }
  });
  const controller = new AbortController();
  const pending = pacing.postOneBot('group', 301, segments('late'), {
    signal: controller.signal,
    beforeSubmit: () => pBefore.push(1)
  });
  await tick();
  controller.abort();
  pGate.resolve();
  const cancelled = await pending;
  assert.equal(cancelled.status, 'failed');
  assert.match(cancelled.error, /发送已取消/);
  assert.equal(pFetch.length, 0);
  assert.equal(pBefore.length, 0);
  assert.equal(pLedger.recent('group:301').length, 0);
  const pSnap = snapshotOf(pMetrics);
  assert.equal(pSnap.running, 0);
  assert.equal(pSnap.backlog, 0);
  assert.equal(pSnap.succeeded, 1);
  assert.equal(pSnap.failed, 0);
}

function testReceiptClassification() {
  assert.equal(normalizeOneBotReceipt({ ok: true, status: 200 }, { status: 'async', retcode: 0, data: { message_id: 1 } }).status, 'unconfirmed');
  assert.equal(normalizeOneBotReceipt({ ok: true, status: 200 }, { status: 'ok', retcode: 1, data: { message_id: 1 } }).status, 'unconfirmed');
  assert.equal(normalizeOneBotReceipt({ ok: false, status: 503 }, null).status, 'unconfirmed');
  assert.equal(normalizeOneBotReceipt({ ok: false, status: 400 }, null).status, 'failed');
  assert.equal(normalizeOneBotReceipt({ ok: true, status: 200 }, { status: 'ok', retcode: 0, data: {} }).status, 'unconfirmed');
  const sent = normalizeOneBotReceipt({ ok: true, status: 200 }, { status: 'ok', retcode: 0, data: { message_id: 0 } });
  assert.equal(sent.status, 'sent');
  assert.equal(sent.messageId, 0);
  assert.equal(normalizeSdkReceipt(null, Object.assign(new Error('reset'), { code: 'ECONNRESET' })).status, 'unconfirmed');
  assert.equal(normalizeSdkReceipt(null, Object.assign(new Error('timed out'), { name: 'TimeoutError' })).status, 'unconfirmed');
  assert.equal(normalizeSdkReceipt(null, Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })).status, 'failed');
  assert.equal(normalizeSdkReceipt(null, new Error('unknown')).status, 'failed');
  const sdkSent = normalizeSdkReceipt({ message_id: '88' });
  assert.equal(sdkSent.status, 'sent');
  assert.equal(sdkSent.messageId, '88');
}

async function testUnconfirmedDeliveriesDoNotRecordLedgerOrQueueFailure() {
  const metrics = createQueueMetrics();
  const queue = createMessageSendQueue({ metrics });
  const ledger = createOutboundMessageLedger({ canonicalKey: key => String(key) });
  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    fetchCalls.push(JSON.parse(init.body));
    const n = fetchCalls.length;
    if (n === 1) return { ok: true, status: 200, async json() { return { status: 'async', retcode: 0, data: { message_id: 501 } }; } };
    if (n === 2) return { ok: true, status: 200, async json() { return { status: 'ok', retcode: 0, data: { message_id: 502 } }; } };
    if (n === 3) return { ok: false, status: 502, async json() { throw new Error('bad gateway html'); } };
    if (n === 4) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    throw Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' });
  };
  const transport = createMessageTransport({
    fetchImpl,
    getHttpBaseUrl: () => 'http://onebot.invalid',
    sendQueue: queue,
    ledger
  });

  const d1 = await transport.postOneBot('group', 400, [{ type: 'text', data: 'one' }]);
  assert.equal(d1.status, 'unconfirmed');
  assert.equal(d1.messageId, null, 'async 回执即使带 message_id 也不得判为已发送');
  assert.equal(ledger.recent('group:400').length, 0, '未确认回执不得写账本');
  let snap = snapshotOf(metrics);
  assert.equal(snap.enqueued, 1);
  assert.equal(snap.started, 1);
  assert.equal(snap.succeeded, 1);
  assert.equal(snap.failed, 0, '未确认回执不是队列执行失败');
  assert.equal(snap.cancelled, 0);
  assert.equal(snap.running, 0);
  assert.equal(snap.backlog, 0);

  const d2 = await transport.postOneBot('group', 400, [{ type: 'text', data: 'two' }]);
  assert.equal(d2.status, 'sent');
  assert.equal(d2.messageId, 502);
  assert.deepEqual(ledger.recent('group:400').map(item => item.messageId), ['502']);

  const d3 = await transport.postOneBot('group', 400, [{ type: 'text', data: 'three' }]);
  assert.equal(d3.status, 'unconfirmed', 'HTTP 502 且回执无法解析应判未确认');
  assert.deepEqual(ledger.recent('group:400').map(item => item.messageId), ['502']);

  const d4 = await transport.postOneBot('group', 400, [{ type: 'text', data: 'four' }]);
  assert.equal(d4.status, 'unconfirmed', '连接中断可能已提交，应判未确认');
  assert.deepEqual(ledger.recent('group:400').map(item => item.messageId), ['502']);

  const d5 = await transport.postOneBot('group', 400, [{ type: 'text', data: 'five' }]);
  assert.equal(d5.status, 'failed', '连接被拒绝属于确定未提交');
  assert.deepEqual(ledger.recent('group:400').map(item => item.messageId), ['502']);

  await tick();
  snap = snapshotOf(metrics);
  assert.equal(snap.enqueued, 5);
  assert.equal(snap.started, 5);
  assert.equal(snap.succeeded, 5, '投递状态不等于队列执行结果，未确认仍按已解析完成计数');
  assert.equal(snap.failed, 0);
  assert.equal(snap.completed, 5);
  assert.equal(snap.running, 0);
  assert.equal(snap.backlog, 0);
  assert.equal(snap.peakRunning, 1, '同会话五次投递必须串行');
  assert.equal(snap.waitingMs.samples, 5);
  assert.equal(snap.executionMs.samples, 5);
  assert.equal(queue.size, 0);

  // SDK 路径：超时/断链未确认同样不写账本，不计队列失败。
  const sdkLedger = createOutboundMessageLedger();
  const sdkMetrics = createQueueMetrics();
  const sdkQueue = createMessageSendQueue({ metrics: sdkMetrics });
  const bot = {
    async sendPrivateMessage() { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); },
    async sendGroupMessage() { return { message_id: 777 }; }
  };
  const sdk = createMessageTransport({ sendQueue: sdkQueue, ledger: sdkLedger });
  const s1 = await sdk.sendSdk(bot, 'private', 55, 'hi');
  assert.equal(s1.status, 'unconfirmed');
  assert.equal(sdkLedger.recent('private:55').length, 0);
  const s2 = await sdk.sendSdk(bot, 'group', 55, 'hi');
  assert.equal(s2.status, 'sent');
  assert.equal(s2.messageId, 777);
  assert.deepEqual(sdkLedger.recent('group:55').map(item => item.messageId), ['777']);
  const sSnap = snapshotOf(sdkMetrics);
  assert.equal(sSnap.enqueued, 2);
  assert.equal(sSnap.started, 2);
  assert.equal(sSnap.succeeded, 2);
  assert.equal(sSnap.failed, 0);
  assert.equal(sSnap.running, 0);
  assert.equal(sSnap.backlog, 0);
}

const tests = [
  ['同会话归一排队且串行执行', testSameConversationSerializesWithCanonicalKey],
  ['跨会话并发执行且互不阻塞', testCrossConversationRunsConcurrently],
  ['批次内嵌套复用会话槽，runDetached 后台任务回到队尾', testNestedReuseAndDetachedSerialization],
  ['单次发送异常后队列仍可继续', testRejectionDoesNotPoisonQueue],
  ['队列指标 cancelWaiting 释放等待并计入已取消', testMetricsCancelWaiting],
  ['排队/限速等待期取消不提交请求且不写账本', testCancelWaitingInQueueAndPacing],
  ['OneBot 与 SDK 回执分类', testReceiptClassification],
  ['未确认投递不写账本也不计队列失败', testUnconfirmedDeliveriesDoNotRecordLedgerOrQueueFailure]
];

let passed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}`);
    throw error;
  }
}
console.log(`test-four-2b: ${passed}/${tests.length} passed`);
