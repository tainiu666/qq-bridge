// 视频发送板块离线回归（2026-12-27）：回执契约 + 假 SnowLuma 网关端到端。
// 不依赖外网，不读写 state/ 与 config.json；网关只监听 127.0.0.1 临时端口。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMessageTransport, normalizeOneBotReceipt, normalizeSdkReceipt } from '../src/message-delivery.js';
import { classifyVideoDelivery, isQqEmptyReceipt, createMediaRiskGate } from '../src/video-send/receipt.js';
import { createVideoSender } from '../src/video-send/sender.js';
import { createMessageSendQueue } from '../src/message-send-queue.js';
import { confirmedMessageId } from '../src/video-delivery.js';

const EMPTY_ERROR = 'group message delivery was not confirmed: QQ returned no message receipt; check the conversation before retrying';
const ADDITIONAL_ERROR = 'group message delivery was not confirmed: QQ returned additional status without a sequence';

const tempDirs = [];
process.on('exit', () => { for (const dir of tempDirs) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} } });

// 群历史覆盖窗口夹具（与 test-video-send-policy.mjs 的 covered 行一致），相对 sentAt=1000 秒。
const row = (seq, time, author = 2, type = 'text') => ({
  group_id: 123, user_id: author, message_type: 'group', message_seq: seq, message_id: -seq,
  time, message: [{ type, data: {} }],
});
const covered = [row(12, 1004), row(11, 1001), row(10, 993)];

/** 假 SnowLuma HTTP 网关：记录每个请求，respond(序号, 请求) 返回响应描述。 */
async function startGateway(respond) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw); } catch {}
      requests.push({ method: req.method, url: req.url, headers: req.headers, body, raw });
      const out = respond(requests.length, { req, body }) || {};
      res.writeHead(out.status ?? 200, {
        'content-type': out.contentType ?? 'application/json',
        connection: 'close',
      });
      res.end(out.body ?? '');
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
      server.closeIdleConnections?.();
    }),
  };
}

const okBody = (messageId) => JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: messageId } });
const emptyReceiptBody = () => JSON.stringify({ status: 'failed', retcode: 100, wording: EMPTY_ERROR });

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-receipt-contract-'));
  tempDirs.push(dir);
  return dir;
}

/** 真实 transport + 真实发送队列 + 真实 sender + 真实风控闸门，仅网关与历史为夹具。 */
function makeRealSender({ baseUrl, histories = [covered.slice(1), covered, covered, covered, covered], onGateChange = null, metadata = {} } = {}) {
  const stateDir = makeTempDir();
  const queue = createMessageSendQueue();
  const transport = createMessageTransport({
    fetchImpl: globalThis.fetch,
    getHttpBaseUrl: () => baseUrl,
    getAccessToken: () => '',
    sendQueue: queue,
  });
  let reads = 0;
  let sentAt = Math.floor(Date.now() / 1000);
  let cleanupCount = 0;
  const submissions = [];
  const gate = createMediaRiskGate({
    cfg: { socialV2: { qqPacing: { riskCooldownMs: 30_000, mediaGapMs: 0 } } },
    now: () => Date.now(),
    sleep: async (ms) => { test.mock.timers.tick(ms); },
    log() {},
    onChange: onGateChange ?? undefined,
  });
  const sender = createVideoSender({
    mediaRiskGate: gate,
    confirmedMessageId,
    getVideoSelfId: () => '1',
    readVideoHistory: async (group) => {
      assert.equal(group, '123');
      const rows = histories[Math.min(reads++, histories.length - 1)];
      return rows.map((m) => ({ ...m, time: sentAt + m.time - 1000 }));
    },
    historyDelay: async (ms) => { test.mock.timers.tick(ms); },
    captureSendGuard: () => () => {},
    prepareVideoForQq: async () => ({ ok: true, filePath: 'prepared.mp4', metadata, cleanup: () => { cleanupCount++; } }),
    messageSendQueue: queue,
    log() {},
    sendAddressOfKey: () => ['group', '123'],
    messageTransport: {
      postOneBot: (kind, id, parts, opts) => {
        const wrapped = {
          ...opts,
          beforeSubmit: () => {
            sentAt = Math.floor(Date.now() / 1000);
            submissions.push({ at: Date.now(), parts });
            opts?.beforeSubmit?.();
          },
        };
        return transport.postOneBot(kind, id, parts, wrapped);
      },
    },
    deliveryError: (d) => new Error(d?.error || 'send failed'),
    definitelyNotSubmitted: () => false,
    fs, path, STATE_DIR: stateDir,
    videoToGif: async () => ({ ok: false, error: 'nogif', stage: 'input' }),
    runMediaProcess: async () => ({ status: 1 }),
  });
  return { sender, gate, submissions, cleanup: () => cleanupCount };
}

