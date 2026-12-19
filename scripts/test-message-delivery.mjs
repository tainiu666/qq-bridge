import assert from 'node:assert/strict';
import test from 'node:test';
import { createMessageSendQueue } from '../src/message-send-queue.js';
import {
  createInboundMessageQueue,
  createMessageTransport,
  createOutboundMessageLedger,
  definitelyNotSubmitted,
  deliveryError,
  normalizeOneBotReceipt,
  normalizeSdkReceipt,
  toolSendBlocksFallback,
} from '../src/message-delivery.js';

const ok = (data, extra = {}) => ({ ok: true, status: 200, ...extra, json: async () => ({ status: 'ok', retcode: 0, data }) });

test('OneBot 正常回执统一抽取零、负数和整数字符串 message_id', () => {
  for (const message_id of [0, -15, '9007199254740993']) {
    const normalized = normalizeOneBotReceipt({ ok: true, status: 200 }, { status: 'ok', retcode: 0, data: { message_id } });
    assert.equal(normalized.status, 'sent');
    assert.equal(normalized.messageId, message_id);
  }
});

test('异步接受、缺 ID、坏 JSON 和超时按未确认处理', () => {
  assert.equal(normalizeOneBotReceipt({ ok: true }, { status: 'async', retcode: 1 }).status, 'unconfirmed');
  assert.equal(normalizeOneBotReceipt({ ok: true }, null).status, 'unconfirmed');
  assert.equal(normalizeOneBotReceipt({ ok: true }, { status: 'ok', retcode: 0, data: {} }).status, 'unconfirmed');
  assert.equal(normalizeSdkReceipt(null, Object.assign(new Error('request aborted'), { name: 'AbortError' })).status, 'unconfirmed');
  assert.equal(normalizeSdkReceipt(null, Object.assign(new Error('deadline'), { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } })).status, 'unconfirmed');
  assert.equal(normalizeSdkReceipt(null, new Error('QQ receipt not confirmed')).status, 'unconfirmed');
});

test('OneBot 与 SDK 对网关超时或断链文案使用相同的未确认判定', () => {
  for (const wording of ['request timed out', '连接断开', 'socket hang up']) {
    const body = { status: 'failed', retcode: 1200, wording };
    assert.equal(normalizeOneBotReceipt({ ok: true, status: 200 }, body).status, 'unconfirmed', wording);
    const error = Object.assign(new Error(wording), { response: body });
    assert.equal(normalizeSdkReceipt(null, error).status, 'unconfirmed', wording);
  }
});

test('MCP 分条发送的部分送达和未确认回执会阻止整段兜底重发', () => {
  for (const status of ['sent', 'queued', 'unconfirmed']) {
    const message = {
      isError: true,
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok: false,
          code: 'qq_delivery_incomplete',
          results: [{ index: 1, status }],
        }),
      }],
    };
    assert.equal(toolSendBlocksFallback(message), true, status);
  }

  const explicitlyFailed = {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({
      ok: false,
      code: 'qq_delivery_incomplete',
      results: [{ index: 1, status: 'failed' }],
    }) }],
  };
  assert.equal(toolSendBlocksFallback(explicitlyFailed), false);
  assert.equal(toolSendBlocksFallback({ isError: true, content: [{ type: 'text', text: '发送失败' }] }), false);
});

test('明确拒绝属于 failed，426 回执保留 HTTP API 配置提示', () => {
  const denied = normalizeOneBotReceipt({ ok: false, status: 403 }, { status: 'failed', retcode: 100, wording: 'denied' }, 'send_group_msg');
  assert.equal(denied.status, 'failed');
  assert.match(denied.error, /send_group_msg.*denied/);
  const wrongPort = normalizeOneBotReceipt({ ok: false, status: 426 }, { message: 'upgrade required' });
  assert.equal(wrongPort.status, 'failed');
  assert.match(wrongPort.error, /HTTP 426/);
  assert.equal(normalizeOneBotReceipt({ ok: false, status: 400 }, null).status, 'failed');
  assert.equal(normalizeOneBotReceipt({ ok: false, status: 503 }, null).status, 'unconfirmed');
  assert.deepEqual(deliveryError({ status: 'unconfirmed', error: 'unknown' }).deliveryStatus, 'unconfirmed');
});

