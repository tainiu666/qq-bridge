// 离线合成验收：只依赖本地纯函数模块，不访问网络、服务、配置或真实状态。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeGrowth,
  advanceGrowth,
  growthView,
  STAGES,
  POSITIVE_STAGES,
  COLD_STAGES,
  REPAIR_STAGES,
  MAX_TIMELINE,
  MAX_DAILY_GAIN,
} from '../src/emotion/adapt.js';

const DAY = 86400000;
const BASE = Date.UTC(2026, 0, 1, 12, 0, 0);
const day = (n) => BASE + n * DAY;

test('normalizeGrowth: 空值与脏数据给出干净默认状态，且不修改入参', () => {
  const empty = normalizeGrowth(null, BASE);
  assert.equal(empty.stage, '陌生人');
  assert.equal(empty.days, 0);
  assert.equal(empty.score, 5);
  assert.equal(empty.harm, 0);
  assert.equal(empty.repair, 0);
  assert.deepEqual(empty.preferences, { art: 0, sing: 0, voice: 0, sticker: 0 });
  assert.equal(empty.timeline.length, 1);
  assert.equal(empty.timeline[0].stage, '陌生人');
  assert.equal(empty.timeline[0].at, BASE);

  const raw = {
    score: 200,
    harm: -5,
    repair: 999,
    days: '7',
    stability: 9,
    preferences: { art: 2, sing: -3, voice: 'x' },
    timeline: 'broken',
    createdAt: BASE - DAY,
  };
  const snapshot = JSON.stringify(raw);
  const clean = normalizeGrowth(raw, BASE);
  assert.equal(JSON.stringify(raw), snapshot, '不应修改入参');
  assert.equal(clean.score, 100);
  assert.equal(clean.harm, 0);
  assert.equal(clean.repair, 100);
  assert.equal(clean.days, 7);
  assert.equal(clean.stability, 1);
  assert.deepEqual(clean.preferences, { art: 1, sing: -1, voice: 0, sticker: 0 });
  assert.equal(clean.timeline.length, 1);
  // repair=100 且无伤害：按修复进度判定为重建期
  assert.equal(clean.stage, '重建');
  assert.equal(clean.createdAt, BASE - DAY);
  assert.ok(STAGES.includes(clean.stage));
});

test('advanceGrowth: 同一日历日只计一次互动天数，跨日才累加', () => {
  let s = normalizeGrowth(null, BASE);
  s = advanceGrowth(s, { at: day(0) + 1000, events: [{ id: 'praise_work', w: 1 }, { id: 'feedback', w: 1 }] });
  assert.equal(s.days, 1);
  const scoreAfterFirst = s.score;
  s = advanceGrowth(s, { at: day(0) + 60000 * 10, events: [{ id: 'praise_work', w: 1 }] });
  assert.equal(s.days, 1);
  assert.ok(s.score > scoreAfterFirst);
  s = advanceGrowth(s, { at: day(1), events: [{ id: 'feedback', w: 1 }] });
  assert.equal(s.days, 2);
  // 没有互动的推进不计天数
  s = advanceGrowth(s, { at: day(2) });
  s = advanceGrowth(s, { at: day(3) });
  assert.equal(s.days, 2);
});

test('advanceGrowth: 每日限刷与重复事件递减', () => {
  const spam = advanceGrowth(normalizeGrowth(null, BASE), {
    at: day(0) + 1000,
    events: Array.from({ length: 30 }, () => ({ id: 'praise_work', w: 1 })),
  });
  const spamGain = spam.score - 5;
  assert.ok(spamGain <= MAX_DAILY_GAIN + 1e-9, `单日增益应受限，实际 ${spamGain}`);
  assert.ok(spamGain > 0);

  const first = advanceGrowth(normalizeGrowth(null, BASE), {
    at: day(0) + 1000,
    events: [{ id: 'praise_work', w: 1 }],
  });
  const gain1 = first.score - 5;
  const second = advanceGrowth(first, {
    at: day(0) + 2000,
    events: [{ id: 'praise_work', w: 1 }],
  });
  const gain2 = second.score - first.score;
  assert.ok(gain1 > 0);
  assert.ok(gain2 < gain1, `同事件重复应递减：${gain2} < ${gain1}`);
  assert.ok(spamGain > gain1);

  // 次日计数重置，同样的互动能重新拿满
  const nextDay = advanceGrowth(second, {
    at: day(1) + 1000,
    events: [{ id: 'praise_work', w: 1 }],
  });
  assert.ok(nextDay.score - second.score > gain2);
});

