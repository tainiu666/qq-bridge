import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  MAX_TUNING_ENTRIES, normalizeLoraWeight,
  readTuning,
  recordTuning,
  recommendTuning,
} from '../src/draw-tuning.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = path.join(ROOT, '.dispatch-tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });
after(() => { try { fs.rmdirSync(TMP_ROOT); } catch { /* 非空或已清理 */ } });

function makeTemp(name) {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, name + '-'));
  return { dir, file: path.join(dir, 'tuning.json') };
}

function baseEntry(over = {}) {
  return {
    base: 'sdxl', ckpt: 'ck-a', lora: 'char-a', style: 'soft', weight: 0.8,
    seed: 1, verdict: 'PASS', score: 85, aesthetic: 7.5, semantic: 0.8, liked: null,
    ...over,
  };
}

test('字符串 LoRA 权重与数值权重生成相同调参记录，不吞掉缺省值', () => {
  const { dir, file } = makeTemp('weight');
  try {
    for (const v of ['0.80', 0.8, '+.8']) {
      const weight = normalizeLoraWeight(v);
      assert.equal(Number.isFinite(weight), true);
      recordTuning(file, baseEntry({weight}));
    }
    assert.deepEqual(readTuning(file).map(x=>x.weight), [.8,.8,.8]);
    for (const v of [null,undefined,0,'bad','']) assert.equal(normalizeLoraWeight(v),v);
  } finally { fs.rmSync(dir, {recursive:true,force:true}); }
});

const query = (history, over = {}) => recommendTuning({
  base: 'sdxl', ckpt: 'ck-a', lora: 'char-a', style: 'soft', defaultWeight: 0.8, history, ...over,
});

test('空历史返回默认权重与固定字段', () => {
  const empty = query([]);
  assert.deepEqual(Object.keys(empty).sort(), ['confidence', 'reasons', 'samples', 'weight']);
  assert.equal(empty.weight, 0.8);
  assert.equal(empty.samples, 0);
  assert.equal(empty.confidence, 0);
  assert.ok(Array.isArray(empty.reasons) && empty.reasons.length > 0);
  assert.equal(recommendTuning({ base: 'sdxl', ckpt: 'ck-a', lora: 'char-a' }).weight, 0.8);
  const custom = query([], { defaultWeight: 0.65 });
  assert.equal(custom.weight, 0.65);
});

test('角色、底模与风格严格隔离', () => {
  const history = Array.from({ length: 4 }, (_, i) => baseEntry({ weight: 0.5, seed: i, liked: true }));
  for (const mismatch of [{ lora: 'char-b' }, { ckpt: 'ck-b' }, { base: 'sd15' }, { style: 'monochrome' }]) {
    const r = query(history, mismatch);
    assert.equal(r.weight, 0.8, JSON.stringify(mismatch));
    assert.equal(r.samples, 0, JSON.stringify(mismatch));
  }
  const same = query(history, { base: ' SDXL ', ckpt: 'CK-A', lora: 'Char-A', style: 'Soft' });
  assert.equal(same.samples, 4);
  assert.equal(same.weight, 0.5);
});

