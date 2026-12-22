// 离线行为回归：turn/end 的 reason 缺失或畸形时，学习等待者与普通会话都必须安全结算清理。
// 仅使用 Node 内置库、冻结的 src/message-turns.js 与 src/dsh-turn-collector.js 以及模拟依赖。
import assert from 'node:assert/strict';
import { createMessageTurns } from '../src/message-turns.js';
import { createTurnCollector } from '../src/dsh-turn-collector.js';

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`ok - ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.error(`not ok - ${name}`);
    console.error(error);
  }
}

function makeDeps(overrides = {}) {
  const maps = {
    pendingSendToolCalls: new Map(),
    sendToolSucceededSessions: new Set(),
    deliveryCursors: new Map(),
    collectors: new Map(),
    v2TurnStartAt: new Map(),
    turnLeaseNoted: new Set(),
    learnerSessions: new Set(),
    learnerCollectors: new Map(),
    learnerWaiters: new Map(),
    modelAppliedSessions: new Set(),
    toolCallNames: new Map(),
    v2LastTurnEndAt: new Map(),
    pendingWakeKeys: new Set(),
    wakeConfigUpdatedKeys: new Set(),
    markReadCalledKeys: new Set(),
    wakeConfigMissCount: new Map(),
    reverse: new Map(),
  };
  const rec = {
    logs: [], delivered: [], retried: [], transient: [], reported: [], sentQq: [], forgotten: [], cleared: [], events: [],
  };
  const deps = {
    isSendToolName: () => false,
    pendingSendToolCalls: maps.pendingSendToolCalls,
    toolSendBlocksFallback: () => false,
    sendToolSucceededSessions: maps.sendToolSucceededSessions,
    deliveryCursors: maps.deliveryCursors,
    saveDeliveryCursors: () => {},
    markTurnStarted: (...a) => rec.events.push(['markTurnStarted', ...a]),
    collectors: maps.collectors,
    createTurnCollector,
    ensureDefaultVoiceV2: () => rec.events.push(['ensureDefaultVoiceV2']),
    v2TurnStartAt: maps.v2TurnStartAt,
    turnLeaseNoted: maps.turnLeaseNoted,
    handleSessionSnapshot: async () => {},
    runWithDeliveryLock: (sessionId, fn) => fn(),
    log: (...a) => rec.logs.push(a.map(x => typeof x === 'string' ? x : String(x?.message ?? x)).join(' ')),
    recordSessionUsage: () => {},
    reverse: maps.reverse,
    learnerSessions: maps.learnerSessions,
    learnerCollectors: maps.learnerCollectors,
    learnerWaiters: maps.learnerWaiters,
    clearTimeout: (timer) => rec.cleared.push(timer),
    api: { events: { forget: (sid) => rec.forgotten.push(sid) } },
    modelAppliedSessions: maps.modelAppliedSessions,
    isCurrentSession: () => true,
    replyOrigins: { observe: () => null },
    v2LastTurnEndAt: maps.v2LastTurnEndAt,
    sanitizeToolArgs: (v) => v,
    appendToolLog: () => {},
    toolCallNames: maps.toolCallNames,
    canReplyToQQ: () => true,
    getSocialV2State: () => ({ wakeConfig: {} }),
    cfg: { socialV2: { wake: { noActionLimit: 3, maxWakeConfigReminders: 1 } }, social: {} },
    defaultWakeConfigV2: () => ({ triggers: {} }),
    saveSocialV2State: () => {},
    social: { exitingSessions: new Set(), silentTurns: new Map() },
    SILENT_TURN_TIMEOUT_MS: 60000,
    pendingWakeKeys: maps.pendingWakeKeys,
    disarmPendingWakeLease: () => {},
    wakeConfigUpdatedKeys: maps.wakeConfigUpdatedKeys,
    markReadCalledKeys: maps.markReadCalledKeys,
    ensureWakeableV2: () => {},
    wakeConfigMissCount: maps.wakeConfigMissCount,
    armPendingWakeLease: () => {},
    deliverPrompt: async () => ({ ok: true }),
    buildWakeReminderPromptV2: () => '',
    scopeOwnerForSession: () => 'owner',
    configWakeConfigForV2: () => null,
    pickWakeTriggersV2: (t) => t,
    mdToPlain: (t) => t,
    socialState: () => ({ phase: 'idle', activeDeadlineAt: 0, activeExitAt: 0 }),
    appendActivity: (...a) => rec.events.push(['appendActivity', ...a]),
    isSilentMarker: () => false,
    SILENT_MARKER: '[[SILENT]]',
    hasKnownTokenFragment: () => false,
    shouldAuditKey: () => false,
    SENSITIVE_RE: /$^/,
    sendToQQ: async (...a) => { rec.sentQq.push(a); return { sent: 1, unconfirmed: 0 }; },
    isSocialEnabled: () => false,
    shouldBlockSilentReply: () => false,
    planSocialTimeline: (t) => ({ main: [t] }),
    sendBurstToQQ: async () => ({ sent: 1, unconfirmed: 0 }),
    fallbackReplyTextV2: () => '',
    sendFallbackReplyV2: async () => ({ sent: 0, unconfirmed: 0 }),
    wakeReasonSeq: () => 0,
    parseStickerMarkers: (t) => ({ text: t }),
    scheduleTransientTurnRetry: (...a) => rec.transient.push(a),
    reportTurnFailure: async (...a) => { rec.reported.push(a); },
    markTurnDelivered: (...a) => rec.delivered.push(a),
    autoAckDisplayedV2: () => {},
    markTurnForRetry: (...a) => rec.retried.push(a),
    replayPendingWakeReasonsV2: (...a) => rec.events.push(['replayPendingWakeReasonsV2', ...a]),
    scheduleCatchupWakeV2: (...a) => rec.events.push(['scheduleCatchupWakeV2', ...a]),
    cancelPendingEntry: async () => {},
    registerPending: async () => {},
    retireSessionOne: () => {},
    state: { sessions: {} },
    currentMode: 'normal',
    slangLearnerSessionId: undefined,
  };
  Object.assign(deps, overrides);
  return { deps, maps, rec };
}

const frame = (sessionId, event) => ({ payload: { type: 'session/event', sessionId, event } });
const turnStart = (turn = 0) => ({ type: 'turn/start', seq: 1, data: { turn } });
const assistantMsg = (text, turn = 0, seq = 2) => ({
  type: 'assistant/message', seq,
  data: { turn, message: { content: [{ type: 'text', text }] } },
});
const turnEnd = (turn = 0, data = {}) => ({ type: 'turn/end', seq: 3, data: { turn, ...data } });

const MALFORMED = [
  ['缺失 reason', {}],
  ['reason 为 null', { reason: null }],
  ['reason 为字符串', { reason: 'done' }],
  ['reason 为数字', { reason: 42 }],
  ['reason 为空对象', { reason: {} }],
  ['kind 为 null', { reason: { kind: null } }],
  ['kind 为数字', { reason: { kind: 7 } }],
  ['kind 为未知字符串', { reason: { kind: 'mystery' } }],
];

function makeWaiter() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  const timer = { id: 'timer' };
  const settled = promise.then(
    (value) => ({ status: 'resolved', value }),
    (error) => ({ status: 'rejected', error }),
  );
  return { waiter: { timer, resolve, reject }, timer, settled };
}

for (const [label, endData] of MALFORMED) {
  await test(`学习等待者：${label}时安全拒绝并清理`, async () => {
    const { deps, maps, rec } = makeDeps();
    const sid = 'qqs-learner-1';
    maps.learnerSessions.add(sid);
    maps.modelAppliedSessions.add(sid);
    const { waiter, timer, settled } = makeWaiter();
    maps.learnerWaiters.set(sid, [waiter]);
    const { dispatchDshFrame } = createMessageTurns(deps);
    await dispatchDshFrame(frame(sid, turnStart(0)));
    await dispatchDshFrame(frame(sid, assistantMsg('学到的黑话', 0)));
    await dispatchDshFrame(frame(sid, turnEnd(0, endData)));
    const result = await settled;
    assert.equal(result.status, 'rejected');
    assert.equal(result.error?.message, '学习会话 turn 未正常完成：unknown');
    assert.deepEqual(rec.cleared, [timer]);
    assert.equal(maps.learnerCollectors.size, 0);
    assert.equal(maps.learnerWaiters.size, 0);
    assert.equal(maps.learnerSessions.has(sid), false);
    assert.equal(maps.modelAppliedSessions.has(sid), false);
    assert.deepEqual(rec.forgotten, [sid]);
    assert.equal(rec.logs.some(l => l.includes('DSH 事件处理失败')), false);
  });
}

await test('学习等待者：completed 且有文本仍正常 resolve', async () => {
  const { deps, maps, rec } = makeDeps();
  const sid = 'qqs-learner-2';
  maps.learnerSessions.add(sid);
  const { waiter, timer, settled } = makeWaiter();
  maps.learnerWaiters.set(sid, [waiter]);
  const { dispatchDshFrame } = createMessageTurns(deps);
  await dispatchDshFrame(frame(sid, turnStart(0)));
  await dispatchDshFrame(frame(sid, assistantMsg('正常学习结果', 0)));
  await dispatchDshFrame(frame(sid, turnEnd(0, { reason: { kind: 'completed' } })));
  const result = await settled;
  assert.equal(result.status, 'resolved');
  assert.equal(result.value, '正常学习结果');
  assert.deepEqual(rec.cleared, [timer]);
  assert.equal(maps.learnerCollectors.size, 0);
  assert.equal(maps.learnerWaiters.size, 0);
  assert.equal(maps.learnerSessions.has(sid), false);
});

for (const [label, endData] of MALFORMED) {
  await test(`普通会话：${label}时结算清理且不算成功不重发`, async () => {
    const { deps, maps, rec } = makeDeps();
    const sid = 'qqs-normal-1';
    const key = 'qq:10001';
    maps.reverse.set(sid, key);
    const { dispatchDshFrame } = createMessageTurns(deps);
    await dispatchDshFrame(frame(sid, turnStart(0)));
    maps.v2TurnStartAt.set(sid, Date.now());
    maps.turnLeaseNoted.add(sid);
    await dispatchDshFrame(frame(sid, assistantMsg('这一轮文本', 0)));
    await dispatchDshFrame(frame(sid, turnEnd(0, endData)));
    assert.equal(rec.logs.some(l => l.includes('DSH 事件处理失败')), false);
    assert.deepEqual(rec.sentQq, []);
    assert.deepEqual(rec.transient, []);
    assert.deepEqual(rec.reported, []);
    assert.deepEqual(rec.delivered, []);
    assert.deepEqual(rec.retried, []);
    assert.equal(maps.collectors.size, 0);
    assert.equal(maps.v2TurnStartAt.has(sid), false);
    assert.equal(maps.turnLeaseNoted.has(sid), false);
    assert.ok(rec.events.some(e => e[0] === 'replayPendingWakeReasonsV2' && e[1] === key));
    assert.ok(rec.events.some(e => e[0] === 'scheduleCatchupWakeV2' && e[1] === key));
    assert.ok(rec.logs.some(l => l.includes('reason 缺失或畸形')));
  });
}

await test('普通会话：completed 正常回复并标记已交付', async () => {
  const { deps, maps, rec } = makeDeps();
  const sid = 'qqs-normal-2';
  const key = 'qq:10002';
  maps.reverse.set(sid, key);
  const { dispatchDshFrame } = createMessageTurns(deps);
  await dispatchDshFrame(frame(sid, turnStart(0)));
  await dispatchDshFrame(frame(sid, assistantMsg('正常回复', 0)));
  await dispatchDshFrame(frame(sid, turnEnd(0, { reason: { kind: 'completed' } })));
  assert.equal(rec.logs.some(l => l.includes('DSH 事件处理失败')), false);
  assert.equal(rec.sentQq.length, 1);
  assert.equal(rec.sentQq[0][0], key);
  assert.equal(rec.sentQq[0][1], '正常回复');
  assert.deepEqual(rec.delivered, [[sid, 0, 3]]);
  assert.deepEqual(rec.retried, []);
  assert.deepEqual(rec.transient, []);
  assert.equal(maps.collectors.size, 0);
  assert.equal(maps.v2TurnStartAt.has(sid), false);
});

await test('普通会话：error 仍照常调度重试与失败上报', async () => {
  const { deps, maps, rec } = makeDeps();
  const sid = 'qqs-normal-3';
  const key = 'qq:10003';
  maps.reverse.set(sid, key);
  const { dispatchDshFrame } = createMessageTurns(deps);
  await dispatchDshFrame(frame(sid, turnStart(0)));
  await dispatchDshFrame(frame(sid, turnEnd(0, { reason: { kind: 'error', error: { message: 'boom' } } })));
  assert.equal(rec.logs.some(l => l.includes('DSH 事件处理失败')), false);
  assert.equal(rec.transient.length, 1);
  assert.equal(rec.transient[0][0], key);
  assert.equal(rec.reported.length, 1);
  assert.equal(rec.reported[0][0], key);
  assert.equal(rec.reported[0][1], 'error');
  assert.equal(maps.v2TurnStartAt.has(sid), false);
  assert.equal(maps.collectors.size, 0);
});

await test('普通会话：畸形 reason 后同一会话下一轮仍能正常完成', async () => {
  const { deps, maps, rec } = makeDeps();
  const sid = 'qqs-normal-4';
  const key = 'qq:10004';
  maps.reverse.set(sid, key);
  const { dispatchDshFrame } = createMessageTurns(deps);
  await dispatchDshFrame(frame(sid, turnStart(0)));
  await dispatchDshFrame(frame(sid, assistantMsg('坏的一轮', 0)));
  await dispatchDshFrame(frame(sid, turnEnd(0, {})));
  assert.deepEqual(rec.delivered, []);
  assert.deepEqual(rec.retried, []);
  await dispatchDshFrame(frame(sid, turnStart(1)));
  await dispatchDshFrame(frame(sid, assistantMsg('新的一轮', 1, 5)));
  await dispatchDshFrame(frame(sid, { type: 'turn/end', seq: 6, data: { turn: 1, reason: { kind: 'completed' } } }));
  assert.equal(rec.sentQq.length, 1);
  assert.equal(rec.sentQq[0][1], '新的一轮');
  assert.deepEqual(rec.delivered, [[sid, 1, 6]]);
});

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) {
  console.error(`失败：${failed.map(f => f.name).join('；')}`);
  process.exitCode = 1;
}
