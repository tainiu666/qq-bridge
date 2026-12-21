// 夜煞 · 情绪细微层次离线合成测试（纯函数、无网络、无真实服务/配置/状态）
// 运行：node scripts/test-emotion-32-nuance.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MOOD_DIMS, COMPOUNDS, VOICE_PROFILES, NUANCE_HOLD_MS, NUANCE_SWITCH_COOLDOWN_MS,
  normalizeNuance, advanceNuance, nuanceView,
} from '../src/emotion/nuance.js';

const T = 1700000000000;
const HAN = /[\u4e00-\u9fff]/;

function assertViewShape(v, label = '') {
  assert.equal(typeof v, 'object', label + ' view 应为对象');
  assert.equal(typeof v.compound, 'string', label + ' compound 应为字符串');
  assert.equal(typeof v.prompt, 'string', label + ' prompt 应为字符串');
  assert.equal(typeof v.stickerMood, 'string', label + ' stickerMood 应为字符串');
  assert.equal(typeof v.reason, 'string', label + ' reason 应为字符串');
  assert.ok(COMPOUNDS.includes(v.compound), label + ' compound 必须在词表内: ' + v.compound);
  assert.ok(v.prompt.includes('正事照常做'), label + ' prompt 应兜住正事');
  assert.ok(HAN.test(v.compound) && HAN.test(v.stickerMood) && HAN.test(v.prompt) && HAN.test(v.reason), label + ' 文本应为中文');
  assert.equal(typeof v.initiative, 'number', label + ' initiative 应为数字');
  assert.ok(Number.isFinite(v.initiative), label + ' initiative 必须有限');
  assert.ok(v.initiative >= 0.7 && v.initiative <= 1.3, label + ' initiative 越界: ' + v.initiative);
  assert.ok(VOICE_PROFILES.includes(v.voiceProfile), label + ' voiceProfile 越界: ' + v.voiceProfile);
  assert.ok(['', 'daily', 'sweet', 'explain'].includes(v.voiceProfile), label + ' voiceProfile 只允许空/daily/sweet/explain');
}

function assertStateShape(s, label = '') {
  assert.deepEqual(Object.keys(s), ['v', 'at', 'seen', 'core', 'wound', 'woundAt', 'repair', 'mask', 'rebound', 'relief', 'label', 'switchedAt', 'recovery'], label + ' state 键应固定');
  for (const p of MOOD_DIMS) {
    assert.ok(Number.isFinite(s.core[p]) && s.core[p] >= 0 && s.core[p] <= 1, label + ' core.' + p);
  }
  for (const k of ['wound', 'repair', 'mask', 'rebound', 'relief']) {
    assert.ok(Number.isFinite(s[k]) && s[k] >= 0 && s[k] <= 1, label + ' ' + k);
  }
  assert.ok(s.recovery >= 0.5 && s.recovery <= 1.5, label + ' recovery');
  assert.ok(Number.isFinite(s.at) && s.at >= 0, label + ' at');
  assert.ok(s.woundAt >= 0 && Number.isFinite(s.woundAt), label + ' woundAt');
  assert.ok(s.switchedAt >= 0 && Number.isFinite(s.switchedAt), label + ' switchedAt');
  assert.ok(s.seen === 0 || s.seen === 1, label + ' seen');
  assert.ok(s.label === '' || COMPOUNDS.includes(s.label), label + ' label');
}

// 1
test('模块导出与词表：十个复合、四种 voiceProfile 取值、三个纯函数', () => {
  assert.deepEqual([...MOOD_DIMS], ['joy', 'anger', 'hurt', 'shy', 'lust', 'tired', 'bored', 'smug']);
  for (const c of ['嘴硬', '撒娇', '小得意', '吃醋', '闹别扭', '强装镇定', '心疼', '失落', '放心', '受宠若惊']) {
    assert.ok(COMPOUNDS.includes(c), c);
  }
  assert.deepEqual([...VOICE_PROFILES], ['', 'daily', 'sweet', 'explain']);
  assert.equal(typeof normalizeNuance, 'function');
  assert.equal(typeof advanceNuance, 'function');
  assert.equal(typeof nuanceView, 'function');
  assert.ok(NUANCE_HOLD_MS > 0 && NUANCE_SWITCH_COOLDOWN_MS > 0);
});