test('真实假 SnowLuma 网关：空回执触发风控冷却，群历史核对后补发一次成功', async () => {
  test.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const events = [];
  const gateway = await startGateway((n) => ({
    status: 200,
    body: n === 1 ? emptyReceiptBody() : okBody(123),
  }));
  try {
    const { sender, gate, submissions, cleanup } = makeRealSender({
      baseUrl: gateway.baseUrl,
      onGateChange: (state) => events.push({ ...state }),
    });
    const result = await sender.uploadVideoToQQ('group:123', 'original.mp4', {});
    assert.equal(result.status, 'sent');
    assert.equal(result.messageId, 123);
    // POST 共 2 次，且都打到 /send_group_msg。
    assert.equal(gateway.requests.length, 2);
    assert.ok(gateway.requests.every((r) => r.method === 'POST' && r.url === '/send_group_msg'));
    // 第二次请求体是视频段。
    assert.equal(gateway.requests[1].body.message[0].type, 'video');
    // 两次提交间隔至少 30000ms（风控冷却）。
    assert.equal(submissions.length, 2);
    const gap = submissions[1].at - submissions[0].at;
    assert.ok(gap >= 30_000, '第二次提交必须等冷却结束，实际间隔 ' + gap);
    // 闸门在第一次后确实暂停过：onChange 留下 qq-empty-receipt 且 pausedUntil > at。
    assert.ok(events.some((e) => e.lastReason === 'qq-empty-receipt' && e.pausedUntil > e.at),
      '闸门应在第一次空回执后暂停，事件：' + JSON.stringify(events));
    // 最终冷却已结束。
    assert.equal(gate.pauseRemaining() <= 0, true);
    assert.equal(cleanup(), 1);
  } finally {
    await gateway.close();
    test.mock.timers.reset();
  }
});

test('附加状态 wording 归一为 unconfirmed 且不标 riskSignal、不算空回执', async () => {
  const gateway = await startGateway(() => ({
    status: 200,
    body: JSON.stringify({ status: 'failed', retcode: 100, wording: ADDITIONAL_ERROR }),
  }));
  try {
    const transport = createMessageTransport({
      fetchImpl: globalThis.fetch,
      getHttpBaseUrl: () => gateway.baseUrl,
    });
    const delivery = await transport.postOneBot('group', '123', [{ type: 'text', data: { text: 'hi' } }]);
    assert.equal(gateway.requests.length, 1);
    assert.equal(delivery.status, 'unconfirmed');
    assert.notEqual(delivery.riskSignal, true);
    assert.equal(isQqEmptyReceipt(delivery), false);
    const verdict = classifyVideoDelivery(delivery);
    assert.equal(verdict.outcome, 'unconfirmed');
    assert.equal(verdict.riskSignal, false);
  } finally {
    await gateway.close();
  }
});

test('normalizeOneBotReceipt 表驱动：状态码/响应体组合归一化且不抛异常', () => {
  const cases = [
    { name: '成功带 message_id', response: { ok: true, status: 200 }, body: { status: 'ok', retcode: 0, data: { message_id: 77 } }, status: 'sent', messageId: 77 },
    { name: '成功但无 message_id', response: { ok: true, status: 200 }, body: { status: 'ok', retcode: 0, data: {} }, status: 'unconfirmed' },
    { name: 'HTTP 500 + HTML body=null', response: { ok: false, status: 500 }, body: null, status: 'unconfirmed' },
    { name: 'HTTP 404', response: { ok: false, status: 404 }, body: null, status: 'failed' },
    { name: 'status async', response: { ok: true, status: 200 }, body: { status: 'async' }, status: 'unconfirmed' },
  ];
  for (const c of cases) {
    const out = normalizeOneBotReceipt(c.response, c.body);
    assert.equal(out.status, c.status, c.name);
    if ('messageId' in c) assert.equal(out.messageId, c.messageId, c.name);
  }
  // 空对象/缺字段不抛异常，状态只能是三种合法值之一。
  for (const [response, body] of [[{ ok: true, status: 200 }, {}], [undefined, undefined], [{}, {}]]) {
    let out;
    assert.doesNotThrow(() => { out = normalizeOneBotReceipt(response, body); });
    assert.ok(['sent', 'unconfirmed', 'failed'].includes(out.status));
  }
});

test('normalizeSdkReceipt：空回执错误标 riskSignal，普通 timeout 不标，ECONNREFUSED 为 failed', () => {
  const empty = normalizeSdkReceipt(null, Object.assign(new Error('send failed'), {
    receipt: { status: 'failed', retcode: 100, wording: EMPTY_ERROR },
  }));
  assert.equal(empty.status, 'unconfirmed');
  assert.equal(empty.riskSignal, true);

  const timeout = normalizeSdkReceipt(null, Object.assign(new Error('request timeout'), { code: 'ETIMEDOUT' }));
  assert.equal(timeout.status, 'unconfirmed');
  assert.notEqual(timeout.riskSignal, true);
  assert.equal('riskSignal' in timeout, false);

  const refused = normalizeSdkReceipt(null, Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3000'), { code: 'ECONNREFUSED' }));
  assert.equal(refused.status, 'failed');
  assert.notEqual(refused.riskSignal, true);
});

test('真实 transport 的视频请求体：group_id 为数字，message[0] 是带 file 的 video 段', async () => {
  test.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const gateway = await startGateway(() => ({ status: 200, body: okBody(9) }));
  try {
    const { sender } = makeRealSender({ baseUrl: gateway.baseUrl });
    const result = await sender.uploadVideoToQQ('group:123', 'original.mp4', {});
    assert.equal(result.status, 'sent');
    assert.equal(result.messageId, 9);
    assert.equal(gateway.requests.length, 1);
    const req = gateway.requests[0];
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/send_group_msg');
    assert.equal(typeof req.body.group_id, 'number');
    assert.equal(req.body.group_id, 123);
    assert.ok(Array.isArray(req.body.message), 'message 应为数组');
    const segment = req.body.message[0];
    assert.equal(segment.type, 'video');
    assert.equal(typeof segment.data?.file, 'string');
    assert.ok(segment.data.file.length > 0, 'video 段 file 不能为空');
    assert.ok(segment.data.file.endsWith('prepared.mp4'), 'file 应是 prepareVideoForQq 给的文件：' + segment.data.file);
  } finally {
    await gateway.close();
    test.mock.timers.reset();
  }
});
