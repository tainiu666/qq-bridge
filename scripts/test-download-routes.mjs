// 下载路由离线回归：注入假子进程/假时钟/假 QQ，不执行真实下载，不访问桥接服务。
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createConsoleRouter } from '../src/console/router.js';
import {
  DOWNLOAD_MAX_JOBS, DOWNLOAD_MODEL_TYPES, DOWNLOAD_TIMEOUT_MS, registerDownloadRoutes,
} from '../src/media/download-routes.js';

const settle = () => new Promise((resolve) => setImmediate(resolve));

class FakeChild extends EventEmitter {
  constructor(pid = 4242) {
    super();
    this.pid = pid;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.killed = [];
  }
  kill(signal) { this.killed.push(signal); return true; }
}

function createFixture(options = {}) {
  const router = createConsoleRouter();
  const calls = { spawn: [], sent: [], logs: [], exists: [], auth: [] };
  const children = [];
  const timers = [];
  const tokens = new Map([
    ['group:456', 'fixture456'],
    ['group:789', 'fixture789'],
    ['private:123', 'fixture123'],
    ...(options.tokens ?? []),
  ]);
  const normalize = (value) => String(value ?? '').trim().replace(/[.#:~]guest$/i, '');
  const allowedKeys = options.allowedKeys ?? new Set(['group:456', 'group:789', 'private:123']);
  const cfg = { comfyModelsDir: 'C:/fixture-models', ...(options.cfg ?? {}) };
  const fileSizes = new Map(options.fileSizes ?? []);
  const existingPaths = new Set(options.existingPaths ?? []);
  const io = options.fs ?? {
    existsSync(target) { calls.exists.push(target); return existingPaths.has(target); },
    statSync(target) {
      if (fileSizes.has(target)) return { size: fileSizes.get(target) };
      throw new Error('ENOENT: ' + target);
    },
  };
  const spawnImpl = options.spawn ?? (() => new FakeChild());
  const spawn = (command, args, spawnOptions) => {
    calls.spawn.push({ command, args, spawnOptions });
    const child = spawnImpl(command, args, spawnOptions);
    children.push(child);
    return child;
  };
  const sendImpl = options.sendToQQ ?? (async () => {});
  const sendToQQ = async (key, message) => {
    calls.sent.push({ key, message });
    return sendImpl(key, message);
  };
  const agentTokenOk = (key, token) => {
    calls.auth.push({ op: 'agentTokenOk', key, token });
    return tokens.get(normalize(key)) === token;
  };
  const activeTokens = new Set(tokens.values());
  const manager = registerDownloadRoutes(router.on, {
    cfg, sendToQQ, spawn, fs: io, path, os: { homedir: () => options.home ?? '/home/fixture' },
    agentTokenOk,
    isLiveAgentToken: (token) => {
      calls.auth.push({ op: 'isLiveAgentToken', token });
      return activeTokens.has(token);
    },
    normalizeConvKeyInput: (value) => {
      calls.auth.push({ op: 'normalizeConvKeyInput', value });
      return normalize(value);
    },
    v2SessionAllowed: (key) => {
      calls.auth.push({ op: 'v2SessionAllowed', key });
      return allowedKeys.has(normalize(key));
    },
    logger: (...args) => calls.logs.push(args),
    setTimeout(fn, ms) {
      const timer = { fn, ms, cleared: false, unrefed: false, unref() { this.unrefed = true; return this; } };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) { if (timer) timer.cleared = true; },
  });
  async function call(method, pathname, { body, headers = {} } = {}) {
    const responses = [];
    const matched = await router.dispatch({
      req: { method, headers },
      url: new URL('http://127.0.0.1' + pathname),
      readBody: async () => body ?? {},
      sendJson: (data, status = 200) => { responses.push({ data, status }); },
    });
    assert.equal(matched, true, `${method} ${pathname} 未命中路由`);
    assert.equal(responses.length, 1, `${method} ${pathname} 应只响应一次`);
    return responses[0];
  }
  const startBody = (overrides = {}) => ({
    key: 'group:456', type: 'checkpoints', source: 'hf:owner/repo/model.bin', filename: 'model.bin',
    token: 'fixture456', ...overrides,
  });
  return { router, calls, children, timers, manager, call, startBody };
}

test('两个固定方法路由接入服务端合并鉴权前保留原有校验顺序', async () => {
  const f = createFixture();
  assert.equal(await f.router.dispatch({ req: { method: 'GET' }, url: new URL('http://127.0.0.1/api/download/start') }), false);
  assert.equal(await f.router.dispatch({ req: { method: 'POST' }, url: new URL('http://127.0.0.1/api/download/status') }), false);
  let res = await f.call('POST', '/api/download/start', { body: f.startBody({ key: 'bad-key' }) });
  assert.deepEqual(res, { status: 400, data: { ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' } });
  res = await f.call('POST', '/api/download/start', { body: f.startBody({ type: '../../checkpoints' }) });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /^type 不支持：/);
  assert.ok(res.data.error.includes('checkpoints/loras/vae'));
  res = await f.call('POST', '/api/download/start', { body: f.startBody({ source: 'ftp://example/model.bin' }) });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /^source 必须是/);
  res = await f.call('POST', '/api/download/start', { body: f.startBody({ token: '' }) });
  assert.deepEqual(res, { status: 403, data: { ok: false, error: 'agent token 无效' } });
  res = await f.call('POST', '/api/download/start', { body: f.startBody(), headers: { 'x-agent-token': 'wrong-token' } });
  assert.equal(res.status, 403);
  res = await f.call('POST', '/api/download/start', { body: f.startBody({ token: 'fixture789' }) });
  assert.equal(res.status, 403);
  res = await f.call('POST', '/api/download/start', { body: f.startBody({ key: 'group:456.guest' }) });
  assert.equal(res.status, 200);
  assert.match(res.data.jobId, /^dl-\d+$/);
  assert.equal(f.calls.spawn.length, 1);
  res = await f.call('POST', '/api/download/start', { body: f.startBody({ filename: 'second.bin' }) });
  assert.equal(res.status, 200);
  res = await f.call('POST', '/api/download/start', { body: f.startBody({ filename: '..' }) });
  assert.equal(res.status, 429, '两个运行中任务应优先命中并发上限');
  for (const child of f.children) child.emit('close', 0);
  await settle();
  res = await f.call('POST', '/api/download/start', { body: f.startBody({ filename: '..' }) });
  assert.deepEqual(res, { status: 400, data: { ok: false, error: '文件名不合法' } });
  assert.equal(f.calls.spawn.length, 2);
});

test('模型类型白名单、文件名净化和 spawn 命令/环境保持原样', async () => {
  const f = createFixture();
  assert.deepEqual([...DOWNLOAD_MODEL_TYPES], [
    'checkpoints', 'loras', 'vae', 'text_encoders', 'diffusion_models', 'unet', 'clip',
    'clip_vision', 'upscale_models', 'controlnet', 'embeddings', 'style_models', 'model_patches',
  ]);
  const accepted = [];
  for (const type of DOWNLOAD_MODEL_TYPES) {
    const filename = type === 'checkpoints' ? '../evil name?.bin' : '';
    const res = await f.call('POST', '/api/download/start', {
      body: f.startBody({ type, filename, source: 'hf:owner/repo/source file?.bin' }),
    });
    assert.equal(res.status, 200, type);
    const spawned = f.calls.spawn.at(-1);
    assert.equal(spawned.command, 'bash');
    assert.deepEqual(spawned.args.slice(0, 2), ['E:/program/comfy-model-dl.sh', type]);
    assert.equal(spawned.spawnOptions.cwd, 'E:/program');
    assert.equal(spawned.spawnOptions.windowsHide, true);
    if (type === 'checkpoints') {
      assert.deepEqual(spawned.args, ['E:/program/comfy-model-dl.sh', 'checkpoints', 'hf:owner/repo/source file?.bin', '.._evil name_.bin']);
      assert.equal(res.data.note, '开始下载 .._evil name_.bin → models/checkpoints（慢会自动换源）');
      assert.equal(f.manager.jobs[0].filename, '.._evil name_.bin');
    } else {
      assert.equal(spawned.args[3], 'source file_.bin');
    }
    accepted.push(type);
    f.children.at(-1).emit('close', 0);
    await settle();
  }
  assert.deepEqual(accepted, [...DOWNLOAD_MODEL_TYPES]);
  const home = '/home/fixture';
  const firstCandidate = path.join(home, '.dsh', 'profiles', 'desktop', 'node_modules', '@dsh-ops', 'bash-win32-x64', 'bin', 'bash.exe');
  const g = createFixture({ home, existingPaths: [firstCandidate], cfg: { comfyModelsDir: '', loraDir: 'D:/Shared/models/loras' } });
  const res = await g.call('POST', '/api/download/start', { body: g.startBody() });
  assert.equal(res.status, 200);
  assert.equal(g.calls.spawn[0].command, firstCandidate);
  assert.equal(g.calls.spawn[0].spawnOptions.env.COMFY_MODELS_DIR, path.dirname('D:/Shared/models/loras'));
  g.children[0].emit('close', 0);
  await settle();
});

test('同步 spawn 异常与双任务并发上限释放正确', async () => {
  let failNext = false;
  const f = createFixture({
    spawn: () => { if (failNext) { failNext = false; throw new Error('boom'); } return new FakeChild(); },
  });
  failNext = true;
  let res = await f.call('POST', '/api/download/start', { body: f.startBody({ filename: 'boom.bin' }) });
  assert.equal(res.status, 500);
  assert.equal(res.data.error, '起不来下载进程：boom');
  const failedJob = f.manager.jobs[0];
  assert.equal(failedJob.state, 'failed');
  assert.equal(typeof failedJob.finishedAt, 'number');
  assert.equal(f.timers.length, 0);
  assert.equal(f.calls.sent.length, 0);
  assert.equal(f.calls.spawn.length, 1);
  res = await f.call('POST', '/api/download/start', { body: f.startBody({ filename: 'a.bin' }) });
  assert.equal(res.status, 200);
  res = await f.call('POST', '/api/download/start', { body: f.startBody({ filename: 'b.bin' }) });
  assert.equal(res.status, 200);
  res = await f.call('POST', '/api/download/start', { body: f.startBody({ filename: 'c.bin' }) });
  assert.deepEqual(res, { status: 429, data: { ok: false, error: '已有 2 个下载在跑，等一个结束再来' } });
  assert.equal(f.calls.spawn.length, 3);
  f.children[0].emit('close', 0);
  await settle();
  res = await f.call('POST', '/api/download/start', { body: f.startBody({ filename: 'c.bin' }) });
  assert.equal(res.status, 200);
  assert.equal(f.calls.spawn.length, 4);
  const childB = f.children[1];
  childB.emit('error', new Error('ENOENT'));
  const jobB = f.manager.jobs.find((job) => job.filename === 'b.bin');
  assert.equal(jobB.state, 'failed');
  assert.equal(typeof jobB.finishedAt, 'number');
  assert.equal(f.timers[1].cleared, true, '子进程 error 后必须清理超时定时器');
  assert.ok(f.calls.logs.some((args) => args.some((arg) => String(arg).includes('ENOENT'))));
  childB.emit('close', null);
  await settle();
  const receiptsAfterClose = f.calls.sent.length;
  assert.equal(receiptsAfterClose, 2);
  assert.match(f.calls.sent[1].message, /^❌ 下载失败/);
  childB.emit('close', 0);
  await settle();
  assert.equal(f.calls.sent.length, receiptsAfterClose, '重复 close 不能重复回执');
  f.children.at(-1).emit('close', 0);
  await settle();
});

test('状态接口只认活跃令牌、按规范化会话过滤并最多返回 10 项', async () => {
  const f = createFixture();
  for (let i = 1; i <= 12; i++) {
    const res = await f.call('POST', '/api/download/start', {
      body: f.startBody({ filename: `g${i}.bin`, type: 'loras' }),
    });
    assert.equal(res.status, 200);
    f.children.at(-1).emit('close', 0);
  }
  let res = await f.call('POST', '/api/download/start', {
    body: f.startBody({ key: 'group:789', token: 'fixture789', filename: 'h1.bin' }),
  });
  assert.equal(res.status, 200);
  f.children.at(-1).emit('close', 0);
  res = await f.call('POST', '/api/download/start', {
    body: f.startBody({ key: 'private:123', token: 'fixture123', filename: 'p1.bin' }),
  });
  assert.equal(res.status, 200);
  f.children.at(-1).emit('close', 0);
  await settle();
  res = await f.call('GET', '/api/download/status');
  assert.deepEqual(res, { status: 403, data: { ok: false, error: '需要有效的会话令牌' } });
  res = await f.call('GET', '/api/download/status', { headers: { 'x-agent-token': 'bogus' } });
  assert.equal(res.status, 403);
  res = await f.call('GET', '/api/download/status?key=group%3A456', { headers: { 'x-agent-token': 'fixture789' } });
  assert.deepEqual(res, { status: 403, data: { ok: false, error: '该会话不可用' } });
  res = await f.call('GET', '/api/download/status?key=group%3A456.guest', { headers: { 'x-agent-token': 'fixture456' } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.jobs.map((job) => job.filename), [
    'g12.bin', 'g11.bin', 'g10.bin', 'g9.bin', 'g8.bin', 'g7.bin', 'g6.bin', 'g5.bin', 'g4.bin', 'g3.bin',
  ]);
  for (const job of res.data.jobs) {
    assert.deepEqual(Object.keys(job).sort(), ['filename', 'finishedAt', 'id', 'startedAt', 'state', 'type']);
    assert.equal(job.state, 'done');
    assert.equal(job.type, 'loras');
    assert.equal(typeof job.startedAt, 'number');
    assert.equal(typeof job.finishedAt, 'number');
  }
  f.manager.jobs.unshift({ id: 'legacy', key: '', type: 'vae', filename: 'legacy.bin', state: 'done', startedAt: 1, finishedAt: 2, tail: [] });
  res = await f.call('GET', '/api/download/status?key=group%3A456', { headers: { 'x-agent-token': 'fixture456' } });
  assert.equal(res.status, 200);
  assert.equal(res.data.jobs.length, 10);
  assert.equal(res.data.jobs[0].filename, 'legacy.bin');
  const restricted = createFixture({ allowedKeys: new Set(['group:456', 'private:123']) });
  const started = await restricted.call('POST', '/api/download/start', {
    body: restricted.startBody({ key: 'group:789', token: 'fixture789', filename: 'h.bin' }),
  });
  assert.equal(started.status, 200);
  res = await restricted.call('GET', '/api/download/status?key=group%3A789', { headers: { 'x-agent-token': 'fixture789' } });
  assert.deepEqual(res, { status: 403, data: { ok: false, error: '该会话不可用' } });
  restricted.children[0].emit('close', 0);
  await settle();
  const cap = createFixture();
  for (let i = 0; i < 31; i++) {
    const started = await cap.call('POST', '/api/download/start', { body: cap.startBody({ filename: `j${i}.bin` }) });
    assert.equal(started.status, 200);
    cap.children.at(-1).emit('close', 0);
  }
  assert.equal(cap.manager.jobs.length, DOWNLOAD_MAX_JOBS);
  assert.equal(cap.manager.jobs.some((job) => job.filename === 'j0.bin'), false);
  assert.equal(cap.manager.jobs.some((job) => job.filename === 'j1.bin'), true);
  assert.equal(cap.manager.jobs[0].filename, 'j30.bin');
  await settle();
});

test('30 分钟超时标记失败、杀进程、释放配额并保持终态', async () => {
  const f = createFixture();
  let res = await f.call('POST', '/api/download/start', { body: f.startBody({ filename: 'slow.bin' }) });
  assert.equal(res.status, 200);
  assert.equal(f.timers.length, 1);
  const timer = f.timers[0];
  assert.equal(timer.ms, 30 * 60 * 1000);
  assert.equal(timer.ms, DOWNLOAD_TIMEOUT_MS);
  assert.equal(timer.unrefed, true);
  const child = f.children[0];
  child.stdout.emit('data', 'part1\n');
  child.stderr.emit('data', 'part2\n');
  timer.fn();
  const job = f.manager.jobs[0];
  assert.equal(job.state, 'failed');
  assert.equal(job.timeout, true);
  assert.equal(typeof job.finishedAt, 'number');
  assert.deepEqual(child.killed, ['SIGKILL']);
  assert.ok(f.calls.logs.some((args) => args.some((arg) => String(arg).includes('超时 30 分钟未完成') && String(arg).includes(job.id))));
  res = await f.call('POST', '/api/download/start', { body: f.startBody({ filename: 'next.bin' }) });
  assert.equal(res.status, 200);
  assert.equal(f.calls.spawn.length, 2);
  child.emit('close', 0);
  await settle();
  assert.equal(job.state, 'failed', '超时终态不能被迟到的 close(0) 覆盖');
  assert.equal(f.calls.sent.length, 1);
  assert.match(f.calls.sent[0].message, /^❌ 下载失败/);
  assert.ok(f.calls.sent[0].message.includes('日志尾部：part1\n part2\n'));
  assert.equal(timer.cleared, true);
  child.emit('close', 0);
  await settle();
  assert.equal(f.calls.sent.length, 1);
  f.children[1].emit('close', 0);
  await settle();
});

test('完成回执包含体积/耗时，发送失败只记日志且重复 close 不重发', async () => {
  const target = path.join('C:/fixture-models', 'loras', 'ok model.safetensors');
  const f = createFixture({ fileSizes: [[target, 3 * 1048576]] });
  const res = await f.call('POST', '/api/download/start', {
    body: f.startBody({ key: 'group:456.guest', type: 'loras', filename: 'ok model.safetensors' }),
  });
  assert.equal(res.status, 200);
  const child = f.children[0];
  child.stdout.emit('data', 'hello ');
  child.stderr.emit('data', Buffer.from('world'));
  child.emit('close', 0);
  await settle();
  const job = f.manager.jobs[0];
  assert.equal(job.state, 'done');
  assert.equal(typeof job.finishedAt, 'number');
  const secs = Math.round((job.finishedAt - job.startedAt) / 1000);
  assert.equal(f.calls.sent.length, 1);
  assert.deepEqual(f.calls.sent[0], {
    key: 'group:456.guest',
    message: `✅ 下好了：ok model.safetensors（3MB，${secs}s），已放进 models/loras`,
  });
  assert.ok(f.calls.logs.some((args) => String(args[0]).includes(`${job.id} 成功 loras/ok model.safetensors 3MB`)));
  assert.equal(f.timers[0].cleared, true);
  child.emit('close', 1);
  await settle();
  assert.equal(f.calls.sent.length, 1);
  assert.equal(job.state, 'done');
  f.timers[0].fn();
  assert.deepEqual(child.killed, []);
  const failing = createFixture({ sendToQQ: async () => { throw new Error('QQ down'); } });
  const started = await failing.call('POST', '/api/download/start', { body: failing.startBody({ filename: 'notify.bin' }) });
  assert.equal(started.status, 200);
  failing.children[0].emit('close', 0);
  await settle();
  assert.equal(failing.manager.jobs[0].state, 'done');
  assert.ok(failing.calls.logs.some((args) => args.some((arg) => String(arg).includes('[下载] 回执发送失败: QQ down'))));
});

test('失败回执只带最后三条日志并截断到 240 字符', async () => {
  const f = createFixture();
  let res = await f.call('POST', '/api/download/start', {
    body: f.startBody({ filename: 'bad file.bin', type: 'vae' }),
  });
  assert.equal(res.status, 200);
  const child = f.children[0];
  for (let i = 1; i <= 45; i++) child.stdout.emit('data', `s${i}\n`);
  child.stderr.emit('data', 'E46\n');
  child.emit('close', 1);
  await settle();
  const job = f.manager.jobs[0];
  assert.equal(job.state, 'failed');
  assert.equal(job.tail.length, 40);
  assert.equal(job.tail[0], 's7\n');
  const secs = Math.round((job.finishedAt - job.startedAt) / 1000);
  assert.equal(f.calls.sent.length, 1);
  assert.equal(f.calls.sent[0].message, `❌ 下载失败（${secs}s）：bad file.bin。日志尾部：s44\n s45\n E46\n`);
  assert.ok(f.calls.logs.some((args) => String(args[0]).includes(`${job.id} 失败 vae/bad file.bin`)));
  res = await f.call('POST', '/api/download/start', { body: f.startBody({ filename: 'long.bin' }) });
  assert.equal(res.status, 200);
  const second = f.children[1];
  second.stderr.emit('data', 'z'.repeat(500));
  second.emit('close', 1);
  await settle();
  const longJob = f.manager.jobs[0];
  const longSecs = Math.round((longJob.finishedAt - longJob.startedAt) / 1000);
  assert.equal(f.calls.sent[1].message, `❌ 下载失败（${longSecs}s）：long.bin。日志尾部：${'z'.repeat(240)}`);
});

test('桥接与离线夹具均注册下载模块', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const bridge = readFileSync(path.join(root, 'src/bridge.js'), 'utf8');
  const harness = readFileSync(path.join(root, 'scripts/audit-bridge-harness.mjs'), 'utf8');
  const regression = readFileSync(path.join(root, 'scripts/test-refactor-regressions.mjs'), 'utf8');
  assert.ok(bridge.includes("import { registerDownloadRoutes } from './media/download-routes.js';"));
  assert.equal(bridge.match(/registerDownloadRoutes\(routes\.on,/g)?.length, 1);
  assert.ok(bridge.includes('spawn, fs, path, os, logger: log,'));
  assert.equal(bridge.includes("url.pathname === '/api/download/start'"), false);
  assert.equal(bridge.includes("url.pathname === '/api/download/status'"), false);
  assert.equal(bridge.includes('const downloadJobs = []'), false);
  assert.ok(bridge.includes("['models.catalog', 'session.modelCatalog', 'session.models']"));
  assert.ok(bridge.includes('rpc/method-not-found'));
  assert.ok(harness.includes('"../src/media/download-routes.js",'));
  assert.ok(harness.includes("spawn: () => { throw new Error('测试夹具禁止启动真实子进程'); },"));
  assert.ok(regression.includes("['download routes', ['--test', 'scripts/test-download-routes.mjs']],"));
});

let bridgeHarness = null;
let harnessLoadError = null;
try {
  ({ bridgeHarness } = await import('./audit-bridge-harness.mjs'));
} catch (error) {
  harnessLoadError = error;
}
const integrationSkip = bridgeHarness ? false : '隔离派工快照缺少完整仓库依赖：' + String(harnessLoadError?.message ?? harnessLoadError).split('\n')[0];

async function integrationFixture(t, config = {}) {
  const calls = { spawn: [], children: [] };
  const fakeSpawn = (command, args, spawnOptions) => {
    const child = new FakeChild();
    calls.spawn.push({ command, args, spawnOptions });
    calls.children.push(child);
    return child;
  };
  const h = await bridgeHarness({
    config: {
      allow: { groups: ['456', '789'], private: ['123'] },
      sendDelayMs: 0,
      socialV2: { send: { burstIntervalMinMs: 0, burstIntervalMaxMs: 0, longGapProbability: 0 } },
      ...config,
    },
    globals: { spawn: fakeSpawn },
  });
  t.after(() => h.close());
  h.setMode('reserved2');
  const server = h.startConsoleServer();
  t.after(() => new Promise((resolve) => server.close(resolve)));
  if (!server.listening) await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  async function request(pathname, { method = 'GET', body, headers = {}, status = 200 } = {}) {
    const response = await fetch(base + pathname, {
      method,
      headers: { 'x-console-token': h.cfg.consoleToken, 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, status, `${method} ${pathname} ${JSON.stringify(data?.error)}`);
    return data;
  }
  return { h, calls, request, server };
}

test('桥接夹具集成：下载路由经真实控制台鉴权和双任务并发', { skip: integrationSkip, timeout: 15000 }, async (t) => {
  const f = await integrationFixture(t);
  const state = f.h.getSocialV2State('group:456');
  const headers = { 'x-agent-token': state.agentToken };
  const body = (filename) => ({ key: 'group:456', type: 'checkpoints', source: 'hf:owner/repo/' + filename, filename });
  const first = await f.request('/api/download/start', { method: 'POST', headers, body: body('fixture-a.bin') });
  assert.equal(first.ok, true);
  assert.match(first.jobId, /^dl-\d+$/);
  assert.equal(f.calls.spawn.length, 1);
  assert.deepEqual(f.calls.spawn[0].args, ['E:/program/comfy-model-dl.sh', 'checkpoints', 'hf:owner/repo/fixture-a.bin', 'fixture-a.bin']);
  const second = await f.request('/api/download/start', { method: 'POST', headers, body: body('fixture-b.bin') });
  assert.equal(second.ok, true);
  const limited = await f.request('/api/download/start', { method: 'POST', headers, body: body('fixture-c.bin'), status: 429 });
  assert.equal(limited.ok, false);
  const listed = await f.request('/api/download/status?key=group%3A456', { headers });
  assert.equal(listed.ok, true);
  assert.equal(listed.jobs.length, 2);
  await f.request('/api/download/status?key=group%3A456', { headers: { 'x-agent-token': 'invalid-token' }, status: 403 });
  await f.request('/api/download/status?key=group%3A789', { headers, status: 403 });
  const other = f.h.getSocialV2State('group:789');
  const empty = await f.request('/api/download/status?key=group%3A789', { headers: { 'x-agent-token': other.agentToken } });
  assert.deepEqual(empty.jobs, []);
  for (const child of f.calls.children) child.emit('close', null);
  await new Promise((resolve) => setTimeout(resolve, 25));
});

test('桥接夹具兼容：模型目录新 RPC 404 时回落 session.models', { skip: integrationSkip, timeout: 15000 }, async (t) => {
  const f = await integrationFixture(t);
  const methods = [];
  f.h.api.callUnary = async (method) => {
    methods.push(method);
    if (method === 'models.catalog' || method === 'session.modelCatalog') throw new Error('404 Not Found');
    if (method === 'session.models') {
      return { result: { ok: true, value: { groups: [{ id: 'legacy', models: [{ id: 'legacy-model' }] }] } } };
    }
    throw new Error('unexpected RPC ' + method);
  };
  const data = await f.request('/api/dsh/model');
  assert.deepEqual(methods, ['models.catalog', 'session.modelCatalog', 'session.models']);
  assert.equal(data.groups[0].id, 'legacy');
});

test('新版 DSH 模型目录用于读取和切换，服务故障不降级', { skip: integrationSkip }, async t => {
  const f = await integrationFixture(t);
  const methods = [];
  f.h.api.callUnary = async method => {
    methods.push(method);
    return { result: { ok: true, value: { groups: [{ id: 'fixture', models: [
      { id: 'route/next', reasoning: { efforts: ['off', 'medium', 'xhigh'].map(id => ({ id })) } }
    ] }] } } };
  };
  const path = '/api/dsh/model';
  const body = { provider: 'fixture', model: 'route/next' };
  await f.request(path, { method: 'POST', body });
  assert.deepEqual((await f.request(path)).options, ['medium', 'xhigh']);
  await f.request(path, { method: 'POST', body: { ...body, model: 'missing' }, status: 400 });
  f.h.api.callUnary = async method => { methods.push(method); throw new Error('HTTP 503'); };
  await f.request(path, { method: 'POST', body, status: 502 });
  assert.deepEqual(methods, Array(4).fill('models.catalog'));
});