// 2
test('normalizeNuance 空输入返回小型默认状态', () => {
  for (const raw of [null, undefined, {}]) {
    const s = normalizeNuance(raw, T);
    assertStateShape(s);
    assert.equal(s.seen, 0);
    assert.equal(s.at, T);
    for (const p of MOOD_DIMS) assert.equal(s.core[p], 0);
    assert.equal(s.wound, 0); assert.equal(s.repair, 0); assert.equal(s.mask, 0);
    assert.equal(s.rebound, 0); assert.equal(s.relief, 0); assert.equal(s.label, '');
    assert.ok(JSON.stringify(s).length < 512);
  }
});

// 3
test('normalizeNuance 清洗脏数据与越界值', () => {
  const s = normalizeNuance({
    at: T, seen: 1,
    core: { joy: 5, anger: -3, hurt: 'x', shy: 0.4567, lust: Infinity, tired: '0.3', bored: null, smug: undefined },
    wound: 9, woundAt: -10, repair: -2, mask: 4, rebound: -1, relief: 2,
    label: '不存在的复合', switchedAt: -5, recovery: 99,
    huge: 'should not be persisted', extra: { a: 1 },
  }, T);
  assertStateShape(s);
  assert.equal(s.seen, 1);
  assert.equal(s.core.joy, 1); assert.equal(s.core.anger, 0); assert.equal(s.core.hurt, 0);
  assert.equal(s.core.shy, 0.457); assert.equal(s.core.lust, 0); assert.equal(s.core.tired, 0.3);
  assert.equal(s.core.bored, 0); assert.equal(s.core.smug, 0);
  assert.equal(s.wound, 1); assert.equal(s.woundAt, 0); // woundAt<0 规范化到 0
  assert.equal(s.repair, 0); assert.equal(s.mask, 1); assert.equal(s.rebound, 0); assert.equal(s.relief, 1);
  assert.equal(s.label, ''); assert.equal(s.switchedAt, 0); assert.equal(s.recovery, 1.5);
  assert.ok(!('huge' in s) && !('extra' in s));
});

// 4
test('normalizeNuance 时间：显式 at 优先，否则回退 raw.at，再否则取当前时间', () => {
  assert.equal(normalizeNuance({ at: 1000 }, 2000).at, 2000);
  assert.equal(normalizeNuance({ at: 1000 }, undefined).at, 1000);
  assert.equal(normalizeNuance({ at: 'bad' }, T).at, T);
  const auto = normalizeNuance(null);
  assert.ok(Number.isFinite(auto.at) && auto.at > 0);
  assert.equal(normalizeNuance({ at: T, core: { joy: 0.4 } }, T).seen, 1);
  assert.equal(normalizeNuance({ residue: { joy: 0.5 } }, T).core.joy, 0.5);
});

// 5
test('advanceNuance 推进且不改输入（冻结对象也不报错）', () => {
  const prev = advanceNuance(null, { at: T, mood: { shy: 0.6, joy: 0.4 }, traits: { restraint: 70, pride: 70 } });
  const opts = Object.freeze({
    at: T + 1000,
    mood: Object.freeze({ joy: 0.5, shy: 0.4 }),
    events: Object.freeze([Object.freeze({ id: 'praise', w: 0.8 })]),
    traits: Object.freeze({ restraint: 70, pride: 70 }),
    owner: true,
  });
  const snapshot = JSON.parse(JSON.stringify(prev));
  const next = advanceNuance(prev, opts);
  assertStateShape(next);
  assert.deepEqual(prev, snapshot);
  assert.notEqual(next, prev);
  assert.equal(next.at, T + 1000);
  assert.equal(next.seen, 1);
});

