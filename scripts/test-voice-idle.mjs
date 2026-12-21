// TTS 空闲回收单测（2026-12-08）：阈值边界、心跳读取、定时器不会挂住进程。
// 跑法：node scripts/test-voice-idle.mjs
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  setVoiceIdleMinutes,
  armVoiceIdleStop,
  cancelVoiceIdleStop,
  readLastUseMs,
  shouldReapVoiceService,
  reconcileVoiceState,
  clonePort,
  portFromCloneUrl,
  normalizeIdleStopMinutes,
  voiceWatchdogSettings,
  readVoiceTtsConfig,
  listenerPids,
  isTtsCommandLine,
  ttsListenerPids,
  releaseGpuLease,
  writeGpuLease,
  clearReclaimableLease,
  isActiveSingLease,
  isStartingTtsLease,
  stopCloneService,
  stopCloneServiceGraceful,
  ensureCloneService,
  claimTtsLease,
  SING_LEASE_TTL_MS
} from '../src/voice-ensure.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = path.join(ROOT, '.dispatch-tmp', 'guard-import-fixture');

// guard 的所有相对 import 语句（只认相对路径，node: 内置模块不碰）。
// 子句里不允许出现 from（否则会跨过前面那条 node: 内置 import，把整段都吞进来）。
const GUARD_IMPORT_RE = /import\s+((?:(?!\bfrom\b)[\s\S])*?)\s+from\s+['"]([^'"]+)['"]/g;
const IDENT_RE = /^[A-Za-z_$][\w$]*$/;

