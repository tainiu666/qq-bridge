// 独立离线行为测试：message-replay 的来源缺失安全拒绝、确证恢复仅发一次、已投递不重发。
// 真实导入 src/message-replay.js 与 src/reply-origin.js，其余依赖全部为桩；不触碰真实状态、配置、网络或服务。
import assert from 'node:assert/strict';
import { createMessageReplay } from '../src/message-replay.js';
import { createReplyOriginTracker } from '../src/reply-origin.js';

const SESSION = 'sess-offline-1';
const KEY = 'private:10001';
const RPC = 'rpc-bridge-1';

function ev(type, data, seq) {
  return { seq, type, data };
}

function turnRecords({ turn = '1', rpcId = RPC, text = '断线期间已完成的一句话回复', reason = 'completed', baseSeq = 1, sendTool = false } = {}) {
  const t = String(turn);
  const records = [
    ev('turn/start', { turn: t }, baseSeq),
    ev('user/message', { turn: t, source: { kind: 'user', rpcId } }, baseSeq + 1),
    ev('assistant/message', { turn: t, message: { content: [{ type: 'text', text }] } }, baseSeq + 2),
  ];
  let seq = baseSeq + 3;
  if (sendTool) {
    records.push(ev('tool/call', { callId: 'call-1', name: 'qq_send_message' }, seq++));
    records.push(ev('tool/result', { message: { ok: true, source: { callId: 'call-1' } } }, seq++));
  }
  records.push(ev('turn/end', { turn: t, reason: { kind: reason } }, seq));
  return records;
}

// 用真实 tracker 走一遍「桥接投递 → 用户消息 → 回合结束」，再导出/水合到新实例模拟重启，
// 得到只有持久化 recent 证据、没有 submitted 的回复来源追踪器。
function createRecoveredTracker(records) {
  const seed = createReplyOriginTracker();
  seed.register(RPC, { sessionId: SESSION, at: Date.now(), wakeReason: 'private@seq1' });
  for (const record of records) seed.observe(SESSION, record);
  const persisted = JSON.parse(JSON.stringify(seed.exportState()));
  const tracker = createReplyOriginTracker();
  tracker.hydrate(persisted);
  return tracker;
}

function makeCursor({ deliveredSeq = 0, deliveredTurn = '0' } = {}) {
  return { deliveredSeq, deliveredTurn, retryTurns: new Set() };
}

function createHarness({ tracker, cursor } = {}) {
  const calls = { sendToQQ: [], markTurnDelivered: [], markTurnForRetry: [], appendActivity: [], log: [] };
  const cursors = new Map();
  if (cursor) cursors.set(SESSION, cursor);
  const replay = createMessageReplay({
    eventSeq: (seq) => { const n = Number(seq); return Number.isFinite(n) ? n : -1; },
    isSendToolName: (name) => /send/i.test(String(name)),
    toolSendBlocksFallback: (message) => message?.ok === true,
    canReplyToQQ: (origin) => Boolean(origin),
    shouldBlockSilentReply: () => false,
    cfg: { socialV2: {} },
    socialV2: { paused: false },
    groupReplyUpdateV2: () => false,
    wakeReasonSeq: () => 1,
    parseVoiceMarkersV2: (text) => ({ text }),
    parseStickerMarkers: (text) => ({ text }),
    isSilentMarker: () => false,
    isInternalNarration: () => false,
    sendToQQ: async (key, reply, opts) => {
      calls.sendToQQ.push({ key, reply, opts });
      return { sent: true, texts: [reply], messageIds: ['mid-1'] };
    },
    isCurrentSession: (key, sessionId) => key === KEY && sessionId === SESSION,
    socialState: () => ({}),
    recordSentMessagesV2: () => {},
    reverse: new Map([[SESSION, KEY]]),
    deliveryCursors: cursors,
    markTurnDelivered: (sessionId, turn, endSeq, opts) => {
      calls.markTurnDelivered.push({ sessionId, turn, endSeq, opts });
      const current = cursors.get(sessionId) || { deliveredSeq: -1, deliveredTurn: '', retryTurns: new Set() };
      current.deliveredSeq = endSeq;
      if (opts?.advanceAnchor !== false) current.deliveredTurn = turn;
      cursors.set(sessionId, current);
    },
    log: (...args) => calls.log.push(args.join(' ')),
    replyOrigins: tracker,
    appendActivity: (text) => calls.appendActivity.push(text),
    mdToPlain: (text) => text,
    shouldAuditKey: () => false,
    SENSITIVE_RE: /never-match/,
    hasKnownTokenFragment: () => false,
    markTurnForRetry: (sessionId, turn) => calls.markTurnForRetry.push({ sessionId, turn }),
    runWithDeliveryLock: async (_sessionId, fn) => fn(),
    recordSessionSnapshot: () => {},
    pendingDeliveryReplays: new Map(),
    modeKnown: true,
    currentMode: 'chat',
  });
  return { calls, cursors, run: (records) => replay.handleSessionSnapshot(SESSION, { records }) };
}