test('advanceGrowth: 高质量与高稳定性推进更快，阶段沿正向阶梯上升', () => {
  const run = (days, opts) => {
    let s = normalizeGrowth(null, BASE);
    const stages = [];
    for (let d = 0; d < days; d++) {
      s = advanceGrowth(s, {
        at: day(d),
        events: [{ id: 'praise_work', w: 1 }, { id: 'feedback', w: 1 }],
        ...opts,
      });
      stages.push(s.stage);
    }
    return { s, stages };
  };
  const rich = run(12, { empathy: 0.8, affinity: 0.8, bond: 0.6 });
  const poor = run(12, { empathy: 0.1, affinity: 0.1, bond: 0 });
  assert.equal(rich.s.days, 12);
  assert.equal(poor.s.days, 12);
  assert.ok(rich.s.score > poor.s.score);
  assert.ok(rich.s.stability > poor.s.stability);
  assert.equal(rich.s.stage, '特别在意');
  assert.ok(POSITIVE_STAGES.indexOf(rich.s.stage) > POSITIVE_STAGES.indexOf(poor.s.stage));
  const seen = [...new Set(rich.stages)];
  for (let i = 1; i < seen.length; i++) {
    assert.ok(POSITIVE_STAGES.indexOf(seen[i]) > POSITIVE_STAGES.indexOf(seen[i - 1]), `阶段应只升不降：${seen}`);
  }
  assert.ok(rich.s.timeline.length >= 2);
  assert.ok(rich.s.timeline.every((e) => STAGES.includes(e.stage) && e.reason.length > 0 && Number.isFinite(e.at)));
});

test('advanceGrowth: 伤害累积进入冷阶段，正面互动不能越过修复边界', () => {
  let s = advanceGrowth(normalizeGrowth(null, BASE), {
    at: day(0),
    events: [{ id: 'insult', w: 1 }, { id: 'insult', w: 1 }],
  });
  assert.ok(s.harm >= 24 - 1e-9);
  assert.equal(s.stage, '警惕');
  assert.ok(COLD_STAGES.includes(s.stage));

  const harmBefore = s.harm;
  s = advanceGrowth(s, { at: day(1), events: [{ id: 'praise_work', w: 1 }, { id: 'hug', w: 1 }] });
  assert.ok(s.harm >= harmBefore - 0.5 - 1e-9, '正面互动不应消除伤害');
  assert.ok(COLD_STAGES.includes(s.stage), `伤害未修复不应回到正向阶段，实际 ${s.stage}`);
  const coldView = growthView(s, day(1));
  assert.ok(COLD_STAGES.includes(coldView.stage) || REPAIR_STAGES.includes(coldView.stage));
  assert.match(coldView.prompt, /修复/);
  assert.match(coldView.prompt, /边界/);

  // 怨气信号同样累积伤害并压低稳定性
  const grudge = advanceGrowth(normalizeGrowth(null, BASE), { at: day(0), grudge: 1 });
  assert.ok(grudge.harm >= 18 - 1e-9);
  assert.equal(grudge.stage, '警惕');

  // 严重伤害进入厌烦
  let angry = normalizeGrowth(null, BASE);
  for (let i = 0; i < 3; i++) {
    angry = advanceGrowth(angry, { at: day(0) + i, events: [{ id: 'insult', w: 2 }] });
  }
  assert.ok(angry.harm >= 60);
  assert.equal(angry.stage, '厌烦');
});

test('advanceGrowth: 修复信号推进 缓和→重建，伴随时间衰减最终回到正向阶段', () => {
  let s = advanceGrowth(normalizeGrowth(null, BASE), {
    at: day(0),
    events: [{ id: 'insult', w: 1 }, { id: 'insult', w: 1 }],
  });
  assert.equal(s.stage, '警惕');
  const harmAfterInsult = s.harm;

  s = advanceGrowth(s, { at: day(1), repair: 0.6, events: [{ id: 'apology', w: 1 }] });
  assert.ok(s.harm < harmAfterInsult);
  assert.ok(s.repair > 0);
  assert.equal(s.stage, '缓和');
  assert.ok(s.timeline.some((e) => e.stage === '缓和' && /修复/.test(e.reason)));

  s = advanceGrowth(s, { at: day(2), repair: 0.3 });
  assert.equal(s.harm, 0);
  assert.equal(s.stage, '重建');
  assert.match(growthView(s, day(2)).prompt, /修复/);

  let returned = false;
  for (let d = 3; d < 25; d++) {
    s = advanceGrowth(s, { at: day(d) });
    if (POSITIVE_STAGES.includes(s.stage)) {
      returned = true;
      break;
    }
  }
  assert.ok(returned, `修复进度衰减后应回到正向阶段，实际 ${s.stage}`);
  assert.ok(s.repair < 20, `回到正向阶段时修复进度应回落到阈值以下，实际 ${s.repair}`);
  assert.equal(s.harm, 0);
  for (let d = 25; d < 60 && s.repair > 0; d++) s = advanceGrowth(s, { at: day(d) });
  assert.equal(s.repair, 0, '继续衰减后修复进度应归零');
});

