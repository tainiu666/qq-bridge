import test from 'node:test';
import assert from 'node:assert/strict';
import { createMessageCursors } from '../src/message-cursors.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));

function createMemoryCursors({ disk = null, activeSessions = ['s-1', 's-2'], failWrite = null } = {}) {
  const file = 'memory://state/delivery-cursors.json';
  const state = {
    file,
    disk,
    failWrite,
    writes: [],
    reads: [],
    logs: [],
    activeSessions: [...activeSessions],
    reverse: new Map(activeSessions.map((id) => [id, `conv:${id}`])),
  };
  state.readJsonSafe = (path, fallback) => {
    state.reads.push({ path, fallback });
    if (state.disk === null) return fallback;
    try { return JSON.parse(state.disk); } catch { return fallback; }
  };
  state.atomicWriteJson = (path, value) => {
    if (state.failWrite) throw state.failWrite;
    const text = JSON.stringify(value);
    state.writes.push({ path, value: JSON.parse(text) });
    state.disk = text;
  };
  state.log = (...args) => {
    state.logs.push(args.map((arg) => String(arg)).join(' '));
  };
  state.cursors = createMessageCursors({
    file,
    reverse: state.reverse,
    readJsonSafe: state.readJsonSafe,
    atomicWriteJson: state.atomicWriteJson,
    log: state.log,
  });
  state.saved = () => state.writes.at(-1)?.value ?? null;
  state.reload = () => createMemoryCursors({ disk: state.disk, activeSessions: state.activeSessions });
  return state;
}

test('工厂自动读盘，返回完整且彼此独立的接口与状态容器', () => {
  const disk = JSON.stringify({ version: 1, sessions: { 's-1': { deliveredTurn: 'a', deliveredSeq: 1 } } });
  const a = createMemoryCursors({ disk, activeSessions: ['s-1'] });
  const b = createMemoryCursors({ activeSessions: ['s-1'] });
  assert.deepEqual(Object.keys(a.cursors).sort(), [
    'deliveryCursors', 'deliveryLocks', 'eventSeq', 'forgetDeliveryCursor', 'markTurnDelivered',
    'markTurnForRetry', 'markTurnStarted', 'pendingDeliveryReplays', 'runWithDeliveryLock', 'saveDeliveryCursors',
  ]);
  assert.deepEqual(a.reads, [{ path: a.file, fallback: null }]);
  for (const name of ['runWithDeliveryLock', 'saveDeliveryCursors', 'markTurnStarted', 'markTurnDelivered', 'forgetDeliveryCursor', 'markTurnForRetry']) {
    assert.equal(typeof a.cursors[name], 'function', name);
  }
  for (const name of ['deliveryCursors', 'deliveryLocks', 'pendingDeliveryReplays']) {
    assert.ok(a.cursors[name] instanceof Map, name);
  }
  assert.equal(a.cursors.deliveryCursors.get('s-1').deliveredTurn, 'a');
  assert.equal(b.cursors.deliveryCursors.size, 0);
  assert.notStrictEqual(a.cursors.deliveryCursors, b.cursors.deliveryCursors);
  a.cursors.markTurnStarted('s-1', 'next', 2);
  assert.equal(b.cursors.deliveryCursors.size, 0);
  assert.equal(b.writes.length, 0);
  assert.equal(a.cursors.deliveryCursors.size, 1);
});

