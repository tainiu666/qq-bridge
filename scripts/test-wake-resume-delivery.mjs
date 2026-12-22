// 离线验收：createGroupWakeDelivery().sendWakePromptV2 在 requireDelivery:true 下的行为。
// 仅测试：所有依赖均为 mock，不访问真实配置/服务。
// st.restartWakes 约定：[{ reason, seq, owner, due }]
//   reason 为去掉 @seq 与动态参数后的类型（anyMessage/atMention/nameMention/private/poke/...），
//   seq 为正安全整数，owner 为布尔，due 为毫秒绝对时间戳。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createGroupWakeDelivery } from '../src/group-wake-delivery.js';

const KEY = 'group:10001';
const BASE = '10001';
const DIRECTED = new Set(['atMention', 'nameMention', 'private', 'poke', 'question']);

function reasonType(reason) {
  return String(reason ?? '').replace(/@\d+$/, '');
}

function wakeReasonSeq(reason) {
  const m = /@(\d+)$/.exec(String(reason ?? ''));
  if (!m) return 0;
  const seq = Number(m[1]);
  return Number.isSafeInteger(seq) && seq > 0 ? seq : 0;
}

function isDirectedWakeReason(reason) {
  return DIRECTED.has(reasonType(reason));
}

function wakeReasonWithSeq(reason, seq) {
  return reasonType(reason) + '@' + seq;
}

function createHarness(over = {}) {
  const calls = [];
  const record = (name, ...args) => calls.push([name, ...args]);
  const st = {
    agentToken: 'tok-1',
    lastUnreadSeq: 0,
    maxDeliveredSeq: 0,
    modelSeenSeqs: new Set(),
    restartWakes: [],
  };
  const socialV2 = {
    paused: over.paused ?? false,
    conversations: new Map([[KEY, st]]),
  };
  const cfg = { socialV2: { enabled: true, steerWhileBusy: true } };
  const pendingWakeKeys = new Set();
  const armedLeases = new Set();
  const slotKey = KEY + ':guest';

  const deps = {
    cfg,
    socialV2,
    currentMode: 'reserved2',
    dshReady: over.dshReady ?? true,
    isSessionAllowedInCurrentMode: () => over.allowed ?? true,
    log: (msg) => record('log', msg),
    getSocialV2State: () => st,
    scopeOwnerFor: (_key, _reason, forcedOwner) => Boolean(forcedOwner),
    isConversationBusyV2: () => (typeof over.busy === 'function' ? over.busy() : Boolean(over.busy)),
    wakeReasonSeq,
    isDirectedWakeReason,
    steerBusySessionV2: async (key, reason, scope) => {
      record('steerBusySessionV2', key, reason, scope);
      return typeof over.steerResult === 'function' ? over.steerResult(key, reason) : over.steerResult ?? true;
    },
    wakeReasonWithSeq,
    canonicalV2Key: (key) => key,
    deferBusyWakeV2: (key, state, reason, seq, forcedOwner) => {
      record('deferBusyWakeV2', key, reason, seq);
      state.restartWakes.push({
        reason: reasonType(reason),
        seq,
        owner: Boolean(forcedOwner),
        due: Date.now() + 60000,
      });
      return 'deferred';
    },
    beginWakeV2: (key, _state, reason, opts, scopeOwner) => {
      record('beginWakeV2', key, reason, opts, scopeOwner);
      if (over.beginStatus !== undefined) return { status: over.beginStatus };
      return {
        delivered: () => record('wake.delivered'),
        rollback: () => record('wake.rollback'),
      };
    },
    slotKeyForScope: (base, scope) => base + ':' + scope,
    baseKeyOfConv: () => BASE,
    pendingWakeKeyOf: (_key, scope) => KEY + ':' + scope,
    pendingWakeKeys,
    armPendingWakeLease: (k) => {
      armedLeases.add(k);
      record('armPendingWakeLease', k);
    },
    deliverPrompt: async (key, promptText, opts) => {
      record('deliverPrompt', key, promptText, opts);
      if (over.deliverThrow) throw over.deliverThrow;
      return typeof over.deliverResult === 'function' ? over.deliverResult(key, opts) : over.deliverResult ?? { ok: true };
    },
    syncSessionTitle: (...args) => record('syncSessionTitle', ...args),
    disarmPendingWakeLease: (k) => {
      armedLeases.delete(k);
      record('disarmPendingWakeLease', k);
    },
  };

  const delivery = createGroupWakeDelivery(deps);
  const send = (reason, opts = {}) => delivery.sendWakePromptV2(KEY, reason, opts);
  const names = () => calls.map((c) => c[0]);
  const count = (name) => names().filter((n) => n === name).length;
  return { calls, st, socialV2, cfg, pendingWakeKeys, armedLeases, slotKey, send, names, count };
}

