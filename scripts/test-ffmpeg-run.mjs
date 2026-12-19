// 离线回归：src/ffmpeg-run.js 共享子进程执行器。
// 只用本机 node 执行短命令，不依赖真实 ffmpeg 编码、不联网、不碰正式服务。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runFfmpeg } from '../src/ffmpeg-run.js';

const NODE = process.execPath;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = path.join(root, '.tmp', `ffmpeg-run-${process.pid}-${Date.now()}`);
fs.mkdirSync(tmp, { recursive: true });
let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('PASS ' + name);
  } catch (error) {
    failures.push({ name, error });
    console.log('FAIL ' + name + ' :: ' + (error?.stack || error));
  }
}

try {
  await test('成功退出：收集 stdout/stderr 与完整状态', async () => {
    const r = await runFfmpeg(NODE, ['-e', "process.stdout.write('out-ok'); process.stderr.write('err-ok');"], { timeoutMs: 15000 });
    assert.equal(r.ok, true);
    assert.equal(r.status, 0);
    assert.equal(r.signal, null);
    assert.equal(r.stdout, 'out-ok');
    assert.equal(r.stderr, 'err-ok');
    assert.equal(r.error, null);
    assert.equal(r.code, null);
    assert.equal(r.timedOut, false);
    assert.equal(r.spawnFailed, false);
    assert.equal(r.spawnThrew, false);
  });

  await test('非零退出：返回退出码与 stderr，不算超时/启动失败', async () => {
    const r = await runFfmpeg(NODE, ['-e', "process.stderr.write('bad-detail'); process.exit(3);"], { timeoutMs: 15000 });
    assert.equal(r.ok, false);
    assert.equal(r.status, 3);
    assert.equal(r.signal, null);
    assert.equal(r.stderr, 'bad-detail');
    assert.equal(r.error, null);
    assert.equal(r.timedOut, false);
    assert.equal(r.spawnFailed, false);
    assert.equal(r.spawnThrew, false);
  });

  await test('stdout/stderr 上限：丢头部保留尾部', async () => {
    const code = "process.stdout.write('x'.repeat(3000) + 'OUT_TAIL'); process.stderr.write('y'.repeat(3000) + 'ERR_TAIL');";
    const r = await runFfmpeg(NODE, ['-e', code], { timeoutMs: 15000, stdoutLimit: 100, stderrLimit: 120 });
    assert.equal(r.ok, true);
    assert.ok(r.stdout.length <= 100, 'stdout len=' + r.stdout.length);
    assert.ok(r.stdout.endsWith('OUT_TAIL'), 'stdout tail=' + r.stdout.slice(-20));
    assert.ok(r.stderr.length <= 120, 'stderr len=' + r.stderr.length);
    assert.ok(r.stderr.endsWith('ERR_TAIL'), 'stderr tail=' + r.stderr.slice(-20));
  });

  await test('stdoutLimit=0：stdout 用 ignore 不收集', async () => {
    const r = await runFfmpeg(NODE, ['-e', "process.stdout.write('should-not-collect'); process.stderr.write('only-err');"], { timeoutMs: 15000, stdoutLimit: 0 });
    assert.equal(r.ok, true);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, 'only-err');
  });

  await test('超时：按预算立刻结算并携带已收到的 stderr', async () => {
    const started = Date.now();
    const r = await runFfmpeg(NODE, ['-e', "process.stderr.write('before-timeout'); setTimeout(() => {}, 60000);"], { timeoutMs: 800, killSignal: 'SIGKILL' });
    const elapsed = Date.now() - started;
    assert.equal(r.timedOut, true);
    assert.equal(r.ok, false);
    assert.equal(r.status, null);
    assert.equal(r.error, null);
    assert.equal(r.spawnFailed, false);
    assert.ok(elapsed < 5000, 'elapsed=' + elapsed);
    assert.equal(r.stderr, 'before-timeout');
  });

  await test('启动失败（异步 error 事件）：ENOENT 归类 spawnFailed', async () => {
    const missing = path.join(tmp, 'definitely-missing-ffmpeg-binary');
    const r = await runFfmpeg(missing, ['-version'], { timeoutMs: 15000 });
    assert.equal(r.ok, false);
    assert.equal(r.status, null);
    assert.equal(r.timedOut, false);
    assert.equal(r.spawnFailed, true);
    assert.equal(r.spawnThrew, false);
    assert.equal(r.code, 'ENOENT');
    assert.ok(r.error instanceof Error);
    assert.equal(r.error.code, 'ENOENT');
  });

  await test('启动同步抛出：spawnThrew 可区分且不向外抛', async () => {
    const r = await runFfmpeg('bad\u0000command', ['x'], { timeoutMs: 15000 });
    assert.equal(r.ok, false);
    assert.equal(r.status, null);
    assert.equal(r.timedOut, false);
    assert.equal(r.spawnFailed, true);
    assert.equal(r.spawnThrew, true);
    assert.equal(r.code, 'ERR_INVALID_ARG_VALUE');
    assert.ok(r.error instanceof Error);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, '');
  });

  await test('stderrFile：stderr 落文件并从文件尾部回读', async () => {
    const errFile = path.join(tmp, 'ff.err');
    const r = await runFfmpeg(NODE, ['-e', "process.stderr.write('file-err-first '); process.stderr.write('file-err-second'); process.exit(2);"], { timeoutMs: 15000, stderrFile: errFile, stdoutLimit: 0 });
    assert.equal(r.ok, false);
    assert.equal(r.status, 2);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, 'file-err-first file-err-second');
    assert.equal(fs.readFileSync(errFile, 'utf8'), 'file-err-first file-err-second');
    const capped = await runFfmpeg(NODE, ['-e', "process.stderr.write('z'.repeat(2000) + 'FILE_TAIL'); process.exit(1);"], { timeoutMs: 15000, stderrFile: errFile, stderrLimit: 100 });
    assert.equal(capped.stderr.length, 100);
    assert.ok(capped.stderr.endsWith('FILE_TAIL'), 'stderr tail=' + capped.stderr.slice(-20));
  });

  await test('stderrFile 打不开：退回 ignore，不影响 stdout/退出码', async () => {
    const badErrFile = path.join(tmp, 'missing-dir', 'ff.err');
    const r = await runFfmpeg(NODE, ['-e', "process.stderr.write('ignored'); process.stdout.write('keep-out'); process.exit(1);"], { timeoutMs: 15000, stderrFile: badErrFile, stdoutLimit: 50 });
    assert.equal(r.ok, false);
    assert.equal(r.status, 1);
    assert.equal(r.stderr, '');
    assert.equal(r.stdout, 'keep-out');
  });

  await test('默认 timeoutMs 不干扰快速命令', async () => {
    const r = await runFfmpeg(NODE, ['-e', '0']);
    assert.equal(r.ok, true);
    assert.equal(r.status, 0);
    assert.equal(r.timedOut, false);
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${failures.length ? 'FAILED' : 'ALL PASS'} passed=${passed} failed=${failures.length}`);
if (failures.length) process.exit(1);
