// 合成测试：验证 editMember 的纯函数行为，全部离线、不触碰真实服务状态。
import assert from 'node:assert/strict';
import { editMember } from '../src/console/emotion-members.js';
import { BOND_BASELINE, BOND_KEYS } from '../src/emotion/bonds.js';

const NOW = 1700000000000;
const OLD = NOW - 86400000;
const KEY = 'group:1::10001';
const UID = '10001';

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed += 1; } catch (e) { failures.push({ name, error: e.message }); }
}

function memories() {
  return [
    { type: 'conflict', summary: '吵过架', at: NOW - 1000, messageId: 'm1', resolved: false, importance: 0.8 },
    { type: 'gratitude', summary: '道过谢', at: NOW - 2000, messageId: 'm2', resolved: true, importance: 0.5 },
    { type: 'conflict', summary: '旧冲突', at: NOW - 1500, messageId: 'm3', resolved: true, importance: 0.6 }
  ];
}

function baselineBond() {
  const b = {};
  for (const k of BOND_KEYS) b[k] = BOND_BASELINE[k];
  b.updatedAt = NOW;
  b.memories = [{ type: 'conflict', summary: '翻篇', at: NOW - 1000, messageId: 'r1', resolved: true, importance: 0.5 }];
  return b;
}

function member(overrides = {}) {
  return {
    convKey: 'group:1', userId: UID, name: '阿明',
    affinity: 30, score: 4, scoreAt: OLD,
    strikes: [{ at: OLD, weight: 2, text: '旧账', hits: [], via: 'name' }],
    firstAt: NOW - 10 * 86400000, lastAt: OLD,
    gainDay: '2023-11-14', gainToday: 3, events: 7,
    concern: { at: OLD, directed: true, empathy: 'sad', messageId: 'c1' },
    bond: {
      trust: 50, familiarity: 40, intimacy: 20, respect: 60, comfort: 55, disappointment: 10,
      updatedAt: NOW,
      memories: memories()
    },
    ...overrides
  };
}

function storeOf(entry) {
  return { version: 3, convs: {}, users: { [KEY]: entry } };
}

function assertFailNoWrite(store, patch, status, userId = UID) {
  const snap = structuredClone(store);
  const res = editMember(store, KEY, userId, patch, null, NOW);
  assert.equal(res.ok, false);
  assert.equal(typeof res.error, 'string');
  if (status !== undefined) assert.equal(res.status, status);
  assert.deepEqual(store, snap, '失败路径必须零写入');
  return res;
}

test('edit 好感：局部更新并刷新 lastAt，不动记仇钟', () => {
  const store = storeOf(member());
  const beforeBond = structuredClone(store.users[KEY].bond);
  const res = editMember(store, KEY, UID, { affinity: 80 }, null, NOW);
  assert.equal(res.ok, true);
  assert.equal(res.name, '阿明');
  assert.equal(res.before.affinity, 30);
  assert.equal(res.after.affinity, 80);
  const e = store.users[KEY];
  assert.equal(e.affinity, 80);
  assert.equal(e.lastAt, NOW);
  assert.equal(e.scoreAt, OLD);
  assert.equal(e.score, 4);
  assert.deepEqual(e.bond, beforeBond);
});

test('edit 记仇：更新 score/scoreAt，不动好感钟', () => {
  const store = storeOf(member());
  const res = editMember(store, KEY, UID, { action: 'edit', grudge: 12 }, null, NOW);
  assert.equal(res.ok, true);
  assert.equal(res.after.score, 12);
  const e = store.users[KEY];
  assert.equal(e.score, 12);
  assert.equal(e.scoreAt, NOW);
  assert.equal(e.lastAt, OLD);
  assert.equal(e.affinity, 30);
});

test('edit bond：只改给定维度，其余保留，updatedAt 刷新，记忆保留', () => {
  const store = storeOf(member());
  const res = editMember(store, KEY, UID, { bond: { trust: 90, intimacy: 5 } }, null, NOW);
  assert.equal(res.ok, true);
  const b = store.users[KEY].bond;
  assert.equal(b.trust, 90);
  assert.equal(b.intimacy, 5);
  assert.equal(b.familiarity, 40);
  assert.equal(b.respect, 60);
  assert.equal(b.comfort, 55);
  assert.equal(b.disappointment, 10);
  assert.equal(b.updatedAt, NOW);
  assert.equal(b.memories.length, 3);
  assert.equal(store.users[KEY].lastAt, OLD);
  assert.equal(store.users[KEY].scoreAt, OLD);
});

