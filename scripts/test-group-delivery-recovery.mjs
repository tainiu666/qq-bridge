import assert from 'node:assert/strict';
import { planWakeRecovery } from '../src/wake-recovery.js';
import { resumePendingWake, WAKE_RECOVERY_BACKOFF_MS } from '../src/wake-resume.js';
import { createMessageReplay } from '../src/message-replay.js';
import { createMessagePromptQueue } from '../src/message-prompt-queue.js';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// ───────────────────────── wake-recovery ─────────────────────────
test('wake-recovery: 过滤旧消息/已答/已见/撤回，owner 以真实消息为准', () => {
  const now = 1_000_000;
  const st = {
    unread: [
      { seq: 3, isOwner: true, time: now - 1000 },
      { seq: 2, isOwner: false, time: now - 1000 },
      { seq: 1, isOwner: true, time: now - 2 * 3600 * 1000 },
      { seq: 4, isOwner: true, time: now - 1000, recalled: true },
      { seq: 5, isOwner: true, time: now - 1000 },
      { seq: 6, isOwner: false, time: now - 1000 },
    ],
    recentMessages: [{ isSelf: true, inReplyToSeq: 5 }],
    modelSeenSeqs: new Set([6]),
    restartWakes: [
      { reason: 'anyMessage', seq: 3, owner: false, due: now - 500 },
      { reason: 'atMention', seq: 3, owner: false, due: now - 100 },
      { reason: 'anyMessage', seq: 2, owner: true, due: now - 500 },
      { reason: 'private', seq: 1, owner: true, due: now - 500 },
      { reason: 'atMention', seq: 4, owner: true, due: now - 500 },
      { reason: 'atMention', seq: 5, owner: true, due: now - 500 },
      { reason: 'anyMessage', seq: 6, owner: true, due: now - 500 },
      { reason: 'anyMessage', seq: 99, owner: true, due: now - 500 },
    ],
  };
  const { keep, next } = planWakeRecovery(st, now);
  assert.deepEqual(keep.map((item) => item.seq), [3, 2]);
  assert.equal(keep[0].reason, 'atMention', '同 seq 定向唤醒应覆盖泛泛唤醒');
  assert.equal(keep[0].due, now - 100);
  assert.equal(keep[0].owner, true, 'owner 必须以真实消息 isOwner 为准');
  assert.equal(keep[1].owner, false, '队列里的 owner=true 不能给非主人消息提权');
  assert.equal(next.seq, 3, '定向待唤醒优先于最新非定向');
});

test('wake-recovery: 未来到期项保留但不作为 next', () => {
  const now = 2_000_000;
  const st = {
    unread: [{ seq: 7, isOwner: false, time: now - 10 }],
    restartWakes: [{ reason: 'anyMessage', seq: 7, owner: false, due: now + 30000 }],
  };
  const { keep, next } = planWakeRecovery(st, now);
  assert.equal(keep.length, 1);
  assert.equal(next, null);
});

// ───────────────────────── wake-resume ─────────────────────────
function wakeState(now, seq = 1) {
  return {
    unread: [{ seq, isOwner: true, time: now - 100 }],
    restartWakes: [{ reason: 'anyMessage', seq, owner: true, due: now - 1 }],
  };
}

test('wake-resume: 并发调用只派发一次，delivered 后移除', async () => {
  const now = 3_000_000;
  const st = wakeState(now);
  let sends = 0;
  let release;
  const deps = {
    planWakeRecovery,
    saveSocialV2State: () => true,
    isConversationBusyV2: () => false,
    sendWakePromptV2: () => { sends += 1; return new Promise((resolve) => { release = resolve; }); },
    now: () => now,
  };
  assert.equal(resumePendingWake('group:1', st, deps), true);
  assert.equal(resumePendingWake('group:1', st, deps), true, '并发期间再次进入应直接返回 true');
  assert.equal(sends, 1);
  release('delivered');
  await tick();
  assert.equal(st.restartWakes.length, 0);
});