test('旧盘格式：自动水合白名单字段、过滤非法值并按最近 20 项恢复重试队列', () => {
  const heavy = Array.from({ length: 22 }, (_, index) => `old-${index + 1}`);
  const disk = JSON.stringify({
    // 旧盘可以没有 version 字段，读取端不得依赖它。
    sessions: {
      's-1': {
        deliveredTurn: 'turn-9', deliveredSeq: 9,
        inflightTurn: 'turn-10', inflightSeq: 10,
        sentByTool: true, pendingSends: ['call-1', 7, '', null, 'call-2'],
        retryTurns: ['retry-1', 5, '', null, 'retry-2'],
        unknownField: '必须丢弃',
      },
      's-2': { deliveredTurn: 'old', deliveredSeq: '7', inflightSeq: '8', sentByTool: true, pendingSends: ['call-3'] },
      'retry-only': { retryTurns: ['r-1'] },
      'retry-heavy': { retryTurns: ['bad', 5, ...heavy] },
      empty: { deliveredTurn: '', deliveredSeq: -1, inflightTurn: '', inflightSeq: -1, retryTurns: [] },
      junk: null,
      junk2: 17,
      junk3: [],
    },
  });
  const env = createMemoryCursors({ disk, activeSessions: ['s-1', 's-2', 'retry-only', 'retry-heavy'] });
  const { deliveryCursors } = env.cursors;
  assert.deepEqual(env.reads, [{ path: env.file, fallback: null }]);
  assert.equal(deliveryCursors.size, 4);
  assert.deepEqual(deliveryCursors.get('s-1'), {
    deliveredTurn: 'turn-9', deliveredSeq: 9,
    inflightTurn: 'turn-10', inflightSeq: 10,
    retryTurns: new Set(['retry-1', 'retry-2']),
    sentByTool: true, pendingSends: ['call-1', '', 'call-2'],
  });
  assert.deepEqual(deliveryCursors.get('s-2'), {
    deliveredTurn: 'old', deliveredSeq: 7,
    inflightTurn: '', inflightSeq: 8,
    retryTurns: new Set(),
    sentByTool: false, pendingSends: ['call-3'],
  });
  assert.deepEqual(deliveryCursors.get('retry-only'), {
    deliveredTurn: '', deliveredSeq: -1, inflightTurn: '', inflightSeq: -1,
    retryTurns: new Set(['r-1']), sentByTool: false, pendingSends: [],
  });
  assert.deepEqual([...deliveryCursors.get('retry-heavy').retryTurns], heavy.slice(-20));
  for (const skipped of ['empty', 'junk', 'junk2', 'junk3']) {
    assert.equal(deliveryCursors.has(skipped), false, skipped);
  }

  env.cursors.saveDeliveryCursors();
  assert.deepEqual(env.saved(), {
    version: 1,
    sessions: {
      's-1': {
        deliveredTurn: 'turn-9', deliveredSeq: 9,
        inflightTurn: 'turn-10', sentByTool: true, pendingSends: ['call-1', '', 'call-2'],
        inflightSeq: 10, retryTurns: ['retry-1', 'retry-2'],
      },
      's-2': { deliveredTurn: 'old', deliveredSeq: 7, inflightSeq: 8 },
      'retry-only': { retryTurns: ['r-1'] },
      'retry-heavy': { retryTurns: heavy.slice(-20) },
    },
  });
  assert.equal(env.writes.at(-1).path, env.file);
  assert.deepEqual(JSON.parse(env.disk), env.saved());
  assert.equal(env.logs.length, 0);
});

test('空盘、坏 JSON 与非法 sessions 结构安全退回空状态', () => {
  const disks = [
    null,
    '{broken',
    JSON.stringify({ sessions: [] }),
    JSON.stringify({ sessions: null }),
    JSON.stringify({ sessions: 'x' }),
    JSON.stringify({ foo: {} }),
  ];
  for (const disk of disks) {
    const env = createMemoryCursors({ disk });
    assert.equal(env.cursors.deliveryCursors.size, 0, String(disk));
    assert.equal(env.reads.length, 1);
    assert.deepEqual(env.reads[0], { path: env.file, fallback: null });
    assert.equal(env.logs.length, 0);
  }
});

test('eventSeq 锚点归一化：缺省或非法为 -1，0、正数与数字字符串保留', () => {
  const { eventSeq } = createMemoryCursors().cursors;
  for (const value of [null, undefined, '', 'abc', NaN, Infinity, -Infinity, {}, [1, 2], 'not-a-number']) {
    assert.equal(eventSeq(value), -1, String(value));
  }
  assert.equal(eventSeq(0), 0);
  assert.equal(eventSeq('0'), 0);
  assert.equal(eventSeq(false), 0);
  assert.equal(eventSeq(7), 7);
  assert.equal(eventSeq('42'), 42);
  assert.equal(eventSeq(' 42 '), 42);
  assert.equal(eventSeq(-5), -5);
  assert.equal(eventSeq('2.5'), 2.5);
});

