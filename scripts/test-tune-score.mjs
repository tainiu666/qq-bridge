import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreTake, summarizeTakes } from '../src/voice-tune-score.js';

const makeRow = (overrides = {}) => ({
  eres: 0.5,
  cam: 0.35,
  coverage: 0.7,
  mos: 2.7,
  ok: true,
  ...overrides,
});

const near = (actual, expected, label = 'value') => {
  assert.ok(Number.isFinite(actual), `${label} 应为有限数；实际 ${actual}`);
  assert.ok(Math.abs(actual - expected) <= 1e-12, `${label}: ${actual} != ${expected}`);
};

test('返回结构只含约定字段', () => {
  const scored = scoreTake(makeRow());
  assert.deepEqual(Object.keys(scored).sort(), ['eligible', 'reasons', 'score']);

  const summary = summarizeTakes([makeRow()]);
  assert.deepEqual(Object.keys(summary).sort(), ['cam', 'coverage', 'eligible', 'eres', 'mos', 'score']);
});

test('权重 40/20/20/20 与 0..100 计分', () => {
  const perfect = scoreTake(makeRow({ eres: 1, cam: 1, coverage: 1, mos: 5 }));
  assert.deepEqual(perfect, { eligible: true, score: 100, reasons: [] });

  const expectedByMetric = [
    ['eres', makeRow({ eres: 1, cam: 0, coverage: 0, mos: 1 }), 40],
    ['cam', makeRow({ eres: 0, cam: 1, coverage: 0, mos: 1 }), 20],
    ['coverage', makeRow({ eres: 0, cam: 0, coverage: 1, mos: 1 }), 20],
    ['mos', makeRow({ eres: 0, cam: 0, coverage: 0, mos: 5 }), 20],
  ];
  for (const [name, row, expected] of expectedByMetric) {
    const result = scoreTake(row);
    assert.equal(result.eligible, false, `${name} 单项不满足合格门槛`);
    near(result.score, expected, `${name} 权重`);
  }

  const zero = scoreTake(makeRow({ eres: 0, cam: 0, coverage: 0, mos: 1 }));
  assert.equal(zero.score, 0);
  assert.equal(zero.eligible, false);
  near(scoreTake(makeRow()).score, 49.5, '边界合格行分数');
});

test('合格边界：刚好达到每个门槛即可用', () => {
  const result = scoreTake(makeRow());
  assert.equal(result.eligible, true);
  assert.deepEqual(result.reasons, []);
  near(result.score, 49.5);
});

test('任一门槛不达标则不合格并给出原因', () => {
  const cases = [
    [{ eres: 0.4999 }, 'eres_below_threshold'],
    [{ cam: 0.3499 }, 'cam_below_threshold'],
    [{ coverage: 0.6999 }, 'coverage_below_threshold'],
    [{ mos: 2.6999 }, 'mos_below_threshold'],
    [{ ok: false }, 'ok_failed'],
  ];
  for (const [overrides, reason] of cases) {
    const result = scoreTake(makeRow(overrides));
    assert.equal(result.eligible, false, reason);
    assert.deepEqual(result.reasons, [reason]);
    assert.ok(result.score >= 0 && result.score <= 100, `${reason} 仍需返回合法分数`);
  }
});

test('缺失字段不可用：不合格且无分数', () => {
  for (const field of ['eres', 'cam', 'coverage', 'mos']) {
    const row = makeRow();
    delete row[field];
    const result = scoreTake(row);
    assert.equal(result.eligible, false, field);
    assert.equal(result.score, 0, field);
    assert.deepEqual(result.reasons, [`${field}_missing`], field);
  }

  for (const ok of [undefined, null, 1, 'true']) {
    const row = makeRow({ ok });
    if (ok === undefined) delete row.ok;
    const result = scoreTake(row);
    assert.equal(result.eligible, false, String(ok));
    assert.equal(result.score, 0, String(ok));
    assert.deepEqual(result.reasons, ['ok_missing'], String(ok));
  }
});

test('非有限数不可用', () => {
  for (const bad of [NaN, Infinity, -Infinity, null, '0.8']) {
    for (const field of ['eres', 'cam', 'coverage', 'mos']) {
      const result = scoreTake(makeRow({ [field]: bad }));
      assert.equal(result.eligible, false, `${field}=${String(bad)}`);
      assert.equal(result.score, 0, `${field}=${String(bad)}`);
      assert.ok(result.reasons.includes(`${field}_not_finite`), `${field}=${String(bad)}`);
    }
  }
});

