// 一键安全重启全部服务：编排器的纯逻辑回归。绝不启停任何真实进程。
// 覆盖：服务清单/端口对齐、锁的判定、整轮结论与退出码语义、人类可读行、dry-run 冒烟。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SERVICES, STOP_PORTS, NOT_MANAGED, RELEASE_WAIT_MS, LOCK_STALE_MS,
  allPortsClosed, lockIsBusy, classifyResult, exitCodeFor, formatServiceLine, resolveTrigger, bridgeLockState
} from './restart-all.mjs';
import os from 'node:os';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let bad = 0;
const ok = (cond, name, extra = '') => {
  if (cond) console.log('  OK   ' + name + (extra ? ' — ' + extra : ''));
  else { bad++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
};
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), name, JSON.stringify(a) + ' vs ' + JSON.stringify(b));
const loadText = (p) => {
  const buf = fs.readFileSync(p);
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.toString('utf16le');
  return buf.toString('utf8').replace(/^\uFEFF/, '');
};
const sortNums = (a) => a.slice().sort((x, y) => x - y);

console.log('## 服务清单');
eq(SERVICES.map(s => s.key), ['qq', 'snowluma', 'onebotHttp', 'onebotWs', 'bridge', 'tts', 'guard', 'hider', 'comfyui', 'dsh'], '服务条目');
ok(new Set(SERVICES.map((s) => s.key)).size === SERVICES.length, 'key 唯一');
const required = SERVICES.filter((s) => s.severity === 'required').map((s) => s.key).sort();
ok(['bridge', 'guard', 'snowluma'].every((k) => required.includes(k)), '关键服务含 bridge/guard/snowluma', required.join(','));
ok(SERVICES.every((s) => s.probe === 'port' || s.probe === 'proc'), '每个服务都有探针类型');
ok(SERVICES.every((s) => Number.isFinite(s.timeoutMs) && s.timeoutMs > 0), '每个服务都有正向超时');
const portServices = SERVICES.filter((s) => s.probe === 'port');
ok(portServices.every((s) => STOP_PORTS.includes(s.port)), '端口类服务都在停止清单里', portServices.map((s) => s.port).join(','));
ok(portServices.every((s) => !NOT_MANAGED.some((n) => n.port === s.port)), '没有服务同时被声明为不管理');

