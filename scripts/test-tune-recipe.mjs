import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTuneRecipe } from '../src/voice-tune-recipe.js';

const FP = 'a'.repeat(64);
const CONTEXT = Object.freeze({ fingerprint: FP, lang: 'zh', profile: 'sweet' });

function makeRaw(overrides = {}) {
  return {
    version: 1,
    fingerprint: FP,
    lang: 'zh',
    profile: 'sweet',
    synth: {
      speed_factor: 1,
      temperature: 1,
      top_k: 15,
      top_p: 0.9,
      repetition_penalty: 1.1,
      text_split_method: 'cut2',
    },
    aux: [],
    ...overrides,
  };
}

function withSynth(patch) {
  const raw = makeRaw();
  raw.synth = { ...raw.synth, ...patch };
  return raw;
}

test('合法配方返回清洗后的 {synth, aux}', () => {
  const raw = makeRaw({ aux: ['aux1.wav', 'aux3.wav'] });
  const out = parseTuneRecipe(raw, CONTEXT);
  assert.deepEqual(out, { synth: raw.synth, aux: ['aux1.wav', 'aux3.wav'] });
  assert.deepEqual(Object.keys(out).sort(), ['aux', 'synth']);
  assert.notEqual(out, raw);
  assert.notEqual(out.synth, raw.synth);
  assert.notEqual(out.aux, raw.aux);
});

test('十个档位与三个语种各自通过严格匹配', () => {
  for (const profile of ['daily', 'sweet', 'spicy', 'explain', 'coax', 'sad', 'angry', 'sleepy', 'excited', 'whisper']) {
    assert.ok(parseTuneRecipe(makeRaw({ profile }), { fingerprint: FP, lang: 'zh', profile }), profile);
  }
  for (const lang of ['zh', 'ja', 'en']) {
    assert.ok(parseTuneRecipe(makeRaw({ lang }), { fingerprint: FP, lang, profile: 'sweet' }), lang);
  }
});

test('所有数值边界含端点，越界一侧即拒', () => {
  const ok = [
    { speed_factor: 0.7 }, { speed_factor: 1.6 },
    { temperature: 0.5 }, { temperature: 1.5 },
    { top_k: 5 }, { top_k: 40 },
    { top_p: 0.5 }, { top_p: 1 },
    { repetition_penalty: 1 }, { repetition_penalty: 1.6 },
  ];
  for (const patch of ok) assert.ok(parseTuneRecipe(withSynth(patch), CONTEXT), JSON.stringify(patch));
  const bad = [
    { speed_factor: 0.6999 }, { speed_factor: 1.6001 },
    { temperature: 0.4999 }, { temperature: 1.5001 },
    { top_k: 4 }, { top_k: 41 },
    { top_p: 0.4999 }, { top_p: 1.0001 },
    { repetition_penalty: 0.9999 }, { repetition_penalty: 1.6001 },
  ];
  for (const patch of bad) assert.equal(parseTuneRecipe(withSynth(patch), CONTEXT), null, JSON.stringify(patch));
});

test('数值必须是有限 number，top_k 必须是整数', () => {
  for (const patch of [
    { speed_factor: '1' }, { speed_factor: NaN }, { speed_factor: Infinity }, { speed_factor: null }, { speed_factor: undefined },
    { temperature: '1' }, { top_p: true }, { repetition_penalty: [1] },
    { top_k: 5.5 }, { top_k: '10' }, { top_k: NaN }, { top_k: null }, { top_k: 6.0000001 },
  ]) {
    assert.equal(parseTuneRecipe(withSynth(patch), CONTEXT), null, JSON.stringify(patch));
  }
});

test('text_split_method 只接受 cut0..cut5 字符串', () => {
  for (let i = 0; i <= 5; i += 1) {
    assert.ok(parseTuneRecipe(withSynth({ text_split_method: `cut${i}` }), CONTEXT));
  }
  for (const bad of ['cut6', 'cut', 'CUT0', ' cut0', '', 'cut0 ', null, 0]) {
    assert.equal(parseTuneRecipe(withSynth({ text_split_method: bad }), CONTEXT), null, String(bad));
  }
});

test('synth 必须含且仅含六个键', () => {
  const missing = makeRaw();
  delete missing.synth.text_split_method;
  assert.equal(parseTuneRecipe(missing, CONTEXT), null);
  assert.equal(parseTuneRecipe(withSynth({ extra: 1 }), CONTEXT), null);
  assert.equal(parseTuneRecipe(withSynth({}), CONTEXT) !== null, true);
  const raw = makeRaw();
  raw.synth = null;
  assert.equal(parseTuneRecipe(raw, CONTEXT), null);
  raw.synth = [];
  assert.equal(parseTuneRecipe(raw, CONTEXT), null);
  raw.synth = 'x';
  assert.equal(parseTuneRecipe(raw, CONTEXT), null);
});

