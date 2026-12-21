// 离线单测：用临时目录和注入后端，不加载真实模型、不绘图、不联网、不碰服务。
// 运行：node --test scripts/test-art-hands.mjs
// Python 可用 PYTHON 环境变量指定；否则依次尝试 PATH 和同机 ComfyUI venv 的解释器。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PYTHON_CANDIDATES = [
  process.env.PYTHON,
  'python',
  'python3',
  'py',
  'F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/ComfyUI/.venv/Scripts/python.exe',
  'F:/Comfy-Desktop/ComfyUI-Shared/.venv/Scripts/python.exe',
].filter(Boolean);
let pythonExe = null;

function resolvePython() {
  if (pythonExe) return pythonExe;
  for (const candidate of PYTHON_CANDIDATES) {
    const probe = spawnSync(candidate, ['-B', '--version'], { encoding: 'utf8', timeout: 15000 });
    if (!probe.error && probe.status === 0) return (pythonExe = candidate);
  }
  throw new Error(`找不到可用的 Python，可用 PYTHON 环境变量指定。尝试过: ${PYTHON_CANDIDATES.join(', ')}`);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'art-hands-'));
const mockImage = path.join(tmpDir, 'mock.png');
// 1x1 透明 PNG，只作为真实存在的路径；注入后端不会读像素。
fs.writeFileSync(mockImage, Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
));
after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