test('显式记仇置零：冲突全部标记已解决，其他维度与时钟不变', () => {
  const store = storeOf(member());
  const t = NOW + 5000;
  const res = editMember(store, KEY, UID, { grudge: 0 }, null, t);
  assert.equal(res.ok, true);
  const e = store.users[KEY];
  assert.equal(e.score, 0);
  assert.equal(e.scoreAt, t);
  assert.equal(e.affinity, 30);
  assert.equal(e.lastAt, OLD);
  assert.equal(e.bond.trust, 50);
  assert.equal(e.bond.updatedAt, NOW);
  assert.equal(e.bond.memories.length, 3);
  assert.equal(e.bond.memories.filter((m) => m.type === 'conflict').every((m) => m.resolved === true), true);
  assert.equal(e.bond.memories.find((m) => m.messageId === 'm2').type, 'gratitude');
});

test('仅改 bond 时好感与记仇的衰减钟都不动', () => {
  const store = storeOf(member());
  const res = editMember(store, KEY, UID, { bond: { trust: 70 } }, null, NOW);
  assert.equal(res.ok, true);
  assert.equal(store.users[KEY].lastAt, OLD);
  assert.equal(store.users[KEY].scoreAt, OLD);
  assert.equal(store.users[KEY].affinity, 30);
  assert.equal(store.users[KEY].score, 4);
});

test('非法值/未知字段/空操作一律拒绝且零写入', () => {
  const cases = [
    [{}, 409],
    [{ action: 'edit' }, 409],
    [{ affinity: 101 }, 400],
    [{ affinity: -101 }, 400],
    [{ affinity: '80' }, 400],
    [{ affinity: NaN }, 400],
    [{ grudge: -1 }, 400],
    [{ grudge: 51 }, 400],
    [{ grudge: '3' }, 400],
    [{ bond: { trust: 101 } }, 400],
    [{ bond: { trust: -1 } }, 400],
    [{ bond: { trust: 'x' } }, 400],
    [{ bond: { trust: NaN } }, 400],
    [{ bond: { foo: 1 } }, 400],
    [{ bond: { trust: 60, foo: 1 } }, 400],
    [{ bond: {} }, 400],
    [{ bond: null }, 400],
    [{ bond: [] }, 400],
    [{ action: 'nope' }, 400],
    [{ action: 'remove' }, 400],
    [{ action: 'remove', confirmRemove: false }, 400],
    [{ action: 'remove', confirmRemove: 'true' }, 400]
  ];
  for (const [patch, status] of cases) {
    const store = storeOf(member());
    assertFailNoWrite(store, patch, status);
  }
});

test('与当前值相同的编辑按空操作拒绝，且不刷新衰减钟', () => {
  const store = storeOf(member());
  assertFailNoWrite(store, { affinity: 30 }, 409);
  assertFailNoWrite(store, { grudge: 4 }, 409);
  assertFailNoWrite(store, { bond: { trust: 50 } }, 409);
  assert.equal(store.users[KEY].lastAt, OLD);
  assert.equal(store.users[KEY].scoreAt, OLD);
  assert.equal(store.users[KEY].bond.updatedAt, NOW);
});

test('非法入参、成员不存在、身份不匹配均拒绝', () => {
  const store = storeOf(member());
  assert.equal(editMember(null, KEY, UID, { affinity: 1 }, null, NOW).status, 400);
  assert.equal(editMember({}, KEY, UID, { affinity: 1 }, null, NOW).status, 400);
  assert.equal(editMember(store, KEY, UID, null, null, NOW).status, 400);
  assert.equal(editMember(store, KEY, UID, 'x', null, NOW).status, 400);
  assert.equal(editMember(store, '', UID, { affinity: 1 }, null, NOW).status, 400);
  const before = structuredClone(store);
  assert.equal(editMember(store, 'group:1::404', UID, { affinity: 1 }, null, NOW).status, 404);
  assert.equal(editMember(store, KEY, '99999', { affinity: 1 }, null, NOW).status, 404);
  assert.deepEqual(store, before);
});