test('wake-resume: 未送达只退避同 seq 项，不新增也不回填', async () => {
  const now = 4_000_000;
  const st = wakeState(now, 9);
  const deps = {
    planWakeRecovery,
    saveSocialV2State: () => true,
    isConversationBusyV2: () => false,
    sendWakePromptV2: () => Promise.resolve('failed'),
    now: () => now,
  };
  resumePendingWake('group:2', st, deps);
  await tick();
  assert.equal(st.restartWakes.length, 1);
  assert.equal(st.restartWakes[0].seq, 9);
  assert.equal(st.restartWakes[0].due, now + WAKE_RECOVERY_BACKOFF_MS);
});

// ───────────────────────── message-replay ─────────────────────────
function buildTurns(turns, startSeq = 1) {
  let seq = startSeq;
  const records = [];
  const seqOf = {};
  for (const turn of turns) {
    seqOf[turn.id] = seq;
    records.push({ seq: seq++, type: 'turn/start', data: { turn: turn.id } });
    records.push({ seq: seq++, type: 'assistant/message', data: { turn: turn.id, message: { content: [{ type: 'text', text: turn.text }] } } });
    records.push({ seq: seq++, type: 'turn/end', data: { turn: turn.id, reason: { kind: 'completed' } } });
  }
  return { records, seqOf };
}

function makeReplay({ cursor, turns, sendImpl }) {
  const sid = 'sid-1';
  const key = 'private:100';
  const cursorObj = { deliveredSeq: -1, deliveredTurn: null, inflightTurn: null, inflightSeq: -1, retryTurns: new Set(), ...cursor };
  const deliveryCursors = new Map([[sid, cursorObj]]);
  const sent = [];
  const origins = new Map();
  for (const turn of turns) origins.set(turn.id, { wakeReason: 'private@seq1', at: Date.now(), silent: false });
  const marks = [];
  const deps = {
    eventSeq: (value) => (Number.isFinite(Number(value)) ? Number(value) : -1),
    isSendToolName: () => false,
    toolSendBlocksFallback: () => false,
    canReplyToQQ: (origin) => Boolean(origin) && !origin.silent,
    shouldBlockSilentReply: () => false,
    cfg: { socialV2: {} },
    socialV2: { paused: false, conversations: new Map() },
    groupReplyUpdateV2: () => null,
    wakeReasonSeq: () => 1,
    parseVoiceMarkersV2: (text) => ({ text }),
    parseStickerMarkers: (text) => ({ text }),
    isSilentMarker: () => false,
    isInternalNarration: () => false,
    sendToQQ: async (k, reply) => { sent.push(reply); return sendImpl(reply, sent.length); },
    isCurrentSession: () => true,
    socialState: () => ({}),
    recordSentMessagesV2: () => {},
    reverse: new Map([[sid, key]]),
    deliveryCursors,
    markTurnDelivered: (s, turn, endSeq, opts = {}) => {
      const c = deliveryCursors.get(s);
      if (endSeq >= 0) c.deliveredSeq = Math.max(c.deliveredSeq, endSeq);
      if (opts.advanceAnchor !== false || !c.deliveredTurn) c.deliveredTurn = turn;
      c.retryTurns.delete(turn);
      marks.push({ turn, endSeq, advanceAnchor: opts.advanceAnchor });
    },
    markTurnForRetry: (s, turn) => { deliveryCursors.get(s).retryTurns.add(turn); },
    log: () => {},
    replyOrigins: {
      snapshot: () => ({ completed: origins }),
      consume: (s, turn) => origins.delete(turn),
    },
    appendActivity: () => {},
    mdToPlain: (text) => text,
    shouldAuditKey: () => false,
    SENSITIVE_RE: /x/,
    hasKnownTokenFragment: () => false,
    runWithDeliveryLock: (s, fn) => fn(),
    recordSessionSnapshot: () => {},
    pendingDeliveryReplays: new Map(),
    modeKnown: true,
    currentMode: 'chat',
  };
  const replay = createMessageReplay(deps);
  return { replay, cursorObj, sent, marks };
}