test('markTurnStarted：写在途锚点，同回合改序号保留工具状态，切回合清空工具状态', () => {
  const env = createMemoryCursors({ activeSessions: ['s-1'] });
  const { markTurnStarted, saveDeliveryCursors, deliveryCursors } = env.cursors;
  markTurnStarted('s-1', 'turn-1', 0);
  assert.equal(env.writes.length, 1);
  assert.deepEqual(env.saved(), { version: 1, sessions: { 's-1': { inflightTurn: 'turn-1', inflightSeq: 0 } } });
  assert.deepEqual(deliveryCursors.get('s-1'), {
    deliveredTurn: '', deliveredSeq: -1, inflightTurn: 'turn-1', inflightSeq: 0,
  });

  markTurnStarted('s-1', 'turn-1', 0);
  assert.equal(env.writes.length, 1);

  const cursor = deliveryCursors.get('s-1');
  cursor.sentByTool = true;
  cursor.pendingSends = ['call-1', 'call-2'];
  saveDeliveryCursors();
  assert.equal(env.writes.length, 2);
  assert.deepEqual(env.saved().sessions['s-1'], {
    inflightTurn: 'turn-1', sentByTool: true, pendingSends: ['call-1', 'call-2'], inflightSeq: 0,
  });

  markTurnStarted('s-1', 'turn-1', 1);
  assert.equal(env.writes.length, 3);
  assert.deepEqual(env.saved().sessions['s-1'], {
    inflightTurn: 'turn-1', sentByTool: true, pendingSends: ['call-1', 'call-2'], inflightSeq: 1,
  });

  const reloaded = env.reload();
  const restored = reloaded.cursors.deliveryCursors.get('s-1');
  assert.equal(restored.sentByTool, true);
  assert.deepEqual(restored.pendingSends, ['call-1', 'call-2']);
  assert.equal(restored.inflightSeq, 1);

  reloaded.cursors.markTurnStarted('s-1', 'turn-2', 2);
  const switched = reloaded.cursors.deliveryCursors.get('s-1');
  assert.equal(switched.inflightTurn, 'turn-2');
  assert.equal(switched.inflightSeq, 2);
  assert.equal(switched.sentByTool, undefined);
  assert.equal(switched.pendingSends, undefined);
  assert.deepEqual(reloaded.saved(), { version: 1, sessions: { 's-1': { inflightTurn: 'turn-2', inflightSeq: 2 } } });

  const blank = createMemoryCursors();
  blank.cursors.markTurnStarted('', 'turn-1', 1);
  blank.cursors.markTurnStarted('s-1', '', 1);
  assert.equal(blank.writes.length, 0);
  assert.equal(blank.cursors.deliveryCursors.size, 0);
  blank.cursors.markTurnStarted('s-1', 123, '5');
  assert.equal(blank.cursors.deliveryCursors.get('s-1').inflightTurn, '123');
  assert.equal(blank.cursors.deliveryCursors.get('s-1').inflightSeq, 5);
  assert.equal(blank.writes.length, 1);
});

test('markTurnDelivered：推进已交付水位并清理在途/工具状态，重复回执不重复写盘', () => {
  const env = createMemoryCursors({ activeSessions: ['s-1'] });
  const { markTurnStarted, markTurnDelivered, deliveryCursors } = env.cursors;
  markTurnStarted('s-1', 'turn-1', 10);
  const cursor = deliveryCursors.get('s-1');
  cursor.sentByTool = true;
  cursor.pendingSends = ['call-9'];
  markTurnDelivered('s-1', 'turn-1', 10);
  assert.equal(env.writes.length, 2);
  assert.deepEqual(deliveryCursors.get('s-1'), {
    deliveredTurn: 'turn-1', deliveredSeq: 10, inflightTurn: '', inflightSeq: -1,
  });
  assert.equal('sentByTool' in cursor, false);
  assert.equal('pendingSends' in cursor, false);
  assert.deepEqual(env.saved(), { version: 1, sessions: { 's-1': { deliveredTurn: 'turn-1', deliveredSeq: 10 } } });

  markTurnDelivered('s-1', 'turn-1', 10);
  assert.equal(env.writes.length, 2);
  markTurnDelivered('', 'turn-1', 10);
  markTurnDelivered('s-1', '', 10);
  assert.equal(env.writes.length, 2);

  const fresh = createMemoryCursors({ activeSessions: ['s-1'] });
  fresh.cursors.markTurnDelivered('s-1', 77, '12');
  assert.deepEqual(fresh.cursors.deliveryCursors.get('s-1'), {
    deliveredTurn: '77', deliveredSeq: 12, inflightTurn: '', inflightSeq: -1,
  });
  assert.deepEqual(fresh.saved(), { version: 1, sessions: { 's-1': { deliveredTurn: '77', deliveredSeq: 12 } } });

  const noSeq = createMemoryCursors({ activeSessions: ['s-1'] });
  noSeq.cursors.markTurnDelivered('s-1', 'turn-x');
  assert.deepEqual(noSeq.cursors.deliveryCursors.get('s-1'), {
    deliveredTurn: 'turn-x', deliveredSeq: -1, inflightTurn: '', inflightSeq: -1,
  });
  assert.deepEqual(noSeq.saved(), { version: 1, sessions: { 's-1': { deliveredTurn: 'turn-x' } } });
});

