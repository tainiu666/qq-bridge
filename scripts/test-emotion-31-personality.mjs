// 情绪 v3.1 · 人格八维离线合成验收（不发网络、不碰真实状态）
import test from 'node:test';
import assert from 'node:assert/strict';
import personality, {
  normalizeTraits,
  growTraits,
  projectMood,
  traitFactors,
  TRAIT_KEYS,
  MOOD_KEYS,
  TRAIT_DEFAULT,
  TRAIT_BASELINE_RADIUS,
  TRAIT_MAX_DELTA_PER_CALL,
  FACTOR_MIN,
  FACTOR_MAX
} from '../src/emotion/personality.js';

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

function assertTraitShape(obj) {
  for (const key of TRAIT_KEYS) {
    assert.ok(Object.hasOwn(obj, key), 'missing ' + key);
    assert.equal(typeof obj[key], 'number', key);
    assert.ok(obj[key] >= 0 && obj[key] <= 100, key + ' in 0..100');
  }
}

test('导出面与默认导出一致', () => {
  assert.equal(personality.normalizeTraits, normalizeTraits);
  assert.equal(personality.growTraits, growTraits);
  assert.equal(personality.projectMood, projectMood);
  assert.equal(personality.traitFactors, traitFactors);
  assert.equal(TRAIT_KEYS.length, 8);
  assert.equal(MOOD_KEYS.length, 8);
  assert.deepEqual(MOOD_KEYS, ['joy', 'shy', 'smug', 'lust', 'anger', 'hurt', 'bored', 'tired']);
});

test('normalizeTraits：八维默认 50、夹 0..100、忽略垃圾且不改入参', () => {
  const empty = normalizeTraits();
  assertTraitShape(empty);
  for (const key of TRAIT_KEYS) assert.equal(empty[key], TRAIT_DEFAULT);

  const raw = {
    sensitivity: 150, pride: -20, grudge: '31.236', energy: 'abc',
    shyness: null, empathy: 0, tolerance: 100, stability: undefined,
    updatedAt: T0, extra: 999
  };
  const frozen = Object.freeze({ ...raw });
  const t = normalizeTraits(frozen);
  assertTraitShape(t);
  assert.equal(t.sensitivity, 100);
  assert.equal(t.pride, 0);
  assert.equal(t.grudge, 31.24);
  assert.equal(t.energy, 50);
  assert.equal(t.shyness, 50);
  assert.equal(t.empathy, 0);
  assert.equal(t.tolerance, 100);
  assert.equal(t.stability, 50);
  assert.equal('updatedAt' in t, false);
  assert.equal(frozen.sensitivity, 150);
});

test('traitFactors：中性全 1，极端仍夹 0.7..1.3，方向合理', () => {
  const neutral = traitFactors(normalizeTraits({}));
  assert.deepEqual(Object.keys(neutral).sort(), ['empathy', 'initiative', 'negative', 'positive', 'repair', 'shy']);
  for (const value of Object.values(neutral)) assert.equal(value, 1);
  assert.deepEqual(traitFactors(undefined), neutral);

  const allKeys = Object.keys(neutral);
  for (const v of [0, 100, 1, 99, 250, -50]) {
    const raw = Object.fromEntries(TRAIT_KEYS.map((k) => [k, v]));
    const f = traitFactors(raw);
    for (const key of allKeys) {
      assert.ok(f[key] >= FACTOR_MIN && f[key] <= FACTOR_MAX, key + '=' + f[key]);
      assert.ok(Math.abs(f[key] * 100 - Math.round(f[key] * 100)) < 1e-9);
    }
  }

  const highEmpathy = traitFactors({ empathy: 100 });
  assert.ok(highEmpathy.empathy > 1);
  assert.ok(highEmpathy.positive > 1);
  assert.ok(highEmpathy.initiative === 1);
  const lowEmpathy = traitFactors({ empathy: 0 });
  assert.ok(lowEmpathy.empathy < 1);
  assert.ok(traitFactors({ shyness: 100 }).shy > 1);
  assert.ok(traitFactors({ shyness: 0 }).shy < 1);
  assert.ok(traitFactors({ energy: 100 }).initiative > 1);
  assert.ok(traitFactors({ energy: 0 }).initiative < 1);
  assert.ok(traitFactors({ grudge: 100 }).repair < 1);
  assert.ok(traitFactors({ grudge: 100, stability: 100 }).negative < traitFactors({ grudge: 100 }).negative);
});