test('OneBot adapter serializes the right target, headers and content and normalizes malformed JSON', async () => {
  const calls = [];
  let badJson = false;
  const transport = createMessageTransport({
    getHttpBaseUrl: () => 'http://fixture.invalid///',
    getAccessToken: () => 'fixture-token',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return {
        ok: true,
        status: 200,
        json: async () => {
          if (badJson) throw new Error('invalid json');
          return { status: 'ok', retcode: 0, data: { message_id: 0 } };
        },
      };
    },
  });
  const first = await transport.postOneBot('group', '456', [{ type: 'text', data: { text: 'hello' } }]);
  assert.equal(first.status, 'sent');
  assert.equal(first.messageId, 0);
  assert.equal(calls[0].url, 'http://fixture.invalid/send_group_msg');
  assert.equal(calls[0].options.headers.authorization, 'Bearer fixture-token');
  assert.deepEqual(JSON.parse(calls[0].options.body), { group_id: 456, message: [{ type: 'text', data: { text: 'hello' } }] });
  badJson = true;
  assert.equal((await transport.postOneBot('private', '789', [])).status, 'unconfirmed');
});

test('OneBot 节流结束后复核会话和取消信号，再提交请求', async () => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  let submitted = 0;
  let valid = true;
  const controller = new AbortController();
  const transport = createMessageTransport({
    paceHttp: () => { started.resolve(); return gate.promise; },
    fetchImpl: async () => { submitted++; return ok({ message_id: 3 }); },
  });
  const pending = transport.postOneBot('group', 1, [], {
    beforeSubmit() { if (!valid) throw new Error('session changed'); }
  });
  const cancelled = transport.postOneBot('private', 2, [], { signal: controller.signal });
  await started.promise;
  valid = false;
  controller.abort();
  gate.resolve();
  await assert.rejects(pending, /session changed/);
  assert.equal((await cancelled).status, 'failed');
  assert.equal(submitted, 0);
});

test('SDK adapter reports timeout as unconfirmed and explicit errors as failed', async () => {
  const transport = createMessageTransport();
  assert.equal((await transport.sendSdk({ sendGroupMessage: async () => ({ message_id: -1 }) }, 'group', 1, 'x')).status, 'sent');
  const delayed = { sendGroupMessage: () => new Promise(() => {}) };
  assert.equal((await transport.sendSdk(delayed, 'group', 1, 'x', { timeoutMs: 5 })).status, 'unconfirmed');
  const refused = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
  assert.equal((await transport.sendSdk({ sendGroupMessage: async () => { throw refused; } }, 'group', 1, 'x')).status, 'failed');
  assert.equal(definitelyNotSubmitted(refused), true);
  assert.equal(definitelyNotSubmitted(new Error('socket hang up')), false);
});

test('SDK error carrying async receipt stays unconfirmed and connect refusal survives wrapping', async () => {
  const asyncError = Object.assign(new Error('request completed'), { receipt: { status: 'async', retcode: 1 } });
  assert.equal(normalizeSdkReceipt(null, asyncError).status, 'unconfirmed');
  const refused = Object.assign(new Error('offline'), { code: 'ECONNREFUSED' });
  const wrapped = { raw: refused };
  assert.equal(definitelyNotSubmitted(wrapped), true);
  const sdkError = Object.assign(new Error('request completed'), { response: { status: 'failed', retcode: 1, data: null } });
  assert.equal(normalizeSdkReceipt(null, sdkError).status, 'unconfirmed');
  for (const name of ['SnowLumaParseError', 'SnowLumaConnectionError', 'SnowLumaAbortError']) {
    assert.equal(normalizeSdkReceipt(null, Object.assign(new Error('interrupted'), { name })).status, 'unconfirmed');
  }
});

