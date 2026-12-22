// 离线行为回归：src/draw-gate.js 的 identityGate 与冻结的 tools/qa.py apply_identity 对齐。
// 运行：node scripts/test-four-3i.mjs
// 只依赖 Node 内置库、冻结文件 tools/qa.py 与模拟依赖（draw_metadata / detail_prescreen）；
// Python 侧固定用 `python -B` 执行，不写 .pyc，不访问真实配置、状态、服务与外网。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { identityGate } from '../src/draw-gate.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_DIR = path.join(ROOT, '.dispatch-tmp');
fs.mkdirSync(TMP_DIR, { recursive: true });
const QA_TOOLS_DIR = fs.mkdtempSync(path.join(TMP_DIR, 'identity-qa-'));
fs.copyFileSync(path.join(ROOT, 'tools', 'qa.py'), path.join(QA_TOOLS_DIR, 'qa.py'));


let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('ok ' + passed + ' - ' + name);
  } catch (err) {
    failed += 1;
    console.log('not ok ' + (passed + failed) + ' - ' + name);
    console.log('  ' + String(err && err.message ? err.message : err).split('\n').join('\n  '));
  }
}

const MIN = 0.8;
// 有门槛：预期与 qa.py 的 apply_identity 一致（基础 verdict=PASS，FAIL 即拦）。
const thresholdCases = [
  { name: 'KEEP 分数高于门槛放行', identity: { available: true, backend: 'arcface', identity: 0.91, verdict: 'KEEP' }, min: MIN, expect: true, expectValue: 0.91 },
  { name: 'KEEP 分数低于门槛拦截', identity: { available: true, backend: 'arcface', identity: 0.72, verdict: 'KEEP' }, min: MIN, expect: false, expectValue: 0.72 },
  { name: 'KEEP 正好等于门槛放行（>=）', identity: { available: true, identity: 0.8, verdict: 'KEEP' }, min: MIN, expect: true, expectValue: 0.8 },
  { name: 'WARN 分数高于门槛放行', identity: { available: true, backend: 'classic_cv', identity: 0.85, verdict: 'WARN' }, min: MIN, expect: true, expectValue: 0.85 },
  { name: 'WARN 分数低于门槛拦截', identity: { available: true, backend: 'classic_cv', identity: 0.6, verdict: 'WARN' }, min: MIN, expect: false, expectValue: 0.6 },
  { name: 'DIFFERENT 高分也不放行（核心回归）', identity: { available: true, backend: 'arcface', identity: 0.99, verdict: 'DIFFERENT' }, min: MIN, expect: false, expectValue: 0.99 },
  { name: 'DIFFERENT classic_cv 弱指标有门槛照样拦截', identity: { available: true, backend: 'classic_cv', identity: 0.95, verdict: 'DIFFERENT' }, min: MIN, expect: false, expectValue: 0.95 },
  { name: 'DIFFERENT 带 passed=true 也不放行', identity: { available: true, identity: 0.99, verdict: 'DIFFERENT', passed: true }, min: MIN, expect: false, expectValue: 0.99 },
  { name: 'DIFFERENT 没分也拦截', identity: { available: false, verdict: 'DIFFERENT' }, min: MIN, expect: false, expectValue: null },
  { name: 'UNKNOWN 高分也拦截', identity: { available: true, backend: 'arcface', identity: 0.99, verdict: 'UNKNOWN' }, min: MIN, expect: false, expectValue: 0.99 },
  { name: 'UNKNOWN 带 passed=true 也不放行', identity: { available: true, identity: 0.99, verdict: 'UNKNOWN', passed: true }, min: MIN, expect: false, expectValue: 0.99 },
  { name: 'NO_FACE 拦截', identity: { available: false, backend: 'arcface', identity: 0.99, verdict: 'NO_FACE' }, min: MIN, expect: false, expectValue: 0.99 },
  { name: '缺 verdict 当 UNKNOWN 拦截', identity: { available: true, identity: 0.99 }, min: MIN, expect: false, expectValue: 0.99 },
  { name: 'identity 为 null 拦截', identity: null, min: MIN, expect: false, expectValue: null },
  { name: '不可用记录 KEEP 拦截', identity: { available: false, identity: 0.95, verdict: 'KEEP' }, min: MIN, expect: false, expectValue: 0.95 },
  { name: '缺 available 且无 passed 的 KEEP 拦截', identity: { identity: 0.95, verdict: 'KEEP' }, min: MIN, expect: false, expectValue: 0.95 },
  { name: 'passed=false 高分也拦截', identity: { available: true, identity: 0.95, verdict: 'KEEP', passed: false }, min: MIN, expect: false, expectValue: 0.95 },
  { name: 'passed=true 仍须满足当前门槛', identity: { available: true, identity: 0.5, verdict: 'WARN', passed: true }, min: MIN, expect: false, expectValue: 0.5 },
  { name: 'score 字段兜底（JS 原接口兼容）', identity: { available: true, score: 0.88, verdict: 'KEEP' }, min: MIN, expect: true, expectValue: 0.88, skipParity: true },
  { name: '字符串分数解析', identity: { available: true, identity: '0.86', verdict: 'WARN' }, min: MIN, expect: true, expectValue: 0.86 },
  { name: '非数字分数拦截', identity: { available: true, identity: 'abc', verdict: 'KEEP' }, min: MIN, expect: false, expectValue: null },
  { name: '小写 verdict 归一化', identity: { available: true, identity: 0.9, verdict: 'keep' }, min: MIN, expect: true, expectValue: 0.9 },
  { name: '门槛字符串 0.8 生效', identity: { available: true, identity: 0.9, verdict: 'DIFFERENT' }, min: '0.8', expect: false, expectValue: 0.9 },
  { name: '门槛 0 遇 UNKNOWN 仍拦截', identity: { available: true, identity: 0.9, verdict: 'UNKNOWN' }, min: 0, expect: false, expectValue: 0.9 },
];

