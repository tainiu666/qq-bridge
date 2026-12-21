// 离线合成验收：情绪历史趋势（src/emotion/history.js）
// 只使用合成数据，不联网、不读写任何真实状态。运行：node scripts/test-emotion-31-history.mjs
import assert from 'node:assert/strict';
import {
  DAY_MS, HOUR_MS, TREND_MAX_POINTS, TREND_REASON_MAX_CHARS,
  appendTrend, normalizeTrend, trendWindow, detectAnomalies
} from '../src/emotion/history.js';

const T0 = Date.UTC(2026, 5, 1, 12, 0, 0);
const r2 = (v) => Math.round(v * 100) / 100;

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('ok - ' + name);
  } catch (err) {
    failures.push({ name, err });
    console.log('not ok - ' + name);
  }
}

test('normalizeTrend 群历史：坏条目过滤、排序去重、旧字段与旧刻度兼容', () => {
  const raw = deepFreeze([
    { at: T0 - 60000, valence: 0.4 },
    { at: T0 - 120000, valence: '0.2' },
    { t: T0 - 180000, v: 50 },
    null, 42, 'x', { at: 'not-a-time', valence: 0.5 }, { at: T0 - 240000 },
    { at: T0 - 60000, valence: -0.3 }
  ]);
  const out = normalizeTrend(raw, T0);
  assert.equal(out.length, 3);
  assert.deepEqual(out.map((p) => p.at), [T0 - 180000, T0 - 120000, T0 - 60000]);
  assert.deepEqual(out.map((p) => p.valence), [0.5, 0.2, -0.3]);
  for (const p of out) assert.deepEqual(Object.keys(p), ['at', 'valence']);
  assert.equal(raw.length, 9);
  assert.equal(raw[0].valence, 0.4);
});

test('normalizeTrend 支持包装对象与非数组输入', () => {
  const wrapped = normalizeTrend({ points: [{ at: T0 - 1000, valence: 0.1 }] }, T0);
  assert.equal(wrapped.length, 1);
  assert.equal(wrapped[0].valence, 0.1);
  assert.deepEqual(normalizeTrend(null, T0), []);
  assert.deepEqual(normalizeTrend('oops', T0), []);
  assert.deepEqual(normalizeTrend(undefined), []);
  assert.deepEqual(normalizeTrend([], T0), []);
});

test('normalizeTrend 个人历史：缺失维度补齐、范围夹取、reason 截断', () => {
  const raw = deepFreeze([
    { at: T0 - 300000, affinity: 80, grudge: 5, trust: 70, intimacy: 40, reason: '  一起打游戏   很开心  ' },
    { at: T0 - 120000, affinity: '75', reason: '被夸' },
    { at: T0 - 60000, affinity: 120, grudge: -5, trust: 0, intimacy: 50, reason: '超长'.repeat(40) }
  ]);
  const out = normalizeTrend(raw, T0);
  assert.equal(out.length, 3);
  assert.deepEqual(out[0], { at: T0 - 300000, affinity: 80, grudge: 5, trust: 70, intimacy: 40, reason: '一起打游戏 很开心' });
  assert.deepEqual(out[1], { at: T0 - 120000, affinity: 75, grudge: 5, trust: 70, intimacy: 40, reason: '被夸' });
  assert.equal(out[2].affinity, 100);
  assert.equal(out[2].grudge, 0);
  assert.equal(out[2].trust, 0);
  assert.equal(out[2].intimacy, 50);
  assert.equal(out[2].reason.length, TREND_REASON_MAX_CHARS);
  for (const p of out) assert.deepEqual(Object.keys(p), ['at', 'affinity', 'grudge', 'trust', 'intimacy', 'reason']);
});

test('normalizeTrend 兼容旧元组记录', () => {
  const group = normalizeTrend([[T0 - 3000, 0.25], [T0 - 2000, 40]], T0);
  assert.deepEqual(group, [{ at: T0 - 3000, valence: 0.25 }, { at: T0 - 2000, valence: 0.4 }]);
  const person = normalizeTrend([[T0 - 3000, 60, 10, 55, 20, '旧记录']], T0);
  assert.deepEqual(person, [{ at: T0 - 3000, affinity: 60, grudge: 10, trust: 55, intimacy: 20, reason: '旧记录' }]);
});

