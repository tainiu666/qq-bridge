import assert from 'node:assert/strict';
import test from 'node:test';
import { assertApplyAcceptance, buildDispatchPlan, chooseRoute, normalizeTaskSpec, validateAcceptance } from '../src/dsh-auto-route.mjs';

const base = { title: '小修复', goal: '修复一个明确问题', files: ['src/a.mjs'], tests: ['src/a.mjs'] };

test('简单单文件任务留在主会话', () => assert.equal(chooseRoute(base), 'direct'));
test('重复规范化仍保留固定模型，缺项、空值或非字符串不会静默退回默认线路', () => {
  const pinned = normalizeTaskSpec({ ...base, dispatch: true, provider: ' fixture ', model: ' vendor/worker ' });
  const plan = buildDispatchPlan(pinned);
  assert.deepEqual(plan.args.slice(6, 10), ['--provider', 'fixture', '--model', 'vendor/worker']);
  assert.equal(plan.spec.model, 'vendor/worker');
  assert.equal(chooseRoute({ ...base, provider: 'p', model: 'm' }), 'direct');
  for (const pair of [{ provider: 'p' }, { model: 'm' }, { provider: ' ', model: 'm' },
    { provider: 'p', model: null }, { provider: 1, model: 'm' }]) {
    assert.throws(() => buildDispatchPlan({ ...base, dispatch: true, ...pair }), /provider.*model/);
  }
});
test('明确分发、多文件或并行任务进入 DSH', () => {
  assert.equal(chooseRoute({ ...base, dispatch: true }), 'dsh');
  assert.equal(chooseRoute({ ...base, files: ['src/a.mjs', 'src/b.mjs'] }), 'dsh');
  assert.equal(chooseRoute({ ...base, parallel: true }), 'dsh');
});
test('模板完整生成 file、support、test 和 subagents 参数', () => {
  const plan = buildDispatchPlan({ ...base, dispatch: true, files: ['src/a.mjs', 'src/b.mjs'], support: ['package.json'], tests: ['src/a.mjs'], parallel: true });
  assert.equal(plan.route, 'dsh');
  assert.deepEqual(plan.args, ['scripts/dsh-dispatch.mjs', 'start', '--title', '小修复', '--task', '修复一个明确问题', '--file', 'src/a.mjs', '--file', 'src/b.mjs', '--support', 'package.json', '--require-test', 'src/a.mjs', '--subagents']);
});
test('禁止把 support 当成可修改文件', () => assert.throws(() => normalizeTaskSpec({ ...base, files: ['src/a.mjs'], support: ['src/a.mjs'] }), /不能同时/));
test('验收拒绝越界修改、只读依赖变更和摘要漂移', () => {
  const plan = buildDispatchPlan({ ...base, dispatch: true, support: ['package.json'] });
  const common = { plan, job: { turnSeq: 4 }, dshStatus: 'completed' };
  assert.throws(() => validateAcceptance({ ...common, snapshot: { digest: 'd', changes: [{ name: 'src/other.mjs' }], support: [] }, verification: { digest: 'd', turnSeq: 4, tests: ['src/a.mjs'] } }), /超出/);
  assert.throws(() => validateAcceptance({ ...common, snapshot: { digest: 'd', changes: [], support: [{ name: 'package.json', original: 'a', current: 'b' }] }, verification: { digest: 'd', turnSeq: 4, tests: ['src/a.mjs'] } }), /只读/);
  assert.throws(() => validateAcceptance({ ...common, snapshot: { digest: 'd', changes: [], support: [] }, verification: { digest: 'x', turnSeq: 4, tests: ['src/a.mjs'] } }), /摘要/);
});
test('验收通过时返回可记录结果', () => {
  const plan = buildDispatchPlan({ ...base, dispatch: true });
  const result = validateAcceptance({ plan, job: { turnSeq: 4 }, snapshot: { digest: 'd', changes: [{ name: 'src/a.mjs' }], support: [] }, verification: { digest: 'd', turnSeq: 4, tests: ['src/a.mjs'], passed: true } });
  assert.deepEqual(result, { ok: true, digest: 'd', changed: ['src/a.mjs'], tests: ['src/a.mjs'] });
});

test('验收测试路径按 Windows 规则不区分大小写', () => {
  const plan = buildDispatchPlan({ ...base, dispatch: true });
  const result = validateAcceptance({ plan, job: { turnSeq: 4 }, snapshot: { digest: 'd', changes: [], support: [] }, verification: { digest: 'd', turnSeq: 4, tests: ['SRC/A.MJS'], passed: true } });
  assert.equal(result.ok, true);
});

function applyFixture(overrides = {}) {
  const job = { files: [{ name: 'src/a.mjs' }], support: [{ name: 'package.json' }],
    verified: { digest: 'd', turnSeq: 4, tests: ['src/a.mjs'] } };
  return assertApplyAcceptance({ job, snapshot: { digest: 'd', changes: [], support: [], ...overrides } });
}

test('apply 最终闸门阻止越界修改', () => assert.throws(() => applyFixture({ changes: [{ name: 'src/escape.mjs' }] }), /超出/));
test('apply 最终闸门阻止只读依赖变更', () => assert.throws(() => applyFixture({ support: [{ name: 'package.json', original: 'a', current: 'b' }] }), /只读/));
test('apply 最终闸门阻止摘要漂移', () => assert.throws(() => applyFixture({ digest: 'changed' }), /摘要/));
test('apply 最终闸门阻止测试失败或未覆盖', () => {
  assert.throws(() => assertApplyAcceptance({ job: { files: [{ name: 'src/a.mjs' }], verified: { digest: 'd', turnSeq: 4, tests: [], passed: false } }, snapshot: { digest: 'd', changes: [], support: [] } }), /验收测试未通过/);
  const plan = buildDispatchPlan({ ...base, dispatch: true });
  assert.throws(() => validateAcceptance({ plan, job: { turnSeq: 4 }, snapshot: { digest: 'd', changes: [], support: [] }, verification: { digest: 'd', turnSeq: 4, tests: [], passed: true } }), /测试未覆盖/);
});

test('apply 最终闸门校验持久化必跑清单并兼容旧单', () => {
  const snapshot = { digest: 'd', changes: [], support: [] };
  const job = { files: [{ name: 'src/a.mjs' }], requiredTests: ['scripts/test-a.mjs'],
    verified: { digest: 'd', turnSeq: 4, tests: ['src/a.mjs'] } };
  assert.throws(() => assertApplyAcceptance({ job, snapshot }), /验收测试未覆盖/);
  const passed = assertApplyAcceptance({ job: { ...job,
    verified: { digest: 'd', turnSeq: 4, tests: ['SRC/A.MJS', 'scripts/test-a.mjs'] } }, snapshot });
  assert.equal(passed.ok, true);
  const legacy = { files: [{ name: 'src/a.mjs' }],
    verified: { digest: 'd', turnSeq: 4, tests: ['src/a.mjs'] } };
  assert.equal(assertApplyAcceptance({ job: legacy, snapshot }).ok, true);
});
