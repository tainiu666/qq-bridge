#!/usr/bin/env node
// 纯离线行为回归：自检聚合统计模块 + selfcheck.js 接入。
//
// 禁用真实配置/状态/外网/服务：
//   · selfcheck.js 的 fs / spawn / voice-clone / singing 导入由测试桩替换；
//   · fetch 用合成响应替换并恢复；
//   · 时钟由合成 now 驱动；不读取 config.json，不启动任何真实进程。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  createSelfcheckMetrics,
  sanitizeCheckId,
  sanitizeDuration,
  classifyCheck
} from '../src/selfcheck-metrics.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const selfcheckSrc = path.resolve(here, '../src/selfcheck.js');
const metricsModuleUrl = pathToFileURL(path.resolve(here, '../src/selfcheck-metrics.js')).href;
const tmpDir = path.resolve(here, '../.tmp');

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

function createClock(start = 1000) {
  let t = start;
  return { now: () => t, tick: (ms) => { t += ms; } };
}

test('metrics: 记录各项耗时、总耗时、慢项排序且 finish 幂等', () => {
  let t = 1000;
  const store = createSelfcheckMetrics({ now: () => t, maxSlow: 3 });
  const run = store.startRun();
  t += 5;
  assert.equal(run.record('comfyui', 80, true), true);
  assert.equal(run.record('beta', 80, true), true);
  t += 45;
  assert.equal(run.record('gsv', 120, false), true);
  assert.equal(run.record('disk', 10, true), true);
  assert.equal(run.record('voices', 80, true), true);
  const rep = run.finish();
  assert.equal(rep.run.totalMs, 50);
  assert.equal(rep.run.checkCount, 5);
  assert.deepEqual(rep.slow, [
    { id: 'gsv', ms: 120, ok: false },
    { id: 'beta', ms: 80, ok: true },
    { id: 'comfyui', ms: 80, ok: true }
  ]);
  assert.deepEqual(rep.checks.map((c) => [c.id, c.ms, c.ok]), [
    ['comfyui', 80, true],
    ['beta', 80, true],
    ['gsv', 120, false],
    ['disk', 10, true],
    ['voices', 80, true]
  ]);
  assert.equal(rep.aggregate.runs, 1);
  assert.equal(rep.aggregate.totalMs, 50);
  assert.equal(rep.aggregate.maxRunMs, 50);
  assert.equal(rep.aggregate.avgRunMs, 50);
  assert.equal(rep.aggregate.checks, 5);
  assert.equal(rep.aggregate.items.length, 5);
  assert.strictEqual(run.finish(), rep);
  assert.equal(run.record('late', 1, false), false);
  assert.equal(store.snapshot().items.some((it) => it.id === 'late'), false);
});

test('metrics: 连续异常累计、成功重置、分类建议固定', () => {
  let t = 0;
  const store = createSelfcheckMetrics({ now: () => t, anomalyThreshold: 2 });
  const r1 = store.startRun();
  r1.record('comfyui', 100, false);
  const rep1 = r1.finish();
  assert.deepEqual(rep1.anomalies, [], '首次失败未达连续阈值');
  const r2 = store.startRun();
  r2.record('comfyui', 100, false);
  const rep2 = r2.finish();
  assert.equal(rep2.anomalies.length, 1);
  assert.deepEqual(rep2.anomalies[0], {
    id: 'comfyui',
    consecutiveFailures: 2,
    category: '媒体服务',
    suggestion: classifyCheck('comfyui').suggestion
  });
  const r3 = store.startRun();
  r3.record('comfyui', 50, true);
  const rep3 = r3.finish();
  assert.deepEqual(rep3.anomalies, []);
  const item = store.snapshot().items.find((it) => it.id === 'comfyui');
  assert.equal(item.consecutiveFailures, 0);
  assert.equal(item.ok, 1);
  assert.equal(item.fail, 2);
  assert.equal(item.runs, 3);
  assert.equal(item.totalMs, 250);
  assert.equal(item.maxMs, 100);
  assert.equal(item.lastMs, 50);
  assert.equal(item.lastOk, true);
  assert.equal(item.avgMs, 83);
});

test('metrics: 分类覆盖媒体服务/外部依赖/配置数据/存储/运行时/通用', () => {
  const expected = {
    comfyui: '媒体服务', gsv: '媒体服务', svc: '媒体服务',
    ffmpeg: '外部依赖', ytdlp: '外部依赖', demucs: '外部依赖',
    voices: '配置数据',
    disk: '存储',
    snowluma: '运行时', dsh: '运行时',
    somethingElse: '通用'
  };
  for (const [id, category] of Object.entries(expected)) {
    const meta = classifyCheck(id);
    assert.equal(meta.category, category, id);
    assert.equal(typeof meta.suggestion, 'string');
    assert.ok(meta.suggestion.length > 0);
  }
});

