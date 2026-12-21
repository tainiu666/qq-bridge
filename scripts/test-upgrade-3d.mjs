// 纯离线行为回归：只用 Node 内置模块与 src/session-creation.js，
// 不读取真实配置/状态，不联网，不启动服务；所有任务均为合成假任务。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionCreation } from '../src/session-creation.js';
import { runInNewContext } from 'node:vm';

test('会话创建支持独立 VM 的 Map，并拒绝普通对象', () => {
  const promises = runInNewContext('new Map()');
  assert.equal(createSessionCreation({ promises }).promises, promises);
  assert.throws(() => createSessionCreation({ promises: {} }), TypeError);
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('同槽同代并发只创建一次并复用同一个 promise', async () => {
  const c = createSessionCreation();
  const gate = deferred();
  let createCalls = 0;
  let committed = null;
  let state = null;
  const opts = {
    slot: 'group:1', epoch: 1, policy: 'p1',
    existing: () => state,
    create: async () => { createCalls++; await gate.promise; return 's1'; },
    commit: async (id) => { committed = id; state = id; return id; },
  };
  const a = c.ensure(opts);
  const b = c.ensure(opts);
  assert.equal(createCalls, 1, '并发调用必须合并');
  gate.resolve();
  assert.deepEqual(await Promise.all([a, b]), ['s1', 's1']);
  assert.equal(committed, 's1');
  assert.equal(createCalls, 1);
  assert.equal(c.promises.size, 0, '完成后必须清理在途条目');
});

test('旧代任务不阻塞新代、不覆盖新代，也不删除新代 promise', async () => {
  const c = createSessionCreation();
  const oldGate = deferred();
  const newGate = deferred();
  let epoch = 1;
  let state = null;
  const discarded = [];
  let newCreateCalls = 0;
  const commits = [];
  const oldPromise = c.ensure({
    slot: 'group:2', epoch: 1, policy: 'p',
    isCurrent: () => epoch === 1,
    existing: () => state,
    create: async () => { await oldGate.promise; return 'old'; },
    commit: async (id) => { commits.push(id); state = id; return id; },
    discard: async (id) => { discarded.push(id); },
  }).then((value) => ({ value }), (error) => ({ error }));

  epoch = 2;
  c.clear(); // 模拟 reset 处的 sessionPromises 清理
  const opts = {
    slot: 'group:2', epoch: 2, policy: 'p',
    isCurrent: () => epoch === 2,
    existing: () => state,
    create: async () => { newCreateCalls++; await newGate.promise; return 'new'; },
    commit: async (id) => { commits.push(id); state = id; return id; },
    discard: async (id) => { discarded.push(id); },
  };
  const fresh = c.ensure(opts);
  const freshAgain = c.ensure(opts);
  assert.equal(newCreateCalls, 1, '新代自身仍按同代合并');

  oldGate.resolve();
  const oldResult = await oldPromise;
  assert.match(String(oldResult.error?.message), /重置/);
  assert.deepEqual(discarded, ['old'], '旧代创建出的会话必须被丢弃');
  assert.deepEqual(commits, [], '旧代不能提交状态');
  assert.equal(state, null, '旧会话不能复活');
  assert.ok(c.pending('group:2', 2, 'p'), '旧代收尾不能清掉新代 promise');

  const freshThird = c.ensure(opts);
  assert.equal(newCreateCalls, 1, '新代在途 promise 仍可复用');
  newGate.resolve();
  assert.deepEqual(await Promise.all([fresh, freshAgain, freshThird]), ['new', 'new', 'new']);
  assert.deepEqual(commits, ['new']);
  assert.equal(state, 'new');
  assert.equal(c.promises.size, 0);
});

test('await 后已有当前上下文时丢弃本次新建并复用已有会话', async () => {
  const c = createSessionCreation();
  let existingId = null;
  const discarded = [];
  let commitCalls = 0;
  const id = await c.ensure({
    slot: 'group:3', epoch: 1, policy: 'p',
    existing: () => existingId,
    create: async () => {
      existingId = 'winner'; // 模拟创建 await 期间另一任务已写入当前上下文
      return 'fresh';
    },
    commit: async (value) => { commitCalls++; return value; },
    discard: async (value) => { discarded.push(value); },
  });
  assert.equal(id, 'winner');
  assert.deepEqual(discarded, ['fresh']);
  assert.equal(commitCalls, 0, '已有上下文时不得覆盖提交');
  assert.equal(c.promises.size, 0);
});

test('commit 的 await 期间过期时丢弃并拒绝', async () => {
  const c = createSessionCreation();
  const gate = deferred();
  let epoch = 1;
  let state = null;
  const discarded = [];
  const pending = c.ensure({
    slot: 'group:4', epoch: 1, policy: 'p',
    isCurrent: () => epoch === 1,
    existing: () => state,
    create: async () => 's4',
    commit: async (id) => { await gate.promise; state = id; return id; },
    discard: async (id) => { discarded.push(id); },
  });
  await Promise.resolve();
  epoch = 2;
  gate.resolve();
  await assert.rejects(pending, /重置/);
  assert.deepEqual(discarded, ['s4']);
  assert.equal(c.promises.size, 0);
});

test('失败后清理在途条目，下一次调用可以恢复创建', async () => {
  const c = createSessionCreation();
  let fail = true;
  let createCalls = 0;
  let state = null;
  const opts = {
    slot: 'group:5', epoch: 1, policy: 'p',
    existing: () => state,
    create: async () => {
      createCalls++;
      if (fail) throw new Error('fixture create failed');
      return 'recovered';
    },
    commit: async (id) => { state = id; return id; },
  };
  const a = c.ensure(opts);
  const b = c.ensure(opts);
  await assert.rejects(a, /fixture create failed/);
  await assert.rejects(b, /fixture create failed/);
  assert.equal(createCalls, 1, '并发失败也共用同一次创建');
  assert.equal(c.promises.size, 0, '失败后必须释放槽位');

  fail = false;
  assert.equal(await c.ensure(opts), 'recovered');
  assert.equal(createCalls, 2);
  assert.equal(c.promises.size, 0);
});

test('权限校验在创建前后都生效，过期创建不得提交', async () => {
  const c = createSessionCreation();
  let allowed = false;
  let createCalls = 0;
  await assert.rejects(c.ensure({
    slot: 'group:6', epoch: 1, policy: 'p',
    isAllowed: () => allowed,
    create: async () => { createCalls++; return 'never'; },
    allowedError: () => new Error('当前模式不允许会话 group:6'),
  }), /当前模式不允许会话/);
  assert.equal(createCalls, 0);

  allowed = true;
  const gate = deferred();
  const discarded = [];
  let commitCalls = 0;
  const pending = c.ensure({
    slot: 'group:6', epoch: 1, policy: 'p',
    isAllowed: () => allowed,
    create: async () => { createCalls++; await gate.promise; return 'late'; },
    commit: async (id) => { commitCalls++; return id; },
    discard: async (id) => { discarded.push(id); },
    discardError: () => new Error('会话创建期间已重置，丢弃新会话'),
  });
  allowed = false;
  gate.resolve();
  await assert.rejects(pending, /丢弃新会话/);
  assert.equal(createCalls, 1);
  assert.equal(commitCalls, 0);
  assert.deepEqual(discarded, ['late']);
  assert.equal(c.promises.size, 0);
});

test('丢弃新建会话后复核通过才复用已有上下文', async () => {
  const c = createSessionCreation();
  const discardGate = deferred();
  const discardEntered = deferred();
  let existingId = null;
  let commitCalls = 0;
  const discarded = [];
  const pending = c.ensure({
    slot: 'group:7', epoch: 1, policy: 'p',
    existing: () => existingId,
    create: async () => { existingId = 'winner'; return 'fresh'; },
    commit: async (id) => { commitCalls++; return id; },
    discard: async (id) => { discarded.push(id); discardEntered.resolve(); await discardGate.promise; },
  });
  await discardEntered.promise;
  discardGate.resolve();
  assert.equal(await pending, 'winner');
  assert.deepEqual(discarded, ['fresh']);
  assert.equal(commitCalls, 0);
  assert.equal(c.promises.size, 0);
});

test('丢弃新建会话的 await 期间过期或上下文消失时不得返回旧结果', async () => {
  const c = createSessionCreation();
  const discardGate = deferred();
  const discardEntered = deferred();
  let existingId = null;
  let epoch = 1;
  const discarded = [];
  const pending = c.ensure({
    slot: 'group:8', epoch: 1, policy: 'p',
    isCurrent: () => epoch === 1,
    existing: () => existingId,
    create: async () => { existingId = 'winner'; return 'fresh'; },
    commit: async (id) => id,
    discard: async (id) => { discarded.push(id); discardEntered.resolve(); await discardGate.promise; },
  });
  await discardEntered.promise;
  epoch = 2;
  existingId = null;
  discardGate.resolve();
  await assert.rejects(pending, /重置/);
  assert.deepEqual(discarded, ['fresh']);
  assert.equal(c.promises.size, 0);
});

test('commit 后当前上下文被清空时不能返回旧 id', async () => {
  const c = createSessionCreation();
  const commitGate = deferred();
  const commitEntered = deferred();
  let state = null;
  const discarded = [];
  const pending = c.ensure({
    slot: 'group:9', epoch: 1, policy: 'p',
    existing: () => state,
    create: async () => 's9',
    commit: async (id) => { state = id; commitEntered.resolve(); await commitGate.promise; return id; },
    discard: async (id) => { discarded.push(id); },
  });
  await commitEntered.promise;
  state = null;
  commitGate.resolve();
  await assert.rejects(pending, /重置/);
  assert.deepEqual(discarded, ['s9']);
  assert.equal(c.promises.size, 0);
});
