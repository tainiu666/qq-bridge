// Offline bridge benchmark. The VM runs the real handlers; only the model and QQ are fixtures.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { bridgeHarness, startFixtureQqTurn } from './audit-bridge-harness.mjs';
import { createGroupState } from '../src/group-state.js';
import { createMessageSendQueue } from '../src/message-send-queue.js';

const groups = Array.from({ length: 12 }, (_, i) => String(456 + i));
const gatewayMs = 4;
const batches = 30;
const warmup = 5;
const now = () => performance.now();
const round = ms => Number(ms.toFixed(3));

function percentiles(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const at = p => round(sorted[Math.ceil(p * sorted.length) - 1]);
  return { p50: at(0.5), p95: at(0.95) };
}

function probes(memoryOnly) {
  const inside = new AsyncLocalStorage();
  const waits = [];
  const saves = [];
  const writes = [];
  const counters = { writeAttempts: 0, saveFailures: 0 };
  let lastSnapshot;
  let nextId = 10000;
  const globals = {
    createMessageSendQueue(options) {
      const queue = createMessageSendQueue(options);
      const enqueue = queue.enqueue;
      queue.enqueue = (key, operation) => {
        // The nested transport reuses the batch slot. Count the outer send exactly once.
        if (inside.getStore()) return enqueue(key, operation);
        const start = now();
        return enqueue(key, () => {
          waits.push(now() - start);
          return inside.run(true, operation);
        });
      };
      return queue;
    },
    createGroupState(options) {
      const state = createGroupState({
        ...options,
        atomicWriteTextSynced(file, text) {
          counters.writeAttempts++;
          if (!memoryOnly) {
            const start = now();
            options.atomicWriteTextSynced(file, text);
            writes.push(now() - start);
          }
          lastSnapshot = text;
        }
      });
      const save = state.saveSocialV2State;
      state.saveSocialV2State = (...args) => {
        const start = now();
        const result = save(...args);
        saves.push(now() - start);
        if (result === false) counters.saveFailures++;
        return result;
      };
      return state;
    },
    async fetch(url) {
      assert.ok(String(url).endsWith('/send_group_msg'));
      await delay(gatewayMs);
      return { ok: true, status: 200, json: async () => ({
        status: 'ok', retcode: 0, data: { message_id: ++nextId }
      }) };
    }
  };
  return { globals, waits, saves, writes, counters, memoryOnly, get lastSnapshot() { return lastSnapshot; } };
}

async function measure(name, probe, batch, width) {
  const { waits, saves, writes, counters, memoryOnly } = probe;
  for (let i = 0; i < warmup; i++) await batch(i);
  assert.equal(counters.saveFailures, 0);
  assert.equal(writes.length, memoryOnly ? 0 : counters.writeAttempts);
  waits.length = saves.length = writes.length = 0;
  counters.writeAttempts = 0;
  const loop = monitorEventLoopDelay({ resolution: 1 });
  const elapsed = [];
  loop.enable();
  try {
    await delay(5);
    for (let i = 0; i < batches; i++) elapsed.push(...await batch(i + warmup));
    await delay(5);
  } finally {
    loop.disable();
  }
  const n = elapsed.length;
  assert.equal(n, batches * width);
  assert.equal(waits.length, n, 'expected one outer queue operation per message');
  assert.equal(counters.saveFailures, 0);
  assert.equal(writes.length, memoryOnly ? 0 : counters.writeAttempts);
  assert.ok(loop.count > 0);
  const perRequest = samples => round(samples.reduce((a, b) => a + b, 0) / n);
  return {
    name, n, elapsedMs: percentiles(elapsed), queueMs: percentiles(waits),
    loopMs: { p95: round(loop.percentile(95) / 1e6), p99: round(loop.percentile(99) / 1e6) },
    saves: saves.length, ...counters, diskWrites: writes.length,
    saveMsPerRequest: perRequest(saves), writeMsPerRequest: perRequest(writes)
  };
}

