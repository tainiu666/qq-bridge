// start-lifecycle.mjs 的生产守护并行 / 取消能力验收（v2）。
// 仅使用 Node 内置模块与注入假依赖，不启动服务、不访问真实端口，全部离线合成数据。
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveBridgePort, runStartLifecycle } from './start-lifecycle.mjs';

const FIXTURE_ROOT = 'C:\\qq-bridge-fixture';
const FIXTURE_NODE = 'C:\\Program Files\\nodejs\\node.exe';
const FIXTURE_PS = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
const DEFAULT_ENV = { USERPROFILE: 'C:\\Users\\Fixture', LOCALAPPDATA: 'C:\\LocalAppDataFixture', GSV_PREWARM: '0' };

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  OK   ' + name); }
  catch (error) { failed++; console.log('  FAIL ' + name + ' — ' + (error?.stack ?? error)); }
}
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, label, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (predicate()) return;
    await tick(5);
  }
  throw new Error('等待超时：' + label);
}
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}
function withTimeout(promise, ms = 3000, label = 'runStartLifecycle') {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label + ' 超时未返回')), ms); }),
  ]).finally(() => clearTimeout(timer));
}

function derivePaths(root, config, env) {
  const snowLumaDir = env.SNOWLUMA_HOME || config.snowluma?.homeDir || 'E:\\SnowLuma';
  return {
    qqExe: 'E:\\QQNT\\QQ.exe',
    comfyCtl: 'E:/program/tools/comfy_ctl.py',
    ttsPythonw: 'F:\\tts\\venv\\Scripts\\pythonw.exe',
    snowLumaDir,
    snowLumaNode: path.join(snowLumaDir, 'node.exe'),
    snowLumaIndex: path.join(snowLumaDir, 'index.mjs'),
    pythonw: path.join(env.USERPROFILE || 'C:/Users/TaiNiu', '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'pythonw.exe'),
    loraWatch: path.join(root, 'tools', 'lora_watch.py'),
    refsWatch: path.join(root, 'tools', 'refs_watch.py'),
    dshExe: path.join(env.LOCALAPPDATA || 'C:\\Users\\TaiNiu\\AppData\\Local', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
    guardScript: path.join(root, 'guard.mjs'),
    patchScript: path.join(root, 'scripts', 'patch-snowluma-sdk.mjs'),
  };
}

function makeHarness(options = {}) {
  const root = options.root ?? FIXTURE_ROOT;
  const config = options.config ?? {};
  const env = { ...DEFAULT_ENV, ...(options.env ?? {}) };
  const psExe = FIXTURE_PS;
  const nodeExe = FIXTURE_NODE;
  const bridgePort = resolveBridgePort(config);
  const paths = derivePaths(root, config, env);
  const missing = new Set((options.missing ?? []).map((name) => paths[name] ?? name));
  if (!options.refsWatchPresent) missing.add(paths.refsWatch);
  const counts = { qq: 0, hider: 0, gsv: 0, idle: 0, comfy: 0, lora: 0, refs: 0, dsh: 0, ...(options.counts ?? {}) };
  const events = [];
  const logs = [];
  let spawnPid = 6000;
  let consolePid = 7000;
  const emit = (event) => events.push(event);
  const log = (msg) => { logs.push(msg); emit({ type: 'log', msg }); };
  const pathExists = (target) => {
    const exists = !missing.has(target);
    emit({ type: 'exists', path: target, exists });
    return exists;
  };
  const psKey = (script) => {
    if (script.includes('Get-Process QQ')) return 'qq';
    if (script.includes('hide-console-watch')) return 'hider';
    if (script.includes('api_v2')) return 'gsv';
    if (script.includes('gsv-idle')) return 'idle';
    if (script.includes('comfy_ctl')) return 'comfy';
    if (script.includes('lora_watch')) return 'lora';
    if (script.includes('refs_watch')) return 'refs';
    if (script.includes('DeepSeek Harness.exe')) return 'dsh';
    return 'unknown';
  };
  const labelForSpawn = (cmd, args) => {
    if (cmd === paths.qqExe) return 'QQ.exe';
    if (cmd === 'schtasks.exe' && args.includes('QQBridge-HideConsole')) return 'hide-console-task';
    if (cmd === 'schtasks.exe' && args.includes('QQBridge-TTS')) return 'tts-task';
    if (args[0] === paths.comfyCtl) return 'comfy-ctl';
    if (args[0] === paths.loraWatch) return 'lora-watch';
    if (args[0] === paths.refsWatch) return 'refs-watch';
    if (path.basename(cmd) === 'explorer.exe') return 'DSH';
    return 'unknown';
  };
  const execFileSync = (file, args) => {
    assert.equal(file, psExe, '同步命令应使用注入的 psExe');
    const command = args[3];
    if (command.includes('Start-Process')) {
      let label = 'unknown';
      if (command.includes('guard.mjs')) label = 'guard.mjs';
      else if (command.includes(paths.snowLumaDir)) label = 'SnowLuma';
      emit({ type: 'console', label });
      if (typeof options.consoleFailure === 'function' && options.consoleFailure(label, command)) {
        throw new Error('console exploded');
      }
      return `${consolePid++}\n`;
    }
    const key = psKey(command);
    emit({ type: 'ps', key });
    return `${counts[key] ?? 0}\n`;
  };
  const spawn = (cmd, args) => {
    const label = labelForSpawn(cmd, args);
    emit({ type: 'spawn', label });
    const failure = typeof options.spawnFailure === 'function' ? options.spawnFailure(label, cmd, args) : false;
    if (failure) throw new Error(`${label} spawn failed`);
    if (cmd === paths.qqExe) counts.qq = options.qqAfterSpawn ?? 1;
    const pid = spawnPid++;
    return {
      pid,
      once(event, cb) { if (event === 'spawn') queueMicrotask(() => cb()); },
      unref() { emit({ type: 'unref', cmd, pid }); },
    };
  };
  const spawnSync = () => {
    emit({ type: 'patch' });
    return { status: 0, stdout: '修补了 0 个文件\n', stderr: '' };
  };
  const guardAlreadyRunning = () => {
    emit({ type: 'guard-check' });
    return options.guardRunning ?? false;
  };
  const isOpen = async (port) => {
    emit({ type: 'open-check', port });
    return (options.openPorts ?? []).includes(port);
  };
  const gates = options.gates ?? {};
  const waiters = {};
  for (const key of ['snowLumaWebUi', 'qqAccount', 'bridge', 'comfyUi']) {
    waiters[key] = async () => {
      emit({ type: 'wait-start', key });
      if (gates[key]) await gates[key].promise;
      emit({ type: 'wait-end', key });
      return true;
    };
  }
  const cancelledState = { value: false };
  const sleep = (ms) => {
    emit({ type: 'sleep', ms });
    if (typeof options.onSleep === 'function') options.onSleep(ms);
    return Promise.resolve();
  };
  const deps = {
    root, nodeExe, config, env, psExe, log, pathExists,
    execFileSync, spawnSync, spawn, guardAlreadyRunning, isOpen, waiters, sleep,
  };
  if (options.supervised !== undefined) deps.supervisedDesktop = options.supervised;
  if (options.cancelled === true) deps.cancelled = () => cancelledState.value;
  else if (typeof options.cancelled === 'function') deps.cancelled = options.cancelled;
  if (options.onStage) deps.onStage = options.onStage;
  return { deps, paths, bridgePort, events, logs, counts, cancelledState, gates };
}

const of = (h, type) => h.events.filter((e) => e.type === type);
const labelsOf = (h, type) => of(h, type).map((e) => e.label);
const indexOfEvent = (h, type, key, value) => h.events.findIndex((e) => e.type === type && (key === undefined || e[key] === value));

console.log('\n## 生产守护模式：守护优先，与慢 QQ 登录等待并行');
await test('supervised：5099 与 QQ 账号等待被挂起时守护与各服务已拉起', async () => {
  const snowGate = deferred();
  const accountGate = deferred();
  const h = makeHarness({ supervised: true, gates: { snowLumaWebUi: snowGate, qqAccount: accountGate } });
  const running = runStartLifecycle(h.deps);
  await waitFor(() => of(h, 'wait-start').some((e) => e.key === 'snowLumaWebUi'), '等待 SnowLuma WebUI 等待开始');
  await waitFor(() => labelsOf(h, 'console').includes('guard.mjs'), '守护启动');
  assert.deepEqual([...labelsOf(h, 'console')].sort(), ['SnowLuma', 'guard.mjs'].sort(), 'SnowLuma 与守护控制台均已拉起');
  assert.ok(labelsOf(h, 'spawn').includes('comfy-ctl'));
  assert.ok(labelsOf(h, 'spawn').includes('lora-watch'));
  const ended = of(h, 'wait-end').map((e) => e.key);
  assert.equal(ended.includes('snowLumaWebUi') || ended.includes('qqAccount'), false, 'QQ 登录等待尚未完成时不应阻塞守护');
  assert.equal(h.events.some((e) => e.type === 'wait-start' && e.key === 'bridge'), true, '最终等待已开始');
  snowGate.resolve();
  await waitFor(() => of(h, 'wait-start').some((e) => e.key === 'qqAccount'), '等待 QQ 账号端口等待开始');
  assert.equal(of(h, 'wait-end').some((e) => e.key === 'qqAccount'), false, 'QQ 账号等待被慢 QQ 挂起');
  accountGate.resolve();
  const result = await withTimeout(running);
  assert.equal(result.cancelled, false);
  assert.equal(result.stages.guard.status, 'started');
  assert.equal(result.stages.snowLuma.status, 'started');
  assert.equal(result.stages.snowLuma.webUiReady, true);
  assert.equal(result.stages.snowLuma.accountReady, true);
  assert.equal(result.stages.dsh.status, 'supervised');
  assert.equal(result.stages.ready.status, 'ready');
  assert.deepEqual(result.ready, { snowLumaWebUi: true, qqAccount: true, bridge: true, comfyUi: true });
});
await test('supervised：守护控制台事件早于 QQ 账号等待结束事件', async () => {
  const gate = deferred();
  const h = makeHarness({ supervised: true, gates: { qqAccount: gate } });
  const running = runStartLifecycle(h.deps);
  await waitFor(() => of(h, 'wait-start').some((e) => e.key === 'qqAccount'), 'QQ 账号等待开始');
  await waitFor(() => labelsOf(h, 'console').includes('guard.mjs'), '守护启动');
  assert.equal(of(h, 'wait-end').some((e) => e.key === 'qqAccount'), false);
  gate.resolve();
  const result = await withTimeout(running);
  const guardAt = indexOfEvent(h, 'console', 'label', 'guard.mjs');
  const accountEndAt = indexOfEvent(h, 'wait-end', 'key', 'qqAccount');
  assert.ok(guardAt >= 0 && accountEndAt >= 0 && guardAt < accountEndAt, `守护(${guardAt}) 应早于 QQ 账号就绪(${accountEndAt})`);
  assert.equal(result.stages.ready.status, 'ready');
});

console.log('\n## 非生产入口：原顺序接口保持');
await test('非 supervised：保持原顺序，QQ/账号等待完成后才启动守护', async () => {
  const h = makeHarness({});
  const result = await withTimeout(runStartLifecycle(h.deps));
  assert.equal(result.cancelled, false);
  const guardAt = indexOfEvent(h, 'console', 'label', 'guard.mjs');
  const accountEndAt = indexOfEvent(h, 'wait-end', 'key', 'qqAccount');
  assert.ok(guardAt > accountEndAt, '原顺序中守护在 QQ 账号等待之后');
  assert.equal(result.stages.qq.status, 'started');
  assert.equal(result.stages.ready.status, 'ready');
  assert.equal(result.stages.dsh.status, 'started');
  assert.equal(Object.values(result.stages).some((s) => s?.status === 'cancelled'), false);
});
await test('非 supervised：无 cancelled/onStage 时行为与新增前一致（全就绪、全阶段有结果）', async () => {
  const h = makeHarness({ config: { consolePort: '4321' } });
  const result = await withTimeout(runStartLifecycle(h.deps));
  assert.equal(result.bridgePort, 4321);
  assert.deepEqual(Object.keys(result.stages), ['qq', 'snowLuma', 'hideConsole', 'gsv', 'snowLumaSdkPatch', 'guard', 'gsvIdle', 'comfyCtl', 'loraWatch', 'refsWatch', 'dsh', 'ready']);
  assert.equal(labelsOf(h, 'console').join(','), 'SnowLuma,guard.mjs');
  assert.deepEqual(result.ready, { snowLumaWebUi: true, qqAccount: true, bridge: true, comfyUi: true });
});

console.log('\n## 取消：同步布尔判定，所有阶段停止拉新服务');
await test('开始前已取消：不拉起任何服务、不执行任何探测，返回 cancelled:true', async () => {
  const h = makeHarness({ cancelled: () => true });
  const result = await withTimeout(runStartLifecycle(h.deps));
  assert.equal(result.cancelled, true);
  assert.equal(of(h, 'spawn').length, 0);
  assert.equal(of(h, 'console').length, 0);
  assert.equal(of(h, 'patch').length, 0);
  assert.equal(of(h, 'ps').length, 0);
  for (const [key, stage] of Object.entries(result.stages)) {
    assert.equal(stage?.status, 'cancelled', `${key} 应为 cancelled`);
  }
  assert.equal(result.ready.bridge, false);
  assert.equal(result.ready.comfyUi, false);
});
await test('非 supervised：QQ 轮询途中取消后，不再拉起后续守护/服务', async () => {
  const h = makeHarness({ cancelled: true, qqAfterSpawn: 0, onSleep: () => { h.cancelledState.value = true; } });
  const result = await withTimeout(runStartLifecycle(h.deps));
  assert.equal(result.cancelled, true);
  assert.deepEqual(labelsOf(h, 'spawn'), ['QQ.exe']);
  assert.equal(of(h, 'console').length, 0, '守护不应在取消后拉起');
  assert.equal(of(h, 'patch').length, 0);
  assert.equal(result.stages.qq.status, 'cancelled');
  for (const key of ['snowLuma', 'hideConsole', 'gsv', 'snowLumaSdkPatch', 'guard', 'gsvIdle', 'comfyCtl', 'loraWatch', 'refsWatch', 'dsh', 'ready']) {
    assert.equal(result.stages[key]?.status, 'cancelled', `${key} 应为 cancelled`);
  }
  assert.equal(result.ready.snowLumaWebUi, null);
  assert.equal(result.ready.qqAccount, null);
});
await test('supervised：等待桥接/ComfyUI 期间取消，立即返回且不触发后续拉起', async () => {
  const bridgeGate = deferred();
  const comfyGate = deferred();
  const h = makeHarness({ supervised: true, cancelled: true, gates: { bridge: bridgeGate, comfyUi: comfyGate } });
  const running = runStartLifecycle(h.deps);
  await waitFor(() => of(h, 'wait-start').some((e) => e.key === 'bridge') && of(h, 'wait-start').some((e) => e.key === 'comfyUi'), '最终等待开始');
  const spawnsBefore = of(h, 'spawn').length;
  const consolesBefore = of(h, 'console').length;
  h.cancelledState.value = true;
  const result = await withTimeout(running);
  assert.equal(result.cancelled, true);
  assert.equal(result.stages.ready.status, 'cancelled');
  assert.equal(result.ready.bridge, false);
  assert.equal(result.ready.comfyUi, false);
  assert.equal(of(h, 'spawn').length, spawnsBefore, '取消后不得再 spawn');
  assert.equal(of(h, 'console').length, consolesBefore, '取消后不得再拉控制台进程');
  assert.equal(result.stages.guard.status, 'started');
});
await test('supervised：QQ 账号慢等待途中取消，SnowLuma 阶段标记 cancelled 且返回 cancelled:true', async () => {
  const accountGate = deferred();
  const h = makeHarness({ supervised: true, cancelled: true, gates: { qqAccount: accountGate } });
  const running = runStartLifecycle(h.deps);
  await waitFor(() => of(h, 'wait-start').some((e) => e.key === 'qqAccount'), '账号等待开始');
  h.cancelledState.value = true;
  const result = await withTimeout(running, 2000, '取消后在等账号期间返回');
  assert.equal(result.cancelled, true);
  assert.equal(result.stages.snowLuma.status, 'cancelled');
  assert.equal(result.stages.ready.status, 'cancelled');
  assert.equal(result.ready.snowLumaWebUi, true);
  assert.equal(result.ready.qqAccount, null);
  accountGate.resolve();
});
await test('cancelled() 返回值按同步布尔严格判定：非 true 与抛错均视为未取消', async () => {
  const truthy = makeHarness({ cancelled: () => 'yes' });
  const r1 = await withTimeout(runStartLifecycle(truthy.deps));
  assert.equal(r1.cancelled, false);
  assert.equal(r1.stages.ready.status, 'ready');
  const throwing = makeHarness({ cancelled: () => { throw new Error('cancel probe failed'); } });
  const r2 = await withTimeout(runStartLifecycle(throwing.deps));
  assert.equal(r2.cancelled, false);
  assert.equal(r2.stages.ready.status, 'ready');
});

console.log('\n## onStage 回调');
await test('onStage 收到每阶段的 running 与终态，且回调异常不影响启动', async () => {
  const calls = [];
  const h = makeHarness({
    supervised: true,
    onStage: (name, status) => {
      calls.push([name, status]);
      if (calls.length === 1) throw new Error('observer exploded');
    },
  });
  const result = await withTimeout(runStartLifecycle(h.deps));
  assert.equal(result.stages.ready.status, 'ready');
  const names = new Set(calls.map(([name]) => name));
  for (const key of Object.keys(result.stages)) assert.ok(names.has(key), `缺少阶段回调 ${key}`);
  for (const [name] of calls) assert.equal(calls.filter(([n]) => n === name).length, 2, `${name} 应恰好 running + 终态两次回调`);
  const readyCall = calls.filter(([name]) => name === 'ready').map(([, status]) => status);
  assert.deepEqual(readyCall, ['running', 'ready']);
  const guardCall = calls.filter(([name]) => name === 'guard').map(([, status]) => status);
  assert.deepEqual(guardCall, ['running', 'started']);
});
await test('onStage 在取消时收到 cancelled 终态', async () => {
  const calls = [];
  const h = makeHarness({ cancelled: () => true, onStage: (name, status) => calls.push([name, status]) });
  await withTimeout(runStartLifecycle(h.deps));
  const names = calls.map(([name]) => name);
  assert.deepEqual([...new Set(names)], ['qq', 'snowLuma', 'hideConsole', 'gsv', 'snowLumaSdkPatch', 'guard', 'gsvIdle', 'comfyCtl', 'loraWatch', 'refsWatch', 'dsh', 'ready']);
  assert.equal(calls.length, names.length, '开始前已取消的阶段只收到一次 cancelled 回调，不进入 running');
  for (const [name, status] of calls) {
    assert.equal(status, 'cancelled', `${name} 终态应为 cancelled`);
  }
});

console.log(`\n结果：通过 ${passed} 项，失败 ${failed} 项`);
process.exitCode = failed ? 1 : 0;