test('较早失败回合补发只清重试标记，不倒退已交付水位', () => {
  const env = createMemoryCursors({ activeSessions: ['s-1'] });
  const { markTurnStarted, markTurnDelivered, markTurnForRetry, deliveryCursors } = env.cursors;
  markTurnStarted('s-1', 'turn-2', 20);
  markTurnDelivered('s-1', 'turn-2', 20);
  markTurnForRetry('s-1', 'turn-1');
  markTurnForRetry('s-1', 'turn-3');
  markTurnStarted('s-1', 'turn-1', 5);
  markTurnDelivered('s-1', 'turn-1', 5);
  const cursor = deliveryCursors.get('s-1');
  assert.equal(cursor.deliveredTurn, 'turn-2');
  assert.equal(cursor.deliveredSeq, 20);
  assert.equal(cursor.inflightTurn, '');
  assert.equal(cursor.inflightSeq, -1);
  assert.equal(cursor.retryTurns.has('turn-1'), false);
  assert.equal(cursor.retryTurns.has('turn-3'), true);
  assert.deepEqual(env.saved(), {
    version: 1,
    sessions: { 's-1': { deliveredTurn: 'turn-2', deliveredSeq: 20, retryTurns: ['turn-3'] } },
  });

  const writesBefore = env.writes.length;
  markTurnDelivered('s-1', 'turn-9', 1);
  assert.equal(env.writes.length, writesBefore);
  assert.equal(cursor.deliveredTurn, 'turn-2');
  assert.equal(cursor.deliveredSeq, 20);
});

test('markTurnDelivered：advanceAnchor=false 不推进水位，同序号可换回合，无变化不写盘', () => {
  const env = createMemoryCursors({ activeSessions: ['s-1'] });
  const { markTurnDelivered, markTurnStarted, deliveryCursors } = env.cursors;
  markTurnDelivered('s-1', 'turn-2', 20);
  markTurnStarted('s-1', 'turn-1', 99);
  const before = env.writes.length;
  markTurnDelivered('s-1', 'turn-1', 99, { advanceAnchor: false });
  assert.equal(env.writes.length, before + 1);
  const cursor = deliveryCursors.get('s-1');
  assert.equal(cursor.deliveredTurn, 'turn-2');
  assert.equal(cursor.deliveredSeq, 20);
  assert.equal(cursor.inflightTurn, '');
  assert.equal(cursor.inflightSeq, -1);
  assert.deepEqual(env.saved(), { version: 1, sessions: { 's-1': { deliveredTurn: 'turn-2', deliveredSeq: 20 } } });

  // 非在途、非重试的较早回合完全无变化，不写盘。
  markTurnDelivered('s-1', 'turn-0', 1);
  assert.equal(env.writes.length, before + 1);
  assert.equal(cursor.deliveredTurn, 'turn-2');
  assert.equal(cursor.deliveredSeq, 20);

  // 相同序号的较新回合按原逻辑推进 deliveredTurn，deliveredSeq 不变。
  markTurnDelivered('s-1', 'turn-3', 20);
  assert.equal(env.writes.length, before + 2);
  assert.equal(cursor.deliveredTurn, 'turn-3');
  assert.equal(cursor.deliveredSeq, 20);

  // 更高序号推进水位。
  markTurnDelivered('s-1', 'turn-4', 25);
  assert.equal(env.writes.length, before + 3);
  assert.equal(cursor.deliveredTurn, 'turn-4');
  assert.equal(cursor.deliveredSeq, 25);
  assert.deepEqual(env.saved(), { version: 1, sessions: { 's-1': { deliveredTurn: 'turn-4', deliveredSeq: 25 } } });

  const pinned = createMemoryCursors({ activeSessions: ['s-1'] });
  pinned.cursors.markTurnDelivered('s-1', 'anchor', 50);
  const pinnedWrites = pinned.writes.length;
  pinned.cursors.markTurnDelivered('s-1', 'other', 999, { advanceAnchor: false });
  assert.equal(pinned.writes.length, pinnedWrites);
  assert.equal(pinned.cursors.deliveryCursors.get('s-1').deliveredTurn, 'anchor');
  assert.equal(pinned.cursors.deliveryCursors.get('s-1').deliveredSeq, 50);
});

