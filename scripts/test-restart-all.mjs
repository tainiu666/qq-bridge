// 一键安全重启：编排器纯逻辑 + 本地控制面 restart-control.mjs + 离线副本冒烟回归。
// 安全约束（新增测试同样必须显式遵守，文末/开头的“脚本结构门槛”会核对执行通道）：
//   * 所有临时文件只允许创建在仓库 .dispatch-tmp 下的本次 mkdtemp 夹具内，退出时按实路径校验后清理；
//   * 不读取、写入真实 state/config/运行日志，不调用 schtasks/计划任务，不停止或启动任何真实服务；
//   * 子进程只允许走 runFixtureOrchestrator / runFixturePowerShell 两个审计执行器：
//     - dry-run 冒烟：只用真实副本 + 启动哨兵，以 --dry-run --json 验证报告协议且确认未触发 stop/start；
//     - Windows 进程归属夹具：只在临时目录运行假 cmdlet 脚本，Stop-Process 被替换成抛错；
//     - 端口占用集成：只监听 127.0.0.1 临时端口，停止脚本为空操作 exit 0，启动脚本是只写夹具哨兵的假脚本。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SERVICES, STOP_PORTS, NOT_MANAGED, RELEASE_WAIT_MS, LOCK_STALE_MS,
  allPortsClosed, lockIsBusy, classifyResult, exitCodeFor, formatServiceLine, resolveTrigger, bridgeLockState,
  verifyServiceStart,
} from './restart-all.mjs';
import {
  LOCK_STALE_MS as CONTROL_LOCK_STALE_MS, pidAlive, buildLockRecord, serializeLockRecord,
  readLockFile, readLock, readReportFile, readReport, lockIsBusy as lockIsBusyCore,
  writeLockExclusive, writeJsonAtomic, writeReportAtomic, writeReport,
  acquireLock, releaseLock, createRestartControl, createReportStore,
} from './restart-control.mjs';

const SELF_PATH = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF_PATH), '..');
const TMP_PARENT = path.join(ROOT, '.dispatch-tmp');
const TMP_PREFIX = 'restart-all-test-';
const tmpParentExisted = fs.existsSync(TMP_PARENT);
fs.mkdirSync(TMP_PARENT, { recursive: true });
const REPO_REAL = fs.realpathSync(ROOT);
const TMP_REAL = fs.realpathSync(TMP_PARENT);
assert.equal(TMP_REAL, path.join(REPO_REAL, '.dispatch-tmp'), '临时根必须就是仓库 .dispatch-tmp（不接受指向别处的链接）');
const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(TMP_REAL, TMP_PREFIX)));

let bad = 0;
const insidePath = (base, target) => {
  const rel = path.relative(base, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};
const cleanupTmp = () => {
  if (!fs.existsSync(tmpRoot)) return;
  try {
    const parentReal = fs.realpathSync(TMP_PARENT);
    const rootReal = fs.realpathSync(tmpRoot);
    if (path.dirname(rootReal) !== parentReal || !path.basename(rootReal).startsWith(TMP_PREFIX)) {
      bad++;
      console.log('  FAIL 拒绝清理不在 .dispatch-tmp 内的路径 — ' + rootReal);
      return;
    }
    fs.rmSync(rootReal, { recursive: true, force: true });
    if (!tmpParentExisted) { try { fs.rmdirSync(TMP_PARENT); } catch {} }
  } catch (e) {
    bad++;
    console.log('  FAIL 清理 .dispatch-tmp 夹具失败 — ' + (e?.message ?? e));
  }
};
process.on('exit', cleanupTmp);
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
const errWithCode = (message, code) => Object.assign(new Error(message), { code });

// ── 无真实服务副作用政策与审计执行器 ─────────────────────────────────────────
// 任何新增用例都必须经由这两个执行器启动子进程；脚本结构门槛会核对直接子进程调用点数量。
const SAFETY_CONTRACT = Object.freeze({
  tempBase: '.dispatch-tmp',
  touchesRealState: false,
  callsScheduledTasks: false,
  stopsRealProcesses: false,
  startsRealServices: false,
  childProcessEntryPoints: Object.freeze(['runFixtureOrchestrator', 'runFixturePowerShell']),
});
const START_SENTINEL_MARK = 'FIXTURE_START_SENTINEL_NO_REAL_SERVICE';

/** 夹具内已有路径：词法路径 + realpath 双重确认没有逃出本次 .dispatch-tmp 根。 */
function assertInsideTmpRoot(target, label = '夹具路径') {
  const rootReal = fs.realpathSync(tmpRoot);
  const resolved = path.resolve(target);
  assert.ok(insidePath(rootReal, resolved), label + '必须位于仓库 .dispatch-tmp 的本次夹具内：' + target);
  const real = fs.realpathSync(resolved);
  assert.ok(insidePath(rootReal, real), label + '解析后逃出了 .dispatch-tmp 夹具：' + target);
  return real;
}

/** 只把只读依赖复制到夹具；不复制/不触碰真实 state、config、日志。 */
function prepareRestartFixture(fixtureRoot) {
  assert.ok(insidePath(fs.realpathSync(tmpRoot), path.resolve(fixtureRoot)), '夹具根必须在本次 .dispatch-tmp 夹具内：' + fixtureRoot);
  const scripts = path.join(fixtureRoot, 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  assertInsideTmpRoot(scripts, '夹具 scripts');
  for (const file of ['restart-all.mjs', 'restart-control.mjs', 'pwsh-runtime.mjs', 'start-lifecycle.mjs', 'dsh-supervisor.mjs', 'ops-control.mjs', 'stop-all.ps1', 'stop-targets.ps1', 'stop-bridge-instance.mjs']) {
    fs.copyFileSync(path.join(ROOT, 'scripts', file), path.join(scripts, file));
  }
  return scripts;
}

/** 启动哨兵：它若被执行只会往本次 .dispatch-tmp 夹具写一个 proof，绝不拉起真实服务。 */
function writeStartSentinel(fixtureRoot) {
  const scripts = path.join(fixtureRoot, 'scripts');
  const proof = path.join(fixtureRoot, 'attempted-start-proof');
  assert.ok(insidePath(fs.realpathSync(tmpRoot), path.resolve(proof)), '启动哨兵痕迹必须位于本次 .dispatch-tmp 夹具内：' + proof);
  const src = [
    '// ' + START_SENTINEL_MARK,
    "import fs from 'node:fs';",
    `fs.writeFileSync(${JSON.stringify(proof)}, 'started');`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(scripts, 'start-all.mjs'), src, 'utf8');
  return proof;
}

/**
 * 夹具编排器执行器：只允许 tmpRoot 内的 restart-all.mjs 副本。
 * dry-run 必须带 --dry-run --json；非 dry-run 只允许显式 allowBlockedPortFixture（端口占用场景），
 * 且必须已替换成空操作 stop-all.ps1（exit 0）+ 只写夹具哨兵的 start-all.mjs。
 */
function runFixtureOrchestrator(fixtureRoot, args, options = {}) {
  assert.ok(insidePath(fs.realpathSync(tmpRoot), path.resolve(fixtureRoot)), '编排器夹具根越界：' + fixtureRoot);
  const scripts = path.join(fixtureRoot, 'scripts');
  const restartPath = assertInsideTmpRoot(path.join(scripts, 'restart-all.mjs'), '编排器副本');
  const startSrc = loadText(path.join(scripts, 'start-all.mjs'));
  assert.ok(startSrc.includes(START_SENTINEL_MARK), '夹具必须放置只写 .dispatch-tmp 的启动哨兵');
  assert.ok(Array.isArray(args) && args.includes('--json'), '夹具编排器只允许 --json 报告模式');
  const dry = args.includes('--dry-run');
  assert.ok(args.every((a) => a === '--dry-run' || a === '--json' || (dry && a === '--trigger=task')),
    '夹具参数只允许 --json、--dry-run 和预演中的 --trigger=task');
  if (args.includes('--dry-run')) {
    const stopSrc = loadText(path.join(scripts, 'stop-all.ps1'));
    assert.ok(stopSrc.includes('[switch]$DryRun') && stopSrc.includes('未执行'), 'dry-run 夹具必须使用真实 stop-all.ps1 副本');
  } else {
    assert.equal(options.allowBlockedPortFixture, true, '非 dry-run 夹具必须显式声明 allowBlockedPortFixture（端口占用场景）');
    assert.equal(loadText(path.join(scripts, 'stop-all.ps1')).trim(), 'exit 0', '非 dry-run 夹具的停止脚本必须是空操作 exit 0');
  }
  return spawnSync(process.execPath, [restartPath, ...args], {
    cwd: assertInsideTmpRoot(fixtureRoot, '编排器夹具 cwd'),
    encoding: 'utf8',
    timeout: options.timeout ?? 180_000,
    windowsHide: true,
  });
}

/** PowerShell 假命令夹具执行器：只允许 tmpRoot 内名为 stop-candidates.ps1 的假 cmdlet 脚本。 */
function runFixturePowerShell(fixtureRoot, scriptName, args = [], options = {}) {
  assert.ok(insidePath(fs.realpathSync(tmpRoot), path.resolve(fixtureRoot)), 'PowerShell 夹具根越界：' + fixtureRoot);
  assert.equal(scriptName, 'stop-candidates.ps1', '只允许执行进程归属假命令夹具，不能执行真实 stop-all.ps1');
  const scriptPath = assertInsideTmpRoot(path.join(fixtureRoot, 'scripts', scriptName), 'PowerShell 夹具脚本');
  const allowed = new Set(['-WithDsh', '-ListComfy']);
  assert.ok(args.every((a) => allowed.has(a)), 'PowerShell 夹具只允许 -WithDsh / -ListComfy');
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args], {
    cwd: assertInsideTmpRoot(fixtureRoot, 'PowerShell 夹具 cwd'),
    encoding: 'utf8',
    timeout: options.timeout ?? 15_000,
    windowsHide: true,
  });
}

