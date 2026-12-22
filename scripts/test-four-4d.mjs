import assert from 'node:assert/strict';
import { createSocialReplyScheduler } from '../src/social-reply-scheduler.js';

const tests = [];
const test = (name, fn) => { tests.push({ name, fn }); };
const settle = () => new Promise((resolve) => setImmediate(resolve));

function makeEnv() {
  const calls = { log: [], timers: [], deliver: [], evaluate: [], rand: [], bounded: [] };
  const timerCallbacks = new Map();
  const social = {
    states: new Map(),
    recentMessages: new Map(),
    pendingTimers: new Map(),
    pendingGuards: new Map(),
  };
  let bridgeState = { sessions: {} };
  let nextTimerId = 1;
  const control = { nextRandInt: null, nextVerdict: null, deliverImpl: null };
  const deps = {
    social,
    getState: () => bridgeState,
    log: (...args) => calls.log.push(args.map((a) => String(a)).join(' ')),
    boundedTimerDelay: (value, fallback = 0, min = 0, max = 86400000) => {
      calls.bounded.push([value, fallback, min, max]);
      const n = Number(value);
      return Math.min(max, Math.max(min, Math.round(Number.isFinite(n) ? n : fallback)));
    },
    randInt: (min, max) => {
      calls.rand.push([min, max]);
      return control.nextRandInt ? control.nextRandInt(min, max) : min;
    },
    evaluateScheduledDelivery: (guard, ctx) => {
      calls.evaluate.push({ guard, ctx });
      return control.nextVerdict ? control.nextVerdict(guard, ctx) : { ok: true };
    },
    deliverPrompt: (key, prompt, opts) => {
      calls.deliver.push({ key, prompt, opts });
      return control.deliverImpl ? control.deliverImpl(key, prompt, opts) : Promise.resolve();
    },
    setTimeout: (cb, ms) => {
      const id = nextTimerId++;
      calls.timers.push({ id, ms });
      timerCallbacks.set(id, cb);
      return id;
    },
  };
  return {
    deps, social, calls, timerCallbacks, control,
    setState(next) { bridgeState = next; },
    timerId(nth = 0) { return calls.timers[nth].id; },
  };
}

test('导出契约：工厂返回 {scheduleSocialReply}，签名保持原 8 参（前 5 个必填）', () => {
  const env = makeEnv();
  const scheduler = createSocialReplyScheduler(env.deps);
  assert.deepEqual(Object.keys(scheduler), ['scheduleSocialReply']);
  assert.equal(typeof scheduler.scheduleSocialReply, 'function');
  assert.equal(scheduler.scheduleSocialReply.length, 5);
});

test('延迟沿用双重 boundedTimerDelay 公式与默认回退', () => {
  const env = makeEnv();
  env.control.nextRandInt = () => 4500;
  const { scheduleSocialReply } = createSocialReplyScheduler(env.deps);
  scheduleSocialReply('group:1', 'p', 1000, 3000, '活跃期回应');
  assert.deepEqual(env.calls.bounded, [
    [1000, 2000, 0, 86400000],
    [3000, 8000, 0, 86400000],
    [4500, 2000, 0, 86400000],
  ]);
  assert.deepEqual(env.calls.rand, [[1000, 3000]]);
  assert.equal(env.calls.timers[0].ms, 4500);
  assert.equal(env.calls.log[0], '社交模式：活跃期回应 group:1，延迟 5s 后投递');

  const env2 = makeEnv();
  env2.control.nextRandInt = () => 2500;
  const { scheduleSocialReply: schedule2 } = createSocialReplyScheduler(env2.deps);
  schedule2('group:default', 'p', undefined, NaN, '默认延迟');
  assert.deepEqual(env2.calls.bounded, [
    [undefined, 2000, 0, 86400000],
    [NaN, 8000, 0, 86400000],
    [2500, 2000, 0, 86400000],
  ]);
  assert.deepEqual(env2.calls.rand, [[2000, 8000]]);
  assert.equal(env2.calls.timers[0].ms, 2500);
  assert.equal(env2.calls.log[0], '社交模式：默认延迟 group:default，延迟 3s 后投递');

  const env3 = makeEnv();
  env3.control.nextRandInt = (min, max) => {
    assert.deepEqual([min, max], [0, 0]);
    return 0;
  };
  const { scheduleSocialReply: schedule3 } = createSocialReplyScheduler(env3.deps);
  schedule3('group:clamp', 'p', -500, 0, '越界延迟');
  assert.equal(env3.calls.timers[0].ms, 0);
  assert.equal(env3.calls.log[0], '社交模式：越界延迟 group:clamp，延迟 0s 后投递');
});