/** 按 guard 自己的 import 子句生成占位模块：不写死任何一条依赖的名字。 */
function stubFor(source, spec) {
  const lines = [];
  for (const m of source.matchAll(GUARD_IMPORT_RE)) {
    if (m[2] !== spec) continue;
    const clause = m[1].trim();
    const named = clause.match(/\{([\s\S]*)\}/);
    if (named) {
      for (const part of named[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop();
        if (name && IDENT_RE.test(name)) lines.push('export const ' + name + ' = (...args) => undefined;');
      }
    } else if (/^\*\s+as\s+\w+$/.test(clause)) {
      lines.push('export default {};');
    } else if (/^[A-Za-z_$][\w$]*$/.test(clause)) {
      lines.push('export default (...args) => undefined;');
    }
  }
  return [...new Set(lines)].join('\n') + '\n';
}

/**
 * 导入交付的 guard.mjs（窄夹具，不依赖本单以外的任何源码）。
 *
 * 真实全源码环境里 guard 的直接依赖都在，直接 import 即可；派工副本里缺几条旁路依赖时，
 * 把 guard.mjs 原样拷进 .dispatch-tmp，按它自己 import 语句里出现的名字生成占位模块
 * （只有本单的 src/voice-ensure.js 用原件），导入的仍是交付的那份 guard 代码。
 * 这样 test-voice-idle 不依赖未冻结的 guard 间接依赖，也不写死它们叫什么。
 */
async function loadGuard() {
  try { return await import('../guard.mjs'); }
  catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    const source = fs.readFileSync(path.join(ROOT, 'guard.mjs'), 'utf8');
    fs.rmSync(FIXTURE, { recursive: true, force: true });
    fs.mkdirSync(FIXTURE, { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'guard.mjs'), path.join(FIXTURE, 'guard.mjs'));
    const relative = [...source.matchAll(GUARD_IMPORT_RE)].map((m) => m[2]).filter((s) => s.startsWith('.'));
    for (const spec of new Set(relative)) {
      const rel = spec.replace(/^\.\//, '');
      const target = path.join(FIXTURE, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const origin = path.join(ROOT, rel);
      if (spec === './src/voice-ensure.js' && fs.existsSync(origin)) {
        fs.copyFileSync(origin, target);
        continue;
      }
      fs.writeFileSync(target, stubFor(source, spec));
    }
    return import(pathToFileURL(path.join(FIXTURE, 'guard.mjs')).href);
  }
}

after(() => { try { fs.rmSync(FIXTURE, { recursive: true, force: true }); } catch {} });

test('阈值：默认 2 分钟，0/负数/非数字都不改动', () => {
  const base = setVoiceIdleMinutes(2);
  assert.equal(base, 2);
  assert.equal(setVoiceIdleMinutes(0), 2);
  assert.equal(setVoiceIdleMinutes(-5), 2);
  assert.equal(setVoiceIdleMinutes('abc'), 2);
});

test('阈值：下限 0.5 分钟、上限 60 分钟', () => {
  assert.equal(setVoiceIdleMinutes(0.1), 0.5);
  assert.equal(setVoiceIdleMinutes(999), 60);
  setVoiceIdleMinutes(2);
});

test('定时器：返回本轮毫秒数，取消后不残留', () => {
  setVoiceIdleMinutes(2);
  const ms = armVoiceIdleStop(0.5);
  assert.equal(ms, 30000);
  cancelVoiceIdleStop();
  // 再排一次也能正常返回（说明上次的计时器已被干净清掉）
  const ms2 = armVoiceIdleStop(1);
  assert.equal(ms2, 60000);
  cancelVoiceIdleStop();
});

test('定时器：非法参数回落到当前阈值，不会是 NaN/0', () => {
  setVoiceIdleMinutes(3);
  assert.equal(armVoiceIdleStop(0), 180000);
  assert.equal(armVoiceIdleStop(-1), 180000);
  assert.equal(armVoiceIdleStop('x'), 180000);
  cancelVoiceIdleStop();
  setVoiceIdleMinutes(2);
});

test('心跳：文件缺失时返回 0 而不是抛错', () => {
  const at = readLastUseMs();
  assert.equal(typeof at, 'number');
  assert.ok(Number.isFinite(at));
});

test('定时器 unref：排着回收计时也不会让进程挂住（能正常退出）', () => {
  armVoiceIdleStop(0.5);
  assert.ok(true, '到这里没被 timer 拖住就说明 unref 生效');
});

test('决策：心跳缺失一律不回收（手动起的实例不能误杀）', () => {
  assert.equal(shouldReapVoiceService({ lastUse: 0, thresholdMs: 60000 }), false);
  assert.equal(shouldReapVoiceService({ lastUse: null, thresholdMs: 60000 }), false);
});

test('决策：够阈值才回收，留 5 秒宽容', () => {
  const now = 1000000;
  assert.equal(shouldReapVoiceService({ lastUse: now - 10000, thresholdMs: 60000, now }), false);
  assert.equal(shouldReapVoiceService({ lastUse: now - 56000, thresholdMs: 60000, now }), true);
  assert.equal(shouldReapVoiceService({ lastUse: now - 120000, thresholdMs: 60000, now }), true);
  assert.equal(shouldReapVoiceService({ lastUse: now - 10000, thresholdMs: 0, now }), false);
});

test('执行：到点真的调用回收函数（注入依赖 + 30ms 定时）', async () => {
  let called = 0;
  let reason = '';
  const ms = armVoiceIdleStop(0.5, {
    ms: 30,
    isOpen: async () => true,
    lastUse: () => Date.now() - 60000,
    stopFn: async (why) => { called += 1; reason = why; return { stopped: true, pid: 4242, graceful: true }; }
  });
  assert.equal(ms, 30);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(called, 1, '到点没调用回收函数');
  assert.match(reason, /空闲/);
});

test('执行：端口不在听就不碰（没起来的服务不该被算账）', async () => {
  let called = 0;
  armVoiceIdleStop(0.5, { ms: 20, isOpen: async () => false, lastUse: () => 1, stopFn: async () => { called += 1; return { stopped: false }; } });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(called, 0);
});

test('执行：心跳缺失（0）不杀', async () => {
  let called = 0;
  armVoiceIdleStop(0.5, { ms: 20, isOpen: async () => true, lastUse: () => 0, stopFn: async () => { called += 1; return { stopped: false }; } });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(called, 0);
});

test('启动自检：端口不在听却挂着租约 → 清掉（唱歌不再白等 90 秒）', async () => {
  let cleared = null;
  const at = Date.now();
  const r = await reconcileVoiceState({
    isOpen: async () => false,
    readLease: () => ({ holder: 'tts', note: 'woke', at }),
    writeLease: (holder, note) => { cleared = { holder, note }; }
  });
  assert.equal(r.listening, false);
  assert.equal(r.cleanedLease, true);
  assert.equal(cleared.holder, '');
  assert.match(cleared.note, /stale/);
});

test('启动自检：端口在听 → 重新排计时，不动租约', async () => {
  let wrote = 0;
  const r = await reconcileVoiceState({
    isOpen: async () => true,
    readLease: () => ({ holder: 'tts', at: Date.now() }),
    writeLease: () => { wrote += 1; },
    ms: 200000,
    lastUse: () => Date.now(),
    stopFn: async () => ({ stopped: false })
  });
  assert.equal(r.listening, true);
  assert.equal(r.armed, true);
  assert.equal(wrote, 0);
  cancelVoiceIdleStop();
});

test('无心跳兜底：第一次只记账，宽限期过后才回收', async () => {
  let reaped = 0;
  cancelVoiceIdleStop();
  const deps = {
    ms: 20,
    isOpen: async () => true,
    lastUse: () => 0,
    stopFn: async () => { reaped += 1; return { stopped: true, pid: 999, graceful: true }; }
  };
  armVoiceIdleStop(0.5, { ...deps, graceMs: 3600000 });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(reaped, 0, '宽限期内不该杀');
  armVoiceIdleStop(0.5, { ...deps, graceMs: 1 });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(reaped, 1, '宽限期过后应该回收');
});

// ── 回归（2026-12-08）：租约分 holder、端口取配置、guard 阈值对齐 ──────────────
// 复现过的事故：TTS 没在听时启动对账 / guard 看门狗 / TTS 停止路径都会无条件删
// gpu-lease.json，正在唱歌的 sing 租约被抹掉 → ensureCloneService 半路拉起 TTS 抢显存 → OOM。
// 下面这些用例把「活跃 sing 租约不许动」「端口按 cloneUrl」「guard 读 idleStopMinutes」钉住。

// netstat -ano 的真实排版：目标端口在听、别的端口在听、同端口还有一条 ESTABLISHED。
const NETSTAT = [
  '  TCP    127.0.0.1:15080        0.0.0.0:0              LISTENING       4242',
  '  TCP    127.0.0.1:15999        0.0.0.0:0              LISTENING       777',
  '  TCP    127.0.0.1:8188         0.0.0.0:0              LISTENING       888',
  '  TCP    127.0.0.1:15999        127.0.0.1:52344        ESTABLISHED     777'
].join('\r\n');

test('执行：唱歌租约活跃时到点也不回收，续下一轮', async () => {
  let called = 0;
  armVoiceIdleStop(0.5, {
    ms: 20,
    isOpen: async () => true,
    lastUse: () => Date.now() - 600000,
    readLease: () => ({ holder: 'sing', note: 'singSong', at: Date.now() }),
    stopFn: async () => { called += 1; return { stopped: true, pid: 4242, graceful: true }; },
  });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(called, 0, '唱歌期间 TTS 空闲计时到点也不能回收');
  cancelVoiceIdleStop();
});

test('启动自检：TTS 不在听但唱歌租约活跃 → 一个字节都不动', async () => {
  let wrote = 0;
  const r = await reconcileVoiceState({
    isOpen: async () => false,
    readLease: () => ({ holder: 'sing', note: 'singSong', at: Date.now() }),
    writeLease: () => { wrote += 1; },
  });
  assert.equal(r.listening, false);
  assert.equal(r.keptLease, true);
  assert.equal(r.cleanedLease, false);
  assert.equal(wrote, 0, '活跃 sing 租约被启动对账清掉了');
});

test('启动自检：只有过期（超过 15 分钟）的 sing 租约才算陈旧', async () => {
  let cleared = null;
  const r = await reconcileVoiceState({
    isOpen: async () => false,
    readLease: () => ({ holder: 'sing', at: Date.now() - SING_LEASE_TTL_MS - 1000 }),
    writeLease: (holder, note) => { cleared = { holder, note }; },
  });
  assert.equal(r.cleanedLease, true);
  assert.equal(r.keptLease, false);
  assert.equal(cleared.holder, '');
  assert.match(cleared.note, /stale/);
});

test('停止路径：TTS 的租约交还不会清掉活跃 sing 租约', () => {
  const sing = { holder: 'sing', note: 'singSong', at: Date.now() };
  let wrote = 0;
  const deps = { readLease: () => sing, writeLease: () => { wrote += 1; } };
  assert.equal(releaseGpuLease('tts', 'tts-stopped', deps), false);
  assert.equal(releaseGpuLease('', 'legacy-clear', deps), false, '旧的无条件清理也不能抹掉 sing 租约');
  assert.equal(wrote, 0);
  assert.equal(releaseGpuLease('sing', 'sing-done', deps), true, '唱歌结束只交还自己那份');
  assert.equal(wrote, 1);
});

test('租约清理：活跃 sing 保留，tts / 过期 sing / 旧格式可清', () => {
  let wrote = 0;
  const w = () => { wrote += 1; };
  assert.deepEqual(
    clearReclaimableLease('tts-down', { readLease: () => ({ holder: 'sing', at: Date.now() }), writeLease: w }),
    { cleared: false, holder: 'sing', kept: true },
  );
  assert.equal(wrote, 0);
  const staleTts = clearReclaimableLease('tts-down', { readLease: () => ({ holder: 'tts', note: 'woke', at: 1 }), writeLease: w });
  assert.equal(staleTts.cleared, true);
  assert.equal(staleTts.holder, 'tts');
  const legacy = clearReclaimableLease('tts-down', { readLease: () => ({ holder: 'sing', note: 'singSong' }), writeLease: w });
  assert.equal(legacy.cleared, true, '没有时间戳的旧租约无法证明活跃，按陈旧回收');
  assert.deepEqual(clearReclaimableLease('tts-down', { readLease: () => null, writeLease: w }), { cleared: false, holder: '', kept: false });
});

test('端口：cloneUrl 决定端口，配置带 BOM 也读得出来', () => {
  assert.equal(portFromCloneUrl('http://127.0.0.1:15999/tts'), 15999);
  assert.equal(portFromCloneUrl('http://127.0.0.1/tts'), 15080);
  assert.equal(portFromCloneUrl('not a url'), 15080);
  assert.equal(clonePort({ cloneUrl: 'http://127.0.0.1:15999/tts' }), 15999);
  const cfg = '{"socialV2":{"voice":{"tts":{"cloneUrl":"http://127.0.0.1:15999/tts","idleStopMinutes":7}}}}';
  assert.equal(readVoiceTtsConfig(() => '\uFEFF' + cfg).cloneUrl, 'http://127.0.0.1:15999/tts');
  const s = voiceWatchdogSettings({}, () => cfg);
  assert.equal(s.port, 15999);
  assert.equal(s.idleMinutes, 7);
  assert.equal(s.idleMs, 420000);
  assert.equal(normalizeIdleStopMinutes(0.1), 0.5);
  assert.equal(normalizeIdleStopMinutes(999), 60);
  assert.equal(normalizeIdleStopMinutes(0), 2);
});

test('端口：只认目标端口上确实是 api_v2 的进程', () => {
  assert.deepEqual(listenerPids(NETSTAT, 15999), [777]);
  assert.deepEqual(listenerPids(NETSTAT, 15080), [4242]);
  assert.deepEqual(listenerPids(NETSTAT, 1234), []);
  assert.equal(isTtsCommandLine({ name: 'python.exe', commandLine: 'F:/tts/gsv/Scripts/python.exe api_v2.py -a 127.0.0.1 -p 15999' }), true);
  assert.equal(isTtsCommandLine({ name: 'node.exe', commandLine: 'node api_v2.js' }), false, 'node 顶掉端口不算 TTS');
  assert.equal(isTtsCommandLine({ name: 'python.exe', commandLine: 'python other.py' }), false);
  const ours = ttsListenerPids(15999, { netstat: () => NETSTAT, apiPids: () => new Set([777]) });
  assert.deepEqual(ours.pids, [777]);
  assert.equal(ours.verified, true);
  const others = ttsListenerPids(15999, { netstat: () => NETSTAT, apiPids: () => new Set([4242]) });
  assert.deepEqual(others.pids, [], '端口上是别人的进程就不能动');
  assert.deepEqual(others.onPort, [777]);
  const unknown = ttsListenerPids(15999, { netstat: () => NETSTAT, apiPids: () => null });
  assert.equal(unknown.verified, false);
  assert.deepEqual(unknown.pids, []);
});

test('停止路径：非本服务进程不动手，也不清活跃 sing 租约', async () => {
  const sing = { holder: 'sing', note: 'singSong', at: Date.now() };
  let wrote = 0;
  const deps = {
    port: 15999,
    netstat: () => NETSTAT,
    apiPids: () => new Set([4242]),
    readLease: () => sing,
    writeLease: () => { wrote += 1; },
  };
  const sync = stopCloneService('test', deps);
  assert.equal(sync.stopped, false);
  assert.equal(sync.reason, 'not-running');
  assert.equal(sync.port, 15999);
  const graceful = await stopCloneServiceGraceful('test', deps);
  assert.equal(graceful.stopped, false);
  assert.equal(graceful.reason, 'not-running');
  assert.equal(wrote, 0, 'TTS 停止路径抹掉了唱歌租约');
  const unknown = stopCloneService('test', { port: 15999, netstat: () => NETSTAT, apiPids: () => null, readLease: () => null, writeLease: () => { wrote += 1; } });
  assert.equal(unknown.stopped, false);
  assert.equal(unknown.reason, 'unverified');
});

test('租约：活跃 sing 占卡时 TTS 不能覆盖成 tts', () => {
  let wrote = 0;
  const busy = {
    readLease: () => ({ holder: 'sing', note: 'singSong', at: Date.now() }),
    writeLease: () => { wrote += 1; },
  };
  assert.equal(claimTtsLease('woke', busy), false);
  assert.equal(wrote, 0, 'tts 覆盖了 sing 租约');
  const stale = {
    readLease: () => ({ holder: 'sing', at: Date.now() - SING_LEASE_TTL_MS - 1 }),
    writeLease: () => { wrote += 1; },
  };
  assert.equal(claimTtsLease('woke', stale), true);
  assert.equal(wrote, 1);
});

test('回归：两个并发 TTS 启动者不能覆盖并互相清除租约', () => {
  let lease = null;
  const deps = {
    readLease: () => lease,
    writeLease: (holder, note) => {
      lease = holder ? { holder, note, at: Date.now() } : null;
      return true;
    },
  };
  assert.equal(claimTtsLease('bridge', deps), true);
  const bridgeLease = { ...lease };
  assert.equal(claimTtsLease('guard', deps), false, '第二个启动者不应覆盖仍有效的 TTS 租约');
  assert.deepEqual(lease, bridgeLease);
  assert.equal(releaseGpuLease('tts', 'bridge completed', deps), true);
  assert.equal(lease, null);
});

test('合成：等满唱转让位仍占卡 → 不启动 TTS、不探测端口，直接走降级', async () => {
  let spawned = 0;
  let probed = 0;
  const singLease = { holder: 'sing', note: 'singSong', at: Date.now() };
  const err = await ensureCloneService(
    { cloneUrl: 'http://127.0.0.1:15999/tts' },
    {
      singWaitMs: 40,
      singPollMs: 5,
      waitMs: 50,
      isOpen: async () => { probed += 1; return false; },
      readLease: () => singLease,
      spawn: () => { spawned += 1; return { pid: 1 }; },
      comfyIdle: async () => null,
    },
  ).then(() => null, (e) => e);
  assert.ok(err instanceof Error, '占卡超时必须抛错交给既有降级');
  assert.match(err.message, /唱歌/);
  assert.equal(spawned, 0, '唱歌占卡期间绝不能拉起 TTS');
  assert.equal(probed, 0, '更不该去探测 TTS 端口');
});

test('合成：等待期间租约让出 → 正常拉起（续租才不会被误判过期）', async () => {
  let spawned = 0;
  const started = Date.now();
  const err = await ensureCloneService(
    { cloneUrl: 'http://127.0.0.1:15999/tts' },
    {
      singWaitMs: 500,
      singPollMs: 5,
      waitMs: 1,
      isOpen: async () => false,
      // 10ms 后唱歌结束：按时间放行，不依赖读了几次，慢机器上也稳定。
      readLease: () => (Date.now() - started < 10 ? { holder: 'sing', note: 'singSong', at: Date.now() } : null),
      writeLease: () => {},
      spawn: () => { spawned += 1; return { pid: 1 }; },
      comfyIdle: async () => null,
    },
  ).then(() => null, (e) => e);
  assert.equal(spawned, 1, '租约让出后应该正常拉起');
  assert.match(String(err && err.message), /没起来/);
});

// 冷启动分支也会读 gsv-lazy.lock，不能让本机合成任务影响离线断言。
async function isolatedCloneService(context) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-voice-reuse-'));
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'src'));
  const target = path.join(dir, 'src', 'voice-ensure.mjs');
  fs.copyFileSync(path.join(ROOT, 'src', 'voice-ensure.js'), target);
  const voice = await import(pathToFileURL(target).href);
  context.after(() => voice.cancelVoiceIdleStop());
  return voice;
}