test('recordTuning/readTuning 只落规定字段且不存原文', () => {
  const { dir, file } = makeTemp('store');
  try {
    assert.deepEqual(readTuning(file), []);
    const saved = recordTuning(file, {
      ...baseEntry({ weight: 0.72, seed: 42, liked: true }),
      prompt: 'SECRET PROMPT TEXT', raw: 'do-not-store', extra: { nested: true },
    });
    assert.ok(Array.isArray(saved));
    assert.equal(saved.length, 1);
    const rows = readTuning(file);
    assert.equal(rows.length, 1);
    assert.deepEqual(Object.keys(rows[0]), [
      'base', 'ckpt', 'lora', 'style', 'weight', 'seed', 'verdict',
      'score', 'aesthetic', 'semantic', 'liked',
    ]);
    assert.equal(rows[0].weight, 0.72);
    assert.equal(rows[0].liked, true);
    const disk = fs.readFileSync(file, 'utf8');
    assert.ok(!disk.includes('SECRET'));
    assert.ok(!disk.includes('do-not-store'));
    assert.ok(Array.isArray(JSON.parse(disk)));
    assert.throws(() => recordTuning(file, baseEntry({ weight: 'oops' })), /weight/);
    assert.throws(() => recordTuning(file, baseEntry({ weight: 2.5 })), /weight/);
    assert.throws(() => recordTuning(file, null), /entry/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('持久化有界并丢弃最旧记录', () => {
  const { dir, file } = makeTemp('bound');
  try {
    const rows = Array.from({ length: MAX_TUNING_ENTRIES + 25 }, (_, i) => baseEntry({ seed: i }));
    fs.writeFileSync(file, JSON.stringify(rows));
    const loaded = readTuning(file);
    assert.equal(loaded.length, MAX_TUNING_ENTRIES);
    assert.equal(loaded[0].seed, 25);
    recordTuning(file, baseEntry({ seed: 9999 }));
    const afterOne = readTuning(file);
    assert.equal(afterOne.length, MAX_TUNING_ENTRIES);
    assert.equal(afterOne[0].seed, 26);
    assert.equal(afterOne.at(-1).seed, 9999);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('损坏文件读取为空且拒绝覆盖', () => {
  const { dir, file } = makeTemp('corrupt');
  try {
    fs.writeFileSync(file, '{broken');
    assert.deepEqual(readTuning(file), []);
    assert.throws(() => recordTuning(file, baseEntry()), err => err.code === 'TUNING_CORRUPT');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('证据弱时保持默认，样本增加置信度上升', () => {
  const two = Array.from({ length: 2 }, (_, i) => baseEntry({ weight: 0.5, seed: i, liked: true }));
  const r2 = query(two);
  assert.equal(r2.weight, 0.8);
  assert.equal(r2.samples, 2);
  assert.ok(r2.confidence > 0 && r2.confidence < 0.6);
  assert.ok(r2.reasons.some(line => line.includes('证据不足')));
  const atDefault = count => Array.from({ length: count }, (_, i) => baseEntry({ seed: i, liked: true }));
  const c1 = query(atDefault(1)).confidence;
  const c3 = query(atDefault(3)).confidence;
  const c8 = query(atDefault(8)).confidence;
  assert.ok(c1 < c3 && c3 < c8 && c8 <= 0.95);
  assert.equal(query(atDefault(8)).weight, 0.8);
});

test('显式反馈加权优先于客观指标', () => {
  const at06 = liked => Array.from({ length: 2 }, (_, i) => baseEntry({
    weight: 0.6, seed: i, verdict: 'WARN', score: 60, aesthetic: 5, semantic: 0.5, liked: liked ? true : null,
  }));
  const at09 = Array.from({ length: 2 }, (_, i) => baseEntry({
    weight: 0.9, seed: 10 + i, verdict: 'PASS', score: 95, aesthetic: 9, semantic: 0.95,
  }));
  const objective = query([...at06(false), ...at09]);
  assert.equal(objective.weight, 0.9);
  const explicit = query([...at06(true), ...at09]);
  assert.equal(explicit.weight, 0.6);
  assert.ok(explicit.reasons.some(line => line.includes('显式')));
  const disliked = Array.from({ length: 3 }, (_, i) => baseEntry({
    weight: 0.9, seed: 20 + i, verdict: 'PASS', score: 95, liked: false,
  }));
  const likedLower = Array.from({ length: 3 }, (_, i) => baseEntry({ weight: 0.7, seed: 30 + i, liked: true }));
  assert.equal(query([...disliked, ...likedLower]).weight, 0.7);
});

test('失败样本被惩罚，且不推荐未试过的权重', () => {
  const failsAtDefault = Array.from({ length: 4 }, (_, i) => baseEntry({
    weight: 0.8, seed: i, verdict: 'FAIL', score: 20, aesthetic: 2, semantic: 0.2, liked: false,
  }));
  const passesLower = Array.from({ length: 3 }, (_, i) => baseEntry({ weight: 0.7, seed: 10 + i, verdict: 'PASS', score: 88 }));
  const r = query([...failsAtDefault, ...passesLower]);
  assert.equal(r.weight, 0.7);
  assert.ok(r.reasons.some(line => line.includes('失败样本已降权')));
  const onlyFails = query(failsAtDefault);
  assert.equal(onlyFails.weight, 0.8);
  assert.ok(onlyFails.reasons.some(line => line.includes('已见安全权重')));
});

test('强证据下也保守调权，只取已见安全权重', () => {
  const likes = (weight, count = 3) => Array.from({ length: count }, (_, i) => baseEntry({
    weight, seed: i, liked: true,
  }));
  const lower = query(likes(0.6));
  assert.equal(lower.weight, 0.6);
  assert.ok(lower.reasons.some(line => line.includes('仅采用见过的安全权重')));
  assert.ok(lower.weight >= 0.1 && lower.weight <= 1.0);
  const higher = query(likes(0.9));
  assert.equal(higher.weight, 0.9);
  const tooHigh = query(likes(1.4));
  assert.equal(tooHigh.weight, 0.8);
  const tooFar = query(likes(0.3), { defaultWeight: 0.9 });
  assert.equal(tooFar.weight, 0.9);
  const marginal = Array.from({ length: 3 }, (_, i) => baseEntry({
    weight: 0.9, seed: i, verdict: 'WARN', score: 30, aesthetic: null, semantic: null,
  }));
  const stayed = query(marginal);
  assert.equal(stayed.weight, 0.8);
  assert.ok(stayed.reasons.some(line => line.includes('保持默认权重')));
});

test('短暂占用只重试同一次替换，磁盘故障保留旧文件', () => {
  const { dir, file } = makeTemp('rename');
  const rename = fs.renameSync;
  const attempts = [];
  try {
    fs.default.renameSync = (from, to) => {
      attempts.push(from);
      if (attempts.length === 1) throw Object.assign(Error('busy'), { code: 'EBUSY' });
      if (attempts.length > 2) throw Object.assign(Error('disk'), { code: 'EIO' });
      return rename(from, to);
    };
    syncBuiltinESMExports();
    recordTuning(file, baseEntry());
    assert.equal(attempts[0], attempts[1]);
    assert.throws(() => recordTuning(file, baseEntry({ seed: 2 })), { code: 'EIO' });
    assert.equal(attempts.length, 3);
    assert.deepEqual(readTuning(file).map(x => x.seed), [1]);
    assert.deepEqual(fs.readdirSync(dir), ['tuning.json']);
  } finally {
    fs.default.renameSync = rename;
    syncBuiltinESMExports();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('recordTuning 多进程并发不丢记录', async () => {
  const { dir, file } = makeTemp('concurrent');
  const workers = 6;
  const perWorker = 12;
  const moduleUrl = pathToFileURL(path.join(ROOT, 'src', 'draw-tuning.js')).href;
  const code = [
    `import { recordTuning } from ${JSON.stringify(moduleUrl)};`,
    "const f = process.env.TUNING_FILE;",
    "const w = Number(process.env.TUNING_WORKER);",
    "const n = Number(process.env.TUNING_COUNT);",
    "for (let i = 0; i < n; i += 1) {",
    "  recordTuning(f, { base: 'sdxl', ckpt: 'ck-a', lora: 'char-a', style: 'soft', weight: 0.8, seed: w * n + i, verdict: 'PASS', score: 90, liked: null });",
    "}",
  ].join('\n');
  try {
    await Promise.all(Array.from({ length: workers }, (_, worker) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
        cwd: ROOT,
        env: { ...process.env, TUNING_FILE: file, TUNING_WORKER: String(worker), TUNING_COUNT: String(perWorker) },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      child.on('exit', (exitCode, signal) => {
        if (exitCode === 0) resolve();
        else reject(new Error(`worker ${worker} failed: code=${exitCode} signal=${signal} ${stderr}`));
      });
    })));
    const rows = readTuning(file);
    assert.equal(rows.length, workers * perWorker);
    assert.equal(new Set(rows.map(row => row.seed)).size, workers * perWorker);
    assert.equal(fs.existsSync(file + '.lock'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
