// 离线行为回归：假探针 + 合成数据，禁止真实配置/状态/外网/服务，禁止真实重启与消息投递。
// 覆盖：探测与决策分离、耗时/失败群数快照、并发 checkOnce 合并、stop 取消旧巡检副作用与重新 start、冷却与开关保留。
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHookWatchdog } from '../src/snowluma-hook-watchdog.js';

const T0 = 1_700_000_000_000;

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function historyResponse(messages) {
  return { ok: true, json: async () => ({ status: 'ok', retcode: 0, data: { messages } }) };
}

function otherMsg(clock) {
  return [{ time: Math.floor(clock / 1000) - 30, sender: { user_id: '123' } }];
}

function flush() { return new Promise((r) => setImmediate(r)); }

function installFakeIntervals() {
  const origSet = globalThis.setInterval;
  const origClear = globalThis.clearInterval;
  const active = new Map();
  let seq = 0;
  globalThis.setInterval = (fn, ms) => { const h = { id: ++seq, fn, ms }; active.set(h.id, h); return h; };
  globalThis.clearInterval = (h) => { if (h && h.id != null) active.delete(h.id); };
  return {
    active,
    tick() { for (const h of Array.from(active.values())) h.fn(); },
    restore() { globalThis.setInterval = origSet; globalThis.clearInterval = origClear; }
  };
}

test('探测与决策分离：多群部分失败只计失败群数，耗时快照不含敏感信息', async () => {
  const S = { clock: T0 };
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ ep: String(url).split('/').pop(), body, method: init.method, auth: init.headers.authorization });
    S.clock += 4;
    if (String(body.group_id) === '111') {
      return historyResponse([
        { time: Math.floor(S.clock / 1000) - 30, sender: { user_id: '999' } },
        { time: Math.floor(S.clock / 1000) - 32, sender: { user_id: '123' } }
      ]);
    }
    if (String(body.group_id) === '222') throw new Error('synthetic probe down');
    return { ok: true, json: async () => ({ status: 'failed', retcode: 100, data: null }) };
  };
  const wd = createHookWatchdog({
    httpUrl: 'http://offline.invalid', accessToken: 'secret-token', fetchImpl,
    getGroupIds: () => [111, 222, 333], getSelfId: () => '999',
    getLastChatAt: () => S.clock - 2000, now: () => S.clock,
    cfg: { activeMs: 300000, graceMs: 120000, consecutiveHits: 2 },
    spawnRestart: async () => { throw new Error('不得真实重启'); },
    log: () => {}, onAlert: () => { throw new Error('不得告警'); }
  });
  const snap = await wd.checkOnce();
  assert.equal(snap.status, 'healthy');
  assert.equal(snap.hits, 0);
  assert.equal(snap.lastFailedGroups, 2);
  assert.equal(snap.lastGroupCount, 3);
  assert.equal(snap.lastCheckDurationMs, 12);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].ep, 'get_group_msg_history');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].auth, 'Bearer secret-token');
  assert.deepEqual(calls.map((c) => c.body.group_id), ['111', '222', '333']);
  assert.equal(calls[0].body.count, 5);
  // 自身消息被过滤，取到的是他人消息（约 32s 前），时钟在探测中推进了 12ms
  assert.equal(snap.lastQqMsgAgoMs, 32012);
  const raw = JSON.stringify(snap);
  for (const secret of ['111', '222', '333', 'secret-token', '123', '999']) {
    assert.ok(!raw.includes(secret), '快照不得包含群号/token/用户号: ' + secret);
  }
});