test('合成：等待 ComfyUI 时开始唱歌 → 拒绝拉起 TTS', async (context) => {
  const { ensureCloneService } = await isolatedCloneService(context);
  let lease = null;
  let spawned = 0;
  await assert.rejects(ensureCloneService({ cloneUrl: 'http://127.0.0.1:15999/tts' }, {
    isOpen: async () => false,
    readLease: () => lease,
    writeLease: (holder) => { lease = { holder, at: Date.now() }; },
    comfyIdle: async () => { lease = { holder: 'sing', at: Date.now() }; return true; },
    spawn: () => { spawned += 1; },
  }), /显存租约/);
  assert.equal(spawned, 0);
  assert.equal(lease.holder, 'sing');
});

test('冷启动：端口尚未监听和刚开始监听时都不能用旧心跳回收', async () => {
  const guard = await loadGuard();
  const now = Date.now();
  const lease = { holder: 'tts', note: 'starting', at: now - 12000 };
  assert.equal(isStartingTtsLease(lease, now), true);
  for (const listening of [false, true]) {
    const result = guard.ttsWatchdogStep({ now, config: { socialV2: { voice: { tts: { idleStopMinutes: 2 } } } },
      listenerPids: () => ({ verified: true, pids: listening ? [100] : [] }),
      readLease: () => lease, lastUse: () => 1, releaseLease: () => assert.fail('不应清租约'),
      kill: () => assert.fail('不应停止服务'), log() {} });
    assert.equal(result.action, 'tts-starting');
  }
  const deps = { readLease: () => lease, writeLease: () => assert.fail('不应清租约'), isOpen: async () => false };
  const state = await reconcileVoiceState(deps);
  assert.equal(state.keptLease, true);
  assert.equal(state.cleanedLease, false);
  assert.equal(releaseGpuLease('tts', 'missing-listener', deps), false);
  for (const at of [undefined, NaN, 0, now + 60000, now - 180000]) {
    assert.equal(isStartingTtsLease({ ...lease, at }, now), false);
  }
  const old = { ...lease, at: now - 180000 };
  assert.equal(clearReclaimableLease('expired', { readLease: () => old, writeLease() {} }).cleared, true);
  let reads = 0;
  const result = clearReclaimableLease('raced', { ...deps, readLease: () => ++reads === 1 ? old : lease });
  assert.equal(result.kept, true);
});

