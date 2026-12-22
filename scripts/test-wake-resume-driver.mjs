// 离线桩测试：resumePendingWake 的重启恢复行为（不访问真实配置、服务或 QQ）。
import assert from 'node:assert/strict';
import { resumePendingWake, WAKE_RECOVERY_BACKOFF_MS, WAKE_RECOVERY_REASONS } from '../src/wake-resume.js';

const SEND = "sendWakePromptV2";
const REASON_SET = new Set(WAKE_RECOVERY_REASONS);
const tests = [];

function test(name, fn) { tests.push({ name, fn }); }

function isValid(item) {
  return Boolean(item) && typeof item === 'object'
    && REASON_SET.has(item.reason)
    && Number.isSafeInteger(item.seq) && item.seq > 0
    && typeof item.owner === 'boolean'
    && typeof item.due === 'number' && Number.isFinite(item.due);
}

// 真实 plan 语义的桩：过滤失效项；keep 为保留下来的条目；next 为最早到期的到期项（每轮只派一个）。
function makePlan(st, now) {
  const keep = (Array.isArray(st.restartWakes) ? st.restartWakes : []).filter(isValid);
  let next = null;
  for (const item of keep) {
    if (item.due <= now && (!next || item.due < next.due)) next = item;
  }
  return { keep, next };
}

function makeDeps(overrides = {}) {
  const calls = [];
  const saved = [];
  const logs = [];
  const busyScopes = [];
  const planCalls = [];
  const deps = {
    planWakeRecovery: (st, now) => { planCalls.push({ st, now }); return makePlan(st, now); },
    saveSocialV2State: (key, st) => { saved.push({ key, list: st.restartWakes.slice() }); },
    isConversationBusyV2: (key, st, scope) => { busyScopes.push(scope); return false; },
    [SEND]: (key, reason, opts) => { calls.push({ key, reason, opts }); return 'delivered'; },
    log: (...args) => { logs.push(args.join(' ')); },
    now: () => 1000,
    ...overrides,
  };
  return { deps, calls, saved, logs, busyScopes, planCalls };
}

async function flush(n = 10) {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('空/无效状态直接返回 false，不调用 plan', () => {
  const { deps, calls, planCalls } = makeDeps();
  assert.equal(resumePendingWake('g1', null, deps), false);
  assert.equal(resumePendingWake('g1', {}, deps), false);
  assert.equal(planCalls.length, 1);
  assert.equal(calls.length, 0);
});

test('plan 入参只有 (st, now)，不传 key', () => {
  const seen = [];
  const { deps } = makeDeps({
    planWakeRecovery: (...args) => { seen.push(args); return { keep: [], next: null }; },
  });
  const st = { restartWakes: [] };
  assert.equal(resumePendingWake('g1', st, deps), false);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].length, 2);
  assert.equal(seen[0][0], st);
  assert.equal(seen[0][1], 1000);
});

test('同步剔除失效项、next 未命中：只保存 keep 并返回 false，不发送', () => {
  const { deps, calls, saved } = makeDeps();
  const st = {
    restartWakes: [
      { reason: 'bogusReason', seq: 1, owner: false, due: 100 },
      { reason: 'atMention', seq: 0, owner: true, due: 100 },
      { reason: 'private', seq: 1.5, owner: false, due: 100 },
      { reason: 'poke', seq: 2, owner: 'yes', due: 100 },
      { reason: 'keyword', seq: 3, owner: true, due: 'soon' },
      null,
      { reason: 'anyMessage', seq: 4, owner: false, due: 5000 },
      { reason: 'bootstrap', seq: 5, owner: true, due: 1500 },
    ],
  };
  assert.equal(resumePendingWake('g1', st, deps), true);
  assert.equal(calls.length, 0);
  assert.equal(st.restartWakes.length, 2);
  assert.deepEqual(st.restartWakes.map((x) => x.reason), ['anyMessage', 'bootstrap']);
  assert.equal(saved.length, 1);
});

test('到期项异步投递：参数正确，delivered 后按 seq 移除', async () => {
  const { deps, calls, saved } = makeDeps();
  const st = { restartWakes: [
    { reason: 'atMention', seq: 11, owner: true, due: 900 },
    { reason: 'anyMessage', seq: 12, owner: false, due: 1000 },
    { reason: 'keyword', seq: 13, owner: false, due: 5000 },
  ] };
  assert.equal(resumePendingWake('g1', st, deps), true);
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].key, 'g1');
  assert.equal(calls[0].reason, 'atMention@seq11');
  assert.deepEqual(calls[0].opts, { forcedOwner: true, seq: 11, requireDelivery: true });
  assert.deepEqual(st.restartWakes.map((x) => x.seq), [12, 13]);
  assert.equal(saved.length, 1);
});