test('fingerprint 必须是小写 sha256 且严格等于上下文', () => {
  assert.equal(parseTuneRecipe(makeRaw({ fingerprint: 'a'.repeat(63) }), CONTEXT), null);
  assert.equal(parseTuneRecipe(makeRaw({ fingerprint: 'a'.repeat(65) }), CONTEXT), null);
  assert.equal(parseTuneRecipe(makeRaw({ fingerprint: 'A'.repeat(64) }), CONTEXT), null);
  assert.equal(parseTuneRecipe(makeRaw({ fingerprint: 'g'.repeat(64) }), CONTEXT), null);
  assert.equal(parseTuneRecipe(makeRaw({ fingerprint: 'b'.repeat(64) }), CONTEXT), null);
  assert.equal(parseTuneRecipe(makeRaw({ fingerprint: ` ${FP}` }), CONTEXT), null);
  assert.equal(parseTuneRecipe(makeRaw({ fingerprint: FP }), { ...CONTEXT, fingerprint: 'A'.repeat(64) }), null);
  assert.equal(parseTuneRecipe(makeRaw({ fingerprint: FP }), { lang: 'zh', profile: 'sweet' }), null);
  assert.equal(parseTuneRecipe(makeRaw({ fingerprint: FP }), null), null);
});

test('lang 与 profile 必须受支持且与上下文严格一致', () => {
  assert.equal(parseTuneRecipe(makeRaw({ lang: 'fr' }), { ...CONTEXT, lang: 'fr' }), null);
  assert.equal(parseTuneRecipe(makeRaw({ lang: 'ja' }), CONTEXT), null);
  assert.equal(parseTuneRecipe(makeRaw({ lang: 'zh' }), { ...CONTEXT, lang: 'en' }), null);
  assert.equal(parseTuneRecipe(makeRaw({ profile: 'unknown' }), { ...CONTEXT, profile: 'unknown' }), null);
  assert.equal(parseTuneRecipe(makeRaw({ profile: 'daily' }), CONTEXT), null);
  assert.equal(parseTuneRecipe(makeRaw({ profile: 'sweet' }), { ...CONTEXT, profile: 'daily' }), null);
  assert.equal(parseTuneRecipe(makeRaw(), { lang: 'zh' }), null);
});

test('raw 顶层结构与 version 严格校验', () => {
  assert.equal(parseTuneRecipe(makeRaw({ version: 2 }), CONTEXT), null);
  assert.equal(parseTuneRecipe(makeRaw({ version: '1' }), CONTEXT), null);
  assert.equal(parseTuneRecipe(makeRaw({ version: true }), CONTEXT), null);
  assert.equal(parseTuneRecipe(makeRaw({ extra: true }), CONTEXT), null);
  for (const key of ['version', 'fingerprint', 'lang', 'profile', 'synth', 'aux']) {
    const raw = makeRaw();
    delete raw[key];
    assert.equal(parseTuneRecipe(raw, CONTEXT), null, key);
  }
  for (const bad of [null, undefined, 0, 'x', [], [makeRaw()], true]) {
    assert.equal(parseTuneRecipe(bad, CONTEXT), null, String(bad));
  }
});

test('aux 为 0..2 个去重的 aux1.wav..aux3.wav', () => {
  assert.ok(parseTuneRecipe(makeRaw({ aux: [] }), CONTEXT));
  assert.ok(parseTuneRecipe(makeRaw({ aux: ['aux2.wav'] }), CONTEXT));
  assert.ok(parseTuneRecipe(makeRaw({ aux: ['aux3.wav', 'aux1.wav'] }), CONTEXT));
  assert.equal(parseTuneRecipe(makeRaw({ aux: ['aux1.wav', 'aux2.wav', 'aux3.wav'] }), CONTEXT), null);
  assert.equal(parseTuneRecipe(makeRaw({ aux: ['aux1.wav', 'aux1.wav'] }), CONTEXT), null);
  for (const bad of [['aux0.wav'], ['aux4.wav'], ['AUX1.WAV'], ['aux1.wav '], ['aux1.mp3'], ['../aux1.wav'], [1], [null], ['aux1.wav', 2]]) {
    assert.equal(parseTuneRecipe(makeRaw({ aux: bad }), CONTEXT), null, JSON.stringify(bad));
  }
  for (const bad of [null, undefined, 'aux1.wav', { 0: 'aux1.wav', length: 1 }]) {
    assert.equal(parseTuneRecipe(makeRaw({ aux: bad }), CONTEXT), null, String(bad));
  }
});

test('纯函数：不修改入参，重复调用结果互不共享', () => {
  const raw = makeRaw({ aux: ['aux1.wav'] });
  const snapshot = JSON.stringify(raw);
  const a = parseTuneRecipe(raw, CONTEXT);
  const b = parseTuneRecipe(raw, CONTEXT);
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(raw), snapshot);
  a.synth.top_k = 99;
  a.aux.push('aux2.wav');
  assert.equal(b.synth.top_k, 15);
  assert.deepEqual(b.aux, ['aux1.wav']);
  assert.equal(raw.synth.top_k, 15);
  assert.deepEqual(raw.aux, ['aux1.wav']);
  assert.equal(parseTuneRecipe(makeRaw(), undefined), null);
});

test('合法配方不夹带额外字段', () => {
  const out = parseTuneRecipe(makeRaw(), CONTEXT);
  assert.deepEqual(Object.keys(out.synth).sort(), ['repetition_penalty', 'speed_factor', 'temperature', 'text_split_method', 'top_k', 'top_p']);
  assert.equal(out.aux.length, 0);
});