// 6
test('advanceNuance 越界 mood/traits 仍安全并夹在合法范围', () => {
  const s = advanceNuance(null, {
    at: T,
    mood: { joy: 99, anger: -5, hurt: 'oops', shy: 0.25, lust: null, tired: 0.4, bored: -0.1, smug: 0.2 },
    traits: { resilience: 999, sensitivity: -50, restraint: 300, attachment: 'bad', pride: 50, expressiveness: 0, trust: 100, explain: 100 },
    owner: true, affinity: 400,
  });
  assertStateShape(s);
  assert.equal(s.core.joy, 1); assert.equal(s.core.anger, 0); assert.equal(s.core.hurt, 0);
  assert.equal(s.core.shy, 0.25); assert.equal(s.core.lust, 0); assert.equal(s.core.tired, 0.4);
  assert.equal(s.core.bored, 0); assert.equal(s.core.smug, 0.2);
  const v = nuanceView(s, { at: T, mood: { joy: 99 }, owner: true, traits: { resilience: 999 }, affinity: 400 });
  assertViewShape(v, '越界');
});

// 7
test('advanceNuance 时间倒流不倒退状态，也不产生 NaN', () => {
  const s1 = advanceNuance(null, { at: T, mood: { anger: 0.8, hurt: 0.5 }, events: [{ id: 'insult', w: 1 }], traits: { restraint: 80 } });
  const back = advanceNuance(s1, { at: T - 5000, mood: { joy: 0.9 }, traits: { restraint: 80 } });
  assertStateShape(back);
  assert.equal(back.at, T);
  const v = nuanceView(back, { at: T - 5000, mood: { joy: 0.9 }, traits: { restraint: 80 } });
  assertViewShape(v, '时间倒流');
});

// 8
test('nuanceView 纯函数：不改 state 且相同输入结果确定', () => {
  const opts = { at: T + 2000, mood: { smug: 0.7, joy: 0.6 }, events: [{ id: 'praise_work', w: 1 }], traits: { pride: 70 }, owner: true };
  const s = advanceNuance(null, opts);
  const snap = JSON.parse(JSON.stringify(s));
  const v1 = nuanceView(s, opts);
  const v2 = nuanceView(s, opts);
  assert.deepEqual(v1, v2);
  assert.deepEqual(s, snap);
  assertViewShape(v1);
});

// 9
test('状态 JSON 往返后视图一致，且体积保持小型', () => {
  const opts = { at: T, mood: { hurt: 0.8, anger: 0.3 }, traits: { restraint: 55, pride: 60 } };
  const s = advanceNuance(null, opts);
  const clone = JSON.parse(JSON.stringify(s));
  assert.deepEqual(clone, s);
  assert.ok(JSON.stringify(s).length < 640, '状态应保持小型: ' + JSON.stringify(s).length);
  assert.deepEqual(nuanceView(s, opts), nuanceView(clone, opts));
});

// 10
test('复合：嘴硬——在意但端着、外放低克制高', () => {
  const opts = { at: T, mood: { shy: 0.7, joy: 0.4 }, traits: { restraint: 80, pride: 80, expressiveness: 20 }, owner: true };
  const s = advanceNuance(null, opts);
  const v = nuanceView(s, opts);
  assert.equal(v.compound, '嘴硬');
  assertViewShape(v, '嘴硬');
  assert.equal(v.voiceProfile, 'sweet');
  assert.ok(v.prompt.includes('嘴硬'));
});

// 11
test('复合：撒娇——亲近/黏人信号足够', () => {
  const opts = { at: T, mood: { lust: 0.7, shy: 0.35, joy: 0.5 }, events: [{ id: 'flirt', w: 1 }], traits: { attachment: 80 }, owner: true };
  const s = advanceNuance(null, opts);
  const v = nuanceView(s, opts);
  assert.equal(v.compound, '撒娇');
  assertViewShape(v, '撒娇');
  assert.equal(v.stickerMood, '黏人');
  assert.ok(v.initiative > 1);
});

// 12
test('复合：小得意——得意被夸本事', () => {
  const opts = { at: T, mood: { joy: 0.6, smug: 0.75 }, events: [{ id: 'praise_work', w: 1 }], traits: { pride: 75 }, owner: true };
  const s = advanceNuance(null, opts);
  const v = nuanceView(s, opts);
  assert.equal(v.compound, '小得意');
  assertViewShape(v, '小得意');
  assert.equal(v.stickerMood, '得意');
});