test('message-replay: deliveredTurn 掉出窗口且存在 inflight 时不漏掉 inflight 之前的已完成回合', async () => {
  const turns = [
    { id: 't1', text: '一一一' }, { id: 't2', text: '二二二' },
    { id: 't3', text: '三三三' }, { id: 't4', text: '四四四' },
  ];
  const { records, seqOf } = buildTurns(turns);
  const { replay, cursorObj, sent } = makeReplay({
    cursor: { deliveredTurn: 't0', inflightTurn: 't3', inflightSeq: seqOf.t3 },
    turns, sendImpl: () => ({ sent: true }),
  });
  await replay.handleSessionSnapshot('sid-1', { records });
  assert.deepEqual(sent, ['一一一', '二二二', '三三三', '四四四'], 'inflight 之前的未交付回合不能漏回');
  assert.equal(cursorObj.deliveredTurn, 't4');
  await replay.handleSessionSnapshot('sid-1', { records });
  assert.equal(sent.length, 4, '已交付回合不能因重复快照再次补发');
});

test('message-replay: 成功补发只发一次，游标推进后重复快照不再补发', async () => {
  const turns = [{ id: 't1', text: '回复一' }, { id: 't2', text: '回复二' }];
  const { records } = buildTurns(turns);
  const { replay, cursorObj, sent } = makeReplay({
    cursor: { inflightTurn: 't1' }, turns, sendImpl: () => ({ sent: true }),
  });
  await replay.handleSessionSnapshot('sid-1', { records });
  assert.deepEqual(sent, ['回复一', '回复二']);
  assert.equal(cursorObj.deliveredTurn, 't2');
  await replay.handleSessionSnapshot('sid-1', { records });
  assert.equal(sent.length, 2);
});

test('message-replay: 回执未确认时推进游标且绝不自动重发', async () => {
  const turns = [{ id: 't0', text: '旧' }, { id: 't1', text: '新回复' }];
  const { records } = buildTurns(turns);
  const { replay, cursorObj, sent } = makeReplay({
    cursor: { deliveredTurn: 't0' }, turns,
    sendImpl: () => ({ sent: false, unconfirmed: true }),
  });
  await replay.handleSessionSnapshot('sid-1', { records });
  assert.equal(sent.length, 1);
  assert.equal(cursorObj.deliveredTurn, 't1');
  assert.equal(cursorObj.retryTurns.size, 0);
  await replay.handleSessionSnapshot('sid-1', { records });
  assert.equal(sent.length, 1, '未确认回执不能再补发');
});

test('message-replay: 发送抛错按未确认处理，不重复发送', async () => {
  const turns = [{ id: 't0', text: '旧' }, { id: 't1', text: '可能已发出' }];
  const { records } = buildTurns(turns);
  const { replay, cursorObj, sent } = makeReplay({
    cursor: { deliveredTurn: 't0' }, turns,
    sendImpl: () => { throw new Error('socket hang up'); },
  });
  await replay.handleSessionSnapshot('sid-1', { records });
  assert.equal(sent.length, 1);
  assert.equal(cursorObj.deliveredTurn, 't1');
  assert.equal(cursorObj.retryTurns.size, 0);
  await replay.handleSessionSnapshot('sid-1', { records });
  assert.equal(sent.length, 1);
});

test('message-replay: 明确发送失败保留重试标记，下一次快照安全重试', async () => {
  const turns = [{ id: 't0', text: '旧' }, { id: 't1', text: '可重试' }];
  const { records } = buildTurns(turns);
  let succeed = false;
  const { replay, cursorObj, sent } = makeReplay({
    cursor: { deliveredTurn: 't0' }, turns,
    sendImpl: () => (succeed ? { sent: true } : { sent: false }),
  });
  await replay.handleSessionSnapshot('sid-1', { records });
  assert.equal(sent.length, 1);
  assert.equal(cursorObj.deliveredTurn, 't0', '明确失败不应推进已交付锚点');
  assert.equal(cursorObj.retryTurns.has('t1'), true);
  succeed = true;
  await replay.handleSessionSnapshot('sid-1', { records });
  assert.equal(sent.length, 2);
  assert.equal(cursorObj.deliveredTurn, 't1');
  assert.equal(cursorObj.retryTurns.has('t1'), false);
  await replay.handleSessionSnapshot('sid-1', { records });
  assert.equal(sent.length, 2);
});