test('advanceGrowth: 长期不互动会衰减分数、稳定性与阶段', () => {
  let s = normalizeGrowth(null, BASE);
  for (let d = 0; d < 10; d++) {
    s = advanceGrowth(s, {
      at: day(d),
      events: [{ id: 'praise_work', w: 1 }, { id: 'feedback', w: 1 }],
      empathy: 0.8,
      affinity: 0.8,
      bond: 0.6,
    });
  }
  assert.equal(s.stage, '特别在意');
  const before = { score: s.score, stability: s.stability, pref: s.preferences.art };
  const after = advanceGrowth(s, { at: day(10) + 30 * DAY });
  assert.ok(after.score < before.score);
  assert.ok(after.stability < before.stability);
  assert.ok(POSITIVE_STAGES.indexOf(after.stage) < POSITIVE_STAGES.indexOf(s.stage));
  assert.ok(after.days === s.days, '单纯时间流逝不增加互动天数');

  // growthView 按 at 投影衰减，但不落盘不改状态
  const snapshot = JSON.stringify(s);
  const view = growthView(s, day(10) + 30 * DAY);
  assert.equal(JSON.stringify(s), snapshot, 'growthView 不应修改状态');
  assert.ok(POSITIVE_STAGES.indexOf(view.stage) < POSITIVE_STAGES.indexOf(s.stage));
  assert.equal(view.stage, after.stage);
});

test('偏好随画图/唱歌/语音/表情反馈变化，并影响倍率', () => {
  const base = normalizeGrowth(null, BASE);
  const liked = advanceGrowth(base, {
    at: day(0),
    events: [
      { id: 'art_like', w: 1 },
      { id: 'art_like', w: 1 },
      { id: 'sing_like', w: 1 },
      { id: 'voice_like', w: 2 },
      { id: 'sticker_like', w: 2 },
    ],
  });
  assert.ok(liked.preferences.art > 0);
  assert.ok(liked.preferences.sing > 0);
  assert.ok(liked.preferences.voice > 0);
  assert.ok(liked.preferences.sticker > 0);

  const disliked = advanceGrowth(base, {
    at: day(0),
    events: [
      { id: 'art_dislike', w: 1 },
      { id: 'sing_dislike', w: 1 },
      { id: 'voice_dislike', w: 1 },
      { id: 'sticker_dislike', w: 1 },
    ],
  });
  assert.ok(disliked.preferences.art < 0);
  assert.ok(disliked.preferences.sing < 0);
  assert.ok(disliked.preferences.voice < 0);
  assert.ok(disliked.preferences.sticker < 0);

  // 相同关系底子下，偏好高的倍率更高
  const neutral = normalizeGrowth({ score: 60, stability: 0.5, days: 5 }, BASE);
  const neutralView = growthView(neutral, BASE);
  const prefHigh = growthView(
    normalizeGrowth(
      { ...neutral, preferences: { art: 0, sing: 0, voice: 0.8, sticker: 0.8 } },
      BASE,
    ),
    BASE,
  );
  const prefLow = growthView(
    normalizeGrowth(
      { ...neutral, preferences: { art: 0, sing: 0, voice: -0.8, sticker: -0.8 } },
      BASE,
    ),
    BASE,
  );
  assert.ok(prefHigh.voice > neutralView.voice);
  assert.ok(prefHigh.sticker > neutralView.sticker);
  assert.ok(prefLow.voice < neutralView.voice);
  assert.ok(prefLow.sticker < neutralView.sticker);
  assert.ok(prefHigh.voice <= 1.3 && prefHigh.sticker <= 1.3);
  assert.ok(prefLow.voice >= 0.7 && prefLow.sticker >= 0.7);
});

