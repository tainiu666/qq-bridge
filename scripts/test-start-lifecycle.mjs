// start-lifecycle.mjs 的离线单测：只用 Node 内置模块与注入假依赖。
// 不导入/不执行 start-all.mjs，不启动服务，不访问端口，不写临时文件。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  START_PORTS, START_WAITS, DEFAULT_BRIDGE_PORT, PS_PRELUDE,
  resolveBridgePort, waitForPort, runStartLifecycle,
} from './start-lifecycle.mjs';

const SELF = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SELF), '..');
const FIXTURE_ROOT = 'C:\\qq-bridge-fixture';
const FIXTURE_NODE = 'C:\\Program Files\\nodejs\\node.exe';
const FIXTURE_PS = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
const DEFAULT_ENV = {
  USERPROFILE: 'C:\\Users\\Fixture',
  LOCALAPPDATA: 'C:\\LocalAppDataFixture',
  GSV_PREWARM: '0',
};

let passed = 0;
let failed = 0;
function section(title) { console.log('\n## ' + title); }
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  OK   ' + name);
  } catch (error) {
    failed++;
    console.log('  FAIL ' + name + ' — ' + (error?.stack ?? error));
  }
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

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

function expectedConsoleScript(exe, args, cwd) {
  const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const argList = `@(${args.map((arg) => q(`"${arg}"`)).join(', ')})`;
  return `$p = Start-Process -FilePath ${q(exe)} -ArgumentList ${argList} -WorkingDirectory ${q(cwd)} -WindowStyle Hidden -PassThru; $p.Id`;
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
  // 默认假根目录没有 refs_watch.py（旧用例走“不存在跳过”分支）；需要时显式传 refsWatchPresent: true。
  if (!options.refsWatchPresent) missing.add(paths.refsWatch);
  const counts = { qq: 0, hider: 0, gsv: 0, idle: 0, comfy: 0, lora: 0, refs: 0, dsh: 0, ...(options.counts ?? {}) };
  const openPorts = new Set(options.openPorts ?? []);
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
  const execFileSync = (file, args, opts) => {
    assert.equal(file, psExe, '同步命令应使用注入的 psExe');
    const command = args[3];
    if (command.includes('Start-Process')) {
      let label = 'unknown';
      if (command.includes('guard.mjs')) label = 'guard.mjs';
      else if (command.includes(paths.snowLumaDir)) label = 'SnowLuma';
      emit({ type: 'console', label, file, args, opts });
      if (typeof options.consoleFailure === 'function' && options.consoleFailure(label, command)) {
        throw new Error(options.consoleFailureMessage ?? 'console exploded');
      }
      return `${consolePid++}\n`;
    }
    const key = psKey(command);
    emit({ type: 'ps', key, file, args, opts, script: command });
    if (typeof options.psFailure === 'function' && options.psFailure(key)) throw new Error('ps failed');
    return `${counts[key] ?? 0}\n`;
  };
  const spawn = (cmd, args, opts) => {
    const label = labelForSpawn(cmd, args);
    emit({ type: 'spawn', label, cmd, args, opts });
    const failure = typeof options.spawnFailure === 'function' ? options.spawnFailure(label, cmd, args) : false;
    if (failure) throw new Error(typeof failure === 'string' ? failure : `${label} spawn failed`);
    if (cmd === paths.qqExe) counts.qq = options.qqAfterSpawn ?? 1;
    const pid = spawnPid++;
    const asyncFailure = typeof options.spawnError === 'function' ? options.spawnError(label, cmd, args) : false;
    const child = {
      pid,
      once(event, cb) {
        if (event === 'spawn' && !asyncFailure) queueMicrotask(() => cb());
        if (event === 'error' && asyncFailure) {
          const error = new Error(typeof asyncFailure === 'string' ? asyncFailure : `${label} async spawn failed`);
          queueMicrotask(() => cb(error));
        }
      },
      unref() { emit({ type: 'unref', cmd, pid }); },
    };
    return child;
  };
  const spawnSync = (file, args, opts) => {
    emit({ type: 'patch', file, args, opts });
    if (options.patchThrows) throw new Error(typeof options.patchThrows === 'string' ? options.patchThrows : 'patch exploded');
    if (options.patchResult !== undefined) return typeof options.patchResult === 'function' ? options.patchResult() : options.patchResult;
    return { status: 0, stdout: '修补了 0 个文件\n', stderr: '' };
  };
  const guardAlreadyRunning = () => {
    emit({ type: 'guard-check' });
    if (options.guardThrows) throw new Error(typeof options.guardThrows === 'string' ? options.guardThrows : 'guard check exploded');
    return options.guardRunning ?? false;
  };
  const isOpen = async (port) => {
    emit({ type: 'open-check', port });
    if (typeof options.isOpen === 'function') return options.isOpen(port);
    return openPorts.has(port);
  };
  const waiterResults = options.waiterResults ?? {};
  const waiterThrows = new Set(options.waiterThrows ?? []);
  const waitGates = options.waitGates ?? {};
  const waiters = {};
  for (const key of ['snowLumaWebUi', 'qqAccount', 'bridge', 'comfyUi']) {
    waiters[key] = async () => {
      emit({ type: 'wait-start', key });
      try {
        if (waitGates[key]) await waitGates[key];
        if (waiterThrows.has(key)) throw new Error(`${key} waiter failed`);
        const value = Object.prototype.hasOwnProperty.call(waiterResults, key) ? waiterResults[key] : true;
        emit({ type: 'wait-end', key, value: Boolean(value) });
        return value;
      } catch (error) {
        emit({ type: 'wait-error', key });
        throw error;
      }
    };
  }
  const sleep = (ms) => { emit({ type: 'sleep', ms }); return Promise.resolve(); };
  const deps = {
    root, nodeExe, config, env, psExe, log, pathExists,
    execFileSync, spawnSync, spawn, guardAlreadyRunning, isOpen, waiters, sleep,
  };
  return { deps, paths, bridgePort, events, logs, counts, missing, openPorts, waiters };
}

