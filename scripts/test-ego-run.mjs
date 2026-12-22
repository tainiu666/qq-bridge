// 离线回归：统一 runEgo/parseMarker。只启动本地 node 伪造的 nodejs 入口，不联网、不碰正式状态。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runEgo, parseMarker } from '../src/ego-run.js';
import { runEgo as xRunEgo } from '../src/x-tweet-ego.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-ego-run-'));
const prevCwd = process.cwd();
// 伪造 ego-browser 的 nodejs 模式：exe=process.execPath + 参数 nodejs 时，Node 会在 cwd 找名为 nodejs 的文件；
// 该文件读取 stdin 里的脚本并用 AsyncFunction 执行（支持 top-level await）。
const fakeEntry = [
  "const fs = require('node:fs');",
  "const code = fs.readFileSync(0, 'utf8');",
  "const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;",
  "Promise.resolve().then(() => new AsyncFunction(code)()).catch((e) => { console.error(e && e.stack ? e.stack : String(e)); process.exitCode = 1; });",
  '',
].join('\n');
fs.writeFileSync(path.join(tmp, 'nodejs'), fakeEntry, 'utf8');

let passed = 0;
const check = async (name, fn) => { await fn(); passed += 1; console.log('✓ ' + name); };

try {
  process.chdir(tmp);

  await check('parseMarker 取最后一条标记行，缺行或坏 JSON 返回 null', async () => {
    assert.deepEqual(parseMarker({ out: 'noise\n__M__{"a":1}\n__M__{"a":2}\n', err: 'tail' }, '__M__'), { a: 2 });
    assert.deepEqual(parseMarker({ out: '', err: 'x __M__{"b":3}' }, '__M__'), { b: 3 });
    assert.equal(parseMarker({ out: 'none', err: '' }, '__M__'), null);
    assert.equal(parseMarker({ out: '__M__not-json', err: '' }, '__M__'), null);
  });

  await check('runEgo 排队计入超时且不启动过期任务', async () => {
    const running = [1, 2].map(() => runEgo(process.execPath, 'setTimeout(()=>{}, 150)', 10000));
    const late = await runEgo(process.execPath, "require('fs').writeFileSync('late','1')", 30, { timeoutCode: 'late' });
    assert.equal(late.code, 'late');
    assert.ok((await Promise.all(running)).every(r => r.ok));
    assert.equal(fs.existsSync('late'), false);
  });

  await check('runEgo 收集 stdout/stderr 并返回 ok/code', async () => {
    const r = await runEgo(process.execPath, "console.log('out-line'); console.error('err-line'); console.log('__M__' + JSON.stringify({ ok: true, n: 2 }));", 10000);
    assert.equal(r.ok, true);
    assert.equal(r.code, 0);
    assert.match(r.out, /out-line/);
    assert.match(r.err, /err-line/);
    assert.deepEqual(parseMarker(r, '__M__'), { ok: true, n: 2 });
    assert.ok('signal' in r);
  });

  await check('非零退出默认补充 code/signal 与 stderr 摘要', async () => {
    const r = await runEgo(process.execPath, "process.stderr.write('boom-detail\\n', () => process.exit(7));", 10000);
    assert.equal(r.ok, false);
    assert.equal(r.code, 7);
    assert.match(r.err, /ego 异常退出（code=7）/);
    assert.match(r.err, /：boom-detail/);
    assert.match(r.err, /\nboom-detail/);
    assert.ok('signal' in r);
  });

  await check('exitDetail:false 保留原始 stderr 与 code 字段', async () => {
    const r = await runEgo(process.execPath, "process.stderr.write('raw-only\\n', () => process.exit(3));", 10000, { exitDetail: false });
    assert.equal(r.ok, false);
    assert.equal(r.code, 3);
    assert.equal(r.err, 'raw-only\n');
    assert.equal('signal' in r, false);
  });

  await check('超时文案/错误码可配置，默认文案保持 ego 超时', async () => {
    const hang = "setInterval(() => {}, 1000); await new Promise(() => {});";
    const r = await runEgo(process.execPath, hang, 300, {
      timeoutMessage: (ms) => 'ego 超时（' + ms + 'ms）',
      timeoutCode: -2,
    });
    assert.equal(r.ok, false);
    assert.equal(r.code, -2);
    assert.equal(r.err, 'ego 超时（300ms）');
    const r2 = await runEgo(process.execPath, hang, 200);
    assert.equal(r2.ok, false);
    assert.equal(r2.err, 'ego 超时');
    assert.equal('code' in r2, false);
  });

  await check('outLimit/errLimit 按尾部截断', async () => {
    const script = "process.stdout.write('OUTHEAD' + 'x'.repeat(500) + 'OUTTAIL'); process.stderr.write('ERRHEAD' + 'y'.repeat(200) + 'ERRTAIL');";
    const r = await runEgo(process.execPath, script, 10000, { outLimit: 64, errLimit: 32 });
    assert.equal(r.ok, true);
    assert.equal(r.out.length, 64);
    assert.ok(r.out.endsWith('OUTTAIL'));
    assert.equal(r.err.length, 32);
    assert.ok(r.err.endsWith('ERRTAIL'));
  });

  await check('子进程启动失败返回错误事件与可配置错误码', async () => {
    const missing = path.join(tmp, 'missing-ego.exe');
    const r = await runEgo(missing, "console.log('x');", 5000, { errorEventCode: -3 });
    assert.equal(r.ok, false);
    assert.equal(r.code, -3);
    assert.match(r.err, /ENOENT|spawn|no such file/i);
    const r2 = await runEgo(missing, '', 5000);
    assert.equal(r2.ok, false);
    assert.equal('code' in r2, false);
  });

  await check('spawn 同步抛错时使用启动失败文案与 spawnErrorCode', async () => {
    const r = await runEgo(null, '', 100, { spawnErrorCode: -1 });
    assert.equal(r.ok, false);
    assert.equal(r.code, -1);
    assert.match(r.err, /^启动 ego-browser 失败：/);
  });

  await check('x-tweet-ego 继续导出 runEgo 且保持失败详情', async () => {
    const ok = await xRunEgo(process.execPath, "console.log('__XT__' + JSON.stringify({ ok: 1 }));", 10000);
    assert.equal(ok.ok, true);
    assert.equal(ok.code, 0);
    assert.ok('signal' in ok);
    assert.deepEqual(parseMarker(ok, '__XT__'), { ok: 1 });
    const bad = await xRunEgo(process.execPath, "process.stderr.write('x-boom\\n', () => process.exit(9));", 10000);
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 9);
    assert.match(bad.err, /ego 异常退出（code=9）/);
    assert.match(bad.err, /x-boom/);
  });
} finally {
  process.chdir(prevCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log('test-ego-run: ' + passed + ' 项通过');