test('pendingTimers 登记/逐个清理，集合为空才删除 key', async () => {
  const env = makeEnv();
  const { scheduleSocialReply } = createSocialReplyScheduler(env.deps);
  scheduleSocialReply('group:timers', 'a', 1000, 2000, '一');
  scheduleSocialReply('group:timers', 'b', 1000, 2000, '二');
  scheduleSocialReply('group:other', 'c', 1000, 2000, '三');
  const ids = env.calls.timers.map((t) => t.id);
  assert.equal(ids.length, 3);
  assert.equal(env.social.pendingTimers.get('group:timers').size, 2);
  assert.ok(env.social.pendingTimers.get('group:timers').has(ids[0]));
  assert.ok(env.social.pendingTimers.get('group:timers').has(ids[1]));
  assert.equal(env.social.pendingTimers.get('group:other').size, 1);
  env.timerCallbacks.get(ids[0])();
  await settle();
  assert.equal(env.social.pendingTimers.get('group:timers').size, 1);
  assert.ok(env.social.pendingTimers.get('group:timers').has(ids[1]));
  env.timerCallbacks.get(ids[1])();
  await settle();
  assert.equal(env.social.pendingTimers.has('group:timers'), false);
  assert.equal(env.social.pendingTimers.get('group:other').size, 1);
  assert.deepEqual(env.calls.deliver.map((d) => [d.key, d.prompt]), [
    ['group:timers', 'a'],
    ['group:timers', 'b'],
  ]);
});

test('投递参数原样传递：farewell 与 media（仅 null/undefined 回退为空数组）', async () => {
  const env = makeEnv();
  const { scheduleSocialReply } = createSocialReplyScheduler(env.deps);
  scheduleSocialReply('group:opts1', '你好', 1000, 2000, '普通', false, null, null);
  scheduleSocialReply('group:opts2', '退场', 1000, 2000, '退场', true);
  const media = [{ kind: 'image', file: 'a.png' }];
  scheduleSocialReply('group:opts3', '带图', 1000, 2000, '带图', true, media);
  for (const { id } of env.calls.timers) env.timerCallbacks.get(id)();
  await settle();
  assert.deepEqual(env.calls.deliver[0], {
    key: 'group:opts1', prompt: '你好', opts: { farewell: false, media: [] },
  });
  assert.deepEqual(env.calls.deliver[1], {
    key: 'group:opts2', prompt: '退场', opts: { farewell: true, media: [] },
  });
  assert.equal(env.calls.deliver[2].opts.farewell, true);
  assert.equal(env.calls.deliver[2].opts.media, media);
  assert.equal(env.calls.evaluate.length, 0);
  assert.equal(env.social.pendingGuards.size, 0);
});

test('deliverPrompt 拒绝被捕获并记录 Error 与原始字符串两种文本', async () => {
  const env = makeEnv();
  const { scheduleSocialReply } = createSocialReplyScheduler(env.deps);
  env.control.deliverImpl = async () => { throw new Error('boom'); };
  scheduleSocialReply('group:err1', 'p', 1000, 2000, '错误');
  env.timerCallbacks.get(env.timerId(0))();
  await settle();
  assert.equal(env.calls.log.at(-1), '社交投递异常 group:err1: boom');
  env.control.deliverImpl = () => Promise.reject('plain-failure');
  scheduleSocialReply('group:err2', 'p', 1000, 2000, '错误');
  env.timerCallbacks.get(env.timerId(1))();
  await settle();
  assert.equal(env.calls.log.at(-1), '社交投递异常 group:err2: plain-failure');
});

test('守卫登记到 pendingGuards，触发时按对象移除并保持同 key 其它守卫', async () => {
  const env = makeEnv();
  const { scheduleSocialReply } = createSocialReplyScheduler(env.deps);
  const guard1 = { id: 'g1' };
  const guard2 = { id: 'g2' };
  scheduleSocialReply('group:g', 'p1', 1000, 2000, '守卫一', false, null, guard1);
  scheduleSocialReply('group:g', 'p2', 1000, 2000, '守卫二', false, null, guard2);
  scheduleSocialReply('group:none', 'p3', 1000, 2000, '无守卫');
  const guards = env.social.pendingGuards.get('group:g');
  assert.equal(guards.size, 2);
  assert.ok(guards.has(guard1));
  assert.ok(guards.has(guard2));
  assert.equal(env.social.pendingGuards.has('group:none'), false);
  const ids = env.calls.timers.map((t) => t.id);
  env.timerCallbacks.get(ids[0])();
  await settle();
  assert.equal(env.social.pendingGuards.get('group:g').size, 1);
  assert.ok(env.social.pendingGuards.get('group:g').has(guard2));
  assert.equal(env.calls.evaluate.length, 1);
  assert.equal(env.calls.evaluate[0].guard, guard1);
  assert.equal(env.calls.deliver.length, 1);
  env.timerCallbacks.get(ids[1])();
  await settle();
  assert.equal(env.social.pendingGuards.has('group:g'), false);
  assert.equal(env.calls.evaluate[1].guard, guard2);
  env.timerCallbacks.get(ids[2])();
  await settle();
  assert.equal(env.calls.evaluate.length, 2);
  assert.equal(env.calls.deliver.length, 3);
});