test('每轮只派一个 next：同轮多条到期也只发一条', async () => {
  const { deps, calls } = makeDeps();
  const st = { restartWakes: [
    { reason: 'private', seq: 1, owner: false, due: 500 },
    { reason: 'poke', seq: 2, owner: true, due: 600 },
  ] };
  assert.equal(resumePendingWake('g1', st, deps), true);
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.seq, 1);
  assert.deepEqual(st.restartWakes.map((x) => x.seq), [2]);
});

test('非 delivered 状态全部退避 60 秒并保留条目', async () => {
  for (const status of ['failed', 'skipped', 'queued', undefined, null]) {
    const { deps, saved } = makeDeps({ [SEND]: () => status });
    const st = { restartWakes: [{ reason: 'atMention', seq: 7, owner: true, due: 500 }] };
    assert.equal(resumePendingWake('g1', st, deps), true);
    await flush();
    assert.equal(st.restartWakes.length, 1);
    assert.equal(st.restartWakes[0].due, 1000 + WAKE_RECOVERY_BACKOFF_MS);
    assert.equal(saved.length, 1);
  }
});

test('同步异常/异步拒绝也退避 60 秒，不抛出', async () => {
  const throwing = makeDeps({ [SEND]: () => { throw new Error('sync boom'); } });
  const st1 = { restartWakes: [{ reason: 'private', seq: 8, owner: false, due: 500 }] };
  assert.equal(resumePendingWake('g1', st1, throwing.deps), true);
  await flush();
  assert.equal(st1.restartWakes[0].due, 1000 + WAKE_RECOVERY_BACKOFF_MS);

  const rejecting = makeDeps({ [SEND]: () => Promise.reject(new Error('async boom')) });
  const st2 = { restartWakes: [{ reason: 'poke', seq: 9, owner: true, due: 500 }] };
  assert.equal(resumePendingWake('g1', st2, rejecting.deps), true);
  await flush();
  assert.equal(st2.restartWakes[0].due, 1000 + WAKE_RECOVERY_BACKOFF_MS);
  assert.equal(rejecting.logs.length, 2);
});

test('退避到期后可再次投递并成功移除', async () => {
  let now = 1000;
  let status = 'failed';
  const calls = [];
  const { deps } = makeDeps({ now: () => now, [SEND]: (...args) => { calls.push(args); return status; } });
  const st = { restartWakes: [{ reason: 'anyMessage', seq: 3, owner: false, due: 500 }] };
  assert.equal(resumePendingWake('g1', st, deps), true);
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(st.restartWakes.length, 1);

  now = 1000 + WAKE_RECOVERY_BACKOFF_MS - 1;
  assert.equal(resumePendingWake('g1', st, deps), true);
  await flush();
  assert.equal(calls.length, 1);

  now = 1000 + WAKE_RECOVERY_BACKOFF_MS;
  status = 'delivered';
  assert.equal(resumePendingWake('g1', st, deps), true);
  await flush();
  assert.equal(calls.length, 2);
  assert.equal(st.restartWakes.length, 0);
  assert.equal(resumePendingWake('g1', st, deps), false);
});

test('正常调度并发守卫：pendingWakeTimer / rateLimitRetries / pendingWakeReasons', async () => {
  for (const extra of [
    { pendingWakeTimer: setTimeout(() => {}, 0) },
    { rateLimitRetries: new Map([['g1', 1]]) },
    { pendingWakeReasons: ['anyMessage'] },
  ]) {
    const { deps, calls } = makeDeps();
    const st = { restartWakes: [{ reason: 'atMention', seq: 5, owner: true, due: 100 }], ...extra };
    assert.equal(resumePendingWake('g1', st, deps), true);
    await flush();
    assert.equal(calls.length, 0);
    if (extra.pendingWakeTimer) clearTimeout(extra.pendingWakeTimer);
  }
});

test('busy 按 owner ? owner : guest 检查；忙的保留不发送', async () => {
  const ownerSt = { restartWakes: [{ reason: 'atMention', seq: 21, owner: true, due: 100 }] };
  const ownerDeps = makeDeps({ isConversationBusyV2: (k, s, scope) => { ownerDeps.busyScopes.push(scope); return scope === 'owner'; } });
  assert.equal(resumePendingWake('g1', ownerSt, ownerDeps.deps), true);
  await flush();
  assert.deepEqual(ownerDeps.busyScopes, ['owner']);
  assert.equal(ownerDeps.calls.length, 0);
  assert.equal(ownerSt.restartWakes.length, 1);

  const guestSt = { restartWakes: [{ reason: 'private', seq: 22, owner: false, due: 100 }] };
  const guestDeps = makeDeps({ isConversationBusyV2: (k, s, scope) => { guestDeps.busyScopes.push(scope); return scope === 'owner'; } });
  assert.equal(resumePendingWake('g2', guestSt, guestDeps.deps), true);
  await flush();
  assert.deepEqual(guestDeps.busyScopes, ['guest']);
  assert.equal(guestDeps.calls.length, 1);
  assert.equal(guestSt.restartWakes.length, 0);
});

