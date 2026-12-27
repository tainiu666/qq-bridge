// 离线协议回归：remote.mux / session/follow / 断线重连 / turn/end 缺失 / session/not-found。
// 不联网、不依赖 node_modules：用 Node 的 module.registerHooks 为缺失的裸模块提供最小桩，
// 用 FakeSocket 替代全局 WebSocket 模拟服务端帧。测试产物只写在本单 .dispatch-tmp/ 下。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import module from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const tmpRoot = path.join(root, '.dispatch-tmp', `test-dsh-event-recovery-${process.pid}`);
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const sleep = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));
async function waitFor(predicate, label, timeoutMs = 3000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`等待超时: ${label}`);
    await sleep(5);
  }
}
const tick = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); };

// ── 缺失依赖的最小桩（dsh-client 运行时才会用到，测试路径不触碰网络/落盘）──
module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'js-yaml') return { url: 'offline-stub:js-yaml', shortCircuit: true };
    if (specifier === '@deepseek-ai/dsh-host-apiproxy/client') return { url: 'offline-stub:apiproxy-client', shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'offline-stub:js-yaml') {
      return { format: 'module', shortCircuit: true, source: 'export default { load: () => ({}), dump: () => "" };' };
    }
    if (url === 'offline-stub:apiproxy-client') {
      return {
        format: 'module', shortCircuit: true,
        source: [
          'export class AbstractApiClient {',
          '  constructor(timeoutMs) { this.timeoutMs = timeoutMs; }',
          '  resolveBase() { return ""; }',
          '  async _doFetchWithAuth() { throw new Error("offline-test: _doFetchWithAuth 不可用"); }',
          '}'
        ].join('\n')
      };
    }
    return nextLoad(url, context);
  },
});

const dshClient = await import(pathToFileURL(path.join(root, 'src', 'dsh-client.js')).href);
const { createSessionRuntime } = await import(pathToFileURL(path.join(root, 'src', 'session-runtime.js')).href);
const { reasonKindOf } = await import(pathToFileURL(path.join(root, 'src', 'dsh-turn-collector.js')).href);
const {
  NodeApiClient, classifyMuxError, createTurnCollector,
  FOLLOW_OPEN_BATCH_SIZE, FOLLOW_OPEN_BATCH_DELAY_MS, FOLLOW_REOPEN_BASE_MS, FOLLOW_REOPEN_FACTOR,
  FOLLOW_REOPEN_MAX_MS, FOLLOW_REOPEN_MAX_ATTEMPTS, FOLLOW_SNAPSHOT_MESSAGES,
} = dshClient;

// ── FakeSocket：模拟 remote.mux 的 WebSocket ──
class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];
  constructor(url, init) {
    this.url = String(url);
    this.init = init;
    this.readyState = 0;
    this.sent = [];
    this.listeners = new Map();
    FakeSocket.instances.push(this);
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  dispatch(type, event = {}) { for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event); }
  send(raw) {
    if (this.readyState !== FakeSocket.OPEN) throw new Error('socket send while not open');
    this.sent.push(JSON.parse(raw));
  }
  close() {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    this.dispatch('close', {});
  }
  accept() { this.readyState = FakeSocket.OPEN; this.dispatch('open', {}); }
  deliver(frame) { this.dispatch('message', { data: JSON.stringify(frame) }); }
  drop() { this.readyState = FakeSocket.CLOSED; this.dispatch('close', {}); }
}
globalThis.WebSocket = FakeSocket;