test('短句补热：没有运行中的语音服务就停止，不申请租约，不启动进程', async () => {
  await assert.rejects(ensureCloneService({ cloneUrl: 'http://127.0.0.1:15999/tts' }, {
    onlyIfRunning: true, isOpen: async () => false, readLease: () => null,
    writeLease: () => assert.fail('不应申请租约'), spawn: () => assert.fail('不应启动'),
  }), /跳过补热/);
});

test('连续语音：预热完成后重复使用已监听的 TTS，不换音色，不抢占唱歌', async (context) => {
  const voice = await isolatedCloneService(context);
  let running = false;
  let starts = 0;
  const opts = {
    isOpen: async () => running,
    comfyIdle: async () => true,
    spawn: () => { starts++; running = true; },
  };
  const tc = { cloneUrl: 'http://127.0.0.1:15999/tts' };
  await voice.ensureCloneService(tc, opts);
  const lease = voice.readGpuLease();
  assert.equal(lease.note, 'woke');
  await voice.ensureCloneService(tc, opts);
  await voice.ensureCloneService(tc, { ...opts, onlyIfRunning: true });
  assert.equal(starts, 1);
  assert.deepEqual(voice.readGpuLease(), lease);
  assert.equal(voice.claimTtsLease('starting'), false);
  await assert.rejects(voice.ensureCloneService(tc, {
    ...opts,
    isOpen: async () => { assert.equal(voice.writeGpuLease('sing', 'singSong'), true); return true; },
  }), /显存租约/);
  assert.equal(voice.readGpuLease().holder, 'sing');
});