test('metrics: id 清洗、耗时有界、容量/条数/异常列表有界', () => {
  assert.equal(sanitizeCheckId('  ../Secret Token=abc/def  '), 'secret-token-abc-def');
  assert.equal(sanitizeCheckId(''), 'unknown');
  assert.equal(sanitizeCheckId('A'.repeat(100)), 'a'.repeat(48));
  assert.equal(sanitizeDuration(-5), 0);
  assert.equal(sanitizeDuration(Number.NaN), 0);
  assert.equal(sanitizeDuration(Infinity), 0);
  assert.equal(sanitizeDuration(12.6), 13);
  assert.equal(sanitizeDuration(1e15), 24 * 60 * 60 * 1000);

  const store = createSelfcheckMetrics({
    now: () => 0,
    maxItems: 3,
    maxChecksPerRun: 2,
    maxSlow: 1,
    maxAnomalies: 1,
    anomalyThreshold: 2
  });
  store.record('a', 10, true);
  store.record('b', 20, true);
  store.record('c', 30, true);
  store.record('d', 40, true);
  assert.deepEqual(store.snapshot().items.map((it) => it.id), ['b', 'c', 'd']);

  const big = store.startRun();
  assert.equal(big.record('x', 1, true), true);
  assert.equal(big.record('y', 2, true), true);
  assert.equal(big.record('z', 3, true), false, '单次运行检查项数量有上限');
  const bigRep = big.finish();
  assert.equal(bigRep.checks.length, 2);
  assert.equal(bigRep.slow.length, 1);

  const anomalyStore = createSelfcheckMetrics({ now: () => 0, maxAnomalies: 1, anomalyThreshold: 2 });
  for (let i = 0; i < 2; i += 1) {
    const run = anomalyStore.startRun();
    run.record('a', 1, false);
    run.record('b', 1, false);
    run.finish();
  }
  const anomalies = anomalyStore.startRun().finish().anomalies;
  assert.equal(anomalies.length, 1);
  assert.equal(anomalies[0].consecutiveFailures, 2);

  const hugeStore = createSelfcheckMetrics({ now: () => 0 });
  hugeStore.record('huge', Infinity, false);
  hugeStore.record('huge', 1e15, false);
  const huge = hugeStore.snapshot().items.find((it) => it.id === 'huge');
  assert.equal(huge.maxMs, 24 * 60 * 60 * 1000);
  assert.equal(huge.totalMs, 24 * 60 * 60 * 1000);
});

