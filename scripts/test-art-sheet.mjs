import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOLS = path.join(ROOT, 'tools');
const PY_ENV = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
const EXPECTED_WIDTH = (n) => 2 * 12 + n * 248 + (n - 1) * 8;
const EXPECTED_HEIGHT = (sections) =>
  2 * 12 + 40 + sections.reduce((sum, k) => sum + 22 + (k === 'full' ? 300 : 248), 0)
  + 8 * (sections.length - 1);
function resolvePython() {
  const probe = 'import sys, PIL; print(sys.executable)';
  const direct = (exe) => spawnSync(exe, ['-B', '-c', probe],
    { encoding: 'utf8', env: PY_ENV, windowsHide: true, timeout: 20000 });
  const viaShell = (cmd) => spawnSync(cmd, { shell: true, encoding: 'utf8', env: PY_ENV, windowsHide: true, timeout: 20000 });
  const tried = [];
  if (process.env.PYTHON) tried.push({ exe: process.env.PYTHON });
  if (process.platform === 'win32') {
    for (const name of ['python', 'py -3', 'python3']) tried.push({ shell: name + ' -B -c "' + probe + '"' });
  } else {
    tried.push({ exe: 'python3' }, { exe: 'python' });
  }
  for (const t of tried) {
    const r = t.shell ? viaShell(t.shell) : direct(t.exe);
    if (r.error || r.status !== 0) continue;
    const exe = String(r.stdout || '').trim().split(/\r?\n/).pop().trim();
    if (exe && fs.existsSync(exe) && direct(exe).status === 0) return exe;
  }
  throw new Error('找不到可用的真实 Python 可执行文件（需要 Pillow）');
}
const PY = resolvePython();
function runPy(code, { args = [], input, env = PY_ENV } = {}) {
  const result = spawnSync(PY, ['-B', '-c', code, ...args], {
    cwd: ROOT, input, encoding: 'utf8', env, windowsHide: true, timeout: 120000, maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error('Python failed (' + result.status + '):\n' + (result.stderr || result.stdout));
  }
  return String(result.stdout).trim();
}
const MAKE_CODE = [
  'import sys, json',
  'import os, types',
  'if os.environ.get("QA_CALL_LOG"): import qa',
  'else: sys.modules["qa"] = types.SimpleNamespace(prescreen=lambda path: {})',
  'sys.path.insert(0, sys.argv[1])',
  'import draft_sheet',
  'cfg = json.load(sys.stdin)',
  'print(draft_sheet.make_sheet(cfg["rows"], cfg["out"]))',
].join('\n');
function makeSheet(rows, outDir, env = PY_ENV) {
  const text = runPy(MAKE_CODE, { args: [TOOLS], input: JSON.stringify({ rows, out: outDir }), env });
  return text.split(/\r?\n/).pop().trim();
}
const INSPECT_CODE = [
  'import sys, json',
  'from PIL import Image',
  'im = Image.open(sys.argv[1]); im.load()',
  'print(json.dumps({"format": im.format, "width": im.width, "height": im.height}))',
].join('\n');
function inspect(file) {
  return JSON.parse(runPy(INSPECT_CODE, { args: [file] }));
}
const HEADER_CODE = [
  'import sys, json',
  'from PIL import Image',
  'im = Image.open(sys.argv[1]).convert("L")',
  'n = int(sys.argv[2])',
  'out = []',
  'for i in range(n):',
  '    x = 12 + i * (248 + 8)',
  '    out.append(sum(im.crop((x, 12, x + 248, 52)).histogram()[180:]))',
  'print(json.dumps(out))',
].join('\n');
const headerBright = (file, n) => JSON.parse(runPy(HEADER_CODE, { args: [file, String(n)] }));
const ERROR_CODE = [
  'import sys, json',
  'sys.path.insert(0, sys.argv[1])',
  'import draft_sheet',
  'cfg = json.load(sys.stdin)',
  'try:',
  '    draft_sheet.make_sheet(cfg["rows"], cfg["out"])',
  'except (ValueError, TypeError) as exc:',
  '    print(type(exc).__name__)',
  'else:',
  '    print("NO_ERROR")',
].join('\n');
const expectValueError = (rows, outDir) =>
  assert.equal(runPy(ERROR_CODE, { args: [TOOLS], input: JSON.stringify({ rows, out: outDir }) }), 'ValueError');
const FIXTURE_CODE = [
  'import sys, json',
  'from PIL import Image, ImageDraw',
  'out = sys.argv[1]',
  'specs = json.load(sys.stdin)',
  'for s in specs:',
  '    im = Image.new("RGB", tuple(s["size"]), tuple(s["bg"]))',
  '    draw = ImageDraw.Draw(im)',
  '    for key, fill in (("face", s["face_fill"]), ("hand", s["hand_fill"])):',
  '        box = s.get(key)',
  '        if box:',
  '            draw.rectangle([box[0], box[1], box[2] - 1, box[3] - 1], fill=tuple(fill))',
  '    im.save(out + "/" + s["name"])',
].join('\n');
const PIXEL_CODE = `
import sys, json
sys.path.insert(0, sys.argv[1])
import draft_sheet as ds
from PIL import Image
im = Image.open(sys.argv[2]).convert("RGB")
def bbox(x0, y0, w, h, color, tol=55):
    pts = [(xx, yy) for yy in range(y0, y0 + h) for xx in range(x0, x0 + w)
           if sum((im.getpixel((xx, yy))[i] - color[i]) ** 2 for i in range(3)) <= tol * tol]
    return [min(p[0] for p in pts), min(p[1] for p in pts), max(p[0] for p in pts) + 1, max(p[1] for p in pts) + 1] if pts else None
col = lambda i: ds.MARGIN + i * (ds.COL_W + ds.GAP)
full_y = ds.MARGIN + ds.HEADER_H + ds.BAR_H
face_y = full_y + ds.FULL_H + ds.GAP + ds.BAR_H
print(json.dumps({
    "full0": bbox(col(0), full_y, ds.COL_W, ds.FULL_H, (220, 80, 40)),
    "full1": bbox(col(1), full_y, ds.COL_W, ds.FULL_H, (200, 200, 40)),
    "face0": bbox(col(0), face_y, ds.COL_W, ds.DETAIL, (20, 200, 40)),
    "face1": bbox(col(1), face_y, ds.COL_W, ds.DETAIL, (20, 200, 40)),
}))
`;
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const snapshot = (files) => Object.fromEntries(files.map((file) => {
  const stat = fs.statSync(file);
  return [file, { sha: sha256(file), size: stat.size, mtimeMs: stat.mtimeMs }];
}));
const near = (actual, expected, tolerance, label) =>
  assert.ok(Math.abs(actual - expected) <= tolerance,
    label + ': expected ' + expected + ' +/- ' + tolerance + ', got ' + actual);
let passed = 0;
function ok(name, fn) {
  fn();
  passed += 1;
  console.log('ok - ' + name);
}
const tempRoot = path.join(ROOT, '.dispatch-tmp');
fs.mkdirSync(tempRoot, { recursive: true });
const temp = fs.mkdtempSync(path.join(tempRoot, 'art-sheet-'));
const inDir = path.join(temp, 'in');
const outDir = path.join(temp, 'out');
fs.mkdirSync(inDir);
fs.mkdirSync(outDir);
try {
  const specs = [
    { name: 'd0.png', size: [400, 600], bg: [220, 80, 40], face: [100, 60, 220, 180],
      face_fill: [20, 200, 40], hand: [80, 380, 200, 500], hand_fill: [40, 60, 220] },
    { name: 'd1.png', size: [800, 600], bg: [200, 200, 40], face: [400, 60, 580, 240],
      face_fill: [20, 200, 40], hand: [500, 380, 620, 500], hand_fill: [220, 40, 200] },
  ];
  runPy(FIXTURE_CODE, { args: [inDir], input: JSON.stringify(specs) });
  const d0 = path.join(inDir, 'd0.png');
  const d1 = path.join(inDir, 'd1.png');
  const before = snapshot([d0, d1]);
  const review = (total, semantic, aesthetic) => ({
    total, reject: false, reasons: [], dimensions: { structure: 0.8, detail: 0.9 }, semantic, aesthetic,
  });
  const row0 = { path: d0, seed: 111, review: review(92.5, 18.2, 17.1) };
  const row1 = { path: d1, seed: 222, review: review(71.0, 13.4, 12.9) };
  const rows2 = [row0, row1];
  const cols = { 0: { face: [100, 60, 220, 180], hand: [80, 380, 200, 500] },
    1: { face: [400, 60, 580, 240], hand: [500, 380, 620, 500] } };
  let sheet1;
  ok('two drafts: absolute unique JPEG, bounded, originals untouched', () => {
    sheet1 = makeSheet(rows2, outDir);
    assert.ok(path.isAbsolute(sheet1) && path.resolve(sheet1) === sheet1);
    assert.ok(sheet1.endsWith('.jpg') && path.basename(sheet1).startsWith('draft-sheet-'));
    assert.ok(fs.existsSync(sheet1));
    const info = inspect(sheet1);
    assert.equal(info.format, 'JPEG');
    assert.equal(info.width, EXPECTED_WIDTH(2));
    assert.equal(info.height, EXPECTED_HEIGHT(['full']));
    assert.ok(info.width <= 1600 && info.height <= 1600);
    assert.deepEqual(snapshot([d0, d1]), before);
  });
  ok('repeated calls use fresh names, even in the source directory', () => {
    const second = makeSheet(rows2, inDir);
    assert.notEqual(second, sheet1);
    assert.notEqual(path.basename(second), path.basename(sheet1));
    assert.equal(path.dirname(second), inDir);
    assert.ok(fs.existsSync(second));
    assert.deepEqual(snapshot([d0, d1]), before);
  });
  ok('scores and seeds never change the picture (blind sheet)', () => {
    const blindRows = rows2.map((row, i) => ({
      ...row, seed: row.seed + 9000,
      review: review(1 + i, 0.01 + i, 0.02 + i),
    }));
    const blind = makeSheet(blindRows, outDir);
    assert.notEqual(blind, sheet1);
    assert.ok(fs.readFileSync(blind).equals(fs.readFileSync(sheet1)));
  });
  ok('one draft and six drafts: A-F headers visible, size capped', () => {
    const one = makeSheet([row0], outDir);
    const oneInfo = inspect(one);
    assert.equal(oneInfo.width, EXPECTED_WIDTH(1));
    assert.equal(oneInfo.height, EXPECTED_HEIGHT(['full']));
    assert.ok(headerBright(one, 1).every((count) => count > 20));
    const rows6 = Array.from({ length: 6 }, (_, i) => (i % 2 ? { ...row1, seed: 222 + i } : { ...row0, seed: 111 + i }));
    const six = makeSheet(rows6, outDir);
    const sixInfo = inspect(six);
    assert.equal(sixInfo.width, EXPECTED_WIDTH(6));
    assert.equal(sixInfo.height, EXPECTED_HEIGHT(['full']));
    assert.ok(sixInfo.width <= 1600 && sixInfo.height <= 1600);
    const bright = headerBright(six, 6);
    assert.equal(bright.length, 6);
    assert.ok(bright.every((count) => count > 20), 'every A-F header should be visible: ' + bright);
    const maxRows = rows6.map((row, i) => {
      const box = cols[i % 2];
      return { ...row, faceBoxes: [box.face, box.face], handBoxes: [box.hand, box.hand] };
    });
    const maxSheet = makeSheet(maxRows, outDir);
    const maxInfo = inspect(maxSheet);
    assert.equal(maxInfo.width, EXPECTED_WIDTH(6));
    assert.equal(maxInfo.height, EXPECTED_HEIGHT(['full', 'face', 'face', 'hand', 'hand']));
    assert.ok(maxInfo.width <= 1600 && maxInfo.height <= 1600);
  });
  ok('0 and 7 drafts are rejected', () => {
    expectValueError([], outDir);
    expectValueError([...Array(7)].map((_, i) => (i % 2 ? row1 : row0)), outDir);
  });
  ok('labels are exactly A-F', () => {
    const labels = runPy('import sys; sys.path.insert(0, sys.argv[1]); import draft_sheet; print(draft_sheet.LABELS)',
      { args: [TOOLS] });
    assert.equal(labels, 'ABCDEF');
  });
  ok('boxes from row/review: equal scale, aspect kept, real crops only', () => {
    const boxed = [
      { ...row0, faceBoxes: [cols[0].face], review: { ...row0.review, handBoxes: [cols[0].hand] } },
      { ...row1, review: { ...row1.review, faceBoxes: [cols[1].face], handBoxes: [cols[1].hand] } },
    ];
    const boxedSheet = makeSheet(boxed, outDir);
    assert.deepEqual(inspect(boxedSheet), {
      format: 'JPEG', width: EXPECTED_WIDTH(2), height: EXPECTED_HEIGHT(['full', 'face', 'hand']),
    });
    const px = JSON.parse(runPy(PIXEL_CODE, { args: [TOOLS, boxedSheet] }));
    for (const [key, value] of Object.entries(px)) assert.ok(value, key + ' should be visible');
    const w = (b) => b[2] - b[0];
    const h = (b) => b[3] - b[1];
    near(w(px.full0), 124, 4, 'd0 full width');
    near(w(px.full1), 248, 4, 'd1 full width');
    near(h(px.full0), 186, 4, 'd0 full height');
    near(h(px.full1), 186, 4, 'd1 full height');
    near(h(px.full0), h(px.full1), 4, 'full images share one scale');
    near(w(px.face0) / w(px.face1), 2 / 3, 0.08, 'face crops share one scale');
    near(h(px.face0), 110, 4, 'd0 face height');
    near(h(px.face1), 165, 4, 'd1 face height');
    assert.deepEqual(snapshot([d0, d1]), before);
  });
  ok('missing/invalid boxes create empty slots, never fake crops', () => {
    const noBox = makeSheet([row0], outDir);
    assert.equal(inspect(noBox).height, EXPECTED_HEIGHT(['full']));
    const faceOnly = makeSheet([{ ...row0, faceBoxes: [cols[0].face] }], outDir);
    assert.equal(inspect(faceOnly).height, EXPECTED_HEIGHT(['full', 'face']));
    const invalid = makeSheet([{
      ...row0, faceBoxes: [cols[0].face],
      handBoxes: [[0, 0, 0, 0], [9999, 9999, 10000, 10000], [10, 'x', 20, 30]],
    }], outDir);
    assert.equal(inspect(invalid).height, EXPECTED_HEIGHT(['full', 'face']));
    const junk = makeSheet([{ ...row0, faceBoxes: 'bad', handBoxes: { nope: true } }], outDir);
    assert.equal(inspect(junk).height, EXPECTED_HEIGHT(['full']));
  });
  ok('qa.prescreen is a read-only fallback, skipped when boxes are supplied', () => {
    const fakeQa = path.join(temp, 'fakeqa');
    fs.mkdirSync(fakeQa);
    fs.writeFileSync(path.join(fakeQa, 'qa.py'), [
      'import os',
      'def prescreen(path):',
      '    with open(os.environ["QA_CALL_LOG"], "a", encoding="utf-8") as fh:',
      '        fh.write(os.path.basename(path) + "\\n")',
      '    return {"faceBoxes": [[100, 60, 220, 180]], "handBoxes": [[0, 0, 0, 0]], "review": {}}',
      '',
    ].join('\n'));
    const env = {
      ...PY_ENV,
      PYTHONPATH: fakeQa + (PY_ENV.PYTHONPATH ? path.delimiter + PY_ENV.PYTHONPATH : ''),
    };
    const log1 = path.join(temp, 'qa-1.log');
    const viaQa = makeSheet([row0], outDir, { ...env, QA_CALL_LOG: log1 });
    assert.equal(inspect(viaQa).height, EXPECTED_HEIGHT(['full', 'face']));
    assert.deepEqual(fs.readFileSync(log1, 'utf8').trim().split(/\r?\n/), ['d0.png']);
    const log2 = path.join(temp, 'qa-2.log');
    const given = makeSheet([{ ...row0, faceBoxes: [cols[0].face], handBoxes: [cols[0].hand] }],
      outDir, { ...env, QA_CALL_LOG: log2 });
    assert.equal(inspect(given).height, EXPECTED_HEIGHT(['full', 'face', 'hand']));
    assert.equal(fs.existsSync(log2), false, 'prescreen must not run when boxes are already given');
  });
  ok('all originals still match after every scenario', () => {
    assert.deepEqual(snapshot([d0, d1]), before);
  });
  console.log('PASS ' + passed + ' checks; python=' + PY);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}