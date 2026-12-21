// 离线合成数据测试：node scripts/test-joint-stats.mjs
import assert from 'node:assert/strict';
import { jointStats } from '../src/joint-stats.js';
import { summarizeTakes, scoreTake } from '../src/voice-tune-score.js';

const close = (a, b, eps = 1e-12) => assert.ok(Math.abs(a - b) <= eps, `${a} !~= ${b}`);

const rows = [
  { ok: true, eres: 0.8, cam: 0.6, mos: 4, coverage: 0.9 },
  { ok: true, eres: 0.6, cam: 0.4, mos: 3, coverage: 0.8 },
  { ok: false, eres: 0.9, cam: 0.5, mos: 3.6, coverage: 0.95 },
  { ok: true, eres: 0.4, cam: 0.3, mos: 2.7, coverage: 0.7 },
];

// 1. 与 summarizeTakes 完全一致的基础字段
const summary = summarizeTakes(rows);
const result = jointStats(rows);
for (const key of ['eligible', 'score', 'eres', 'cam', 'mos', 'coverage']) {
  assert.deepEqual(result[key], summary[key], `field ${key} must match summarizeTakes`);
}

// 2. passed / total
assert.equal(result.total, 4);
assert.equal(result.passed, rows.filter((r) => scoreTake(r).eligible).length);
assert.equal(result.passed, 2); // 第 4 条 cam 0.3 < 0.35 且 mos 未达 2.7 边界，不合格

// 3. minMos 为原始 mos 最小值
assert.equal(result.minMos, 2.7);

// 4. identity / sd 手工核算
const composites = rows.map((r) => (2 * r.eres + r.cam) / 3);
const mean = composites.reduce((a, b) => a + b, 0) / composites.length;
const variance = composites.reduce((a, c) => a + (c - mean) ** 2, 0) / composites.length;
close(result.identity, mean);
close(result.sd, Math.sqrt(variance));

// 5. 单条时 sd 为 0
const single = jointStats([{ ok: true, eres: 0.7, cam: 0.5, mos: 3.2, coverage: 0.8 }]);
assert.equal(single.total, 1);
assert.equal(single.passed, 1);
assert.equal(single.minMos, 3.2);
close(single.identity, (2 * 0.7 + 0.5) / 3);
assert.equal(single.sd, 0);

// 6. 全不合格行也能统计
const none = jointStats([
  { ok: false, eres: 0.1, cam: 0.2, mos: 1.5, coverage: 0.3 },
  { ok: true, eres: 0.2, cam: 0.1, mos: 1.2, coverage: 0.4 },
]);
assert.equal(none.eligible, false);
assert.equal(none.passed, 0);
assert.equal(none.total, 2);
assert.equal(none.minMos, 1.2);

// 7. 非法/非有限输入抛错
const badInputs = [
  [{ok:true,eres:1.01,cam:0.8,mos:3,coverage:1}],
  [{ok:true,eres:0.8,cam:0.8,mos:0,coverage:1}],
  [],
  null,
  undefined,
  'rows',
  42,
  {},
  [null],
  [{}],
  [{ ok: true, eres: NaN, cam: 0.5, mos: 3, coverage: 0.8 }],
  [{ ok: true, eres: 0.5, cam: Infinity, mos: 3, coverage: 0.8 }],
  [{ ok: true, eres: 0.5, cam: 0.5, mos: '3', coverage: 0.8 }],
  [{ ok: true, eres: 0.5, cam: 0.5, mos: 3, coverage: undefined }],
  [{ ok: 1, eres: 0.5, cam: 0.5, mos: 3, coverage: 0.8 }],
  [{ ok: true, eres: 0.5, cam: 0.5, mos: 3, coverage: 0.8 }, { ok: true, eres: 0.5, cam: 0.5, mos: -Infinity, coverage: 0.8 }],
];
for (const bad of badInputs) {
  assert.throws(() => jointStats(bad), TypeError, `expected throw for ${JSON.stringify(bad)}`);
}

console.log('test-joint-stats: ok');
