// scripts/test-four-4e.mjs
// 离线行为回归：统一 pwsh 7 解析/缺失诊断、进程计数异常不当作 0。
// 只使用内置库、冻结模块与模拟依赖；不启动/停止任何服务，不访问真实配置状态。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PS_PRELUDE, resolvePwsh7, requirePwsh7, parseProcessCount, pwsh7MissingMessage,
} from './pwsh-runtime.mjs';
import {
  psCount, serviceReady, verifyServiceStart, classifyResult, exitCodeFor, allPortsClosed,
} from './restart-all.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLASSIC = String.raw`C:\Program Files\PowerShell\7\pwsh.exe`;
let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('ok - ' + name);
  } catch (error) {
    console.error('not ok - ' + name);
    throw error;
  }
}
function fakeSpawn(handler) {
  const calls = [];
  const fn = (exe, args, options) => {
    calls.push({ exe, args, options });
    const result = handler(exe, args, options);
    if (result instanceof Error) throw result;
    return result;
  };
  fn.calls = calls;
  return fn;
}

await test('显式 PWSH_EXE 通过版本探测后直接返回', async () => {
  const spawn = fakeSpawn(() => ({ status: 0, stdout: '7.7.0\n', stderr: '' }));
  const r = resolvePwsh7({ env: { PWSH_EXE: String.raw`C:\custom\pwsh.exe` }, existsSync: () => false, spawnSync: spawn });
  assert.equal(r.ok, true);
  assert.equal(r.exe, String.raw`C:\custom\pwsh.exe`);
  assert.equal(r.source, 'PWSH_EXE');
  assert.equal(r.major, 7);
  assert.equal(r.version, '7.7.0');
  assert.equal(spawn.calls.length, 1);
  assert.deepEqual(spawn.calls[0].args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
});

await test('经典路径不存在时经 PATH 探测 pwsh，不依赖 existsSync 判断别名', async () => {
  const spawn = fakeSpawn((exe) => exe === 'pwsh'
    ? { status: 0, stdout: '7.7.0\n', stderr: '' }
    : { error: { code: 'ENOENT', message: 'not found' } });
  const r = resolvePwsh7({ env: {}, existsSync: () => false, spawnSync: spawn });
  assert.equal(r.ok, true);
  assert.equal(r.exe, 'pwsh');
  assert.equal(r.source, 'PATH');
  assert.deepEqual(spawn.calls.map((c) => c.exe), ['pwsh']);
});

await test('经典路径存在且版本合格时优先于 PATH', async () => {
  const spawn = fakeSpawn(() => ({ status: 0, stdout: '7.5.1\n', stderr: '' }));
  const r = resolvePwsh7({ env: {}, classicPath: CLASSIC, existsSync: (p) => p === CLASSIC, spawnSync: spawn });
  assert.equal(r.ok, true);
  assert.equal(r.exe, CLASSIC);
  assert.equal(r.source, '经典路径');
  assert.equal(spawn.calls.length, 1);
});

await test('拒绝 PowerShell 5.1 并继续尝试下一个候选', async () => {
  const spawn = fakeSpawn((exe) => exe === 'old-pwsh'
    ? { status: 0, stdout: '5.1.22621.1\n', stderr: '' }
    : { status: 0, stdout: '7.4.0\n', stderr: '' });
  const r = resolvePwsh7({ env: { PWSH_EXE: 'old-pwsh' }, classicPath: '', pathCommand: 'pwsh', existsSync: () => false, spawnSync: spawn });
  assert.equal(r.ok, true);
  assert.equal(r.exe, 'pwsh');
  assert.deepEqual(spawn.calls.map((c) => c.exe), ['old-pwsh', 'pwsh']);
});

await test('全部候选不可用时给出包含尝试清单的缺失诊断', async () => {
  const spawn = fakeSpawn((exe) => exe === 'old-pwsh'
    ? { status: 0, stdout: '5.1.22621.1\n', stderr: '' }
    : { status: 1, stdout: '', stderr: 'bad runtime\n' });
  const r = resolvePwsh7({ env: { PWSH_EXE: 'old-pwsh' }, classicPath: '', pathCommand: 'broken-pwsh', existsSync: () => false, spawnSync: spawn });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'PWSH7_MISSING');
  assert.equal(r.attempts.length, 2);
  assert.match(r.message, /PowerShell 7/);
  assert.match(r.message, /PWSH_EXE=old-pwsh/);
  assert.match(r.message, /不是 PowerShell 7\+/);
  assert.match(r.message, /broken-pwsh/);
  assert.match(r.message, /退出码 1：bad runtime/);
  assert.equal(r.message, pwsh7MissingMessage(r.attempts));
});

