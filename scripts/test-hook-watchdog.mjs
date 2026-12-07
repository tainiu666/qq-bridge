// 钩子看门狗单测：注入假依赖，覆盖 健康/空闲/触发+冷却/仅告警/自身过滤/恢复/不可达。
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHookWatchdog } from '../src/snowluma-hook-watchdog.js';

function harness({ cfg = {}, selfId = '999', senderId = '123', unreachable = false } = {}) {
  const S = { clock: 1_700_000_000_000, qqTimeSec: 0, chatAt: 0, restartCalls: 0, alerts: [], logs: [] };
  const fetchImpl = async (url) => {
    const ep = String(url).split('/').pop();
    if (ep === 'get_group_msg_history') {
      if (unreachable) throw new Error('down');
      const messages = S.qqTimeSec ? [{ time: S.qqTimeSec, sender: { user_id: senderId } }] : [];
      return { ok: true, json: async () => ({ status: 'ok', retcode: 0, data: { messages } }) };
    }
    return { ok: true, json: async () => ({ status: 'ok', data: {} }) };
  };
  const wd = createHookWatchdog({
    httpUrl: 'http://x', accessToken: 't', fetchImpl,
    getGroupIds: () => [111],
    getLastChatAt: () => S.chatAt,
    getSelfId: () => selfId,
    cfg, now: () => S.clock,
    spawnRestart: async () => { S.restartCalls += 1; },
    log: (m) => S.logs.push(m),
    onAlert: (a) => S.alerts.push(a),
  });
  return {
    wd, S,
    setLag(seconds) { S.qqTimeSec = Math.floor(S.clock / 1000) - seconds; },
    setChatAgo(seconds) { S.chatAt = S.clock - seconds * 1000; },
  };
}

test('健康：群活跃且上报及时 → healthy，不触发', async () => {
  const h = harness();
  h.setLag(30); h.setChatAgo(2);
  await h.wd.checkOnce();
  assert.equal(h.wd.snapshot().status, 'healthy');
  assert.equal(h.S.restartCalls, 0);
});

test('空闲：群很久没消息 → idle，不触发', async () => {
  const h = harness();
  h.setLag(600);
  await h.wd.checkOnce();
  assert.equal(h.wd.snapshot().status, 'idle');
  assert.equal(h.S.restartCalls, 0);
});

test('触发+冷却：活跃且持续滞后，连续 2 轮重启一次，冷却内不再重启', async () => {
  const h = harness({ cfg: { consecutiveHits: 2, cooldownMs: 600000 } });
  h.setLag(30); h.setChatAgo(600);
  await h.wd.checkOnce(); assert.equal(h.S.restartCalls, 0, '第1轮仅记 suspect');
  await h.wd.checkOnce(); assert.equal(h.S.restartCalls, 1, '第2轮触发重启');
  await h.wd.checkOnce();
  await h.wd.checkOnce();
  assert.equal(h.S.restartCalls, 1, '冷却期内不得重复重启');
  assert.equal(h.wd.snapshot().status, 'cooldown');
});

test('autoRestart=false：只告警不重启', async () => {
  const h = harness({ cfg: { autoRestart: false, consecutiveHits: 1 } });
  h.setLag(30); h.setChatAgo(600);
  await h.wd.checkOnce();
  assert.equal(h.S.restartCalls, 0, '关闭自动重启时不得重启');
  assert.equal(h.wd.snapshot().status, 'alert');
  assert.equal(h.S.alerts.length, 1, '应发出告警');
});

test('自身消息过滤：history 里全是自身消息 → 视为无他人消息 → idle', async () => {
  const h = harness({ selfId: '999', senderId: '999' });
  h.setLag(30);
  await h.wd.checkOnce();
  assert.equal(h.wd.snapshot().status, 'idle');
  assert.equal(h.S.restartCalls, 0);
});

test('恢复：suspect 之后上报追平 → 归零 healthy', async () => {
  const h = harness({ cfg: { consecutiveHits: 2 } });
  h.setLag(30); h.setChatAgo(600);
  await h.wd.checkOnce();
  assert.equal(h.wd.snapshot().hits, 1);
  h.setChatAgo(2);
  await h.wd.checkOnce();
  assert.equal(h.wd.snapshot().status, 'healthy');
  assert.equal(h.wd.snapshot().hits, 0);
});

test('不可达：get_group_msg_history 全失败 → unreachable，不触发', async () => {
  const h = harness({ unreachable: true });
  await h.wd.checkOnce();
  assert.equal(h.wd.snapshot().status, 'unreachable');
  assert.equal(h.S.restartCalls, 0);
});

test('HTTP 200 的 OneBot 业务错误与空群历史可区分', async () => {
  const wd = createHookWatchdog({
    getGroupIds: () => [111],
    fetchImpl: async () => ({ ok: true, json: async () => ({ status: 'failed', retcode: 100, data: null }) })
  });
  assert.equal((await wd.checkOnce()).status, 'unreachable');
});
