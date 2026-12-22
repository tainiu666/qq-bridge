// GPU 租约统一仲裁层回归（2026-12-20）：draw / sing / tts 互斥与等待、按 holder 释放、
// TTL 过期回收、文件锁并发安全、JS 与 tools/gpu_lease.py 互通。
// 跑法：node scripts/test-gpu-lease.mjs
// 全部使用临时目录 / 合成租约，不读写正式 state，不碰服务、不联网。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  SING_LEASE_TTL_MS,
  DRAW_LEASE_TTL_MS,
  BOOT_WAIT_MS,
  createGpuLease,
  isActiveDrawLease,
  isActiveSingLease,
  isStartingTtsLease,
  claimTtsLease,
  releaseGpuLease,
  clearReclaimableLease
} from '../src/gpu-lease.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = pathToFileURL(path.join(ROOT, 'src', 'gpu-lease.js')).href;
const PY_TOOL = path.join(ROOT, 'tools', 'gpu_lease.py');
const execFileP = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeEnv(t, prefix = 'qq-gpu-lease-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'repo');
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, 'state', 'gpu-lease.json');
  const lease = createGpuLease({ root });
  return { dir, root, file, lease };
}

function writeRawLease(file, record) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(record), 'utf8');
}

function runNode(code, env = {}) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8', timeout: 30000, env: { ...process.env, ...env }
  });
}