// ───────────────────────── message-prompt-queue ─────────────────────────
function makePromptQueue() {
  const now = Date.now();
  const state = {
    agentToken: 'tok-1', bootstrapSent: true, needsSessionBootstrap: false,
    pendingWakeTimer: null, dispatchingWakes: new Set(),
    lastReadThroughSeq: 0, maxDeliveredSeq: 0, modelSeenSeqs: new Set(), recentMessages: [],
    unread: [{ seq: 1, isOwner: true, time: now - 100 }],
    restartWakes: [{ reason: 'anyMessage', seq: 1, owner: true, due: now - 10 }],
  };
  const socialV2 = { paused: false, conversations: new Map([['group:1', state]]) };
  let submitImpl;
  let saves = 0;
  const deps = {
    isSessionAllowedInCurrentMode: () => true,
    socialV2,
    cfg: { socialV2: { enabled: true } },
    releasePendingWakeKey: () => {},
    disarmPendingWakeLease: () => {},
    slotKeyForScope: (key) => key,
    baseKeyOfConv: (key) => key,
    queued: new Map(),
    QUEUE_MAX: 10,
    log: () => {},
    ensureSession: async () => 'sid-1',
    enqueueForRetry: () => {},
    getSocialV2State: () => state,
    wakeReasonSeq: (reason) => {
      const m = /@seq(\d+)/.exec(String(reason ?? ''));
      return m ? Number(m[1]) : null;
    },
    buildWakePromptSafeV2: () => 'wake prompt',
    buildWakeSnapshotV2: () => null,
    v2ToolEnabled: () => false,
    usesCompactGroupWakeV2: () => false,
    isDirectedWakeReason: () => false,
    scopeOwnerFor: () => false,
    groupOwnerOpeningV2: () => '',
    hotTrendHint: () => '',
    withSlangContext: (text) => text,
    resolveMediaList: async () => [],
    forwardHintsForWake: async () => ({ texts: [], media: [] }),
    isCurrentSession: () => true,
    social: { exitingSessions: new Set() },
    submitBridgePrompt: (...args) => submitImpl(...args),
    shouldAuditKey: () => false,
    SENSITIVE_RE: /x/,
    reportTurnFailure: async () => {},
    canonicalV2Key: (key) => key,
    noteModelMessagesV2: () => {},
    saveSocialV2State: () => { saves += 1; return true; },
    auditAndSend: async () => {},
    mdToPlain: (text) => text,
    promptQueues: new Map(),
    currentMode: 'reserved2',
    dshReady: true,
  };
  const queue = createMessagePromptQueue(deps);
  return {
    queue, state, get saves() { return saves; },
    setSubmit(fn) { submitImpl = fn; },
  };
}

const recoveryOpts = (state) => ({
  wakeReason: 'anyMessage@seq1',
  scope: 'owner',
  recovery: { state, seq: 1, owner: true },
});

test('prompt-queue: 提交返回明确拒绝时恢复已认领的唤醒', async () => {
  const ctx = makePromptQueue();
  ctx.setSubmit(async () => ({ result: { ok: false, error: { code: 'rejected', message: 'no' } } }));
  const result = await ctx.queue.deliverPromptNow('group:1', 'x', recoveryOpts(ctx.state));
  assert.equal(result.ok, false);
  assert.equal(ctx.state.restartWakes.length, 1);
  assert.equal(ctx.state.restartWakes[0].seq, 1);
  assert.ok(ctx.state.restartWakes[0].due >= Date.now() + 50000);
});

test('prompt-queue: 提交前连接被拒（明确未到 DSH）恢复唤醒', async () => {
  const ctx = makePromptQueue();
  ctx.setSubmit(async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); });
  await assert.rejects(() => ctx.queue.deliverPromptNow('group:1', 'x', recoveryOpts(ctx.state)));
  assert.equal(ctx.state.restartWakes.length, 1);
  assert.equal(ctx.state.restartWakes[0].seq, 1);
});

