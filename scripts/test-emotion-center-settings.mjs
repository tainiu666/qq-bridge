// 合成数据离线测试：情绪中心设置读写。不触碰真实配置或服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readEmotionSettings, saveEmotionSettings } from '../src/console/emotion-settings.js';
import { DEFAULT_EMOTION, HALF_LIFE_MIN, BASELINE_MOOD, EMOTION_PRIMITIVES } from '../src/emotion/state.js';

const clone = (v) => JSON.parse(JSON.stringify(v));

function makePersister(initialFile) {
  let file = clone(initialFile);
  const calls = [];
  const persist = (mutate, reason) => {
    calls.push(reason);
    const fresh = clone(file);
    mutate(fresh);
    file = clone(fresh);
    return true;
  };
  return { persist, calls, getFile: () => clone(file) };
}

const EXPECTED_KEYS = [
  'enabled', 'v31', 'v32', 'traits', 'mode', 'gain', 'maxMessageDelta', 'fatigueWindowMin', 'fatigueStrength',
  'relationDecayDays', 'dailyGainCap', 'guestPositiveScale', 'relGainScale', 'relLossScale', 'halfLife', 'baseline'
].sort();

test('readEmotionSettings：空配置返回默认扁平对象且为独立副本', () => {
  const cfg = { socialV2: { emotion: {}, attitude: {} }, model: { name: 'x' } };
  const s = readEmotionSettings(cfg);
  assert.deepEqual(Object.keys(s).sort(), EXPECTED_KEYS);
  assert.equal(s.enabled, true);
  assert.equal(s.v31,true);
  assert.equal(s.v32,true);
  assert.deepEqual(s.traits,DEFAULT_EMOTION.traits);
  assert.equal(s.mode, 'v3');
  assert.equal(s.gain, DEFAULT_EMOTION.gain);
  assert.equal(s.maxMessageDelta, DEFAULT_EMOTION.maxMessageDelta);
  assert.equal(s.fatigueWindowMin, DEFAULT_EMOTION.fatigueWindowMin);
  assert.equal(s.fatigueStrength, DEFAULT_EMOTION.fatigueStrength);
  assert.equal(s.relationDecayDays, DEFAULT_EMOTION.relationDecayDays);
  assert.equal(s.dailyGainCap, DEFAULT_EMOTION.dailyGainCap);
  assert.equal(s.relGainScale, DEFAULT_EMOTION.relGainScale);
  assert.equal(s.relLossScale, DEFAULT_EMOTION.relLossScale);
  assert.deepEqual(s.halfLife, { ...HALF_LIFE_MIN });
  assert.deepEqual(s.baseline, { ...BASELINE_MOOD });
  assert.deepEqual(Object.keys(s.halfLife), [...EMOTION_PRIMITIVES]);
  // 副本隔离
  s.halfLife.joy = 1;
  s.baseline.joy = 0;
  assert.equal(readEmotionSettings(cfg).halfLife.joy, HALF_LIFE_MIN.joy);
  assert.equal(readEmotionSettings(cfg).baseline.joy, BASELINE_MOOD.joy);
});

test('readEmotionSettings：复用 normalizeEmotionConfig 的归一化与夹取', () => {
  const cfg = {
    socialV2: {
      emotion: {
        enabled: false, mode: 'nope', gain: 99, maxMessageDelta: 0, fatigueWindowMin: 9999,
        fatigueStrength: 100, relationDecayDays: 0, dailyGainCap: 1000, relGainScale: 0, relLossScale: 99,
        halfLife: { joy: 0, lust: 99999 }, baseline: { joy: 2, anger: -3 }, unknownKey: 'keep'
      },
      attitude: { threshold: 3 }
    }
  };
  const s = readEmotionSettings(cfg);
  assert.equal(s.enabled, false);
  assert.equal(s.mode, 'v3');
  assert.equal(s.gain, 3);
  assert.equal(s.maxMessageDelta, 0.1);
  assert.equal(s.fatigueWindowMin, 720);
  assert.equal(s.fatigueStrength, 0.9);
  assert.equal(s.relationDecayDays, 1);
  assert.equal(s.dailyGainCap, 100);
  assert.equal(s.relGainScale, 0.05);
  assert.equal(s.relLossScale, 6);
  assert.equal(s.halfLife.joy, 1);
  assert.equal(s.halfLife.lust, 43200);
  assert.equal(s.halfLife.anger, HALF_LIFE_MIN.anger);
  assert.equal(s.baseline.joy, 1);
  assert.equal(s.baseline.anger, 0);
  assert.equal(Object.hasOwn(s, 'unknownKey'), false);
  assert.equal(Object.hasOwn(s, 'grudge'), false);
});

