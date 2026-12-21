// 纯离线回归：group-scheduler 的 scheduleProactiveCheckV2（主动机会计算、假时钟/注入定时器）。
// 只用内置模块与合成数据；不读真实配置/状态、不联网、不起服务、不发送真实消息。
import assert from 'node:assert/strict';
import {
  createGroupScheduler,
  computeProactiveCheckDelayV2,
  computeProactiveCheckChanceV2
} from '../src/group-scheduler.js';

let pass = 0;
function ok(cond, name) {
  assert.ok(cond, name);
  pass += 1;
  console.log('✅ ' + name);
}
function eq(a, b, name) {
  assert.deepEqual(a, b, name);
  pass += 1;
  console.log('✅ ' + name);
}

const boundedTimerDelay = (value, fallback = 0, min = 0, max = 86400000) => {
  const n = Number(value);
  return Math.min(max, Math.max(min, Math.round(Number.isFinite(n) ? n : fallback)));
};
const realDateNow = Date.now;
const NOON = new Date(2026, 5, 15, 12, 0, 0).getTime();
const MINUTE = 60 * 1000;

function createClock(start) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  const api = {
    get now() { return now; },
    setTimeout(fn, ms) {
      const id = nextId++;
      const handle = { id, due: now + Math.max(0, Number(ms) || 0), fn, cleared: false, unref() { return this; } };
      timers.set(id, handle);
      return handle;
    },
    clearTimeout(handle) {
      if (!handle) return;
      const t = timers.get(handle.id);
      if (t) { t.cleared = true; timers.delete(handle.id); }
    },
    pending() {
      return [...timers.values()].filter((t) => !t.cleared).sort((a, b) => a.due - b.due || a.id - b.id);
    },
    advance(ms) {
      const target = now + ms;
      let guard = 0;
      while (true) {
        if (++guard > 1000) throw new Error('假时钟触发次数过多');
        const next = api.pending()[0];
        if (!next || next.due > target) break;
        timers.delete(next.id);
        next.cleared = true;
        now = next.due;
        next.fn();
      }
      now = target;
    },
    // 模拟「刚被取消但回调已经排队」的旧定时器。
    fireStale(handle) {
      timers.delete(handle.id);
      handle.cleared = true;
      handle.fn();
    }
  };
  return api;
}

function withClock(start, fn) {
  const clock = createClock(start);
  Date.now = () => clock.now;
  try { return fn(clock); } finally { Date.now = realDateNow; }
}

function makeState(now) {
  return {
    lastIncomingAt: now - 20 * MINUTE,
    recentMessages: [],
    memory: { owner: { pendingThoughts: [] }, guest: { pendingThoughts: [] } }
  };
}

function makeHarness(clock, overrides = {}) {
  const cfg = {
    socialV2: {
      proactive: {
        enabled: true,
        probability: 1,
        checkIntervalMinMs: 30 * MINUTE,
        checkIntervalMaxMs: 90 * MINUTE,
        ...(overrides.proactive || {})
      }
    }
  };
  const socialV2 = { paused: false, conversations: new Map() };
  const state = overrides.state || makeState(clock.now);
  socialV2.conversations.set('group:1', state);
  const events = { sends: [], ensures: [], logs: [], creations: 0, saves: 0 };
  let mode = overrides.mode || 'reserved2';
  let allowed = overrides.allowed ?? true;
  let busy = overrides.busy ?? false;
  const env = {
    cfg, socialV2, state, events,
    setMode(v) { mode = v; },
    setAllowed(v) { allowed = v; },
    setBusy(v) { busy = v; }
  };
  env.scheduler = createGroupScheduler({
    cfg,
    socialV2,
    getMode: () => mode,
    getSocialV2State: (key) => {
      let st = socialV2.conversations.get(key);
      if (!st) {
        events.creations += 1;
        st = makeState(clock.now);
        socialV2.conversations.set(key, st);
      }
      return st;
    },
    saveSocialV2State: () => { events.saves += 1; },
    ensureWakeableV2: (st, info) => { events.ensures.push({ st, info }); },
    isSessionAllowedInCurrentMode: () => allowed,
    v2ToolEnabled: () => true,
    isConversationBusyV2: () => busy,
    busyReasonV2: () => 'busy',
    scopeOwnerFor: () => false,
    beforeWake: () => {},
    sendWakePromptV2: async (key, reason) => { events.sends.push({ key, reason }); },
    boundedTimerDelay,
    log: (...args) => { events.logs.push(args.join(' ')); },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    random: overrides.random || (() => 0),
    emotionInitiative: overrides.emotionInitiative || (() => 0.5)
  });
  return env;
}

