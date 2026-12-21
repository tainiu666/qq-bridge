// 离线合成验收：不连 QQ、不读写真实状态、不重启任何服务。
// 运行：node --test scripts/test-emotion-v3-expression.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  nextReaction, decideExpression, MOOD_DIMS, EMPATHY_KEYS, VOICE_PROFILES,
  REACTION_DECAY_MS, MOOD_LABELS
} from '../src/emotion/expression.js';
import { emptyEmotionStore, observe, normalizeEmotionConfig, BASELINE_MOOD } from '../src/emotion.js';

const T0 = Date.UTC(2026, 0, 10, 12, 0, 0);
const ALL_ZERO = () => Object.fromEntries(MOOD_DIMS.map((p) => [p, 0]));

test('nextReaction：无 prev、无事件时返回全零 8 维', () => {
  const r = nextReaction(null, { at: T0 });
  assert.equal(r.at, T0);
  assert.deepEqual(Object.keys(r.mood).sort(), [...MOOD_DIMS].sort());
  assert.equal(Object.keys(r.mood).length, 8);
  assert.deepEqual(r.mood, ALL_ZERO());
});

test('nextReaction：事件按 w 缩放，未知事件忽略，越界夹到 [-1,1]', () => {
  const half = nextReaction(null, { at: T0, events: [{ id: 'praise', w: 0.5 }] });
  assert.ok(Math.abs(half.mood.joy - 0.11) < 1e-9);
  assert.ok(half.mood.shy > 0 && half.mood.smug > 0);
  assert.equal(half.mood.anger, 0);
  const full = nextReaction(null, { at: T0, events: [{ id: 'praise', weight: 1 }] });
  assert.ok(Math.abs(full.mood.joy - 0.22) < 1e-9);
  const unknown = nextReaction(null, { at: T0, events: [{ id: 'nope', w: 10 }, null, {}] });
  assert.deepEqual(unknown.mood, ALL_ZERO());
  const huge = nextReaction(null, { at: T0, events: [{ id: 'insult', w: 100 }] });
  assert.equal(huge.mood.anger, 1);
  assert.equal(huge.mood.hurt, 1);
});

test('nextReaction：各维度独立线性衰减，5 分钟整归零', () => {
  const r0 = nextReaction(null, { at: T0, events: [{ id: 'insult', w: 1 }] });
  assert.ok(r0.mood.anger > 0 && r0.mood.hurt > 0 && r0.mood.joy === 0);
  const rHalf = nextReaction(r0, { at: T0 + REACTION_DECAY_MS / 2 });
  assert.ok(Math.abs(rHalf.mood.anger - r0.mood.anger / 2) < 0.002);
  assert.ok(Math.abs(rHalf.mood.hurt - r0.mood.hurt / 2) < 0.002);
  assert.equal(rHalf.mood.joy, 0);
  const rEnd = nextReaction(r0, { at: T0 + REACTION_DECAY_MS });
  assert.deepEqual(rEnd.mood, ALL_ZERO());
  const rLater = nextReaction(r0, { at: T0 + REACTION_DECAY_MS * 3 });
  assert.deepEqual(rLater.mood, ALL_ZERO());
  // 时间倒流不放大、不衰减
  const rBack = nextReaction(r0, { at: T0 - 1000 });
  assert.deepEqual(rBack.mood, r0.mood);
});

test('nextReaction：负向事件能抵消上一份反应，再叠加新事件', () => {
  const r0 = nextReaction(null, { at: T0, events: [{ id: 'insult', w: 1 }] });
  const r1 = nextReaction(r0, { at: T0 + 1000, events: [{ id: 'apology', w: 1 }] });
  assert.ok(r1.mood.anger < r0.mood.anger);
  assert.ok(r1.mood.hurt < r0.mood.hurt);
  assert.ok(r1.mood.joy > 0);
});