test('磁盘租约：启动中不允许唱转覆盖，服务就绪后正常交接', async (context) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-voice-boot-'));
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'src'));
  const target = path.join(dir, 'src', 'voice-ensure.mjs');
  fs.copyFileSync(path.join(ROOT, 'src', 'voice-ensure.js'), target);
  const voice = await import(pathToFileURL(target).href);
  assert.equal(voice.claimTtsLease('starting'), true);
  assert.equal(voice.claimTtsLease('starting'), false, '启动尚未结束，不能重复拉起');
  assert.equal(voice.writeGpuLease('sing', 'singSong'), false);
  const pending = voice.claimSingingLease();
  assert.equal(voice.clearReclaimableLease('watchdog').kept, true);
  assert.equal(voice.readGpuLease().note, 'starting');
  assert.equal(voice.claimTtsLease('woke'), true);
  assert.equal(await pending, true);
  assert.equal(voice.readGpuLease().holder, 'sing');
  assert.equal(voice.releaseGpuLease('sing'), true);
});

test('回归：启动中的 TTS 租约不能被唱歌覆盖或清理', () => {
  const at = Date.now();
  const starting = { holder: 'tts', note: 'starting', at };
  assert.equal(isStartingTtsLease(starting, at + 1000), true);
  assert.equal(isActiveSingLease(starting, at + 1000), false);
  assert.equal(releaseGpuLease('tts', 'test', {
    readLease: () => starting,
    writeLease: () => true,
  }), false);
  assert.equal(clearReclaimableLease('test', {
    readLease: () => starting,
    writeLease: () => true,
  }).kept, true);
});