// 1) 纯计算：默认时间、概率、冷却/衰减因子与空闲门槛
{
  eq(computeProactiveCheckDelayV2({ proactive: {}, random: () => 0, boundedTimerDelay }), 30 * MINUTE, '默认最小间隔 30 分钟');
  eq(computeProactiveCheckDelayV2({ proactive: {}, random: () => 1, boundedTimerDelay }), 90 * MINUTE, '默认最大间隔 90 分钟');
  eq(computeProactiveCheckDelayV2({ proactive: { checkIntervalMinMs: 1000, checkIntervalMaxMs: 1000 }, random: () => 0, boundedTimerDelay }), MINUTE, '间隔下限 60 秒');
  eq(computeProactiveCheckDelayV2({ proactive: { checkIntervalMinMs: 10 * MINUTE, checkIntervalMaxMs: 20 * MINUTE }, random: () => 0.5, boundedTimerDelay }), 15 * MINUTE, '自定义间隔内随机取值');

  const base = computeProactiveCheckChanceV2({ proactive: {}, st: makeState(NOON), key: 'group:1', now: NOON });
  eq(base.prob, 0.4, '默认主动概率 0.4');
  eq(base.idleThreshold, 15 * MINUTE, '默认空闲门槛 15 分钟');
  eq(base.idle, 20 * MINUTE, '空闲时长按 now - lastIncomingAt');
  eq(computeProactiveCheckChanceV2({ proactive: { idleThresholdMs: 5 * MINUTE }, st: makeState(NOON), key: 'group:1', now: NOON }).idleThreshold, 5 * MINUTE, '空闲门槛可配置');

  // 情绪因子：0.5 + emotionInitiative(userId)，只取最后一条未撤回的对方消息
  let emotionArgs = null;
  const emotionState = makeState(NOON);
  emotionState.recentMessages = [
    { isSelf: false, recalled: false, userId: 'u1' },
    { isSelf: false, recalled: true, userId: 'u2' },
    { isSelf: false, recalled: false, userId: 'u3' }
  ];
  const emotional = computeProactiveCheckChanceV2({
    proactive: {}, st: emotionState, key: 'group:1', now: NOON,
    emotionInitiative: (...args) => { emotionArgs = args; return 0.1; }
  });
  eq(emotionArgs, ['group:1', 'u3'], '情绪回调收到会话与最近对方 userId');
  ok(Math.abs(emotional.prob - 0.4 * 0.6) < 1e-9, '情绪因子按 0.5 + 主动值缩放概率');

  // 想说未说：只统计未过期的待说想法，命中后概率 *1.4
  const thoughtState = makeState(NOON);
  thoughtState.memory.owner.pendingThoughts = [{ text: '想说的话', expiresAt: NOON + MINUTE }];
  thoughtState.memory.guest.pendingThoughts = [{ text: '过期的话', expiresAt: NOON - 1 }];
  ok(Math.abs(computeProactiveCheckChanceV2({ proactive: {}, st: thoughtState, key: 'group:1', now: NOON }).prob - 0.56) < 1e-9, '待说未说乘 1.4 且忽略过期项');

  // 近期已回复：30 分钟内乘 0.5
  const cooledState = makeState(NOON);
  cooledState.lastAiReplyAt = NOON - 10 * MINUTE;
  ok(Math.abs(computeProactiveCheckChanceV2({ proactive: {}, st: cooledState, key: 'group:1', now: NOON }).prob - 0.2) < 1e-9, '刚回复过 30 分钟内概率乘 0.5');

  // 夜间（23:00~08:00）乘 0.3
  const night = new Date(2026, 5, 15, 23, 0, 0).getTime();
  const morning = new Date(2026, 5, 15, 7, 30, 0).getTime();
  ok(Math.abs(computeProactiveCheckChanceV2({ proactive: {}, st: makeState(night), key: 'group:1', now: night }).prob - 0.12) < 1e-9, '夜间 23 点概率乘 0.3');
  ok(Math.abs(computeProactiveCheckChanceV2({ proactive: {}, st: makeState(morning), key: 'group:1', now: morning }).prob - 0.12) < 1e-9, '早晨 7 点概率乘 0.3');

  // 一小时内自己已说 >=5 条乘 0.3
  const chattyState = makeState(NOON);
  chattyState.recentMessages = Array.from({ length: 5 }, (_, i) => ({ isSelf: true, time: NOON - (i + 1) * MINUTE }));
  ok(Math.abs(computeProactiveCheckChanceV2({ proactive: {}, st: chattyState, key: 'group:1', now: NOON }).prob - 0.12) < 1e-9, '一小时内 5 条自发消息概率乘 0.3');
  chattyState.recentMessages.pop();
  ok(Math.abs(computeProactiveCheckChanceV2({ proactive: {}, st: chattyState, key: 'group:1', now: NOON }).prob - 0.4) < 1e-9, '只有 4 条时不衰减');
}

