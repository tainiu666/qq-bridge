import fs from 'node:fs';
import path from 'node:path';

const ROUTES = new Set(['direct', 'dsh']);

function list(value, name) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${name} 必须是数组`);
  return value.map((item) => String(item).trim()).filter(Boolean);
}

function unique(values, name) {
  const result = [...new Set(values)];
  if (result.length !== values.length) throw new Error(`${name} 不能重复`);
  return result;
}

// Both CLI and JSON specs must either pin an entire route or omit it.
export function dispatchModelOptions({ provider, model }) {
  if (provider === undefined && model === undefined) return {};
  if (![provider, model].every(value => typeof value === 'string' && value.trim())) {
    throw new Error('--provider 和 --model 必须同时提供非空字符串，或都省略以跟随 DSH 默认线路');
  }
  return { provider: provider.trim(), model: model.trim() };
}

export function normalizeTaskSpec(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('任务规格必须是对象');
  const title = String(input.title ?? '').trim();
  const goal = String(input.goal ?? input.task ?? '').trim();
  if (!title) throw new Error('任务规格缺少 title');
  if (!goal) throw new Error('任务规格缺少 goal');
  const files = unique(list(input.files, 'files'), 'files');
  const support = unique(list(input.support, 'support'), 'support');
  const tests = unique(list(input.tests, 'tests'), 'tests');
  const overlap = new Set(files.map((item) => item.toLowerCase()));
  if (support.some((item) => overlap.has(item.toLowerCase()))) throw new Error('同一文件不能同时是 files 和 support');
  if (tests.some((item) => !overlap.has(item.toLowerCase())
    && !support.map((item) => item.toLowerCase()).includes(item.toLowerCase()))) {
    throw new Error('tests 必须来自 files 或 support');
  }
  const risk = input.risk === undefined ? 'normal' : String(input.risk).trim().toLowerCase();
  if (!['low', 'normal', 'high'].includes(risk)) throw new Error('risk 只能是 low、normal 或 high');
  const parallel = input.parallel === true;
  const dispatch = input.dispatch === true;
  const longRunning = input.longRunning === true;
  return { title, goal, files, support, tests, acceptance: list(input.acceptance, 'acceptance'),
    parallel, dispatch, longRunning, risk, subagents: input.subagents === true, ...dispatchModelOptions(input) };
}

export function chooseRoute(spec) {
  const task = normalizeTaskSpec(spec);
  if (task.dispatch || task.subagents || task.parallel || task.longRunning || task.files.length > 1 || task.risk === 'high') return 'dsh';
  return 'direct';
}

export function buildDispatchPlan(input, { cwd = process.cwd(), script = 'scripts/dsh-dispatch.mjs' } = {}) {
  const spec = normalizeTaskSpec(input);
  const route = chooseRoute(spec);
  const args = ['start', '--title', spec.title, '--task', spec.goal];
  if (spec.provider) args.push('--provider', spec.provider, '--model', spec.model);
  for (const file of spec.files) args.push('--file', file);
  for (const file of spec.support) args.push('--support', file);
  for (const file of spec.tests) args.push('--require-test', file);
  if (spec.subagents || spec.parallel) args.push('--subagents');
  return { route, spec, command: route === 'dsh' ? 'node' : null,
    args: route === 'dsh' ? [script, ...args] : [], cwd: path.resolve(cwd),
    acceptance: { tests: spec.tests, files: spec.files, support: spec.support,
      conditions: spec.acceptance } };
}

export function validateAcceptance({ plan, job, snapshot, verification, dshStatus = 'completed' }) {
  const effectivePlan = plan ?? {
    route: 'dsh',
    spec: {
      files: (job?.files ?? []).map((item) => typeof item === 'string' ? item : item.name),
      support: (job?.support ?? []).map((item) => typeof item === 'string' ? item : item.name),
      tests: job?.requiredTests ?? verification?.tests ?? []
    }
  };
  if (effectivePlan.route !== 'dsh') throw new Error('只有 DSH 任务可以进入派工验收');
  if (dshStatus !== 'completed') throw new Error(`DSH 尚未完成：${dshStatus}`);
  if (!snapshot || typeof snapshot.digest !== 'string') throw new Error('缺少快照摘要');
  const allowed = new Set(effectivePlan.spec.files.map((item) => item.toLowerCase()));
  const changes = snapshot.changes ?? [];
  const outside = changes.filter((item) => !allowed.has(String(item.name).toLowerCase()));
  if (outside.length) throw new Error(`修改超出 --file 范围：${outside.map((item) => item.name).join('、')}`);
  const tampered = (snapshot.support ?? []).filter((item) => item.current !== item.original);
  if (tampered.length) throw new Error(`只读依赖发生修改：${tampered.map((item) => item.name).join('、')}`);
  if (!verification || verification.digest !== snapshot.digest) throw new Error('验收摘要与当前快照不一致');
  if (verification.turnSeq === undefined || verification.turnSeq !== job?.turnSeq && verification.turnSeq !== job?.verified?.turnSeq) {
    throw new Error('验收回合与任务记录不一致');
  }
  const actualTests = verification.tests ?? [];
  const actualTestKeys = new Set(actualTests.map((item) => String(item).toLowerCase()));
  const missingTests = effectivePlan.spec.tests.filter((item) => !actualTestKeys.has(item.toLowerCase()));
  if (missingTests.length) throw new Error(`验收测试未覆盖：${missingTests.join('、')}`);
  if (verification.passed !== undefined && verification.passed !== true) throw new Error('验收测试未通过');
  return { ok: true, digest: snapshot.digest, changed: changes.map((item) => item.name), tests: actualTests };
}

export function assertApplyAcceptance({ job, snapshot, dshStatus = 'completed' }) {
  return validateAcceptance({ job, snapshot, verification: job?.verified, dshStatus });
}

export function readTaskSpec(file) {
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  return normalizeTaskSpec(value);
}

export { ROUTES };
