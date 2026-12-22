import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeRecoveredSessionState, parseSessionStateText } from '../src/session-state-merge.js';

test('合并磁盘旧映射与运行期新映射，运行期同 key 覆盖', () => {
  const runtime = {
    sessions: { 'group:2': 'new2' },
    sessionPolicies: { 'group:2': 'p2n' },
    workspaceEpoch: 3,
    extra: 'rt'
  };
  const disk = {
    sessions: { 'group:1': 'old1', 'group:2': 'old2' },
    sessionPolicies: { 'group:1': 'p1', 'group:2': 'p2' },
    workspaceEpoch: 2,
    extra: 'dk'
  };
  const merged = mergeRecoveredSessionState(runtime, disk);
  assert.deepEqual(merged.sessions, { 'group:1': 'old1', 'group:2': 'new2' });
  assert.deepEqual(merged.sessionPolicies, { 'group:1': 'p1', 'group:2': 'p2n' });
  assert.equal(merged.workspaceEpoch, 3);
  assert.equal(merged.extra, 'rt');
  assert.deepEqual(disk.sessions, { 'group:1': 'old1', 'group:2': 'old2' });
  assert.deepEqual(runtime.sessions, { 'group:2': 'new2' });
});

test('降级期间删除的 key 不会被磁盘旧映射复活', () => {
  const merged = mergeRecoveredSessionState(
    { sessions: {}, sessionPolicies: {} },
    { sessions: { a: '1', b: '2' }, sessionPolicies: { a: 'pa', b: 'pb' } },
    { tombstones: ['a'] }
  );
  assert.deepEqual(merged.sessions, { b: '2' });
  assert.deepEqual(merged.sessionPolicies, { b: 'pb' });
});

test('删除后重建的 key 以运行期新值为准', () => {
  const merged = mergeRecoveredSessionState(
    { sessions: { a: 'new' }, sessionPolicies: { a: 'pnew' } },
    { sessions: { a: 'old' }, sessionPolicies: { a: 'pold' } },
    { tombstones: new Set(['a']) }
  );
  assert.deepEqual(merged.sessions, { a: 'new' });
  assert.deepEqual(merged.sessionPolicies, { a: 'pnew' });
});

test('降级期间整表重置时丢弃磁盘旧映射，只留运行期新建', () => {
  const merged = mergeRecoveredSessionState(
    { sessions: { c: '3' }, sessionPolicies: {} },
    { sessions: { a: '1', b: '2' }, sessionPolicies: { a: 'pa' } },
    { resetAll: true }
  );
  assert.deepEqual(merged.sessions, { c: '3' });
  assert.deepEqual(merged.sessionPolicies, {});
});

test('内存为空时等价采用磁盘快照', () => {
  const disk = { sessions: { a: '1' }, sessionPolicies: { a: 'pa' }, workspaceEpoch: 4 };
  const merged = mergeRecoveredSessionState({ sessions: {}, sessionPolicies: {} }, disk);
  assert.deepEqual(merged.sessions, disk.sessions);
  assert.deepEqual(merged.sessionPolicies, disk.sessionPolicies);
  assert.equal(merged.workspaceEpoch, 4);
});

test('损坏的磁盘快照不抛错，只保留运行期', () => {
  const runtime = { sessions: { a: '1' }, sessionPolicies: {} };
  for (const disk of [null, undefined, { sessions: [] }, { sessions: 'x' }, 'bad']) {
    const merged = mergeRecoveredSessionState(runtime, disk);
    assert.deepEqual(merged.sessions, { a: '1' });
  }
});

test('运行期清理过的策略不会从磁盘回来；工作区代际取较大值', () => {
  const merged = mergeRecoveredSessionState(
    { sessions: {}, sessionPolicies: {}, workspaceEpoch: 5 },
    { sessions: { x: 'old' }, sessionPolicies: { x: 'px' }, workspaceEpoch: 2 },
    { tombstones: new Set(['x']) }
  );
  assert.deepEqual(merged.sessions, {});
  assert.deepEqual(merged.sessionPolicies, {});
  assert.equal(merged.workspaceEpoch, 5);
});

test('启动和只读恢复共用校验，拒绝损坏的表，兼容 BOM 及旧文件', () => {
  for (const raw of ['{','null','{}','{"sessions":[]}','{"sessions":null}','{"sessions":{"a":1}}',
    '{"sessions":{},"sessionPolicies":[]}', '{"sessions":{},"workspaceEpoch":-1}']) {
    assert.equal(parseSessionStateText(raw).ok, false, raw);
  }
  assert.deepEqual(parseSessionStateText('\ufeff{"sessions":{"a":"s"}}').state, {
    sessions: {a:'s'}, sessionPolicies: {}
  });
});

import { createSessionStore } from '../src/session-store.js';

test('session store recovers without resurrecting forgotten or reset sessions', () => {
  for (const reset of [true, false]) {
    let state, disk = '{', writes = 0;
    const store = createSessionStore({
      fs: { readFileSync: () => disk }, STATE_FILE: 'fixture', log() {},
      getState: () => state, setState: next => { state = next; },
      atomicWriteJson(_, value) { writes++; disk = JSON.stringify(value); },
    });
    assert.equal(store.loadState(), false);
    assert.equal(store.writable, false);
    assert.equal(writes, 0);
    if (reset) store.reset();
    else store.forget('a');
    state.sessions.c = 'live';
    disk = JSON.stringify({ sessions: { a: 'deleted', b: 'saved' } });
    assert.ok(store.saveState());
    assert.equal(writes, 1);
    assert.deepEqual(JSON.parse(disk).sessions, reset ? { c: 'live' } : { b: 'saved', c: 'live' });
  }
});