test('并发 checkOnce 合并为同一轮：不重复计数、不重复重启/告警', async () => {
  const S = { clock: T0, restartCalls: 0, alerts: [], fetchCalls: 0, gate: null };
  const fetchImpl = async () => { S.fetchCalls += 1; const d = deferred(); S.gate = d; return d.promise; };
  const wd = createHookWatchdog({
    httpUrl: 'http://offline.invalid', fetchImpl,
    getGroupIds: () => [111, 222], getLastChatAt: () => S.clock - 600000, getSelfId: () => '999',
    now: () => S.clock, cfg: { consecutiveHits: 2, cooldownMs: 600000, intervalMs: 60000 },
    spawnRestart: async () => { S.restartCalls += 1; },
    log: () => {}, onAlert: (a) => S.alerts.push(a)
  });
  const r1 = wd.checkOnce(), r2 = wd.checkOnce(), r3 = wd.checkOnce();
  assert.equal(r1, r2);
  assert.equal(r1, r3);
  await flush();
  assert.equal(S.fetchCalls, 1);
  S.gate.resolve(historyResponse(otherMsg(S.clock)));
  await flush();
  assert.equal(S.fetchCalls, 2);
  S.gate.resolve(historyResponse(otherMsg(S.clock)));
  const s1 = await r1;
  assert.equal(s1.status, 'suspect');
  assert.equal(s1.hits, 1);
  assert.equal(s1.lastFailedGroups, 0);
  assert.equal(S.restartCalls, 0);
  assert.equal(S.alerts.length, 0);
  // 第二轮并发：4 个调用仍只探测一轮、只触发一次重启与告警
  const q1 = wd.checkOnce(), q2 = wd.checkOnce(), q3 = wd.checkOnce(), q4 = wd.checkOnce();
  assert.equal(q1, q2); assert.equal(q1, q3); assert.equal(q1, q4);
  await flush();
  assert.equal(S.fetchCalls, 3);
  S.gate.resolve(historyResponse(otherMsg(S.clock)));
  await flush();
  assert.equal(S.fetchCalls, 4);
  S.gate.resolve(historyResponse(otherMsg(S.clock)));
  const s2 = await q1;
  assert.equal(S.fetchCalls, 4);
  assert.equal(s2.status, 'restarting');
  assert.equal(s2.hits, 0);
  assert.equal(S.restartCalls, 1);
  assert.equal(S.alerts.length, 1);
  assert.equal(S.alerts[0].action, 'restart');
});

test('并发 checkOnce + autoRestart=false：只记一次计数、只告警一次', async () => {
  const S = { clock: T0, restartCalls: 0, alerts: [], fetchCalls: 0, gate: null };
  const fetchImpl = async () => { S.fetchCalls += 1; const d = deferred(); S.gate = d; return d.promise; };
  const wd = createHookWatchdog({
    httpUrl: 'http://offline.invalid', fetchImpl,
    getGroupIds: () => [111], getLastChatAt: () => S.clock - 600000,
    now: () => S.clock, cfg: { autoRestart: false, consecutiveHits: 1 },
    spawnRestart: async () => { S.restartCalls += 1; },
    log: () => {}, onAlert: (a) => S.alerts.push(a)
  });
  const p = [wd.checkOnce(), wd.checkOnce(), wd.checkOnce()];
  assert.equal(p[0], p[1]); assert.equal(p[0], p[2]);
  await flush();
  S.gate.resolve(historyResponse(otherMsg(S.clock)));
  const snap = await p[0];
  assert.equal(S.fetchCalls, 1);
  assert.equal(S.restartCalls, 0);
  assert.equal(snap.status, 'alert');
  assert.equal(snap.hits, 0);
  assert.equal(S.alerts.length, 1);
  assert.equal(S.alerts[0].action, 'alert');
});

test('stop 取消旧巡检并支持重新 start：旧探测晚到不污染新回合', async () => {
  const timers = installFakeIntervals();
  try {
    const S = { clock: T0, restartCalls: 0, alerts: [], fetchCalls: 0, gates: [], signals: [] };
    const fetchImpl = async (url, init) => {
      S.fetchCalls += 1; S.signals.push(init.signal);
      const d = deferred(); S.gates.push(d); return d.promise;
    };
    const wd = createHookWatchdog({
      httpUrl: 'http://offline.invalid', fetchImpl,
      getGroupIds: () => [111], getLastChatAt: () => S.clock - 600000, getSelfId: () => '',
      now: () => S.clock, cfg: { consecutiveHits: 1, cooldownMs: 600000, intervalMs: 15000 },
      spawnRestart: async () => { S.restartCalls += 1; },
      log: () => {}, onAlert: (a) => S.alerts.push(a)
    });
    wd.start();
    assert.equal(timers.active.size, 1);
    assert.equal([...timers.active.values()][0].ms, 15000);
    timers.tick();
    const pOld = wd.checkOnce();
    await flush();
    assert.equal(S.fetchCalls, 1);
    assert.equal(S.signals[0].aborted, false);
    wd.stop();
    assert.equal(timers.active.size, 0);
    assert.equal(S.signals[0].aborted, true);
    // 重新 start：新回合发起新探测，不加入旧 inFlight
    wd.start();
    assert.equal(timers.active.size, 1);
    timers.tick();
    const pNew = wd.checkOnce();
    assert.notEqual(pNew, pOld);
    await flush();
    assert.equal(S.fetchCalls, 2);
    assert.notEqual(S.signals[1], S.signals[0]);
    assert.equal(S.signals[1].aborted, false);
    // 旧探测晚到触发数据：必须被丢弃，不计数/不告警/不重启/不写指标
    S.gates[0].resolve(historyResponse(otherMsg(S.clock)));
    const oldSnap = await pOld;
    assert.equal(oldSnap.status, 'unknown');
    assert.equal(oldSnap.hits, 0);
    assert.equal(oldSnap.lastCheckDurationMs, null);
    assert.equal(oldSnap.lastFailedGroups, 0);
    assert.equal(S.restartCalls, 0);
    assert.equal(S.alerts.length, 0);
    // 新探测正常生效
    S.gates[1].resolve(historyResponse(otherMsg(S.clock)));
    const newSnap = await pNew;
    assert.equal(newSnap.status, 'restarting');
    assert.equal(newSnap.hits, 0);
    assert.equal(newSnap.lastGroupCount, 1);
    assert.equal(newSnap.lastFailedGroups, 0);
    assert.equal(typeof newSnap.lastCheckDurationMs, 'number');
    assert.equal(S.restartCalls, 1);
    assert.equal(S.alerts.length, 1);
    assert.equal(S.alerts[0].action, 'restart');
    // 已停止的定时器不再触发探测
    wd.stop();
    assert.equal(timers.active.size, 0);
    timers.tick();
    await flush();
    assert.equal(S.fetchCalls, 2);
  } finally {
    timers.restore();
  }
});