function quoteArg(value) {
  const s = String(value);
  return /[\s"'&|<>^()]/.test(s) ? '"' + s.replace(/"/g, '\\"') + '"' : s;
}

// Windows 上 python 可能是 .cmd 包装（bash 能跑、Node 直接 spawn 会 9009/ENOENT），
// 统一经 shell 调用并给含空格参数加引号，兼容普通 exe 与 .cmd 包装。
function runCmd(parts, env) {
  return spawnSync(parts.map(quoteArg).join(' '), {
    encoding: 'utf8', timeout: 30000, shell: true, env: env || process.env
  });
}

const PY = (() => {
  const candidates = [];
  for (const name of ['QQB_GPU_LEASE_PYTHON', 'QQB_PYTHON', 'PYTHON', 'COMFY_PYTHON']) {
    if (process.env[name]) candidates.push([process.env[name]]);
  }
  candidates.push(['python'], ['python3'], ['py', '-3']);
  for (const parts of candidates) {
    try {
      const r = runCmd([...parts, '--version']);
      if (r.status === 0 && /Python\s+\d/i.test(String(r.stdout || '') + String(r.stderr || ''))) return { parts };
    } catch { /* 试下一个 */ }
  }
  return null;
})();

function runPy(args, env) {
  return runCmd([...PY.parts, PY_TOOL, ...args], env);
}

test('常量：sing 15 分钟、draw 10 分钟、tts 启动等待 90000ms', () => {
  assert.equal(SING_LEASE_TTL_MS, 15 * 60000);
  assert.equal(DRAW_LEASE_TTL_MS, 10 * 60000);
  assert.equal(BOOT_WAIT_MS, 90000);
  assert.equal(isActiveSingLease({ holder: 'sing', at: 1 }, 1 + SING_LEASE_TTL_MS), false);
  assert.equal(isStartingTtsLease({ holder: 'tts', note: 'starting', at: 1 }, 1 + BOOT_WAIT_MS), false);
});

test('画图租约：申请 → 续租 → 只按 holder 释放', async (t) => {
  const { lease, file } = makeEnv(t);
  assert.equal(lease.readGpuLease(), null);
  assert.equal(await lease.claimDrawLease({ note: 'comfy-flow', waitMs: 0 }), true);
  const first = lease.readGpuLease();
  assert.equal(first.holder, 'draw');
  assert.equal(first.note, 'comfy-flow');
  assert.ok(Number.isFinite(first.at) && first.at > 0);
  assert.equal(isActiveDrawLease(first), true);
  await sleep(5);
  assert.equal(lease.renewGpuLease('draw', 'draw-renew'), true);
  const renewed = lease.readGpuLease();
  assert.equal(renewed.holder, 'draw');
  assert.equal(renewed.note, 'draw-renew');
  assert.ok(renewed.at >= first.at);
  assert.equal(lease.renewGpuLease('sing', 'wrong'), false);
  assert.equal(lease.releaseGpuLease('sing', 'wrong-holder'), false);
  assert.equal(lease.releaseGpuLease('tts', 'wrong-holder'), false);
  assert.equal(lease.releaseGpuLease('', 'legacy-clear'), false);
  assert.equal(lease.readGpuLease().holder, 'draw');
  assert.equal(lease.releaseDrawLease('done'), true);
  assert.equal(lease.readGpuLease(), null);
  assert.equal(fs.existsSync(file), false);
  assert.equal(lease.releaseDrawLease('again'), false);
});

test('互斥：活跃 sing / 启动中 or 常驻 tts 阻止 draw 抢占', async (t) => {
  const { lease, file } = makeEnv(t);
  assert.equal(lease.writeGpuLease('sing', 'singSong'), true);
  assert.equal(await lease.claimDrawLease({ note: 'd-sing', waitMs: 0 }), false);
  assert.equal(lease.readGpuLease().holder, 'sing');
  assert.equal(lease.releaseGpuLease('sing', 'done'), true);
  assert.equal(lease.claimTtsLease('starting'), true);
  assert.equal(await lease.claimDrawLease({ note: 'd-starting', waitMs: 0 }), false);
  assert.equal(lease.readGpuLease().holder, 'tts');
  assert.equal(lease.claimTtsLease('woke'), true);
  assert.equal(await lease.claimDrawLease({ note: 'd-tts', waitMs: 0 }), false);
  assert.equal(lease.readGpuLease().holder, 'tts');
  assert.equal(lease.releaseGpuLease('tts', 'stopped'), true);
  // 超过启动窗口的 starting 租约已陈旧，不挡画图
  writeRawLease(file, { holder: 'tts', note: 'starting', at: Date.now() - BOOT_WAIT_MS - 1000 });
  assert.equal(isStartingTtsLease(lease.readGpuLease()), false);
  assert.equal(await lease.claimDrawLease({ note: 'd-after-stale-tts', waitMs: 0 }), true);
  assert.equal(lease.readGpuLease().holder, 'draw');
});

test('等待：draw 在 waitMs 内等 sing / tts 让位，超时返回 false', async (t) => {
  const { lease } = makeEnv(t);
  assert.equal(lease.writeGpuLease('sing', 'singSong'), true);
  const waitingSing = lease.claimDrawLease({ note: 'wait-sing', waitMs: 1500, pollMs: 10 });
  await sleep(40);
  assert.equal(lease.readGpuLease().holder, 'sing', '等待期间不能越过 sing 写租约');
  assert.equal(lease.releaseGpuLease('sing', 'done'), true);
  assert.equal(await waitingSing, true);
  assert.equal(lease.readGpuLease().holder, 'draw');
  assert.equal(lease.releaseDrawLease('done'), true);
  assert.equal(lease.claimTtsLease('starting'), true);
  const timeout = await lease.claimDrawLease({ note: 'timeout', waitMs: 60, pollMs: 10 });
  assert.equal(timeout, false);
  assert.equal(lease.readGpuLease().holder, 'tts');
  const waitingTts = lease.claimDrawLease({ note: 'wait-tts', waitMs: 1500, pollMs: 10 });
  await sleep(40);
  assert.equal(lease.claimTtsLease('woke'), true);
  assert.equal(lease.releaseGpuLease('tts', 'stopped'), true);
  assert.equal(await waitingTts, true);
  assert.equal(lease.readGpuLease().holder, 'draw');
});

test('互斥：活跃 draw 时 sing / tts 不能覆盖，claimSingingLease 等让位', async (t) => {
  const { lease } = makeEnv(t);
  assert.equal(await lease.claimDrawLease({ note: 'drawing', waitMs: 0 }), true);
  assert.equal(lease.writeGpuLease('sing', 'singSong'), false);
  assert.equal(lease.writeGpuLease('tts', 'woke'), false);
  assert.equal(lease.claimTtsLease('starting'), false);
  assert.equal(lease.claimTtsLease('tts'), false);
  const t0 = Date.now();
  assert.equal(await lease.claimSingingLease({ waitMs: 80, pollMs: 10 }), false);
  assert.ok(Date.now() - t0 >= 60, 'claimSingingLease 应等满 waitMs 再失败');
  assert.equal(lease.readGpuLease().holder, 'draw');
  const pending = lease.claimSingingLease({ waitMs: 1500, pollMs: 10 });
  await sleep(40);
  assert.equal(lease.readGpuLease().holder, 'draw');
  assert.equal(lease.releaseDrawLease('done'), true);
  assert.equal(await pending, true);
  assert.equal(lease.readGpuLease().holder, 'sing');
  // 过期 draw 不挡 TTS
  const other = makeEnv(t);
  writeRawLease(other.file, { holder: 'draw', note: 'old', at: Date.now() - DRAW_LEASE_TTL_MS - 1000 });
  assert.equal(other.lease.claimTtsLease('tts'), true);
  assert.equal(other.lease.readGpuLease().holder, 'tts');
});

test('释放与清理：活跃 draw 保留，过期 draw 可回收，按 holder 不误删', async (t) => {
  const { lease, file } = makeEnv(t);
  assert.equal(await lease.claimDrawLease({ note: 'drawing', waitMs: 0 }), true);
  assert.deepEqual(lease.clearReclaimableLease('watchdog'), { cleared: false, holder: 'draw', kept: true });
  assert.equal(lease.releaseGpuLease('tts', 'tts-stop'), false);
  assert.equal(lease.releaseGpuLease('sing', 'sing-stop'), false);
  assert.equal(lease.releaseGpuLease('', 'legacy'), false);
  assert.equal(lease.readGpuLease().holder, 'draw');
  writeRawLease(file, { holder: 'draw', note: 'old', at: Date.now() - DRAW_LEASE_TTL_MS - 1000 });
  assert.equal(isActiveDrawLease(lease.readGpuLease()), false);
  assert.deepEqual(lease.clearReclaimableLease('watchdog'), { cleared: true, holder: 'draw', kept: false });
  assert.equal(lease.readGpuLease(), null);
  writeRawLease(file, { holder: 'draw', note: 'old', at: Date.now() - DRAW_LEASE_TTL_MS - 1000 });
  assert.equal(lease.writeGpuLease('sing', 'singSong'), true);
  assert.equal(lease.readGpuLease().holder, 'sing');
  assert.equal(lease.releaseGpuLease('tts', 'wrong'), false);
  assert.equal(lease.releaseGpuLease('sing', 'done'), true);
  writeRawLease(file, { holder: 'draw', note: 'old', at: Date.now() - DRAW_LEASE_TTL_MS - 1000 });
  assert.equal(lease.releaseGpuLease('', 'legacy'), true);
  assert.equal(lease.readGpuLease(), null);
});

test('TTL：draw 自定义 ttlMs 过期后不能续租，可被抢占/回收', async (t) => {
  const { lease } = makeEnv(t);
  assert.equal(await lease.claimDrawLease({ note: 'short', waitMs: 0, ttlMs: 30 }), true);
  const rec = lease.readGpuLease();
  assert.equal(rec.ttlMs, 30);
  assert.equal(isActiveDrawLease(rec, rec.at + 10), true);
  assert.equal(isActiveDrawLease(rec, rec.at + 30), false);
  await sleep(60);
  assert.equal(lease.renewGpuLease('draw', 'late'), false);
  assert.equal(lease.claimTtsLease('tts'), true);
  assert.equal(lease.releaseGpuLease('tts', 'done'), true);
  assert.equal(await lease.claimDrawLease({ note: 'custom', waitMs: 0, ttlMs: 60000 }), true);
  assert.equal(lease.renewGpuLease('draw', 'r'), true);
  assert.equal(lease.readGpuLease().ttlMs, 60000, '续租应保留自定义 ttlMs');
  assert.equal(lease.releaseDrawLease('done'), true);
});

test('注入接口：deps.readLease / writeLease 遵守同一套 holder 规则', () => {
  let current = { holder: 'draw', note: 'drawing', at: Date.now() };
  let writes = 0;
  const deps = {
    readLease: () => current,
    writeLease: (holder, note) => {
      writes += 1;
      current = holder ? { holder, note, at: Date.now() } : null;
      return true;
    }
  };
  assert.equal(claimTtsLease('tts', deps), false);
  assert.equal(releaseGpuLease('tts', 'x', deps), false);
  assert.equal(releaseGpuLease('', 'legacy', deps), false);
  assert.equal(clearReclaimableLease('x', deps).kept, true);
  assert.equal(writes, 0);
  assert.equal(releaseGpuLease('draw', 'done', deps), true);
  assert.equal(current, null);
  let cleared = 0;
  const old = { holder: 'draw', note: 'old', at: Date.now() - DRAW_LEASE_TTL_MS - 1 };
  assert.deepEqual(clearReclaimableLease('x', { readLease: () => old, writeLease: () => { cleared += 1; } }),
    { cleared: true, holder: 'draw', kept: false });
  assert.equal(cleared, 1);
});

test('并发：多进程抢画图租约只成功一个，锁文件不残留', async (t) => {
  const { root, file } = makeEnv(t);
  const runs = await Promise.all(Array.from({ length: 8 }, (_, i) => {
    const code = [
      `import { claimDrawLease } from ${JSON.stringify(ENTRY)};`,
      `const ok = await claimDrawLease({ note: ${JSON.stringify('worker-' + i)}, waitMs: 0, file: ${JSON.stringify(file)} });`,
      `console.log(ok ? '1' : '0');`
    ].join('\n');
    return execFileP(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 30000 });
  }));
  const outcomes = runs.map((r) => r.stdout.trim());
  assert.equal(outcomes.filter((x) => x === '1').length, 1, '只能有一个进程拿到 draw 租约：' + outcomes.join(','));
  const finalLease = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(finalLease.holder, 'draw');
  assert.match(finalLease.note, /^worker-\d$/);
  const stateDir = path.join(root, 'state');
  const entries = fs.readdirSync(stateDir).sort();
  assert.deepEqual(entries, ['gpu-lease.json'], '不应残留锁文件或临时文件：' + entries.join(','));
});