test('prompt-queue: 提交超时/结果未确认时停止自动重投，不把唤醒塞回去', async () => {
  const ctx = makePromptQueue();
  ctx.setSubmit(async () => { throw Object.assign(new Error('socket timeout'), { code: 'ETIMEDOUT' }); });
  await assert.rejects(() => ctx.queue.deliverPromptNow('group:1', 'x', recoveryOpts(ctx.state)));
  assert.equal(ctx.state.restartWakes.length, 0, 'DSH 可能已接单，不能自动重投造成重复回合');
});

test('prompt-queue: 接受成功时认领项移除且不写回', async () => {
  const ctx = makePromptQueue();
  ctx.setSubmit(async () => ({ result: { ok: true, value: {} } }));
  const result = await ctx.queue.deliverPromptNow('group:1', 'x', recoveryOpts(ctx.state));
  assert.equal(result.ok, true);
  assert.equal(ctx.state.restartWakes.length, 0);
});

// ───────────────────────── reasonKindOf 统一（实时/快照）与 stream/error 后备 ─────────────────────────
import { reasonKindOf } from '../src/dsh-turn-collector.js';
import { createMessageTurns } from '../src/message-turns.js';

test('turn-collector: reasonKindOf 兼容字符串 completed，畸形保持 unknown', () => {
  assert.equal(reasonKindOf('completed'), 'completed');
  assert.equal(reasonKindOf(' Completed '), 'completed');
  assert.equal(reasonKindOf({ kind: 'completed' }), 'completed');
  assert.equal(reasonKindOf('error'), 'error');
  assert.equal(reasonKindOf({ kind: 'aborted' }), 'aborted');
  for (const bad of [undefined, null, '', 0, 1, true, {}, [], { kind: {} }, { kind: ['completed'] }, { kind: 1 },
    { kind: 'weird' }, ['completed'], Object.create({ kind: 'completed' }), 'toString', 'constructor']) {
    assert.equal(reasonKindOf(bad), 'unknown');
  }
  for (const bad of [{ kind: 1 }, { kind: {} }, { kind: 'weird' }, 'weird']) {
    assert.equal(reasonKindOf(bad), 'unknown');
  }
  assert.equal(reasonKindOf({ toString() { throw new Error('boom'); } }), 'unknown');
});

test('message-replay: 快照与实时一致——字符串 completed 补发，畸形 reason 不补发', async () => {
  const turns = [{ id: 't0', text: '旧' }, { id: 't1', text: '字符串完成' }, { id: 't2', text: '畸形' }];
  const records = [
    { seq: 1, type: 'turn/start', data: { turn: 't0' } },
    { seq: 2, type: 'turn/end', data: { turn: 't0', reason: { kind: 'completed' } } },
    { seq: 3, type: 'turn/start', data: { turn: 't1' } },
    { seq: 4, type: 'assistant/message', data: { turn: 't1', message: { content: [{ type: 'text', text: '字符串完成' }] } } },
    { seq: 5, type: 'turn/end', data: { turn: 't1', reason: 'completed' } },
    { seq: 6, type: 'turn/start', data: { turn: 't2' } },
    { seq: 7, type: 'assistant/message', data: { turn: 't2', message: { content: [{ type: 'text', text: '畸形' }] } } },
    { seq: 8, type: 'turn/end', data: { turn: 't2', reason: { kind: 1 } } },
  ];
  const { replay, cursorObj, sent } = makeReplay({
    cursor: { deliveredTurn: 't0', deliveredSeq: 2 }, turns, sendImpl: () => ({ sent: true }),
  });
  await replay.handleSessionSnapshot('sid-1', { records });
  assert.deepEqual(sent, ['字符串完成']);
  assert.equal(cursorObj.deliveredTurn, 't1', 'unknown 回合不能推进已交付锚点');
});

function makeTurnsHarness() {
  const state = { sessions: { 'group:1': 'sid-a', 'private:2': 'sid-b' } };
  const retired = [];
  const turns = createMessageTurns({
    state, log() {}, runWithDeliveryLock: (_, fn) => fn(),
    retireSessionOne: (slot, sid, opts) => retired.push({ slot, sid, opts })
  });
  return { turns, state, retired };
}

