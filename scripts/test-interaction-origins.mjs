// 来源追踪：跨重启拒收残留、跨会话隔离、pending/recent 与截断快照回归。
import assert from 'node:assert/strict';
import { createReplyOriginTracker } from '../src/reply-origin.js';

let failures = 0;
function test(name, run) {
  try { run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

const S = 'session-origin-a';
const OTHER = 'session-origin-b';
const at = () => Date.now();
const start = (turn) => ({ type: 'turn/start', data: { turn } });
const input = (rpcId) => ({ type: 'user/message', data: { source: { kind: 'user', rpcId } } });
const body = (turn, text = '正文') => ({ type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text }] } } });
const end = (turn) => ({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
const clone = (value) => JSON.parse(JSON.stringify(value));
const canReply = (origin) => Boolean(origin && !origin.silent && !origin.rejected);

test('reject 清除 open/recent/pending/active 中同一 rpcId 的残留', () => {
  const t = createReplyOriginTracker();
  t.register('rpc-open', { sessionId: S, at: at() });
  t.observe(S, start('T1'));
  t.observe(S, input('rpc-open'));
  t.disconnect();
  t.register('rpc-recent', { sessionId: S, at: at() });
  t.observe(S, start('T2'));
  t.observe(S, input('rpc-recent'));
  t.observe(S, end('T2'));
  assert.ok(t.exportState().open[S] || t.exportState().recent[S]);
  t.reject('rpc-recent');
  assert.ok(!t.exportState().recent[S]?.some((item) => item.origin.rpcId === 'rpc-recent'));
  assert.ok(!t.exportState().pending.some((item) => item.rpcId === 'rpc-recent'));
  t.reject('rpc-open');
  assert.equal(t.exportState().open[S], undefined);
  assert.equal(t.current(S), null);
  assert.ok(!t.exportState().pending.some((item) => item.rpcId === 'rpc-open'));
});

test('forget 只清除本会话的 open/recent/pending，不影响其他会话', () => {
  const t = createReplyOriginTracker();
  t.register('rpc-a', { sessionId: S, at: at() });
  t.observe(S, start('T1'));
  t.observe(S, input('rpc-a'));
  t.observe(S, end('T1'));
  t.register('rpc-pending-a', { sessionId: S, at: at() });
  t.register('rpc-b', { sessionId: OTHER, at: at() });
  t.forget(S);
  assert.equal(t.exportState().open[S], undefined);
  assert.equal(t.exportState().recent[S], undefined);
  assert.ok(!t.exportState().pending.some((item) => item.sessionId === S));
  assert.ok(t.exportState().pending.some((item) => item.rpcId === 'rpc-b'), '其他会话 pending 应保留');
});

test('跨会话落盘证据不水合、不恢复、不放行', () => {
  const t = createReplyOriginTracker();
  t.hydrate({
    open: { [S]: { turn: 'T1', startedInput: true, origin: { sessionId: OTHER, at: at(), rpcId: 'rpc-x' } } },
    recent: { [S]: [{ turn: 'T2', at: at(), origin: { sessionId: OTHER, at: at(), rpcId: 'rpc-y' } }] },
    pending: [{ rpcId: 'rpc-x', sessionId: OTHER, at: at() }]
  });
  assert.equal(t.exportState().open[S], undefined);
  assert.equal(t.exportState().recent[S], undefined);
  const snap = t.snapshot(S, [start('T1'), input('rpc-x'), end('T1')]);
  assert.equal(canReply(snap.completed.get('T1')), false);
  t.restore(S, { id: 'T1', startedInput: true, origin: { sessionId: OTHER, at: at() } });
  assert.equal(t.current(S), null);
});

test('截断快照无 turn/start 时，pending 仍按会话+rpcId 命中并绑定 turn', () => {
  const before = createReplyOriginTracker();
  before.register('rpc-trunc', { sessionId: S, at: at() });
  const saved = clone(before.exportState());
  assert.equal(saved.pending[0].rpcId, 'rpc-trunc');
  const after = createReplyOriginTracker();
  after.hydrate(saved);
  const snap = after.snapshot(S, [input('rpc-trunc'), body('T1'), end('T1')]);
  const origin = snap.completed.get('T1');
  assert.equal(canReply(origin), true);
  assert.equal(origin.sessionId, S);
  assert.equal(origin.rpcId, 'rpc-trunc');
  const rebound = clone(after.exportState());
  assert.equal(rebound.pending.find((item) => item.rpcId === 'rpc-trunc')?.turn, 'T1');

  const reused = createReplyOriginTracker();
  reused.hydrate(rebound);
  const wrongTurn = reused.snapshot(S, [start('T2'), input('rpc-trunc'), end('T2')]);
  assert.equal(canReply(wrongTurn.completed.get('T2')), false, '同一 rpcId 不得复用给另一轮');
});

test('截断快照无 turn/start 且无输入时，recent 按会话+turn 恢复', () => {
  const before = createReplyOriginTracker();
  before.register('rpc-recent', { sessionId: S, at: at() });
  before.observe(S, start('T1'));
  before.observe(S, input('rpc-recent'));
  before.observe(S, end('T1'));
  const after = createReplyOriginTracker();
  after.hydrate(clone(before.exportState()));
  const snap = after.snapshot(S, [body('T1'), end('T1')]);
  const origin = snap.completed.get('T1');
  assert.equal(canReply(origin), true);
  assert.equal(origin.sessionId, S);
  assert.equal(origin.rpcId, 'rpc-recent');
});

test('截断快照出现未确认输入时，recent 不得按轮次猜回来源', () => {
  const before = createReplyOriginTracker();
  before.register('rpc-recent', { sessionId: S, at: at() });
  before.observe(S, start('T1'));
  before.observe(S, input('rpc-recent'));
  before.observe(S, end('T1'));
  const after = createReplyOriginTracker();
  after.hydrate(clone(before.exportState()));
  const snap = after.snapshot(S, [input('rpc-desktop'), body('T1'), end('T1')]);
  assert.equal(canReply(snap.completed.get('T1')), false);
});

test('consume 同步清除 recent 与绑定 pending，防止下一次快照重复认源', () => {
  const t = createReplyOriginTracker();
  t.register('rpc-consume', { sessionId: S, at: at() });
  t.observe(S, start('T1'));
  t.observe(S, input('rpc-consume'));
  t.observe(S, end('T1'));
  assert.equal(canReply(t.exportState().recent[S]?.[0]?.origin), true);
  assert.equal(t.consume(S, 'T1'), true);
  assert.equal(t.exportState().recent[S], undefined);
  assert.ok(!t.exportState().pending.some((item) => item.rpcId === 'rpc-consume'));
  const snap = t.snapshot(S, [body('T1'), end('T1')]);
  assert.equal(canReply(snap.completed.get('T1')), false);
});

test('过期 pending 在 live apply 也不再命中，缺省 at 的投递仍可立即使用', () => {
  const stale = createReplyOriginTracker({ pendingTtlMs: 10 });
  stale.register('rpc-stale-live', { sessionId: S, at: Date.now() - 100 });
  stale.observe(S, start('T1'));
  stale.observe(S, input('rpc-stale-live'));
  const ended = stale.observe(S, end('T1'));
  assert.equal(canReply(ended?.origin), false);
  assert.ok(!stale.exportState().pending.some((item) => item.rpcId === 'rpc-stale-live'));
  const fresh = createReplyOriginTracker();
  fresh.register('rpc-no-at', { sessionId: S });
  fresh.observe(S, start('T2'));
  fresh.observe(S, input('rpc-no-at'));
  assert.equal(canReply(fresh.current(S)), true);
});

test('restore(open) 可用同轮 recent 兜底；冲突证据拒绝并清除', () => {
  const recent = createReplyOriginTracker();
  recent.hydrate({ recent: { [S]: [{ turn: 'T1', at: at(), origin: { sessionId: S, at: at(), rpcId: 'rpc-r' } }] } });
  assert.equal(recent.restore(S, { id: 'T1', startedInput: false, origin: null }), 'T1');
  assert.equal(canReply(recent.current(S)), true);
  assert.equal(recent.exportState().open[S].startedInput, true);

  const conflict = createReplyOriginTracker();
  conflict.hydrate({
    open: { [S]: { turn: 'T1', startedInput: true, origin: { sessionId: S, at: at(), rpcId: 'rpc-a' } } },
    recent: { [S]: [{ turn: 'T1', at: at(), origin: { sessionId: S, at: at(), rpcId: 'rpc-b' } }] }
  });
  assert.equal(conflict.restore(S, { id: 'T1', startedInput: false, origin: null }), '');
  assert.equal(conflict.current(S), null);
  assert.equal(conflict.exportState().recent[S], undefined);
});

test('同 rpcId 跨会话复用与 recent 内部冲突都整体拒收', () => {
  const reused = createReplyOriginTracker();
  reused.register('rpc-reuse', { sessionId: S, at: at() });
  reused.observe(S, start('T1'));
  reused.observe(S, input('rpc-reuse'));
  reused.observe(S, end('T1'));
  reused.register('rpc-reuse', { sessionId: OTHER, at: at() });
  assert.equal(reused.exportState().recent[S], undefined);
  assert.ok(!reused.exportState().pending.some((item) => item.rpcId === 'rpc-reuse'));

  const bad = createReplyOriginTracker();
  bad.hydrate({
    recent: {
      [S]: [
        { turn: 'T1', at: at(), origin: { sessionId: S, at: at(), rpcId: 'rpc-1' } },
        { turn: 'T1', at: at(), origin: { sessionId: S, at: at(), rpcId: 'rpc-2' } }
      ]
    }
  });
  assert.equal(bad.snapshot(S, [body('T1'), end('T1')]).completed.get('T1') ?? null, null);
});

test('跨会话 pending 与同轮 stored 同时存在仍判冲突拒收', () => {
  const t = createReplyOriginTracker();
  t.hydrate({
    open: { [S]: { turn: 'T1', startedInput: false, origin: { sessionId: S, at: at(), rpcId: 'rpc-x' } } },
    pending: [{ rpcId: 'rpc-x', sessionId: OTHER, at: at() }]
  });
  const snap = t.snapshot(S, [start('T1'), input('rpc-x'), end('T1')]);
  assert.equal(canReply(snap.completed.get('T1')), false);
  t.restore(S, snap.open);
  assert.equal(t.current(S), null);
  assert.equal(t.exportState().open[S], undefined);
});

test('pending 重复冲突后不得被后续同名条目重新灌回', () => {
  const t = createReplyOriginTracker();
  t.register('rpc-dup', { sessionId: S, at: at() });
  t.hydrate({
    pending: [
      { rpcId: 'rpc-dup', sessionId: OTHER, at: at() },
      { rpcId: 'rpc-dup', sessionId: S, at: at() }
    ]
  });
  assert.ok(!t.exportState().pending.some((item) => item.rpcId === 'rpc-dup'));
});

console.log(failures ? `\n${failures} 个用例失败` : '\n全部通过');
process.exitCode = failures ? 1 : 0;