function newClient() {
  const client = new NodeApiClient('http://127.0.0.1:9', 4000, {});
  client.cookie = 'offline-cookie';
  client.ensureAuth = async () => client.cookie;
  return client;
}
const followOpens = (socket) => socket.sent.filter((f) => f.type === 'open' && f.endpoint === 'session/follow');
const eventOpen = (socket) => socket.sent.find((f) => f.type === 'open' && f.endpoint === '$events');
const sessionOf = (open) => open.payload.args.request.address.sessionId;
const streamIdFor = (socket, sessionId) => followOpens(socket).find((f) => sessionOf(f) === sessionId)?.streamId;
async function openMux(client) {
  const before = FakeSocket.instances.length;
  const iterator = client.events.mux({});
  const frames = [];
  let finished = false;
  const run = (async () => {
    try { for await (const envelope of iterator) frames.push(envelope); } finally { finished = true; }
  })();
  await waitFor(() => FakeSocket.instances.length > before, '创建 mux socket');
  const socket = FakeSocket.instances.at(-1);
  socket.accept();
  await waitFor(() => Boolean(eventOpen(socket)), '$events 打开');
  return { socket, frames, run, isFinished: () => finished };
}
const results = [];
async function test(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`✔ ${name}`); }
  catch (error) { results.push({ name, ok: false, error }); console.log(`✘ ${name}: ${error?.stack ?? error}`); }
}

await test('1. classifyMuxError 错误分类', async () => {
  assert.equal(classifyMuxError({ code: 'session/not-found', message: 'Session not found: x' }).kind, 'session-not-found');
  assert.equal(classifyMuxError({ code: 'session/not-found', message: 'Session not found: x' }).permanent, true);
  assert.equal(classifyMuxError({ code: 'x', message: 'stored log is corrupt: ...' }).permanent, false);
  assert.equal(classifyMuxError({ code: 'ERR_AUTH', message: 'HTTP 401 unauthorized' }).kind, 'auth');
  assert.equal(classifyMuxError({ code: 'rate', message: 'too many requests 429' }).kind, 'rate-limited');
  assert.equal(classifyMuxError({ code: 'x', message: 'socket closed ECONNRESET' }).kind, 'transport');
  assert.equal(classifyMuxError({ code: 'x', message: 'unexpected remote stream frame' }).kind, 'protocol');
  assert.equal(classifyMuxError(new Error('something odd')).kind, 'unknown');
  assert.equal(classifyMuxError('session/not-found').kind, 'session-not-found');
});

await test('2. collector：reason 缺失/畸形不当作 completed 且清理回合状态', async () => {
  const collector = createTurnCollector();
  collector.push({ type: 'turn/start', data: { turn: 7 } });
  collector.push({ type: 'assistant/message', seq: 1, data: { turn: 7, message: { content: [{ type: 'text', text: '恢复' }] } } });
  assert.equal(collector.size(), 1);
  const ended = collector.push({ type: 'turn/end', data: { turn: 7 }, seq: 2 });
  assert.equal(ended.turn, 7);
  assert.equal(ended.reason, undefined);
  assert.equal(ended.reasonKind, 'unknown');
  assert.equal(ended.text, '恢复');
  assert.equal(collector.size(), 0, 'turn/end 后不得残留 collector 造成假忙');
  assert.equal(collector.has(7), false);
  assert.equal(reasonKindOf({ kind: 'completed' }), 'completed');
  assert.equal(reasonKindOf('aborted'), 'aborted');
  assert.equal(reasonKindOf({ kind: 'whatever' }), 'unknown');
  assert.equal(reasonKindOf(null), 'unknown');

  // 对象 reason 正常传递；字符串 turn 键与数字键归一
  collector.push({ type: 'turn/start', data: { turn: '8' } });
  collector.push({ type: 'assistant/message', seq: 3, data: { turn: 8, message: { content: [{ type: 'text', text: 'ok' }] } } });
  const ended2 = collector.push({ type: 'turn/end', data: { turn: '8', reason: { kind: 'completed' } }, seq: 4 });
  assert.equal(ended2.reasonKind, 'completed');
  assert.equal(ended2.text, 'ok');
  assert.equal(collector.size(), 0);
});