test('normalizeTrend 幂等且不改入参', () => {
  const raw = deepFreeze([
    { at: T0 - 2 * DAY_MS, affinity: 70, grudge: 0, trust: 60, intimacy: 30, reason: 'a' },
    { at: T0 - 5 * HOUR_MS, affinity: 72, grudge: 1, trust: 61, intimacy: 31, reason: 'b' },
    { at: T0 - 30 * 60000, affinity: 75, grudge: 0, trust: 62, intimacy: 32, reason: 'c' }
  ]);
  const once = normalizeTrend(raw, T0);
  const twice = normalizeTrend(deepFreeze(once), T0);
  assert.deepEqual(twice, once);
  assert.equal(raw.length, 3);
});

test('normalizeTrend 分级采样：1h 全量 / 15 分钟 / 2 小时 / 12 小时 / 30 天淘汰', () => {
  const raw = deepFreeze([
    { at: T0 - HOUR_MS, valence: 0.1 },
    { at: T0 - 4 * 60000, valence: 0.2 },
    { at: T0 - 2 * HOUR_MS, valence: 0.3 },
    { at: T0 - (2 * HOUR_MS + 5 * 60000), valence: 0.4 },
    { at: T0 - 3 * HOUR_MS, valence: 0.5 },
    { at: T0 - 2 * DAY_MS, valence: 0.6 },
    { at: T0 - (2 * DAY_MS + HOUR_MS), valence: 0.7 },
    { at: T0 - 10 * DAY_MS, valence: 0.8 },
    { at: T0 - (10 * DAY_MS + HOUR_MS), valence: 0.9 },
    { at: T0 - 30 * DAY_MS, valence: 0.45 },
    { at: T0 - 30 * DAY_MS - 1, valence: -0.9 }
  ]);
  const out = normalizeTrend(raw, T0);
  const ages = out.map((p) => T0 - p.at);
  const expected = [30 * DAY_MS, 10 * DAY_MS, 2 * DAY_MS, 3 * HOUR_MS, 2 * HOUR_MS, HOUR_MS, 4 * 60000];
  assert.deepEqual(ages, expected);
  const byAge = new Map(out.map((p) => [T0 - p.at, p.valence]));
  assert.equal(byAge.get(2 * HOUR_MS), 0.3);
  assert.equal(byAge.get(2 * DAY_MS), 0.6);
  assert.equal(byAge.get(10 * DAY_MS), 0.8);
  assert.equal(byAge.get(30 * DAY_MS), 0.45);
});

test('normalizeTrend 容量上限：保留最新 TREND_MAX_POINTS 条', () => {
  const n = TREND_MAX_POINTS + 50;
  const raw = deepFreeze(Array.from({ length: n }, (_, i) => ({
    at: T0 - (n - 1 - i) * 1000,
    valence: -1 + (2 * i) / (n - 1)
  })));
  const out = normalizeTrend(raw, T0);
  assert.equal(out.length, TREND_MAX_POINTS);
  assert.equal(out[out.length - 1].at, T0);
  assert.equal(out[0].at, T0 - (TREND_MAX_POINTS - 1) * 1000);
  for (let i = 1; i < out.length; i++) assert.ok(out[i].at > out[i - 1].at);
  assert.ok(out.every((p) => p.valence >= -1 && p.valence <= 1));
});

test('appendTrend 群：纯函数、追加、同刻覆盖、乱序仍排序', () => {
  const base = deepFreeze([{ at: T0 - 2 * HOUR_MS, valence: 0.1 }]);
  const r1 = appendTrend(base, { at: T0 - 60000, valence: 0.3 });
  assert.equal(base.length, 1);
  assert.deepEqual(r1.map((p) => p.at), [T0 - 2 * HOUR_MS, T0 - 60000]);
  assert.equal(r1[1].valence, 0.3);
  const r2 = appendTrend(deepFreeze(r1), { at: T0 - 60000, valence: 0.5 });
  assert.equal(r2.length, 2);
  assert.equal(r2[1].valence, 0.5);
  const r3 = appendTrend(deepFreeze(r2), { at: T0 - 300000, valence: 0.2 });
  assert.deepEqual(r3.map((p) => p.at), [T0 - 2 * HOUR_MS, T0 - 300000, T0 - 60000]);
  assert.deepEqual(r3.map((p) => p.valence), [0.1, 0.2, 0.5]);
});