// 部分伪造 fs：默认委托真实 fs（仅用于本测试自己的 .dispatch-tmp 夹具），记录调用顺序。
function spyFs(overrides = {}) {
  const calls = [];
  const wrapped = {};
  for (const name of ['mkdirSync', 'readFileSync', 'writeFileSync', 'renameSync', 'rmSync', 'unlinkSync']) {
    wrapped[name] = (...args) => {
      calls.push([name, ...args]);
      if (Object.prototype.hasOwnProperty.call(overrides, name)) return overrides[name](...args);
      return fs[name](...args);
    };
  }
  return { fs: wrapped, calls };
}

console.log('## 脚本结构门槛：新增测试必须显式约束无真实服务副作用');
{
  ok(
    SAFETY_CONTRACT.tempBase === '.dispatch-tmp' &&
    SAFETY_CONTRACT.touchesRealState === false &&
    SAFETY_CONTRACT.callsScheduledTasks === false &&
    SAFETY_CONTRACT.stopsRealProcesses === false &&
    SAFETY_CONTRACT.startsRealServices === false,
    '安全政策显式声明：临时区仅 .dispatch-tmp，不碰真实 state/计划任务/真实启停',
  );
  const selfSrc = loadText(SELF_PATH);
  const cpImport = selfSrc.match(/import\s*\{([^}]+)\}\s*from\s*['"]node:child_process['"]/);
  eq(cpImport ? cpImport[1].trim() : null, 'spawnSync', '只 import spawnSync，不引入 exec/spawn/fork 旁路');
  const spawnLines = selfSrc.split(/\r?\n/).filter((line) => /\bspawnSync\s*\(/.test(line)).map((line) => line.trim());
  eq(spawnLines.length, 2, '脚本只有两处直接子进程调用（都在审计执行器内）；新增测试不得自行调用 child_process');
  ok(spawnLines.every((line) => line.startsWith('return spawnSync')), '两处直接调用都是执行器的 return 语句', spawnLines.join(' | '));
  ok(SAFETY_CONTRACT.childProcessEntryPoints.every((name) => selfSrc.includes('function ' + name + '(')), '两个审计执行器 runFixtureOrchestrator / runFixturePowerShell 都在场');
  ok(selfSrc.includes('assertInsideTmpRoot') && selfSrc.includes('拒绝清理不在 .dispatch-tmp 内的路径'), '临时目录创建/清理按 realpath 校验后才允许落盘与删除');
  assert.throws(() => runFixtureOrchestrator(ROOT, ['--dry-run', '--json']), /越界|夹具/, '真实仓库根不能作为夹具执行');
  assert.throws(() => runFixturePowerShell(ROOT, 'stop-all.ps1', []), /越界|夹具/, '真实 stop-all.ps1 不能经 PowerShell 执行器运行');
  ok(!insidePath(fs.realpathSync(tmpRoot), path.resolve(ROOT)), '真实仓库根不在夹具白名单内');
  ok(insidePath(fs.realpathSync(TMP_PARENT), fs.realpathSync(tmpRoot)), '本次 mkdtemp 位于仓库 .dispatch-tmp 之下');
}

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
ok(/\[switch\]\$DryRun|\$DryRun\s*=/.test(stopPs1), 'stop-all.ps1 支持 -DryRun（仅静态检查，不执行）');
const startAllPath = path.join(ROOT, 'scripts', 'start-all.mjs');
if (fs.existsSync(startAllPath)) {
  const startAll = loadText(startAllPath);
  ok(/waitPort\(3000/.test(startAll), 'start-all.mjs 自己会等 3000（所以编排器不能 await 它）');
  ok(/SnowLuma/.test(startAll), 'start-all.mjs 负责拉 SnowLuma');
} else {
  console.log('  SKIP scripts/start-all.mjs 不在本单只读快照内（静态口径检查跳过；dry-run 仍用哨兵验证不会执行它）');
}

console.log('## 端口全关才是放行条件');
ok(allPortsClosed([{ port: 1, open: false }, { port: 2, open: false }]) === true, '全关 → 放行');
ok(allPortsClosed([{ port: 1, open: false }, { port: 2, open: true }]) === false, '有一个还开着 → 不放行');
ok(allPortsClosed([]) === false, '空清单不算放行（避免误判）');
ok(allPortsClosed(null) === false, 'null 不算放行');

console.log('## 锁：连点保护（旧导出仍来自真实新模块）');
ok(lockIsBusy === lockIsBusyCore, 'restart-all 转出的 lockIsBusy 就是 restart-control 的实现');
ok(LOCK_STALE_MS === CONTROL_LOCK_STALE_MS && LOCK_STALE_MS === 15 * 60 * 1000, '两边 LOCK_STALE_MS 一致且为 15 分钟');
const now = Date.now();
ok(lockIsBusy(null, now, () => true) === false, '没有锁 → 不忙');
ok(lockIsBusy({ pid: 'x', startedAt: now }, now, () => true) === false, 'pid 非法 → 不忙');
ok(lockIsBusy({ pid: 1234, startedAt: now }, now, () => true) === true, '锁在有效期内且进程活着 → 忙');
ok(lockIsBusy({ pid: 1234, startedAt: now }, now, () => false) === false, '进程已死 → 当没有锁（崩溃残留）');
ok(lockIsBusy({ pid: 1234, startedAt: now - LOCK_STALE_MS - 1000 }, now, () => true) === false, '锁超龄 → 允许接手');
ok(lockIsBusy({ pid: 1234, startedAt: now + 60_000 }, now, () => true) === false, '时间戳在未来（时钟漂移）→ 不忙');
ok(lockIsBusy({ pid: 1234, startedAt: now - LOCK_STALE_MS }, now, () => true) === true, '恰好到过期边界仍算忙');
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

console.log('## 启动探活与语音预热开关');
{
  const tts = SERVICES.find(s => s.key === 'tts');
  const bridge = SERVICES.find(s => s.key === 'bridge');
  const fakeCheck = async (service, env, readyAfter = Infinity) => {
    let elapsed = 0;
    let calls = 0;
    const result = await verifyServiceStart(service, {
      env,
      now: () => elapsed,
      wait: (ms) => { elapsed += ms; },
      probe: (target) => {
        assert.equal(target, service);
        calls++;
        return elapsed >= readyAfter;
      },
    });
    return { result, elapsed, calls, overall: classifyResult([{ ...service, ...result }]) };
  };
  for (const env of [{}, { GSV_PREWARM: '0' }]) {
    const lazy = await fakeCheck(tts, env);
    eq([lazy.calls, lazy.elapsed, lazy.result.start, lazy.result.readyInMs, lazy.overall],
      [0, 0, 'skipped', null, 'ok'], '按需语音不用等待端口，也不误报已就绪或降级');
    ok(lazy.result.detail.includes('按需'), '重启报告说明按需唤醒');
  }
  const warm = { GSV_PREWARM: '1' };
  const ready = await fakeCheck(tts, warm, 900);
  eq([ready.calls, ready.result.start, ready.result.readyInMs], [2, 'ready', 900], '主动预热等待端口就绪');
  const late = await fakeCheck(tts, warm, tts.slowAfterMs + 1);
  eq([late.result.start, late.overall], ['slow', 'degraded'], '预热偏慢仍标记降级');
  const timedOut = await fakeCheck(tts, warm);
  eq([timedOut.result.start, timedOut.overall], ['failed', 'degraded'], '显式预热超时仍标记降级');
  ok(timedOut.elapsed >= tts.timeoutMs && timedOut.result.detail.includes(String(tts.port)), '预热用足超时预算并报告具体端口');
  eq((await fakeCheck(bridge, {})).overall, 'failed', '语音按需唤醒时桥接超时仍判为失败');
}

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

console.log('## dry-run：真实副本执行 --dry-run --json（报告协议、只走 stop-all -DryRun、启动哨兵必须无痕）');
{
  const dryRoot = path.join(tmpRoot, 'dry-run-fixture');
  const dryScripts = prepareRestartFixture(dryRoot);
  const startProof = writeStartSentinel(dryRoot);
  const fixtureState = path.join(dryRoot, 'state');
  fs.mkdirSync(fixtureState);
  const activeFiles = {
    'restart-all.json': JSON.stringify({ attempt: 'active', phase: 'verifying', dryRun: false }),
    'restart-all.log': 'fixture log',
    'restart-all.lock': serializeLockRecord(process.pid, Date.now(), 'console'),
    'restart-trigger.json': JSON.stringify({ attempt: 'next', at: Date.now(), trigger: 'console' }),
    'restart-all-launch.json': JSON.stringify({ attempt: 'next', ok: false, error: 'fixture' }),
  };
  for (const [file, body] of Object.entries(activeFiles)) fs.writeFileSync(path.join(fixtureState, file), body);
  assert.throws(() => runFixtureOrchestrator(dryRoot, ['--with-dsh', '--json']), /参数/, '未登记参数在执行器入口即被拒绝');
  assert.throws(() => runFixtureOrchestrator(dryRoot, ['--trigger=task', '--json']), /参数/);
  const dry = runFixtureOrchestrator(dryRoot, ['--dry-run', '--json'], { timeout: 180_000 });
  await new Promise((resolve) => setTimeout(resolve, 250));
  let parsed = null;
  try { parsed = JSON.parse(String(dry.stdout || '').trim()); } catch { parsed = null; }
  ok(dry.status === 0, 'dry-run 退出码 0', String(dry.status) + ' ' + String(dry.stderr || '').slice(0, 300));
  ok(!dry.error, 'dry-run 未超时/未被信号终止', dry.error?.message ?? '');
  ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed), 'stdout 是可解析的单一 JSON 报告（--json 不混日志）');
  if (parsed) {
    eq(parsed.schema, 1, '报告 schema=1');
    eq(parsed.phase, 'done', '报告 phase=done');
    eq(parsed.result, 'ok', '报告 result=ok');
    eq(parsed.dryRun, true, '报告 dryRun=true');
    eq(parsed.trigger, 'cli', '报告 trigger 取命令行默认值 cli');
    eq(parsed.attempt, null, '未认领提示时 attempt=null');
    ok(Number.isFinite(Date.parse(parsed.startedAt)) && Number.isFinite(Date.parse(parsed.finishedAt)), 'startedAt/finishedAt 是 ISO 时间');
    ok(Date.parse(parsed.finishedAt) >= Date.parse(parsed.startedAt), 'finishedAt 不早于 startedAt');
    ok(Number.isInteger(parsed.durationMs) && parsed.durationMs >= 0 && Math.abs(parsed.durationMs - (Date.parse(parsed.finishedAt) - Date.parse(parsed.startedAt))) <= 5, 'durationMs 为非负整数且与起止时间一致', String(parsed.durationMs));
    ok(Array.isArray(parsed.baseline) && parsed.baseline.length === STOP_PORTS.length &&
      parsed.baseline.every((b, i) => b && Object.keys(b).sort().join(',') === 'open,port' && b.port === STOP_PORTS[i] && typeof b.open === 'boolean'),
      'baseline 按 STOP_PORTS 逐端口给出 {port,open}（只读探测）');
    eq(parsed.release, null, 'dry-run 不进入端口释放等待，release=null');
    eq(parsed.forced, [], 'dry-run 不强制停止任何进程，forced=[]');
    eq(parsed.startScript, null, 'dry-run 不调用启动脚本，startScript=null');
    eq(parsed.notManaged, NOT_MANAGED, 'notManaged 原样声明不碰的控制台 7799 等端口');
    eq(parsed.services, SERVICES.filter(s => s.key !== 'dsh').map(s => ({ key: s.key, label: s.label, port: s.port ?? null, severity: s.severity, stop: 'dry-run', start: 'skipped' })), 'services 全部标为 stop=dry-run / start=skipped，默认不含 dsh');
    eq(parsed.warnings, ['dry-run：未停止、未启动任何进程'], 'warnings 明确声明未停止/未启动，且停止脚本正常结束');
    const stop = parsed.stopScript;
    ok(stop && stop.ok === true && stop.timedOut === false && typeof stop.error === 'string' && Array.isArray(stop.tail) && stop.tail.length > 0 && stop.tail.length <= 18 && stop.tail.every(l => typeof l === 'string'),
      'stopScript 协议 {ok,timedOut,tail<=18,error} 完整');
    const tail = stop && Array.isArray(stop.tail) ? stop.tail.join('\n') : '';
    ok(tail.includes('dry run:') && tail.includes('未执行'), '真实 stop-all.ps1 确实以 -DryRun 运行（尾部含“未执行”标记）', tail.split('\n').slice(-1)[0] ?? '');
    ok(!/第\d+轮 killed|^killed DSH|^--- 已停止/m.test(tail), 'stop-all 输出没有任何真实 killed 行');
  }
  const reportPath = path.join(fixtureState, 'restart-all.dry-run.json');
  ok(fs.existsSync(reportPath), '预演报告单独落盘');
  ok(!fs.existsSync(path.join(fixtureState, 'restart-all.dry-run.lock')), 'dry-run 结束后夹具锁已释放');
  ok(fs.existsSync(path.join(dryScripts, 'start-all.mjs')), '启动哨兵脚本已放在夹具 scripts/ 中');
  ok(!fs.existsSync(startProof), 'dry-run 从未执行 start-all.mjs（启动哨兵没有留下痕迹）');
  let onDisk = null;
  try { onDisk = JSON.parse(loadText(reportPath)); } catch { onDisk = null; }
  eq(onDisk, parsed, '夹具内落盘报告与 stdout --json 报告一致');
  const taskArgs = ['--dry-run', '--json', '--trigger=task'];
  const taskDry = runFixtureOrchestrator(dryRoot, taskArgs);
  const taskReport = JSON.parse(taskDry.stdout);
  eq([taskDry.status, taskReport.trigger, taskReport.attempt, taskReport.startScript],
    [0, 'task', null, null], '模拟任务来源的预演只记录本次来源，忽略正式下发回执');
  ok(!fs.existsSync(startProof), '模拟任务来源的预演也跳过启动脚本');
  eq(JSON.parse(loadText(reportPath)), taskReport, '预演报告更新为最近一次任务来源的预演');
  eq(fs.readdirSync(fixtureState).sort(), [...Object.keys(activeFiles), 'restart-all.dry-run.json', 'restart-all.dry-run.log'].sort(),
    '夹具 state 只增加预演报告与日志');
  for (const [file, body] of Object.entries(activeFiles)) {
    eq(loadText(path.join(fixtureState, file)), body, '预演保留正式重启的 ' + file);
  }
  const previewLock = path.join(fixtureState, 'restart-all.dry-run.lock');
  const held = serializeLockRecord(process.pid, Date.now(), 'cli');
  fs.writeFileSync(previewLock, held);
  const busy = runFixtureOrchestrator(dryRoot, taskArgs);
  eq([busy.status, JSON.parse(busy.stdout).result], [3, 'busy'], '并发预演向本次调用返回 busy');
  eq(loadText(previewLock), held, '忙时保留当前持有者的锁');
  eq(JSON.parse(loadText(reportPath)), taskReport, '忙时保留当前持有者的报告');
  eq(loadText(path.join(fixtureState, 'restart-trigger.json')), activeFiles['restart-trigger.json'],
    '并发预演时正式请求仍由下一次正式任务认领');
}

console.log('## 发起方认领（trigger hint）');
{
  const hintDir = path.join(tmpRoot, 'trigger');
  fs.mkdirSync(hintDir);
  const hintFile = path.join(hintDir, 'restart-trigger.json');
  const writeHint = (obj) => fs.writeFileSync(hintFile, JSON.stringify(obj), 'utf8');
  const tnow = Date.now();
  writeHint({ trigger: 'console', at: tnow - 1000 });
  eq(resolveTrigger('task', { hintPath: hintFile, now: tnow }), 'console', '控制台 7799 点的 → console');
  ok(!fs.existsSync(hintFile), '认领后提示文件被删掉（不串到下一轮）');
  writeHint({ trigger: 'bridge', at: tnow - 1000 });
  eq(resolveTrigger('task', { hintPath: hintFile, now: tnow }), 'bridge', '桥接页面点的 → bridge');
  writeHint({ trigger: 'console', at: tnow - 5 * 60_000 });
  eq(resolveTrigger('task', { hintPath: hintFile, now: tnow, maxAgeMs: 120_000 }), 'task', '超过 2 分钟的残留当过期');
  eq(fs.existsSync(hintFile), false, '过期提示也会被清掉');
  writeHint({ trigger: '../../evil', at: tnow });
  eq(resolveTrigger('task', { hintPath: hintFile, now: tnow }), 'task', '非法名字不接受');
  eq(resolveTrigger('cli', { hintPath: hintFile, now: tnow }), 'cli', '命令行已写明来源时不读提示');
  writeHint({ trigger: 'console', at: tnow + 60_000 });
  eq(resolveTrigger('task', { hintPath: hintFile, now: tnow }), 'task', '时间戳在未来（时钟漂移）不算');
  eq(resolveTrigger('task', { hintPath: path.join(hintDir, 'nope.json'), now: tnow }), 'task', '没有提示文件时回落到 task');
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

console.log('## 模块边界与接线（restart-control.mjs 是真实现、import 无重启副作用）');
{
  const restartSrc = loadText(path.join(ROOT, 'scripts', 'restart-all.mjs'));
  const controlSrc = loadText(path.join(ROOT, 'scripts', 'restart-control.mjs'));
  ok(restartSrc.includes(`from './restart-control.mjs'`), 'restart-all 真正 import restart-control.mjs');
  ok(restartSrc.includes('createRestartControl({') && restartSrc.includes('control.writeReport(report)'), '报告原子写委托新模块');
  ok(restartSrc.includes('return control.acquireLock();'), '取锁委托新模块');
  ok(restartSrc.includes('return control.releaseLock();'), '释放锁委托新模块');
  ok(!restartSrc.includes('fs.renameSync') && !restartSrc.includes('fs.writeFileSync(LOCK_PATH'), '旧报告/锁的落盘实现已移出 restart-all');
  ok(['node:child_process', 'child_process', 'schtasks', 'stop-all', 'scripts/start-all', './start-all.mjs', 'process.exit'].every((s) => !controlSrc.includes(s)), 'restart-control 不引入子进程/计划任务/服务脚本/退出');
  ok(restartSrc.includes('if (invokedDirectly)'), 'restart-all 仅在直接入口时才调用 run()');
  const cliFlags = ['--dry-run', '--json', '--with-dsh', '--trigger='];
  ok(cliFlags.every((f) => restartSrc.includes(f)), 'CLI 参数解析保持 --dry-run / --json / --with-dsh / --trigger=');
  const order = ['baseline', 'stopping', 'releasing', 'launching', 'verifying'];
  const pos = order.map((p) => restartSrc.indexOf(`setPhase('${p}'`));
  ok(pos.every((x, i) => x >= 0 && (i === 0 || x > pos[i - 1])), '阶段顺序保持：baseline→stopping→releasing→launching→verifying', pos.join(','));
  ok(typeof createRestartControl === 'function' && typeof createReportStore === 'function', '门面工厂可 import');
  ok(readLock === readLockFile && readReport === readReportFile && writeReport === writeReportAtomic, '别名指向同一份真实函数');
}

console.log('## 锁的纯判定与记录形状');
{
  eq(buildLockRecord(123, 456, 'test'), { pid: 123, startedAt: 456, trigger: 'test' }, '锁记录仅 pid/startedAt/trigger');
  eq(Object.keys(buildLockRecord(123, 456, 'test')), ['pid', 'startedAt', 'trigger'], '字段顺序保持');
  eq(serializeLockRecord(123, 456, 'test'), '{"pid":123,"startedAt":456,"trigger":"test"}', '锁文本为紧凑 JSON');
  ok(pidAlive(process.pid) === true, 'pidAlive 对本进程为真（只发信号 0）');
  ok([0, -1, 'x', NaN].every((p) => pidAlive(p) === false), '非法 pid 一律视为不在世');
  ok(lockIsBusyCore({ pid: 1234, startedAt: 1000 }, 1000 + LOCK_STALE_MS, () => true) === true, '边界：age == LOCK_STALE_MS 仍忙');
  ok(lockIsBusyCore({ pid: 1234, startedAt: 1000 }, 1000 + LOCK_STALE_MS + 1, () => true) === false, '边界：age 超过即陈旧');
  eq(lockIsBusyCore({ pid: 1234, startedAt: 1000 }, 2000, () => false), false, '存活探针返回 false 即不忙');
}

console.log('## 锁文件读取（readLockFile）');
{
  const lockFile = path.join(tmpRoot, 'lock-read.json');
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 7, startedAt: 8, trigger: 'x' }), 'utf8');
  eq(readLockFile(lockFile), { pid: 7, startedAt: 8, trigger: 'x' }, '合法 JSON 原样返回');
  fs.writeFileSync(lockFile, '\uFEFF' + JSON.stringify({ pid: 9, startedAt: 10 }), 'utf8');
  eq(readLockFile(lockFile), { pid: 9, startedAt: 10 }, 'UTF-8 BOM 容错');
  fs.writeFileSync(lockFile, 'not json', 'utf8');
  eq(readLockFile(lockFile), null, '坏 JSON → null（不抛）');
  fs.writeFileSync(lockFile, 'null', 'utf8');
  eq(readLockFile(lockFile), null, 'JSON null → null');
  fs.writeFileSync(lockFile, '42', 'utf8');
  eq(readLockFile(lockFile), null, '标量 → null');
  eq(readLockFile(path.join(tmpRoot, 'no-such-lock.json')), null, '不存在 → null');
}