test('requireDelivery:true｜DSH 离线：skipped，先于忙/插话，不投递不占槽不排队', async () => {
  const h = createHarness({ dshReady: false, busy: true, steerResult: true });
  const res = await h.send('question@5', { requireDelivery: true });
  assert.equal(res, 'skipped');
  assert.equal(h.count('deliverPrompt'), 0);
  assert.equal(h.count('steerBusySessionV2'), 0);
  assert.equal(h.count('beginWakeV2'), 0);
  assert.equal(h.count('deferBusyWakeV2'), 0);
  assert.equal(h.pendingWakeKeys.size, 0);
  assert.equal(h.armedLeases.size, 0);
  assert.equal(h.st.restartWakes.length, 0);
  assert.equal(h.names().includes('log'), false);
});

test('requireDelivery:true｜DSH 忙 + 定向唤醒 + 插话成功：delivered，不走 deliverPrompt', async () => {
  const h = createHarness({ busy: true, steerResult: true });
  const res = await h.send('atMention@7', { requireDelivery: true });
  assert.equal(res, 'delivered');
  assert.equal(h.count('steerBusySessionV2'), 1);
  const steer = h.calls.find((c) => c[0] === 'steerBusySessionV2');
  assert.equal(steer[1], KEY);
  assert.equal(steer[2], 'atMention@7');
  assert.equal(steer[3], 'guest');
  assert.equal(h.count('deliverPrompt'), 0);
  assert.equal(h.count('beginWakeV2'), 0);
  assert.equal(h.count('deferBusyWakeV2'), 0);
  assert.equal(h.st.restartWakes.length, 0);
});

test('requireDelivery:true｜DSH 忙 + 插话失败仍忙：skipped，不投递也不入队', async () => {
  const h = createHarness({ busy: true, steerResult: false });
  const res = await h.send('atMention@7', { requireDelivery: true });
  assert.equal(res, 'skipped');
  assert.equal(h.count('steerBusySessionV2'), 1);
  assert.equal(h.count('deliverPrompt'), 0);
  assert.equal(h.count('beginWakeV2'), 0);
  assert.equal(h.count('deferBusyWakeV2'), 0);
  assert.equal(h.st.restartWakes.length, 0);
  assert.equal(h.pendingWakeKeys.size, 0);
});

test('requireDelivery:true｜DSH 忙 + 非定向唤醒（anyMessage）：skipped，不插话不排队', async () => {
  const h = createHarness({ busy: true, steerResult: true });
  const res = await h.send('anyMessage@9', { requireDelivery: true });
  assert.equal(res, 'skipped');
  assert.equal(h.count('steerBusySessionV2'), 0);
  assert.equal(h.count('deliverPrompt'), 0);
  assert.equal(h.count('beginWakeV2'), 0);
  assert.equal(h.count('deferBusyWakeV2'), 0);
  assert.equal(h.st.restartWakes.length, 0);
});

test('requireDelivery:true｜全局暂停：skipped，不插话不投递不占槽', async () => {
  const h = createHarness({ paused: true, busy: true, steerResult: true });
  const res = await h.send('question@5', { requireDelivery: true });
  assert.equal(res, 'skipped');
  assert.equal(h.names().length, 0);
  assert.equal(h.pendingWakeKeys.size, 0);
  assert.equal(h.st.restartWakes.length, 0);
});