test('守卫复核使用触发时的 state/social，并计算最大有效消息时间', async () => {
  const env = makeEnv();
  const { scheduleSocialReply } = createSocialReplyScheduler(env.deps);
  env.setState({ sessions: { 'group:ctx': 'sess-old' } });
  env.social.states.set('group:ctx', { phase: 'idle' });
  env.social.recentMessages.set('group:ctx', [{ time: 100 }]);
  const guard = { id: 'ctx', cancelled: false };
  scheduleSocialReply('group:ctx', 'p', 1000, 2000, '复核', false, null, guard);
  env.setState({ sessions: { 'group:ctx': 'sess-new' } });
  env.social.states.set('group:ctx', { phase: 'active' });
  env.social.recentMessages.set('group:ctx', [
    { time: '1200' }, { time: 800 }, { time: 'oops' }, null, { time: 1500 }, { time: -1 },
  ]);
  env.timerCallbacks.get(env.timerId(0))();
  await settle();
  assert.equal(env.calls.evaluate.length, 1);
  assert.equal(env.calls.evaluate[0].guard, guard);
  assert.deepEqual(env.calls.evaluate[0].ctx, {
    cancelled: false,
    sessionExists: true,
    sessionId: 'sess-new',
    phase: 'active',
    latestMessageAt: 1500,
  });
  assert.equal(env.calls.deliver.length, 1);
});

test('守卫复核兼容缺失 state/sessions/会话，并严格判断 cancelled === true', async () => {
  const env = makeEnv();
  const { scheduleSocialReply } = createSocialReplyScheduler(env.deps);
  env.setState({});
  const guard = { cancelled: true };
  scheduleSocialReply('group:missing', 'p', 1000, 2000, '缺失', false, null, guard);
  env.timerCallbacks.get(env.timerId(0))();
  await settle();
  assert.deepEqual(env.calls.evaluate[0].ctx, {
    cancelled: true,
    sessionExists: false,
    sessionId: '',
    phase: '',
    latestMessageAt: 0,
  });
  env.social.states.set('group:truthy', {});
  const truthyGuard = { cancelled: 'true' };
  scheduleSocialReply('group:truthy', 'p', 1000, 2000, '真值', false, null, truthyGuard);
  env.timerCallbacks.get(env.timerId(1))();
  await settle();
  assert.deepEqual(env.calls.evaluate[1].ctx, {
    cancelled: false,
    sessionExists: true,
    sessionId: '',
    phase: '',
    latestMessageAt: 0,
  });
  assert.equal(env.calls.deliver.length, 2);
});

test('守卫复核不通过时丢弃投递并记录原因，同时完成清理', async () => {
  const env = makeEnv();
  const { scheduleSocialReply } = createSocialReplyScheduler(env.deps);
  env.social.states.set('group:stale', { phase: 'active' });
  const guard = { id: 'stale', cancelled: false };
  env.control.nextVerdict = (g) => {
    assert.equal(g, guard);
    return { ok: false, reason: '会话已重置' };
  };
  scheduleSocialReply('group:stale', 'p', 1000, 2000, '主动开话题', false, null, guard);
  env.timerCallbacks.get(env.timerId(0))();
  await settle();
  assert.equal(env.calls.deliver.length, 0);
  assert.deepEqual(env.calls.log, [
    '社交模式：主动开话题 group:stale，延迟 1s 后投递',
    '社交模式：丢弃过时的主动开话题 group:stale（会话已重置）',
  ]);
  assert.equal(env.social.pendingTimers.has('group:stale'), false);
  assert.equal(env.social.pendingGuards.has('group:stale'), false);
});

test('所有状态读写都走注入的 social 对象与 Map 属性', () => {
  const env = makeEnv();
  const { scheduleSocialReply } = createSocialReplyScheduler(env.deps);
  const customTimers = new Map();
  env.social.pendingTimers = customTimers;
  scheduleSocialReply('group:inject', 'p', 1000, 2000, '注入');
  assert.equal(env.social.pendingTimers, customTimers);
  assert.equal(customTimers.size, 1);
  assert.ok(customTimers.get('group:inject').has(env.timerId(0)));
});

test('未注入 setTimeout 时回退到全局定时器', () => {
  const env = makeEnv();
  const original = globalThis.setTimeout;
  const seen = [];
  globalThis.setTimeout = (cb, ms) => { seen.push(ms); return 999; };
  try {
    const { scheduleSocialReply } = createSocialReplyScheduler({ ...env.deps, setTimeout: undefined });
    scheduleSocialReply('group:global', 'p', 1000, 2000, '默认时钟');
    assert.deepEqual(seen, [1000]);
  } finally {
    globalThis.setTimeout = original;
  }
});

let passed = 0;
const failed = [];
for (const { name, fn } of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
  } catch (error) {
    failed.push({ name, error });
    console.error(`not ok - ${name}`);
    console.error(error?.stack ?? error);
  }
}
console.log(`\n${passed}/${tests.length} passed`);
if (failed.length) process.exitCode = 1;