console.log('## 取锁/释放锁生命周期（真实临时目录 + 注入时钟）');
{
  const stateDir = path.join(tmpRoot, 'real-state');
  const lockPath = path.join(stateDir, 'restart-all.lock');
  const base = { lockPath, stateDir, pid: 4242, trigger: 'test-trigger', now: () => 1700000000000, alive: () => true };
  const r1 = acquireLock(base);
  eq(r1, { ok: true }, '无锁 → 独占创建成功');
  ok(fs.existsSync(lockPath), '锁文件已创建（stateDir 一并递归建好）');
  eq(loadText(lockPath), '{"pid":4242,"startedAt":1700000000000,"trigger":"test-trigger"}', '锁内容/字段顺序保持协议');
  const holder = { pid: 4242, startedAt: 1700000000000, trigger: 'test-trigger' };
  const r2 = acquireLock({ ...base, pid: 5252, now: () => 1700000000100 });
  eq(r2, { ok: false, holder }, '有效锁且持有者活着 → 返回 holder，不覆盖');
  eq(loadText(lockPath), JSON.stringify(holder), '忙时锁文件原样不动');
  eq(releaseLock({ ...base, pid: 5252 }), false, '别人的锁不删');
  ok(fs.existsSync(lockPath), '别人的锁仍在');
  eq(releaseLock({ ...base, pid: 4242 }), true, '自己的锁释放成功');
  ok(!fs.existsSync(lockPath), '释放后锁文件已删除');
  eq(releaseLock({ ...base, pid: 4242 }), false, '重复释放安静返回 false');
  // 崩溃残留：进程已死 → 清掉重抢
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 111, startedAt: 1700000000000, trigger: 'dead' }), 'utf8');
  const staleLogs = [];
  const r3 = acquireLock({ ...base, pid: 6666, alive: (p) => p !== 111, log: (m) => staleLogs.push(m) });
  eq(r3, { ok: true }, '持有进程已死 → 清陈旧锁并重抢成功');
  eq(JSON.parse(loadText(lockPath)), { pid: 6666, startedAt: 1700000000000, trigger: 'test-trigger' }, '重抢后锁属于当前进程');
  ok(staleLogs.some((m) => m.includes('清掉陈旧锁 pid=111')), '清陈旧锁有日志痕迹', staleLogs.join(' | '));
  releaseLock({ ...base, pid: 6666 });
  // 超龄：虽然进程还活着，但锁已过期 → 允许接手
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 777, startedAt: 1000, trigger: 'old' }), 'utf8');
  const r4 = acquireLock({ ...base, pid: 7778, now: () => 1000 + LOCK_STALE_MS + 1, alive: () => true });
  eq(r4, { ok: true }, '锁超龄 → 允许接手重抢');
  eq(JSON.parse(loadText(lockPath)).pid, 7778, '超龄锁已被当前进程替换');
  releaseLock({ ...base, pid: 7778 });
  // 内容非法 → 当陈旧清掉重抢，日志不带 pid
  fs.writeFileSync(lockPath, 'not-json', 'utf8');
  const badLogs = [];
  const r5 = acquireLock({ ...base, pid: 8888, log: (m) => badLogs.push(m) });
  eq(r5, { ok: true }, '非法内容锁 → 清掉重抢');
  ok(badLogs.some((m) => m === '清掉陈旧锁，重新抢锁'), '非法内容锁清理日志与旧实现一致', badLogs.join(' | '));
  releaseLock({ ...base, pid: 8888 });
  // 递归建目录
  const nested = path.join(tmpRoot, 'nested', 'state');
  const nestedLock = path.join(nested, 'restart-all.lock');
  const r6 = acquireLock({ lockPath: nestedLock, stateDir: nested, pid: 9999, trigger: 'nested', now: () => 123 });
  ok(r6.ok === true && fs.existsSync(nestedLock), 'stateDir 不存在时递归创建后写锁成功');
  eq(loadText(nestedLock), '{"pid":9999,"startedAt":123,"trigger":"nested"}', 'now/trigger 依赖注入生效');
  eq(releaseLock({ lockPath: nestedLock, pid: 9999 }), true, '嵌套目录锁可释放');
  eq(releaseLock({ lockPath: nestedLock, pid: 9999 }), false, '不存在锁时释放返回 false');
}