// 无门槛：保持原接口行为，一律 ok=true 且 value=null。
const noThresholdCases = [
  { name: '无门槛 null 身份保持放行', identity: null, min: undefined, expect: true, expectValue: null },
  { name: '无门槛 UNKNOWN 保持兼容放行', identity: { available: false, identity: 0.2, verdict: 'UNKNOWN' }, min: undefined, expect: true, expectValue: null },
  { name: '无门槛 DIFFERENT 保持兼容放行', identity: { available: true, identity: 0.1, verdict: 'DIFFERENT' }, min: undefined, expect: true, expectValue: null },
  { name: '无门槛 KEEP 保持原返回', identity: { available: true, identity: 0.99, verdict: 'KEEP' }, min: undefined, expect: true, expectValue: null },
  { name: '空字符串门槛视为无门槛', identity: { available: true, identity: 0.1, verdict: 'DIFFERENT' }, min: '', expect: true, expectValue: null },
  { name: '非数字门槛视为无门槛', identity: { available: true, identity: 0.1, verdict: 'DIFFERENT' }, min: 'abc', expect: true, expectValue: null },
];

const allCases = [...thresholdCases, ...noThresholdCases];
const jsResults = new Map();
for (const c of allCases) {
  check('JS identityGate: ' + c.name, () => {
    const before = c.identity && typeof c.identity === 'object' ? JSON.stringify(c.identity) : String(c.identity);
    const out = c.min === undefined ? identityGate(c.identity) : identityGate(c.identity, c.min);
    assert.equal(typeof out.ok, 'boolean');
    assert.equal(out.ok, c.expect);
    assert.deepEqual(out.value, c.expectValue);
    assert.equal(typeof out.reason, 'string');
    if (out.ok) assert.equal(out.reason, '');
    else assert.ok(out.reason.length > 0, '拦截必须带原因');
    if (c.identity && typeof c.identity === 'object') {
      assert.equal(JSON.stringify(c.identity), before, '不得改写入参');
    }
    jsResults.set(c.name, out);
  });
}

check('JS DIFFERENT 拦截原因点明明显不同', () => {
  const out = jsResults.get('DIFFERENT 高分也不放行（核心回归）');
  assert.equal(out.ok, false);
  assert.match(out.reason, /明显不同/);
});

