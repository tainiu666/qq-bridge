import assert from 'node:assert/strict';
import { compareReferences } from '../src/reference-compare.js';
import { summarizeTakes } from '../src/voice-tune-score.js';

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const V = (eres, cam, mos = 3.0, coverage = 0.8) => ({ eres, cam, mos, coverage });
const repeat = (v) => [v, v, v, v];
function variantRows(variant, sentences) {
  return sentences.map((v, sentence) => ({
    variant,
    sentence,
    eres: v.eres,
    cam: v.cam,
    mos: v.mos,
    coverage: v.coverage,
    ok: v.ok !== false,
  }));
}
function pick(rows, variant, sentences) {
  return sentences.map((sentence) => rows.find((row) => row.variant === variant && row.sentence === sentence));
}

test('前两句与后两句均通过时选中候选', () => {
  const rows = [
    ...variantRows(0, repeat(V(0.6, 0.6))),
    ...variantRows(1, repeat(V(0.8, 0.8, 3.5, 0.9))),
  ];
  const result = compareReferences(rows);
  assert.equal(result.selected, 1);
  assert.equal(result.nominee, 1);
  assert.deepEqual(result.groups.map((g) => g.variant), [0, 1]);
  assert.deepEqual(result.groups[0].train, summarizeTakes(pick(rows, 0, [0, 1])));
  assert.deepEqual(result.groups[0].validation, summarizeTakes(pick(rows, 0, [2, 3])));
  assert.deepEqual(result.groups[1].all, summarizeTakes(pick(rows, 1, [0, 1, 2, 3])));
  assert.deepEqual(Object.keys(result.groups[0]).sort(), ['all', 'train', 'validation', 'variant']);
});

test('多个合格候选取前两句分数最高者', () => {
  const rows = [
    ...variantRows(0, repeat(V(0.6, 0.6))),
    ...variantRows(1, repeat(V(0.7, 0.7, 3.2, 0.85))),
    ...variantRows(2, repeat(V(0.9, 0.9, 3.8, 0.95))),
    ...variantRows(3, repeat(V(0.8, 0.8, 3.5, 0.9))),
  ];
  const result = compareReferences(rows);
  assert.equal(result.nominee, 2);
  assert.equal(result.selected, 2);
  assert.deepEqual(result.groups.map((g) => g.variant), [0, 1, 2, 3]);
});

test('双声纹综合未提升的候选不被提名', () => {
  const rows = [
    ...variantRows(0, repeat(V(0.6, 0.35))),
    ...variantRows(1, repeat(V(0.6, 0.35, 4.5, 1.0))),
  ];
  const result = compareReferences(rows);
  assert.equal(result.nominee, null);
  assert.equal(result.selected, 0);
});

test('双声纹综合提升但分数未提升的候选不被提名', () => {
  const rows = [
    ...variantRows(0, repeat(V(0.6, 0.35, 3.5, 1.0))),
    ...variantRows(1, repeat(V(0.62, 0.35, 2.7, 0.7))),
  ];
  const result = compareReferences(rows);
  assert.equal(result.nominee, null);
  assert.equal(result.selected, 0);
});

test('前两句不合格的候选不被提名', () => {
  const rows = [
    ...variantRows(0, repeat(V(0.6, 0.6))),
    ...variantRows(1, [V(0.8, 0.8, 3.5, 0.9), { ...V(0.8, 0.8, 3.5, 0.9), ok: false }, V(0.8, 0.8, 3.5, 0.9), V(0.8, 0.8, 3.5, 0.9)]),
  ];
  const result = compareReferences(rows);
  assert.equal(result.nominee, null);
  assert.equal(result.selected, 0);
});

test('后两句不合格时保留基准', () => {
  const rows = [
    ...variantRows(0, repeat(V(0.6, 0.6))),
    ...variantRows(1, [V(0.8, 0.8, 3.5, 0.9), V(0.8, 0.8, 3.5, 0.9), { ...V(0.8, 0.8, 3.5, 0.9), ok: false }, V(0.8, 0.8, 3.5, 0.9)]),
  ];
  const result = compareReferences(rows);
  assert.equal(result.nominee, 1);
  assert.equal(result.selected, 0);
});

test('后两句双声纹加权均值下降时保留基准', () => {
  const rows = [
    ...variantRows(0, repeat(V(0.6, 0.6))),
    ...variantRows(1, [V(0.8, 0.8, 3.5, 0.9), V(0.8, 0.8, 3.5, 0.9), V(0.55, 0.4, 3.5, 0.9), V(0.55, 0.4, 3.5, 0.9)]),
  ];
  const result = compareReferences(rows);
  assert.equal(result.nominee, 1);
  assert.equal(result.selected, 0);
});

test('四句 eres 均值下降时保留基准', () => {
  const rows = [
    ...variantRows(0, repeat(V(0.6, 0.6))),
    ...variantRows(1, [V(0.61, 0.8, 3.5, 0.9), V(0.61, 0.8, 3.5, 0.9), V(0.5, 0.8, 3.5, 0.9), V(0.5, 0.8, 3.5, 0.9)]),
  ];
  const result = compareReferences(rows);
  assert.equal(result.nominee, 1);
  assert.equal(result.selected, 0);
});

test('四句 cam 均值下降时保留基准', () => {
  const rows = [
    ...variantRows(0, repeat(V(0.6, 0.6))),
    ...variantRows(1, [V(0.8, 0.61, 3.5, 0.9), V(0.8, 0.61, 3.5, 0.9), V(0.8, 0.58, 3.5, 0.9), V(0.8, 0.58, 3.5, 0.9)]),
  ];
  const result = compareReferences(rows);
  assert.equal(result.nominee, 1);
  assert.equal(result.selected, 0);
});

test('MOS 降幅恰为 0.05 时允许通过', () => {
  const rows = [
    ...variantRows(0, repeat(V(0.6, 0.6, 3.4))),
    ...variantRows(1, repeat(V(0.8, 0.8, 3.35, 0.9))),
  ];
  const result = compareReferences(rows);
  assert.equal(result.selected, 1);
});

test('MOS 降幅超过 0.05 时保留基准', () => {
  const rows = [
    ...variantRows(0, repeat(V(0.6, 0.6, 3.4))),
    ...variantRows(1, repeat(V(0.8, 0.8, 3.34, 0.9))),
  ];
  const result = compareReferences(rows);
  assert.equal(result.nominee, 1);
  assert.equal(result.selected, 0);
});

test('coverage 下降时保留基准', () => {
  const rows = [
    ...variantRows(0, repeat(V(0.6, 0.6, 3.0, 0.9))),
    ...variantRows(1, repeat(V(0.8, 0.8, 3.5, 0.8))),
  ];
  const result = compareReferences(rows);
  assert.equal(result.nominee, 1);
  assert.equal(result.selected, 0);
});

test('缺样、重复与缺基准均抛错', () => {
  const full = [
    ...variantRows(0, repeat(V(0.6, 0.6))),
    ...variantRows(1, repeat(V(0.8, 0.8, 3.5, 0.9))),
  ];
  assert.throws(() => compareReferences(full.slice(0, -1)), /缺少/);
  assert.throws(() => compareReferences([...full, full[0]]), /重复/);
  assert.throws(() => compareReferences(variantRows(1, repeat(V(0.8, 0.8, 3.5, 0.9)))), /基准/);
  assert.throws(() => compareReferences('not-an-array'), /数组/);
});

console.log(`\n全部通过：${passed} 项`);