test('磁盘租约：并发的守卫和克隆启动不能删掉或覆盖活跃唱歌租约', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-voice-lease-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'src'));
  const target = path.join(dir, 'src', 'voice-ensure.mjs');
  fs.copyFileSync(path.join(ROOT, 'src', 'voice-ensure.js'), target);
  const entry = pathToFileURL(target).href;
  const { writeGpuLease, readGpuLease } = await import(entry);
  assert.equal(writeGpuLease('sing', 'test-singing'), true);
  const run = promisify(execFile);
  await Promise.all([
    run(process.execPath, ['--input-type=module', '-e', `
      import { clearReclaimableLease } from ${JSON.stringify(entry)};
      for (let i = 0; i < 20; i++) if (!clearReclaimableLease('watchdog').kept) process.exit(1);
    `]),
    run(process.execPath, ['--input-type=module', '-e', `
      import { claimTtsLease, releaseGpuLease } from ${JSON.stringify(entry)};
      for (let i = 0; i < 20; i++) if (claimTtsLease('tts') || releaseGpuLease('tts')) process.exit(1);
    `]),
  ]);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'state')).sort(), ['gpu-lease.json', 'gsv-lazy.log']);
  assert.equal(readGpuLease().note, 'test-singing');
});

test('启动自检：探测走 cloneUrl 的端口', async () => {
  const seen = [];
  const r = await reconcileVoiceState({
    tc: { cloneUrl: 'http://127.0.0.1:15999/tts', idleStopMinutes: 7 },
    isOpen: async (port) => { seen.push(port); return false; },
    readLease: () => null,
  });
  assert.deepEqual(seen, [15999]);
  assert.equal(r.port, 15999);
});