test('markTurnForRetry：去重、转字符串、上限 20 淘汰最旧，重启可恢复', () => {
  const env = createMemoryCursors({ activeSessions: ['s-1'] });
  const { markTurnForRetry, markTurnStarted, deliveryCursors } = env.cursors;
  markTurnForRetry('s-1', 'no-cursor');
  assert.equal(env.writes.length, 0);
  assert.equal(deliveryCursors.size, 0);

  markTurnStarted('s-1', 'boot', 0);
  const baseline = env.writes.length;
  markTurnForRetry('s-1', '');
  markTurnForRetry('', 'x');
  assert.equal(env.writes.length, baseline);

  markTurnForRetry('s-1', 'r-3');
  markTurnForRetry('s-1', 'r-1');
  markTurnForRetry('s-1', 'r-2');
  markTurnForRetry('s-1', 'r-1');
  markTurnForRetry('s-1', 99);
  const cursor = deliveryCursors.get('s-1');
  assert.deepEqual([...cursor.retryTurns], ['r-3', 'r-1', 'r-2', '99']);

  for (let index = 1; index <= 25; index += 1) markTurnForRetry('s-1', `bulk-${index}`);
  const expected = Array.from({ length: 20 }, (_, index) => `bulk-${index + 6}`);
  assert.equal(cursor.retryTurns.size, 20);
  assert.deepEqual([...cursor.retryTurns], expected);
  assert.deepEqual(env.saved().sessions['s-1'].retryTurns, expected);

  markTurnForRetry('s-1', 'bulk-26');
  assert.equal(cursor.retryTurns.size, 20);
  assert.equal(cursor.retryTurns.has('bulk-6'), false);
  assert.equal(cursor.retryTurns.has('bulk-26'), true);

  const reloaded = env.reload();
  const restored = reloaded.cursors.deliveryCursors.get('s-1');
  assert.deepEqual([...restored.retryTurns], [...cursor.retryTurns]);
  reloaded.cursors.markTurnForRetry('s-1', 'after-reload');
  assert.equal(restored.retryTurns.size, 20);
  assert.equal(restored.retryTurns.has('after-reload'), true);
  assert.equal(restored.retryTurns.has('bulk-7'), false);
});

test('会话退出时释放暂存快照，包括尚未建立游标的会话', () => {
  const env = createMemoryCursors({ activeSessions: ['s-1', 's-2'] });
  const { pendingDeliveryReplays, forgetDeliveryCursor, markTurnStarted } = env.cursors;
  markTurnStarted('s-2', 't-1', 1);
  pendingDeliveryReplays.set('s-1', [{}]);
  pendingDeliveryReplays.set('s-2', [{}]);
  const before = env.writes.length;
  forgetDeliveryCursor('s-1');
  assert.deepEqual([...pendingDeliveryReplays.keys()], ['s-2']);
  assert.equal(env.writes.length, before);
  forgetDeliveryCursor('s-2');
  assert.equal(pendingDeliveryReplays.size, 0);
});

test('forgetDeliveryCursor：删除内存游标并落盘，空会话或不存在时不写盘', () => {
  const env = createMemoryCursors({ activeSessions: ['s-1', 's-2'] });
  const { forgetDeliveryCursor, markTurnDelivered, markTurnStarted, deliveryCursors } = env.cursors;
  forgetDeliveryCursor('missing');
  assert.equal(env.writes.length, 0);
  markTurnDelivered('s-1', 't-1', 1);
  markTurnStarted('s-2', 't-2', 2);
  const before = env.writes.length;
  forgetDeliveryCursor('');
  assert.equal(env.writes.length, before);
  forgetDeliveryCursor('s-1');
  assert.equal(env.writes.length, before + 1);
  assert.equal(deliveryCursors.has('s-1'), false);
  assert.equal(deliveryCursors.has('s-2'), true);
  assert.deepEqual(env.saved(), { version: 1, sessions: { 's-2': { inflightTurn: 't-2', inflightSeq: 2 } } });
  forgetDeliveryCursor('s-1');
  assert.equal(env.writes.length, before + 1);
  forgetDeliveryCursor('s-2');
  assert.equal(deliveryCursors.size, 0);
  assert.deepEqual(env.saved(), { version: 1, sessions: {} });
});

