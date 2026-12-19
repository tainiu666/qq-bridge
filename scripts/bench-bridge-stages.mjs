// Offline only. The harness runs bridge handlers with fixture DSH and QQ endpoints.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { bridgeHarness, startFixtureQqTurn } from './audit-bridge-harness.mjs';
import { createTextDelivery } from '../src/console/text-delivery.js';
import { createGroupState } from '../src/group-state.js';
import { createMessageTransport } from '../src/message-delivery.js';
import { createMessageSendQueue } from '../src/message-send-queue.js';

const gatewayMs = 4;
const warmupBatches = 3;
const samples = 30;
const key = 'group:456';
const now = () => performance.now();

function percentiles(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const percentile = p => Number(sorted[Math.ceil(p * sorted.length) - 1].toFixed(3));
  return { p50: percentile(0.5), p95: percentile(0.95) };
}

// Each named timestamp ends one exclusive stage. Validate individual totals before aggregation.
function durations(start, ends) {
  let previous = start;
  const row = {};
  for (const [stage, end] of Object.entries(ends)) {
    assert.ok(end >= previous, 'missing or unordered timestamp for ' + stage);
    row[stage] = end - previous;
    previous = end;
  }
  const total = Object.values(row).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(total - (previous - start)) < 0.001);
  return { ...row, total: previous - start };
}

function summarize(rows) {
  assert.equal(rows.length, samples);
  return Object.fromEntries(Object.keys(rows[0]).map(stage => [stage, percentiles(rows.map(row => row[stage]))]));
}

function traceQueue(getTrace, order) {
  return options => {
    const queue = createMessageSendQueue(options);
    const enqueue = queue.enqueue;
    queue.enqueue = (target, operation) => {
      const trace = getTrace();
      // Nested sends reuse the batch's queue slot.
      if (trace.queued != null) return enqueue(target, operation);
      trace.queued = now();
      order.push(trace);
      return enqueue(target, () => {
        trace.running = now();
        return operation();
      });
    };
    return queue;
  };
}

async function ordinaryChat(modelWaitMs) {
  let trace;
  const order = [];
  const h = await bridgeHarness({
    config: { ackMessage: '', sendDelayMs: 0, socialV2: { qqPacing: { enabled: false } } },
    globals: { createMessageSendQueue: traceQueue(() => trace, order) }
  });
  try {
    h.setMode('chat');
    const sessionId = await h.ensureSession(key);
    const send = h.bot.sendGroupMessage.bind(h.bot);
    h.bot.sendGroupMessage = async (...args) => {
      trace.gateway = now();
      await delay(gatewayMs);
      const receipt = await send(...args);
      trace.received = now();
      return receipt;
    };
    const prompt = h.api.sessions.prompt;
    h.api.sessions.prompt = async (...args) => {
      const result = await prompt(...args);
      trace.accepted = now();
      return result;
    };
    const rows = [];
    for (let turn = 1; turn <= warmupBatches + samples; turn++) {
      const text = 'T' + String(turn).padStart(2, '0');
      let seq = turn * 4;
      const frame = (type, data) => h.dispatchDshFrame({
        payload: { type: 'session/event', sessionId, event: { seq: seq++, type, data } }
      });
      trace = { start: now() };
      await h.handleIncoming('group', '456', {
        post_type: 'message', message_type: 'group', self_id: 10002, group_id: 456,
        user_id: 999, message_id: 12000 + turn, sender: { nickname: 'fixture' },
        raw_message: text, message: [{ type: 'text', data: { text } }]
      }, h.cfg);
      assert.equal(h.calls.prompts.length, turn);
      const rpcId = h.calls.prompts.at(-1).requestId;
      await frame('turn/start', { turn });
      await frame('user/message', { source: { kind: 'user', rpcId } });
      const waiting = now();
      if (modelWaitMs) await delay(modelWaitMs);
      const assistant = now();
      await frame('assistant/message', { turn, message: { content: [{ type: 'text', text }] } });
      await frame('turn/end', { turn, reason: { kind: 'completed' } });
      const completed = now();
      assert.equal(h.calls.sent.length, turn);
      assert.equal(h.calls.sent.at(-1).text, text);
      assert.equal(order.length, turn);
      const row = durations(trace.start, {
        submit: trace.accepted, turnSetup: waiting, modelWait: assistant, prepare: trace.queued,
        queue: trace.running, transport: trace.gateway, gateway: trace.received, finish: completed
      });
      if (turn > warmupBatches) rows.push({ ...row, toReceipt: trace.received - trace.start });
    }
    return { name: 'ordinary-chat', modelWaitMs, stagesMs: summarize(rows) };
  } finally {
    await h.close();
  }
}