test('appendTrend 个人：缺省历史、坏点忽略、不匹配形态忽略', () => {
  assert.deepEqual(appendTrend(null, { at: T0 - 1000, valence: 0.2 }), [{ at: T0 - 1000, valence: 0.2 }]);
  const first = appendTrend([], { at: T0 - 100000, affinity: 70, grudge: 1, trust: 85, intimacy: 30, reason: 'a' });
  assert.equal(first.length, 1);
  const second = appendTrend(deepFreeze(first), { at: T0 - 50000, affinity: 72, grudge: 0, trust: 84, intimacy: 31, reason: 'b' });
  assert.equal(second.length, 2);
  assert.deepEqual(second.map((p) => p.affinity), [70, 72]);
  assert.deepEqual(appendTrend(deepFreeze(second), { at: T0 - 10000, valence: 0.3 }), second);
  assert.deepEqual(appendTrend(deepFreeze(second), { valence: 0.3 }), second);
  assert.deepEqual(appendTrend(deepFreeze([{ at: T0 - 1000, valence: 0.1 }]), null).length, 1);
});

test('appendTrend 兼容旧 history 并保持紧凑', () => {
  const legacy = deepFreeze([{ t: T0 - 3 * DAY_MS, v: 20 }, { t: T0 - 2 * DAY_MS, v: 30 }]);
  const out = appendTrend(legacy, { at: T0, valence: 0.6 });
  assert.deepEqual(out.map((p) => [p.at, p.valence]), [
    [T0 - 3 * DAY_MS, 0.2], [T0 - 2 * DAY_MS, 0.3], [T0, 0.6]
  ]);
});

test('trendWindow 窗口过滤：1h / 24h / 7d / 30d 与默认回退', () => {
  const ages = [10 * 60000, HOUR_MS, 2 * HOUR_MS, 20 * HOUR_MS, 3 * DAY_MS, 10 * DAY_MS, 30 * DAY_MS, 30 * DAY_MS + 1];
  const raw = deepFreeze(ages.map((age, i) => ({ at: T0 - age, valence: r2(-0.3 + i * 0.1) })));
  const all = normalizeTrend(raw, T0);
  assert.equal(all.length, 7);
  const w1h = trendWindow(raw, '1h', T0);
  const w24h = trendWindow(raw, '24h', T0);
  const w7d = trendWindow(raw, '7d', T0);
  const w30d = trendWindow(raw, '30d', T0);
  assert.equal(w1h.length, 2);
  assert.equal(w24h.length, 4);
  assert.equal(w7d.length, 5);
  assert.equal(w30d.length, 7);
  assert.deepEqual(w30d, all);
  assert.deepEqual(trendWindow(raw, 'bogus', T0), w24h);
  assert.deepEqual(trendWindow(raw, '1d', T0), w24h);
  assert.deepEqual(trendWindow(raw, undefined, T0), w24h);
  for (const [win, span] of [[w1h, HOUR_MS], [w24h, DAY_MS], [w7d, 7 * DAY_MS], [w30d, 30 * DAY_MS]]) {
    for (const p of win) assert.ok(p.at >= T0 - span && p.at <= T0);
    for (let i = 1; i < win.length; i++) assert.ok(win[i].at > win[i - 1].at);
  }
  assert.deepEqual(trendWindow([], '24h', T0), []);
  assert.deepEqual(trendWindow(null, '24h', T0), []);
});

test('detectAnomalies：群情绪长期饱和（高位/低位）', () => {
  const high = Array.from({ length: 6 }, (_, i) => ({ at: T0 - (5 - i) * DAY_MS, valence: 0.95 }));
  const alertsHigh = detectAnomalies({ history: deepFreeze(high), members: [], events: [], now: T0 });
  assert.ok(alertsHigh.some((a) => a.includes('群情绪') && a.includes('饱和') && a.includes('高位')));
  const low = Array.from({ length: 6 }, (_, i) => ({ at: T0 - (5 - i) * DAY_MS, valence: -0.93 }));
  const alertsLow = detectAnomalies({ history: deepFreeze(low), events: [], now: T0 });
  assert.ok(alertsLow.some((a) => a.includes('群情绪') && a.includes('低位')));
  const short = Array.from({ length: 4 }, (_, i) => ({ at: T0 - (3 - i) * (6 * HOUR_MS), valence: 0.95 }));
  assert.deepEqual(detectAnomalies({ history: deepFreeze(short), events: [], now: T0 }), []);
});