console.log('## 取锁失败/竞争路径（注入假 fs）');
{
  const fakeLock = '/fake/restart-all.lock';
  const mkdir = () => {};
  // 锁写入异常时必须停止
  const logs = [];
  const nonEexist = spyFs({ mkdirSync: mkdir, writeFileSync: () => { throw errWithCode('permission denied', 'EACCES'); } });
  const res = acquireLock({ lockPath: fakeLock, stateDir: '/fake', pid: 1, trigger: 'x', now: () => 10, fs: nonEexist.fs, alive: () => false, log: (m) => logs.push(m) });
  eq(res, { ok: false, holder:null, reason:'取锁失败（EACCES），停止执行' }, '锁不可写拒绝操作');
  eq(logs, ['取锁失败（EACCES），停止执行'], '降级日志与旧实现一致');
  eq(nonEexist.calls.filter((c) => c[0] === 'writeFileSync').length, 1, '降级时只尝试写一次');
  // 写锁必须用 wx 独占创建
  const wxWrites = [];
  const wx = spyFs({ mkdirSync: mkdir, writeFileSync: (...args) => { wxWrites.push(args); throw errWithCode('exists', 'EEXIST'); }, readFileSync: () => JSON.stringify({ pid: 9, startedAt: 99, trigger: 'live' }), rmSync: () => {} });
  const busy = acquireLock({ lockPath: fakeLock, stateDir: '/fake', pid: 2, trigger: 'x', now: () => 100, fs: wx.fs, alive: () => true });
  eq(busy, { ok: false, holder: { pid: 9, startedAt: 99, trigger: 'live' } }, 'EEXIST + 活锁 → 返回 holder');
  eq(wxWrites.length, 1, '忙时不做第二次写入');
  eq(wxWrites[0][0], fakeLock, '写锁路径正确');
  eq(wxWrites[0][1], '{"pid":2,"startedAt":100,"trigger":"x"}', '写锁内容含 pid/startedAt/trigger');
  eq(wxWrites[0][2], { encoding: 'utf8', flag: 'wx' }, '写锁 flag 必须是 wx（独占创建）');
  eq(wx.calls.filter((c) => c[0] === 'rmSync').length, 0, '活锁绝不被删除');
  // 陈旧锁删不掉：绝不硬闯
  const stale = { pid: 111, startedAt: 0, trigger: 'dead' };
  const rmLogs = [];
  let rmWrites = 0;
  const rmFail = spyFs({
    mkdirSync: mkdir,
    writeFileSync: () => { rmWrites++; throw errWithCode('exists', 'EEXIST'); },
    readFileSync: () => JSON.stringify(stale),
    rmSync: () => { throw errWithCode('rm denied', 'EPERM'); },
  });
  const rmRes = acquireLock({ lockPath: fakeLock, stateDir: '/fake', pid: 2, trigger: 'x', now: () => 100, fs: rmFail.fs, alive: () => false, log: (m) => rmLogs.push(m) });
  eq(rmRes, { ok: false, holder: stale, reason: '陈旧锁删不掉（EPERM）' }, '陈旧锁删不掉 → 明确失败不放行');
  eq(rmWrites, 1, '删不掉时不重抢第二次');
  eq(rmLogs, [], '删不掉时不输出已清锁日志');
  // 第一次清掉陈旧锁后，第二次被别的进程抢先（final fallthrough）
  const stale2 = { pid: 112, startedAt: 0, trigger: 'dead2' };
  const late = { pid: 999, startedAt: 100, trigger: 'late' };
  let reads = 0;
  let writes = 0;
  let rms = 0;
  const raceLogs = [];
  const race = spyFs({
    mkdirSync: mkdir,
    writeFileSync: () => { writes++; throw errWithCode('exists', 'EEXIST'); },
    readFileSync: () => { reads++; return JSON.stringify(reads <= 2 ? (reads === 1 ? stale : stale2) : late); },
    rmSync: () => { rms++; },
  });
  const raceRes = acquireLock({ lockPath: fakeLock, stateDir: '/fake', pid: 2, trigger: 'x', now: () => 100, fs: race.fs, alive: () => false, log: (m) => raceLogs.push(m) });
  eq(raceRes, { ok: false, holder: late, reason: '抢锁时被其它进程抢先' }, '两次重抢仍被抢先 → 返回 holder 与原因');
  eq([writes, reads, rms], [2, 3, 2], '最多两次 wx 尝试、两次清陈旧锁、最后复读 holder');
  eq(raceLogs.length, 2, '两次清陈旧锁都留痕');
  // 第二次尝试时看到新活锁 → 返回 holder（不带 reason）
  const live2 = { pid: 888, startedAt: 100, trigger: 'live2' };
  let reads2 = 0;
  let writes2 = 0;
  let rms2 = 0;
  const race2 = spyFs({
    mkdirSync: mkdir,
    writeFileSync: () => { writes2++; throw errWithCode('exists', 'EEXIST'); },
    readFileSync: () => { reads2++; return reads2 === 1 ? JSON.stringify(stale) : JSON.stringify(live2); },
    rmSync: () => { rms2++; },
  });
  const race2Res = acquireLock({ lockPath: fakeLock, stateDir: '/fake', pid: 2, trigger: 'x', now: () => 100, fs: race2.fs, alive: (p) => p === 888 });
  eq(race2Res, { ok: false, holder: live2 }, '清完陈旧锁后遇到新活锁 → 返回新 holder');
  eq([writes2, reads2, rms2], [2, 2, 1], '遇到新活锁后不再清锁');
  // mkdir 失败被吞掉，随后的写错误走降级日志
  const mkdirFailLogs = [];
  const mkdirFail = spyFs({ mkdirSync: () => { throw errWithCode('mkdir denied', 'EACCES'); }, writeFileSync: () => { throw errWithCode('no dir', 'ENOENT'); } });
  const mkdirRes = acquireLock({ lockPath: '/no/dir/restart-all.lock', stateDir: '/no/dir', pid: 2, trigger: 'x', now: () => 100, fs: mkdirFail.fs, log: (m) => mkdirFailLogs.push(m) });
  eq(mkdirRes, { ok: false, holder:null, reason:'取锁失败（ENOENT），停止执行' }, '目录不可用拒绝操作');
  eq(mkdirFailLogs, ['取锁失败（ENOENT），停止执行'], 'mkdir 失败后写失败的日志准确');
}