console.log('## 与 stop-all.ps1 / start-all.mjs 的口径一致');
const stopPs1 = loadText(path.join(ROOT, 'scripts', 'stop-all.ps1'));
const portsMatch = stopPs1.match(/\$ports\s*=\s*([0-9,\s]+)/);
const stopPortsInScript = portsMatch ? portsMatch[1].split(',').map((s) => Number(s.trim())).filter(Boolean) : [];
const bridgePort = SERVICES.find(s => s.key === 'bridge').port;
eq(sortNums([...new Set(stopPortsInScript.map(port => port === 3100 ? bridgePort : port))]), sortNums(STOP_PORTS), 'STOP_PORTS 与 stop-all.ps1 的配置端口一致');
ok(/\[switch\]\$DryRun|\$DryRun\s*=/.test(stopPs1), 'stop-all.ps1 支持 -DryRun（dry-run 冒烟的前提）');
const startAll = loadText(path.join(ROOT, 'scripts', 'start-all.mjs'));
ok(/waitPort\(3000/.test(startAll), 'start-all.mjs 自己会等 3000（所以编排器不能 await 它）');
ok(/SnowLuma/.test(startAll), 'start-all.mjs 负责拉 SnowLuma');

console.log('## 端口全关才是放行条件');
ok(allPortsClosed([{ port: 1, open: false }, { port: 2, open: false }]) === true, '全关 → 放行');
ok(allPortsClosed([{ port: 1, open: false }, { port: 2, open: true }]) === false, '有一个还开着 → 不放行');
ok(allPortsClosed([]) === false, '空清单不算放行（避免误判）');
ok(allPortsClosed(null) === false, 'null 不算放行');

console.log('## 锁：连点保护');
const now = Date.now();
ok(lockIsBusy(null, now, () => true) === false, '没有锁 → 不忙');
ok(lockIsBusy({ pid: 'x', startedAt: now }, now, () => true) === false, 'pid 非法 → 不忙');
ok(lockIsBusy({ pid: 1234, startedAt: now }, now, () => true) === true, '锁在有效期内且进程活着 → 忙');
ok(lockIsBusy({ pid: 1234, startedAt: now }, now, () => false) === false, '进程已死 → 当没有锁（崩溃残留）');
ok(lockIsBusy({ pid: 1234, startedAt: now - LOCK_STALE_MS - 1000 }, now, () => true) === false, '锁超龄 → 允许接手');
ok(lockIsBusy({ pid: 1234, startedAt: now + 60_000 }, now, () => true) === false, '时间戳在未来（时钟漂移）→ 不忙');
ok(RELEASE_WAIT_MS > 0 && LOCK_STALE_MS > RELEASE_WAIT_MS, '锁过期时间远大于等端口时间');

console.log('## 整轮结论');
const svc = (severity, start) => ({ key: 'k', label: 'L', severity, start });
eq(classifyResult([svc('required', 'ready'), svc('degraded', 'ready')]), 'ok', '全绿 → ok');
eq(classifyResult([svc('required', 'failed')]), 'failed', '关键服务失败 → failed');
eq(classifyResult([svc('degraded', 'failed')]), 'degraded', '非关键失败 → degraded');
eq(classifyResult([svc('degraded', 'slow')]), 'degraded', '非关键偏慢 → degraded');
eq(classifyResult([svc('info', 'slow')]), 'ok', '纯提示项慢不影响结论');
eq(classifyResult([svc('required', 'ready'), svc('degraded', 'failed')]), 'degraded', '一个非关键挂了不拖垮整批');
eq(classifyResult([]), 'ok', '空清单 → ok');
eq(classifyResult(null), 'ok', 'null → ok');

console.log('## 退出码语义');
eq(exitCodeFor('ok'), 0, 'ok → 0');
eq(exitCodeFor('degraded'), 2, 'degraded → 2');
eq(exitCodeFor('busy'), 3, 'busy → 3');
eq(exitCodeFor('failed'), 1, 'failed → 1');
eq(exitCodeFor(undefined), 1, '未知 → 1');

console.log('## 报告行');
const line = formatServiceLine({ label: '桥接 HTTP', stop: 'closed', start: 'ready', readyInMs: 6200, detail: '' });
ok(line.includes('桥接 HTTP') && line.includes('closed') && line.includes('ready') && line.includes('6.2s'), '一行含名称/停止/启动/耗时', line);
const line2 = formatServiceLine({ label: 'x', start: 'skipped' });
ok(!line2.includes('undefined'), '缺字段不打印 undefined', line2);

console.log('## dry-run 冒烟（只跑 stop-all -DryRun，不动进程）');
const tempRoot = fs.realpathSync(os.tmpdir());
const fixtureRoot = fs.mkdtempSync(path.join(tempRoot, 'qqb-restart-fixture-'));
try {
  const fixtureScripts = path.join(fixtureRoot, 'scripts');
  fs.mkdirSync(fixtureScripts);
  for (const file of ['restart-all.mjs', 'stop-all.ps1', 'stop-bridge-instance.mjs']) {
    fs.copyFileSync(path.join(ROOT, 'scripts', file), path.join(fixtureScripts, file));
  }
  const dry = spawnSync(process.execPath, [path.join(fixtureScripts, 'restart-all.mjs'), '--dry-run', '--json'], {
    cwd: fixtureRoot, encoding: 'utf8', timeout: 180_000, windowsHide: true
  });
  let parsed = null;
  try { parsed = JSON.parse(String(dry.stdout || '').trim()); } catch { parsed = null; }
  ok(dry.status === 0, 'dry-run 退出码 0', String(dry.status) + ' ' + String(dry.stderr || '').slice(0, 200));
  ok(parsed && parsed.phase === 'done', 'dry-run 报告可解析且已收尾');
  eq(parsed?.services?.map(s => s.key), SERVICES.filter(s => s.key !== 'dsh').map(s => s.key), '默认报告含全部常规服务');
  ok(parsed && parsed.result === 'ok', 'dry-run 结论 ok', parsed ? String(parsed.result) : '-');
  ok(parsed && Array.isArray(parsed.notManaged) && parsed.notManaged.some((n) => n.port === 7799), '报告显式声明不碰控制台 7799');

  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(fixtureRoot, 'config.json'), JSON.stringify({ consolePort: 3198, snowluma: { homeDir: 'E:\\Fixture Snow' } }));
    fs.mkdirSync(path.join(fixtureRoot, 'state'), { recursive: true });
    fs.writeFileSync(path.join(fixtureRoot, 'state', 'guard.lock'), '8102');
    const candidateFixture = path.join(fixtureScripts, 'stop-candidates.ps1');
    fs.writeFileSync(candidateFixture, String.raw`
param([switch]$WithDsh, [switch]$ListComfy)
$project = Split-Path $PSScriptRoot -Parent
$env:SNOWLUMA_HOME = ''
function Get-CimInstance {
  @(
    [pscustomobject]@{ ProcessId = 8101; Name = 'node.exe'; CommandLine = ('node.exe "{0}\src\bridge.js"' -f $project) }
    [pscustomobject]@{ ProcessId = 8102; Name = 'node.exe'; CommandLine = 'node.exe guard.mjs' }
    [pscustomobject]@{ ProcessId = 8103; Name = 'node.exe'; ExecutablePath = 'E:\Fixture Snow\node.exe'; CommandLine = '"E:\Fixture Snow\node.exe" index.mjs' }
    [pscustomobject]@{ ProcessId = 8104; Name = 'python.exe'; ExecutablePath = 'C:\Foreign\python.exe'; CommandLine = 'C:\Foreign\python.exe api_v2.py' }
    [pscustomobject]@{ ProcessId = 8105; Name = 'node.exe'; CommandLine = 'node.exe E:\foreign\src\bridge.js' }
    [pscustomobject]@{ ProcessId = 8106; Name = 'node.exe'; CommandLine = ('node.exe "{0}\scripts\restart-all.mjs"' -f $project) }
    [pscustomobject]@{ ProcessId = 8107; Name = 'DeepSeek Harness.exe'; CommandLine = '"DeepSeek Harness.exe"' }
    [pscustomobject]@{ ProcessId = 8108; Name = 'cmd.exe'; CommandLine = ('cmd.exe /c ""{0}\start.bat""' -f $project) }
    [pscustomobject]@{ ProcessId = 8109; Name = 'python.exe'; ExecutablePath = 'F:\Comfy-Desktop\ComfyUI-Installs\ComfyUI\ComfyUI\.venv\Scripts\python.exe'; CommandLine = '"F:\Comfy-Desktop\ComfyUI-Installs\ComfyUI\ComfyUI\.venv\Scripts\python.exe" -s ComfyUI\main.py' }
    [pscustomobject]@{ ProcessId = 8110; Name = 'python.exe'; ExecutablePath = 'F:\Comfy-Desktop\ComfyUI-Installs\ComfyUI\standalone-env\python.exe'; CommandLine = '"F:\Comfy-Desktop\ComfyUI-Installs\ComfyUI\ComfyUI\.venv\Scripts\python.exe" -s ComfyUI\main.py' }
    [pscustomobject]@{ ProcessId = 8111; Name = 'python.exe'; ExecutablePath = 'C:\Foreign\python.exe'; CommandLine = 'C:\Foreign\python.exe -s ComfyUI\main.py' }
  )
}
function Get-NetTCPConnection {
  [pscustomobject]@{ LocalPort = 3198; OwningProcess = 8105 }
}
function Stop-Process { throw 'Dry run must not stop a process' }
if ($ListComfy) { & (Join-Path $PSScriptRoot 'stop-all.ps1') -ComfyOnly -ListTargets; exit $LASTEXITCODE }
& (Join-Path $PSScriptRoot 'stop-all.ps1') -DryRun -WithDsh:$WithDsh
`, 'utf8');
    for (const withDsh of [false, true]) {
      const preview = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', candidateFixture, ...(withDsh ? ['-WithDsh'] : [])], {
        cwd: fixtureRoot, encoding: 'utf8', timeout: 15_000, windowsHide: true,
      });
      const label = withDsh ? '（含 DSH）' : '（默认）';
      ok(preview.status === 0, `进程归属夹具退出码 0 ${label}`, String(preview.stderr || '').trim());
      eq([...preview.stdout.matchAll(/\[dry\] pid=(\d+)/g)].map(m => Number(m[1])).sort(),
        [8101, 8102, 8103, ...(withDsh ? [8107] : []), 8108, 8109, 8110], `只选择启动本项目的进程 ${label}`);
      ok(/\[skip\].*3198.*8105/.test(preview.stdout), `配置端口由外部进程占用时只报告 ${label}`);
      ok(preview.stdout.indexOf('pid=8102') < preview.stdout.indexOf('pid=8101'), `先停守护再停桥接 ${label}`);
    }
    const comfyList = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', candidateFixture, '-ListComfy'], {
      cwd: fixtureRoot, encoding: 'utf8', timeout: 15_000, windowsHide: true,
    });
    eq(sortNums(JSON.parse(comfyList.stdout)), [8109, 8110], '守护的 ComfyUI 探针识别 venv 启动器和实际监听进程');

    const listener = net.createServer(socket => socket.end());
    await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve); });
    try {
      const port = listener.address().port;
      const restartPath = path.join(fixtureScripts, 'restart-all.mjs');
      const startProof = path.join(fixtureRoot, 'attempted-start');
      // 真正运行编排分支，使用一个夹具端口和空操作停止脚本。
      fs.writeFileSync(restartPath, loadText(restartPath)
        .replace(/export const STOP_PORTS = [^;]+;/, `export const STOP_PORTS = [${port}];`)
        .replace('export const RELEASE_WAIT_MS = 45_000;', 'export const RELEASE_WAIT_MS = 60;')
        .replace('const FORCE_WAIT_MS = 10_000;', 'const FORCE_WAIT_MS = 60;'));
      fs.writeFileSync(path.join(fixtureRoot, 'config.json'), JSON.stringify({ consolePort: port }));
      fs.writeFileSync(path.join(fixtureScripts, 'stop-all.ps1'), 'exit 0');
      fs.writeFileSync(path.join(fixtureScripts, 'start-all.mjs'), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(startProof)}, 'started');`);
      const blocked = spawnSync(process.execPath, [restartPath, '--json'], {
        cwd: fixtureRoot, encoding: 'utf8', timeout: 20_000, windowsHide: true
      });
      let failure;
      try { failure = JSON.parse(blocked.stdout); } catch {}
      ok(blocked.status === 1 && failure?.result === 'failed', '端口占用时整轮明确失败', blocked.error?.message || blocked.stderr);
      ok(failure?.startScript?.skipped && !fs.existsSync(startProof), '端口占用时不调用启动脚本');
      eq(failure?.services.find(s => s.key === 'bridge')?.stop, 'timeout', '被占用端口在报告中标为停止超时');
    } finally {
      await new Promise(resolve => listener.close(resolve));
    }
  }
} finally {
  const resolved = fs.realpathSync(fixtureRoot);
  assert.equal(path.dirname(resolved), tempRoot);
  assert.match(path.basename(resolved), /^qqb-restart-fixture-/);
  fs.rmSync(resolved, { recursive: true, force: true });
}

console.log('## 发起方认领（trigger hint）');
{
  const hintDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-trigger-'));
  const hintFile = path.join(hintDir, 'restart-trigger.json');
  const writeHint = (obj) => fs.writeFileSync(hintFile, JSON.stringify(obj), 'utf8');
  const now = Date.now();
  writeHint({ trigger: 'console', at: now - 1000 });
  eq(resolveTrigger('task', { hintPath: hintFile, now }), 'console', '控制台 7799 点的 → console');
  ok(!fs.existsSync(hintFile), '认领后提示文件被删掉（不串到下一轮）');
  writeHint({ trigger: 'bridge', at: now - 1000 });
  eq(resolveTrigger('task', { hintPath: hintFile, now }), 'bridge', '桥接页面点的 → bridge');
  writeHint({ trigger: 'console', at: now - 5 * 60_000 });
  eq(resolveTrigger('task', { hintPath: hintFile, now, maxAgeMs: 120_000 }), 'task', '超过 2 分钟的残留当过期');
  eq(fs.existsSync(hintFile), false, '过期提示也会被清掉');
  writeHint({ trigger: '../../evil', at: now });
  eq(resolveTrigger('task', { hintPath: hintFile, now }), 'task', '非法名字不接受');
  eq(resolveTrigger('cli', { hintPath: hintFile, now }), 'cli', '命令行已写明来源时不读提示');
  writeHint({ trigger: 'console', at: now + 60_000 });
  eq(resolveTrigger('task', { hintPath: hintFile, now }), 'task', '时间戳在未来（时钟漂移）不算');
  eq(resolveTrigger('task', { hintPath: path.join(hintDir, 'nope.json'), now }), 'task', '没有提示文件时回落到 task');
  try { fs.rmSync(hintDir, { recursive: true, force: true }); } catch {}
}

console.log('## 残留桥接锁的身份判定');
{
  const bridge = { name: 'node.exe', commandLine: `node "${path.join(ROOT, 'src', 'bridge.js')}"` };
  const other = { name: 'node.exe', commandLine: 'node E:\\SnowLuma\\bridge.js' };
  eq(bridgeLockState('4321', () => bridge), { pid: 4321, state: 'live' }, '锁里就是本项目桥接 → live');
  eq(bridgeLockState('9952', () => other).state, 'stale', '别的项目同名脚本 → stale');
  eq(bridgeLockState('9952', () => other).reason, 'PID 已被其它进程占用', 'stale 说明写清原因');
  eq(bridgeLockState('', () => '').state, 'none', '空锁 → none');
  eq(bridgeLockState('abc', () => '').state, 'none', '非数字 → none');
  eq(bridgeLockState('0', () => '').state, 'none', '非法 PID → none');
  eq(bridgeLockState('777', () => '').state, 'stale', '查不到命令行（进程已死）→ stale');
  eq(bridgeLockState('777', () => { throw new Error('boom'); }).state, 'unverified', '查询抛错时保留锁');
  eq(bridgeLockState(null, () => '').state, 'none', 'null → none');
}

console.log('## 桥接侧：没有守护窗口时不能裸退');
{
  const bridgeSrc = loadText(path.join(ROOT, 'src', 'bridge.js'));
  ok(/import \{ guardAlreadyRunning \} from '\.\.\/guard\.mjs'/.test(bridgeSrc), '复用守护的进程归属检查');
  ok(/if \(!guardAlreadyRunning\(\)\)/.test(bridgeSrc), '/api/restart 先确认本项目守护再退出');
  ok(/upgraded: true/.test(bridgeSrc), '无守护时升级成安全重启（前端可识别 upgraded）');
  ok(/armRestartTask\('bridge', upgradedAttempt\)/.test(bridgeSrc), '升级路径将本次编号传给计划任务');
  ok(/function restartTaskRegistered\(\)/.test(bridgeSrc), '计划任务注册状态有统一检测');
}
console.log(bad === 0 ? '\n全部通过' : '\n' + bad + ' 项失败');
if (bad > 0) process.exit(1);
