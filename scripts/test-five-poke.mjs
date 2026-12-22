import test from 'node:test';
import assert from 'node:assert/strict';
import { registerGroupSendRoutes } from '../src/console/group-send.js';
import { tryReserveSendQuota } from '../src/group-send-policy.js';
import { createMessageSendQueue } from '../src/message-send-queue.js';

function makeHarness({ raw, queue } = {}) {
  const routes = new Map();
  const on = (method, path, handler) => routes.set(`${method} ${path}`, handler);
  const state = { sendTimes: [], recentMessages: [], wakeConfig: { noActionCount: 0 } };
  let saved = 0;
  const deps = {
    authorizeGroup: () => true,
    v2SessionInterjectionError: () => null,
    modeAllowed: () => true,
    normalizeConvKeyInput: k => k,
    shouldBlockSilentReply: () => false,
    SENSITIVE_RE: /never-match/,
    hasKnownTokenFragment: () => false,
    getSocialV2State: () => state,
    reserveSendQuota: (key, st, count, now, sendJson) => {
      const reservedAt = tryReserveSendQuota(st, count, now, { maxSendPerMinute: 100, maxSendPerHour: 1000 }, false);
      if (reservedAt === false) { sendJson({ ok: false, error: 'limit' }, 429); return false; }
      return reservedAt;
    },
    deliverText: async () => null,
    saveSocialV2State: () => { saved += 1; },
    log: () => {},
    appendActivity: () => {},
    resolveReplyTargetV2: () => null,
    recentOutboundMessageIds: () => [],
    recallOneBotMessage: async () => ({ ok: true }),
    outboundMessageLedger: { remove: () => {} },
    captureSendGuard: () => () => {},
    assertGroupMember: async () => null,
    socialV2: { paused: false },
    bot: { raw },
    cfg: { socialV2: { context: { recentLimit: 100 }, send: {} } },
    messageSendQueue: queue,
    currentMode: 'reserved2'
  };
  registerGroupSendRoutes(on, deps);
  const handler = routes.get('POST /api/socialV2/send-poke');
  async function call(body) {
    let response;
    const ctx = {
      req: { headers: { 'x-agent-token': 'test-token' } },
      readBody: async () => body,
      sendJson: (payload, status = 200) => { response = { payload, status }; }
    };
    await handler(ctx);
    return response;
  }
  return { call, state, saved: () => saved };
}

test('拍一拍断连/超时按未确认返回 502 且不退额度', async () => {
  const h = makeHarness({
    raw: async () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); }
  });
  const res = await h.call({ key: 'group:1001', targetUserId: '2002' });
  assert.equal(res.status, 502);
  assert.equal(res.payload.ok, false);
  assert.equal(res.payload.sendStatus, 'unconfirmed');
  assert.equal(res.payload.unconfirmed, 1);
  assert.equal(h.state.sendTimes.length, 1);
});

test('拍一拍明确失败（业务拒绝/连接被拒）回退额度并返回 500', async () => {
  for (const error of [
    Object.assign(new Error('bot 不在群'), { code: 'EUNKNOWN' }),
    Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' })
  ]) {
    const h = makeHarness({ raw: async () => { throw error; } });
    const res = await h.call({ key: 'group:1001', targetUserId: '2002' });
    assert.equal(res.status, 500);
    assert.equal(res.payload.ok, false);
    assert.equal(res.payload.sendStatus, undefined);
    assert.equal(h.state.sendTimes.length, 0);
  }
});

test('拍一拍复用会话发送队列，不插队到文字批次中间', async () => {
  const queue = createMessageSendQueue();
  const order = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const batch = queue.enqueue('group:1001', async () => {
    order.push('batch-start');
    await gate;
    order.push('batch-end');
  });
  const h = makeHarness({ queue, raw: async () => { order.push('poke'); } });
  const pending = h.call({ key: 'group:1001', targetUserId: '2002' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ['batch-start']);
  release();
  await batch;
  const res = await pending;
  assert.equal(res.status, 200);
  assert.equal(res.payload.ok, true);
  assert.deepEqual(order, ['batch-start', 'batch-end', 'poke']);
});