test('growTraits：无旧人格时吃事件长出八维 + updatedAt，不改入参', () => {
  const events = Object.freeze([
    Object.freeze({ id: 'insult', w: 1 }),
    Object.freeze({ id: 'unknown_event', w: 5 }),
    Object.freeze({ id: 'praise', w: -1 }),
    Object.freeze({ id: 'flirt', w: 'x' }),
    null,
    Object.freeze({ id: 'gossip', w: 3 })
  ]);
  const out = growTraits(undefined, { at: T0, events });
  assertTraitShape(out);
  assert.equal(out.updatedAt, T0);
  assert.deepEqual(Object.keys(out).sort(), [...TRAIT_KEYS, 'updatedAt'].sort());
  assert.ok(out.grudge > 50, 'grudge up');
  assert.ok(out.sensitivity > 50, 'sensitivity up');
  assert.ok(out.stability < 50, 'stability down');
  // flirt 还带 energy +0.2
  assert.equal(out.energy, 50.2);
  assert.equal(out.empathy, 50);
  // w 非数字按缺省 1 处理：flirt -> shyness +0.6
  assert.equal(out.shyness, 50.6);

  // 新对象，旧对象冻结不受影响
  const prev = Object.freeze({ ...normalizeTraits({}), updatedAt: T0 });
  const next = growTraits(prev, { at: T0 + HOUR, events: [{ id: 'praise', w: 1 }] });
  assert.notEqual(next, prev);
  assert.equal(prev.pride, 50);
  assert.ok(next.pride > 50);
  assert.equal(next.updatedAt, T0 + HOUR);
});

test('growTraits：单次增量封顶、同一时刻不再增长、按基线 ±12 夹紧', () => {
  const burst = growTraits(undefined, {
    at: T0,
    events: [{ id: 'insult', w: 3 }, { id: 'insult', w: 3 }]
  });
  // insult 对 grudge 原始 +1.5*6=9，但单次最多 +4
  assert.equal(burst.grudge, 50 + TRAIT_MAX_DELTA_PER_CALL);
  assert.equal(burst.sensitivity, 50 + TRAIT_MAX_DELTA_PER_CALL);
  // insult 对 stability 原始 -0.6*6=-3.6，未触及单次 -4 上限
  assert.equal(burst.stability, 46.4);

  // 同一时刻重复调用：速率预算为 0，事件不再推动人格
  const first = growTraits(undefined, { at: T0, events: [{ id: 'praise', w: 1 }] });
  const again = growTraits(first, { at: T0, events: [{ id: 'praise', w: 3 }] });
  assert.equal(again.pride, first.pride);
  assert.equal(again.updatedAt, T0);

  // 半小时后预算 = 12/h * 0.5h = 6，但单次上限 4；praise 只加 1.2，正常吃满
  const later = growTraits(first, { at: T0 + HOUR / 2, events: [{ id: 'praise', w: 1 }] });
  assert.ok(later.pride > first.pride);
  assert.ok(later.pride <= first.pride + 1.21);

  // 基线 ±12：无论旧值多离谱、事件多大，都不越界
  const baseline = { sensitivity: 80, grudge: 10 };
  const high = growTraits({ sensitivity: 100, grudge: 0 }, {
    at: T0, baseline, events: [{ id: 'insult', w: 3 }, { id: 'praise', w: 3 }]
  });
  assert.equal(high.sensitivity, 80 + TRAIT_BASELINE_RADIUS);
  // grudge 从 0 起只吃到 insult 的 +1.5*3 但被单次上限截成 +4
  assert.equal(high.grudge, 4);
  const low = growTraits({ sensitivity: 0, grudge: 100, updatedAt: T0 }, {
    at: T0, baseline, events: [{ id: 'insult', w: 3 }]
  });
  assert.equal(low.sensitivity, 80 - TRAIT_BASELINE_RADIUS);
  // grudge 基线 10 的下限 max(0, 10-12)=0，旧值 100 被夹到上限 22
  assert.equal(low.grudge, 10 + TRAIT_BASELINE_RADIUS);
  // 贴近 0 的基线：下限夹在 0，旧值不越界
  const edge = growTraits({ sensitivity: 3 }, { at: T0, baseline: { sensitivity: 3 } });
  assert.equal(edge.sensitivity, 3);
  const edgeLow = growTraits({ sensitivity: 0 }, { at: T0, baseline: { sensitivity: 3 } });
  assert.equal(edgeLow.sensitivity, 0);
});