test('WeakSet 并发保护：先判 WeakSet 再 plan，投递未结算前不重复 plan/发送', async () => {
  const d = deferred();
  const { deps, calls, planCalls } = makeDeps({ [SEND]: (...args) => { calls.push(args); return d.promise; } });
  const st = { restartWakes: [{ reason: 'atMention', seq: 31, owner: true, due: 100 }] };
  assert.equal(resumePendingWake('g1', st, deps), true);
  assert.equal(planCalls.length, 1);
  assert.equal(resumePendingWake('g1', st, deps), true);
  assert.equal(planCalls.length, 1);
  assert.equal(calls.length, 1);
  d.resolve('delivered');
  await flush();
  assert.equal(st.restartWakes.length, 0);
  assert.equal(resumePendingWake('g1', st, deps), false);
  assert.equal(planCalls.length, 2);
});

test('plan 异常/无 next：不发送', async () => {
  const crash = makeDeps({ planWakeRecovery: () => { throw new Error('plan boom'); } });
  const st = { restartWakes: [{ reason: 'atMention', seq: 41, owner: true, due: 100 }] };
  assert.equal(resumePendingWake('g1', st, crash.deps), true);
  await flush();
  assert.equal(crash.calls.length, 0);
  assert.equal(crash.saved.length, 0);
  assert.equal(st.restartWakes.length, 1);

  const none = makeDeps({ planWakeRecovery: () => ({ keep: st.restartWakes, next: null }) });
  assert.equal(resumePendingWake('g1', st, none.deps), true);
  await flush();
  assert.equal(none.calls.length, 0);

  const bad = makeDeps({ planWakeRecovery: () => ({ keep: [], next: { reason: 'nope', seq: 1, owner: true, due: 1 } }) });
  assert.equal(resumePendingWake('g1', st, bad.deps), false);
  await flush();
  assert.equal(bad.calls.length, 0);
  assert.equal(st.restartWakes.length, 0);
});

test('回执未知时只更新仍存在的同 seq 项，不把已移除的认领项加回来', async () => {
  const d = deferred();
  const { deps, saved } = makeDeps({ [SEND]: () => d.promise });
  const claimed = { reason: 'atMention', seq: 51, owner: true, due: 100 };
  const other = { reason: 'keyword', seq: 52, owner: false, due: 5000 };
  const st = { restartWakes: [claimed, other] };
  assert.equal(resumePendingWake('g1', st, deps), true);
  // 主会话提交前移除已认领项
  st.restartWakes.splice(0, 1);
  d.resolve('failed');
  await flush();
  assert.deepEqual(st.restartWakes.map((x) => x.seq), [52]);
  assert.equal(saved.length, 0);

  const d2 = deferred();
  const deps2 = makeDeps({ [SEND]: () => d2.promise });
  const item = { reason: 'poke', seq: 53, owner: false, due: 100 };
  const st2 = { restartWakes: [item] };
  assert.equal(resumePendingWake('g2', st2, deps2.deps), true);
  d2.resolve('failed');
  await flush();
  assert.equal(st2.restartWakes.length, 1);
  assert.equal(st2.restartWakes[0], item);
  assert.equal(item.due, 1000 + WAKE_RECOVERY_BACKOFF_MS);
  assert.equal(deps2.saved.length, 1);
});

test('缺少投递入口时不崩、条目保留', async () => {
  const { deps, planCalls } = makeDeps();
  delete deps[SEND];
  const st = { restartWakes: [{ reason: 'keyword', seq: 61, owner: true, due: 100 }] };
  assert.equal(resumePendingWake('g1', st, deps), true);
  await flush();
  assert.equal(planCalls.length, 1);
  assert.equal(st.restartWakes.length, 1);
});

test('不直接发 QQ：只访问约定 deps 键', async () => {
  const allowed = new Set(['planWakeRecovery', 'saveSocialV2State', 'isConversationBusyV2', SEND, 'log', 'now']);
  const touched = new Set();
  const base = makeDeps();
  const proxied = new Proxy(base.deps, {
    get(target, prop, receiver) {
      if (typeof prop === 'string') touched.add(prop);
      return Reflect.get(target, prop, receiver);
    },
  });
  const st = { restartWakes: [{ reason: 'keyword', seq: 61, owner: true, due: 100 }] };
  assert.equal(resumePendingWake('g1', st, proxied), true);
  await flush();
  for (const key of touched) assert.ok(allowed.has(key), `访问了未约定的 deps 键: ${key}`);
  assert.equal(st.restartWakes.length, 0);
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`not ok - ${name}`);
    console.error(error?.stack ?? error);
  }
}
if (failed) {
  console.error(`\n${failed}/${tests.length} 个用例失败`);
  process.exit(1);
}
console.log(`\n全部 ${tests.length} 个用例通过`);