test('requireDelivery:true｜槽级限频（beginWakeV2 返回 status）：原样透传，不投递不占槽', async () => {
  const h = createHarness({ beginStatus: 'rate_limited' });
  const res = await h.send('question@5', { requireDelivery: true });
  assert.equal(res, 'rate_limited');
  assert.equal(h.count('deliverPrompt'), 0);
  assert.equal(h.pendingWakeKeys.size, 0);
  assert.equal(h.count('wake.rollback'), 0);
  assert.equal(h.count('wake.delivered'), 0);
});

test('requireDelivery:true｜限频：deliverPrompt 返回 ok:false/rate_limited → failed，回滚并清理标记', async () => {
  const h = createHarness({ deliverResult: { ok: false, error: 'rate_limited' } });
  const res = await h.send('question@5', { requireDelivery: true });
  assert.equal(res, 'failed');
  assert.equal(h.count('deliverPrompt'), 1);
  assert.equal(h.count('wake.rollback'), 1);
  assert.equal(h.count('wake.delivered'), 0);
  assert.equal(h.pendingWakeKeys.has(h.slotKey), false);
  assert.equal(h.armedLeases.has(h.slotKey), false);
  const logs = h.calls.filter((c) => c[0] === 'log').map((c) => c[1]);
  assert.equal(logs.some((l) => l.includes('唤醒投递被拒') && l.includes('rate_limited')), true);
  // 观察：标题同步发生在判断 result 之前，失败路径也会调用。
  assert.equal(h.count('syncSessionTitle'), 1);
});

test('requireDelivery:true｜明确拒绝：deliverPrompt 返回 ok:false/rejected → failed，不标记已投递', async () => {
  const h = createHarness({ deliverResult: { ok: false, error: 'rejected by DSH' } });
  const res = await h.send('atMention@7', { requireDelivery: true });
  assert.equal(res, 'failed');
  assert.equal(h.count('deliverPrompt'), 1);
  assert.equal(h.count('wake.delivered'), 0);
  assert.equal(h.count('wake.rollback'), 1);
  assert.equal(h.pendingWakeKeys.has(h.slotKey), false);
  assert.equal(h.armedLeases.has(h.slotKey), false);
  const logs = h.calls.filter((c) => c[0] === 'log').map((c) => c[1]);
  assert.equal(logs.some((l) => l.includes('rejected by DSH')), true);
});

test('requireDelivery:true｜deliverPrompt 返回 skipped:true → skipped，同样回滚清理', async () => {
  const h = createHarness({ deliverResult: { skipped: true, error: 'dsh_offline' } });
  const res = await h.send('question@5', { requireDelivery: true });
  assert.equal(res, 'skipped');
  assert.equal(h.count('wake.rollback'), 1);
  assert.equal(h.count('wake.delivered'), 0);
  assert.equal(h.pendingWakeKeys.has(h.slotKey), false);
  assert.equal(h.armedLeases.has(h.slotKey), false);
});

test('requireDelivery:true｜成功：delivered，wake.delivered 调用一次且透传 requireDelivery', async () => {
  const h = createHarness({ deliverResult: { ok: true } });
  const res = await h.send('question@5', { requireDelivery: true });
  assert.equal(res, 'delivered');
  assert.equal(h.count('beginWakeV2'), 1);
  assert.equal(h.count('wake.delivered'), 1);
  assert.equal(h.count('wake.rollback'), 0);
  assert.equal(h.count('deliverPrompt'), 1);
  const deliver = h.calls.find((c) => c[0] === 'deliverPrompt');
  assert.equal(deliver[1], KEY);
  assert.equal(deliver[2], '');
  assert.deepEqual(
    { wakeReason: deliver[3].wakeReason, scope: deliver[3].scope, requireDelivery: deliver[3].requireDelivery, silent: deliver[3].silent },
    { wakeReason: 'question@5', scope: 'guest', requireDelivery: true, silent: false },
  );
  // 观察：成功分支不在本函数里删除 pending 标记/租约，留给 turn/end 收尾。
  assert.equal(h.pendingWakeKeys.has(h.slotKey), true);
  assert.equal(h.armedLeases.has(h.slotKey), true);
});