test('growTraits：按时间向基线回归，久远旧值回落', () => {
  const prev = { ...normalizeTraits({}), energy: 38, sensitivity: 62, updatedAt: T0 };
  // 14 天半衰期：偏离基线 12 回到 44
  const half = growTraits(prev, { at: T0 + 14 * DAY, events: [] });
  assert.equal(half.energy, 44);
  assert.equal(half.sensitivity, 56);
  assert.equal(half.updatedAt, T0 + 14 * DAY);

  // 更久更接近基线但不超过基线
  const long = growTraits(prev, { at: T0 + 140 * DAY, events: [] });
  assert.ok(long.energy <= 50 && long.energy >= 44);
  assert.ok(Math.abs(long.energy - 50) < 1);

  // 基线偏移后回归目标跟着基线走
  const custom = growTraits(
    { energy: 70, updatedAt: T0 },
    { at: T0 + 14 * DAY, baseline: { energy: 80 }, events: [] }
  );
  assert.equal(custom.energy, 75);

  // 回归不越过基线：相同时间点 at 小于 updatedAt 时时间差按 0 处理
  const backwards = growTraits(prev, { at: T0 - DAY, events: [] });
  assert.equal(backwards.energy, 38);
  assert.equal(backwards.updatedAt, T0 - DAY);
});

test('projectMood：默认个人即基线，空入参八维全 50', () => {
  const empty = projectMood();
  assert.deepEqual(Object.keys(empty), [...MOOD_KEYS]);
  for (const key of MOOD_KEYS) assert.equal(empty[key], 50);

  const baseline = Object.fromEntries(MOOD_KEYS.map((k, i) => [k, 30 + i * 5]));
  const fromBase = projectMood({ baseline });
  for (const key of MOOD_KEYS) assert.equal(fromBase[key], baseline[key]);
  // 部分基线：缺失维按 50
  const partial = projectMood({ baseline: { joy: 70 } });
  assert.equal(partial.joy, 70);
  assert.equal(partial.anger, 50);
});

test('projectMood：个人主导，群只拖负面一小截，正面不扩散', () => {
  const base = { joy: 60, anger: 40 };
  const personalOnly = projectMood({ baseline: base, personalMood: { joy: 80, anger: 20 } });
  assert.equal(personalOnly.joy, 80);
  assert.equal(personalOnly.anger, 20);

  // 群负面：仅当低于基线时生效，权重 0.15 * negative 倍率(中性=1)
  const groupOnly = projectMood({ baseline: base, groupMood: { joy: 0, anger: 0 } });
  assert.equal(groupOnly.joy, 60 - 60 * 0.15);
  assert.equal(groupOnly.anger, 40 - 40 * 0.15);
  assert.equal(groupOnly.bored, 50);
  // 群正面 / 群高于基线不抬人
  const groupHappy = projectMood({ baseline: { joy: 40 }, groupMood: { joy: 100 } });
  assert.equal(groupHappy.joy, 40);

  // 个人 + 群负面：个人占主导，群只额外拉一点
  const both = projectMood({
    baseline: base,
    personalMood: { joy: 60, anger: 20 },
    groupMood: { joy: 0, anger: 0 },
    traits: normalizeTraits({})
  });
  assert.ok(both.joy < 60 && both.joy > 50, 'joy shifted weakly');
  assert.ok(both.anger < 20, 'anger pushed down slightly');
  assert.ok(60 - both.joy < 60 * 0.15 + 0.01);
  assert.ok(20 - both.anger < 40 * 0.15 + 0.01);
  // 群对个人偏离的贡献远小于个人自身权重 1
  assert.ok(60 - both.joy < 0.2 * 60);
});

test('projectMood：global 只影响 tired / bored', () => {
  const globalMood = { joy: 100, shy: 0, smug: 100, lust: 100, anger: 0, hurt: 0, tired: 100, bored: 0 };
  const out = projectMood({ baseline: { joy: 50 }, globalMood });
  assert.equal(out.joy, 50);
  assert.equal(out.shy, 50);
  assert.equal(out.smug, 50);
  assert.equal(out.lust, 50);
  assert.equal(out.anger, 50);
  assert.equal(out.hurt, 50);
  assert.equal(out.tired, 50 + 50 * 0.1);
  assert.equal(out.bored, 50 - 50 * 0.1);

  // 低能量人格让 tired 的全局影响仍只落在 tired/bored
  const low = projectMood({ globalMood: { tired: 90, joy: 90 }, traits: { energy: 0 } });
  assert.equal(low.joy, 50);
  // 全局权重固定 0.1，不随人格倍率变；个人缺省 = 基线
  assert.equal(low.tired, 54);
});