test('超出取值域不可用', () => {
  const cases = [
    ['eres', 1.01], ['eres', -0.01],
    ['cam', 1.01], ['cam', -0.01],
    ['coverage', 1.01], ['coverage', -0.01],
    ['mos', 5.01], ['mos', 0.99],
  ];
  for (const [field, value] of cases) {
    const result = scoreTake(makeRow({ [field]: value }));
    assert.equal(result.eligible, false, `${field}=${value}`);
    assert.equal(result.score, 0, `${field}=${value}`);
    assert.deepEqual(result.reasons, [`${field}_out_of_range`], `${field}=${value}`);
  }
});

test('非对象输入按无效行处理', () => {
  for (const row of [null, undefined, [], 'row', 42, true]) {
    assert.deepEqual(scoreTake(row), { eligible: false, score: 0, reasons: ['row_invalid'] });
  }
});

test('纯函数：不修改入参，重复调用结果一致', () => {
  const frozen = Object.freeze(makeRow({ eres: 0.82, cam: 0.61, coverage: 0.93, mos: 4.1 }));
  const first = scoreTake(frozen);
  const second = scoreTake(frozen);
  assert.deepEqual(first, second);
  assert.deepEqual(first.reasons, []);

  const rows = [
    makeRow({ eres: 0.8, cam: 0.6, coverage: 0.9, mos: 4 }),
    makeRow({ eres: 0.6, cam: 0.4, coverage: 0.8, mos: 3 }),
  ];
  const snapshot = structuredClone(rows);
  const summaryA = summarizeTakes(rows);
  const summaryB = summarizeTakes(rows);
  assert.deepEqual(summaryA, summaryB);
  assert.deepEqual(rows, snapshot);

  const before = scoreTake(makeRow({ eres: 0.1 }));
  before.reasons.push('caller-mutation');
  const after = scoreTake(makeRow({ eres: 0.1 }));
  assert.equal(after.reasons.includes('caller-mutation'), false);
});

test('summarizeTakes：全部合格才合格，并返回各项均值', () => {
  const rows = [
    makeRow({ eres: 0.8, cam: 0.6, coverage: 0.9, mos: 4 }),
    makeRow({ eres: 0.6, cam: 0.4, coverage: 0.8, mos: 3 }),
  ];
  const summary = summarizeTakes(rows);
  assert.equal(summary.eligible, true);
  near(summary.score, 67.5, 'score 均值');
  near(summary.eres, 0.7, 'eres 均值');
  near(summary.cam, 0.5, 'cam 均值');
  near(summary.coverage, 0.85, 'coverage 均值');
  near(summary.mos, 3.5, 'mos 均值');
});

test('summarizeTakes：数值有效但低于门槛的行仍计入均值，组合不合格', () => {
  const passRow = makeRow({ eres: 0.8, cam: 0.6, coverage: 0.9, mos: 4 });
  const failingRow = makeRow({ eres: 0.4999, cam: 0.6, coverage: 0.9, mos: 4 });
  const summary = summarizeTakes([passRow, failingRow]);
  assert.equal(summary.eligible, false);
  near(summary.score, (77 + 64.996) / 2, 'score 均值');
  near(summary.eres, 0.64995, 'eres 均值');
  near(summary.cam, 0.6, 'cam 均值');
  near(summary.coverage, 0.9, 'coverage 均值');
  near(summary.mos, 4, 'mos 均值');
});

test('summarizeTakes：声学自检未通过仍可计算分数但组合不合格', () => {
  const summary = summarizeTakes([makeRow(), makeRow({ ok: false })]);
  assert.equal(summary.eligible, false);
  near(summary.score, 49.5);
  near(summary.eres, 0.5);
  near(summary.cam, 0.35);
  near(summary.coverage, 0.7);
  near(summary.mos, 2.7);
});

test('summarizeTakes：不可用行不计入均值但仍令组合不合格', () => {
  const valid = makeRow({ eres: 0.8, cam: 0.6, coverage: 0.9, mos: 4 });
  const missing = makeRow();
  delete missing.eres;
  const summary = summarizeTakes([valid, missing]);
  assert.equal(summary.eligible, false);
  near(summary.score, 77);
  near(summary.eres, 0.8);
  near(summary.cam, 0.6);
  near(summary.coverage, 0.9);
  near(summary.mos, 4);

  const allBad = summarizeTakes([missing, null, makeRow({ mos: NaN })]);
  assert.deepEqual(allBad, { eligible: false, score: 0, eres: 0, cam: 0, mos: 0, coverage: 0 });
});

test('summarizeTakes：空组与非数组返回零值且不合格', () => {
  const expected = { eligible: false, score: 0, eres: 0, cam: 0, mos: 0, coverage: 0 };
  assert.deepEqual(summarizeTakes([]), expected);
  assert.deepEqual(summarizeTakes(), expected);
  assert.deepEqual(summarizeTakes(null), expected);
  assert.deepEqual(summarizeTakes({ length: 1, 0: makeRow() }), expected);
});