test('requireDelivery:true｜deliverPrompt 抛异常：failed，回滚并清理标记', async () => {
  const h = createHarness({ deliverThrow: new Error('socket closed') });
  const res = await h.send('question@5', { requireDelivery: true });
  assert.equal(res, 'failed');
  assert.equal(h.count('wake.delivered'), 0);
  assert.equal(h.count('wake.rollback'), 1);
  assert.equal(h.pendingWakeKeys.has(h.slotKey), false);
  assert.equal(h.armedLeases.has(h.slotKey), false);
  const logs = h.calls.filter((c) => c[0] === 'log').map((c) => c[1]);
  assert.equal(logs.some((l) => l.includes('socket closed')), true);
});

test('requireDelivery:true｜queued 入队：返回 queued，不回滚且保留 pending 标记等待补投', async () => {
  const h = createHarness({ deliverResult: { queued: true } });
  const res = await h.send('question@5', { requireDelivery: true });
  assert.equal(res, 'queued');
  assert.equal(h.count('wake.rollback'), 0);
  assert.equal(h.count('wake.delivered'), 0);
  assert.equal(h.pendingWakeKeys.has(h.slotKey), true);
  assert.equal(h.armedLeases.has(h.slotKey), true);
  const logs = h.calls.filter((c) => c[0] === 'log').map((c) => c[1]);
  assert.equal(logs.some((l) => l.includes('等待 DSH 恢复后补投')), true);
});

test('重复发送风险｜插话 delivered 不登记已消费 seq，同一 seq 可再次插话', async () => {
  const h = createHarness({ busy: true, steerResult: true });
  assert.equal(await h.send('atMention@7', { requireDelivery: true }), 'delivered');
  assert.equal(h.st.modelSeenSeqs.has(7), false);
  assert.equal(h.st.maxDeliveredSeq, 0);
  // 第二次同样的 seq 仍然通过并被再次插话：本函数不记录插话已消费。
  assert.equal(await h.send('atMention@7', { requireDelivery: true }), 'delivered');
  assert.equal(h.count('steerBusySessionV2'), 2);
  assert.equal(h.count('deliverPrompt'), 0);
  assert.equal(h.st.restartWakes.length, 0);
});

test('重复发送风险｜pending 槽标记已存在时本函数不拦截第二次投递（去重依赖 beginWakeV2）', async () => {
  let n = 0;
  const h = createHarness({ deliverResult: () => (++n === 1 ? { queued: true } : { ok: true }) });
  assert.equal(await h.send('anyMessage@3', { requireDelivery: true }), 'queued');
  assert.equal(h.pendingWakeKeys.has(h.slotKey), true);
  // 上一次仍在 pending，但函数本身不检查 pendingWakeKeys，仍会进入 beginWakeV2 并投递。
  assert.equal(await h.send('anyMessage@4', { requireDelivery: true }), 'delivered');
  assert.equal(h.count('deliverPrompt'), 2);
});

test('对照组｜非 requireDelivery 且忙：定向插话失败后走 deferBusyWakeV2，restartWakes 按约定登记', async () => {
  const h = createHarness({ busy: true, steerResult: false });
  const before = Date.now();
  const res = await h.send('anyMessage@9', { seq: 9, forcedOwner: false });
  assert.equal(res, 'deferred');
  assert.equal(h.count('steerBusySessionV2'), 0);
  assert.equal(h.count('deliverPrompt'), 0);
  assert.equal(h.count('deferBusyWakeV2'), 1);
  assert.equal(h.st.restartWakes.length, 1);
  const w = h.st.restartWakes[0];
  assert.deepEqual(Object.keys(w).sort(), ['due', 'owner', 'reason', 'seq']);
  assert.equal(w.reason, 'anyMessage');
  assert.equal(w.seq, 9);
  assert.equal(w.owner, false);
  assert.equal(Number.isSafeInteger(w.due) && w.due >= before, true);
});

test('对照组｜非 requireDelivery 且离线不拦截，实际投递交给 deliverPrompt', async () => {
  const h = createHarness({ dshReady: false, deliverResult: { queued: true } });
  const res = await h.send('question@5', {});
  assert.equal(res, 'queued');
  assert.equal(h.count('deliverPrompt'), 1);
  const deliver = h.calls.find((c) => c[0] === 'deliverPrompt');
  assert.equal(deliver[3].requireDelivery, undefined);
});