// 13
test('复合：吃醋——envy 事件加依恋', () => {
  const opts = { at: T, mood: { hurt: 0.35, joy: 0.2 }, events: [{ id: 'envy', w: 1 }], traits: { attachment: 80 } };
  const s = advanceNuance(null, opts);
  const v = nuanceView(s, opts);
  assert.equal(v.compound, '吃醋');
  assertViewShape(v, '吃醋');
  assert.equal(v.stickerMood, '委屈');
});

// 14
test('复合：闹别扭——被使唤/有气但没压着', () => {
  const opts = { at: T, mood: { anger: 0.3, hurt: 0.15, bored: 0.3 }, events: [{ id: 'order', w: 1 }] };
  const s = advanceNuance(null, opts);
  const v = nuanceView(s, opts);
  assert.equal(v.compound, '闹别扭');
  assertViewShape(v, '闹别扭');
  assert.ok(v.initiative < 1);
});

// 15
test('复合：强装镇定——火还在但克制高、外放低', () => {
  const opts = { at: T, mood: { anger: 0.8, hurt: 0.5 }, events: [{ id: 'insult', w: 1 }], traits: { restraint: 80, expressiveness: 20 } };
  const s = advanceNuance(null, opts);
  const v = nuanceView(s, opts);
  assert.equal(v.compound, '强装镇定');
  assertViewShape(v, '强装镇定');
  assert.equal(v.voiceProfile, 'explain');
  assert.ok(s.mask > 0.5);
});

// 16
test('复合：心疼——负面共情最高优先', () => {
  const opts = { at: T, mood: { joy: 0.6, smug: 0.5 }, events: [{ id: 'praise_work', w: 1 }], empathy: 'sad' };
  const s = advanceNuance(null, opts);
  const v = nuanceView(s, opts);
  assert.equal(v.compound, '心疼');
  assertViewShape(v, '心疼');
  assert.equal(v.stickerMood, '关心');
  assert.equal(v.voiceProfile, 'sweet');
  assert.ok(v.prompt.includes('对方现在很难过'));
});

// 17
test('复合：失落——低能量与受伤残留', () => {
  const opts = { at: T, mood: { joy: 0.05, hurt: 0.6, bored: 0.3, tired: 0.3 } };
  const s = advanceNuance(null, opts);
  const v = nuanceView(s, opts);
  assert.equal(v.compound, '失落');
  assertViewShape(v, '失落');
  assert.ok(v.initiative < 1);
});

// 18
test('复合：放心——relief 事件让人松口气', () => {
  const opts = { at: T, mood: { joy: 0.25, anger: 0.1 }, events: [{ id: 'relief', w: 1 }] };
  const s = advanceNuance(null, opts);
  const v = nuanceView(s, opts);
  assert.equal(v.compound, '放心');
  assertViewShape(v, '放心');
  assert.equal(v.stickerMood, '开心');
  assert.equal(v.voiceProfile, 'sweet');
  assert.ok(v.prompt.includes('松了口气'));
  assert.ok(v.reason.includes('relief'));
});

// 19
test('复合：受宠若惊——受伤后收到道歉，心慌又暖', () => {
  const traits = { restraint: 20, pride: 20, sensitivity: 80 };
  const s0 = advanceNuance(null, { at: T, mood: { hurt: 0.8, anger: 0.3 }, traits });
  const opts = { at: T + 3000, mood: { hurt: 0.65, joy: 0.2, shy: 0.25 }, events: [{ id: 'apology', w: 1 }], repair: 0.8, traits };
  const s = advanceNuance(s0, opts);
  const v = nuanceView(s, opts);
  assert.equal(v.compound, '受宠若惊');
  assertViewShape(v, '受宠若惊');
  assert.equal(v.stickerMood, '害羞');
  assert.ok(v.reason.includes('不秒开心'));
});