test('forgive：清记仇、冲突已解决，保留好感与记忆', () => {
  const store = storeOf(member());
  const t = NOW + 1000;
  const res = editMember(store, KEY, UID, { action: 'forgive' }, null, t);
  assert.equal(res.ok, true);
  const e = store.users[KEY];
  assert.equal(e.score, 0);
  assert.equal(e.scoreAt, t);
  assert.equal(e.affinity, 30);
  assert.equal(e.lastAt, OLD);
  assert.equal(e.bond.updatedAt, NOW);
  assert.equal(e.bond.memories.length, 3);
  assert.equal(e.bond.memories.filter((m) => m.type === 'conflict').every((m) => m.resolved === true), true);
  assert.equal(e.bond.memories.find((m) => m.messageId === 'm2').type, 'gratitude');
  assert.equal(e.events, 7);
  assert.equal(e.strikes.length, 1);
});

test('forgive 对已干净的成员按空操作拒绝', () => {
  const clean = member({ score: 0, scoreAt: NOW, bond: baselineBond() });
  const store = storeOf(clean);
  assertFailNoWrite(store, { action: 'forgive' }, 409);
});

test('reset：八维回初始值并解决冲突，保留记忆、互动历史与每日额度', () => {
  const store = storeOf(member());
  const before = store.users[KEY];
  const res = editMember(store, KEY, UID, { action: 'reset' }, null, NOW);
  assert.equal(res.ok, true);
  const e = store.users[KEY];
  assert.equal(e.affinity, 0);
  assert.equal(e.score, 0);
  assert.equal(e.scoreAt, NOW);
  assert.equal(e.lastAt, OLD);
  for (const dim of BOND_KEYS) assert.equal(e.bond[dim], BOND_BASELINE[dim]);
  assert.equal(e.bond.updatedAt, NOW);
  assert.equal(e.bond.memories.length, 3);
  assert.equal(e.bond.memories.filter((m) => m.type === 'conflict').every((m) => m.resolved === true), true);
  assert.equal(e.bond.memories.find((m) => m.messageId === 'm2').type, 'gratitude');
  assert.equal(e.events, before.events);
  assert.equal(e.gainDay, before.gainDay);
  assert.equal(e.gainToday, before.gainToday);
  assert.deepEqual(e.strikes, before.strikes);
  assert.equal(e.firstAt, before.firstAt);
  assert.deepEqual(e.concern, before.concern);
  assert.equal(e.name, before.name);
});

test('reset 对已在初始值的成员按空操作拒绝', () => {
  const initial = member({ affinity: 0, score: 0, scoreAt: OLD, bond: baselineBond() });
  const store = storeOf(initial);
  assertFailNoWrite(store, { action: 'reset' }, 409);
});

test('remove：必须 confirmRemove===true，删除后不可再编辑', () => {
  const store = storeOf(member());
  const res = editMember(store, KEY, UID, { action: 'remove', confirmRemove: true }, null, NOW);
  assert.equal(res.ok, true);
  assert.equal(res.after, null);
  assert.equal(res.name, '阿明');
  assert.equal(res.before.affinity, 30);
  assert.equal(Object.hasOwn(store.users, KEY), false);
  assert.equal(editMember(store, KEY, UID, { affinity: 1 }, null, NOW).status, 404);
});

test('返回的 before/after 是快照，外部改动不影响 store', () => {
  const store = storeOf(member());
  const res = editMember(store, KEY, UID, { affinity: 50 }, null, NOW);
  assert.equal(res.ok, true);
  res.before.affinity = 999;
  res.after.affinity = 999;
  assert.equal(store.users[KEY].affinity, 50);
});

if (failures.length) {
  for (const f of failures) console.error('FAIL ' + f.name + ': ' + f.error);
  console.error(passed + ' passed, ' + failures.length + ' failed');
  process.exitCode = 1;
} else {
  console.log(passed + ' passed, 0 failed');
}