test('并发：多进程同时续租 draw，锁内写不丢不坏', async (t) => {
  const { root, file, lease } = makeEnv(t);
  assert.equal(await lease.claimDrawLease({ note: 'seed', waitMs: 0 }), true);
  const runs = await Promise.all(Array.from({ length: 6 }, (_, i) => {
    const code = [
      `import { renewGpuLease } from ${JSON.stringify(ENTRY)};`,
      `for (let n = 0; n < 20; n++) {`,
      `  if (!renewGpuLease('draw', 'p-${i}-' + n, { file: ${JSON.stringify(file)} })) process.exit(1);`,
      `}`,
      `console.log('ok');`
    ].join('\n');
    return execFileP(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 30000 });
  }));
  assert.deepEqual(runs.map((r) => r.stdout.trim()), Array(6).fill('ok'));
  const finalLease = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(finalLease.holder, 'draw');
  assert.match(finalLease.note, /^p-\d-\d+$/);
  const entries = fs.readdirSync(path.join(root, 'state')).sort();
  assert.deepEqual(entries, ['gpu-lease.json'], '不应残留锁文件或临时文件：' + entries.join(','));
});

test('锁：超过 5 秒的陈旧锁自动破除', async (t) => {
  const { lease, file } = makeEnv(t);
  const lock = file + '.lock';
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, 'stale');
  const old = new Date(Date.now() - 10000);
  fs.utimesSync(lock, old, old);
  assert.equal(await lease.claimDrawLease({ note: 'after-stale', waitMs: 0 }), true);
  assert.equal(fs.existsSync(lock), false);
});