// 20
test('relief 只经由状态也能持久化，并在稍后视图里生效', () => {
  const s = advanceNuance(null, { at: T, events: [{ id: 'relief', w: 1 }] });
  assert.ok(s.relief > 0.9);
  const v = nuanceView(s, { at: T + 1000 });
  assert.equal(v.compound, '放心');
  assert.ok(v.reason.includes('relief'));
  const later = nuanceView(s, { at: T + 20 * 60 * 1000 });
  assertViewShape(later, 'relief 过期');
  assert.ok(later.compound !== '心疼');
});

// 21
test('共情优先：嫉妒/辱骂/得意都不能压过对方难过', () => {
  const opts = {
    at: T, mood: { joy: 0.9, smug: 0.9, anger: 0.5 },
    events: [{ id: 'envy', w: 1 }, { id: 'insult', w: 1 }, { id: 'praise_work', w: 1 }],
    traits: { attachment: 90, pride: 90 }, empathy: 'sad',
  };
  const s = advanceNuance(null, opts);
  const v = nuanceView(s, opts);
  assert.equal(v.compound, '心疼');
  assert.ok(v.prompt.includes('先接住情绪') || v.prompt.includes('对方现在很难过'));
  assert.ok(!v.prompt.includes('吃醋') && !v.prompt.includes('闹别扭'));
  for (const e of ['tired', 'anxious', 'angry', 'lonely', 'vent', 'sad']) {
    const ve = nuanceView(s, { ...opts, empathy: e });
    assert.equal(ve.compound, '心疼', e);
    assertViewShape(ve, e);
  }
});

// 22
test('正向共情 happy 不落负面复合', () => {
  const opts = { at: T, mood: { joy: 0.8, smug: 0.5, hurt: 0.4 }, events: [{ id: 'envy', w: 1 }], traits: { attachment: 90 }, empathy: 'happy' };
  const s = advanceNuance(null, opts);
  const v = nuanceView(s, opts);
  assert.ok(['撒娇', '小得意', '放心', '受宠若惊'].includes(v.compound), v.compound);
  assertViewShape(v, 'happy 共情');
  assert.ok(v.prompt.includes('对方很开心'));
});

// 23
test('受伤道歉后不秒开心：修复冷却内只允许嘴硬/强装镇定/受宠若惊', () => {
  const traits = { restraint: 55, pride: 60 };
  const sH = advanceNuance(null, { at: T, mood: { hurt: 0.8, anger: 0.3 }, traits });
  const opts = { at: T + 3000, mood: { hurt: 0.65, joy: 0.2, shy: 0.25 }, events: [{ id: 'apology', w: 1 }], repair: 0.8, traits };
  const s = advanceNuance(sH, opts);
  assert.ok(s.wound > 0.6, '受伤残留不能被道歉秒清: ' + s.wound);
  assert.ok(s.repair > 0.7);
  const v = nuanceView(s, opts);
  assert.ok(['受宠若惊', '嘴硬', '强装镇定'].includes(v.compound), v.compound);
  assert.ok(!['撒娇', '小得意', '放心', '吃醋', '闹别扭', '失落'].includes(v.compound));
  assert.ok(v.prompt.includes('别秒开心'));
  assert.ok(v.reason.includes('不秒开心'));
  assertViewShape(v, '受伤道歉');
});