test('metrics: 报告不含路径/空白/报错原文等敏感内容', () => {
  const store = createSelfcheckMetrics({ now: () => 0 });
  const run = store.startRun();
  run.record('../C:/Users/secret token=abc', 10, false);
  run.record('comfyui', 5, false);
  const serialized = JSON.stringify(run.finish());
  assert.equal(serialized.includes('C:/Users'), false);
  assert.equal(serialized.includes('token=abc'), false);
  assert.equal(/[A-Za-z]:\//.test(serialized), false);
  for (const check of JSON.parse(serialized).checks) {
    assert.equal(/[\\/\s:=]/.test(check.id), false, check.id);
    assert.ok(check.id.length <= 48);
  }
});

test('metrics: 并发运行各自隔离，聚合汇总两次运行', () => {
  let t = 1000;
  const store = createSelfcheckMetrics({ now: () => t });
  const runA = store.startRun();
  t += 10;
  runA.record('comfyui', 100, false);
  const runB = store.startRun();
  t += 20;
  runB.record('gsv', 200, true);
  t += 30;
  const repB = runB.finish();
  const repA = runA.finish();
  assert.equal(repA.run.totalMs, 60);
  assert.deepEqual(repA.checks.map((c) => c.id), ['comfyui']);
  assert.deepEqual(repA.slow.map((s) => s.id), ['comfyui']);
  assert.equal(repB.run.totalMs, 50);
  assert.deepEqual(repB.checks.map((c) => c.id), ['gsv']);
  assert.deepEqual(repB.slow.map((s) => s.id), ['gsv']);
  const agg = store.snapshot();
  assert.equal(agg.runs, 2);
  assert.equal(agg.checks, 2);
  assert.equal(agg.totalMs, 110);
  assert.equal(agg.maxRunMs, 60);
  assert.equal(agg.avgRunMs, 55);
  assert.equal(agg.items.find((it) => it.id === 'comfyui').consecutiveFailures, 1);
  assert.equal(agg.items.find((it) => it.id === 'gsv').consecutiveFailures, 0);
});

function createEnv(clock, overrides = {}) {
  const ffmpegPath = 'Z:/synthetic/ffmpeg.exe';
  const state = {
    failComfy: false,
    gsvStatus: 200,
    ytdlpOk: true,
    demucsOk: true,
    ffmpegExists: true,
    svcMissing: false,
    voices: [{ active: true, name: '合成音色' }],
    diskFreeBytes: 50_000_000_000,
    ...overrides
  };
  return {
    state,
    ffmpeg: ffmpegPath,
    fs: {
      statSync(p) {
        clock.tick(5);
        if (String(p) !== ffmpegPath) throw new Error('unexpected statSync: ' + p);
        if (!state.ffmpegExists) throw Object.assign(new Error('ENOENT: synthetic'), { code: 'ENOENT' });
        return { isFile: () => true, size: 2 * 1024 * 1024 };
      },
      existsSync() {
        clock.tick(1);
        return !state.svcMissing;
      },
      statfsSync() {
        clock.tick(4);
        return { bavail: Math.round(state.diskFreeBytes / 4096), bsize: 4096 };
      }
    },
    async fetch(url) {
      const u = String(url);
      if (u.endsWith('/system_stats')) {
        clock.tick(120);
        if (state.failComfy) throw new Error('connect ECONNREFUSED synthetic');
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              system: { ram_free: 4e9, ram_total: 16e9 },
              devices: [{ vram_free: 2e9, vram_total: 8e9 }]
            };
          }
        };
      }
      if (u.endsWith('/queue')) {
        clock.tick(30);
        return { ok: true, status: 200, async json() { return { queue_running: [], queue_pending: [] }; } };
      }
      if (u.includes('/tts')) {
        clock.tick(300);
        const status = state.gsvStatus;
        return { ok: status >= 200 && status < 300, status, body: { cancel: async () => {} } };
      }
      throw new Error('unexpected fetch: ' + u);
    },
    spawn(cmd, args) {
      const stdout = new EventEmitter();
      const stderr = new EventEmitter();
      const proc = new EventEmitter();
      proc.stdout = stdout;
      proc.stderr = stderr;
      proc.kill = () => {};
      queueMicrotask(() => {
        const isYt = Array.isArray(args) && args.includes('yt_dlp');
        const isDm = Array.isArray(args) && args.some((arg) => String(arg).includes('demucs'));
        if (isYt) {
          clock.tick(40);
          if (state.ytdlpOk) {
            stdout.emit('data', Buffer.from('2025.01.01\n'));
            proc.emit('close', 0);
          } else {
            stderr.emit('data', Buffer.from('No module named yt_dlp\n'));
            proc.emit('close', 1);
          }
        } else if (isDm) {
          clock.tick(70);
          if (state.demucsOk) {
            stdout.emit('data', Buffer.from('4.0.0\n'));
            proc.emit('close', 0);
          } else {
            stderr.emit('data', Buffer.from('ImportError: demucs\n'));
            proc.emit('close', 1);
          }
        } else {
          stderr.emit('data', Buffer.from('unexpected spawn: ' + cmd + ' ' + String(args) + '\n'));
          proc.emit('close', 2);
        }
      });
      return proc;
    },
    listProfiles() {
      clock.tick(20);
      return state.voices;
    },
    svcPaths() {
      return { dir: 'Z:/synthetic/svc', script: 'svc_sing.py', checkpoint: 'model.pt', config: 'config.yaml' };
    }
  };
}