await test('3. collector：turn/end 缺 turn 时只关闭唯一开放回合，多个开放回合不猜', async () => {
  const c = createTurnCollector();
  c.push({ type: 'turn/start', data: { turn: 1 } });
  c.push({ type: 'assistant/message', seq: 10, data: { turn: 1, message: { content: [{ type: 'text', text: 'a' }] } } });
  const ended = c.push({ type: 'turn/end', data: { reason: { kind: 'completed' } }, seq: 11 });
  assert.equal(String(ended.turn), '1');
  assert.equal(ended.text, 'a');
  assert.equal(c.size(), 0);

  const c2 = createTurnCollector();
  c2.push({ type: 'turn/start', data: { turn: 1 } });
  c2.push({ type: 'turn/start', data: { turn: 2 } });
  c2.push({ type: 'assistant/message', seq: 12, data: { turn: 2, message: { content: [{ type: 'text', text: 'b' }] } } });
  const endedMissing = c2.push({ type: 'turn/end', data: { reason: { kind: 'completed' } }, seq: 13 });
  assert.equal(endedMissing, null);
  assert.equal(c2.size(), 2);
  assert.equal(c2.push({ type: 'turn/end', data: { turn: 2, reason: 'completed' } }).text, 'b');
  // 明确的 turn/end 关闭对应回合
  const ended2 = c2.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, seq: 14 });
  assert.equal(String(ended2.turn), '1');
  assert.equal(c2.openTurns().join(','), '');
  assert.equal(c2.size(), 0);
  c2.reset();
  assert.equal(c2.size(), 0);
});

await test('4. collector：seq 去重、重放 turn/start 不重置文本、畸形 message 不占键', async () => {
  const c = createTurnCollector();
  c.push({ type: 'turn/start', data: { turn: 1 } });
  c.push({ type: 'assistant/chunk', seq: 1, data: { turn: 1, delta: 'x' } });
  c.push({ type: 'assistant/message', seq: 2, data: { turn: 1, message: { content: [{ type: 'text', text: '收到' }] } } });
  c.push({ type: 'assistant/message', seq: '2', data: { turn: 1, message: { content: [{ type: 'text', text: '收到' }] } } });
  c.push({ type: 'turn/start', data: { turn: 1 } }); // 重连快照重放 turn/start
  c.push({ type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: 'not-array' } } });
  c.push({ type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: '!' }] } } });
  c.push({ type: 'assistant/message', seq: 4, data: { turn: 1, message: { content: [{ type: 'text', text: '收到' }] } } });
  const ended = c.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.equal(ended.text, '收到!收到');
});

await test('5. collection：历史快照不触发回合收尾，重连后只补足开放回合', async () => {
  const client = newClient();
  const mux = await openMux(client);
  client.events.follow('sess-hist');
  await waitFor(() => Boolean(streamIdFor(mux.socket, 'sess-hist')), 'follow sess-hist');
  const sid = streamIdFor(mux.socket, 'sess-hist');
  assert.equal(sessionOf(followOpens(mux.socket)[0]), 'sess-hist');
  assert.equal(followOpens(mux.socket)[0].payload.args.request.maxMessages, FOLLOW_SNAPSHOT_MESSAGES);
  const records = [
    { seq: 1, type: 'event', event: { seq: 1, type: 'turn/start', data: { turn: 1 } } },
    { seq: 2, type: 'event', event: { seq: 2, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '历史回复' }] } } } },
    { seq: 3, type: 'event', event: { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
    { seq: 4, type: 'event', event: { seq: 4, type: 'turn/start', data: { turn: 2 } } },
    { seq: 5, type: 'event', event: { seq: 5, type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: '前半段' }] } } } }
  ];
  mux.socket.deliver({ type: 'item', streamId: sid, value: { type: 'snapshot', records, projections: {}, hasMore: false } });
  await waitFor(() => mux.frames.some((f) => f.payload?.type === 'session/snapshot'), 'snapshot 帧');
  // 快照以独立帧类型下发，绝不混进 session/event
  assert.equal(mux.frames.some((f) => f.payload?.type === 'session/event'), false, '快照里的历史 turn/end 不得走事件通道');
  const snapshotFrame = mux.frames.find((f) => f.payload?.type === 'session/snapshot');
  assert.equal(snapshotFrame.payload.sessionId, 'sess-hist');
  assert.equal(snapshotFrame.payload.snapshot.records.length, records.length);

  // 复刻 bridge.rebuildInFlightCollector：只重放开放回合 turn 2
  const collector = createTurnCollector();
  collector.push({ type: 'turn/start', data: { turn: '2' } });
  for (const entry of records) {
    const ev = entry.type === 'event' ? entry.event : entry;
    if (ev?.type === 'assistant/message' && String(ev.data?.turn) === '2') collector.push(ev);
  }
  // 重连后的 live 增量与 turn/end
  mux.socket.deliver({ type: 'item', streamId: sid, value: { type: 'event', event: { seq: 9, type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: '后半段' }] } } } } });
  mux.socket.deliver({ type: 'item', streamId: sid, value: { type: 'event', event: { seq: 10, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } } } });
  await waitFor(() => mux.frames.filter((f) => f.payload?.type === 'session/event').length >= 2, 'live 事件两帧');
  const liveEvents = mux.frames.filter((f) => f.payload?.type === 'session/event').map((f) => f.payload.event);
  assert.equal(liveEvents.some((ev) => ev.type === 'turn/end' && ev.data?.turn === 1), false, '历史 turn 1 不得被当成新事件');
  const ended = [];
  for (const ev of liveEvents) { const r = collector.push(ev); if (r) ended.push(r); }
  assert.equal(ended.length, 1, '只收尾开放回合 turn 2');
  assert.equal(ended[0].turn, 2);
  assert.equal(ended[0].text, '前半段后半段');
  assert.equal(ended[0].reasonKind, 'completed');
  assert.equal(collector.size(), 0);
  // 已结束的历史 turn 再收到 turn/end 也不产生文本
  assert.equal(collector.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }), null);
  mux.socket.drop();
  await mux.run;
});