function actionList(events) {
  return events.flatMap((event) => {
    if (event.type === 'ps') return [`ps:${event.key}`];
    if (event.type === 'spawn') return [`spawn:${event.label}`];
    if (event.type === 'console') return [`console:${event.label}`];
    if (event.type === 'patch') return ['patch'];
    if (event.type === 'guard-check') return ['guard-check'];
    if (event.type === 'open-check') return [`open:${event.port}`];
    if (event.type === 'wait-start') return [`wait:${event.key}`];
    return [];
  });
}
const eventsOf = (h, type) => h.events.filter((event) => event.type === type);

section('纯工具：端口配置、超时与等待轮询');
await test('resolveBridgePort 保留 consolePort 规则与 3100 回退', () => {
  assert.equal(resolveBridgePort({ consolePort: '4321' }), 4321);
  assert.equal(resolveBridgePort({ consolePort: 6000 }), 6000);
  assert.equal(resolveBridgePort({ consolePort: 0 }), 3100);
  assert.equal(resolveBridgePort({ consolePort: 65536 }), 3100);
  assert.equal(resolveBridgePort({ consolePort: 3.5 }), 3100);
  assert.equal(resolveBridgePort({ consolePort: '' }), 3100);
  assert.equal(resolveBridgePort({}), 3100);
  assert.equal(resolveBridgePort(null), 3100);
});
await test('START_PORTS / START_WAITS 保留原入口端口与超时', () => {
  assert.equal(DEFAULT_BRIDGE_PORT, 3100);
  assert.equal(START_PORTS.qqAccount, 3000);
  assert.equal(START_PORTS.snowLumaWebUi, 5099);
  assert.equal(START_PORTS.gsv, 15080);
  assert.equal(START_PORTS.comfyUi, 8188);
  assert.deepEqual(START_WAITS, {
    qqSpawnChecks: 30,
    qqSpawnStepMs: 1000,
    snowLumaWebUi: { timeoutMs: 30000, stepMs: 800 },
    qqAccount: { timeoutMs: 180000, stepMs: 1500 },
    bridge: { timeoutMs: 35000, stepMs: 800 },
    comfyUi: { timeoutMs: 120000, stepMs: 2000 },
  });
});
await test('waitForPort：首次即就绪时不再 sleep', async () => {
  const calls = [];
  let sleeps = 0;
  const ready = await waitForPort({
    port: 5099, timeoutMs: 30000, intervalMs: 800, now: () => 0,
    isOpen: async (port) => { calls.push(port); return true; },
    sleep: async () => { sleeps++; },
  });
  assert.equal(ready, true);
  assert.deepEqual(calls, [5099]);
  assert.equal(sleeps, 0);
});
await test('waitForPort：轮询到端口就绪即返回', async () => {
  let clock = 0;
  const seenAt = [];
  const sleeps = [];
  const opens = [false, false, true];
  const ready = await waitForPort({
    port: 3000, timeoutMs: 250, intervalMs: 100, now: () => clock,
    isOpen: async (port) => { seenAt.push([port, clock]); return opens.shift(); },
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
  });
  assert.equal(ready, true);
  assert.deepEqual(seenAt, [[3000, 0], [3000, 100], [3000, 200]]);
  assert.deepEqual(sleeps, [100, 100]);
});
await test('waitForPort：到截止时间返回超时（保留最后一次轮询后的 sleep 语义）', async () => {
  let clock = 0;
  let calls = 0;
  const sleeps = [];
  const ready = await waitForPort({
    port: 3000, timeoutMs: 250, intervalMs: 100, now: () => clock,
    isOpen: async () => { calls++; return false; },
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
  });
  assert.equal(ready, false);
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [100, 100, 100]);
});
await test('waitForPort：端口探测抛错按未就绪处理', async () => {
  let clock = 0;
  let calls = 0;
  const ready = await waitForPort({
    port: 15080, timeoutMs: 50, intervalMs: 100, now: () => clock,
    isOpen: async () => { calls++; throw new Error('socket failed'); },
    sleep: async (ms) => { clock += ms; },
  });
  assert.equal(ready, false);
  assert.equal(calls, 1);
});
section('冷启动：顺序、参数与日志语义');
await test('所有服务按原顺序拉起，命令参数与日志保持', async () => {
  const h = makeHarness({ config: { consolePort: '4321' } });
  const result = await runStartLifecycle(h.deps);
  assert.equal(result.bridgePort, 4321);
  assert.deepEqual(actionList(h.events), [
    'ps:qq', 'spawn:QQ.exe', 'ps:qq',
    'open:5099', 'console:SnowLuma', 'wait:snowLumaWebUi', 'wait:qqAccount',
    'ps:hider', 'spawn:hide-console-task',
    'ps:gsv', 'open:15080',
    'patch', 'guard-check', 'console:guard.mjs',
    'ps:idle',
    'ps:comfy', 'spawn:comfy-ctl',
    'ps:lora', 'spawn:lora-watch',
    'ps:dsh', 'spawn:DSH',
    'wait:bridge', 'wait:comfyUi',
  ]);
  assert.deepEqual(h.logs, [
    '等 QQ 起来（auto-login 一般 5~20 秒）…',
    '启动 QQ.exe pid=6000',
    '启动 SnowLuma pid=7000（窗口已隐藏）',
    'SnowLuma WebUI 就绪（5099）',
    'QQ 账号已挂上（3000 已监听）',
    '启动 hide-console-task pid=6001',
    'GPT-SoVITS 不预启动：按需唤醒（首次合成冷启动 6~17 秒），省 2GB 显存',
    'snowluma SDK 补丁就绪（修补了 0 个文件）',
    '启动 guard.mjs pid=7001（窗口已隐藏）',
    '未发现 gsv-idle，TTS 回收由桥接内置计时器负责（默认 2 分钟）',
    '启动 comfy-ctl pid=6002',
    '启动 lora-watch pid=6003',
    '参考索引监听：tools/refs_watch.py 不存在，跳过',
    'DSH 已请求启动，尚未确认就绪',
    '启动 DSH pid=6004',
    '桥接控制台已监听（4321）',
    'ComfyUI 就绪（8188）',
    '启动流程结束',
  ]);

  const spawns = eventsOf(h, 'spawn');
  assert.deepEqual(spawns.map((e) => e.label), ['QQ.exe', 'hide-console-task', 'comfy-ctl', 'lora-watch', 'DSH']);
  assert.equal(eventsOf(h, 'unref').length, 5, '每个后台子进程都要 unref');
  assert.deepEqual(spawns[0].args, []);
  assert.equal(spawns[0].cmd, h.paths.qqExe);
  assert.deepEqual(spawns[0].opts, { cwd: path.dirname(h.paths.qqExe), windowsHide: true, stdio: 'ignore', detached: process.platform !== 'win32' });
  assert.equal(spawns[1].cmd, 'schtasks.exe');
  assert.deepEqual(spawns[1].args, ['/run', '/tn', 'QQBridge-HideConsole']);
  assert.deepEqual(spawns[1].opts, { cwd: FIXTURE_ROOT, windowsHide: true, stdio: 'ignore', detached: process.platform !== 'win32' });
  assert.equal(spawns[2].cmd, h.paths.pythonw);
  assert.deepEqual(spawns[2].args, [h.paths.comfyCtl, 'daemon', '--idle', '300', '--floor', '2500']);
  assert.deepEqual(spawns[2].opts, { cwd: FIXTURE_ROOT, windowsHide: true, stdio: 'ignore', detached: process.platform !== 'win32' });
  assert.equal(spawns[3].cmd, h.paths.ttsPythonw);
  assert.deepEqual(spawns[3].args, [h.paths.loraWatch]);
  assert.deepEqual(spawns[3].opts, { cwd: FIXTURE_ROOT, windowsHide: true, stdio: 'ignore', detached: process.platform !== 'win32' });
  assert.equal(path.basename(spawns[4].cmd), 'explorer.exe');
  assert.deepEqual(spawns[4].args, ['shell:AppsFolder\\com.deepseek.dsh']);
  assert.deepEqual(spawns[4].opts, { cwd: path.dirname(spawns[4].cmd), windowsHide: true, stdio: 'ignore', detached: process.platform !== 'win32' });

  const consoles = eventsOf(h, 'console');
  assert.deepEqual(consoles.map((e) => e.label), ['SnowLuma', 'guard.mjs']);
  const consoleOpts = { encoding: 'utf8', timeout: 20000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] };
  for (const event of consoles) {
    assert.equal(event.file, h.deps.psExe);
    assert.deepEqual(event.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
    assert.deepEqual(event.opts, consoleOpts);
  }
  assert.equal(consoles[0].args[3], PS_PRELUDE + expectedConsoleScript(h.paths.snowLumaNode, [h.paths.snowLumaIndex], h.paths.snowLumaDir));
  assert.equal(consoles[1].args[3], PS_PRELUDE + expectedConsoleScript(FIXTURE_NODE, [h.paths.guardScript], FIXTURE_ROOT));

  const patch = eventsOf(h, 'patch');
  assert.equal(patch.length, 1);
  assert.equal(patch[0].file, FIXTURE_NODE);
  assert.deepEqual(patch[0].args, [h.paths.patchScript]);
  assert.deepEqual(patch[0].opts, { cwd: FIXTURE_ROOT, encoding: 'utf8', timeout: 30000, windowsHide: true });

  const psEvents = eventsOf(h, 'ps');
  assert.deepEqual(psEvents.map((e) => e.key), ['qq', 'qq', 'hider', 'gsv', 'idle', 'comfy', 'lora', 'dsh']);
  const psOpts = { encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] };
  for (const event of psEvents) {
    assert.equal(event.file, h.deps.psExe);
    assert.deepEqual(event.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
    assert.deepEqual(event.opts, psOpts);
    assert.ok(event.args[3].startsWith(PS_PRELUDE));
  }
  assert.equal(psEvents[0].args[3], PS_PRELUDE + '(Get-Process QQ -ErrorAction SilentlyContinue | Measure-Object).Count');

  assert.equal(result.stages.qq.status, 'started');
  assert.equal(result.stages.qq.confirmed, true);
  assert.equal(result.stages.snowLuma.status, 'started');
  assert.equal(result.stages.hideConsole.status, 'started');
  assert.equal(result.stages.gsv.status, 'disabled');
  assert.equal(result.stages.snowLumaSdkPatch.status, 'ready');
  assert.equal(result.stages.guard.status, 'started');
  assert.equal(result.stages.gsvIdle.status, 'absent');
  assert.equal(result.stages.comfyCtl.status, 'started');
  assert.equal(result.stages.loraWatch.status, 'started');
  assert.equal(result.stages.dsh.status, 'started');
  assert.equal(result.stages.ready.status, 'ready');
  assert.deepEqual(result.ready, { snowLumaWebUi: true, qqAccount: true, bridge: true, comfyUi: true });
});

