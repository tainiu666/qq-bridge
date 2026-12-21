/**
 * rankReferences 离线测试：全部使用合成数据，不读写外部状态。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { rankReferences } from '../src/reference-rank.js';

const ANCHOR = { f0: 200, cps: 5, rms: -20 };
const BASE = {
  id: 'base', start: 0, end: 2,
  eres: 0.8, cam: 0.8, mos: 3,
  f0: 200, cps: 5, rms: -20,
  voiced: 0.8, clip: 0.01, text: '合成文本',
};
const make = (over = {}) => ({ ...BASE, ...over });
const ids = (rows) => rows.map((row) => row.id);
const close = (actual, expected, eps = 1e-9) => {
  assert.ok(Math.abs(actual - expected) < eps, `expected ${expected}, got ${actual}`);
};

test('非数组输入返回空数组', () => {
  assert.deepEqual(rankReferences(undefined, ANCHOR), []);
  assert.deepEqual(rankReferences(null, ANCHOR), []);
  assert.deepEqual(rankReferences({}, ANCHOR), []);
  assert.deepEqual(rankReferences([], ANCHOR), []);
});

test('按得分降序并保留原字段，score 在 0..100', () => {
  const low = make({ id: 'low', start: 10, end: 12, eres: 0.5, cam: 0.5, mos: 1, f0: 220, cps: 6, rms: -22 });
  const high = make({ id: 'high', start: 0, end: 2, eres: 1, cam: 1, mos: 5 });
  const mid = make({ id: 'mid', start: 5, end: 7, eres: 0.7, cam: 0.7, mos: 3 });
  const input = [low, mid, high];
  const snapshot = JSON.stringify(input);
  const out = rankReferences(input, ANCHOR);

  assert.deepEqual(ids(out), ['high', 'mid', 'low']);
  assert.equal(out[0].score, 100);
  for (const row of out) {
    assert.ok(row.score >= 0 && row.score <= 100);
    for (const key of Object.keys(BASE)) assert.ok(key in row, `missing ${key}`);
    const { score, ...rest } = row;
    assert.ok(typeof score === 'number');
    assert.ok(!('score' in BASE));
    assert.deepEqual(Object.keys(rest).sort(), Object.keys(BASE).sort());
  }
  const { score: ignored, ...lowRest } = out[2];
  assert.deepEqual(lowRest, low);
  assert.equal(JSON.stringify(input), snapshot);
  out[0].text = '被改动';
  assert.equal(high.text, '合成文本');
});

test('精确匹配目标且声纹自然度已知时得分可复算', () => {
  const out = rankReferences([make({ id: 'exact' })], ANCHOR);
  assert.equal(out.length, 1);
  // 45*0.8 + 20*0.8 + 15*(3-1)/4 + 8 + 6 + 6 = 79.5
  close(out[0].score, 79.5);
});

test('过滤无效候选：结构、数值、区间、文本', () => {
  const invalid = [
    null, undefined, 'x', 42, [], {},
    make({ eres: Number.NaN }),
    make({ cam: Infinity }),
    make({ mos: undefined }),
    make({ f0: 0 }),
    make({ cps: -1 }),
    make({ rms: 'loud' }),
    make({ voiced: -0.01 }),
    make({ clip: 1.5 }),
    make({ text: '' }),
    make({ text: '   \n\t' }),
    make({ text: null }),
    make({ start: -1, end: 2 }),
    make({ start: 2, end: 2 }),
    make({ start: 3, end: 2 }),
    make({ eres: 0.49 }),
    make({ clip: 0.06 }),
    make({ voiced: 0 }),
    make({ mos: 5.1 }),
    make({ mos: 0.9 }),
    make({ cam: 1.01 }),
  ];
  assert.deepEqual(rankReferences(invalid, ANCHOR), []);
});

test('过滤边界：声纹恰为 0.5、削波恰为 0.05 的候选保留', () => {
  const out = rankReferences([
    make({ id: 'eres-edge', start: 0, end: 1, eres: 0.5 }),
    make({ id: 'clip-edge', start: 2, end: 3, clip: 0.05 }),
  ], ANCHOR);
  assert.deepEqual(ids(out), ['clip-edge', 'eres-edge']);
});

test('声纹与自然度权重优先于目标音高语速响度匹配', () => {
  const voice = make({
    id: 'voice', start: 0, end: 2,
    eres: 0.9, cam: 0.9, mos: 5,
    f0: 400, cps: 10, rms: -32,
  });
  const target = make({
    id: 'target', start: 5, end: 7,
    eres: 0.6, cam: 0.5, mos: 2,
  });
  const out = rankReferences([target, voice], ANCHOR);
  assert.deepEqual(ids(out), ['voice', 'target']);
  // voice: 45*0.9 + 20*0.9 + 15*1 + 0 = 73.5
  close(out[0].score, 73.5);
  // target: 45*0.6 + 20*0.5 + 15*0.25 + 8 + 6 + 6 = 60.75
  close(out[1].score, 60.75);
});

test('同等声纹与自然度下，目标音高/语速/响度越接近得分越高', () => {
  const exact = make({ id: 'exact', start: 0, end: 1 });
  const half = make({ id: 'half', start: 2, end: 3, f0: 200 * 2 ** (6 / 12) });
  const far = make({ id: 'far', start: 4, end: 5, f0: 400, cps: 10, rms: -32 });
  const out = rankReferences([far, half, exact], ANCHOR);
  assert.deepEqual(ids(out), ['exact', 'half', 'far']);
  // half 只丢音高一半（4 分），far 音高/语速/响度三项全丢（20 分）。
  close(out[0].score - out[1].score, 4);
  close(out[1].score - out[2].score, 16);
  close(out[0].score - out[2].score, 20);
  // 语速失配 100% 时该项归零：差值恰为 6。
  const cpsFar = rankReferences([
    make({ id: 'a', start: 0, end: 1 }),
    make({ id: 'b', start: 2, end: 3, cps: 10 }),
  ], ANCHOR);
  close(cpsFar[0].score - cpsFar[1].score, 6);
  // 响度失配 12 dB 时该项归零：差值恰为 6。
  const rmsFar = rankReferences([
    make({ id: 'a', start: 0, end: 1 }),
    make({ id: 'b', start: 2, end: 3, rms: -32 }),
  ], ANCHOR);
  close(rmsFar[0].score - rmsFar[1].score, 6);
});

test('anchor 缺失或字段无效时仍按声纹与自然度排序', () => {
  const a = make({ id: 'a', start: 0, end: 1 });
  const b = make({ id: 'b', start: 2, end: 3, f0: 999, cps: 99, rms: 0 });
  for (const anchor of [undefined, null, {}, 'bad', [], { f0: Number.NaN, cps: -5, rms: 'x' }]) {
    const out = rankReferences([a, b], anchor);
    assert.deepEqual(ids(out), ['a', 'b']);
    // 45*0.8 + 20*0.8 + 15*0.5 = 59.5
    close(out[0].score, 59.5);
    close(out[1].score, 59.5);
  }
  // 只有 anchor.f0 有效时仅计入音高项：59.5 + 8 = 67.5。
  const partial = rankReferences([a], { f0: 200 });
  close(partial[0].score, 67.5);
});

test('压制相邻重叠段：高分为先，保留不重叠片段', () => {
  const input = [
    make({ id: 'overlap', start: 1, end: 3, eres: 0.9, cam: 0.9, mos: 5 }),
    make({ id: 'separate', start: 5, end: 6, eres: 0.7, cam: 0.7, mos: 4 }),
    make({ id: 'high', start: 0, end: 2, eres: 1, cam: 1, mos: 5 }),
    make({ id: 'touch', start: 2, end: 4, eres: 0.8, cam: 0.8, mos: 4.5 }),
  ];
  const out = rankReferences(input, ANCHOR);
  assert.deepEqual(ids(out), ['high', 'touch', 'separate']);
  for (let i = 0; i < out.length; i += 1) {
    for (let j = i + 1; j < out.length; j += 1) {
      assert.ok(out[i].end <= out[j].start || out[j].end <= out[i].start);
    }
  }
});

test('重叠压制按贪心链：与已丢弃片段重叠不构成丢弃理由', () => {
  const input = [
    make({ id: 'C', start: 2.5, end: 4, eres: 0.7, cam: 0.7, mos: 4 }),
    make({ id: 'B', start: 1, end: 3, eres: 0.8, cam: 0.8, mos: 4.5 }),
    make({ id: 'A', start: 0, end: 2, eres: 0.9, cam: 0.9, mos: 5 }),
  ];
  const out = rankReferences(input, ANCHOR);
  assert.deepEqual(ids(out), ['A', 'C']);
});

test('同分候选保持输入顺序', () => {
  const x = make({ id: 'x', start: 0, end: 1 });
  const y = make({ id: 'y', start: 2, end: 3 });
  assert.deepEqual(ids(rankReferences([x, y], ANCHOR)), ['x', 'y']);
  assert.deepEqual(ids(rankReferences([y, x], ANCHOR)), ['y', 'x']);
});

test('合成随机数据满足排序、互不重叠、确定性且不修改入参', () => {
  let seed = 0x5eed1234;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const span = (lo, hi) => lo + rand() * (hi - lo);
  const candidates = [];
  for (let i = 0; i < 80; i += 1) {
    const start = Math.floor(rand() * 30);
    const row = {
      id: `c${i}`,
      start,
      end: start + (rand() < 0.05 ? 0 : 1 + Math.floor(rand() * 3)),
      eres: rand() < 0.1 ? Number.NaN : span(0.3, 1),
      cam: span(0, 1),
      mos: span(0.8, 5.2),
      f0: span(80, 400),
      cps: span(1, 10),
      rms: span(-40, -5),
      voiced: rand() < 0.1 ? 0 : span(0.05, 1),
      clip: rand() < 0.1 ? 0.2 : span(0, 0.05),
      text: rand() < 0.1 ? '   ' : `片段${i}`,
    };
    candidates.push(rand() < 0.03 ? null : row);
  }
  const anchor = { f0: span(100, 300), cps: span(2, 8), rms: span(-35, -10) };
  const snapshot = JSON.stringify(candidates);
  const outA = rankReferences(candidates, anchor);
  const outB = rankReferences(candidates, anchor);
  assert.deepEqual(outA, outB);
  assert.equal(JSON.stringify(candidates), snapshot);
  assert.ok(outA.length > 0);
  for (let i = 0; i < outA.length; i += 1) {
    const row = outA[i];
    assert.ok(row.score >= 0 && row.score <= 100);
    assert.ok(row.eres >= 0.5 && row.clip <= 0.05 && row.voiced > 0);
    assert.ok(row.end > row.start && row.text.trim() !== '');
    if (i > 0) assert.ok(outA[i - 1].score >= row.score);
    for (let j = i + 1; j < outA.length; j += 1) {
      assert.ok(row.end <= outA[j].start || outA[j].end <= row.start);
    }
  }
});