test('nextReaction：共情标签写入短时情绪，非法标签忽略', () => {
  for (const key of EMPATHY_KEYS) {
    const r = nextReaction(null, { at: T0, empathy: key });
    assert.ok(Object.values(r.mood).some((v) => v !== 0), key + ' 应产生情绪增量');
    assert.deepEqual(Object.keys(r.mood).sort(), [...MOOD_DIMS].sort());
  }
  const bad = nextReaction(null, { at: T0, empathy: 'unknown' });
  assert.deepEqual(bad.mood, ALL_ZERO());
});

test('decideExpression：中性输入 initiative=0.5、daily、平静', () => {
  const e = decideExpression({ at: T0 });
  assert.equal(e.mood, '平静');
  assert.equal(e.secondary, '');
  assert.equal(e.intensity, 0);
  assert.equal(e.attitude, '平常');
  assert.equal(e.voiceProfile, 'daily');
  assert.equal(e.initiative, 0.5);
  assert.equal(e.stickerMood, '平静');
  assert.match(e.prompt, /正事照常做/);
  assert.ok(e.prompt.length > 0 && e.prompt.length <= 80);
  for (const key of ['mood', 'secondary', 'intensity', 'attitude', 'replyStyle', 'voiceProfile', 'stickerMood', 'initiative', 'prompt']) {
    assert.ok(Object.prototype.hasOwnProperty.call(e, key), '缺少字段 ' + key);
  }
});

test('decideExpression：共情优先并覆盖主情绪，7 种共情都可用', () => {
  const expected = { sad: '心疼', tired: '关心', anxious: '安抚', angry: '理解', lonely: '陪伴', happy: '开心', vent: '倾听' };
  for (const key of EMPATHY_KEYS) {
    const e = decideExpression({ at: T0, empathy: key });
    assert.equal(e.mood, expected[key], key);
    assert.equal(e.secondary, '');
    assert.equal(e.voiceProfile, 'sweet');
    assert.equal(e.replyStyle, '先接住情绪再回应');
    assert.match(e.prompt, /先接住情绪/);
    assert.match(e.prompt, /正事照常做/);
    assert.ok(e.intensity >= 0.3 && e.intensity <= 1);
    assert.ok(e.initiative >= 0 && e.initiative <= 1);
  }
  // 共情 + 反应：主情绪仍是共情，次情绪来自反应
  const sadWithReaction = decideExpression({ at: T0, empathy: 'sad', reaction: nextReaction(null, { at: T0, events: [{ id: 'insult', w: 1 }] }) });
  assert.equal(sadWithReaction.mood, '心疼');
  assert.equal(sadWithReaction.secondary, '生气');
  // 共情优先于主人标记
  const ownerSad = decideExpression({ at: T0, empathy: 'sad', owner: true });
  assert.equal(ownerSad.mood, '心疼');
  assert.equal(ownerSad.voiceProfile, 'sweet');
  assert.match(ownerSad.prompt, /是主人/);
});

test('decideExpression：主人特殊（更亲近、主动性更高、偏爱）', () => {
  const normal = decideExpression({ at: T0, owner: false });
  const owner = decideExpression({ at: T0, owner: true });
  assert.equal(owner.attitude, '偏爱');
  assert.equal(owner.voiceProfile, 'sweet');
  assert.ok(owner.initiative > normal.initiative);
  assert.ok(owner.initiative > 0.5);
  assert.match(owner.prompt, /是主人/);
  assert.match(owner.prompt, /正事照常做/);
  assert.equal(owner.replyStyle, '撒娇贴近');
});