test('readEmotionSettings：也接受直接传入的情绪配置对象', () => {
  const s = readEmotionSettings({ gain: 1.5, mode: 'shadow', halfLife: { joy: 300 }, baseline: { shy: 0.4 } });
  assert.equal(s.gain, 1.5);
  assert.equal(s.mode, 'shadow');
  assert.equal(s.halfLife.joy, 300);
  assert.equal(s.baseline.shy, 0.4);
  assert.equal(s.halfLife.anger, HALF_LIFE_MIN.anger);
});

test('saveEmotionSettings：部分更新成功、保留未知配置与模型设置并热更新', () => {
  const initial = {
    model: { name: 'keep-model', provider: 'openai-compat' },
    topUnknown: { a: 1 },
    socialV2: {
      emotion: {
        gain: 1, unknownEmotion: { keep: true },
        halfLife: { joy: 240, anger: 90, customDim: 5, joyExtra: { x: 1 } },
        baseline: { joy: 0.24, customBase: 0.5 }
      },
      attitude: { threshold: 3, decayDays: 7 },
      other: 'keep-social'
    }
  };
  const cfg = clone(initial);
  const p = makePersister(initial);
  const patch = { gain: 1.5, maxMessageDelta: 0.5, halfLife: { joy: 120 }, baseline: { shy: 0.3 } };
  const patchBefore = clone(patch);
  const res = saveEmotionSettings(cfg, patch, p.persist);
  assert.equal(res.ok, true);
  assert.deepEqual(p.calls, ['emotion-settings']);
  assert.deepEqual(patch, patchBefore);
  assert.equal(res.settings.gain, 1.5);
  assert.equal(res.settings.maxMessageDelta, 0.5);
  assert.equal(res.settings.halfLife.joy, 120);
  assert.equal(res.settings.halfLife.anger, 90);
  assert.equal(res.settings.baseline.shy, 0.3);
  assert.equal(res.settings.baseline.joy, 0.24);
  assert.equal(res.settings.baseline.anger, BASELINE_MOOD.anger);
  assert.equal(res.settings.gain, readEmotionSettings(cfg).gain);

  const file = p.getFile();
  for (const target of [cfg, file]) {
    assert.equal(target.model.name, 'keep-model');
    assert.equal(target.model.provider, 'openai-compat');
    assert.deepEqual(target.topUnknown, { a: 1 });
    assert.equal(target.socialV2.other, 'keep-social');
    assert.deepEqual(target.socialV2.attitude, { threshold: 3, decayDays: 7 });
    assert.equal(target.socialV2.emotion.gain, 1.5);
    assert.equal(target.socialV2.emotion.maxMessageDelta, 0.5);
    assert.deepEqual(target.socialV2.emotion.unknownEmotion, { keep: true });
    assert.equal(target.socialV2.emotion.halfLife.joy, 120);
    assert.equal(target.socialV2.emotion.halfLife.anger, 90);
    assert.equal(target.socialV2.emotion.halfLife.customDim, 5);
    assert.deepEqual(target.socialV2.emotion.halfLife.joyExtra, { x: 1 });
    assert.equal(target.socialV2.emotion.baseline.shy, 0.3);
    assert.equal(target.socialV2.emotion.baseline.customBase, 0.5);
  }
});

