// 离线回归：姿势条目 nm/cls 兼容 → pose_tags.build → 姿势标签检索。
// 运行：node scripts/test-four-1c.mjs
// 只用 Node 内置库、交付源码与合成数据；Python 用 -B；不碰真实 refs / 配置 / 外网。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const PY_CANDIDATES = [
  process.env.PYTHON,
  process.env.COMFY_PYTHON,
  'python',
  'python3',
  path.join(os.homedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'),
].filter(Boolean);

function spawnPy(py, args, opts = {}) {
  const options = {
    cwd: opts.cwd || ROOT,
    encoding: 'utf8',
    timeout: opts.timeout || 120000,
    env: {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      ...(opts.env || {}),
    },
  };
  return spawnSync(py.cmd, args, options);
}

function resolvePython() {
  for (const cmd of PY_CANDIDATES) {
    const py = { cmd };
    const probe = spawnPy(py, ['-B', '-c', 'import PIL'], { timeout: 15000 });
    if (!probe.error && probe.status === 0) return py;
  }
  return null;
}

function runPython(py, args, opts = {}) {
  return spawnPy(py, ['-B', ...args], opts);
}

function mustOk(r, label) {
  assert.equal(r.error, undefined, label + ' 启动失败: ' + (r.error && r.error.message));
  assert.equal(r.status, 0, label + ' exit=' + r.status + ' | stdout: ' + r.stdout + ' | stderr: ' + r.stderr);
  assert.equal(r.stderr.trim(), '', label + ' stderr 应为空: ' + r.stderr);
}

const py = resolvePython();
if (!py) {
  console.error('BLOCKED: 找不到带 Pillow 的 Python（可用 PYTHON 环境变量指定）');
  process.exit(2);
}

const dispatchTmp = path.join(ROOT, '.dispatch-tmp');
fs.mkdirSync(dispatchTmp, { recursive: true });
const tmp = fs.mkdtempSync(path.join(dispatchTmp, 'four-1c-'));

function copyTool(rel, destRoot) {
  const dest = path.join(destRoot, 'tools', rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'tools', rel), dest);
  return dest;
}

function writeIndex(dir, data) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'wardrobe_index.json'), JSON.stringify(data));
}

const REFS_PROBE = [
  'import json, os, sys',
  'root, refs_dir, mode = sys.argv[1], sys.argv[2], sys.argv[3]',
  'sys.path.insert(0, os.path.join(root, "tools"))',
  'import refs',
  'refs.REF = refs_dir',
  'refs.IDX = os.path.join(refs_dir, "wardrobe_index.json")',
  'refs.FACES = os.path.join(refs_dir, "__no_faces__.json")',
  'refs.THUMBS = os.path.join(refs_dir, "thumbs")',
  'refs.SHEETS = os.path.join(refs_dir, "sheets")',
  'if mode == "tags":',
  '    print(json.dumps(refs.tags_for(sys.argv[4]), ensure_ascii=False))',
  'elif mode == "query":',
  '    items = refs.load()',
  '    hits = [it.get("n") for it in items if refs.match(it, None, None, None, None, None, None, sys.argv[4])]',
  '    print(json.dumps(hits, ensure_ascii=False))',
  'else:',
  '    raise SystemExit("unknown mode")',
].join(String.fromCharCode(10));