await test('6. remote.mux：$events 审批/提问映射、session/event 映射与 follow 分批打开', async () => {
  const client = newClient();
  for (let i = 1; i <= FOLLOW_OPEN_BATCH_SIZE + 2; i += 1) client.events.follow(`batch-${i}`);
  const mux = await openMux(client);
  assert.equal(followOpens(mux.socket).length, FOLLOW_OPEN_BATCH_SIZE, '第一批按 FOLLOW_OPEN_BATCH_SIZE 发送');
  await waitFor(() => followOpens(mux.socket).length === FOLLOW_OPEN_BATCH_SIZE + 2, '第二批补齐', FOLLOW_OPEN_BATCH_DELAY_MS + 200);
  assert.equal(new Set(followOpens(mux.socket).map(sessionOf)).size, FOLLOW_OPEN_BATCH_SIZE + 2);

  const eventSid = eventOpen(mux.socket).streamId;
  mux.socket.deliver({ type: 'item', streamId: eventSid, value: { type: 'ready', clientId: 'cli-1' } });
  mux.socket.deliver({ type: 'item', streamId: eventSid, value: { type: 'waterfall', event: 'approval/request', eventId: 'ev-1', agentId: 'batch-1', request: { toolName: 'bash', callId: 'call-1', reason: 'need' } } });
  mux.socket.deliver({ type: 'item', streamId: eventSid, value: { type: 'waterfall', event: 'user-questions/request', eventId: 'ev-2', agentId: 'batch-1', request: { questions: [{ id: 'q1', question: '继续?' }] } } });
  await waitFor(() => mux.frames.some((f) => f.payload?.type === 'approval/requested') && mux.frames.some((f) => f.payload?.type === 'question/requested'), '审批/提问帧');
  const approval = mux.frames.find((f) => f.payload?.type === 'approval/requested').payload;
  assert.equal(approval.sessionId, 'batch-1'); assert.equal(approval.clientId, 'cli-1'); assert.equal(approval.toolName, 'bash');
  const question = mux.frames.find((f) => f.payload?.type === 'question/requested').payload;
  assert.equal(question.questions[0].id, 'q1');
  // 缺 ready 时忽略 waterfall（不崩）
  mux.socket.deliver({ type: 'item', streamId: eventSid, value: { type: 'waterfall', event: 'approval/request', eventId: 'ev-x', agentId: 'batch-1' } });
  mux.socket.drop();
  await mux.run;
});