test('saveEmotionSettings：逐项边界与类型均可保存', () => {
  const initial = { socialV2: { emotion: {}, attitude: {} }, model: {} };
  const cfg = clone(initial);
  const p = makePersister(initial);
  const res = saveEmotionSettings(cfg, {
    enabled: false, mode: 'shadow', gain: 0.2, maxMessageDelta: 2, fatigueWindowMin: 0, fatigueStrength: 0,
    relationDecayDays: 365, dailyGainCap: 1, relGainScale: 0.05, relLossScale: 0.5,
    halfLife: { joy: 1, anger: 43200 }, baseline: { joy: 0, anger: 1 }
  }, p.persist);
  assert.equal(res.ok, true);
  assert.equal(res.settings.enabled, false);
  assert.equal(res.settings.mode, 'shadow');
  assert.equal(res.settings.gain, 0.2);
  assert.equal(res.settings.halfLife.joy, 1);
  assert.equal(res.settings.halfLife.anger, 43200);
  assert.equal(res.settings.baseline.joy, 0);
  assert.equal(res.settings.baseline.anger, 1);

  const p2 = makePersister({ socialV2: { emotion: {} } });
  const res2 = saveEmotionSettings(cfg, { mode: 'legacy', gain: 3, maxMessageDelta: 0.1, fatigueWindowMin: 720, fatigueStrength: 0.9, relationDecayDays: 1, dailyGainCap: 100, relGainScale: 3, relLossScale: 6 }, p2.persist);
  assert.equal(res2.ok, true);
  assert.equal(res2.settings.mode, 'legacy');
  assert.equal(res2.settings.gain, 3);
  assert.equal(res2.settings.relLossScale, 6);
});

test('saveEmotionSettings：热更新以持久化时读取到的新文件为准', () => {
  const cfg = { socialV2: { emotion: { gain: 1, maxMessageDelta: 0.62 }, attitude: {} } };
  const disk = { socialV2: { emotion: { gain: 1.2, maxMessageDelta: 0.7, unknown: 'x' }, attitude: {} }, model: { name: 'm' } };
  const p = makePersister(disk);
  const res = saveEmotionSettings(cfg, { gain: 1.6 }, p.persist);
  assert.equal(res.ok, true);
  assert.equal(res.settings.gain, 1.6);
  assert.equal(res.settings.maxMessageDelta, 0.7);
  assert.equal(cfg.socialV2.emotion.gain, 1.6);
  assert.equal(cfg.socialV2.emotion.maxMessageDelta, 0.7);
  assert.equal(cfg.socialV2.emotion.unknown, 'x');
  assert.equal(p.getFile().socialV2.emotion.maxMessageDelta, 0.7);
  assert.equal(p.getFile().model.name, 'm');
});

test('saveEmotionSettings：文件缺少 socialV2 时自动补结构且保留其他字段', () => {
  const cfg = { socialV2: { emotion: {}, attitude: {} } };
  const p = makePersister({ model: { name: 'm' }, other: 1 });
  const res = saveEmotionSettings(cfg, { gain: 1.25 }, p.persist);
  assert.equal(res.ok, true);
  const file = p.getFile();
  assert.equal(file.socialV2.emotion.gain, 1.25);
  assert.deepEqual(file.model, { name: 'm' });
  assert.equal(file.other, 1);
  assert.equal(cfg.socialV2.emotion.gain, 1.25);
});

test('saveEmotionSettings：持久化返回 false 或抛错时不热更新', () => {
  const cfg = { socialV2: { emotion: { gain: 1 }, attitude: {} }, model: { name: 'm' } };
  const before = clone(cfg);
  let r = saveEmotionSettings(cfg, { gain: 2 }, () => false);
  assert.equal(r.ok, false);
  assert.equal(r.status, 500);
  assert.equal(typeof r.error, 'string');
  assert.ok(r.error.length > 0);
  assert.deepEqual(cfg, before);

  r = saveEmotionSettings(cfg, { gain: 2 }, () => { throw new Error('磁盘满'); });
  assert.equal(r.ok, false);
  assert.equal(r.status, 500);
  assert.match(r.error, /磁盘满/);
  assert.deepEqual(cfg, before);

  r = saveEmotionSettings(cfg, { gain: 2 }, () => 1);
  assert.equal(r.ok, false);
  assert.equal(r.status, 500);
  assert.deepEqual(cfg, before);

  r = saveEmotionSettings(cfg, { gain: 2 }, undefined);
  assert.equal(r.ok, false);
  assert.equal(r.status, 500);
  assert.deepEqual(cfg, before);
});

