// 离线行为回归：钩子看门狗动态端点/token（四-1f）
// 仅用 Node 内置库；不读真实配置、不联网、不启停服务，所有依赖均为本地模拟。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHookWatchdog } from '../src/snowluma-hook-watchdog.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const clock = { now: 1_800_000_000_000 };

function okHistory() {
  const time = Math.floor((clock.now - 5000) / 1000);
  return {
    ok: true,
    status: 200,
    json: async () => ({ status: 'ok', data: { messages: [{ time, sender: { user_id: 20002 } }] } }),
  };
}

function makeFetch(calls, responder) {
  return async (url, init) => {
    const headers = init?.headers || {};
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: init?.method, authorization: headers.authorization, body });
    if (responder) return responder(url, init, headers, body);
    return okHistory();
  };
}

const results = [];
async function run(name, fn) {
  await fn();
  results.push(name);
}

// 1) 旧参数兼容：字符串 httpUrl（含尾斜杠）/ accessToken 仍按原行为工作。
await run('legacy-string-params', async () => {
  const calls = [];
  const alerts = [];
  const wd = createHookWatchdog({
    httpUrl: 'http://legacy.local:3000/',
    accessToken: 'legacy-token',
    getGroupIds: () => ['10001'],
    getLastChatAt: () => clock.now - 100000,
    getSelfId: () => '99999',
    fetchImpl: makeFetch(calls),
    now: () => clock.now,
    cfg: { consecutiveHits: 1, graceMs: 30000, activeMs: 300000, cooldownMs: 60000, autoRestart: false },
    onAlert: (info) => alerts.push(info),
  });
  const snap = await wd.checkOnce();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://legacy.local:3000/get_group_msg_history');
  assert.equal(calls[0].authorization, 'Bearer legacy-token');
  assert.deepEqual(calls[0].body, { group_id: '10001', count: 5 });
  assert.equal(snap.status, 'alert');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].action, 'alert');
  wd.stop();
});

// 2) 动态取值函数：切换配置后下一轮探测必须使用新 httpUrl / accessToken。
await run('dynamic-switch-httpUrl-accessToken', async () => {
  const state = { httpUrl: 'http://first.local:3000', accessToken: 'tok-1' };
  const calls = [];
  const wd = createHookWatchdog({
    httpUrl: () => state.httpUrl,
    accessToken: () => state.accessToken,
    getGroupIds: () => ['10001'],
    getLastChatAt: () => clock.now - 100000,
    getSelfId: () => '99999',
    fetchImpl: makeFetch(calls, (url, init, headers) => {
      assert.equal(url, String(state.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '') + '/get_group_msg_history');
      assert.equal(headers.authorization, state.accessToken ? 'Bearer ' + state.accessToken : undefined);
      return okHistory();
    }),
    now: () => clock.now,
    cfg: { consecutiveHits: 1, graceMs: 30000, activeMs: 300000, cooldownMs: 60000, autoRestart: false },
  });
  await wd.checkOnce();
  assert.equal(calls[0].url, 'http://first.local:3000/get_group_msg_history');
  assert.equal(calls[0].authorization, 'Bearer tok-1');

  state.httpUrl = 'http://second.local:4000/';
  state.accessToken = 'tok-2';
  clock.now += 1000;
  await wd.checkOnce();
  assert.equal(calls[1].url, 'http://second.local:4000/get_group_msg_history');
  assert.equal(calls[1].authorization, 'Bearer tok-2');

  state.httpUrl = '';
  state.accessToken = '';
  clock.now += 1000;
  await wd.checkOnce();
  assert.equal(calls[2].url, 'http://127.0.0.1:3000/get_group_msg_history');
  assert.equal(calls[2].authorization, undefined);
  wd.stop();
});

// 3) 多群一轮探测中每群都用最新配置；中途切换不影响已发出的请求，下一轮立即生效。
await run('dynamic-multi-group-round', async () => {
  const state = { httpUrl: 'http://round-a.local:3000', accessToken: 'round-a' };
  const calls = [];
  const wd = createHookWatchdog({
    httpUrl: () => state.httpUrl,
    accessToken: () => state.accessToken,
    getGroupIds: () => ['10001', '10002'],
    getLastChatAt: () => clock.now - 100000,
    getSelfId: () => '99999',
    fetchImpl: makeFetch(calls, (url, init, headers) => {
      assert.equal(url, state.httpUrl + '/get_group_msg_history');
      assert.equal(headers.authorization, 'Bearer ' + state.accessToken);
      return okHistory();
    }),
    now: () => clock.now,
    cfg: { consecutiveHits: 1, graceMs: 30000, activeMs: 300000, cooldownMs: 60000, autoRestart: false },
  });
  await wd.checkOnce();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c.body.group_id), ['10001', '10002']);
  state.httpUrl = 'http://round-b.local:5000';
  state.accessToken = 'round-b';
  clock.now += 1000;
  await wd.checkOnce();
  assert.equal(calls.length, 4);
  assert.equal(calls[2].url, 'http://round-b.local:5000/get_group_msg_history');
  assert.equal(calls[3].url, 'http://round-b.local:5000/get_group_msg_history');
  assert.equal(calls[2].authorization, 'Bearer round-b');
  assert.equal(calls[3].authorization, 'Bearer round-b');
  wd.stop();
});

