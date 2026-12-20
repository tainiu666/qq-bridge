#!/usr/bin/env node
// 身份关/保真关图测回归（合成图，不联网、不碰真实 state/服务/ComfyUI）。
//
// 实际断言都在 tools/test_identity_check.py；本脚本只负责找带 numpy+PIL 的 Python
// 并跑它。没有 cv2/torch/ultralytics 时 Python 侧会优雅 skip 对应子测并写明原因。
// 找不到带 numpy+PIL 的解释器时打印 SKIP 退出 0（不把缺依赖误报成失败）。
//
// 可用环境变量指定解释器：QQB_IDENTITY_PYTHON、QQB_AUDIT_PYTHON、DSH_PYTHON、COMFY_PY。
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function findPython() {
  const cands = [
    process.env.QQB_IDENTITY_PYTHON,
    process.env.QQB_AUDIT_PYTHON,
    process.env.DSH_PYTHON,
    process.env.COMFY_PY,
    'F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/ComfyUI/.venv/Scripts/python.exe',
    'python', 'python3',
  ].filter(Boolean);
  for (const py of cands) {
    try {
      execFileSync(py, ['-c', 'import numpy, PIL; print("ok")'], {
        encoding: 'utf8', timeout: 60000, windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' },
      });
      return py;
    } catch { /* 试下一个 */ }
  }
  return null;
}

const PY = findPython();
if (!PY) {
  console.log('SKIP: 找不到带 numpy+PIL 的 Python，身份/保真图测跳过（可设 QQB_IDENTITY_PYTHON 指定解释器）');
  process.exit(0);
}

let caps = '';
try {
  caps = execFileSync(PY, ['-c', [
    'import importlib.util as u',
    'names=("cv2","torch","ultralytics","transformers")',
    'print(" ".join("%s=%s" % (n, "yes" if u.find_spec(n) else "no") for n in names))',
  ].join('; ')], {
    encoding: 'utf8', timeout: 60000, windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' },
  }).trim();
} catch { /* 能力探测失败不影响主测试 */ }
console.log('python=' + PY + (caps ? ' (' + caps + ')' : ''));

const r = spawnSync(PY, [path.join(ROOT, 'tools', 'test_identity_check.py'), '-v'], {
  cwd: ROOT,
  encoding: 'utf8',
  timeout: 300000,
  windowsHide: true,
  env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
});
if (r.stdout) process.stdout.write(r.stdout);
if (r.stderr) process.stderr.write(r.stderr);
if (r.error) {
  console.error('运行 test_identity_check.py 失败：' + r.error.message);
  process.exit(1);
}
if (r.status !== 0) {
  console.error('test_identity_check.py 失败，exit=' + r.status);
  process.exit(r.status ?? 1);
}
console.log('identity/fidelity checks passed');