// 2) 正常触发：空闲足够且命中概率 -> 唤醒并按新窗口续排
withClock(NOON, (clock) => {
  const h = makeHarness(clock);
  h.scheduler.scheduleProactiveCheckV2('group:1');
  const t1 = h.state.proactiveTimer;
  ok(t1 && t1.due === clock.now + 30 * MINUTE, '安排默认 30 分钟后的主动检查');
  h.scheduler.scheduleProactiveCheckV2('group:1');
  eq(clock.pending().length, 1, '重复安排不产生多个定时器');
  eq(h.state.proactiveTimer, t1, '已有定时器保持不变');

  clock.advance(30 * MINUTE);
  eq(h.events.sends, [{ key: 'group:1', reason: 'proactiveCheck' }], '到点空闲且命中概率触发主动唤醒');
  eq(h.events.ensures.length, 1, '触发前刷新可唤醒状态');
  const t2 = h.state.proactiveTimer;
  ok(t2 && t2 !== t1 && t2.due === clock.now + 30 * MINUTE, '触发后按新窗口续排下一次检查');
  clock.advance(30 * MINUTE);
  eq(h.events.sends.length, 2, '续排的定时器再次触发');
});

// 3) 忙碌：不触发唤醒，但仍续排
withClock(NOON, (clock) => {
  const h = makeHarness(clock, { busy: true });
  h.scheduler.scheduleProactiveCheckV2('group:1');
  clock.advance(30 * MINUTE);
  eq(h.events.sends.length, 0, '会话忙碌时不触发主动唤醒');
  ok(h.state.proactiveTimer && h.state.proactiveTimer.due === clock.now + 30 * MINUTE, '忙碌后仍续排下一次检查');
});

// 4) 近期消息/冷却：空闲不足或刚回复过都不触发
withClock(NOON, (clock) => {
  const h = makeHarness(clock, {
    random: () => 0.55,
    proactive: { checkIntervalMinMs: 5 * MINUTE, checkIntervalMaxMs: 5 * MINUTE }
  });
  h.state.lastIncomingAt = clock.now - MINUTE;
  h.scheduler.scheduleProactiveCheckV2('group:1');
  clock.advance(5 * MINUTE);
  eq(h.events.sends.length, 0, '近期有新消息（到点时仍空闲不足 15 分钟）不触发');
  ok(h.state.proactiveTimer, '空闲不足时继续续排');

  const h2 = makeHarness(clock, {
    random: () => 0.55,
    proactive: { checkIntervalMinMs: 10 * MINUTE, checkIntervalMaxMs: 10 * MINUTE }
  });
  h2.state.lastAiReplyAt = clock.now - MINUTE;
  h2.scheduler.scheduleProactiveCheckV2('group:1');
  clock.advance(10 * MINUTE);
  eq(h2.events.sends.length, 0, '刚回复过（到点时仍在 30 分钟内，概率乘 0.5 低于随机值）不触发');

  const h3 = makeHarness(clock, {
    random: () => 0.55,
    proactive: { checkIntervalMinMs: 10 * MINUTE, checkIntervalMaxMs: 10 * MINUTE }
  });
  h3.scheduler.scheduleProactiveCheckV2('group:1');
  clock.advance(10 * MINUTE);
  eq(h3.events.sends.length, 1, '无冷却时同一随机值可触发');
});

// 5) 热点配置：到点和续排都读取热更后的值
withClock(NOON, (clock) => {
  const h = makeHarness(clock, {
    proactive: { probability: 0, checkIntervalMinMs: 30 * MINUTE, checkIntervalMaxMs: 30 * MINUTE }
  });
  h.scheduler.scheduleProactiveCheckV2('group:1');
  h.cfg.socialV2.proactive.probability = 1;
  h.cfg.socialV2.proactive.idleThresholdMs = 10 * MINUTE;
  h.cfg.socialV2.proactive.checkIntervalMinMs = MINUTE;
  h.cfg.socialV2.proactive.checkIntervalMaxMs = MINUTE;
  clock.advance(30 * MINUTE);
  eq(h.events.sends.length, 1, '定时器到点使用热更后的概率');
  eq(h.state.proactiveTimer.due - clock.now, MINUTE, '续排使用热更后的间隔');
});