async function loadSelfcheckOffline(env) {
  const source = fs.readFileSync(selfcheckSrc, 'utf8');
  const replacements = [
    [/^import fs from 'node:fs';$/m, 'const fs = globalThis.__scTestEnv.fs;'],
    [/^import \{ FFMPEG_PROJECT_EXE \} from '\.\/ffmpeg-path\.js';$/m, 'const FFMPEG_PROJECT_EXE = globalThis.__scTestEnv.ffmpeg;'],
    [/^import \{ spawn \} from 'node:child_process';$/m, 'const spawn = (...args) => globalThis.__scTestEnv.spawn(...args);'],
    [/^import \{ listProfiles \} from '\.\/voice-clone\.js';$/m, 'const listProfiles = (...args) => globalThis.__scTestEnv.listProfiles(...args);'],
    [/^import \{ svcPaths \} from '\.\/singing\.js';$/m, 'const svcPaths = (...args) => globalThis.__scTestEnv.svcPaths(...args);'],
    [/^import \{ createSelfcheckMetrics \} from '\.\/selfcheck-metrics\.js';$/m, `import { createSelfcheckMetrics } from ${JSON.stringify(metricsModuleUrl)};`]
  ];
  let out = source;
  for (const [pattern, replacement] of replacements) {
    assert.ok(pattern.test(out), 'selfcheck.js 缺少可离线替换的导入: ' + pattern);
    out = out.replace(pattern, replacement);
  }
  assert.equal(/^import[^\n]*from\s+['"]\./m.test(out), false, '仍存在未处理的相对导入');
  globalThis.__scTestEnv = env;
  fs.mkdirSync(tmpDir, { recursive: true });
  const tmpFile = path.join(tmpDir, `selfcheck-offline-${process.pid}-${Date.now()}.mjs`);
  fs.writeFileSync(tmpFile, out, 'utf8');
  try {
    return await import(pathToFileURL(tmpFile).href + '?v=' + Date.now());
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

test('selfcheck.js: 离线合成探针保持原有语义并输出聚合统计', async () => {
  const clock = createClock(10000);
  const env = createEnv(clock);
  const mod = await loadSelfcheckOffline(env);
  const realFetch = globalThis.fetch;
  globalThis.fetch = env.fetch;
  try {
    const store = createSelfcheckMetrics({ now: clock.now });
    const goodRuntime = { snowluma: { connected: true, accountOnline: true, good: true }, dsh: true };
    const report = await mod.runSelfcheck({
      root: 'Z:/synthetic/root',
      cfg: {},
      runtime: goodRuntime,
      metrics: store
    });
    assert.deepEqual(Object.keys(report).sort(), ['at', 'checks', 'healthy', 'metrics', 'summary']);
    assert.equal('ok' in report, false, '顶层不应出现 ok 字段');
    assert.equal(report.healthy, true, JSON.stringify(report.checks.filter((c) => !c.ok)));
    assert.equal(report.summary, '所有媒体链路都通');
    assert.equal(typeof report.at, 'string');
    assert.equal(Number.isNaN(Date.parse(report.at)), false);

    const ids = ['comfyui', 'gsv', 'ffmpeg', 'ytdlp', 'demucs', 'svc', 'voices', 'disk', 'snowluma', 'dsh'];
    assert.deepEqual(report.checks.map((c) => c.id), ids);
    for (const check of report.checks) {
      assert.deepEqual(Object.keys(check).sort(), ['detail', 'hint', 'id', 'label', 'ok']);
      assert.equal(check.ok, true, check.id);
    }
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    assert.ok(byId.comfyui.detail.includes('队列空'));
    assert.ok(byId.comfyui.detail.includes('显存 2/8GB'));
    assert.equal(byId.gsv.detail, 'HTTP 200，推理接口可达');
    assert.equal(byId.ytdlp.detail, '版本 2025.01.01');
    assert.equal(byId.demucs.detail, '模块 4.0.0');
    assert.equal(byId.voices.detail, '共 1 个嗓子，当前 合成音色');
    assert.equal(byId.disk.detail, '剩余 50GB');
    assert.equal(byId.dsh.detail, '就绪');

    const expectedMs = {
      comfyui: 150, gsv: 300, ffmpeg: 5, ytdlp: 40, demucs: 70,
      svc: 4, voices: 20, disk: 4, snowluma: 0, dsh: 0
    };
    assert.deepEqual(report.metrics.checks.map((c) => c.id), ids);
    for (const item of report.metrics.checks) {
      assert.equal(item.ms, expectedMs[item.id], item.id);
      assert.equal(item.ok, true, item.id);
      assert.equal(item.consecutiveFailures, 0, item.id);
      assert.equal(typeof item.category, 'string');
      assert.equal(typeof item.suggestion, 'string');
    }
    assert.equal(report.metrics.run.totalMs, 593);
    assert.equal(report.metrics.run.checkCount, 10);
    assert.deepEqual(report.metrics.slow, [
      { id: 'gsv', ms: 300, ok: true },
      { id: 'comfyui', ms: 150, ok: true },
      { id: 'demucs', ms: 70, ok: true },
      { id: 'ytdlp', ms: 40, ok: true },
      { id: 'voices', ms: 20, ok: true }
    ]);
    assert.deepEqual(report.metrics.anomalies, []);
    assert.equal(report.metrics.aggregate.runs, 1);
    assert.equal(report.metrics.aggregate.checks, 10);
    assert.equal(report.metrics.aggregate.items.length, 10);

    const metricJson = JSON.stringify(report.metrics);
    for (const sensitive of ['Z:/synthetic', '合成音色', 'ffmpeg.exe', 'connected=', 'ram_free', 'HTTP 200']) {
      assert.equal(metricJson.includes(sensitive), false, '指标泄露敏感内容: ' + sensitive);
    }

    env.state.failComfy = true;
    env.state.ytdlpOk = false;
    env.state.voices = [];
    env.state.diskFreeBytes = 1_000_000_000;
    const badRuntime = {
      snowluma: { connected: false, accountOnline: false, good: false, hint: '合成提示' },
      dsh: false
    };
    const failStore = createSelfcheckMetrics({ now: clock.now });
    const bad1 = await mod.runSelfcheck({
      root: 'Z:/synthetic/root', cfg: {}, runtime: badRuntime, metrics: failStore
    });
    assert.equal(bad1.healthy, false);
    assert.equal(bad1.summary, '6/10 项不通：出图 ComfyUI、yt-dlp（下载音源）、音色库、磁盘空间、QQ 网关 SnowLuma、DSH 宿主');
    const badById = Object.fromEntries(bad1.checks.map((c) => [c.id, c]));
    assert.ok(badById.comfyui.hint.startsWith('ComfyUI 没起来'));
    assert.ok(badById.ytdlp.hint.includes('唱歌没法从链接/歌名拿音源'));
    assert.ok(badById.voices.hint.includes('active 为空或没有嗓子'));
    assert.ok(badById.disk.hint.includes('空间不够'));
    assert.equal(badById.snowluma.hint, '网关报告不健康，检查 SnowLuma 的运行状态');
    assert.equal(badById.dsh.hint, '事件流没接上，出图和说话都不会有结果');
    assert.equal(badById.gsv.ok, true, 'GSV 状态 200 仍应为正常');
    assert.equal(badById.demucs.ok, true);
    assert.equal(badById.svc.ok, true);
    assert.equal(badById.ffmpeg.ok, true);

    const anomalyIds = ['comfyui', 'ytdlp', 'voices', 'disk', 'snowluma', 'dsh'];
    assert.deepEqual(bad1.metrics.anomalies.map((a) => a.id).sort(), [...anomalyIds].sort());
    const expectedCategory = {
      comfyui: '媒体服务', ytdlp: '外部依赖', voices: '配置数据',
      disk: '存储', snowluma: '运行时', dsh: '运行时'
    };
    for (const anomaly of bad1.metrics.anomalies) {
      assert.equal(anomaly.consecutiveFailures, 1, anomaly.id);
      assert.equal(anomaly.category, expectedCategory[anomaly.id], anomaly.id);
      assert.equal(anomaly.suggestion, classifyCheck(anomaly.id).suggestion, anomaly.id);
    }

    const bad2 = await mod.runSelfcheck({
      root: 'Z:/synthetic/root', cfg: {}, runtime: badRuntime, metrics: failStore
    });
    assert.equal(bad2.healthy, false);
    assert.equal(bad2.metrics.anomalies.length, 6);
    for (const anomaly of bad2.metrics.anomalies) {
      assert.equal(anomaly.consecutiveFailures, 2, anomaly.id);
    }

    env.state.failComfy = false;
    env.state.ytdlpOk = true;
    env.state.voices = [{ active: true, name: '合成音色' }];
    env.state.diskFreeBytes = 50_000_000_000;
    const recovered = await mod.runSelfcheck({
      root: 'Z:/synthetic/root', cfg: {}, runtime: goodRuntime, metrics: failStore
    });
    assert.equal(recovered.healthy, true);
    assert.deepEqual(recovered.metrics.anomalies, []);
    const agg = recovered.metrics.aggregate;
    assert.equal(agg.runs, 3);
    assert.equal(agg.items.find((it) => it.id === 'comfyui').consecutiveFailures, 0);
    assert.equal(agg.items.find((it) => it.id === 'comfyui').fail, 2);
    assert.equal(agg.items.find((it) => it.id === 'comfyui').ok, 1);
    assert.equal(agg.items.find((it) => it.id === 'gsv').consecutiveFailures, 0);
    assert.equal(agg.items.length, 10);
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.__scTestEnv;
  }
});

let passed = 0;
let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    passed += 1;
    console.log('ok - ' + name);
  } catch (error) {
    failed += 1;
    console.error('not ok - ' + name);
    console.error(error && error.stack ? error.stack : error);
  }
}
if (failed > 0) {
  console.error(`\n${failed} 项失败，${passed} 项通过`);
  process.exitCode = 1;
} else {
  console.log(`\n${passed} 项全部通过`);
}