section('幂等：已运行服务全部跳过');
await test('全部已运行时不拉起任何服务，但仍做补丁与最终就绪确认', async () => {
  const h = makeHarness({
    counts: { qq: 2, hider: 1, gsv: 1, idle: 1, comfy: 2, lora: 3, dsh: 4 },
    openPorts: [5099, 15080],
    guardRunning: true,
  });
  const result = await runStartLifecycle(h.deps);
  assert.deepEqual(actionList(h.events), [
    'ps:qq', 'open:5099', 'ps:hider', 'ps:gsv', 'open:15080',
    'patch', 'guard-check', 'ps:idle', 'ps:comfy', 'ps:lora', 'ps:dsh',
    'wait:bridge', 'wait:comfyUi',
  ]);
  assert.deepEqual(h.logs, [
    'QQ 已在运行（2 个进程），跳过',
    '5099 已监听，SnowLuma 跳过（已有实例）',
    'hide-console 已在跑（1 个），不重复起',
    '15080 已监听，GPT-SoVITS 跳过',
    'snowluma SDK 补丁就绪（修补了 0 个文件）',
    '本项目守护已运行',
    'GSV 空闲管家已在跑（1 个）',
    'ComfyUI 软管家已在跑（2 个）',
    'LoRA 常驻建表已在跑（3 个）',
    '参考索引监听：tools/refs_watch.py 不存在，跳过',
    'DSH 已在运行（4 个进程），跳过',
    '桥接控制台已监听（3100）',
    'ComfyUI 就绪（8188）',
    '启动流程结束',
  ]);
  assert.equal(eventsOf(h, 'spawn').length, 0, '已运行不重复 spawn');
  assert.equal(eventsOf(h, 'console').length, 0, '已运行不重复拉控制台进程');
  assert.equal(eventsOf(h, 'sleep').length, 0);
  assert.equal(eventsOf(h, 'patch').length, 1, 'SDK 补丁仍幂等执行');
  assert.deepEqual(eventsOf(h, 'wait-start').map((e) => e.key), ['bridge', 'comfyUi']);
  assert.equal(result.stages.qq.status, 'skipped');
  assert.equal(result.stages.snowLuma.status, 'skipped');
  assert.equal(result.stages.hideConsole.status, 'skipped');
  assert.equal(result.stages.gsv.status, 'skipped');
  assert.equal(result.stages.guard.status, 'skipped');
  assert.equal(result.stages.comfyCtl.status, 'skipped');
  assert.equal(result.stages.loraWatch.status, 'skipped');
  assert.equal(result.stages.dsh.status, 'skipped');
  assert.deepEqual(result.ready, { snowLumaWebUi: true, qqAccount: null, bridge: true, comfyUi: true });
});