console.log('## 报告原子写/读（真实临时目录 + 注入假 fs 故障）');
{
  const stateDir = path.join(tmpRoot, 'report-state');
  const reportPath = path.join(stateDir, 'restart-all.json');
  const lockPath = path.join(stateDir, 'restart-all.lock');
  const seed = {
    schema: 1, phase: 'init', result: null, attempt: 'a-test-1', trigger: 'test', dryRun: false,
    startedAt: '2026-01-01T00:00:00.000Z', finishedAt: null, durationMs: null, baseline: [], release: null,
    forced: [], startScript: null, services: [], notManaged: NOT_MANAGED, warnings: [],
  };
  const report = { ...seed, phase: 'done', result: 'ok', finishedAt: '2026-01-01T00:00:01.234Z', durationMs: 1234,
    services: [{ key: 'bridge', label: '桥接 HTTP', port: 3100, severity: 'required', stop: 'closed', start: 'ready', readyInMs: 6200, detail: '' }],
    warnings: ['test warning'] };
  const spy = spyFs();
  const logs = [];
  const control = createRestartControl({ stateDir, reportPath, lockPath, pid: 4242, trigger: 'test-trigger', now: () => 1700000000000, alive: () => true, fs: spy.fs, log: (m) => logs.push(m) });
  eq(spy.calls.length, 0, 'createRestartControl 构造零 IO');
  eq([control.stateDir, control.reportPath, control.lockPath], [stateDir, reportPath, lockPath], '门面绑定注入的路径');
  eq(control.readLock(), null, '未取锁时门面 readLock 为 null');
  spy.calls.length = 0;
  const wrote = control.writeReport(report);
  eq(wrote, true, 'writeReport 成功返回 true');
  eq(spy.calls.map((c) => c[0]), ['mkdirSync', 'writeFileSync', 'renameSync'], '原子写顺序：mkdir → 写 .tmp → rename 覆盖');
  eq(spy.calls[0][1], stateDir, 'mkdir 的是 stateDir');
  eq(spy.calls[0][2], { recursive: true }, 'mkdir recursive: true');
  eq(spy.calls[1][1], reportPath + '.tmp', '先写同目录 .tmp');
  eq(spy.calls[1][2], JSON.stringify(report, null, 2), '报告文本 2 空格缩进且无多余字段');
  eq(spy.calls[1][3], 'utf8', '写报告编码 utf8');
  eq(spy.calls[2][1], reportPath + '.tmp', 'rename 源是 .tmp');
  eq(spy.calls[2][2], reportPath, 'rename 目标是正式报告');
  ok(fs.existsSync(reportPath) && !fs.existsSync(reportPath + '.tmp'), '目标已替换且无 .tmp 残留');
  eq(control.readReport(), report, 'readReport 读回完整报告');
  eq(Object.keys(control.readReport()), Object.keys(report), 'report 顶层字段与顺序保持');
  eq(loadText(reportPath), JSON.stringify(report, null, 2), '磁盘报告 JSON 与旧实现逐字节一致');
  eq(control.acquireLock(), { ok: true }, '门面 acquireLock 成功');
  eq(JSON.parse(loadText(lockPath)), { pid: 4242, startedAt: 1700000000000, trigger: 'test-trigger' }, '门面锁内容使用注入的 pid/now/trigger');
  eq(control.releaseLock(), true, '门面 releaseLock 释放自己的锁');
  ok(!fs.existsSync(lockPath), '门面释放后锁文件删除');
  eq(control.releaseLock(), false, '门面重复释放返回 false');
  eq(logs, [], '成功路径无错误日志');
  // readReportFile 防御性读取
  const readPath = path.join(tmpRoot, 'report-read.json');
  fs.writeFileSync(readPath, JSON.stringify({ a: 1 }), 'utf8');
  eq(readReportFile(readPath), { a: 1 }, '合法报告对象原样读回');
  fs.writeFileSync(readPath, '\uFEFF' + JSON.stringify({ b: 2 }), 'utf8');
  eq(readReportFile(readPath), { b: 2 }, '报告读取 UTF-8 BOM 容错');
  fs.writeFileSync(readPath, '[1,2]', 'utf8');
  eq(readReportFile(readPath), null, '数组不算报告对象');
  fs.writeFileSync(readPath, '42', 'utf8');
  eq(readReportFile(readPath), null, '标量不算报告对象');
  fs.writeFileSync(readPath, 'null', 'utf8');
  eq(readReportFile(readPath), null, 'JSON null → null');
  fs.writeFileSync(readPath, '{bad', 'utf8');
  eq(readReportFile(readPath), null, '坏 JSON → null 不抛');
  eq(readReportFile(path.join(tmpRoot, 'missing-report.json')), null, '不存在 → null');
  // 写 .tmp 失败：目标保持旧内容、抛原错误、临时文件被清理
  const atomicPath = path.join(tmpRoot, 'atomic-report.json');
  fs.writeFileSync(atomicPath, 'OLD-CONTENT', 'utf8');
  const writeFail = spyFs({ writeFileSync: () => { throw errWithCode('ENOSPC: disk full', 'ENOSPC'); } });
  let caught = null;
  try { writeJsonAtomic(atomicPath, { next: 1 }, { fs: writeFail.fs }); } catch (e) { caught = e; }
  ok(caught && caught.code === 'ENOSPC', 'writeJsonAtomic 写失败抛原始错误');
  eq(loadText(atomicPath), 'OLD-CONTENT', '写失败时目标文件仍是旧内容');
  ok(!fs.existsSync(atomicPath + '.tmp'), '写失败后 .tmp 已清理');
  eq(writeFail.calls.map((c) => c[0]), ['mkdirSync', 'writeFileSync', 'rmSync'], '写失败路径：不 rename、清理 tmp');
  // rename 失败：目标保持旧内容、抛原错误、临时文件被清理
  const renameFail = spyFs({ renameSync: () => { throw errWithCode('EIO: rename failed', 'EIO'); } });
  caught = null;
  try { writeJsonAtomic(atomicPath, { next: 2 }, { fs: renameFail.fs }); } catch (e) { caught = e; }
  ok(caught && caught.code === 'EIO', 'writeJsonAtomic rename 失败抛原始错误');
  eq(loadText(atomicPath), 'OLD-CONTENT', 'rename 失败时目标文件不被破坏');
  ok(!fs.existsSync(atomicPath + '.tmp'), 'rename 失败后 .tmp 已清理');
  eq(renameFail.calls.map((c) => c[0]), ['mkdirSync', 'writeFileSync', 'renameSync', 'rmSync'], 'rename 失败路径：写 tmp 后清理');
  // mkdir 失败：不写 tmp、不 rename、目标不动
  const mkdirFail = spyFs({ mkdirSync: () => { throw errWithCode('EACCES: mkdir denied', 'EACCES'); } });
  caught = null;
  try { writeJsonAtomic(atomicPath, { next: 3 }, { fs: mkdirFail.fs }); } catch (e) { caught = e; }
  ok(caught && caught.code === 'EACCES', 'writeJsonAtomic mkdir 失败抛原始错误');
  eq(loadText(atomicPath), 'OLD-CONTENT', 'mkdir 失败时目标不动');
  eq(mkdirFail.calls.map((c) => c[0]), ['mkdirSync'], 'mkdir 失败后不写 tmp 也不 rename');
  // writeReportAtomic 永远不抛：失败走 inject 的 log，返回 false
  const failLogs = [];
  const rfail = spyFs({ renameSync: () => { throw errWithCode('EIO: rename failed', 'EIO'); } });
  eq(writeReportAtomic(atomicPath, { next: 4 }, { fs: rfail.fs, log: (m) => failLogs.push(m) }), false, 'writeReportAtomic 失败返回 false');
  eq(failLogs, ['写重启报告失败：EIO: rename failed'], '失败日志文案保持旧实现');
  eq(loadText(atomicPath), 'OLD-CONTENT', 'writeReportAtomic 失败后旧报告仍完整');
  eq(writeReportAtomic(atomicPath, { ok: true }), true, 'writeReportAtomic 成功返回 true（默认真实 fs）');
  eq(loadText(atomicPath), JSON.stringify({ ok: true }, null, 2), '成功时写入 2 空格缩进 JSON');
  const circular = {};
  circular.self = circular;
  const circularLogs = [];
  eq(writeReportAtomic(atomicPath, circular, { log: (m) => circularLogs.push(m) }), false, '序列化失败也降级返回 false');
  ok(circularLogs.length === 1 && circularLogs[0].startsWith('写重启报告失败：'), '序列化失败同样写旧文案日志');
  eq(loadText(atomicPath), JSON.stringify({ ok: true }, null, 2), '序列化失败不破坏旧报告');
  // writeLockExclusive 也走 wx
  const exclPath = path.join(tmpRoot, 'exclusive.lock');
  writeLockExclusive(exclPath, '{"pid":1}');
  let exclErr = null;
  try { writeLockExclusive(exclPath, '{"pid":2}'); } catch (e) { exclErr = e; }
  ok(exclErr && exclErr.code === 'EEXIST', 'writeLockExclusive 第二次创建必抛 EEXIST');
  eq(loadText(exclPath), '{"pid":1}', '独占创建失败不覆盖已有锁');
  // createReportStore 小门面
  const storeDir = path.join(tmpRoot, 'store-state');
  const store = createReportStore({ stateDir: storeDir, fs: spyFs().fs });
  eq(store.path, path.join(storeDir, 'restart-all.json'), 'createReportStore 默认报告路径');
  eq(store.read(), null, '报告不存在 → null');
  eq(store.write({ x: 1 }), true, 'createReportStore 写成功');
  eq(store.read(), { x: 1 }, 'createReportStore 读回');
}