await test('探测抛错、spawn 错误和空输出都不会被误判为可用', async () => {
  const throwing = fakeSpawn(() => new Error('EACCES denied'));
  let r = resolvePwsh7({ env: { PWSH_EXE: 'x' }, classicPath: '', pathCommand: 'pwsh', existsSync: () => false, spawnSync: throwing });
  assert.equal(r.ok, false);
  assert.match(r.attempts[0].reason, /EACCES denied/);
  assert.match(r.message, /EACCES denied/);

  const spawnError = fakeSpawn(() => ({ error: { code: 'ENOENT', message: 'spawn pwsh ENOENT' } }));
  r = resolvePwsh7({ env: { PWSH_EXE: 'x' }, classicPath: '', pathCommand: 'pwsh', existsSync: () => false, spawnSync: spawnError });
  assert.equal(r.ok, false);
  assert.match(r.attempts[0].reason, /ENOENT/);
  assert.match(r.attempts[1].reason, /spawn pwsh ENOENT/);

  const emptyVersion = fakeSpawn(() => ({ status: 0, stdout: '\n', stderr: '' }));
  r = resolvePwsh7({ env: { PWSH_EXE: 'x' }, classicPath: '', pathCommand: 'pwsh', existsSync: () => false, spawnSync: emptyVersion });
  assert.equal(r.ok, false);
  assert.match(r.attempts[0].reason, /探测输出：空/);
});

await test('requirePwsh7 成功返回路径，失败抛出带 code 与 attempts 的错误', async () => {
  const okSpawn = fakeSpawn(() => ({ status: 0, stdout: '7.7.0\n', stderr: '' }));
  assert.equal(requirePwsh7({ env: { PWSH_EXE: 'good-pwsh' }, existsSync: () => false, spawnSync: okSpawn }), 'good-pwsh');
  const badSpawn = fakeSpawn(() => ({ status: 1, stdout: '', stderr: 'nope' }));
  assert.throws(
    () => requirePwsh7({ env: { PWSH_EXE: 'bad-pwsh' }, classicPath: '', pathCommand: 'pwsh', existsSync: () => false, spawnSync: badSpawn }),
    (error) => error.code === 'PWSH7_MISSING' && Array.isArray(error.attempts) && error.attempts.length === 2 && /PowerShell 7/.test(error.message),
  );
});

await test('parseProcessCount 只接受非负整数，空值与非数字报错', async () => {
  assert.equal(parseProcessCount(' 3 \n', 'QQ'), 3);
  assert.equal(parseProcessCount('0', 'QQ'), 0);
  assert.throws(() => parseProcessCount('', 'QQ'), /计数探针返回异常/);
  assert.throws(() => parseProcessCount('NaN', 'QQ'), /计数探针返回异常/);
  assert.throws(() => parseProcessCount('1\n2', 'QQ'), /计数探针返回异常/);
  assert.throws(() => parseProcessCount('true', 'QQ'), /计数探针返回异常/);
});