test('message-turns: stream/error 用 frame.sessionId 作后备，缺失时解析错误文本', async () => {
  const h = makeTurnsHarness();
  await h.turns.dispatchDshFrame({ payload: { type: 'stream/error', sessionId: 'sid-a', error: { code: 'x' } } });
  const err = { message: 'Session "sid-a" not found', code: 'session/not-found' };
  await h.turns.dispatchDshFrame({ payload: { type: 'stream/error', sessionId: 'sid-a', error: err } });
  assert.deepEqual(h.retired.map(r => r.slot), ['group:1']);
  assert.equal(h.retired[0].sid, 'sid-a');
  assert.deepEqual(Object.keys(h.state.sessions).sort(), ['group:1', 'private:2']);
  // 无 sessionId，仅错误文本 → 解析结果
  const h2 = makeTurnsHarness();
  await h2.turns.dispatchDshFrame({ payload: { type: 'stream/error', error: { message: 'session "sid-b" not found', details: { code: 'session/not-found' } } } });
  assert.deepEqual(h2.retired.map(r => r.slot), ['private:2']);
  assert.equal(h2.retired[0].opts.preserveConversation, true);
});

test('message-turns: stream/error 会话冲突则忽略解析结果，保留既有会话映射', async () => {
  const h = makeTurnsHarness();
  // frame.sessionId 指向 sid-a，但错误文本指向 sid-b：冲突 → 不退役任何会话
  await h.turns.dispatchDshFrame({ payload: { type: 'stream/error', sessionId: 'sid-a', error: { message: 'session "sid-b" not found', details: { sessionId: 'sid-b' } } } });
  assert.equal(h.retired.length, 0);
  assert.equal(h.state.sessions['group:1'], 'sid-a');
  assert.equal(h.state.sessions['private:2'], 'sid-b');
  // 冲突时连 corrupt 也不动
  const corruptMsg = 'stored session "qqb-g-123-0123456789abcdef0123456789abcdef" is corrupt: session "qqb-g-123-0123456789abcdef0123456789abcdef": stored log is corrupt: x';
  const h2 = makeTurnsHarness();
  h2.state.sessions['group:9'] = 'qqb-g-123-0123456789abcdef0123456789abcdef';
  await h2.turns.dispatchDshFrame({ payload: { type: 'stream/error', sessionId: 'sid-a', error: { message: corruptMsg } } });
  assert.equal(h2.retired.length, 0);
  assert.equal(h2.state.sessions['group:9'], 'qqb-g-123-0123456789abcdef0123456789abcdef');
  // 一致时仍能自愈退役
  const h3 = makeTurnsHarness();
  const cid = 'qqb-g-123-0123456789abcdef0123456789abcdef';
  h3.state.sessions['group:9'] = cid;

  await h3.turns.dispatchDshFrame({ payload: { type: 'stream/error', sessionId: cid, error: { message: corruptMsg } } });
  assert.deepEqual(h3.retired.map(r => r.slot), ['group:9']);
  assert.equal(h3.retired[0].opts.preserveConversation, true);
  assert.equal(h3.state.sessions['group:9'], cid, '保留群上下文映射');
});

test('message-turns: stream/error 畸形 error 不抛错', async () => {
  const h = makeTurnsHarness();
  const circular = {};
  circular.self = circular;
  await h.turns.dispatchDshFrame({ payload: { type: 'stream/error', sessionId: 'sid-a', error: circular } });
  await h.turns.dispatchDshFrame({ payload: { type: 'stream/error', error: { message: 'session "sid-a" not found' } } });
  assert.equal(h.retired.length, 1, '无 sessionId 时可解析错误文本');
  await h.turns.dispatchDshFrame({ payload: { type: 'stream/error', sessionId: 'sid-a', error: { message: 'session "sid-b" not found' } } });
  assert.equal(h.retired.length, 1, '冲突时忽略');
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log('ok - ' + name);
  } catch (error) {
    failed += 1;
    console.error('FAIL - ' + name);
    console.error(error?.stack ?? error);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
if (failed > 0) process.exitCode = 1;