// ---- Python 侧实跑：只读导入冻结的 tools/qa.py，模拟两个外部模块 ----
const harnessPath = path.join(TMP_DIR, '.identity-parity-' + process.pid + '.py');
const harnessSource = [
  '# -*- coding: utf-8 -*-',
  'import json',
  'import sys',
  'import types',
  '',
  'sys.dont_write_bytecode = True',
  '_dm = types.ModuleType("draw_metadata")',
  '_dm.png_positive_text = lambda *a, **k: ""',
  'sys.modules.setdefault("draw_metadata", _dm)',
  '_dp = types.ModuleType("detail_prescreen")',
  '_dp.hand_policy = lambda *a, **k: None',
  'sys.modules.setdefault("detail_prescreen", _dp)',
  'sys.path.insert(0, sys.argv[1])',
  'import qa',
  'cases = json.loads(sys.stdin.read())',
  'out = []',
  'for c in cases:',
  '    reasons = []',
  '    warns = []',
  '    verdict = qa.apply_identity("PASS", reasons, warns, c.get("identity"), c.get("min_identity"))',
  '    out.append({"verdict": verdict, "reasons": reasons, "warns": warns})',
  'print("QA_RESULT=" + json.dumps(out, ensure_ascii=True))',
].join('\n');

const parityCases = allCases.filter(c => !c.skipParity).map(c => ({
  name: c.name,
  identity: c.identity,
  min_identity: (c.min === undefined || c.min === '' || !Number.isFinite(Number(c.min))) ? null : Number(c.min),
}));

let qaOutcomes = null;
let pythonError = null;
try {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.writeFileSync(harnessPath, harnessSource, 'utf8');
  // 走 shell 是为了让 Windows 上的 `python` 也能命中 PATH 里的 python.cmd；命令固定 `python -B`。
  const quoteArg = (s) => '"' + String(s).replace(/"/g, '') + '"';
  const command = ['python', '-B', quoteArg(harnessPath), quoteArg(QA_TOOLS_DIR)].join(' ');
  const run = spawnSync(command, {
    cwd: ROOT,
    input: JSON.stringify(parityCases),
    encoding: 'utf8',
    windowsHide: true,
    shell: true,
    timeout: 60000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  if (run.error) throw run.error;
  if (run.status !== 0) {
    throw new Error('python -B 退出码 ' + run.status + '\n' + (run.stderr || '') + (run.stdout || ''));
  }
  const line = String(run.stdout || '').split(/\r?\n/).reverse().find(l => l.startsWith('QA_RESULT='));
  if (!line) throw new Error('qa.py 未输出 QA_RESULT\n' + (run.stdout || '') + (run.stderr || ''));
  qaOutcomes = JSON.parse(line.slice('QA_RESULT='.length));
} catch (err) {
  pythonError = err;
} finally {
  try { fs.unlinkSync(harnessPath); } catch {}
}

check('Python 侧 qa.apply_identity 实跑成功（python -B）', () => {
  if (pythonError) throw pythonError;
  assert.ok(Array.isArray(qaOutcomes));
  assert.equal(qaOutcomes.length, parityCases.length);
});

for (let i = 0; i < parityCases.length; i += 1) {
  const c = parityCases[i];
  check('与 qa.py 对齐: ' + c.name, () => {
    if (pythonError) throw pythonError;
    const qa = qaOutcomes[i];
    const js = jsResults.get(c.name);
    const qaOk = qa.verdict !== 'FAIL';
    assert.equal(js.ok, qaOk, 'JS ok=' + js.ok + '，qa.py verdict=' + qa.verdict + '，warns=' + JSON.stringify(qa.warns));
  });
}

check('python -B 未在 tools/ 写入 __pycache__', () => {
  assert.equal(fs.existsSync(path.join(QA_TOOLS_DIR, '__pycache__')), false);
});

try {
  fs.rmSync(QA_TOOLS_DIR, { recursive: true, force: true });
} catch {}

console.log('');
if (failed > 0) {
  console.log('FAILED: ' + failed + ' failed, ' + passed + ' passed');
  process.exit(1);
}
console.log('PASS: ' + passed + ' checks（identityGate 阈值/DIFFERENT/UNKNOWN/无门槛 + qa.py 行为对齐）');
