#!/usr/bin/env node
// 3e 离线回归：MOS 数组/字典格式兼容 sig/bak/ovr 与 *_mos，缺字段不得以 NaN 成功。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mosScore as qualityMos } from '../src/voice-quality.js';
import { mosScore as workerMos } from '../src/voice-worker.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const tmpRoot = path.join(root, '.dispatch-tmp');
fs.mkdirSync(tmpRoot, { recursive: true });
const work = fs.mkdtempSync(path.join(tmpRoot, 'test-four-3e-'));
const stub = path.join(work, 'stubs');

function writeStub(rel, lines) {
  const file = path.join(stub, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
}

writeStub('numpy.py', [
  'import builtins',
  '',
  'class Arr:',
  '    def __init__(self, values):',
  '        self._v = [float(v) for v in values]',
  '    @property',
  '    def size(self):',
  '        return len(self._v)',
  '    def reshape(self, *shape):',
  '        return self',
  '    def __len__(self):',
  '        return len(self._v)',
  '    def __getitem__(self, i):',
  '        return self._v[i]',
  '    def __truediv__(self, x):',
  '        return Arr([v / x for v in self._v])',
  '',
  'def asarray(x):',
  '    return x if isinstance(x, Arr) else Arr(x)',
  '',
  'def abs(x):',
  '    return Arr([builtins.abs(v) for v in x._v])',
  '',
  'def max(x):',
  '    return builtins.max(x._v)'
]);
writeStub('librosa.py', [
  'from numpy import Arr',
  '',
  'def load(path, sr=16000, mono=True):',
  '    return Arr([0.2] * (sr // 10)), sr'
]);
writeStub('speechmos/__init__.py', ['']);
writeStub('speechmos/dnsmos.py', [
  'import os',
  'from numpy import Arr',
  '',
  'def run(y, sr, return_df=False, verbose=False):',
  "    mode = os.environ.get('FAKE_DNSMOS_MODE', 'array3')",
  "    if mode == 'array3':",
  '        return Arr([3.1234, 2.9876, 2.7654])',
  "    if mode == 'array4':",
  '        return Arr([3.1234, 2.9876, 2.7654, 3.4567])',
  "    if mode == 'array2':",
  '        return Arr([3.1234, 2.9876])',
  "    if mode == 'array_nan':",
  "        return Arr([3.1234, float('nan'), 2.7654])",
  "    if mode == 'dict_short':",
  "        return {'sig': 3.1234, 'bak': 2.9876, 'ovr': 2.7654}",
  "    if mode == 'dict_long':",
  "        return {'sig_mos': 3.1234, 'bak_mos': 2.9876, 'ovrl_mos': 2.7654, 'p808_mos': 3.4567}",
  "    if mode == 'dict_missing':",
  "        return {'sig': 3.1234, 'bak': 2.9876}",
  "    if mode == 'dict_nan':",
  "        return {'sig_mos': 3.1234, 'bak_mos': float('nan'), 'ovrl_mos': 2.7654}",
  "    if mode == 'dict_text':",
  "        return {'sig_mos': '3.1234', 'bak_mos': '2.9876', 'ovrl_mos': '2.7654', 'p808_mos': '3.4567'}",
  "    raise RuntimeError('unknown fake mode: ' + mode)"
]);
const failBackend = path.join(work, 'fail_backend.py');
fs.writeFileSync(failBackend, "raise RuntimeError('fake backend refusal')\n", 'utf8');

const pythonCmd = process.env.TEST_PYTHON || 'python';
let probe = spawnSync(pythonCmd, ['-B', '-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' });
if (probe.status !== 0 && process.platform === 'win32' && pythonCmd === 'python') {
  try {
    const out = execSync('python -B -c "import sys; print(sys.executable)"', { encoding: 'utf8' });
    probe = { status: 0, stdout: out };
  } catch (error) {
    probe = { status: 1, stderr: String((error && error.stderr) || error) };
  }
}
assert.equal(probe.status, 0, 'python 不可用: ' + String(probe.stderr || probe.error));
const python = String(probe.stdout || '').trim();
assert.ok(python.length > 0, '拿不到 python 绝对路径');
const pyAlt = path.dirname(python) + path.sep + '.' + path.sep + path.basename(python);
assert.ok(fs.existsSync(pyAlt), 'python 别名路径不可用');

const savedEnv = {};
for (const k of ['PYTHONPATH', 'PYTHONDONTWRITEBYTECODE', 'FAKE_DNSMOS_MODE', 'VOICE_WORKER_IDLE_MS', 'VOICE_WORKER_BACKEND']) {
  savedEnv[k] = process.env[k];
}
function restoreEnv() {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
function setMode(mode) {
  restoreEnv();
  process.env.PYTHONPATH = stub;
  process.env.PYTHONDONTWRITEBYTECODE = '1';
  process.env.FAKE_DNSMOS_MODE = mode;
  process.env.VOICE_WORKER_IDLE_MS = '100';
}

function expectMos(item, p808) {
  assert.equal(item.ok, true);
  for (const k of ['sig', 'sig_mos']) assert.equal(item[k], 3.123, k);
  for (const k of ['bak', 'bak_mos']) assert.equal(item[k], 2.988, k);
  for (const k of ['ovr', 'ovrl_mos']) assert.equal(item[k], 2.765, k);
  if (p808 == null) {
    assert.equal(item.p808, undefined);
    assert.equal(item.p808_mos, undefined);
  } else {
    for (const k of ['p808', 'p808_mos']) assert.equal(item[k], p808, k);
  }
}
function expectJs(res, p808) {
  assert.deepEqual(res, { ok: true, ovrl: 2.765, sig: 3.123, bak: 2.988, p808 });
}
const okModes = [['array3', null], ['dict_short', null], ['dict_long', 3.457], ['array4', 3.457]];

function runMosCli(mode) {
  setMode(mode);
  const r = spawnSync(python, ['-B', path.join(root, 'scripts', 'mos-score.py'), 'fake.wav'], {
    cwd: root, env: process.env, encoding: 'utf8', timeout: 20000
  });
  assert.equal(r.status, 0, 'mos-score.py 退出异常: ' + String(r.stderr || r.error));
  const lines = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean);
  assert.ok(lines.length >= 1, 'mos-score.py 无输出');
  const arr = JSON.parse(lines[lines.length - 1]);
  assert.ok(Array.isArray(arr) && arr.length === 1, 'mos-score.py 输出不是单项数组');
  return arr[0];
}

function runWorkerCli(mode) {
  setMode(mode);
  const input = JSON.stringify({ id: 1, op: 'mos', params: { file: 'fake.wav' } }) + '\n'
    + JSON.stringify({ id: 2, op: 'shutdown' }) + '\n';
  const r = spawnSync(python, ['-B', path.join(root, 'scripts', 'voice-worker.py'), '--idle-ms', '5000'], {
    cwd: root, env: process.env, encoding: 'utf8', input, timeout: 20000
  });
  assert.equal(r.status, 0, 'voice-worker.py 退出异常: ' + String(r.stderr || r.error));
  const lines = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(lines.length, 2, 'voice-worker.py 响应数不对: ' + String(r.stdout || '') + ' / ' + String(r.stderr || ''));
  return lines[0];
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let workerIdx = 0;
async function callWorker(mode, extraEnv) {
  setMode(mode);
  if (extraEnv) Object.assign(process.env, extraEnv);
  const py = (workerIdx++ % 2 === 0) ? python : pyAlt;
  return workerMos('fake.wav', { root, pythonPath: py, timeoutMs: 15000 });
}

async function main() {
  for (const [mode, p808] of okModes) expectMos(runMosCli(mode), p808);
  expectMos(runMosCli('dict_text'), 3.457);
  for (const mode of ['array2', 'array_nan', 'dict_missing', 'dict_nan']) {
    const item = runMosCli(mode);
    assert.equal(item.ok, false, mode + ' 不应成功');
    assert.ok(typeof item.err === 'string' && item.err.length > 0, mode + ' 缺少错误原因');
    assert.equal(item.ovrl_mos, undefined, mode + ' 不应输出成功值');
    assert.equal(item.ovr, undefined, mode + ' 不应输出成功值');
  }

  for (const [mode, p808] of okModes) {
    setMode(mode);
    expectJs(qualityMos('fake.wav', { root, pythonPath: python, timeoutMs: 15000 }), p808);
  }
  for (const mode of ['array2', 'array_nan', 'dict_missing', 'dict_nan']) {
    setMode(mode);
    const res = qualityMos('fake.wav', { root, pythonPath: python, timeoutMs: 15000 });
    assert.equal(res.ok, false, mode + ' 同步解析不应成功');
    assert.ok(typeof res.reason === 'string' && res.reason.length > 0, mode + ' 同步解析缺少原因');
    assert.equal(res.ovrl, undefined, mode + ' 同步解析不应返回 NaN 成功值');
  }

  for (const [mode, p808] of okModes) {
    const res = runWorkerCli(mode);
    assert.equal(res.id, 1, mode);
    assert.equal(res.ok, true, mode);
    assert.ok(Array.isArray(res.result) && res.result.length === 1, mode + ' worker 结果形状不对');
    expectMos(res.result[0], p808);
  }
  for (const mode of ['array2', 'array_nan', 'dict_missing', 'dict_nan']) {
    const res = runWorkerCli(mode);
    assert.equal(res.id, 1, mode);
    assert.equal(res.ok, false, mode + ' worker 不应成功');
    assert.ok(typeof res.error === 'string' && res.error.length > 0, mode + ' worker 缺少错误');
  }

  expectJs(await callWorker('array3'), null);
  expectJs(await callWorker('dict_short'), null);
  expectJs(await callWorker('dict_long', { VOICE_WORKER_BACKEND: failBackend }), 3.457);
  const bad = await callWorker('dict_missing');
  assert.equal(bad.ok, false, '异步客户端不应接受缺字段');
  assert.ok(typeof bad.reason === 'string' && bad.reason.length > 0, '异步客户端缺少失败原因');
  assert.equal(bad.ovrl, undefined, '异步客户端不应返回 NaN 成功值');

  await sleep(400);
}

let passed = false;
try {
  await main();
  passed = true;
  console.log('test-four-3e: 全部通过（数组/字典、短键/长键、缺字段/NaN、worker 直连与兜底）');
} finally {
  restoreEnv();
  await sleep(250);
  fs.rmSync(work, { recursive: true, force: true });
}
if (!passed) process.exitCode = 1;