async function chat() {
  const probe = probes(false);
  const h = await bridgeHarness({ config: { ackMessage: '', sendDelayMs: 0 }, globals: probe.globals });
  try {
    h.setMode('chat');
    const sessionId = await h.ensureSession('group:456');
    const send = h.bot.sendGroupMessage.bind(h.bot);
    h.bot.sendGroupMessage = async (...args) => { await delay(gatewayMs); return send(...args); };
    return await measure('incoming-to-reply', probe, async i => {
      const turn = i + 1;
      const text = `T${String(turn).padStart(2, '0')}`;
      const start = now();
      await h.handleIncoming('group', '456', {
        post_type: 'message', message_type: 'group', self_id: 10002, group_id: 456,
        user_id: 999, message_id: 8000 + turn, sender: { nickname: 'fixture' },
        raw_message: text, message: [{ type: 'text', data: { text } }]
      }, h.cfg);
      assert.equal(h.calls.prompts.length, turn);
      const rpcId = h.calls.prompts.at(-1).requestId;
      let seq = turn * 4;
      for (const [type, data] of [
        ['turn/start', { turn }], ['user/message', { source: { kind: 'user', rpcId } }],
        ['assistant/message', { turn, message: { content: [{ type: 'text', text }] } }],
        ['turn/end', { turn, reason: { kind: 'completed' } }]
      ]) {
        await h.dispatchDshFrame({ payload: { type: 'session/event', sessionId, event: { seq: seq++, type, data } } });
      }
      assert.equal(h.calls.sent.length, turn);
      assert.equal(h.calls.sent.at(-1).text, text);
      return [now() - start];
    }, 1);
  } finally { await h.close(); }
}

async function groupSend(shared, memoryOnly) {
  const probe = probes(memoryOnly);
  const h = await bridgeHarness({
    globals: probe.globals,
    config: {
      allow: { groups, private: ['123'] },
      socialV2: { qqPacing: { enabled: false }, send: { maxSendPerMinute: 500, maxSendPerHour: 500 } }
    }
  });
  let server;
  try {
    h.setMode('reserved2');
    const keys = groups.map(id => `group:${id}`);
    for (const key of keys.slice(0, shared ? 1 : 4)) await startFixtureQqTurn(h, key);
    for (const key of keys) {
      const state = h.getSocialV2State(key);
      state.recentMessages = Array.from({ length: 100 }, (_, i) => ({
        sender: '我', text: 'fixture history', plain: 'fixture history', isSelf: true,
        messageId: String(i + 1), time: 1700000000000 + i
      }));
    }
    server = h.startConsoleServer();
    if (!server.listening) await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/api/socialV2/send-message`;
    const name = `${shared ? 'same' : 'cross'}-group-${memoryOnly ? 'serialize-only' : 'disk'}`;
    const result = await measure(name, probe, async i => {
      const requests = Array.from({ length: 4 }, async (_, j) => {
        const key = keys[shared ? 0 : j];
        const start = now();
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-console-token': h.cfg.consoleToken,
            'x-agent-token': h.getSocialV2State(key).agentToken
          },
          body: JSON.stringify({ key, messages: [`reply ${i}-${j}`] })
        });
        const data = await response.json();
        assert.equal(response.status, 200, data.error);
        assert.equal(data.sent, 1);
        const elapsed = now() - start;
        // Concurrent replies can share a checkpoint. Each response must already be covered by one.
        const id = String(data.results[0].messageId);
        assert.ok(probe.lastSnapshot.includes('"messageId":"' + id + '"'), 'missing saved receipt ' + id);
        return elapsed;
      });
      const completed = await Promise.allSettled(requests);
      return completed.map(item => {
        if (item.status === 'rejected') throw item.reason;
        return item.value;
      });
    }, 4);
    assert.ok(result.writeAttempts >= (shared ? result.n : batches), 'expected a checkpoint for each serial send or parallel batch');
    if (!memoryOnly) {
      const { conversations } = JSON.parse(await readFile(path.join(h.temp, 'state', 'social-v2.json'), 'utf8'));
      for (const key of keys.slice(0, shared ? 1 : 4)) {
        assert.equal(conversations[key].sendTimes.length, (warmup + batches) * (shared ? 4 : 1));
        assert.equal(conversations[key].recentMessages.at(-1).messageId, h.getSocialV2State(key).recentMessages.at(-1).messageId);
      }
    }
    return result;
  } finally {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await h.close();
  }
}

console.log(JSON.stringify({ node: process.version, platform: process.platform, warmup, batches, gatewayMs, groups: groups.length }));
console.log(JSON.stringify(await chat()));
for (const shared of [true, false]) {
  for (const memoryOnly of [false, true]) console.log(JSON.stringify(await groupSend(shared, memoryOnly)));
}