try {
  const src = path.join(tmp, 'wardrobe');
  const refsDir = path.join(tmp, 'refs');
  fs.mkdirSync(src, { recursive: true });
  for (const name of ['full_sexy_P001_front.png', 'full_single_P002_side.png', 'upper80v2_P003_diag.png']) {
    fs.writeFileSync(path.join(src, name), PNG_1X1);
  }

  // 1) 真实 wardrobe_index.py（输出重定向到临时目录）给姿势条目补 nm/cls
  let r = runPython(py, [path.join(ROOT, 'tools', 'wardrobe_index.py')], {
    cwd: tmp,
    env: { REFS_WARDROBE_SRC: src, REFS_OUT: refsDir },
  });
  mustOk(r, 'wardrobe_index');
  const idx = JSON.parse(fs.readFileSync(path.join(refsDir, 'wardrobe_index.json'), 'utf8'));
  assert.equal(idx.items.length, 3);
  const p1 = idx.items.find((it) => it.n === 'full_sexy_P001_front');
  assert.ok(p1, '应生成 P001 姿势条目');
  assert.equal(p1.k, 'pose_sexy');
  assert.equal(p1.nm, 'full_sexy_P001_front', 'nm 只能是已有 stem，不杜撰中文姿势名');
  assert.equal(p1.cls, '全身性感', 'cls 取已有中文类别');
  assert.equal(p1.c, '全身性感', '已有中文字段保留');
  assert.equal(p1.v, 'front');
  assert.equal(p1.vc, '正面', '已有视角中文标签保留');
  assert.match(p1.srch, /全身性感/);
  assert.match(p1.srch, /正面/);
  assert.match(p1.srch, /full_sexy_p001_front/);

  // 2) pose_tags.build 不再静默空表
  const poseTool = copyTool('pose_tags.py', tmp);
  r = runPython(py, [poseTool, 'build'], { cwd: tmp });
  mustOk(r, 'pose_tags build');
  assert.match(r.stdout, /3 个姿势名/);
  const pj = JSON.parse(fs.readFileSync(path.join(refsDir, 'pose_tags.json'), 'utf8'));
  assert.equal(pj.count, 3);
  assert.deepEqual(Object.keys(pj.poses).sort(), ['full_sexy_P001_front', 'full_single_P002_side', 'upper80v2_P003_diag']);
  assert.equal(pj.poses['full_sexy_P001_front'].cls, '全身性感');
  assert.ok(pj.poses['full_sexy_P001_front'].tags.includes('solo'));
  assert.ok(pj.poses['full_single_P002_side'].tags.includes('solo'));
  assert.ok(pj.poses['upper80v2_P003_diag'].tags.includes('solo'));

  // 3) lookup CLI：按 stem / 中文类别检索
  r = runPython(py, [poseTool, 'lookup', 'P001', '--json'], { cwd: tmp });
  mustOk(r, 'lookup P001');
  const hitsP = JSON.parse(r.stdout);
  assert.equal(hitsP.length, 1);
  assert.equal(hitsP[0].nm, 'full_sexy_P001_front');
  assert.ok(hitsP[0].tags.includes('solo'));
  r = runPython(py, [poseTool, 'lookup', '全身', '--cls', '全身', '--angle', '正面', '--json'], { cwd: tmp });
  mustOk(r, 'lookup 全身');
  const hitsCn = JSON.parse(r.stdout);
  assert.equal(hitsCn.length, 2);
  assert.ok(hitsCn.every((h) => h.tags.includes('front view')));

  // 4) refs.tags_for / refs.match：索引 → 标签检索
  const probe = path.join(tmp, 'refs_probe.py');
  fs.writeFileSync(probe, REFS_PROBE);
  r = runPython(py, [probe, ROOT, refsDir, 'tags', 'full_sexy_P001_front'], { cwd: tmp });
  mustOk(r, 'refs tags_for new');
  const got = JSON.parse(r.stdout);
  assert.equal(got.stem, 'full_sexy_P001_front');
  assert.equal(got.kind, 'pose_sexy');
  assert.ok(got.tags.includes('solo'));
  assert.ok(got.tags.includes('front view'));
  r = runPython(py, [probe, ROOT, refsDir, 'query', '全身性感 正面'], { cwd: tmp });
  mustOk(r, 'refs query new');
  assert.ok(JSON.parse(r.stdout).includes('full_sexy_P001_front'));

  // 5) 兼容旧索引：n/c 旧格式（缺 nm/cls/srch）与已有中文语义姿势名
  const legacyRoot = path.join(tmp, 'legacy');
  const legacyRefs = path.join(legacyRoot, 'refs');
  writeIndex(legacyRefs, {
    count: 3,
    items: [
      { n: 'full_sexy_P010_front', k: 'pose_sexy', c: '全身性感', i: 10, v: 'front', vc: '正面', w: 900, h: 1200 },
      { n: 'legacy_kneel_side', k: 'pose_full', c: '全身单人', nm: '跪立', cls: '跪立', i: 11, v: 'side', vc: '侧面', w: 900, h: 1200 },
      { n: 'legacy_hip', k: 'pose_upper', c: '上半身', nm: '单臂上举顶胯', cls: '全身性感', i: 12, v: 'diag', vc: '斜45', w: 900, h: 1200 },
    ],
  });
  const legacyPoseTool = copyTool('pose_tags.py', legacyRoot);
  r = runPython(py, [legacyPoseTool, 'build'], { cwd: legacyRoot });
  mustOk(r, 'legacy pose_tags build');
  const lj = JSON.parse(fs.readFileSync(path.join(legacyRefs, 'pose_tags.json'), 'utf8'));
  assert.equal(lj.count, 3);
  assert.ok(lj.poses['full_sexy_P010_front'], '旧索引缺 nm 时用 n 兜底');
  assert.equal(lj.poses['full_sexy_P010_front'].cls, '全身性感', '旧索引 cls 取 c');
  assert.ok(lj.poses['full_sexy_P010_front'].tags.includes('solo'));
  assert.ok(lj.poses['跪立'], '已有中文姿势名保留');
  assert.ok(lj.poses['跪立'].tags.includes('kneeling'), '中文语义标签映射保留');
  assert.ok(lj.poses['单臂上举顶胯'].tags.includes('one arm up'));
  assert.ok(lj.poses['单臂上举顶胯'].tags.includes('hip thrust'));

  r = runPython(py, [legacyPoseTool, 'lookup', '跪立', '--json'], { cwd: legacyRoot });
  mustOk(r, 'legacy lookup 跪立');
  const lhits = JSON.parse(r.stdout);
  assert.equal(lhits.length, 1);
  assert.ok(lhits[0].tags.includes('kneeling'));

  r = runPython(py, [probe, ROOT, legacyRefs, 'tags', 'legacy_kneel_side'], { cwd: tmp });
  mustOk(r, 'legacy refs tags_for');
  const lgot = JSON.parse(r.stdout);
  assert.ok(lgot.tags.includes('kneeling'));
  assert.ok(lgot.tags.includes('from side'));

  r = runPython(py, [probe, ROOT, legacyRefs, 'tags', 'full_sexy_P010_front'], { cwd: tmp });
  mustOk(r, 'legacy refs tags_for no nm');
  const lgot2 = JSON.parse(r.stdout);
  assert.ok(lgot2.tags.includes('solo'));
  assert.ok(lgot2.tags.includes('front view'));

  r = runPython(py, [probe, ROOT, legacyRefs, 'query', '跪立'], { cwd: tmp });
  mustOk(r, 'legacy refs query');
  assert.ok(JSON.parse(r.stdout).includes('legacy_kneel_side'), '旧索引缺 srch 也能按中文名检索');

  // 6) 姿势条目都无名时拒绝静默写空表
  const brokenRoot = path.join(tmp, 'broken');
  const brokenRefs = path.join(brokenRoot, 'refs');
  writeIndex(brokenRefs, { count: 1, items: [{ n: '', k: 'pose_sexy', c: '全身性感' }] });
  const brokenPoseTool = copyTool('pose_tags.py', brokenRoot);
  r = runPython(py, [brokenPoseTool, 'build'], { cwd: brokenRoot });
  assert.notEqual(r.status, 0, '无名姿势应报错退出');
  assert.match(r.stderr, /拒绝写出空标签表/);
  assert.equal(fs.existsSync(path.join(brokenRefs, 'pose_tags.json')), false, '不能写出空 pose_tags.json');

  // 7) 真实仓库文件 / 索引全程未改
  console.log('OK test-four-1c: 新索引 nm/cls → pose_tags 构建 → lookup/tags_for、旧索引兼容、空表保护 全过');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  try { fs.rmdirSync(dispatchTmp); } catch {}
}