async function groupChat(gapMs) {
  const context = new AsyncLocalStorage();
  const traces = new Map();
  const order = [];
  const sent = [];
  let snapshot;
  const writes = [];
  const globals = {
    createMessageSendQueue: traceQueue(() => context.getStore(), order),
    createTextDelivery(options) {
      const delivery = createTextDelivery({
        ...options,
        async recordSentMessagesV2(...args) {
          const trace = context.getStore();
          trace.commit = now();
          await options.recordSentMessagesV2(...args);
          trace.saved = now();
          assert.ok(snapshot.includes('"messageId":"' + trace.id + '"'), 'missing saved receipt');
        }
      });
      const deliver = delivery.deliverText;
      delivery.deliverText = request => context.run(traces.get(request.messages[0]), () => deliver(request));
      return delivery;
    },
    createMessageTransport(options) {
      return createMessageTransport({
        ...options,
        async paceHttp(segments) {
          const trace = context.getStore();
          trace.pacing = now();
          await options.paceHttp(segments);
          trace.paced = now();
        }
      });
    },
    async fetch(url) {
      assert.ok(String(url).endsWith('/send_group_msg'));
      const trace = context.getStore();
      trace.gateway = now();
      trace.id = 20000 + sent.push(trace);
      await delay(gatewayMs);
      return { ok: true, status: 200, json: async () => {
        trace.received = now();
        return { status: 'ok', retcode: 0, data: { message_id: trace.id } };
      } };
    },
    createGroupState(options) {
      return createGroupState({
        ...options,
        atomicWriteTextSynced(file, text) {
          const start = now();
          options.atomicWriteTextSynced(file, text);
          writes.push(now() - start);
          snapshot = text;
        }
      });
    }
  };
  const h = await bridgeHarness({ globals, config: { socialV2: {
    qqPacing: { enabled: gapMs > 0, sendGapMinMs: gapMs, sendGapMaxMs: gapMs },
    send: { maxSendPerMinute: 500, maxSendPerHour: 500 }
  } } });
  let server;
  try {
    h.setMode('reserved2');
    await startFixtureQqTurn(h, key);
    server = h.startConsoleServer();
    if (!server.listening) await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port + '/api/socialV2/send-message';
    const headers = {
      'content-type': 'application/json', 'x-console-token': h.cfg.consoleToken,
      'x-agent-token': h.getSocialV2State(key).agentToken
    };
    async function request(text) {
      const trace = { start: now() };
      traces.set(text, trace);
      const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ key, messages: [text] }) });
      const data = await response.json();
      const completed = now();
      assert.equal(response.status, 200, data.error);
      assert.equal(data.sent, 1);
      assert.equal(String(data.results[0].messageId), String(trace.id));
      return durations(trace.start, {
        toQueue: trace.queued, queue: trace.running, prepare: trace.pacing, pacing: trace.paced,
        transport: trace.gateway, gateway: trace.received, processReceipt: trace.commit,
        commit: trace.saved, response: completed
      });
    }
    const rows = [];
    for (let batch = 0; batch < warmupBatches + samples / 2; batch++) {
      if (batch === warmupBatches) writes.length = 0;
      const results = await Promise.allSettled([request('A' + batch), request('B' + batch)]);
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
        if (batch >= warmupBatches) rows.push(result.value);
      }
    }
    assert.equal(order.length, traces.size);
    assert.equal(sent.length, order.length);
    assert.equal(new Set(sent).size, traces.size);
    for (const [index, trace] of order.entries()) assert.equal(sent[index], trace);
    const state = JSON.parse(await readFile(path.join(h.temp, 'state', 'social-v2.json'), 'utf8'));
    const history = state.conversations[key].recentMessages;
    assert.deepEqual(history.slice(-sent.length).map(item => String(item.messageId)), sent.map(trace => String(trace.id)));
    assert.ok(writes.length > 0);
    if (gapMs) assert.ok(rows.some(row => row.pacing > gapMs / 2), 'expected pacing wait');
    return { name: 'same-group-http', gapMs, concurrency: 2, stagesMs: summarize(rows),
      // A shared write may cover several commits. Report its cost separately per write.
      diskWrites: writes.length, perWriteMs: percentiles(writes) };
  } finally {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await h.close();
  }
}

console.log(JSON.stringify({ node: process.version, platform: process.platform, warmupBatches, samples, gatewayMs }));
for (const gap of [0, 40]) console.log(JSON.stringify(await groupChat(gap)));
for (const wait of [0, 250]) console.log(JSON.stringify(await ordinaryChat(wait)));