test('保存时过滤退役会话与空游标，写盘失败只记日志且后续仍可继续写盘', () => {
  const disk = JSON.stringify({ version: 1, sessions: {
    retired: { deliveredTurn: 'retired-1', deliveredSeq: 5 },
  } });
  const env = createMemoryCursors({ disk, activeSessions: ['alive'] });
  env.cursors.markTurnDelivered('retired', 'retired-2', 6);
  assert.equal(env.writes.length, 1);
  assert.deepEqual(env.saved(), { version: 1, sessions: {} });
  assert.equal(env.cursors.deliveryCursors.get('retired').deliveredTurn, 'retired-2');

  env.cursors.markTurnStarted('alive', 'a-1', 1);
  assert.deepEqual(env.saved(), { version: 1, sessions: { alive: { inflightTurn: 'a-1', inflightSeq: 1 } } });

  env.cursors.deliveryCursors.set('alive-empty', { deliveredTurn: '', deliveredSeq: -1, inflightTurn: '', inflightSeq: -1 });
  env.cursors.saveDeliveryCursors();
  assert.deepEqual(Object.keys(env.saved().sessions), ['alive']);

  assert.equal(env.logs.length, 0);
  const beforeWrites = env.writes.length;
  const beforeDisk = env.disk;
  env.failWrite = new Error('EACCES synthetic');
  assert.doesNotThrow(() => env.cursors.markTurnDelivered('alive', 'a-1', 1));
  assert.equal(env.writes.length, beforeWrites);
  assert.equal(env.disk, beforeDisk);
  assert.equal(env.logs.length, 1);
  assert.match(env.logs[0], /交付游标写入失败/);
  assert.match(env.logs[0], /EACCES synthetic/);
  assert.equal(env.cursors.deliveryCursors.get('alive').deliveredTurn, 'a-1');
  assert.equal(env.cursors.deliveryCursors.get('alive').deliveredSeq, 1);

  assert.equal(env.cursors.saveDeliveryCursors(), false);
  env.failWrite = null;
  assert.equal(env.cursors.saveDeliveryCursors(), true);
  assert.deepEqual(env.saved(), { version: 1, sessions: { alive: { deliveredTurn: 'a-1', deliveredSeq: 1 } } });
  assert.equal(env.writes.length, beforeWrites + 1);
});

test('runWithDeliveryLock：同会话串行、异常后继续、跨会话不互相阻塞并清理锁', async () => {
  const env = createMemoryCursors({ activeSessions: ['s-1', 's-2'] });
  const { runWithDeliveryLock, deliveryLocks } = env.cursors;
  const events = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const p1 = runWithDeliveryLock('s-1', async () => {
    events.push('s1-1-start');
    await firstGate;
    events.push('s1-1-end');
    return 'one';
  });
  const p2 = runWithDeliveryLock('s-1', async () => {
    events.push('s1-2-start');
    return 'two';
  });
  const p3 = runWithDeliveryLock('s-1', () => {
    events.push('s1-3-start');
    throw new Error('synthetic-boom');
  });
  const p3Rejected = assert.rejects(p3, /synthetic-boom/);

  const other = await runWithDeliveryLock('s-2', async () => {
    events.push('s2-start');
    return 'other';
  });
  assert.equal(other, 'other');
  await tick();
  assert.deepEqual(events, ['s1-1-start', 's2-start']);
  assert.equal(deliveryLocks.has('s-1'), true);
  assert.equal(deliveryLocks.has('s-2'), false);

  releaseFirst();
  assert.equal(await p1, 'one');
  assert.equal(await p2, 'two');
  await p3Rejected;
  assert.deepEqual(events, ['s1-1-start', 's2-start', 's1-1-end', 's1-2-start', 's1-3-start']);

  const after = await runWithDeliveryLock('s-1', () => {
    events.push('s1-4-start');
    return 'four';
  });
  assert.equal(after, 'four');
  assert.equal(events.at(-1), 's1-4-start');
  await tick();
  assert.equal(deliveryLocks.has('s-1'), false);
  assert.equal(deliveryLocks.size, 0);
});