section('缺失处理：部分服务不存在仍继续后续编排');
await test('部分服务缺失：记录日志、继续可用服务与最终等待', async () => {
  const h = makeHarness({
    config: { consolePort: 3101, snowluma: { homeDir: 'D:\\ConfigSnow' } },
    env: { SNOWLUMA_HOME: 'E:\\EnvSnow', GSV_PREWARM: '1' },
    missing: ['qqExe', 'comfyCtl', 'loraWatch', 'dshExe'],
  });
  const result = await runStartLifecycle(h.deps);
  assert.equal(h.paths.snowLumaDir, 'E:\\EnvSnow', 'SNOWLUMA_HOME 优先于 config.snowluma.homeDir');
  assert.deepEqual(actionList(h.events), [
    'ps:qq', 'open:5099', 'console:SnowLuma', 'wait:snowLumaWebUi', 'wait:qqAccount',
    'ps:hider', 'spawn:hide-console-task', 'ps:gsv', 'open:15080', 'spawn:tts-task',
    'patch', 'guard-check', 'console:guard.mjs', 'ps:idle', 'ps:lora', 'ps:dsh',
    'wait:bridge', 'wait:comfyUi',
  ]);
  assert.deepEqual(h.logs, [
    '没找到 E:\\QQNT\\QQ.exe，QQ 起不来（SnowLuma 也就挂不上）',
    '启动 SnowLuma pid=7000（窗口已隐藏）',
    'SnowLuma WebUI 就绪（5099）',
    'QQ 账号已挂上（3000 已监听）',
    '启动 hide-console-task pid=6000',
    '已触发计划任务 QQBridge-TTS（GSV_PREWARM=1 预启动；模型加载 30~60 秒）',
    '启动 tts-task pid=6001',
    'snowluma SDK 补丁就绪（修补了 0 个文件）',
    '启动 guard.mjs pid=7001（窗口已隐藏）',
    '未发现 gsv-idle，TTS 回收由桥接内置计时器负责（默认 2 分钟）',
    'ComfyUI 软管家：comfy_ctl.py 或 pythonw 不存在，跳过',
    'LoRA 常驻建表：tools/lora_watch.py 不存在，跳过',
    '参考索引监听：tools/refs_watch.py 不存在，跳过',
    `没找到 ${h.paths.dshExe}，DSH 起不来`,
    '桥接控制台已监听（3101）',
    'ComfyUI 就绪（8188）',
    '启动流程结束',
  ]);
  assert.deepEqual(eventsOf(h, 'spawn').map((e) => e.label), ['hide-console-task', 'tts-task']);
  assert.deepEqual(eventsOf(h, 'console').map((e) => e.label), ['SnowLuma', 'guard.mjs']);
  const tts = eventsOf(h, 'spawn').find((e) => e.label === 'tts-task');
  assert.equal(tts.cmd, 'schtasks.exe');
  assert.deepEqual(tts.args, ['/run', '/tn', 'QQBridge-TTS']);
  const snow = eventsOf(h, 'console')[0];
  assert.ok(snow.args[3].includes(expectedConsoleScript(h.paths.snowLumaNode, [h.paths.snowLumaIndex], h.paths.snowLumaDir)));
  assert.equal(h.paths.snowLumaNode, path.join('E:\\EnvSnow', 'node.exe'));
  assert.equal(result.stages.qq.status, 'missing');
  assert.equal(result.stages.snowLuma.status, 'started');
  assert.equal(result.stages.gsv.status, 'started');
  assert.equal(result.stages.comfyCtl.status, 'missing');
  assert.equal(result.stages.loraWatch.status, 'missing');
  assert.equal(result.stages.dsh.status, 'missing');
  assert.deepEqual(result.ready, { snowLumaWebUi: true, qqAccount: true, bridge: true, comfyUi: true });
});
await test('SnowLuma 路径回退到 config.snowluma.homeDir，缺失时记录真实路径', async () => {
  const h = makeHarness({ config: { snowluma: { homeDir: 'D:\\ConfigSnow' } }, missing: ['snowLumaNode'] });
  const result = await runStartLifecycle(h.deps);
  assert.equal(h.paths.snowLumaDir, 'D:\\ConfigSnow');
  assert.equal(h.paths.snowLumaNode, path.join('D:\\ConfigSnow', 'node.exe'));
  assert.ok(h.logs.includes(`没找到 ${h.paths.snowLumaNode}，SnowLuma 起不来`));
  assert.equal(result.stages.snowLuma.status, 'missing');
  assert.equal(eventsOf(h, 'console').some((e) => e.label === 'SnowLuma'), false);
  assert.equal(eventsOf(h, 'wait-start').some((e) => e.key === 'snowLumaWebUi' || e.key === 'qqAccount'), false);
  assert.ok(h.logs.includes('启动流程结束'));
});
await test('GPT-SoVITS 端口未起但进程已在：标记加载中，不重复拉起', async () => {
  const h = makeHarness({
    env: { GSV_PREWARM: '1' },
    counts: { qq: 1, hider: 1, gsv: 2, idle: 1, comfy: 1, lora: 1, dsh: 1 },
    openPorts: [5099],
    guardRunning: true,
  });
  const result = await runStartLifecycle(h.deps);
  assert.ok(h.logs.includes('api_v2 已在跑（2 个）但 15080 还没起来，可能在加载模型，不重复起'));
  assert.equal(eventsOf(h, 'spawn').length, 0);
  assert.equal(result.stages.gsv.status, 'skipped');
  assert.equal(result.stages.gsv.reason, 'loading');
  assert.equal(result.ready.bridge, true);
  assert.ok(h.logs.includes('启动流程结束'));
});