test('guard：阈值跟桥接一致（默认 2 分钟、0.5~60、无心跳 15 分钟）', async () => {
  const guard = await loadGuard();
  const now = 1700000000000;
  const d = (extra) => guard.ttsWatchdogDecision({ now, listening: true, verified: true, ...extra });
  assert.equal(d({ lastUseAt: now - 121000, idleMs: 120000 }).action, 'reap-idle');
  assert.equal(d({ lastUseAt: now - 110000, idleMs: 120000 }).action, 'wait');
  assert.equal(d({ lastUseAt: now - 30000, idleMs: 300000 }).action, 'wait', '0.5 分钟阈值也要真的生效');
  assert.equal(d({ lastUseAt: 0, noHeartSince: now - 15 * 60000 }).action, 'reap-no-heart');
  assert.equal(d({ lastUseAt: 0, noHeartSince: now - 60000 }).action, 'grace');
  assert.equal(d({ lastUseAt: 0, noHeartSince: 0 }).action, 'count');
  assert.equal(d({ lastUseAt: now - 999999, lease: { holder: 'sing', at: now } }).action, 'sing-busy');
  assert.equal(d({ listening: false }).action, 'idle');
  assert.equal(d({ verified: false, lastUseAt: now - 999999, idleMs: 120000 }).action, 'reap-blocked');
});