if (process.platform === 'win32') {
  console.log('## Windows PowerShell 进程归属夹具（假 cmdlet，绝不 Stop-Process）');
  {
    const winRoot = path.join(tmpRoot, 'win-ownership-fixture');
    const winScripts = prepareRestartFixture(winRoot);
    fs.writeFileSync(path.join(winRoot, 'config.json'), JSON.stringify({ consolePort: 3198, snowluma: { homeDir: 'E:\\Fixture Snow' } }), 'utf8');
    fs.mkdirSync(path.join(winRoot, 'state'), { recursive: true });
    fs.writeFileSync(path.join(winRoot, 'state', 'guard.lock'), '8102', 'utf8');
    const candidateFixture = path.join(winScripts, 'stop-candidates.ps1');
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
    [pscustomobject]@{ ProcessId = 8199; SessionId = -1; Name = 'DeepSeek Harness.exe'; CommandLine = '"DeepSeek Harness.exe"' }
    [pscustomobject]@{ ProcessId = 8107; SessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId; Name = 'DeepSeek Harness.exe'; CommandLine = '"DeepSeek Harness.exe"' }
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
      const preview = runFixturePowerShell(winRoot, 'stop-candidates.ps1', withDsh ? ['-WithDsh'] : []);
      const label = withDsh ? '（含 DSH）' : '（默认）';
      ok(preview.status === 0, '进程归属夹具退出码 0 ' + label, String(preview.stderr || '').trim().slice(0, 300));
      eq([...String(preview.stdout || '').matchAll(/\[dry\] pid=(\d+)/g)].map(m => Number(m[1])).sort((a, b) => a - b),
        [8101, 8102, 8103, ...(withDsh ? [8107] : []), 8108, 8109, 8110], '只选择启动本项目的进程 ' + label);
      ok(/\[skip\].*3198.*8105/.test(preview.stdout), '配置端口由外部进程占用时只报告 ' + label);
      ok(preview.stdout.indexOf('pid=8102') < preview.stdout.indexOf('pid=8101'), '先停守护再停桥接 ' + label);
    }
    const comfyList = runFixturePowerShell(winRoot, 'stop-candidates.ps1', ['-ListComfy']);
    let comfyIds = null;
    try { comfyIds = JSON.parse(String(comfyList.stdout || '').trim()); } catch { comfyIds = null; }
    eq(Array.isArray(comfyIds) ? sortNums(comfyIds) : comfyIds, [8109, 8110], '守护的 ComfyUI 探针识别 venv 启动器和实际监听进程');
    ok(comfyList.status === 0, 'ComfyUI 列表夹具退出码 0', String(comfyList.stderr || '').trim().slice(0, 300));
  }

  console.log('## 端口占用集成：夹具空操作停止脚本 + 启动哨兵（非 dry-run 也绝不启停真实服务）');
  {
    const blockedRoot = path.join(tmpRoot, 'blocked-port-fixture');
    const blockedScripts = prepareRestartFixture(blockedRoot);
    const startProof = writeStartSentinel(blockedRoot);
    const listener = net.createServer((socket) => socket.end());
    await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve); });
    try {
      const port = listener.address().port;
      const restartPath = path.join(blockedScripts, 'restart-all.mjs');
      fs.writeFileSync(path.join(blockedScripts,'dsh-supervisor.mjs'),'export async function desktopPid(){return 0} export function desktopActivation(){}');
      const original = loadText(restartPath);
      let patched = original.replace(/export const STOP_PORTS = [^;]+;/, 'export const STOP_PORTS = [' + port + '];');
      patched = patched.replace('export const RELEASE_WAIT_MS = 45_000;', 'export const RELEASE_WAIT_MS = 60;');
      patched = patched.replace('const FORCE_WAIT_MS = 10_000;', 'const FORCE_WAIT_MS = 60;');
      ok(patched.includes('export const STOP_PORTS = [' + port + '];'), '夹具 STOP_PORTS 已替换为合成端口');
      ok(patched.includes('export const RELEASE_WAIT_MS = 60;') && patched.includes('const FORCE_WAIT_MS = 60;'), '夹具等待时间已缩短（只改副本）');
      fs.writeFileSync(restartPath, patched, 'utf8');
      fs.writeFileSync(path.join(blockedRoot, 'config.json'), JSON.stringify({ consolePort: port }), 'utf8');
      fs.writeFileSync(path.join(blockedScripts, 'stop-all.ps1'), 'exit 0\n', 'utf8');
      const blocked = runFixtureOrchestrator(blockedRoot, ['--json'], { allowBlockedPortFixture: true, timeout: 30_000 });
      let failure = null;
      try { failure = JSON.parse(String(blocked.stdout || '').trim()); } catch { failure = null; }
      ok(blocked.status === 1 && failure?.result === 'failed', '端口占用时整轮明确失败（退出码 1）', blocked.error?.message || String(blocked.stderr || '').slice(0, 300));
      eq(failure?.phase, 'done', '受阻报告 phase=done');
      eq(failure?.dryRun, false, '受阻报告 dryRun=false（明确走的是非 dry-run 分支）');
      eq(JSON.parse(loadText(path.join(blockedRoot, 'state', 'restart-all.json'))), failure, '正式重启仍按原路径写入报告');
      ok(failure?.startScript?.ok === false && failure?.startScript?.skipped === true, '报告 startScript 明确标记 ok=false / skipped=true');
      ok(!fs.existsSync(startProof), '端口占用时不调用启动脚本（启动哨兵无痕）');
      eq(failure?.services?.find(s => s.key === 'bridge')?.stop, 'timeout', '被占用端口在报告中标为停止超时');
      ok(Array.isArray(failure?.services) && failure.services.length > 0 && failure.services.every(s => s.start === 'skipped'), '所有服务 start 均为 skipped');
      ok(Array.isArray(failure?.warnings) && failure.warnings.some(w => String(w).includes(String(port))), 'warnings 指出仍被占用的合成端口');
      ok(!fs.existsSync(path.join(blockedRoot, 'state', 'restart-all.lock')), '受阻退出后夹具锁已释放');
    } finally {
      await new Promise((resolve) => listener.close(resolve));
    }
  }
} else {
  console.log('## Windows 专属夹具：非 Windows 平台跳过（dry-run 等跨平台部分已执行）');
}