await test('7. 断线重连：desired follows 保留重放、重开计数清零', async () => {
  const client = newClient();
  const mux = await openMux(client);
  client.events.follow('keep-1');
  client.events.follow('keep-2');
  await waitFor(() => followOpens(mux.socket).length === 2, '两路 follow');
  client._followReopenCounts.set('keep-1', 3); // 模拟上条连接的退避计数
  mux.socket.drop();
  await mux.run;
  assert.equal(client._desiredFollows.has('keep-1'), true, '断线不得丢 follow 集合');
  const mux2 = await openMux(client);
  await waitFor(() => followOpens(mux2.socket).length === 2, '重连后重放 follow');
  assert.deepEqual(new Set(followOpens(mux2.socket).map(sessionOf)), new Set(['keep-1', 'keep-2']));
  assert.equal(client._followReopenCounts.size, 0, '新连接重开计数清零');
  assert.equal(client._followReopenTimers.size, 0, '新连接无遗留退避 timer');
  // 重连后的 snapshot 仍以独立帧到达
  const sid = streamIdFor(mux2.socket, 'keep-1');
  mux2.socket.deliver({ type: 'item', streamId: sid, value: { type: 'snapshot', records: [], projections: {} } });
  await waitFor(() => mux2.frames.some((f) => f.payload?.type === 'session/snapshot'), '重连 snapshot');
  mux2.socket.drop();
  await mux2.run;
});

await test('8. session/follow 有限退避（假定时器）：2000→3200→…→用尽后 stream/error', async () => {
  const client = newClient();
  const mux = await openMux(client);
  client.events.follow('sess-backoff');
  await waitFor(() => Boolean(streamIdFor(mux.socket, 'sess-backoff')), 'follow sess-backoff');
  let sid = streamIdFor(mux.socket, 'sess-backoff');
  mux.socket.deliver({ type: 'item', streamId: sid, value: { type: 'snapshot', records: [], projections: {} } });
  await waitFor(() => mux.frames.some((f) => f.payload?.type === 'session/snapshot'), 'snapshot 重置计数');

  const realST = globalThis.setTimeout;
  const realCT = globalThis.clearTimeout;
  let scheduled = [];
  let timerSeq = 0;
  globalThis.setTimeout = (fn, ms) => { const h = { id: ++timerSeq, fn, ms, unref() {} }; scheduled.push(h); return h; };
  globalThis.clearTimeout = (h) => { scheduled = scheduled.filter((x) => x !== h); };
  try {
    const waits = [];
    for (let attempt = 1; attempt <= FOLLOW_REOPEN_MAX_ATTEMPTS; attempt += 1) {
      mux.socket.deliver({ type: 'error', streamId: sid, error: { code: 'session/temp', message: 'temporary ECONNRESET' } });
      await tick();
      assert.equal(scheduled.length, 1, `第 ${attempt} 次临时错误应只排一个退避 timer`);
      const wait = scheduled[0].ms;
      const expected = Math.min(FOLLOW_REOPEN_BASE_MS * Math.pow(FOLLOW_REOPEN_FACTOR, attempt - 1), FOLLOW_REOPEN_MAX_MS);
      assert.equal(Math.round(wait), Math.round(expected), `第 ${attempt} 次退避等待`);
      waits.push(Math.round(wait));
      const timer = scheduled.shift();
      timer.fn();
      await tick();
      const opens = followOpens(mux.socket);
      assert.equal(opens.length, attempt + 1, '退避到期后重开 follow');
      sid = opens.at(-1).streamId;
    }
    assert.deepEqual(waits, [2000, 3200, 5120, 8192, 13107, 20972]);
    assert.equal(client._followReopenCounts.get('sess-backoff'), FOLLOW_REOPEN_MAX_ATTEMPTS);
    // 第 MAX+1 次失败：转入低频 timer，发 follow/reopen-exhausted 帧（可观测而非静默失联）
    mux.socket.deliver({ type: 'error', streamId: sid, error: { code: 'session/temp', message: 'temporary timeout' } });
    await tick();
    assert.deepEqual(scheduled.map(t => t.ms), [FOLLOW_REOPEN_MAX_MS]);
    scheduled.shift().fn();
    await tick();
    const probe = followOpens(mux.socket).at(-1);
    assert.notEqual(probe.streamId, sid);
    mux.socket.deliver({ type: 'error', streamId: probe.streamId, error: { message: 'corrupt packet' } });
    await tick();
    assert.deepEqual(scheduled.map(t => t.ms), [FOLLOW_REOPEN_MAX_MS]);
    const exhausted = mux.frames.find((f) => f.payload?.type === 'stream/error' && f.payload?.classification === 'follow-reopen-exhausted');
    assert.ok(exhausted, '应发出 follow/reopen-exhausted');
    assert.equal(exhausted.payload.sessionId, 'sess-backoff');
    assert.equal(exhausted.payload.permanent, false);
    assert.equal(client._desiredFollows.has('sess-backoff'), true, '低频恢复保留订阅');
    client.events.forget('sess-backoff');
    assert.equal(scheduled.length, 0);
    // 临时错误帧本身带分类，且未把整条 mux 拖断
    const temp = mux.frames.find((f) => f.payload?.type === 'stream/error' && f.payload?.classification === 'transport');
    assert.ok(temp, '临时错误应带 transport 分类');
    assert.equal(temp.payload.permanent, false);
    assert.equal(mux.isFinished(), false, '单会话流错误不应结束整条 mux');

    // 服务端正常 end 单会话流：同样按退避重开（tries 已重置）
    client.events.follow('sess-end');
    await tick();
    const endSid = streamIdFor(mux.socket, 'sess-end');
    mux.socket.deliver({ type: 'end', streamId: endSid });
    await tick();
    assert.equal(scheduled.length, 1, '流 end 也排退避 timer');
    assert.equal(Math.round(scheduled[0].ms), FOLLOW_REOPEN_BASE_MS, '新会话从 BASE 开始');
    scheduled.shift().fn();
    await tick();
    assert.ok(streamIdFor(mux.socket, 'sess-end'), 'end 后重开 follow');
  } finally {
    globalThis.setTimeout = realST;
    globalThis.clearTimeout = realCT;
  }
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
  mux.socket.drop();
  await mux.run;
});