await test('psCount 正常解析计数并调用统一 PowerShell 参数', async () => {
  const calls = [];
  const fakeExec = (exe, args, options) => {
    calls.push({ exe, args, options });
    return '4\n';
  };
  assert.equal(psCount('QQ', false, { exe: 'fake-pwsh', execFileSync: fakeExec }), 4);
  assert.equal(calls[0].exe, 'fake-pwsh');
  assert.deepEqual(calls[0].args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
  assert.ok(calls[0].args[3].startsWith(PS_PRELUDE));
  assert.match(calls[0].args[3], /Get-Process -Name 'QQ' -ErrorAction/);

  assert.equal(psCount('guard\\.mjs', true, { exe: 'fake-pwsh', execFileSync: fakeExec }), 4);
  const regexScript = calls[1].args[3];
  assert.match(regexScript, /Get-CimInstance Win32_Process/);
  assert.match(regexScript, /-notmatch 'Get-CimInstance'/);
  assert.match(regexScript, /guard\\\.mjs/);
});

await test('psCount 执行异常或输出异常直接抛出，绝不返回 0', async () => {
  const boom = () => { throw new Error('exec boom'); };
  assert.throws(() => psCount('QQ', false, { exe: 'fake-pwsh', execFileSync: boom }), /进程计数探针失败（QQ）：exec boom/);
  assert.throws(() => psCount('QQ', false, { exe: 'fake-pwsh', execFileSync: () => '' }), /计数探针返回异常/);
  assert.throws(() => psCount('QQ', false, { exe: 'fake-pwsh', execFileSync: () => 'NaN\n' }), /计数探针返回异常/);
  assert.throws(() => psCount('QQ', false, { exe: 'fake-pwsh', execFileSync: () => '1\n2\n' }), /计数探针返回异常/);
});

await test('serviceReady 的进程探针异常向上抛出，不伪装成未运行', async () => {
  const svc = { key: 'guard', label: '看门狗', probe: 'proc', pattern: 'guard\\.mjs' };
  assert.equal(await serviceReady(svc, { exe: 'fake-pwsh', execFileSync: () => '2\n' }), true);
  assert.equal(await serviceReady(svc, { exe: 'fake-pwsh', execFileSync: () => '0\n' }), false);
  await assert.rejects(
    serviceReady(svc, { exe: 'fake-pwsh', execFileSync: () => { throw new Error('count exploded'); } }),
    /进程计数探针失败.*count exploded/,
  );
});

await test('verifyServiceStart：DSH 需要连续两次就绪，其他进程一次即可', async () => {
  let t = 0;
  const seq = [true, false, true, true];
  let i = 0;
  const r = await verifyServiceStart(
    { key: 'dsh', probe: 'proc', pattern: 'DeepSeek Harness\\.exe', timeoutMs: 10000, slowAfterMs: 5000 },
    { env: {}, probe: async () => seq[i++], now: () => t, wait: async (ms) => { t += ms; } },
  );
  assert.equal(r.start, 'ready');
  assert.equal(r.readyInMs, 4500);
  assert.equal(i, 4);

  let t2 = 0;
  const seq2 = [false, true];
  let j = 0;
  const r2 = await verifyServiceStart(
    { key: 'guard', probe: 'proc', pattern: 'guard\\.mjs', timeoutMs: 10000, slowAfterMs: 5000 },
    { env: {}, probe: async () => seq2[j++], now: () => t2, wait: async (ms) => { t2 += ms; } },
  );
  assert.equal(r2.start, 'ready');
  assert.equal(r2.readyInMs, 1500);
  assert.equal(j, 2);
});

await test('verifyServiceStart：超时失败、慢就绪、TTS 跳过与探针异常', async () => {
  let t = 0;
  const failed = await verifyServiceStart(
    { key: 'guard', probe: 'proc', pattern: 'guard\\.mjs', timeoutMs: 1000 },
    { env: {}, probe: async () => false, now: () => t, wait: async (ms) => { t += ms; } },
  );
  assert.equal(failed.start, 'failed');
  assert.match(failed.detail, /没看到进程/);

  let t2 = 0;
  const slow = await verifyServiceStart(
    { key: 'guard', probe: 'proc', pattern: 'guard\\.mjs', timeoutMs: 10000, slowAfterMs: 1000 },
    { env: {}, probe: async () => { t2 += 2000; return true; }, now: () => t2, wait: async () => {} },
  );
  assert.equal(slow.start, 'slow');
  assert.equal(slow.readyInMs, 2000);

  let ttsProbes = 0;
  const skipped = await verifyServiceStart(
    { key: 'tts', probe: 'port', port: 15080, timeoutMs: 1000 },
    { env: {}, probe: async () => { ttsProbes += 1; return true; }, now: () => 0, wait: async () => {} },
  );
  assert.equal(skipped.start, 'skipped');
  assert.equal(ttsProbes, 0);
  const prewarmed = await verifyServiceStart(
    { key: 'tts', probe: 'proc', pattern: 'api_v2', timeoutMs: 1000 },
    { env: { GSV_PREWARM: '1' }, probe: async () => { ttsProbes += 1; return true; }, now: () => 0, wait: async () => {} },
  );
  assert.equal(prewarmed.start, 'ready');
  assert.equal(ttsProbes, 1);

  await assert.rejects(
    verifyServiceStart(
      { key: 'guard', probe: 'proc', pattern: 'guard\\.mjs', timeoutMs: 1000 },
      { env: {}, probe: async () => { throw new Error('probe exploded'); }, now: () => 0, wait: async () => {} },
    ),
    /probe exploded/,
  );
});

await test('结果分类与端口关闭判定保持原语义', async () => {
  assert.equal(classifyResult([{ severity: 'required', start: 'failed' }]), 'failed');
  assert.equal(classifyResult([{ severity: 'degraded', start: 'failed' }]), 'degraded');
  assert.equal(classifyResult([{ severity: 'required', start: 'slow' }]), 'degraded');
  assert.equal(classifyResult([{ severity: 'info', start: 'slow' }]), 'ok');
  assert.equal(exitCodeFor('ok'), 0);
  assert.equal(exitCodeFor('degraded'), 2);
  assert.equal(exitCodeFor('busy'), 3);
  assert.equal(exitCodeFor('failed'), 1);
  assert.equal(allPortsClosed([{ port: 3000, open: false }, { port: 3001, open: false }]), true);
  assert.equal(allPortsClosed([{ port: 3000, open: true }]), false);
  assert.equal(allPortsClosed([]), false);
});

await test('交付脚本统一引用 pwsh-runtime，无旧硬编码解析与过期回退注释', async () => {
  for (const name of ['start-all.mjs', 'restart-all.mjs', 'ops-worker.mjs']) {
    const text = fs.readFileSync(path.join(HERE, name), 'utf8');
    assert.match(text, /from '\.\/pwsh-runtime\.mjs'/, name + ' 应引用统一模块');
    assert.doesNotMatch(text, /PS_EXE/, name + ' 不应保留旧 PS_EXE');
    assert.doesNotMatch(text, /spawnSync\('pwsh'|run\('pwsh'/, name + ' 不应硬编码 pwsh');
    assert.doesNotMatch(text, /回退 powershell\.exe/i, name + ' 不应保留过期回退注释');
  }
  const startAll = fs.readFileSync(path.join(HERE, 'start-all.mjs'), 'utf8');
  assert.match(startAll, /const psExe=requirePwsh7\(\);/);
  assert.match(startAll, /const invokedDirectly =/, 'start-all 入口必须仅在直接运行时执行');
  assert.ok(startAll.indexOf('const psExe=requirePwsh7();') < startAll.indexOf('requestDesktop(ROOT);'),
    'start-all 应先确认 pwsh 7 可用，再发出桌面请求');
  const worker = fs.readFileSync(path.join(HERE, 'ops-worker.mjs'), 'utf8');
  assert.match(worker, /const exe=requirePwsh7\(\);/);
});

console.log(`\n${passed} 项离线回归全部通过`);
