import assert from 'node:assert/strict';
import { createGroupScheduler } from '../src/group-scheduler.js';

// 独立测试桩：不读真实配置、不碰真实定时器/服务，只验证调度器落盘与状态字段。
let timerSeq = 0;
const timers = new Map();
function fakeSetTimeout(fn, ms) {
  const id = ++timerSeq;
  const timer = { id, fn, ms, cleared: false };
  timer.unref = () => timer;
  timers.set(id, timer);
  return timer;
}
function fakeClearTimeout(timer) {
  if (!timer) return;
  timer.cleared = true;
  timers.delete(timer.id);
}

function makeState() {
  return {
    restartWakes: [{ reason: 'anyMessage', seq: 99, owner: true, due: 123 }],
    wakeConfig: { infinite: false, sleepUntil: null },
    lastUnreadSeq: 10,
    pendingWakeReasons: [],
    rateLimitRetries: new Map(),
    unread: [{ seq: 11 }],
    modelSeenSeqs: new Set(),
    directedWakeTimes: [],
    wakeTimes: [],
  };
}

function makeHarness(overrides = {}) {
  const saves = [];
  const conversations = new Map();
  let busy = false;
  const base = {
    cfg: { socialV2: { enabled: true, wake: { maxDirectedPerMinute: 10 } } },
    socialV2: { paused: false, conversations },
    getMode: () => 'reserved2',
    getSocialV2State: (key) => {
      let st = conversations.get(key);
      if (!st) { st = makeState(); conversations.set(key, st); }
      return st;
    },
    saveSocialV2State: () => { saves.push(Date.now()); },
    ensureWakeableV2: () => {},
    isSessionAllowedInCurrentMode: () => true,
    v2ToolEnabled: () => true,
    isConversationBusyV2: () => busy,
    busyReasonV2: () => 'busy',
    scopeOwnerFor: () => true,
    beforeWake: () => {},
    boundedTimerDelay: (v, fb, min) => Math.max(Number(min) || 0, Number.isFinite(Number(v)) ? Number(v) : fb),
    log: () => {},
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    random: () => 0.5,
    emotionInitiative: () => 0.5,
    ...overrides,
  };
  // 唤醒投递函数名不在本测试范围内，Proxy 给未知依赖返回空实现桩。
  const deps = new Proxy(base, { get: (t, p) => (p in t ? t[p] : () => Promise.resolve()) });
  return {
    scheduler: createGroupScheduler(deps),
    saves, conversations,
    get st() { return base.getSocialV2State('group:1'); },
    setBusy(v) { busy = v; },
  };
}

// 1) 聚合计时器设立：保存一次，st.restartWakes 运行期不被增改。
{
  const h = makeHarness();
  const st = h.st;
  h.scheduler.scheduleWakeV2('group:1', 'atMention', { seq: 12, owner: true });
  assert.ok(st.pendingWakeTimer, '应设立聚合计时器');
  assert.equal(st.pendingWakeReason, 'atMention');
  assert.deepEqual(st.pendingWakeTrigger, { seq: 12, owner: true });
  assert.equal(h.saves.length, 1, '设立聚合计时器后应保存一次');
  assert.deepEqual(st.restartWakes, [{ reason: 'anyMessage', seq: 99, owner: true, due: 123 }], '运行期不维护 restartWakes');
}

// 2) 聚合窗口升级：保存一次且原因升级。
{
  const h = makeHarness();
  const st = h.st;
  h.scheduler.scheduleWakeV2('group:1', 'probability', { seq: 5, owner: false });
  assert.equal(h.saves.length, 1);
  h.scheduler.scheduleWakeV2('group:1', 'atMention', { seq: 6, owner: true });
  assert.equal(st.pendingWakeReason, 'atMention');
  assert.ok(h.saves.length >= 2, '升级/窗口滑动后应保存');
}

// 3) 忙时入队：新入队保存一次，重复入队不再写。
{
  const h = makeHarness();
  const st = h.st;
  h.setBusy(true);
  h.scheduler.scheduleWakeV2('group:1', 'keyword:abc@seq8', { seq: 8, owner: false });
  assert.deepEqual(st.pendingWakeReasons, [{ reason: 'keyword:abc', seq: 8, owner: false }]);
  assert.equal(h.saves.length, 1, '忙时入队后应保存一次');
  h.scheduler.scheduleWakeV2('group:1', 'keyword:abc@seq8', { seq: 8, owner: false });
  assert.equal(st.pendingWakeReasons.length, 1);
  assert.equal(h.saves.length, 1, '重复入队不应重复保存');
  assert.deepEqual(st.restartWakes, [{ reason: 'anyMessage', seq: 99, owner: true, due: 123 }]);
}