test('detectAnomalies：成员指标长期饱和且不含 reason 原文', () => {
  const history = deepFreeze(Array.from({ length: 10 }, (_, i) => ({
    at: T0 - (9 - i) * (12 * HOUR_MS),
    affinity: 96 + (i % 3),
    grudge: 2,
    trust: 80,
    intimacy: 60,
    reason: '原文秘密不能出现'
  })));
  const alerts = detectAnomalies({ history: [], members: [{ userId: 'u-1001', history }], events: [], now: T0 });
  assert.ok(alerts.some((a) => a.includes('u-1001') && a.includes('好感') && a.includes('饱和')));
  assert.ok(alerts.every((a) => !a.includes('原文秘密')));
  const short = deepFreeze(Array.from({ length: 4 }, (_, i) => ({
    at: T0 - (3 - i) * (12 * HOUR_MS), affinity: 99, grudge: 0, trust: 50, intimacy: 50, reason: 'x'
  })));
  const shortAlerts = detectAnomalies({ history: [], members: [{ userId: 'u-1002', history: short }], events: [], now: T0 });
  assert.ok(shortAlerts.every((a) => !a.includes('饱和')));
});

test('detectAnomalies：同消息重复计分与大幅扣分，且不泄露原文/messageId', () => {
  const events = deepFreeze([
    { id: 'insult', w: 1.2, at: T0 - 6000, messageId: 'm-dup-原文1', affinityChange: -4, text: '绝密原文甲', reason: '原文原因甲' },
    { id: 'insult', w: 1.2, at: T0 - 5000, messageId: 'm-dup-原文1', affinityChange: -4, text: '绝密原文乙' },
    { id: 'insult', w: 2.0, at: T0 - 4000, messageId: 'm-big-原文2', affinityChange: -12, text: '绝密原文丙' },
    { id: 'praise', w: 1.0, at: T0 - 3000, messageId: 'm-zero', affinityChange: 0 },
    { id: 'praise', w: 1.0, at: T0 - 2000, messageId: 'm-zero', affinityChange: 0 },
    { id: 'hug', w: 1.0, at: T0 - 1000, messageId: 'm-plus', affinityChange: 3 }
  ]);
  const alerts = detectAnomalies({ history: [], members: [], events, now: T0 });
  const dup = alerts.filter((a) => a.includes('重复计分'));
  const big = alerts.filter((a) => a.includes('大幅扣分'));
  assert.equal(dup.length, 1);
  assert.ok(dup[0].includes('2 次') && dup[0].includes('-8'));
  assert.equal(big.length, 1);
  assert.ok(big[0].includes('-12'));
  for (const a of alerts) {
    assert.equal(typeof a, 'string');
    assert.ok(/[\u4e00-\u9fff]/.test(a));
    assert.ok(!a.includes('绝密原文'));
    assert.ok(!a.includes('原文原因'));
    assert.ok(!a.includes('m-dup'));
    assert.ok(!a.includes('m-big'));
  }
});

test('detectAnomalies：成员好感短时骤降告警且不含 reason', () => {
  const history = deepFreeze([
    { at: T0 - 3 * HOUR_MS, affinity: 80, grudge: 10, trust: 70, intimacy: 40, reason: '平静' },
    { at: T0 - 2 * HOUR_MS, affinity: 62, grudge: 30, trust: 64, intimacy: 38, reason: '绝密原文原因' }
  ]);
  const alerts = detectAnomalies({ history: [], members: [{ userId: 'u-2002', history }], events: [], now: T0 });
  const drop = alerts.filter((a) => a.includes('骤降'));
  assert.equal(drop.length, 1);
  assert.ok(drop[0].includes('u-2002') && drop[0].includes('18') && drop[0].includes('80') && drop[0].includes('62'));
  assert.ok(alerts.every((a) => !a.includes('绝密原文原因')));
});

test('detectAnomalies：正常数据与空入参返回空数组', () => {
  const alerts = detectAnomalies({
    history: deepFreeze([{ at: T0 - HOUR_MS, valence: 0.2 }, { at: T0, valence: 0.3 }]),
    members: deepFreeze([{
      userId: 'u-1',
      history: [{ at: T0 - HOUR_MS, affinity: 50, grudge: 0, trust: 50, intimacy: 20, reason: '正常' }]
    }]),
    events: deepFreeze([{ id: 'praise', w: 1, at: T0 - 1000, messageId: 'm-ok', affinityChange: 3 }]),
    now: T0
  });
  assert.deepEqual(alerts, []);
  assert.deepEqual(detectAnomalies(), []);
  assert.deepEqual(detectAnomalies({}), []);
});

if (failures.length) {
  for (const f of failures) {
    console.error('\n[FAIL] ' + f.name);
    console.error(f.err && f.err.stack ? f.err.stack : f.err);
  }
  console.log('\n失败 ' + failures.length + ' 项，通过 ' + passed + ' 项');
  process.exitCode = 1;
} else {
  console.log('\n全部通过：' + passed + ' 项（离线合成数据，未读写真实状态）');
}