test('projectMood：traits 倍率调制、结果夹 0..100、不改入参', () => {
  const input = Object.freeze({
    baseline: Object.freeze({ joy: 50, anger: 50, shy: 50, tired: 50, bored: 50 }),
    personalMood: Object.freeze({ joy: 80, anger: 20, shy: 70 }),
    groupMood: Object.freeze({ joy: 0, anger: 0, shy: 0, tired: 0 }),
    globalMood: Object.freeze({ joy: 100, tired: 0, bored: 100 }),
    traits: Object.freeze({ empathy: 100, shyness: 100, energy: 100, stability: 100 })
  });
  const out = projectMood(input);
  assert.deepEqual(Object.keys(out), [...MOOD_KEYS]);
  for (const key of MOOD_KEYS) {
    assert.ok(out[key] >= 0 && out[key] <= 100, key + '=' + out[key]);
    assert.equal(Math.round(out[key] * 100) / 100, out[key]);
  }
  // 高 empathy → positive 1.3：个人 joy 偏离 +30*1.3=+39，再吃群负面 -50*0.15*negFactor
  const f = traitFactors(input.traits);
  const expectedJoy = Math.round((50 + 30 * f.positive - 50 * 0.15 * f.negative) * 100) / 100;
  assert.equal(out.joy, expectedJoy);
  // 个人高 joy 被放大到超过原始 80
  assert.ok(out.joy > 80);
  // 高 shyness → shy 倍率 1.3；个人 shy 偏离 +20*1.3，再吃群负面 -50*0.15*negFactor
  const expectedShy = Math.round((50 + 20 * f.shy - 50 * 0.15 * f.negative) * 100) / 100;
  assert.equal(out.shy, expectedShy);
  assert.equal(f.shy, 1.3);
  // 高能量 → initiative 高 → bored/tired 的个人偏离不放大；只验数值有界
  assert.ok(out.tired <= 50);
  assert.equal(input.traits.empathy, 100);

  // 极端输入夹紧
  const clamped = projectMood({
    baseline: { joy: 0, anger: 100 },
    personalMood: { joy: 100, anger: 0 },
    groupMood: { joy: 50, anger: 100 }
  });
  assert.equal(clamped.joy, 100);
  assert.equal(clamped.anger, 0);
});

test('合成流程：连续消息下人格可长、可回、有边界', () => {
  const baseline = { sensitivity: 55, pride: 45 };
  let t = T0;
  let traits = normalizeTraits({});
  const seq = [
    ['praise', 1],
    ['apology', 1],
    ['insult', 1],
    ['insult', 1],
    ['feedback', 1],
    ['tool_use', 1]
  ];
  for (const [id, w] of seq) {
    t += 2 * HOUR;
    traits = growTraits(traits, { at: t, events: [{ id, w }], baseline });
    assertTraitShape(traits);
    for (const key of TRAIT_KEYS) {
      const base = baseOr50(baseline, key);
      assert.ok(traits[key] >= Math.max(0, base - 12) - 0.001, key + ' >= base-12');
      assert.ok(traits[key] <= Math.min(100, base + 12) + 0.001, key + ' <= base+12');
    }
  }
  assert.ok(traits.updatedAt === t);
  const mood = projectMood({
    baseline: { joy: 55, anger: 30, tired: 30, bored: 30 },
    personalMood: { joy: 70, anger: 45, tired: 50 },
    groupMood: { joy: 20, anger: 80, tired: 90 },
    globalMood: { tired: 70, bored: 60, joy: 100 },
    traits
  });
  assert.deepEqual(Object.keys(mood), [...MOOD_KEYS]);
  assert.ok(mood.joy <= 70 && mood.anger >= 45 && mood.joy >= 55);
  assert.ok(mood.tired >= 50 && mood.tired <= 100);
});

function baseOr50(baseline, key) {
  return Object.hasOwn(baseline, key) ? baseline[key] : 50;
}