section('参考索引监听 refs_watch：独立常驻、防重复与缺失跳过');
await test('refs_watch.py 不存在时记录跳过日志，不查询进程也不拉起', async () => {
  const h = makeHarness();
  const result = await runStartLifecycle(h.deps);
  assert.ok(h.logs.includes('参考索引监听：tools/refs_watch.py 不存在，跳过'));
  assert.equal(result.stages.refsWatch.status, 'missing');
  assert.equal(eventsOf(h, 'ps').filter((e) => e.key === 'refs').length, 0, '脚本不存在时不应执行 refs_watch 进程查询');
  assert.equal(eventsOf(h, 'spawn').filter((e) => e.label === 'refs-watch').length, 0, '脚本不存在时不应拉起 refs-watch');
});
await test('refs_watch.py 存在时用与 lora_watch 相同解释器常驻拉起，查询限定仓库根且排除 --once', async () => {
  const h = makeHarness({ refsWatchPresent: true });
  const result = await runStartLifecycle(h.deps);
  const refsSpawns = eventsOf(h, 'spawn').filter((e) => e.label === 'refs-watch');
  assert.equal(refsSpawns.length, 1);
  const refsSpawn = refsSpawns[0];
  assert.equal(refsSpawn.cmd, h.paths.ttsPythonw);
  assert.deepEqual(refsSpawn.args, [h.paths.refsWatch]);
  assert.deepEqual(refsSpawn.opts, { cwd: FIXTURE_ROOT, windowsHide: true, stdio: 'ignore', detached: process.platform !== 'win32' });
  assert.ok(h.logs.includes('启动 refs-watch pid=6004'));
  assert.equal(result.stages.refsWatch.status, 'started');
  const refsPs = eventsOf(h, 'ps').filter((e) => e.key === 'refs');
  assert.equal(refsPs.length, 1);
  const query = refsPs[0].args[3];
  assert.ok(query.includes('refs_watch'), '查询应匹配 refs_watch.py');
  assert.ok(query.includes('--once'), '查询应排除 --once 一次性任务');
  assert.ok(query.includes('Get-CimInstance'), '查询应排除自身 Get-CimInstance');
  assert.ok(query.includes(h.deps.root.replace(/'/g, "''") + '\\tools\\refs_watch.py'), '查询应限定本仓库根的 tools/refs_watch.py');
  const actions = actionList(h.events);
  const loraAt = actions.indexOf('spawn:lora-watch');
  assert.deepEqual(actions.slice(loraAt, loraAt + 4), ['spawn:lora-watch', 'ps:refs', 'spawn:refs-watch', 'ps:dsh']);
  assert.deepEqual(eventsOf(h, 'spawn').map((e) => e.label), ['QQ.exe', 'hide-console-task', 'comfy-ctl', 'lora-watch', 'refs-watch', 'DSH']);
  assert.equal(eventsOf(h, 'unref').length, 6, '新增常驻进程同样 unref');
});
await test('refs_watch 已在跑时不重复拉起', async () => {
  const h = makeHarness({
    refsWatchPresent: true,
    counts: { qq: 2, hider: 1, gsv: 1, idle: 1, comfy: 2, lora: 3, refs: 2, dsh: 4 },
    openPorts: [5099, 15080],
    guardRunning: true,
  });
  const result = await runStartLifecycle(h.deps);
  assert.ok(h.logs.includes('参考索引监听已在跑（2 个）'));
  assert.equal(result.stages.refsWatch.status, 'skipped');
  assert.equal(result.stages.refsWatch.processes, 2);
  assert.equal(eventsOf(h, 'spawn').some((e) => e.label === 'refs-watch'), false);
  assert.equal(eventsOf(h, 'spawn').length, 0);
});
await test('refs_watch 解释器回退与 lora_watch 一致：TTS pythonw 缺失时用默认 pythonw', async () => {
  const h = makeHarness({ refsWatchPresent: true, missing: ['ttsPythonw'] });
  const result = await runStartLifecycle(h.deps);
  const loraSpawn = eventsOf(h, 'spawn').find((e) => e.label === 'lora-watch');
  const refsSpawn = eventsOf(h, 'spawn').find((e) => e.label === 'refs-watch');
  assert.ok(loraSpawn, 'lora-watch 应仍按原逻辑拉起');
  assert.ok(refsSpawn, 'refs-watch 应拉起');
  assert.equal(loraSpawn.cmd, h.paths.pythonw);
  assert.equal(refsSpawn.cmd, h.paths.pythonw);
  assert.deepEqual(refsSpawn.args, [h.paths.refsWatch]);
  assert.equal(result.stages.refsWatch.status, 'started');
});
await test('refs_watch 找不到 pythonw 时跳过', async () => {
  const h = makeHarness({ refsWatchPresent: true, missing: ['ttsPythonw', 'pythonw'] });
  const result = await runStartLifecycle(h.deps);
  assert.ok(h.logs.includes(`参考索引监听：找不到 pythonw（${h.paths.pythonw}），跳过`));
  assert.equal(result.stages.refsWatch.status, 'missing');
  assert.equal(eventsOf(h, 'spawn').some((e) => e.label === 'refs-watch'), false);
});
await test('refs_watch 拉起失败不阻断后续 DSH 与收尾', async () => {
  const h = makeHarness({
    refsWatchPresent: true,
    spawnFailure: (label) => (label === 'refs-watch' ? 'refs 同步失败' : false),
  });
  const result = await runStartLifecycle(h.deps);
  assert.ok(h.logs.includes('启动 refs-watch 失败：refs 同步失败'));
  assert.equal(result.stages.refsWatch.status, 'failed');
  assert.ok(eventsOf(h, 'spawn').some((e) => e.label === 'DSH'));
  assert.ok(h.logs.includes('启动流程结束'));
});

section('超时与并发等待');
await test('WebUI 超时：不再等待账号端口，仍继续后续阶段', async () => {
  const h = makeHarness({
    counts: { qq: 1, hider: 1, gsv: 1, idle: 1, comfy: 1, lora: 1, dsh: 1 },
    guardRunning: true,
    waiterResults: { snowLumaWebUi: false, qqAccount: true, bridge: true, comfyUi: true },
  });
  const result = await runStartLifecycle(h.deps);
  assert.ok(h.logs.includes('SnowLuma 30 秒内没起来（看 E:\\SnowLuma\\logs）'));
  assert.equal(h.logs.some((line) => line.includes('QQ 账号')), false);
  assert.deepEqual(eventsOf(h, 'wait-start').map((e) => e.key), ['snowLumaWebUi', 'bridge', 'comfyUi']);
  assert.equal(result.ready.snowLumaWebUi, false);
  assert.equal(result.ready.qqAccount, null);
  assert.equal(result.ready.bridge, true);
  assert.equal(result.stages.snowLuma.status, 'started');
  assert.equal(eventsOf(h, 'patch').length, 1, '后续 SDK 补丁阶段仍执行');
  assert.ok(h.logs.includes('启动流程结束'));
});
await test('账号 180 秒超时与 bridge/ComfyUI 未就绪：日志准确并收尾', async () => {
  const h = makeHarness({
    counts: { qq: 1, hider: 1, gsv: 1, idle: 1, comfy: 1, lora: 1, dsh: 1 },
    guardRunning: true,
    waiterResults: { snowLumaWebUi: true, qqAccount: false, bridge: false, comfyUi: false },
  });
  const result = await runStartLifecycle(h.deps);
  assert.deepEqual(eventsOf(h, 'wait-start').map((e) => e.key), ['snowLumaWebUi', 'qqAccount', 'bridge', 'comfyUi']);
  assert.ok(h.logs.includes('SnowLuma WebUI 就绪（5099）'));
  assert.ok(h.logs.includes('QQ 账号 180 秒没挂上：多半是 QQ 没登录 / hookAutoLoad 关了'));
  assert.ok(h.logs.includes('桥接控制台未就绪（3100），查看 state/guard.log'));
  assert.ok(h.logs.includes('ComfyUI 未监听 8188，查看 state/guard.log'));
  assert.ok(h.logs.includes('启动流程结束'));
  assert.deepEqual(result.ready, { snowLumaWebUi: true, qqAccount: false, bridge: false, comfyUi: false });
  assert.equal(result.stages.ready.status, 'not-ready');
});
await test('等待依赖抛错按未就绪处理，不中断流程收尾', async () => {
  const h = makeHarness({
    counts: { qq: 1, hider: 1, gsv: 1, idle: 1, comfy: 1, lora: 1, dsh: 1 },
    guardRunning: true,
    waiterThrows: ['qqAccount'],
  });
  const result = await runStartLifecycle(h.deps);
  assert.equal(eventsOf(h, 'wait-error').some((e) => e.key === 'qqAccount'), true);
  assert.ok(h.logs.includes('QQ 账号 180 秒没挂上：多半是 QQ 没登录 / hookAutoLoad 关了'));
  assert.ok(h.logs.includes('启动流程结束'));
  assert.deepEqual(result.ready, { snowLumaWebUi: true, qqAccount: false, bridge: true, comfyUi: true });
});
await test('bridge 与 ComfyUI 并行等待：两者都就绪后才记录最终结果', async () => {
  const h = makeHarness({
    counts: { qq: 1, hider: 1, gsv: 1, idle: 1, comfy: 1, lora: 1, dsh: 1 },
    openPorts: [5099, 15080],
    guardRunning: true,
  });
  let releaseBridge;
  let releaseComfy;
  const bridgeGate = new Promise((resolve) => { releaseBridge = resolve; });
  const comfyGate = new Promise((resolve) => { releaseComfy = resolve; });
  h.deps.waiters = {
    snowLumaWebUi: async () => true,
    qqAccount: async () => true,
    bridge: async () => { h.events.push({ type: 'wait-start', key: 'bridge' }); await bridgeGate; h.events.push({ type: 'wait-end', key: 'bridge' }); return true; },
    comfyUi: async () => { h.events.push({ type: 'wait-start', key: 'comfyUi' }); await comfyGate; h.events.push({ type: 'wait-end', key: 'comfyUi' }); return true; },
  };
  const runP = runStartLifecycle(h.deps);
  let result;
  try {
    await flush();
    assert.deepEqual(eventsOf(h, 'wait-start').map((e) => e.key), ['bridge', 'comfyUi'], '两个等待同时启动');
    assert.equal(eventsOf(h, 'wait-end').length, 0);
    assert.equal(h.logs.includes('启动流程结束'), false);
    releaseComfy();
    await flush();
    assert.deepEqual(eventsOf(h, 'wait-end').map((e) => e.key), ['comfyUi']);
    assert.equal(h.logs.includes('ComfyUI 就绪（8188）'), false, 'bridge 未返回前不先写最终就绪日志');
    assert.equal(h.logs.includes('启动流程结束'), false);
  } finally {
    releaseBridge();
    releaseComfy();
  }
  result = await runP;
  assert.ok(eventsOf(h, 'wait-end').some((e) => e.key === 'bridge'));
  assert.deepEqual(result.ready, { snowLumaWebUi: true, qqAccount: null, bridge: true, comfyUi: true });
  assert.deepEqual(h.logs.slice(-3), ['桥接控制台已监听（3100）', 'ComfyUI 就绪（8188）', '启动流程结束']);
});

section('失败处理：记录失败并继续，不中断整轮编排');
await test('控制台拉起失败：记录失败，等待超时后继续', async () => {
  const h = makeHarness({
    counts: { qq: 1, hider: 1, gsv: 1, idle: 1, comfy: 1, lora: 1, dsh: 1 },
    guardRunning: true,
    consoleFailure: (label) => label === 'SnowLuma',
    consoleFailureMessage: 'SnowLuma 控制台失败',
    waiterResults: { snowLumaWebUi: false, qqAccount: true, bridge: true, comfyUi: true },
  });
  const result = await runStartLifecycle(h.deps);
  assert.ok(h.logs.includes('启动 SnowLuma 失败：SnowLuma 控制台失败'));
  assert.ok(h.logs.includes('SnowLuma 30 秒内没起来（看 E:\\SnowLuma\\logs）'));
  assert.ok(h.logs.includes('启动流程结束'));
  assert.equal(result.stages.snowLuma.status, 'failed');
  assert.equal(result.ready.snowLumaWebUi, false);
  assert.equal(eventsOf(h, 'patch').length, 1);
});
await test('spawn 同步抛错与异步 error：日志可见且不阻断后续', async () => {
  const h = makeHarness({
    counts: { qq: 1, hider: 1, gsv: 1, idle: 1, comfy: 0, lora: 1, dsh: 0 },
    openPorts: [5099, 15080],
    guardRunning: true,
    spawnFailure: (label) => (label === 'DSH' ? 'DSH 同步失败' : false),
    spawnError: (label) => (label === 'comfy-ctl' ? 'comfy 异步失败' : false),
  });
  const result = await runStartLifecycle(h.deps);
  assert.deepEqual(eventsOf(h, 'spawn').map((e) => e.label), ['comfy-ctl', 'DSH']);
  assert.equal(eventsOf(h, 'unref').length, 1, '同步 spawn 失败没有子进程可 unref');
  assert.ok(h.logs.includes('启动 comfy-ctl 失败：comfy 异步失败'));
  assert.ok(h.logs.includes('启动 DSH 失败：DSH 同步失败'));
  assert.equal(h.logs.some((line) => line.startsWith('启动 DSH pid=')), false);
  assert.equal(h.logs.some((line) => line.startsWith('DSH 已请求启动')), false);
  assert.ok(h.logs.includes('启动流程结束'));
  assert.equal(result.stages.dsh.status, 'failed');
  assert.equal(result.ready.bridge, true);
});
await test('SDK 补丁非零退出或抛错：保留原日志并继续守护与收尾', async () => {
  const baseOptions = {
    counts: { qq: 1, hider: 1, gsv: 1, idle: 1, comfy: 1, lora: 1, dsh: 1 },
    openPorts: [5099, 15080],
    guardRunning: true,
  };
  const h1 = makeHarness({
    ...baseOptions,
    patchResult: { status: 2, stdout: 'first\nlast\n', stderr: 'err line\n' },
  });
  const r1 = await runStartLifecycle(h1.deps);
  assert.ok(h1.logs.includes('⚠️ snowluma SDK 补丁失败（code=2）：last'));
  assert.equal(r1.stages.snowLumaSdkPatch.status, 'failed');
  assert.equal(r1.stages.guard.status, 'skipped');
  assert.ok(h1.logs.includes('启动流程结束'));
  const h2 = makeHarness({ ...baseOptions, patchThrows: 'spawn patch ENOENT' });
  const r2 = await runStartLifecycle(h2.deps);
  assert.ok(h2.logs.includes('⚠️ snowluma SDK 补丁跑不起来：spawn patch ENOENT'));
  assert.equal(r2.stages.snowLumaSdkPatch.status, 'failed');
  assert.equal(eventsOf(h2, 'guard-check').length, 1);
  assert.ok(h2.logs.includes('本项目守护已运行'));
  assert.ok(h2.logs.includes('启动流程结束'));
});
await test('守护检查抛错：记录检查失败并仍尝试拉起，后续继续', async () => {
  const h = makeHarness({
    counts: { qq: 1, hider: 1, gsv: 1, idle: 1, comfy: 1, lora: 1, dsh: 1 },
    openPorts: [5099, 15080],
    guardThrows: 'guard 检查异常',
  });
  const result = await runStartLifecycle(h.deps);
  assert.ok(h.logs.includes('检查 guard.mjs 失败：guard 检查异常，尝试拉起'));
  const guardConsole = eventsOf(h, 'console').find((e) => e.label === 'guard.mjs');
  assert.ok(guardConsole);
  assert.ok(h.logs.some((line) => line.startsWith('启动 guard.mjs pid=')));
  assert.equal(result.stages.guard.status, 'started');
  assert.equal(result.stages.guard.checkError, 'guard 检查异常');
  assert.ok(h.logs.includes('启动流程结束'));
});
await test('QQ 拉起后 30 次探测未确认：按 1 秒轮询 30 次后继续', async () => {
  const h = makeHarness({
    qqAfterSpawn: 0,
    counts: { qq: 0, hider: 1, gsv: 1, idle: 1, comfy: 1, lora: 1, dsh: 1 },
    openPorts: [5099, 15080],
    guardRunning: true,
  });
  const result = await runStartLifecycle(h.deps);
  const sleeps = eventsOf(h, 'sleep');
  assert.equal(sleeps.length, 30);
  assert.ok(sleeps.every((e) => e.ms === 1000));
  const psQq = eventsOf(h, 'ps').filter((e) => e.key === 'qq');
  assert.equal(psQq.length, 31, '首次检查 + 30 次轮询');
  assert.equal(result.stages.qq.status, 'started');
  assert.equal(result.stages.qq.confirmed, false);
  assert.ok(h.logs.includes('启动流程结束'));
});

section('入口静态兼容（只读取源码，不导入/执行 start-all）');
await test('start-all 保留 waitPort(3000 与 SnowLuma 口径并委托生命周期模块', () => {
  const startAll = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'start-all.mjs'), 'utf8');
  assert.match(startAll, /waitPort\(3000/);
  assert.match(startAll, /SnowLuma/);
  assert.ok(startAll.includes("from './start-lifecycle.mjs'"));
  assert.ok(startAll.includes('runStartLifecycle('));
  assert.equal(startAll.includes('snowluma SDK 补丁就绪'), false, '启动编排文案不再重复写在入口');
  assert.equal(startAll.includes('hide-console-task'), false, '计划任务编排已下沉到模块');
  assert.equal(startAll.includes('Start-Process'), false, '隐藏窗口命令已下沉到模块');
});
await test('start-lifecycle 不导入真实 I/O 模块，导入无副作用', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'start-lifecycle.mjs'), 'utf8');
  for (const banned of ['node:fs', 'node:net', 'node:child_process']) {
    assert.equal(src.includes(banned), false, banned + ' 不应出现在纯编排模块');
  }
  assert.equal(src.includes('process.env'), false);
});

await test('QQ 进程数未知时不拉起第二个 QQ', async () => {
  const h = makeHarness({ psFailure: key => key === 'qq' });
  const result = await runStartLifecycle(h.deps);
  assert.equal(result.stages.qq.status, 'failed');
  assert.match(result.stages.qq.detail, /计数探针失败/);
  assert.equal(h.events.some(e => e.type === 'spawn' && e.label === 'QQ.exe'), false);
});

console.log(failed === 0 ? `\n全部通过（${passed} 项）` : `\n${failed} 项失败（${passed} 项通过）`);
if (failed > 0) process.exit(1);