test('环境变量：QQB_GPU_LEASE_FILE 覆盖默认租约路径', (t) => {
  const { dir } = makeEnv(t);
  const customFile = path.join(dir, 'custom', 'lease.json');
  const code = [
    `import fs from 'node:fs';`,
    `import { claimDrawLease, readGpuLease, releaseDrawLease } from ${JSON.stringify(ENTRY)};`,
    `const ok = await claimDrawLease({ note: 'env-lease', waitMs: 0 });`,
    `const lease = readGpuLease();`,
    `const exists = fs.existsSync(${JSON.stringify(customFile)});`,
    `const released = releaseDrawLease('done');`,
    `console.log(JSON.stringify({ ok, exists, lease, released }));`
  ].join('\n');
  const r = runNode(code, { QQB_GPU_LEASE_FILE: customFile });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.exists, true);
  assert.equal(out.lease.holder, 'draw');
  assert.equal(out.released, true);
  assert.equal(fs.existsSync(customFile), false, '释放后自定义路径的租约文件应被删掉');
});

test('环境变量：QQB_DRAW_LEASE_TTL_MS 覆盖默认 draw TTL', () => {
  const code = `import { DRAW_LEASE_TTL_MS } from ${JSON.stringify(ENTRY)}; console.log(DRAW_LEASE_TTL_MS);`;
  const r = runNode(code, { QQB_DRAW_LEASE_TTL_MS: '45000' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(Number(r.stdout.trim()), 45000);
});

test('互通：JS 领取 draw 后 Python 识别且不能抢，Python 领取后 JS 拒绝', { skip: PY ? false : 'Python 不可用' }, async (t) => {
  const { lease, file } = makeEnv(t);
  assert.equal(await lease.claimDrawLease({ note: 'js-draw', waitMs: 0 }), true);

  let status = runPy(['--file', file, 'status']);
  assert.equal(status.status, 0, status.stderr);
  let payload = JSON.parse(status.stdout);
  assert.equal(payload.lease.holder, 'draw');
  assert.equal(payload.lease.note, 'js-draw');
  assert.equal(payload.active.draw, true);

  const blockedAcquire = runPy(['--file', file, 'acquire', 'draw', '--note', 'py-grab', '--wait', '0']);
  assert.notEqual(blockedAcquire.status, 0, 'JS 持活跃 draw 时 Python 不能抢占');
  assert.equal(JSON.parse(blockedAcquire.stdout).ok, false);
  assert.equal(lease.readGpuLease().holder, 'draw');

  const renewed = runPy(['renew', 'draw', '--file', file, '--note', 'py-renewed']);
  assert.equal(renewed.status, 0, renewed.stderr);
  assert.equal(JSON.parse(renewed.stdout).ok, true);
  assert.equal(lease.readGpuLease().note, 'py-renewed');

  const releasedByPy = runPy(['release', 'draw', '--file', file, '--note', 'done']);
  assert.equal(releasedByPy.status, 0, releasedByPy.stderr);
  assert.equal(JSON.parse(releasedByPy.stdout).ok, true);
  assert.equal(lease.readGpuLease(), null);

  const pyAcquire = runPy(['acquire', 'draw', '--file', file, '--note', 'py-draw', '--wait', '0', '--ttl', '120']);
  assert.equal(pyAcquire.status, 0, pyAcquire.stderr + pyAcquire.stdout);
  const pyOut = JSON.parse(pyAcquire.stdout);
  assert.equal(pyOut.ok, true);
  assert.equal(pyOut.lease.holder, 'draw');
  assert.equal(pyOut.lease.note, 'py-draw');
  assert.equal(pyOut.lease.ttlMs, 120000);

  assert.equal(isActiveDrawLease(lease.readGpuLease()), true);
  assert.equal(lease.writeGpuLease('sing', 'singSong'), false);
  assert.equal(lease.writeGpuLease('tts', 'woke'), false);
  assert.equal(lease.claimTtsLease('tts'), false);
  assert.equal(await lease.claimDrawLease({ note: 'js-second', waitMs: 0 }), false);
  assert.equal(await lease.claimSingingLease({ waitMs: 60, pollMs: 10 }), false);
  assert.equal(lease.releaseGpuLease('tts', 'not-owner'), false);
  assert.equal(lease.readGpuLease().holder, 'draw');

  const secondStatus = JSON.parse(runPy(['status', '--file', file]).stdout);
  assert.equal(secondStatus.lease.note, 'py-draw');
  assert.equal(secondStatus.active.tts, false);

  const pyRelease = runPy(['release', 'draw', '--file', file]);
  assert.equal(pyRelease.status, 0, pyRelease.stderr);
  assert.equal(lease.readGpuLease(), null);
  assert.equal(await lease.claimDrawLease({ note: 'js-again', waitMs: 0 }), true);
  assert.equal(lease.releaseDrawLease('done'), true);

  // JS 持有活跃 sing 时，Python 也不能抢画图名额
  assert.equal(lease.writeGpuLease('sing', 'singSong'), true);
  const singStatus = JSON.parse(runPy(['status', '--file', file]).stdout);
  assert.equal(singStatus.active.sing, true);
  assert.equal(singStatus.active.draw, false);
  const blockedBySing = runPy(['acquire', 'draw', '--file', file, '--wait', '0']);
  assert.notEqual(blockedBySing.status, 0, '活跃 sing 租约存在时 Python 不能领取 draw');
  assert.equal(lease.releaseGpuLease('sing', 'done'), true);
});

test('互通路径：Python --root 与 QQB_GPU_LEASE_FILE 生效', { skip: PY ? false : 'Python 不可用' }, (t) => {
  const { dir } = makeEnv(t);
  const rootDir = path.join(dir, 'py-root');
  const rootLease = path.join(rootDir, 'state', 'gpu-lease.json');
  const byRoot = runPy(['acquire', 'draw', '--root', rootDir, '--note', 'root-lease']);
  assert.equal(byRoot.status, 0, byRoot.stderr + byRoot.stdout);
  assert.equal(fs.existsSync(rootLease), true);
  const relRoot = runPy(['release', 'draw', '--root', rootDir]);
  assert.equal(relRoot.status, 0, relRoot.stderr);
  assert.equal(fs.existsSync(rootLease), false);

  const envLease = path.join(dir, 'env', 'custom-lease.json');
  const env = { ...process.env, QQB_GPU_LEASE_FILE: envLease };
  const byEnv = runPy(['acquire', 'draw', '--note', 'env-lease'], env);
  assert.equal(byEnv.status, 0, byEnv.stderr + byEnv.stdout);
  assert.equal(fs.existsSync(envLease), true);
  const statusEnv = runPy(['status'], env);
  assert.equal(statusEnv.status, 0, statusEnv.stderr);
  assert.equal(JSON.parse(statusEnv.stdout).lease.note, 'env-lease');
  const relEnv = runPy(['release', 'draw'], env);
  assert.equal(relEnv.status, 0, relEnv.stderr);
  assert.equal(fs.existsSync(envLease), false);
});

test('跨语言保护损坏记录，恢复陈旧锁，旧持有者无法续租或释放', async t => {
  const { file, lease } = makeEnv(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{');
  assert.equal(await lease.claimDrawLease({ waitMs: 0 }), false);
  assert.equal(lease.writeGpuLease('sing', 'test'), false);
  assert.equal(lease.clearReclaimableLease('test').kept, true);
  if (PY) assert.notEqual(runPy(['--file', file, 'acquire', 'draw', '--wait', '0']).status, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), '{');
  fs.writeFileSync(file + '.lock', '');
  for (const name of [file, file + '.lock']) fs.utimesSync(name, 1, 1);
  assert.equal(await lease.claimDrawLease({ waitMs: 0, note: 'new' }), true);
  assert.equal(lease.renewGpuLease('draw', 'old', { expectedNote: 'old' }), false);
  assert.equal(lease.releaseDrawLease('old', { expectedNote: 'old' }), false);
  assert.equal(lease.readGpuLease().note, 'new');
});