test('growthView: 字段完整、倍率范围 0.7..1.3、中文提示不含事件标识', () => {
  const state = growSample();
  const view = growthView(state, state.updatedAt);
  assert.deepEqual(
    Object.keys(view).sort(),
    ['days', 'initiative', 'preferences', 'prompt', 'reason', 'stage', 'sticker', 'timeline', 'voice'].sort(),
  );
  assert.ok(STAGES.includes(view.stage));
  assert.equal(typeof view.days, 'number');
  assert.ok(Array.isArray(view.timeline));
  assert.equal(typeof view.reason, 'string');
  assert.ok(view.reason.length > 0);
  assert.equal(typeof view.prompt, 'string');
  assert.match(view.prompt, /[\u4e00-\u9fa5]/);
  assert.ok(!/[a-z_]+\.[a-z]+|[a-z]+_[a-z]+/.test(view.prompt), '提示不应包含事件英文标识');
  assert.match(view.prompt, /关系阶段/);
  assert.match(view.prompt, /偏好/);
  for (const key of ['initiative', 'sticker', 'voice']) {
    assert.equal(typeof view[key], 'number');
    assert.ok(Number.isFinite(view[key]));
    assert.ok(view[key] >= 0.7 && view[key] <= 1.3, `${key}=${view[key]} 应在 0.7..1.3`);
  }
  for (const key of ['art', 'sing', 'voice', 'sticker']) {
    assert.ok(Math.abs(view.preferences[key] - state.preferences[key]) < 0.001);
  }

  // 极端状态倍率仍被夹在范围内
  const extremeHot = growthView(
    normalizeGrowth(
      { score: 100, stability: 1, days: 100, preferences: { art: 1, sing: 1, voice: 1, sticker: 1 } },
      BASE,
    ),
    BASE,
  );
  const extremeCold = growthView(
    normalizeGrowth(
      { score: 0, harm: 100, stability: 0, days: 0, preferences: { art: -1, sing: -1, voice: -1, sticker: -1 } },
      BASE,
    ),
    BASE,
  );
  for (const viewX of [extremeHot, extremeCold]) {
    for (const key of ['initiative', 'sticker', 'voice']) {
      assert.ok(viewX[key] >= 0.7 && viewX[key] <= 1.3, `${key}=${viewX[key]}`);
    }
  }
  assert.equal(extremeHot.stage, '特别在意');
  assert.equal(extremeCold.stage, '厌烦');
  assert.match(extremeCold.prompt, /边界/);
});

test('时间线上限、输入不可变与非法输入容错', () => {
  let s = normalizeGrowth(null, BASE);
  for (let d = 0; d < 80; d++) {
    if (d % 2 === 0) {
      s = advanceGrowth(s, { at: day(d), events: [{ id: 'insult', w: 2 }] });
    } else {
      s = advanceGrowth(s, { at: day(d), events: [{ id: 'apology', w: 1 }], repair: 1 });
    }
  }
  assert.ok(s.timeline.length <= MAX_TIMELINE, `时间线超限：${s.timeline.length}`);
  assert.ok(s.timeline.every((e) => STAGES.includes(e.stage) && typeof e.reason === 'string' && e.reason.length > 0 && Number.isFinite(e.at)));
  for (let i = 1; i < s.timeline.length; i++) {
    assert.ok(s.timeline[i].at >= s.timeline[i - 1].at);
  }
  assert.ok(growthView(s, day(80)).timeline.length <= MAX_TIMELINE);

  // 不修改 prev 与 events
  const prev = normalizeGrowth({ score: 30, days: 3 }, BASE);
  const events = [{ id: 'praise_work', w: 1 }, { id: 'art_like', w: 2 }];
  const prevSnapshot = JSON.stringify(prev);
  const eventsSnapshot = JSON.stringify(events);
  const next = advanceGrowth(prev, { at: BASE + 5000, events, empathy: 0.5, affinity: 0.5, bond: 0.5 });
  assert.equal(JSON.stringify(prev), prevSnapshot);
  assert.equal(JSON.stringify(events), eventsSnapshot);
  assert.notEqual(next, prev);
  assert.ok(next.days === 4);

  // 未知事件、负权重、空事件、坏信号都安全处理
  const weird = advanceGrowth(prev, {
    at: BASE + 1000,
    events: [null, undefined, 42, {}, { id: 'unknown_event', w: 1 }, { id: 'praise_work', w: -5 }],
    empathy: 'bad',
    affinity: null,
    grudge: undefined,
    bond: NaN,
    repair: -1,
  });
  assert.equal(weird.days, 3);
  assert.equal(weird.score, prev.score);
  assert.equal(weird.harm, 0);
  assert.ok(STAGES.includes(weird.stage));

  // 缺失 options / at 也不崩
  const noArgs = advanceGrowth(prev);
  assert.ok(STAGES.includes(noArgs.stage));
  assert.equal(growthView(prev, BASE).stage, prev.stage);
  assert.ok(STAGES.includes(growthView(prev).stage));
});

function growSample() {
  let s = normalizeGrowth(null, BASE);
  for (let d = 0; d < 10; d++) {
    s = advanceGrowth(s, {
      at: day(d),
      events: [{ id: 'praise_work', w: 1 }, { id: 'feedback', w: 1 }, { id: 'voice_like', w: 1 }],
      empathy: 0.6,
      affinity: 0.6,
      bond: 0.4,
    });
  }
  return s;
}
