import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { reviewSinging, resolveSingPython, resolveReviewPython } from '../src/sing-review.js';
import { assertSvcReady, downloadSongAudio, svcPaths } from '../src/singing.js';

const jobRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpBase = path.join(jobRoot, '.dispatch-tmp');
fs.mkdirSync(tmpBase, { recursive: true });

function findPython() {
  for (const cmd of ['python -B -c "import sys; print(sys.executable)"', 'python3 -B -c "import sys; print(sys.executable)"', 'py -3 -B -c "import sys; print(sys.executable)"']) {
    try {
      const out = execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const exe = out.trim().split(/\r?\n/).pop();
      if (exe && fs.existsSync(exe)) return exe;
    } catch { /* 试下一个命令 */ }
  }
  return '';
}

// 复核夹具用真实 Python 脚本模拟 scripts/sing-review.py，避免只靠正则假测。
const PY = findPython();

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(tmpBase, 'four-3f-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const CLEAR = {
  SING_REVIEW_PY: undefined,
  SING_SVC_PY: undefined,
  SING_DEMUCS_PY: undefined,
  FAKE_REVIEW_FAIL: undefined
};

async function withEnv(patch, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(patch)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const REVIEW_PY_FIXTURE = [
  'import json, os, sys',
  'args = sys.argv[1:]',
  'if os.environ.get("FAKE_REVIEW_FAIL") == "1":',
  '    sys.stderr.write("boom-review\\n")',
  '    sys.exit(3)',
  'out = args[args.index("--json") + 1]',
  'inst = args[args.index("--inst") + 1] if "--inst" in args else ""',
  'data = {"ok": True, "score": 88, "verdict": "pass", "pass": True,',
  '        "metrics": {"segments": args[args.index("--segments") + 1], "minScore": args[args.index("--min-score") + 1]},',
  '        "notes": ["离线模拟"], "argv": args, "inst": inst,',
  '        "encoding": os.environ.get("PYTHONIOENCODING", "")}',
  'with open(out, "w", encoding="utf-8") as f:',
  '    json.dump(data, f, ensure_ascii=False)',
  'sys.stdout.write("fixture-ok\\n")'
].join('\n');

function makeReviewRoot(t) {
  const root = scratch(t);
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts', 'sing-review.py'), REVIEW_PY_FIXTURE);
  const audio = {};
  for (const name of ['ref.wav', 'gen.wav', 'inst.wav']) {
    audio[name] = path.join(root, name);
    fs.writeFileSync(audio[name], 'fixture-audio');
  }
  return { root, ref: audio['ref.wav'], gen: audio['gen.wav'], inst: audio['inst.wav'] };
}

test('统一解析：配置 svcPython > SING_SVC_PY > SING_DEMUCS_PY > 默认，审核专用环境变量在前', () => {
  const env = { SING_REVIEW_PY: 'R', SING_SVC_PY: 'S', SING_DEMUCS_PY: 'D' };
  assert.equal(resolveSingPython({ cfgPython: 'C', env }), 'C');
  assert.equal(resolveSingPython({ env }), 'S');
  assert.equal(resolveSingPython({ env: { SING_DEMUCS_PY: 'D' } }), 'D');
  assert.equal(resolveSingPython({ env: {} }), 'F:/tts/gsv/Scripts/python.exe');
  assert.equal(resolveSingPython({ env, review: true }), 'R');
  assert.equal(resolveSingPython({ env: { SING_SVC_PY: 'S' }, review: true }), 'S');
  // 唱转 svcPaths 走同一套优先级
  assert.equal(svcPaths({ svcPython: 'CFG' }, { SING_SVC_PY: 'S' }).python, 'CFG');
  assert.equal(svcPaths({}, { SING_SVC_PY: 'S' }).python, 'S');
  assert.equal(svcPaths({}, { SING_DEMUCS_PY: 'D' }).python, 'D');
  assert.equal(svcPaths({}, {}).python, 'F:/tts/gsv/Scripts/python.exe');
  assert.equal(svcPaths({}, {}).dir, 'F:/tts/seed-vc-main');
  assert.equal(svcPaths({ svcDir: 'D:/cfg-svc' }, { SING_SVC_DIR: 'D:/env-svc' }).dir, 'D:/cfg-svc');
  assert.equal(svcPaths({}, { SING_SVC_DIR: 'D:/env-svc' }).dir, 'D:/env-svc');
});

test('审核解析：SING_REVIEW_PY 显式优先，仅配置 svcPython 也可作为候选', t => {
  const dir = scratch(t);
  const existing = path.join(dir, 'svc-python.exe');
  fs.writeFileSync(existing, '');
  const explicit = resolveReviewPython({ cfgPython: existing, env: { SING_REVIEW_PY: 'Z:/only-review/python.exe' } });
  assert.deepEqual(explicit, { python: 'Z:/only-review/python.exe', tried: ['Z:/only-review/python.exe'] });
  // 只给了 svcPython，没有其他环境变量 → 选中 svcPython
  assert.equal(resolveReviewPython({ cfgPython: existing, env: {} }).python, existing);
  // svcPython 不存在，按候选退到 SING_SVC_PY / SING_DEMUCS_PY
  assert.equal(resolveReviewPython({ cfgPython: path.join(dir, 'missing-svc.exe'), env: { SING_SVC_PY: existing } }).python, existing);
  assert.equal(resolveReviewPython({ cfgPython: path.join(dir, 'missing-svc.exe'), env: { SING_DEMUCS_PY: existing } }).python, existing);
  // 配置候选都不存在：列出全部候选，选盘上第一个存在的（都没有才回首个候选供报错）
  const a = path.join(dir, 'a.exe');
  const all = resolveReviewPython({ cfgPython: a, env: { SING_SVC_PY: path.join(dir, 'b.exe'), SING_DEMUCS_PY: path.join(dir, 'c.exe') } });
  assert.deepEqual(all.tried, [a, path.join(dir, 'b.exe'), path.join(dir, 'c.exe'), 'F:/tts/gsv/Scripts/python.exe']);
  assert.equal(all.python, all.tried.find(p => fs.existsSync(p)) || a);
});

test('assertSvcReady：缺少 Python 时报出具体路径', t => {
  const dir = scratch(t);
  const svcDir = path.join(dir, 'svc');
  fs.mkdirSync(svcDir, { recursive: true });
  fs.writeFileSync(path.join(svcDir, 'svc_sing.py'), '');
  fs.writeFileSync(path.join(svcDir, 'w.pth'), '');
  fs.writeFileSync(path.join(svcDir, 'c.yml'), '');
  const missingPy = path.join(dir, 'no-python.exe');
  const p = svcPaths({ svcDir, svcPython: missingPy, svcScript: 'svc_sing.py', svcCheckpoint: 'w.pth', svcConfig: 'c.yml' }, {});
  assert.throws(() => assertSvcReady(p), err => {
    assert.match(err.message, /唱转环境不完整/);
    assert.ok(err.message.includes('python ' + missingPy));
    return true;
  });
  fs.writeFileSync(missingPy, '');
  const ready = assertSvcReady(p);
  assert.equal(ready.script, path.join(svcDir, 'svc_sing.py'));
});

test('复核：SING_REVIEW_PY 优先于 svcPython，显式缺失时不静默回退', async t => {
  assert.ok(PY, '需要本机可用 Python 运行审核夹具（python -B）');
  const { root, ref, gen, inst } = makeReviewRoot(t);
  const reviewOnly = path.join(root, 'missing-review.exe');
  await withEnv({ ...CLEAR, SING_REVIEW_PY: reviewOnly, SING_SVC_PY: PY, SING_DEMUCS_PY: PY }, async () => {
    const r = await reviewSinging({ root, reference: ref, generated: gen, svcPython: PY });
    assert.equal(r.ok, false);
    assert.match(r.error, /审核 Python 不存在/);
    assert.ok(r.error.includes(reviewOnly));
    assert.ok(r.error.includes('SING_REVIEW_PY'));
    assert.ok(r.error.includes('socialV2.singing.svcPython'));
  });
  await withEnv({ ...CLEAR, SING_REVIEW_PY: PY, PYTHONDONTWRITEBYTECODE: '1' }, async () => {
    const logs = [];
    const r = await reviewSinging({ root, reference: ref, generated: gen, inst, segments: 3, minScore: 80, onLog: m => logs.push(m), svcPython: path.join(root, 'missing-svc.exe') });
    assert.equal(r.ok, true);
    assert.equal(r.score, 88);
    assert.equal(r.pass, true);
    assert.equal(r.encoding, 'utf-8');
    assert.equal(r.inst, inst);
    assert.deepEqual(r.argv.slice(0, 2), ['--ref', ref]);
    assert.equal(r.argv[r.argv.indexOf('--gen') + 1], gen);
    assert.equal(r.argv[r.argv.indexOf('--min-score') + 1], '80');
    assert.equal(r.argv[r.argv.indexOf('--segments') + 1], '3');
    assert.ok(logs.some(l => l.includes('审核 88 分')));
    assert.equal(fs.readdirSync(path.dirname(gen)).filter(n => /^review-.*\.json$/.test(n)).length, 0);
  });
});

test('复核：仅配置 svcPython（config.json/传参）或 SING_DEMUCS_PY 即可找到审核解释器', async t => {
  assert.ok(PY);
  await withEnv({ ...CLEAR, PYTHONDONTWRITEBYTECODE: '1' }, async () => {
    const a = makeReviewRoot(t);
    fs.writeFileSync(path.join(a.root, 'config.json'), JSON.stringify({ socialV2: { singing: { svcPython: PY } } }));
    assert.equal((await reviewSinging({ root: a.root, reference: a.ref, generated: a.gen })).ok, true);
    // 传参 svcPython（singing.js 走的就是这条）
    const b = makeReviewRoot(t);
    assert.equal((await reviewSinging({ root: b.root, reference: b.ref, generated: b.gen, svcPython: PY })).ok, true);
  });
  const c = makeReviewRoot(t);
  await withEnv({ ...CLEAR, SING_DEMUCS_PY: PY, PYTHONDONTWRITEBYTECODE: '1' }, async () => {
    assert.equal((await reviewSinging({ root: c.root, reference: c.ref, generated: c.gen })).ok, true);
  });
});

test('复核：解释器无法启动时失败提示带解释器路径', async t => {
  assert.ok(PY);
  const { root, ref, gen } = makeReviewRoot(t);
  const bad = path.join(root, 'not-python.exe');
  fs.writeFileSync(bad, 'not-an-executable');
  await withEnv({ ...CLEAR, SING_REVIEW_PY: bad }, async () => {
    const r = await reviewSinging({ root, reference: ref, generated: gen });
    assert.equal(r.ok, false);
    assert.match(r.error, /评分脚本起不来/);
    assert.ok(r.error.includes(bad));
  });
});

test('复核：脚本未产出结果时保留 stderr 失败提示', async t => {
  assert.ok(PY);
  const { root, ref, gen } = makeReviewRoot(t);
  await withEnv({ ...CLEAR, SING_REVIEW_PY: PY, FAKE_REVIEW_FAIL: '1', PYTHONDONTWRITEBYTECODE: '1' }, async () => {
    const r = await reviewSinging({ root, reference: ref, generated: gen });
    assert.equal(r.ok, false);
    assert.match(r.error, /评分没有产出结果/);
    assert.ok(r.error.includes('boom-review'));
  });
});

test('下载：保留独立下载环境，显式参数仍优先', async t => {
  const dir = scratch(t);
  const svcPy = path.join(dir, 'svc-python.exe');
  const demucsPy = path.join(dir, 'demucs-python.exe');
  const explicitPy = path.join(dir, 'explicit-python.exe');
  const runCase = async (envPatch, opts, expect) => {
    const work = fs.mkdtempSync(path.join(dir, 'dl-'));
    const seen = [];
    const execute = async (cmd, args) => {
      seen.push(cmd);
      assert.deepEqual(args.slice(0, 2), ['-m', 'yt_dlp']);
      fs.writeFileSync(path.join(work, 'src.wav'), 'fixture');
    };
    await withEnv(envPatch, () => downloadSongAudio('https://example.invalid/a', work, { execute, ffmpegDir: '', ...opts }));
    assert.deepEqual(seen, [expect]);
  };
  await runCase({ ...CLEAR, SING_SVC_PY: svcPy, SING_DEMUCS_PY: demucsPy }, {}, demucsPy);
  await runCase({ ...CLEAR, SING_DEMUCS_PY: demucsPy }, {}, demucsPy);
  await runCase({ ...CLEAR, SING_SVC_PY: svcPy }, { python: explicitPy }, explicitPy);
});