async function testMissingOriginRejectsSafely() {
  const records = turnRecords();
  const harness = createHarness({ tracker: createReplyOriginTracker(), cursor: makeCursor() });
  await harness.run(records);
  assert.equal(harness.calls.sendToQQ.length, 0, '来源缺失时不得发送任何回复');
  assert.equal(harness.calls.markTurnDelivered.length, 1, '来源缺失的回合应推进交付游标避免重复扫描');
  assert.ok(harness.calls.appendActivity.some(t => t.includes('来源无从确认')), '应记录来源无从确认的活动');
  assert.ok(harness.calls.log.some(t => t.includes('[来源丢失]')), '应输出来源丢失日志');
  // 重复快照也不得补发。
  await harness.run(records);
  assert.equal(harness.calls.sendToQQ.length, 0, '重复快照仍不得发送');
  console.log('ok - 来源缺失安全拒绝');
}

async function testRecoveredOriginSendsOnce() {
  const records = turnRecords();
  const tracker = createRecoveredTracker(records);
  const harness = createHarness({ tracker, cursor: makeCursor() });
  await harness.run(records);
  assert.equal(harness.calls.sendToQQ.length, 1, '确证恢复应刚好发送一次');
  assert.equal(harness.calls.sendToQQ[0].key, KEY);
  assert.equal(harness.calls.sendToQQ[0].reply, '断线期间已完成的一句话回复');
  assert.equal(harness.calls.sendToQQ[0].opts.ai, true);
  assert.equal(harness.calls.markTurnDelivered.length, 1, '发送成功后应推进交付游标');
  // 同一快照再次重放（桥接重连场景）：不得重发。
  await harness.run(records);
  assert.equal(harness.calls.sendToQQ.length, 1, '已恢复并发送过的回合重放快照不得重发');
  console.log('ok - 确证恢复仅发一次');
}

async function testAlreadyDeliveredByWatermarkNotResent() {
  const records = turnRecords();
  const tracker = createRecoveredTracker(records);
  // 交付水位已经覆盖到该回合 endSeq（=4）。
  const harness = createHarness({ tracker, cursor: makeCursor({ deliveredSeq: 4, deliveredTurn: '1' }) });
  await harness.run(records);
  assert.equal(harness.calls.sendToQQ.length, 0, '水位已覆盖的回合不得重发');
  assert.equal(harness.calls.markTurnDelivered.length, 0, '已交付回合不应再被标记');
  console.log('ok - 水位已交付不重发');
}

async function testDeliveredBySendToolNotResent() {
  const records = turnRecords({ sendTool: true });
  const tracker = createRecoveredTracker(records);
  const harness = createHarness({ tracker, cursor: makeCursor() });
  await harness.run(records);
  assert.equal(harness.calls.sendToQQ.length, 0, '回合内发送工具已成功投递时不得补发');
  assert.equal(harness.calls.markTurnDelivered.length, 1, '工具已投递的回合应推进交付游标');
  assert.ok(harness.calls.log.some(t => t.includes('已有工具投递记录')), '应记录跳过原因');
  console.log('ok - 工具已投递不重发');
}

const tests = [
  testMissingOriginRejectsSafely,
  testRecoveredOriginSendsOnce,
  testAlreadyDeliveredByWatermarkNotResent,
  testDeliveredBySendToolNotResent,
];

for (const test of tests) await test();
console.log(`PASS ${tests.length} replay behavior checks`);