// 24
test('受伤记忆衰减 + 等待 hold 过后，修复才变成放心', () => {
  const traits = { restraint: 55, pride: 60 };
  const sH = advanceNuance(null, { at: T, mood: { hurt: 0.8, anger: 0.3 }, traits });
  const sA = advanceNuance(sH, { at: T + 3000, mood: { hurt: 0.65, joy: 0.2 }, events: [{ id: 'apology', w: 1 }], repair: 0.8, traits });
  // hold 刚过一点，受伤仍重，但修复开始生效
  const midOpts = { at: T + 3000 + NUANCE_HOLD_MS - 1000, mood: { hurt: 0.2, joy: 0.3 }, repair: 0.8, traits };
  const mid = nuanceView(advanceNuance(sA, midOpts), midOpts);
  assert.ok(['受宠若惊', '嘴硬', '强装镇定'].includes(mid.compound), 'hold 内: ' + mid.compound);
  assert.ok(!['撒娇', '小得意', '放心'].includes(mid.compound));
  const laterOpts = { at: T + 3000 + NUANCE_HOLD_MS + 5000, mood: { hurt: 0.1, joy: 0.35, shy: 0.2 }, repair: 0.8, traits };
  const laterState = advanceNuance(sA, laterOpts);
  const later = nuanceView(laterState, laterOpts);
  assert.equal(later.compound, '放心');
  assert.ok(later.reason.includes('relief') || later.reason.includes('修复'));
  assert.ok(laterState.wound < sA.wound, '修复后伤口应继续变小');
  assertViewShape(later, 'hold 过后');
});

// 25
test('切换冷却：冷却内延续上一情绪，冷却过后才切到新情绪', () => {
  const s0 = advanceNuance(null, { at: T });
  assert.equal(s0.label, '放心');
  const envyOpts = { at: T + 2000, mood: { hurt: 0.1, joy: 0.2, smug: 0.1 }, events: [{ id: 'envy', w: 1 }], traits: { attachment: 85 } };
  const s1 = advanceNuance(s0, envyOpts);
  assert.equal(s1.label, '放心');
  assert.equal(s1.switchedAt, T);
  const v1 = nuanceView(s1, envyOpts);
  assert.equal(v1.compound, '放心');
  assert.ok(v1.reason.includes('切换冷却'));
  const laterOpts = { ...envyOpts, at: T + NUANCE_SWITCH_COOLDOWN_MS + 3000 };
  const s2 = advanceNuance(s1, laterOpts);
  assert.equal(s2.label, '吃醋');
  assert.equal(s2.switchedAt, laterOpts.at);
  const v2 = nuanceView(s2, laterOpts);
  assert.equal(v2.compound, '吃醋');
  assert.ok(!v2.reason.includes('切换冷却'));
});

// 26
test('共情与修复可穿透切换冷却（紧急硬约束）', () => {
  const s0 = advanceNuance(null, { at: T });
  const sad = nuanceView(s0, { at: T + 500, empathy: 'sad' });
  assert.equal(sad.compound, '心疼');
  const traits = { attachment: 90, restraint: 30, pride: 80 };
  const sH = advanceNuance(null, { at: T, mood: { hurt: 0.8, anger: 0.6 }, traits });
  assert.notEqual(sH.label, '受宠若惊');
  const repairOpts = { at: T + 2000, mood: { hurt: 0.7, anger: 0.4 }, events: [{ id: 'apology', w: 1 }, { id: 'envy', w: 1 }], repair: 0.9, traits };
  const sRepair = advanceNuance(sH, repairOpts);
  const vRepair = nuanceView(sRepair, repairOpts);
  assert.equal(vRepair.compound, '受宠若惊');
  assert.ok(vRepair.reason.includes('不秒开心'));
  assert.ok(!['吃醋', '闹别扭', '失落', '撒娇', '小得意', '放心'].includes(vRepair.compound));
});

// 27
test('掩饰：高克制外放低会强装镇定，低克制外放高会闹别扭', () => {
  const highOpts = { at: T, mood: { anger: 0.8, hurt: 0.5 }, events: [{ id: 'insult', w: 1 }], traits: { restraint: 80, expressiveness: 20 } };
  const lowOpts = { at: T, mood: { anger: 0.8, hurt: 0.5 }, events: [{ id: 'insult', w: 1 }], traits: { restraint: 20, expressiveness: 80, sensitivity: 60 } };
  const high = advanceNuance(null, highOpts);
  const low = advanceNuance(null, lowOpts);
  assert.equal(nuanceView(high, highOpts).compound, '强装镇定');
  assert.equal(nuanceView(low, lowOpts).compound, '闹别扭');
  assert.ok(high.mask > low.mask, 'high mask ' + high.mask + ' <= low ' + low.mask);
  assert.ok(nuanceView(high, highOpts).prompt.includes('强装镇定'));
  assert.ok(!nuanceView(low, lowOpts).prompt.includes('强装镇定'));
});