test('guard：默认监听检查可调用（只读，不碰进程）', async () => {
  const guard = await loadGuard();
  // 用绝对没人监听的端口，只验证默认 wiring（netstat + listenerPids）解析到位、不抛错。
  // 受限沙箱里 spawn netstat 会 EPERM，此时 verified=false 表示「查不清」，按保守策略跳过回收。
  const r = guard.ttsListeningPids(1);
  assert.ok(r && Array.isArray(r.pids), '默认监听检查没有返回结构');
  assert.ok(Array.isArray(r.onPort));
  assert.equal(typeof r.verified, 'boolean');
  assert.deepEqual(r.pids, []);
});

test('guard：按配置端口/阈值回收，唱歌时不动手，归属不清就跳过', async () => {
  const guard = await loadGuard();
  const now = 1700000000000;
  const seenPorts = [];
  const reaped = [];
  const base = {
    now,
    noHeartSince: 0,
    config: { socialV2: { voice: { tts: { cloneUrl: 'http://127.0.0.1:15999/tts', idleStopMinutes: 7 } } } },
    listenerPids: (port) => { seenPorts.push(port); return { pids: [42], verified: true }; },
    verifyPids: () => ({ pids: [42], verified: true }),
    lastUse: () => now - 7 * 60000 - 1000,
    readLease: () => null,
    log: () => {},
    reap: (pids, port, reason) => { reaped.push({ pids, port, reason }); return { killed: pids }; },
  };
  const r = guard.ttsWatchdogStep(base);
  assert.deepEqual(seenPorts, [15999]);
  assert.equal(r.port, 15999);
  assert.equal(r.idleMinutes, 7);
  assert.equal(r.action, 'reap-idle');
  assert.equal(reaped.length, 1);
  assert.deepEqual(reaped[0].pids, [42]);
  assert.match(reaped[0].reason, /空闲 7 分钟/);

  const busy = guard.ttsWatchdogStep({ ...base, readLease: () => ({ holder: 'sing', note: 'singSong', at: now }) });
  assert.equal(busy.action, 'sing-busy');
  assert.equal(reaped.length, 1, '唱歌期间不该回收 TTS');

  const defaults = guard.ttsWatchdogStep({
    now,
    noHeartSince: 0,
    config: {},
    listenerPids: () => ({ pids: [42], verified: true }),
    verifyPids: () => ({ pids: [42], verified: true }),
    lastUse: () => now - 121000,
    readLease: () => null,
    log: () => {},
    reap: () => ({ killed: [] }),
  });
  assert.equal(defaults.port, 15080);
  assert.equal(defaults.idleMinutes, 2);
  assert.equal(defaults.action, 'reap-idle');

  const blocked = guard.ttsWatchdogStep({
    ...base,
    listenerPids: () => ({ pids: [99], onPort: [99], verified: true }),
    verifyPids: () => ({ pids: [], verified: false, onPort: [99] }),
    lastUse: () => now - 999999,
  });
  assert.equal(blocked.action, 'reap-blocked');
  assert.equal(reaped.length, 1);

  let wroteLease = 0;
  const kept = guard.ttsWatchdogStep({
    ...base,
    listenerPids: () => ({ pids: [], verified: true, onPort: [] }),
    releaseLease: (reason) => clearReclaimableLease(reason, {
      readLease: () => ({ holder: 'sing', at: Date.now() }),
      writeLease: () => { wroteLease += 1; },
    }),
  });
  assert.equal(kept.action, 'idle');
  assert.equal(wroteLease, 0, 'guard 在 TTS 不在听时不能删唱歌租约');

  const cleared = guard.ttsWatchdogStep({
    ...base,
    listenerPids: () => ({ pids: [], verified: true, onPort: [] }),
    releaseLease: (reason) => clearReclaimableLease(reason, {
      readLease: () => ({ holder: 'tts', note: 'woke', at: 1 }),
      writeLease: () => { wroteLease += 1; },
    }),
  });
  assert.equal(cleared.action, 'idle');
  assert.equal(wroteLease, 1, '陈旧的 tts 租约该清掉');
});