function pyJSON(code) {
  const python = resolvePython();
  const r = spawnSync(python, ['-B', '-c', code], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', MOCK_IMAGE: mockImage },
    timeout: 60000,
  });
  if (r.error) throw new Error(`无法启动 ${python}: ${r.error.message}`);
  assert.equal(r.status, 0, `python exited ${r.status}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  return JSON.parse(r.stdout.trim());
}

const PY_CODE = "import json, os, sys\nsys.path.insert(0, 'tools')\nimport hand_quality as hq\n\nIMG = os.environ['MOCK_IMAGE']\n\ndef skeleton(wrists=None):\n    row = [[500.0, 500.0, 0.0] for _ in range(17)]\n    for idx, xy in (wrists or {}).items():\n        row[idx] = [float(xy[0]), float(xy[1]), 0.9]\n    return {'width': 1000, 'height': 1000, 'poses': [row]}\n\ndef boom(exc):\n    def raise_it(*_a):\n        raise exc\n    return raise_it\n\ndef call(prescreen=None, prompt='', pose='empty', landmark='none'):\n    if pose == 'empty':\n        pose = {'width': 1000, 'height': 1000, 'poses': []}\n    if landmark == 'none':\n        landmark = []\n    hq.set_hooks(prescreen=lambda p, r=prescreen: r,\n                 pose=pose if callable(pose) else (lambda p, d=pose: d),\n                 landmark=landmark if callable(landmark) else (lambda p, s, l=landmark: l))\n    return hq.inspect_hands(IMG, prompt=prompt)\n\ndef size1000(hands, weak=None):\n    return {'size': [1000, 1000], 'hands': hands, 'hands_weak': weak or []}\n\nout = {}\npose_two = skeleton({9: (105, 105), 10: (405, 105)})\nstrong2 = [{'box': [100, 100, 200, 200], 'conf': 0.9},\n           {'box': [300, 100, 400, 200], 'conf': 0.9}]\nlm2 = [{'box': [100, 100, 200, 200], 'visible': 21, 'total': 21},\n       {'box': [300, 100, 400, 200], 'visible': 21, 'total': 21}]\nout['clean'] = call(size1000(strong2), prompt='1girl', pose=pose_two, landmark=lm2)\n\nweak = [{'box': [300, 100, 360, 160], 'conf': 0.4},\n        {'box': [700, 700, 760, 760], 'conf': 0.4}]\nout['weak_checked'] = call(size1000([strong2[0]], weak), prompt='',\n                           pose=skeleton({9: (105, 105), 10: (305, 105)}),\n                           landmark=[{'box': [100, 100, 200, 200], 'visible': 21},\n                                     {'box': [300, 100, 360, 160], 'visible': 21}])\nout['weak_without_pose'] = call(size1000([strong2[0]], weak), prompt='',\n                                pose=None, landmark=None)\nout['empty'] = call(size1000([]), prompt='')\nout['gloves_hold'] = call(size1000([]), prompt='戴手套握着长剑', pose=None, landmark=None)\nout['wrist_far'] = call(size1000([{'box': [700, 700, 800, 800], 'conf': 0.9}]), prompt='',\n                        pose=skeleton({9: (105, 105), 10: (305, 105)}))\nout['position'] = call(size1000([\n    {'box': [950, 100, 1300, 300], 'conf': 0.9},\n    {'box': [0, 0, 900, 900], 'conf': 0.9},\n    {'box': [100, 100, 103, 103], 'conf': 0.9},\n    {'box': [100, 100, 500, 120], 'conf': 0.9},\n]), prompt='', pose=None, landmark=None)\nout['clamped'] = call(size1000([\n    {'box': [1100 + i * 120, 100, 1200 + i * 120, 200], 'conf': 0.9} for i in range(6)\n]), prompt='', pose=None, landmark=None)\nout['occluded'] = call(size1000([strong2[0]]), prompt='', pose=skeleton({9: (105, 105)}),\n                       landmark=[{'box': [100, 100, 200, 200], 'visible': 7, 'total': 21}])\nout['occluded_hold'] = call(size1000([strong2[0]]), prompt='holding a cup', pose=skeleton({9: (105, 105)}),\n                            landmark=[{'box': [100, 100, 200, 200], 'visible': 7, 'total': 21}])\nout['mp_only'] = call(size1000([]), prompt='', pose=skeleton(),\n                      landmark=[{'box': [600, 600, 700, 700], 'visible': 21, 'total': 21}])\nout['lm_fail'] = call(size1000([strong2[0]]), prompt='', pose=pose_two,\n                      landmark=boom(ImportError('missing local model')))\nout['pose_fail'] = call(size1000([strong2[0]]), prompt='',\n                        pose=boom(FileNotFoundError('no pose model')), landmark=None)\nout['skipped'] = call({'skipped': '找不到 ComfyUI 的 python'}, prompt='', pose=None, landmark=None)\nprint(json.dumps(out, ensure_ascii=False))";

const res = pyJSON(PY_CODE);
const warnings = (name) => (res[name].warnings || []).join(' | ');

function checkShape(name) {
  const r = res[name];
  assert.deepEqual(Object.keys(r).sort(), ['boxes', 'penalty', 'source', 'warnings'], `${name} 字段`);
  assert.ok(Array.isArray(r.boxes), `${name} boxes 应为数组`);
  assert.ok(Array.isArray(r.warnings) && r.warnings.every((w) => typeof w === 'string' && w.length > 0), `${name} warnings`);
  assert.equal(typeof r.penalty, 'number', `${name} penalty 应为数字`);
  assert.ok(r.penalty >= 0 && r.penalty <= 10, `${name} penalty 越界: ${r.penalty}`);
  assert.equal(typeof r.source, 'string', `${name} source 应为字符串`);
  assert.doesNotThrow(() => JSON.stringify(r), `${name} 必须可 JSON 序列化`);
  for (const b of r.boxes) {
    assert.equal(b.length, 4, `${name} 框应为 4 个数`);
    assert.ok(b.every(Number.isInteger), `${name} 框应为整数: ${JSON.stringify(b)}`);
  }
  for (const w of r.warnings) assert.match(w, /[\u4e00-\u9fff]/, `${name} 警告应为中文: ${w}`);
}

test('结构：可 JSON、字段齐全、penalty 0..10、warnings 中文', () => {
  for (const name of Object.keys(res)) checkShape(name);
  assert.equal(res.clean.penalty, 0);
  assert.equal(res.clamped.penalty, 10);
});

test('正常手框 + 腕点 + 21点全可见：无警告、无扣分、source 标注三后端', () => {
  const r = res.clean;
  assert.deepEqual(r.boxes, [[100, 100, 200, 200], [300, 100, 400, 200]]);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.penalty, 0);
  assert.equal(r.source, 'prescreen+pose+mediapipe');
});

test('弱手框：腕点佐证的保留、太远的按误检忽略，并显式提示低置信度', () => {
  const r = res.weak_checked;
  assert.deepEqual(r.boxes, [[100, 100, 200, 200], [300, 100, 360, 160]]);
  assert.match(warnings('weak_checked'), /低置信度/);
  assert.match(warnings('weak_checked'), /身体腕点佐证保留/);
  assert.match(warnings('weak_checked'), /离腕点太远按误检忽略/);
  assert.equal(r.penalty, 0.5);
  assert.equal(r.source, 'prescreen+pose+mediapipe');
});

test('无腕点时弱框不计入手数；pose/MediaPipe 缺失显式降级且不联网', () => {
  const r = res.weak_without_pose;
  assert.deepEqual(r.boxes, [[100, 100, 200, 200]]);
  assert.match(warnings('weak_without_pose'), /低置信度弱手框/);
  assert.match(warnings('weak_without_pose'), /不计入手数/);
  assert.match(warnings('weak_without_pose'), /降级/);
  assert.match(warnings('weak_without_pose'), /MediaPipe.*不联网/);
  assert.equal(r.penalty, 0.5);
  assert.equal(r.source, 'prescreen');
});

test('手部缺失不硬拒：只软提示与小扣分', () => {
  const r = res.empty;
  assert.deepEqual(r.boxes, []);
  assert.match(warnings('empty'), /未检测到可靠手框/);
  assert.match(warnings('empty'), /不硬拒/);
  assert.equal(r.penalty, 1);
});

test('提示词含手套/握持遮挡：显式提示、按遮挡处理、不扣分', () => {
  const r = res.gloves_hold;
  assert.deepEqual(r.boxes, []);
  assert.match(warnings('gloves_hold'), /手套/);
  assert.match(warnings('gloves_hold'), /握持\/遮挡/);
  assert.match(warnings('gloves_hold'), /按预期遮挡处理，不硬拒/);
  assert.equal(r.penalty, 0);
});

test('腕点交叉复核：远离腕点的手框和无手框的腕点都被提示', () => {
  const r = res.wrist_far;
  assert.deepEqual(r.boxes, [[700, 700, 800, 800]]);
  assert.match(warnings('wrist_far'), /附近没有身体腕点/);
  assert.match(warnings('wrist_far'), /身体腕点（[^）]+）附近未检测到手框/);
  assert.match(warnings('wrist_far'), /左腕/);
  assert.match(warnings('wrist_far'), /右腕/);
  assert.match(warnings('wrist_far'), /不硬拒/);
  assert.equal(r.penalty, 3);
});

test('位置合理性：出画/过大/过小/细长分别提示，超限封顶 10', () => {
  const r = res.position;
  assert.equal(r.boxes.length, 4);
  assert.match(warnings('position'), /中心在画面外/);
  assert.match(warnings('position'), /过大/);
  assert.match(warnings('position'), /过小/);
  assert.match(warnings('position'), /细长/);
  assert.equal(r.penalty, 6);
  assert.equal(res.clamped.penalty, 10);
  assert.equal(res.clamped.boxes.length, 6);
});

test('MediaPipe 21点：低可见度提示遮挡/手套；握持提示词下按遮挡处理不扣分', () => {
  assert.match(warnings('occluded'), /21点仅 7\/21 可见/);
  assert.match(warnings('occluded'), /疑似握物遮挡/);
  assert.equal(res.occluded.penalty, 1);
  assert.match(warnings('occluded_hold'), /按遮挡处理，不硬拒/);
  assert.equal(res.occluded_hold.penalty, 0);
});

test('MediaPipe 可补检预筛漏掉的手框；检测失败只降级不抛错', () => {
  assert.deepEqual(res.mp_only.boxes, [[600, 600, 700, 700]]);
  assert.match(warnings('mp_only'), /补检出 1 个/);
  assert.equal(res.mp_only.penalty, 0);
  assert.equal(res.lm_fail.source, 'prescreen+pose');
  assert.match(warnings('lm_fail'), /MediaPipe 手部21点检测失败/);
  assert.match(warnings('lm_fail'), /已显式降级.*不联网/);
  assert.deepEqual(res.lm_fail.boxes, [[100, 100, 200, 200]]);
});

test('pose 失败/预筛 skipped 也降级返回，不硬拒', () => {
  assert.match(warnings('pose_fail'), /身体腕点复核失败/);
  assert.match(warnings('pose_fail'), /降级/);
  assert.equal(res.pose_fail.source, 'prescreen');
  assert.deepEqual(res.pose_fail.boxes, [[100, 100, 200, 200]]);
  assert.match(warnings('skipped'), /结构预筛跳过/);
  assert.match(warnings('skipped'), /不硬拒|软处理/);
  assert.equal(res.skipped.source, 'none');
  assert.deepEqual(res.skipped.boxes, []);
  assert.equal(res.skipped.penalty, 1);
});