// 28
test('反弹：压住的情绪在亲和回流后产生 rebound，并写进提示与原因', () => {
  const tr = { restraint: 85, expressiveness: 15, attachment: 60 };
  const s1 = advanceNuance(null, { at: T, mood: { anger: 0.85, hurt: 0.5 }, events: [{ id: 'insult', w: 1 }], traits: tr });
  const s2state = advanceNuance(s1, { at: T + 2000, mood: { joy: 0.5, shy: 0.4, hurt: 0.1 }, events: [{ id: 'hug', w: 1 }], traits: tr });
  assert.ok(s2state.rebound > 0.2, 'rebound=' + s2state.rebound);
  const v2 = nuanceView(s2state, { at: T + 2000, mood: { joy: 0.5, shy: 0.4, hurt: 0.1 }, events: [{ id: 'hug', w: 1 }], traits: tr });
  assert.ok(v2.prompt.includes('反弹') && v2.reason.includes('反弹'));
  // 冷却过后可见受宠若惊（心慌的反弹）
  const laterOpts = { at: T + NUANCE_SWITCH_COOLDOWN_MS + 1000, mood: { joy: 0.5, shy: 0.4, hurt: 0.1 }, events: [{ id: 'hug', w: 1 }], traits: tr };
  const s3 = advanceNuance(s2state, laterOpts);
  const v3 = nuanceView(s3, laterOpts);
  assert.equal(v3.compound, '受宠若惊');
  assert.ok(v3.reason.includes('反弹'));
  // 反弹随时间衰减
  const s4 = advanceNuance(s3, { at: laterOpts.at + 5 * 60 * 1000, mood: {}, traits: tr });
  assert.ok(s4.rebound < s3.rebound * 0.5, s4.rebound + ' vs ' + s3.rebound);
});

// 29
test('情绪惯性与残留：情绪退去后余温仍在，时间足够久才回落', () => {
  const tr = { resilience: 50, sensitivity: 50 };
  const s1 = advanceNuance(null, { at: T, mood: { joy: 0.9, smug: 0.8 }, traits: tr });
  const s2 = advanceNuance(s1, { at: T + 5000, mood: {}, traits: tr });
  assert.ok(s2.core.joy > 0.2, '5 秒后应有残留: ' + s2.core.joy);
  assert.ok(s2.core.joy < s1.core.joy, '残留应比刚发生低: ' + s2.core.joy + ' / ' + s1.core.joy);
  const v2 = nuanceView(s2, { at: T + 5000, mood: {}, traits: tr });
  assertViewShape(v2, '残留视图');
  const s3 = advanceNuance(s2, { at: T + 30 * 60 * 1000, mood: {}, traits: tr });
  assert.ok(s3.core.joy < 0.05, '30 分钟后应基本回落: ' + s3.core.joy);
});

// 30
test('恢复速度：韧性高/敏感低恢复更快、残留更低', () => {
  const run = (tr) => {
    const s1 = advanceNuance(null, { at: T, mood: { joy: 0.9, smug: 0.8 }, traits: tr });
    return advanceNuance(s1, { at: T + 60000, mood: {}, traits: tr });
  };
  const low = run({ resilience: 10, sensitivity: 80 });
  const high = run({ resilience: 90, sensitivity: 20 });
  assert.ok(high.recovery > low.recovery, high.recovery + ' / ' + low.recovery);
  assert.ok(high.core.joy < low.core.joy, high.core.joy + ' / ' + low.core.joy);
  assert.ok(low.recovery >= 0.5 && high.recovery <= 1.5);
  // 中文 trait 别名与 0..1 写法等价
  const cn = advanceNuance(null, { at: T, mood: { joy: 0.5 }, traits: { 恢复力: 90, 敏感: 10 } });
  assert.ok(cn.recovery > 1.1, '中文 trait 别名应生效: ' + cn.recovery);
  const unit = advanceNuance(null, { at: T, mood: { joy: 0.5 }, traits: { resilience: 0.9, sensitivity: 0.1 } });
  assert.equal(cn.recovery, unit.recovery);
});