test('decideExpression：按人态度，记仇/失望压好感', () => {
  const cold = decideExpression({ at: T0, grudge: 6, affinity: 0 });
  assert.equal(cold.attitude, '冷淡');
  assert.equal(cold.replyStyle, '简短克制');
  assert.equal(cold.voiceProfile, 'daily');
  assert.ok(cold.initiative < 0.5);
  assert.match(cold.prompt, /冷淡克制/);

  const distant = decideExpression({ at: T0, grudge: 3, affinity: 0 });
  assert.equal(distant.attitude, '疏离');
  assert.match(distant.prompt, /保持距离/);

  const close = decideExpression({
    at: T0, affinity: 60,
    bond: { trust: 80, familiarity: 80, intimacy: 80, respect: 70, comfort: 80, disappointment: 10 }
  });
  assert.equal(close.attitude, '亲昵');
  assert.equal(close.voiceProfile, 'sweet');
  assert.ok(close.initiative > 0.5);
  assert.match(close.prompt, /亲昵/);

  const fond = decideExpression({ at: T0, affinity: 25 });
  assert.equal(fond.attitude, '友好');
  assert.equal(fond.voiceProfile, 'sweet');

  const disappointed = decideExpression({
    at: T0, affinity: 0,
    bond: { trust: 50, familiarity: 50, intimacy: 50, respect: 50, comfort: 50, disappointment: 90 }
  });
  assert.equal(disappointed.attitude, '疏离');

  // 主人的账：主人标记能抬高态度，但极高记仇仍会压下来
  const ownerGrudge = decideExpression({ at: T0, owner: true, grudge: 6, affinity: 0 });
  assert.notEqual(ownerGrudge.attitude, '偏爱');
  assert.ok(['疏离', '冷淡'].includes(ownerGrudge.attitude));
});

test('decideExpression：voiceProfile 仍能落到 explain、spicy', () => {
  const explain = decideExpression({
    at: T0,
    bond: { trust: 55, familiarity: 55, intimacy: 50, respect: 80, comfort: 55, disappointment: 30 }
  });
  assert.equal(explain.mood, '平静');
  assert.equal(explain.attitude, '平常');
  assert.equal(explain.voiceProfile, 'explain');
  assert.match(explain.prompt, /条理清楚/);

  const spicy = decideExpression({
    at: T0,
    reaction: nextReaction(null, { at: T0, events: [{ id: 'flirt', w: 1 }] })
  });
  assert.equal(spicy.mood, '黏人');
  assert.equal(spicy.voiceProfile, 'spicy');
  assert.match(spicy.prompt, /暧昧/);
});

test('decideExpression：反应驱动主次情绪与强度，过时反应衰减归零', () => {
  const praise = decideExpression({ at: T0, reaction: nextReaction(null, { at: T0, events: [{ id: 'praise', w: 1 }] }) });
  assert.equal(praise.mood, '开心');
  assert.equal(praise.secondary, '害羞');
  assert.ok(praise.intensity > 0.1 && praise.intensity <= 1);
  assert.ok(praise.initiative > 0.5);
  assert.match(praise.prompt, /心情不错/);

  const insult = decideExpression({ at: T0, reaction: nextReaction(null, { at: T0, events: [{ id: 'insult', w: 1 }] }) });
  assert.equal(insult.mood, '生气');
  assert.equal(insult.secondary, '委屈');
  assert.ok(insult.intensity > 0.2);
  assert.ok(insult.initiative < 0.5);

  const stale = decideExpression({
    at: T0 + REACTION_DECAY_MS,
    reaction: nextReaction(null, { at: T0, events: [{ id: 'insult', w: 1 }] })
  });
  assert.equal(stale.mood, '平静');
  assert.equal(stale.intensity, 0);
  assert.equal(stale.initiative, 0.5);
});

test('decideExpression：长期快照也参与驱动', () => {
  const highJoy = { ...BASELINE_MOOD, joy: 0.8 };
  const e = decideExpression({ at: T0, snapshot: { mood: highJoy } });
  assert.equal(e.mood, '开心');
  assert.ok(e.intensity > 0.3);
  assert.ok(e.initiative > 0.5);
  assert.equal(e.voiceProfile, 'sweet');
});