// 6) 到点时重检开关/暂停/模式/权限；关闭后不触发也不续排
withClock(NOON, (clock) => {
  const cases = [
    ['热更关闭主动检查开关', (h) => { h.cfg.socialV2.proactive.enabled = false; }],
    ['定时器到点前进入暂停', (h) => { h.socialV2.paused = true; }],
    ['定时器到点前切换模式', (h) => { h.setMode('normal'); }],
    ['定时器到点前失去会话权限', (h) => { h.setAllowed(false); }]
  ];
  for (const [name, mutate] of cases) {
    const h = makeHarness(clock);
    h.scheduler.scheduleProactiveCheckV2('group:1');
    mutate(h);
    clock.advance(30 * MINUTE);
    eq(h.events.sends.length, 0, name + '：不触发唤醒');
    eq(h.state.proactiveTimer, null, name + '：不续排定时器');
    eq(h.events.ensures.length, 0, name + '：不刷新/复活状态');
    eq(clock.pending().length, 0, name + '：不残留定时器');
  }
});

// 7) 取消：clearSocialV2Timers 清掉计划，之后的旧回调不触发也不复活，重新安排可用
withClock(NOON, (clock) => {
  const h = makeHarness(clock);
  h.scheduler.scheduleProactiveCheckV2('group:1');
  const oldTimer = h.state.proactiveTimer;
  h.scheduler.clearSocialV2Timers('group:1');
  eq(h.state.proactiveTimer, null, '清理会取消主动检查定时器');
  eq(clock.pending().length, 0, '被取消的定时器不再挂在时钟上');
  clock.advance(120 * MINUTE);
  eq(h.events.sends.length, 0, '取消后时间流逝不触发');
  eq(h.state.proactiveTimer, null, '取消后不自动续排');

  // 旧回调已排队：清理后重新安排，再执行旧回调
  h.scheduler.scheduleProactiveCheckV2('group:1');
  const newTimer = h.state.proactiveTimer;
  ok(newTimer && newTimer !== oldTimer, '取消后可重新安排新定时器');
  clock.fireStale(oldTimer);
  eq(h.state.proactiveTimer, newTimer, '旧定时器回调不能清掉新定时器');
  eq(clock.pending().length, 1, '旧回调不能多排或泄漏定时器');
  eq(h.events.ensures.length, 0, '旧回调不执行状态刷新');
  eq(h.events.sends.length, 0, '旧回调不触发唤醒');
  clock.advance(30 * MINUTE);
  eq(h.events.sends.length, 1, '新定时器仍按原计划正常触发');
});

// 8) 已删除状态不复活：定时器回调直接放弃
withClock(NOON, (clock) => {
  const h = makeHarness(clock);
  h.scheduler.scheduleProactiveCheckV2('group:1');
  const timer = h.state.proactiveTimer;
  h.socialV2.conversations.delete('group:1');
  clock.fireStale(timer);
  eq(h.events.creations, 0, '已删除会话不会被旧回调重建');
  eq(h.socialV2.conversations.has('group:1'), false, '会话表保持已删除状态');
  eq(h.events.ensures.length, 0, '已删除状态不刷新');
  eq(h.events.sends.length, 0, '已删除状态不触发唤醒');
  eq(h.events.saves, 0, '已删除状态不落盘写回');
  eq(clock.pending().length, 0, '已删除状态不续排定时器');
});

// 9) 会话替换：旧会话的定时器回调不碰新会话
withClock(NOON, (clock) => {
  const h = makeHarness(clock);
  const st1 = h.state;
  h.scheduler.scheduleProactiveCheckV2('group:1');
  const oldTimer = st1.proactiveTimer;
  const st2 = makeState(clock.now);
  h.socialV2.conversations.set('group:1', st2);
  clock.fireStale(oldTimer);
  eq(st2.proactiveTimer, undefined, '旧会话回调不给新会话挂定时器');
  eq(h.events.sends.length, 0, '旧会话回调不替新会话发唤醒');
  eq(h.events.ensures.length, 0, '旧会话回调不刷新新会话状态');
  eq(clock.pending().length, 0, '旧会话回调不留下定时器');

  h.scheduler.scheduleProactiveCheckV2('group:1');
  ok(st2.proactiveTimer && st2.proactiveTimer.due === clock.now + 30 * MINUTE, '替换后的新会话可正常安排');
  clock.advance(30 * MINUTE);
  eq(h.events.sends.length, 1, '新会话自己的定时器正常触发');
});

console.log('\n全部通过：' + pass + ' 项');