// 4) 限频任务设立/替换：携带 owner，且每次真正 set/replace 后保存。
{
  const h = makeHarness({ cfg: { socialV2: { enabled: true, wake: { maxDirectedPerMinute: 1 } } } });
  const st = h.st;
  st.directedWakeTimes = [Date.now() - 1000];
  const res = h.scheduler.beginWakeV2('group:1', st, 'atMention@seq9', {}, true);
  assert.equal(res.status, 'queued');
  assert.equal(h.saves.length, 1, '限频任务设立后应保存');
  const first = st.rateLimitRetries.get('directed:owner');
  assert.equal(first.owner, true, '限频项应携带 owner');
  assert.equal(first.seq, 9);
  assert.equal(first.reason, 'atMention@seq9');
  assert.ok(first.due > 0);
  const res2 = h.scheduler.beginWakeV2('group:1', st, 'atMention@seq10', {}, true);
  assert.equal(res2.status, 'queued');
  assert.equal(h.saves.length, 2, '限频任务替换后应保存');
  const second = st.rateLimitRetries.get('directed:owner');
  assert.notEqual(second, first);
  assert.equal(second.seq, 10);
  assert.equal(second.owner, true);
  assert.equal(first.timer.cleared, true, '旧限频定时器应被清除');
  assert.deepEqual(st.restartWakes, [{ reason: 'anyMessage', seq: 99, owner: true, due: 123 }]);
}

// 4.1) 高频忙时只保留主人/群友两个槽位的最新唤醒，高优先级原因不被低优先级覆盖。
{
  const h = makeHarness();
  const st = h.st;
  h.setBusy(true);
  h.scheduler.deferBusyWakeV2('group:1', st, 'atMention@seq10', 10, true, 'owner');
  h.scheduler.deferBusyWakeV2('group:1', st, 'anyMessage@seq11', 11, true, 'owner');
  h.scheduler.deferBusyWakeV2('group:1', st, 'keyword:fish@seq12', 12, false, 'guest');
  h.scheduler.deferBusyWakeV2('group:1', st, 'keyword:fish@seq13', 13, false, 'guest');
  assert.equal(st.pendingWakeReasons.length, 2);
  assert.deepEqual(st.pendingWakeReasons.map(({ reason, seq, owner }) => ({ reason, seq, owner })), [
    { reason: 'atMention', seq: 11, owner: true },
    { reason: 'keyword:fish', seq: 13, owner: false }
  ]);
}

// 5) 明确取消：清掉聚合定时器并保存。
{
  const h = makeHarness();
  const st = h.st;
  h.scheduler.scheduleWakeV2('group:1', 'question', { seq: 3, owner: false });
  assert.equal(h.saves.length, 1);
  h.scheduler.cancelPendingWakeV2(st);
  assert.equal(st.pendingWakeTimer, null);
  assert.equal(h.saves.length, 2, '取消后应保存');
  assert.deepEqual(st.restartWakes, [{ reason: 'anyMessage', seq: 99, owner: true, due: 123 }], '取消不应误清 restartWakes');
}

// 6) 清空所有定时器：清空 st.restartWakes，只保存一次。
{
  const h = makeHarness();
  const st = h.st;
  h.scheduler.scheduleWakeV2('group:1', 'atMention', { seq: 4, owner: true });
  h.scheduler.deferBusyWakeV2('group:1', st, 'keyword@seq5', 5, false, 'guest');
  const retryTimer = fakeSetTimeout(() => {}, 1000);
  st.rateLimitRetries.set('directed:owner', { reason: 'poke@seq6', seq: 6, due: Date.now() + 1000, timer: retryTimer, owner: true });
  st.restartWakes = [{ reason: 'keyword', seq: 5, owner: false, due: 100 }];
  h.saves.length = 0;
  h.scheduler.clearSocialV2Timers('group:1');
  assert.equal(st.pendingWakeTimer, null);
  assert.equal(st.pendingWakeReasons.length, 0);
  assert.equal(st.rateLimitRetries.size, 0);
  assert.equal(retryTimer.cleared, true);
  assert.deepEqual(st.restartWakes, [], '清空所有定时器时应清空 restartWakes');
  assert.equal(h.saves.length, 1, '清空后只保存一次');
}

console.log('test-wake-resume-scheduler: all passed');