console.log('## 桥接侧：没有守护窗口时不能裸退（源码存在时检查）');
{
  const bridgePath = path.join(ROOT, 'src', 'bridge.js');
  if (fs.existsSync(bridgePath)) {
    const bridgeSrc = loadText(bridgePath);
    const runtimeSrc = loadText(path.join(ROOT, 'src', 'bridge-runtime.js'));
    const restartRoute = loadText(path.join(ROOT, 'src', 'console', 'restart.js'));
    ok(/import \{ guardAlreadyRunning \} from '\.\.\/guard\.mjs'/.test(bridgeSrc), '复用守护的进程归属检查');
    ok(/if \(!guardAlreadyRunning\(\)\)/.test(restartRoute), '/api/restart 先确认本项目守护再退出');
    ok(/upgraded: true/.test(restartRoute), '无守护时升级成安全重启（前端可识别 upgraded）');
    ok(/armRestartTask\('bridge', upgradedAttempt\)/.test(restartRoute), '升级路径将本次编号传给计划任务');
    ok(/function restartTaskRegistered\(\)/.test(runtimeSrc), '计划任务注册状态有统一检测');
  } else {
    console.log('  SKIP src/bridge.js 不在本单只读快照内（非本单交付范围）');
  }
}

cleanupTmp();
console.log(bad === 0 ? '\n全部通过' : '\n' + bad + ' 项失败');
if (bad > 0) process.exit(1);