await test('9. session/not-found 永久取消订阅、不拖垮其它会话，重连后不再重放', async () => {
  const client = newClient();
  const mux = await openMux(client);
  client.events.follow('sess-keep');
  client.events.follow('sess-gone');
  await waitFor(() => followOpens(mux.socket).length === 2, '两路 follow');
  const goneSid = streamIdFor(mux.socket, 'sess-gone');
  const keepSid = streamIdFor(mux.socket, 'sess-keep');
  mux.socket.deliver({ type: 'error', streamId: goneSid, error: { code: 'session/not-found', message: 'session not found: sess-gone', details: { sessionId: 'sess-gone' } } });
  await waitFor(() => mux.frames.some((f) => f.payload?.type === 'stream/error' && f.payload?.sessionId === 'sess-gone'), 'not-found 错误帧');
  const errFrame = mux.frames.find((f) => f.payload?.type === 'stream/error' && f.payload?.sessionId === 'sess-gone').payload;
  assert.equal(errFrame.classification, 'session-not-found');
  assert.equal(errFrame.permanent, true);
  assert.equal(errFrame.error.code, 'session/not-found');
  assert.equal(client._desiredFollows.has('sess-gone'), false, 'not-found 永久取消订阅');
  assert.equal(client._desiredFollows.has('sess-keep'), true);
  assert.equal(mux.isFinished(), false, '单会话 not-found 不应结束整条 mux');
  // $events 仍然可用，其它会话事件继续送达
  const eventSid = eventOpen(mux.socket).streamId;
  mux.socket.deliver({ type: 'item', streamId: eventSid, value: { type: 'ready', clientId: 'cli-2' } });
  mux.socket.deliver({ type: 'item', streamId: eventSid, value: { type: 'waterfall', event: 'approval/request', eventId: 'ev-3', agentId: 'sess-keep', request: { toolName: 'x', callId: 'c3' } } });
  mux.socket.deliver({ type: 'item', streamId: keepSid, value: { type: 'event', event: { seq: 1, type: 'turn/start', data: { turn: 1 } } } });
  await waitFor(() => mux.frames.some((f) => f.payload?.type === 'session/event' && f.payload?.sessionId === 'sess-keep'), '其它会话事件');
  assert.ok(mux.frames.some((f) => f.payload?.type === 'approval/requested' && f.payload?.sessionId === 'sess-keep'));
  mux.socket.deliver({ type: 'error', streamId: keepSid,
    error: { code: 'session/not-found', details: { sessionId: 'sess-gone' } } });
  await tick();
  assert.ok(client._desiredFollows.has('sess-keep'), '冲突错误不能退订当前会话');
  // 断线重连后不再重放已 not-found 的会话
  mux.socket.drop();
  await mux.run;
  const mux2 = await openMux(client);
  await waitFor(() => followOpens(mux2.socket).length >= 1, '重连重放');
  const replayed = followOpens(mux2.socket).map(sessionOf);
  assert.ok(replayed.includes('sess-keep'));
  assert.equal(replayed.includes('sess-gone'), false);
  mux2.socket.drop();
  await mux2.run;
});