// 31
test('受伤记忆：wound 随时间衰减，修复加速愈合，但不会瞬间清零', () => {
  const tr = { restraint: 50 };
  const s1 = advanceNuance(null, { at: T, mood: { hurt: 0.8 }, traits: tr });
  assert.ok(s1.wound > 0.75 && s1.woundAt === T);
  const later = T + 3 * 60 * 1000;
  const noRepair = advanceNuance(s1, { at: later, mood: {}, traits: tr });
  const withRepair = advanceNuance(s1, { at: later, mood: {}, traits: tr, repair: 0.9 });
  assert.ok(noRepair.wound > 0 && noRepair.wound < s1.wound, '无修复也应自然衰减: ' + noRepair.wound);
  assert.ok(withRepair.wound < noRepair.wound, '修复应加速愈合: ' + withRepair.wound + ' / ' + noRepair.wound);
  assert.ok(withRepair.wound > 0, 'hold 已过但修复也不能把陈伤直接清零');
});

// 32
test('边界输入与视图契约：异常事件/空值不崩，initiative 0.7..1.3、voice 白名单、owner 提升主动性', () => {
  const weird = {
    at: T,
    mood: { joy: 5, anger: -2, hurt: 'x', shy: 0.2, lust: NaN, tired: null, bored: undefined, smug: 0.3 },
    events: [null, 42, 'relief', { id: 'unknown', w: 1 }, { id: 'relief', w: 0 }, { id: 'relief', w: -1 }, { id: 'praise', w: 99 }, { id: '道歉', w: 1 }],
    traits: { resilience: 200, sensitivity: -50, restraint: 'abc', attachment: null },
    repair: 'apology', affinity: -999, owner: true, empathy: 'SAD',
  };
  const s = advanceNuance(null, weird);
  assertStateShape(s);
  const v = nuanceView(s, weird);
  assertViewShape(v, '异常输入');
  assert.equal(v.compound, '心疼');
  for (const badOpts of [null, undefined, { events: 'not-array' }, { events: null, mood: null, traits: null, empathy: null, repair: null }]) {
    const st = advanceNuance(null, badOpts || {});
    assertStateShape(st);
    assertViewShape(nuanceView(st, badOpts || {}), '空参');
  }
  // 极端矩阵检查 initiative 与 voice 白名单
  const matrix = [
    { at: T, mood: { joy: 1, smug: 1 }, events: [{ id: 'praise_work', w: 2 }], traits: { pride: 100, attachment: 100, resilience: 100 }, owner: true, affinity: 100 },
    { at: T, mood: { anger: 1, hurt: 1, tired: 1, bored: 1 }, events: [{ id: 'insult', w: 2 }], traits: { restraint: 100, sensitivity: 100, resilience: 0, expressiveness: 0 }, owner: false, affinity: -100 },
    { at: T, mood: { shy: 1, lust: 1, joy: 1 }, events: [{ id: 'hug', w: 2 }], traits: { restraint: 0, attachment: 100, expressiveness: 100 }, owner: true, affinity: 100 },
    { at: T, mood: { hurt: 1 }, events: [{ id: 'apology', w: 2 }], repair: 1, traits: { restraint: 100, pride: 100 }, owner: true },
    { at: T, mood: {}, events: [{ id: 'relief', w: 2 }], traits: { explain: 100, restraint: 100, expressiveness: 0 } },
  ];
  for (const opts of matrix) {
    const st = advanceNuance(null, opts);
    assertStateShape(st);
    assertViewShape(nuanceView(st, opts), '矩阵');
  }
  // owner 提升主动性
  const noOwner = nuanceView(advanceNuance(null, { at: T }), { at: T });
  const withOwner = nuanceView(advanceNuance(null, { at: T, owner: true }), { at: T, owner: true });
  assert.ok(withOwner.initiative > noOwner.initiative, withOwner.initiative + ' / ' + noOwner.initiative);
  assert.equal(noOwner.voiceProfile, '');
});
