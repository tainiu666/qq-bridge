// 离线合成数据：验证主动检查按目标槽判忙，且本槽空闲时不因另一槽忙碌丢失机会。
import assert from 'node:assert/strict';
import { createGroupScheduler } from '../src/group-scheduler.js';

const KEY = 'group:1';
const NOW = new Date(2026, 5, 15, 12, 0, 0).getTime();
const realNow = Date.now;
const boundedTimerDelay = (v, fb = 0, min = 0, max = 86400000) => {
  const n = Number(v);
  return Math.min(max, Math.max(min, Math.round(Number.isFinite(n) ? n : fb)));
};

function scenario({ ownerScope, busyScopes }) {
  let active = null;
  let nextFn = null;
  const calls = [];
  const sends = [];
  const state = {
    lastIncomingAt: NOW - 20 * 60 * 1000,
    recentMessages: [],
    memory: { owner: { pendingThoughts: [] }, guest: { pendingThoughts: [] } },
    wakeConfig: { mode: 'diving', infinite: true, triggers: {} }
  };
  const cfg = {
    socialV2: {
      enabled: true,
      proactive: { enabled: true, probability: 1, checkIntervalMinMs: 60000, checkIntervalMaxMs: 60000 }
    }
  };
  const socialV2 = { paused: false, conversations: new Map([[KEY, state]]) };
  const scheduler = createGroupScheduler({
    cfg, socialV2,
    getMode: () => 'reserved2',
    getSocialV2State: (key) => socialV2.conversations.get(key),
    saveSocialV2State: () => {},
    ensureWakeableV2: () => {},
    isSessionAllowedInCurrentMode: () => true,
    v2ToolEnabled: () => true,
    isConversationBusyV2: (key, st, scope) => {
      calls.push({ key, st, scope });
      return busyScopes.includes(scope);
    },
    busyReasonV2: () => 'busy',
    scopeOwnerFor: () => ownerScope,
    beforeWake: () => {},
    sendWakePromptV2: async (key, reason) => { sends.push({ key, reason }); },
    boundedTimerDelay,
    log: () => {},
    setTimeout: (fn, ms) => { nextFn = fn; active = { fn, ms }; return active; },
    clearTimeout: () => {},
    random: () => 0,
    emotionInitiative: () => 0.5
  });

  scheduler.scheduleProactiveCheckV2(KEY);
  const scheduled = active;
  assert.ok(scheduled, '应安排主动检查');
  assert.equal(state.proactiveTimer, scheduled);
  nextFn();
  return { state, calls, sends, scheduled };
}

Date.now = () => NOW;
try {
  {
    const r = scenario({ ownerScope: true, busyScopes: ['guest'] });
    assert.equal(r.calls.at(-1).scope, 'owner');
    assert.deepEqual(r.sends, [{ key: KEY, reason: 'proactiveCheck' }], '另一槽忙碌不挡本槽机会');
    assert.ok(r.state.proactiveTimer && r.state.proactiveTimer !== r.scheduled, '到点后继续续排');
  }
  {
    const r = scenario({ ownerScope: false, busyScopes: ['owner'] });
    assert.equal(r.calls.at(-1).scope, 'guest');
    assert.equal(r.sends.length, 1, 'guest 槽空闲时正常触发');
  }
  {
    const r = scenario({ ownerScope: true, busyScopes: ['owner'] });
    assert.equal(r.sends.length, 0, '本槽忙碌时跳过本轮');
    assert.ok(r.state.proactiveTimer, '本槽忙碌后仍续排');
  }
  console.log('✅ 主动检查按 scope 判忙测试通过');
} finally {
  Date.now = realNow;
}
