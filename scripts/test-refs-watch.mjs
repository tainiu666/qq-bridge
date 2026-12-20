// 离线回归：refs_watch 指纹检测 / 去重跳过 / --force / 变化触发，全部在临时目录跑，不碰真实 refs 索引与 state。
// 运行：node scripts/test-refs-watch.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PY_CANDIDATES = [
  process.env.PYTHON, process.env.COMFY_PYTHON,
  // 本机 ComfyUI venv 自带 Pillow；PATH 里的 python.cmd 包装器 Node 不能直接 spawn，放后面兜底。
  'F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/ComfyUI/.venv/Scripts/python.exe',
  'F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/.venv/Scripts/python.exe',
  'python', 'python3',
].filter(Boolean);
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function resolvePython() {
  for (const candidate of PY_CANDIDATES) {
    const r = spawnSync(candidate, ['-B', '--version'], { encoding: 'utf8', timeout: 15000 });
    if (!r.error && r.status === 0) return candidate;
  }
  return null;
}

function shaOrNull(file) {
  return fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;
}

function runWatch(py, args) {
  return spawnSync(py, ['-B', path.join(ROOT, 'tools', 'refs_watch.py'), ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 180000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  });
}

function mustOk(r, label) {
  assert.equal(r.error, undefined, `${label} 启动失败: ${r.error?.message}`);
  assert.equal(r.status, 0, `${label} exit=${r.status}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.equal(r.stderr.trim(), '', `${label} stderr 应为空: ${r.stderr}`);
}

const py = resolvePython();
if (!py) {
  console.error('BLOCKED: 找不到可用的 Python（可用 PYTHON 环境变量指定）');
  process.exit(2);
}

const realIndexes = [
  path.join(ROOT, 'refs', 'wardrobe_index.json'),
  path.join(ROOT, 'refs', 'pose_tags.json'),
];
const realBefore = realIndexes.map(shaOrNull);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-refs-watch-'));
try {
  const refs = path.join(tmp, 'refs');
  const wardrobe = path.join(refs, 'wardrobe');
  const depth = path.join(refs, 'depth');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(wardrobe, { recursive: true });
  fs.mkdirSync(depth, { recursive: true });
  fs.writeFileSync(path.join(wardrobe, 'full_sexy_P001_front.png'), PNG_1X1);
  fs.writeFileSync(path.join(depth, 'full_sexy_P001_front.png'), PNG_1X1);

  const base = ['--root', tmp, '--state-dir', stateDir];
  const idxPath = path.join(refs, 'wardrobe_index.json');
  const tagsPath = path.join(refs, 'pose_tags.json');
  const fpPath = path.join(stateDir, 'refs-watch.fp');
  const logPath = path.join(stateDir, 'refs-watch.log');

  // 1) --dry-run 只打印将执行的动作，不跑子脚本也不写状态
  let r = runWatch(py, ['--once', '--dry-run', ...base]);
  mustOk(r, 'dry-run');
  assert.match(r.stdout, /\[dry-run\] 将运行 wardrobe_index/, r.stdout);
  assert.match(r.stdout, /\[dry-run\] 将运行 pose_tags/, r.stdout);
  assert.equal(fs.existsSync(idxPath), false, 'dry-run 不应生成索引');
  assert.equal(fs.existsSync(fpPath), false, 'dry-run 不应写指纹');
  assert.equal(fs.existsSync(logPath), false, 'dry-run 不应写日志');

  // 2) 首次 --once：真实重建（输出都在临时根内）
  r = runWatch(py, ['--once', ...base]);
  mustOk(r, 'first once');
  assert.match(r.stdout, /wardrobe_index .*exit=0/, r.stdout);
  assert.match(r.stdout, /pose_tags .*exit=0/, r.stdout);
  assert.equal(fs.existsSync(idxPath), true, '应生成临时 wardrobe_index.json');
  assert.equal(fs.existsSync(tagsPath), true, '应生成临时 pose_tags.json');
  const idxText = fs.readFileSync(idxPath, 'utf8');
  assert.match(idxText, /full_sexy_P001_front/);
  assert.match(idxText, /"srch"/);
  const tags = JSON.parse(fs.readFileSync(tagsPath, 'utf8'));
  assert.equal(typeof tags.poses, 'object');
  assert.equal(fs.existsSync(fpPath), true, '应写入指纹文件');
  assert.equal(fs.existsSync(logPath), true, '应写入日志文件');
  assert.equal(fs.existsSync(path.join(stateDir, 'refs-watch.lock')), true, '应创建锁文件');

  // 3) 再次 --once 无变化：跳过，不重跑子脚本
  const idxStat1 = fs.statSync(idxPath, { bigint: true });
  r = runWatch(py, ['--once', ...base]);
  mustOk(r, 'unchanged');
  assert.match(r.stdout, /无变化（2 个文件），跳过/, r.stdout);
  assert.doesNotMatch(r.stdout, /将运行|exit=0/, r.stdout);
  const idxStat2 = fs.statSync(idxPath, { bigint: true });
  assert.equal(idxStat2.mtimeNs, idxStat1.mtimeNs, '无变化不应重写索引');

  // 4) --force：指纹没变也强制重跑
  r = runWatch(py, ['--once', '--force', ...base]);
  mustOk(r, 'force');
  assert.match(r.stdout, /wardrobe_index .*exit=0/, r.stdout);
  assert.match(r.stdout, /pose_tags .*exit=0/, r.stdout);
  assert.match(fs.readFileSync(logPath, 'utf8'), /pose_tags .*exit=0/);

  // 5) 新增素材：指纹变化触发重建，新姿势进索引
  fs.writeFileSync(path.join(wardrobe, 'full_sexy_P002_side.png'), PNG_1X1);
  r = runWatch(py, ['--once', ...base]);
  mustOk(r, 'changed');
  assert.match(r.stdout, /初始 3 个文件/, r.stdout);
  assert.match(r.stdout, /wardrobe_index .*exit=0/, r.stdout);
  const idxText2 = fs.readFileSync(idxPath, 'utf8');
  assert.match(idxText2, /full_sexy_P002_side/);

  // 6) 真实仓库索引全程没被碰过
  assert.deepEqual(realIndexes.map(shaOrNull), realBefore, '测试不能改动真实仓库 refs 索引');
  console.log('OK test-refs-watch: dry-run/首次重建/无变化跳过/--force/新增触发 全过');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
