import test from 'node:test';
import assert from 'node:assert/strict';
import { createMessageTurns } from '../src/message-turns.js';
import { createTurnCollector } from '../src/dsh-turn-collector.js';

function env() {
  const states = new Map();
  const getSocialV2State = (key) => {
    let st = states.get(key);
    if (!st) { st = { wakeConfig: { noActionCount: 0 } }; states.set(key, st); }
    return st;
  };
  const restoredTurnSessions = new Set();
  const collectors = new Map();
  const v2TurnStartAt = new Map();
  const deps = {
    isSendToolName: () => false, pendingSendToolCalls: new Map(), toolSendBlocksFallback: () => false,
    sendToolSucceededSessions: new Set(), deliveryCursors: new Map(), saveDeliveryCursors() {},
    markTurnStarted() {}, collectors, createTurnCollector, ensureDefaultVoiceV2() {},
    v2TurnStartAt, restoredTurnSessions, turnLeaseNoted: new Set(),
    handleSessionSnapshot() {}, runWithDeliveryLock: (_s, fn) => fn(), log() {},
    recordSessionUsage() {}, reverse: new Map([['s1', 'gk']]),
    learnerSessions: new Map(), learnerCollectors: new Map(), learnerWaiters: new Map(),
    clearTimeout, api: { events: {} }, modelAppliedSessions: new Set(),
    isCurrentSession: () => true, replyOrigins: { observe: () => undefined, disconnect() {} },
    v2LastTurnEndAt: new Map(), sanitizeToolArgs: (x) => x, appendToolLog() {},
    toolCallNames: new Map(), canReplyToQQ: () => true, getSocialV2State,
    cfg: { socialV2: { wake: { noActionLimit: 3 } } },
    defaultWakeConfigV2: () => ({ noActionCount: 0 }), saveSocialV2State() {},
    social: { exitingSessions: new Set(), silentTurns: new Map() },
    SILENT_TURN_TIMEOUT_MS: 60000, pendingWakeKeys: new Set(),
    disarmPendingWakeLease() {}, wakeConfigUpdatedKeys: new Set(), markReadCalledKeys: new Set(),
    ensureWakeableV2() {}, wakeConfigMissCount: new Map(), armPendingWakeLease() {},
    deliverPrompt: async () => ({ ok: true }), buildWakeReminderPromptV2: () => '',
    scopeOwnerForSession: () => null, configWakeConfigForV2: () => ({}), pickWakeTriggersV2: () => [],
    mdToPlain: (x) => x, socialState: () => ({ phase: 'idle' }), appendActivity() {},
    isSilentMarker: () => false, SILENT_MARKER: '', hasKnownTokenFragment: () => false,
    shouldAuditKey: () => false, SENSITIVE_RE: /$^/, sendToQQ: async () => ({ sent: 1 }),
    isSocialEnabled: () => false, shouldBlockSilentReply: () => false,
    planSocialTimeline: () => ({ main: [] }), sendBurstToQQ: async () => ({ sent: 1 }),
    fallbackReplyTextV2: () => '', sendFallbackReplyV2: async () => ({ sent: 0 }),
    wakeReasonSeq: () => '', parseStickerMarkers: (x) => ({ text: x }),
    scheduleTransientTurnRetry() {}, reportTurnFailure: async () => {}, markTurnDelivered() {},
    autoAckDisplayedV2() {}, markTurnForRetry() {}, replayPendingWakeReasonsV2() {},
    scheduleCatchupWakeV2() {}, cancelPendingEntry() {}, registerPending() {}, retireSessionOne() {},
    currentMode: 'reserved2',
  };
  return { deps, turns: createMessageTurns(deps), restoredTurnSessions, collectors, v2TurnStartAt, getSocialV2State };
}

test('多回合 collector 仅在某回合结束后仍保留其他在途回合', () => {
  const e = env();
  e.turns.trackTurnEvent('s1', { type: 'turn/start', data: { turn: 1 } });
  e.turns.trackTurnEvent('s1', { type: 'turn/start', data: { turn: 2 } });
  const c = e.collectors.get('s1');
  c.push({ type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'A' }] } }, seq: 1 });
  c.push({ type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: 'B' }] } }, seq: 2 });
  const a = e.turns.trackTurnEvent('s1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, seq: 3 });
  assert.equal(a.ended.text, 'A');
  assert.equal(e.collectors.has('s1'), true);
  assert.equal(e.collectors.get('s1').size(), 1);
  const b = e.turns.trackTurnEvent('s1', { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } }, seq: 4 });
  assert.equal(b.ended.text, 'B');
  assert.equal(e.collectors.has('s1'), false);
});

test('恢复快照重建回合不误计无行动，清理后解除', async () => {
  const e = env();
  e.v2TurnStartAt.set('s1', Date.now() - 1000);
  e.restoredTurnSessions.add('s1');
  const c = createTurnCollector();
  c.push({ type: 'turn/start', data: { turn: 1 } });
  e.collectors.set('s1', c);
  const frame = (turn, seq) => ({ payload: { type: 'session/event', sessionId: 's1',
    event: { type: 'turn/end', data: { turn, reason: { kind: 'error', error: { message: 'boom' } } }, seq } } });
  await e.turns.dispatchDshFrame(frame(1, 9));
  assert.equal(e.getSocialV2State('gk').wakeConfig.noActionCount, 0);
  assert.equal(e.collectors.has('s1'), false);
  assert.equal(e.v2TurnStartAt.has('s1'), false);
  assert.equal(e.restoredTurnSessions.has('s1'), false);
  e.v2TurnStartAt.set('s1', Date.now() - 1000);
  const c2 = createTurnCollector();
  c2.push({ type: 'turn/start', data: { turn: 2 } });
  e.collectors.set('s1', c2);
  await e.turns.dispatchDshFrame(frame(2, 10));
  assert.equal(e.getSocialV2State('gk').wakeConfig.noActionCount, 1);
});