test('decideExpression：全矩阵取值范围、枚举与任务兜底', () => {
  const snapshots = [
    undefined,
    { mood: { ...BASELINE_MOOD } },
    { mood: { joy: 0.9, anger: 0.1, hurt: 0.1, shy: 0.6, lust: 0.7, tired: 0.2, bored: 0.1, smug: 0.5 } }
  ];
  const reactions = [
    undefined,
    nextReaction(null, { at: T0, events: [{ id: 'hug', w: 1 }] }),
    nextReaction(null, { at: T0, events: [{ id: 'insult', w: 1 }] }),
    nextReaction(null, { at: T0, empathy: 'lonely' })
  ];
  const bonds = [
    undefined,
    { trust: 10, familiarity: 10, intimacy: 5, respect: 10, comfort: 10, disappointment: 95 },
    { trust: 95, familiarity: 90, intimacy: 95, respect: 90, comfort: 90, disappointment: 0 }
  ];
  const validMoods = new Set(['平静', ...Object.values(MOOD_LABELS), '心疼', '关心', '安抚', '理解', '陪伴', '倾听']);
  let cases = 0;
  for (const snapshot of snapshots) {
    for (const reaction of reactions) {
      for (const bond of bonds) {
        for (const affinity of [-80, 0, 70]) {
          for (const grudge of [0, 4, 8]) {
            for (const empathy of ['', ...EMPATHY_KEYS]) {
              for (const owner of [false, true]) {
                const e = decideExpression({ snapshot, reaction, bond, affinity, grudge, empathy, at: T0, owner });
                cases += 1;
                assert.equal(typeof e.mood, 'string');
                assert.ok(validMoods.has(e.mood), '未知主情绪 ' + e.mood);
                assert.equal(typeof e.secondary, 'string');
                if (e.secondary) assert.notEqual(e.secondary, e.mood);
                assert.ok(e.intensity >= 0 && e.intensity <= 1);
                assert.ok(e.initiative >= 0 && e.initiative <= 1);
                assert.ok(VOICE_PROFILES.includes(e.voiceProfile), '越界 voiceProfile ' + e.voiceProfile);
                assert.equal(typeof e.attitude, 'string');
                assert.equal(typeof e.replyStyle, 'string');
                assert.equal(typeof e.stickerMood, 'string');
                assert.equal(typeof e.prompt, 'string');
                assert.ok(e.prompt.length > 0 && e.prompt.length <= 80, 'prompt 长度 ' + e.prompt.length);
                assert.ok(!/[\r\n]/.test(e.prompt), 'prompt 不应换行');
                assert.ok(!/[A-Za-z]/.test(e.prompt), 'prompt 应为中文: ' + e.prompt);
                assert.match(e.prompt, /正事照常做，别让情绪影响任务。/);
              }
            }
          }
        }
      }
    }
  }
  assert.ok(cases >= 1000);
});

test('离线接线：observe applied → nextReaction → decideExpression', () => {
  const store = emptyEmotionStore();
  const cfg = normalizeEmotionConfig({}, {});
  const res = observe(store, {
    convKey: 'group:dispatch-test', userId: 'u-owner', name: '测试主人',
    text: '你好可爱', addressedToSelf: true, atMs: T0, hour: 12, isOwner: true, cfg
  });
  assert.ok(res.events.length > 0);
  assert.ok(res.events.some((ev) => ev.id === 'praise'));
  assert.ok(res.snapshotAfter && res.snapshotAfter.mood);

  const reaction = nextReaction(null, { at: T0, events: res.events });
  assert.ok(reaction.mood.joy > 0.1);

  const e = decideExpression({
    snapshot: res.snapshotAfter, reaction, at: T0, owner: true, affinity: 0, grudge: 0,
    bond: { trust: 70, familiarity: 70, intimacy: 70, respect: 70, comfort: 70, disappointment: 10 }
  });
  assert.ok(['开心', '害羞'].includes(e.mood), '实际主情绪 ' + e.mood);
  assert.equal(e.attitude, '偏爱');
  assert.equal(e.voiceProfile, 'sweet');
  assert.ok(e.initiative >= 0.5);
  assert.match(e.prompt, /是主人/);
  assert.match(e.prompt, /正事照常做/);

  // 记仇者的同一句夸：态度明显更冷、主动性更低
  const grudgeE = decideExpression({
    snapshot: res.snapshotAfter, reaction, at: T0, owner: false, affinity: -20, grudge: 6
  });
  assert.ok(['疏离', '冷淡'].includes(grudgeE.attitude));
  assert.ok(grudgeE.initiative < e.initiative);
  assert.match(grudgeE.prompt, /正事照常做/);
});