test('入站在途和已处理事件去重，失败释放占位，无 ID 的两次事件都可提交', async () => {
  const queue = createInboundMessageQueue();
  const gate = Promise.withResolvers();
  const order = [];
  const submit = (ref, action) => queue.receive('group:2', ref, async ({ previous }) => {
    await previous;
    await action();
  });
  const first = submit('id-1', async () => { await gate.promise; order.push('first'); });
  await submit('id-1', () => assert.fail('concurrent duplicate'));
  const second = submit('id-2', () => order.push('second'));
  gate.resolve();
  await Promise.all([first, second]);
  await submit('id-1', () => assert.fail('completed duplicate'));
  await assert.rejects(submit('id-3', () => { throw new Error('failed'); }), /failed/);
  await submit('id-3', () => order.push('retry'));
  await submit('', () => order.push('anonymous'));
  await submit('', () => order.push('anonymous'));
  assert.deepEqual(order, ['first', 'second', 'retry', 'anonymous', 'anonymous']);
});

test('transport adapters share the conversation queue for SDK and OneBot sends', async () => {
  const sendQueue = createMessageSendQueue({ keyOf: key => String(key).replace(/\.guest$/, '') });
  const order = [];
  let finishFirst;
  let firstStarted;
  const firstGate = new Promise(resolve => { finishFirst = resolve; });
  const started = new Promise(resolve => { firstStarted = resolve; });
  const transport = createMessageTransport({
    sendQueue,
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      order.push(body.message[0].data.text);
      return ok({ message_id: order.length });
    },
    getHttpBaseUrl: () => 'http://fixture.invalid',
  });
  const bot = {
    async sendGroupMessage(_id, _message) {
      order.push('first');
      firstStarted();
      await firstGate;
      return { message_id: 1 };
    }
  };
  const first = transport.sendSdk(bot, 'group', 4, 'first');
  await started;
  const second = transport.postOneBot('group', 4, [{ type: 'text', data: { text: 'second' } }]);
  assert.deepEqual(order, ['first']);
  finishFirst();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['first', 'second']);
});

test('出站台账按最近发送顺序淘汰旧会话，重复回执刷新保留顺序', () => {
  const ledger = createOutboundMessageLedger({ maxConversations: 2 });
  ledger.record('group:1', 42);
  ledger.record('group:2', 42);
  assert.equal(ledger.record('group:1', 42), false);
  ledger.record('private:2', 42);
  assert.equal(ledger.size, 2);
  assert.equal(ledger.recent('group:1').length, 1);
  assert.equal(ledger.recent('group:2').length, 0);
  assert.equal(ledger.recent('private:2').length, 1);
});

test('出站 ID 台账按规范会话有界且对重复 message_id 幂等', () => {
  const ledger = createOutboundMessageLedger({ canonicalKey: key => String(key).replace(/\.guest$/, ''), limit: 2 });
  assert.equal(ledger.record('group:1', { status: 'sent' }), false);
  assert.equal(ledger.record('group:1', { status: 'sent', messageId: 'bad' }), false);
  assert.equal(ledger.record('group:1', -15), true);
  assert.equal(ledger.record('group:1.guest', { status: 'unconfirmed' }, { kind: 'image' }), false);
  assert.equal(ledger.record('group:1', { message_id: 0 }, { kind: 'text', preview: 'first' }), true);
  assert.equal(ledger.record('group:1.guest', { message_id: '-2' }, { kind: 'image', preview: 'second' }), true);
  assert.equal(ledger.record('group:1', { message_id: 0 }, { kind: 'video', preview: 'updated' }), false);
  assert.deepEqual(ledger.recent('group:1', 5).map(row => row.messageId), ['0', '-2']);
  assert.equal(ledger.recent('group:1', 1)[0].kind, 'video');
  assert.equal(ledger.remove('group:1', ['0', '-2']), 2);
  assert.equal(ledger.recent('group:1').length, 0);
});