// 4) 切换端点后触发重启：本轮探测用新端点，spawnRestart 与告警各只触发一次。
await run('dynamic-switch-restart', async () => {
  const state = { httpUrl: 'http://a.local:3000', accessToken: 'a' };
  const calls = [];
  const restarts = [];
  const alerts = [];
  const wd = createHookWatchdog({
    httpUrl: () => state.httpUrl,
    accessToken: () => state.accessToken,
    getGroupIds: () => ['10001'],
    getLastChatAt: () => clock.now - 100000,
    getSelfId: () => '99999',
    fetchImpl: makeFetch(calls, (url) => {
      assert.equal(url, state.httpUrl + '/get_group_msg_history');
      return okHistory();
    }),
    spawnRestart: async () => { restarts.push({ url: state.httpUrl, token: state.accessToken }); },
    now: () => clock.now,
    cfg: { consecutiveHits: 2, graceMs: 30000, activeMs: 300000, cooldownMs: 60000, autoRestart: true },
    onAlert: (info) => alerts.push(info),
  });
  const first = await wd.checkOnce();
  assert.equal(first.status, 'suspect');
  assert.equal(restarts.length, 0);
  state.httpUrl = 'http://b.local:5000';
  state.accessToken = 'b';
  clock.now += 1000;
  const second = await wd.checkOnce();
  assert.equal(calls[1].url, 'http://b.local:5000/get_group_msg_history');
  assert.equal(calls[1].authorization, 'Bearer b');
  assert.equal(second.status, 'restarting');
  assert.equal(restarts.length, 1);
  assert.deepEqual(restarts[0], { url: 'http://b.local:5000', token: 'b' });
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].action, 'restart');
  wd.stop();
});

// 5) bridge.startHookWatchdog 行为回归：真实执行 bridge.js 中的函数源码，
//    确认传给 createHookWatchdog 的是动态取值函数，cfg 变更后取到新值，其余接口保持不变。
await run('bridge-wiring-dynamic-getters', async () => {
  const bridgePath = path.join(ROOT, 'src', 'bridge.js');
  const lines = fs.readFileSync(bridgePath, 'utf8').split(/\r?\n/);
  const startIdx = lines.findIndex((l) => l.startsWith('  function startHookWatchdog() {'));
  assert.ok(startIdx >= 0, 'bridge.js 缺少 startHookWatchdog');
  let endIdx = -1;
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (lines[i] === '  }') { endIdx = i; break; }
  }
  assert.ok(endIdx > startIdx, '无法定位 startHookWatchdog 结束行');
  const fnSrc = lines.slice(startIdx, endIdx + 1).join('\n');
  const wrapper = new Function(
    'cfg', 'log', 'path', 'ROOT', 'spawn', 'createHookWatchdog', 'snowlumaHealth', 'selfUserId',
    'let hookWatchdogRef = null;\n' + fnSrc + '\nreturn { startHookWatchdog, getRef: () => hookWatchdogRef };'
  );
  const cfg = {
    snowluma: { httpUrl: 'http://a.local:3000', accessToken: 'tok-a', hookWatchdog: { enabled: true, intervalMs: 15000, autoRestart: false } },
    allow: { groups: ['10001'] },
  };
  const logs = [];
  const health = { lastChatAt: 123 };
  let captured = null;
  let started = 0;
  let createdWd = null;
  const api = wrapper(
    cfg,
    (m) => logs.push(m),
    path,
    ROOT,
    () => { throw new Error('测试不应启动真实重启进程'); },
    (opts) => {
      captured = opts;
      createdWd = { start() { started += 1; }, snapshot() { return {}; }, stop() {}, checkOnce: async () => ({}) };
      return createdWd;
    },
    health,
    '99999'
  );
  api.startHookWatchdog();
  assert.ok(captured, 'startHookWatchdog 应创建看门狗');
  assert.equal(typeof captured.httpUrl, 'function', 'bridge 应传动态 httpUrl 取值函数');
  assert.equal(typeof captured.accessToken, 'function', 'bridge 应传动态 accessToken 取值函数');
  assert.equal(captured.httpUrl(), 'http://a.local:3000');
  assert.equal(captured.accessToken(), 'tok-a');
  cfg.snowluma.httpUrl = 'http://b.local:4000';
  cfg.snowluma.accessToken = 'tok-b';
  assert.equal(captured.httpUrl(), 'http://b.local:4000');
  assert.equal(captured.accessToken(), 'tok-b');
  cfg.snowluma.accessToken = '';
  assert.equal(captured.accessToken(), '');
  cfg.snowluma.httpUrl = '';
  assert.equal(captured.httpUrl(), 'http://127.0.0.1:3000');
  assert.equal(started, 1);
  assert.equal(api.getRef(), createdWd, 'hookWatchdogRef 应指向新建的看门狗实例');
  assert.deepEqual(captured.getGroupIds(), ['10001']);
  assert.equal(captured.getLastChatAt(), 123);
  assert.equal(captured.getSelfId(), '99999');
  assert.equal(captured.cfg, cfg.snowluma.hookWatchdog);
});

console.log('test-four-1f: 全部通过（' + results.length + ' 项）');
console.log(results.map((n) => '  - ' + n).join('\n'));