await test('10. $events 断流：发分类错误帧并结束整条 mux，重连后重放 follows', async () => {
  const client = newClient();
  const mux = await openMux(client);
  client.events.follow('sess-ev');
  await waitFor(() => Boolean(streamIdFor(mux.socket, 'sess-ev')), 'follow sess-ev');
  const eventSid = eventOpen(mux.socket).streamId;
  mux.socket.deliver({ type: 'error', streamId: eventSid, error: { code: 'internal', message: 'protocol failure' } });
  await mux.run;
  assert.equal(mux.isFinished(), true);
  const errFrame = mux.frames.find((f) => f.payload?.type === 'stream/error' && f.payload?.classification === 'protocol');
  assert.ok(errFrame, '$events 错误应带分类');
  assert.equal(errFrame.payload.permanent, false);
  assert.equal(client._desiredFollows.has('sess-ev'), true);
  const mux2 = await openMux(client);
  await waitFor(() => Boolean(streamIdFor(mux2.socket, 'sess-ev')), '重连重放 sess-ev follow');
  mux2.socket.drop();
  await mux2.run;
});

await test('11. session-runtime：ensureChatModel=not-found/corrupt 时退役并重建，正常时复用', async () => {
  const agentsDir = path.join(tmpRoot, 'agents');
  const makeDeps = () => {
    const state = { sessions: { 'private:1': `qqb-p-${'a'.repeat(32)}` }, sessionPolicies: {} };
    const reverse = new Map([[state.sessions['private:1'], 'private:1']]);
    const calls = { retire: [], retireOne: [], follows: [], ensureModel: [], logs: [] };
    let modelResult = 'not-found';
    let newIdSeq = 0;
    const deps = {
      getState: () => state,
      getSessionEpoch: () => 1,
      getCurrentMode: () => 'chat',
      getDshPresetIds: () => ['qq-chat'],
      slotKeyForScope: (key) => key,
      sessionPolicy: () => 'chat',
      isSessionAllowedInCurrentMode: () => true,
      modePreset: () => 'qq-chat',
      isCurrentSession: (slot, sid) => state.sessions[slot] === sid,
      ensureChatModel: async (sid) => { calls.ensureModel.push(sid); return sid === state.sessions['private:1'] ? modelResult : 'applied'; },
      retireSession: (slot, sid) => { calls.retire.push([slot, sid]); if (state.sessions[slot] === sid) delete state.sessions[slot]; reverse.delete(sid); },
      retireSessionOne: (slot, sid, opts) => { calls.retireOne.push([slot, sid, opts]); if (state.sessions[slot] === sid) delete state.sessions[slot]; reverse.delete(sid); },
      sessionCreation: {
        ensure: async (opts) => {
          const sid = opts.existing();
          if (sid) return sid;
          const created = await opts.create();
          await opts.commit(created);
          return created;
        },
      },
      unwrap: (res) => { if (res?.result?.ok) return res.result.value; throw new Error('rpc failed'); },
      encodeSelfKey: () => `qqb-p-${String(++newIdSeq).repeat(32).slice(0, 32)}`,
      withTimeout: (p) => p,
      saveState: () => {},
      log: (...args) => calls.logs.push(args.join(' ')),
      BOUND_SESSION_ID_RE: /^qqb-[gp]-[0-9a-f]{32}$/,
      cfg: { sessionCwd: agentsDir, workspaceTitle: 'QQ' },
      api: {
        workspace: { create: async () => ({ result: { ok: true, value: { created: false, workspace: { workspaceId: 'ws-1' } } } }) },
        sessions: { create: async () => ({ result: { ok: true, value: { sessionId: `qqb-p-${'b'.repeat(32)}` } } }) },
        events: { follow: (sid) => calls.follows.push(sid) },
      },
      reverse, STATE_DIR: tmpRoot, DSH_CONTROL_TIMEOUT_MS: 1000,
    };
    return { deps, state, calls, setModelResult: (v) => { modelResult = v; } };
  };

  // not-found：退役旧映射并在本次调用中重建
  {
    const { deps, state, calls } = makeDeps();
    const oldId = state.sessions['private:1'];
    const { ensureSession } = createSessionRuntime(deps);
    const got = await ensureSession('private:1', 'private');
    assert.notEqual(got, oldId);
    assert.equal(got, `qqb-p-${'b'.repeat(32)}`);
    assert.deepEqual(calls.retire, [['private:1', oldId]]);
    assert.ok(calls.follows.includes(got), '重建会话后应重新 follow');
    assert.ok(calls.logs.some((l) => l.includes('已不存在')), '应记录 not-found 自愈日志');
    assert.equal(calls.ensureModel.length, 2, '旧会话探测一次 + 新会话确认一次');
  }
  // 正常复用：不退役、不重建
  {
    const { deps, state, calls, setModelResult } = makeDeps();
    setModelResult('applied');
    const oldId = state.sessions['private:1'];
    const { ensureSession } = createSessionRuntime(deps);
    const got = await ensureSession('private:1', 'private');
    assert.equal(got, oldId);
    assert.equal(calls.retire.length, 0);
    assert.equal(calls.follows.length, 0);
  }
  // corrupt：保留旧日志并重建
  {
    const { deps, state, calls, setModelResult } = makeDeps();
    setModelResult('corrupt');
    const oldId = state.sessions['private:1'];
    const { ensureSession } = createSessionRuntime(deps);
    const got = await ensureSession('private:1', 'private');
    assert.notEqual(got, oldId);
    assert.equal(calls.retireOne.length, 1);
    assert.equal(calls.retireOne[0][0], 'private:1');
    assert.equal(calls.retireOne[0][1], oldId);
    assert.equal(calls.retireOne[0][2].preserveConversation, true);
    assert.equal(calls.retireOne[0][2].keepStoredLog, true);
  }
  // 旧版非绑定形态 id：退役重建
  {
    const { deps, state, calls, setModelResult } = makeDeps();
    setModelResult('applied');
    state.sessions['private:1'] = 'session-legacy-123';
    const { ensureSession } = createSessionRuntime(deps);
    const got = await ensureSession('private:1', 'private');
    assert.equal(got, `qqb-p-${'b'.repeat(32)}`);
    assert.ok(calls.retire.some(([slot, sid]) => slot === 'private:1' && sid === 'session-legacy-123'));
  }
});

// 清理临时产物
try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
const failed = results.filter((r) => !r.ok);
console.log(`\n合计 ${results.length} 组，通过 ${results.length - failed.length}，失败 ${failed.length}`);
if (failed.length > 0) process.exitCode = 1;