test('saveEmotionSettings：严格拒绝空更新、未知键、非数字与越界，且不调用持久化', () => {
  const cfg = { socialV2: { emotion: { gain: 1 }, attitude: {} } };
  const before = clone(cfg);
  let persistCalls = 0;
  const persist = () => { persistCalls += 1; return true; };
  const cases = [
    [null, /对象/],
    [[], /对象/],
    ['x', /对象/],
    [{}, /空更新/],
    [{ nope: 1 }, /未知设置项/],
    [{ gain: 1, nope: 2 }, /未知设置项/],
    [{ gain: '1' }, /数字/],
    [{ gain: NaN }, /数字/],
    [{ gain: Infinity }, /数字/],
    [{ gain: null }, /数字/],
    [{ gain: 0.19 }, /范围/],
    [{ gain: 3.01 }, /范围/],
    [{ maxMessageDelta: 0.09 }, /范围/],
    [{ maxMessageDelta: 2.01 }, /范围/],
    [{ fatigueWindowMin: -0.1 }, /范围/],
    [{ fatigueWindowMin: 721 }, /范围/],
    [{ fatigueStrength: -0.01 }, /范围/],
    [{ fatigueStrength: 0.91 }, /范围/],
    [{ relationDecayDays: 0.5 }, /范围/],
    [{ relationDecayDays: 366 }, /范围/],
    [{ dailyGainCap: 0 }, /范围/],
    [{ dailyGainCap: 101 }, /范围/],
    [{ relGainScale: 0.04 }, /范围/],
    [{ relGainScale: 3.01 }, /范围/],
    [{ relLossScale: 0.49 }, /范围/],
    [{ relLossScale: 6.01 }, /范围/],
    [{ mode: 'v2' }, /mode/],
    [{ mode: 3 }, /mode/],
    [{ enabled: 'true' }, /布尔/],
    [{ enabled: 1 }, /布尔/],
    [{ halfLife: 5 }, /对象/],
    [{ halfLife: null }, /对象/],
    [{ halfLife: [] }, /对象/],
    [{ halfLife: {} }, /空对象/],
    [{ halfLife: { happy: 10 } }, /未知维度/],
    [{ halfLife: { joy: 0 } }, /范围/],
    [{ halfLife: { joy: 43201 } }, /范围/],
    [{ halfLife: { joy: '10' } }, /数字/],
    [{ halfLife: { joy: NaN } }, /数字/],
    [{ baseline: 5 }, /对象/],
    [{ baseline: null }, /对象/],
    [{ baseline: {} }, /空对象/],
    [{ baseline: { happy: 0.5 } }, /未知维度/],
    [{ baseline: { joy: -0.01 } }, /范围/],
    [{ baseline: { joy: 1.01 } }, /范围/],
    [{ baseline: { joy: '0.5' } }, /数字/],
    [{ baseline: { joy: Infinity } }, /数字/],
    [{ gain: 1.5, halfLife: { joy: 120, happy: 1 } }, /未知维度/]
  ];
  for (const [patch, pattern] of cases) {
    const r = saveEmotionSettings(cfg, patch, persist);
    assert.equal(r.ok, false, '应拒绝: ' + JSON.stringify(patch));
    assert.equal(r.status, 400, '状态码应为 400: ' + JSON.stringify(patch));
    assert.match(r.error, pattern, '错误文案不匹配: ' + JSON.stringify(patch) + ' -> ' + r.error);
    assert.equal(Object.hasOwn(r, 'settings'), false);
  }
  assert.equal(persistCalls, 0);
  assert.deepEqual(cfg, before);
});

test('saveEmotionSettings：cfg 非对象返回 400', () => {
  let called = 0;
  for (const bad of [null, undefined, [], 'x', 3]) {
    const r = saveEmotionSettings(bad, { gain: 1.5 }, () => { called += 1; return true; });
    assert.equal(r.ok, false);
    assert.equal(r.status, 400);
  }
  assert.equal(called, 0);
});