test('stop 在重启 await 期间：抑制后续告警与失败改写', { timeout: 5000 }, async () => {
  const S = { spawnCalls: 0, gates: [], alerts: [], logs: [] };
  const fetchImpl = async () => historyResponse(otherMsg(T0));
  const wd = createHookWatchdog({
    httpUrl: 'http://offline.invalid', fetchImpl,
    getGroupIds: () => [111], getLastChatAt: () => T0 - 600000, getSelfId: () => '',
    now: () => T0, cfg: { consecutiveHits: 1, cooldownMs: 600000 },
    spawnRestart: async () => { S.spawnCalls += 1; const d = deferred(); S.gates.push(d); return d.promise; },
    log: (m) => S.logs.push(m), onAlert: (a) => S.alerts.push(a)
  });
  const p = wd.checkOnce();
  let waits = 0;
  while (S.spawnCalls === 0 && waits < 50) { waits += 1; await flush(); }
  assert.equal(S.spawnCalls, 1, '假重启应在有限轮次内被调用');
  assert.equal(wd.snapshot().status, 'restarting');
  wd.stop();
  S.gates[0].resolve();
  const snap = await p;
  assert.equal(S.spawnCalls, 1);
  assert.equal(S.alerts.length, 0);
  assert.equal(snap.status, 'restarting');
  assert.ok(!S.logs.some((m) => m.includes('重启失败')));
});

test('stop/start 保留历史快照与冷却：冷却期内不重复重启', async () => {
  const S = { clock: T0, restarts: 0, alerts: [] };
  const fetchImpl = async () => historyResponse(otherMsg(S.clock));
  const wd = createHookWatchdog({
    httpUrl: 'http://offline.invalid', fetchImpl,
    getGroupIds: () => [111], getLastChatAt: () => S.clock - 600000, getSelfId: () => '',
    now: () => S.clock, cfg: { consecutiveHits: 1, cooldownMs: 600000 },
    spawnRestart: async () => { S.restarts += 1; },
    log: () => {}, onAlert: (a) => S.alerts.push(a)
  });
  const first = await wd.checkOnce();
  assert.equal(first.status, 'restarting');
  assert.equal(S.restarts, 1);
  assert.equal(first.lastRestartAt, T0);
  S.clock += 1000;
  wd.stop();
  wd.start();
  const second = await wd.checkOnce();
  assert.equal(second.status, 'cooldown');
  assert.equal(second.lastRestartAt, first.lastRestartAt);
  assert.equal(S.restarts, 1);
  assert.equal(S.alerts.length, 1);
  wd.stop();
});

test('开关与空配置保留：disabled/no-groups 不探测且记录指标', async () => {
  const neverFetch = async () => { throw new Error('禁用/无群时不得探测'); };
  const disabled = createHookWatchdog({ cfg: { enabled: false }, fetchImpl: neverFetch, getGroupIds: () => [111] });
  const d = await disabled.checkOnce();
  assert.equal(d.enabled, false);
  assert.equal(d.status, 'disabled');
  assert.equal(d.lastFailedGroups, 0);
  assert.equal(d.lastGroupCount, 0);
  assert.equal(d.lastCheckDurationMs, 0);
  disabled.start(); // 不抛错、不建定时器
  const empty = createHookWatchdog({ fetchImpl: neverFetch, getGroupIds: () => [] });
  const e = await empty.checkOnce();
  assert.equal(e.status, 'no-groups');
  assert.equal(e.lastGroupCount, 0);
  assert.equal(e.lastFailedGroups, 0);
});
