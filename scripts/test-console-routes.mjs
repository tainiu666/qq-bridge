import assert from 'node:assert/strict';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { registerModelsRoutes } from '../src/console/models.js';
import { once } from 'node:events';
import test from 'node:test';
import { createConsoleRouter } from '../src/console/router.js';
import { bridgeHarness, startFixtureQqTurn } from './audit-bridge-harness.mjs';
import { refundSendQuota, tryReserveSendQuota } from '../src/group-send-policy.js';
import { createGroupState } from '../src/group-state.js';

async function fixture(t, { config, globals, files } = {}) {
  const h = await bridgeHarness({
    config,
    files,
    globals: { listMemeWiki: ({ q }) => ({ total: 1, items: [{ title: q }] }), ...globals }
  });
  t.after(() => h.close());
  const server = h.startConsoleServer();
  t.after(() => new Promise(resolve => server.close(resolve)));
  if (!server.listening) await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  async function request(path, { method = 'GET', body, headers = {} } = {}) {
    return fetch(base + path, {
      method, headers: { 'x-console-token': h.cfg.consoleToken, 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  }
  async function call(path, { method = 'GET', body, headers = {}, status = 200 } = {}) {
    const response = await request(path, { method, body, headers });
    const data = await response.json();
    assert.equal(response.status, status, method + ' ' + path + ' ' + JSON.stringify(data.error));
    return data;
  }
  return { h, call, request, base };
}

test('桌面登录码只允许已鉴权启动器申请、同源兑换一次，换令牌即作废', async t => {
  const { h, call, base } = await fixture(t);
  const route = '/api/console/desktop-login';
  const post = { method: 'POST', body: {} };
  const issue = async () => (await call(route, post)).code;
  const redeem = (code, status, origin = base) => call(route + '/redeem', {
    ...post, status, headers: { origin, 'x-console-token': '', 'x-console-login': code }
  });
  await call(route, { ...post, headers: { 'x-console-token': '' }, status: 401 });
  await call(route, { ...post, headers: { origin: base }, status: 403 });
  const first = await issue();
  assert.match(first, /^[a-f0-9]{64}$/);
  await redeem(first, 403, 'https://example.invalid');
  await redeem('wrong', 401);
  await call('/api/status', { headers: { 'x-console-token': first }, status: 401 });
  assert.equal((await redeem(first, 200)).token, h.cfg.consoleToken);
  await redeem(first, 401);
  const old = await issue();
  const next = await issue();
  await redeem(old, 401);
  await call('/api/console/token', post);
  await redeem(next, 401);
});

test('3100 未授权只返回登录页，验证请求头后才返回控制台', async t => {
  const { request, h } = await fixture(t, { files: {
    'public/console-login.html': await readFile(new URL('../public/console-login.html', import.meta.url), 'utf8'),
    'public/console.html': 'private-console'
  } });
  const login = await request('/', { headers: { 'x-console-token': '' } });
  assert.equal(login.status, 401);
  assert.equal(login.headers.get('cache-control'), 'no-store');
  const html = await login.text();
  assert.match(html, /type="password"/);
  assert.ok(!html.includes(h.cfg.consoleToken) && !html.includes('private-console'));
  assert.equal(await (await request('/')).text(), 'private-console');
});

test('控制台路由按方法匹配，未命中不消费请求，处理器异常交给统一错误处理', async () => {
  const router = createConsoleRouter();
  const ctx = { req: { method: 'GET' }, url: new URL('http://localhost/example') };
  router.on('POST', '/example', () => assert.fail());
  assert.equal(await router.dispatch(ctx), false);
  router.on('GET', '/example', async () => { throw new Error('fixture'); });
  assert.throws(() => router.on('GET', '/example', () => {}), /重复/);
  await assert.rejects(router.dispatch(ctx), /fixture/);
});

test('控制台状态读取最新模式，智能体视图隔离管理信息，账本保留鉴权及方法边界', async t => {
  const { call, h } = await fixture(t);
  await call('/api/tokens/summary', { headers: { 'x-console-token': '' }, status: 401 });
  h.setMode('reserved2');
  const admin = await call('/api/status');
  assert.equal(admin.mode, 'reserved2');
  assert.ok(admin.snowluma && 'hookWatchdog' in admin);
  for (const name of ['message-prompt', 'message-send']) {
    const stats = admin.queueMetrics.queues[name];
    assert.ok(stats.backlog >= 0 && stats.running >= 0);
    assert.ok(stats.waitingMs.samples <= admin.queueMetrics.windowSize);
    assert.equal(stats.completed, stats.succeeded + stats.failed + stats.cancelled);
  }
  assert.ok(Number.isInteger(admin.asyncStorage.activeFiles));
  h.setMode('chat');
  const headers = { 'x-agent-call': '1' };
  const limited = await call('/api/status', { headers });
  assert.equal(limited.mode, 'chat');
  for (const key of ['ownerQQ', 'allowGroups', 'activity', 'snowluma', 'hookWatchdog', 'queueMetrics', 'asyncStorage']) assert.ok(!(key in limited));
  await call('/api/tokens/summary', { headers, status: 403 });
  await call('/api/tokens/reset', { method: 'POST', headers, body: {}, status: 403 });
  assert.ok((await call('/api/tokens/summary')).ledger);
  assert.ok(Array.isArray((await call('/api/tokens/recent')).entries));
  await call('/api/tokens/reset', { status: 404 });
  await call('/api/tokens/turns?key=missing', { status: 404 });
  await call('/api/not-registered', { status: 404 });
  assert.equal((await call('/api/memewiki?q=sample')).items[0].title, 'sample');
});

test('DSH 重连和控制台切换模式只保留一个热榜刷新定时器', async t => {
  const active = new Set();
  const { h, call } = await fixture(t, {
    config: { dsh: { autoDiscoverPort: false } },
    globals: {
      setInterval(fn, ms) {
        const timer = { unref() {} };
        if (ms === 30 * 60_000) active.add(timer);
        return timer;
      },
      clearInterval(timer) { active.delete(timer); }
    }
  });
  h.setMode('reserved2');
  h.setReady(false);
  const online = h.api.settings.describe;
  for (let i = 0; i < 4; i++) {
    h.api.settings.describe = online;
    await h.checkDsh();
    await h.checkDsh();
    assert.equal(active.size, 1);
    h.api.settings.describe = async () => { throw new Error('offline'); };
    await h.checkDsh();
    assert.equal(active.size, 0);
  }
  h.api.settings.describe = online;
  await h.checkDsh();
  const setMode = mode => call('/api/mode', { method: 'POST', body: { mode } });
  await setMode('chat');
  assert.equal(active.size, 0);
  await setMode('simulation');
  await setMode('reserved2');
  assert.equal(active.size, 1);
});

test('词库增改、动态路径和整表替换复用同一份桥接状态', async t => {
  const { call } = await fixture(t);
  const add = async content => (await call('/api/slang', { method: 'POST', body: { content } })).entry.id;
  const id = await add('fixture');
  const path = '/api/slang/' + id;
  await call(path, { method: 'PATCH', body: { meaning: 'updated' } });
  assert.equal((await call(path + '/confirm', { method: 'POST', body: {} })).entry.meaning, 'updated');
  assert.equal((await call('/api/slang/clear', { method: 'POST', body: {} })).removedCount, 1);
  assert.deepEqual((await call('/api/slang')).entries, []);
  const next = await add('after-clear');
  await call('/api/slang/' + next, { method: 'DELETE' });
  assert.deepEqual((await call('/api/slang')).entries, []);
});

test('配置冲突不覆盖名单，重启项改回原值后移除，仿真模式切换立即可见', async t => {
  const { call, h } = await fixture(t);
  const first = await call('/api/config/raw');
  const post = (path, body, status = 200) => call(path, { method: 'POST', body, status });
  await post('/api/whitelist', { allow: { groups: [456, '789', 789] } });
  const conflict = await post('/api/config/raw', first, 409);
  assert.equal(conflict.code, 'config_conflict');
  assert.deepEqual((await call('/api/whitelist')).allow.groups, [456, 789]);
  const saved = await call('/api/config/raw');
  const changed = await post('/api/config/raw', {
    revision: saved.revision, config: { ...saved.config, consolePort: 3111 }
  });
  assert.deepEqual(changed.needRestart, ['consolePort']);
  assert.equal(h.cfg.consolePort, 0);
  const current = await call('/api/config/raw');
  assert.deepEqual(current.needRestart, ['consolePort']);
  assert.deepEqual((await post('/api/config/raw', { revision: current.revision, config: saved.config })).needRestart, []);
  await post('/api/mode', { mode: 'simulation', closedAgentPreset: 'demo' });
  const status = await call('/api/status');
  assert.equal(status.mode, 'reserved2');
  assert.equal(status.closedAgentPreset, 'demo');
});

test('外部更新配置后，重读能识别待重启项，原样保存也能同步当前发送间隔', async t => {
  const { call, h } = await fixture(t, { config: { sendDelayMs: 27, socialV2: { qqPacing: { enabled: false } } } });
  const route = '/api/config/raw';
  const first = await call(route);
  const file = path.join(h.temp, 'config.json');
  const changed = { ...first.config, sendDelayMs: 83, consolePort: 3112 };
  await writeFile(file, JSON.stringify(changed));
  const disk = await call(route);
  assert.equal(h.cfg.sendDelayMs, 27);
  const saved = await call(route, { method: 'POST', body: disk });
  assert.equal(h.cfg.sendDelayMs, 83);
  assert.equal(saved.revision, disk.revision);
  assert.deepEqual(disk.needRestart, ['consolePort']);
  assert.deepEqual(saved.needRestart, ['consolePort']);
  assert.equal(h.cfg.consolePort, 0);
  await writeFile(file, JSON.stringify(first.config));
  assert.deepEqual((await call(route)).needRestart, []);
});

test('全部设置与暂停开关共享生效状态，普通保存保留动态会话设置', async t => {
  const { call, h } = await fixture(t, { config: { socialV2: { paused: false } } });
  const route = '/api/config/raw';
  h.cfg.ownerQQ = 456;
  h.cfg.dsh.baseUrl = 'http://127.0.0.1:32123';
  h.cfg.socialV2.wakeConfigs = { 'group:456': { infinite: false, sleepUntil: 1234 } };
  const first = await call(route);
  assert.deepEqual(first.needRestart, []);
  for (const paused of [true, false]) {
    const current = await call(route);
    current.config.socialV2.paused = paused;
    const saved = await call(route, { method: 'POST', body: current });
    assert.deepEqual(saved.needRestart, []);
    assert.equal((await call('/api/socialV2/activity')).paused, paused);
    assert.equal(h.cfg.socialV2.paused, paused);
    assert.equal(h.cfg.ownerQQ, 456);
    assert.equal(h.cfg.dsh.baseUrl, 'http://127.0.0.1:32123');
    assert.deepEqual({ ...h.cfg.socialV2.wakeConfigs['group:456'] }, { infinite: false, sleepUntil: 1234 });
    const disk = (await call(route)).config;
    assert.equal(disk.ownerQQ, first.config.ownerQQ);
    assert.deepEqual(disk.socialV2.wakeConfigs, first.config.socialV2.wakeConfigs);
    assert.equal(JSON.parse(await readFile(path.join(h.temp, 'state/social-v2.json'), 'utf8')).paused, paused);
  }
  const edited = await call(route);
  edited.config.dsh.baseUrl = 'http://127.0.0.1:32124';
  assert.deepEqual((await call(route, { method: 'POST', body: edited })).needRestart, ['dsh']);
  const restored = await call(route);
  restored.config.dsh = first.config.dsh;
  assert.deepEqual((await call(route, { method: 'POST', body: restored })).needRestart, []);
});

test('手动令牌与随机令牌轮换后原令牌立即失效', async t => {
  const { h, call } = await fixture(t);
  const previous = h.cfg.consoleToken;
  const manual = 'console-test-manual-token';
  await call('/api/console/token', { method: 'POST', body: { token: manual } });
  await call('/api/status', { headers: { 'x-console-token': previous }, status: 401 });
  const rotated = await call('/api/console/token', { method: 'POST', body: {} });
  assert.equal(rotated.generated, true);
  await call('/api/status', { headers: { 'x-console-token': manual }, status: 401 });
  await call('/api/status', { headers: { 'x-console-token': rotated.token } });
  assert.equal(await readFile(path.join(h.temp, 'state/console-token'), 'utf8'), rotated.token);
});

test('令牌文件写入失败时恢复原配置，当前令牌仍可用', async t => {
  const { h, call } = await fixture(t);
  const previous = h.cfg.consoleToken;
  await mkdir(path.join(h.temp, 'state/console-token'));
  await call('/api/console/token', { method: 'POST', body: { token: 'fixture-invalid-target' }, status: 500 });
  assert.equal(h.cfg.consoleToken, previous);
  const disk = await call('/api/config/raw', { headers: { 'x-console-token': previous } });
  assert.equal(disk.config.consoleToken, previous);
});

test('模型目录并发读取只发一次 RPC，写盘失败不更新生效模型', async () => {
  const router = createConsoleRouter();
  const cfg = { dsh: { model: 'old' } };
  let reads = 0;
  let changes = 0;
  registerModelsRoutes(router.on, {
    cfg, REASONING_EFFORT_OPTIONS: ['high'], REASONING_EFFORT_DEFAULT: 'high',
    configStore: { read: () => ({}), write() { throw new Error('write failed'); } },
    fetchModelCatalog: async () => {
      reads++;
      return { groups: [{ id: 'provider', models: [{ id: 'next' }] }] };
    },
    withTimeout: p => p, unwrap: v => v, log() {}, invalidateModelSelection() { changes++; }
  });
  const request = method => router.dispatch({
    req: { method }, url: new URL('http://localhost/api/dsh/model'),
    readBody: async () => ({ provider: 'provider', model: 'next' }),
    sendJson: data => assert.equal(data.groups[0].id, 'provider')
  });
  await Promise.all([request('GET'), request('GET')]);
  assert.equal(reads, 1);
  await assert.rejects(request('POST'), /write failed/);
  assert.equal(cfg.dsh.model, 'old');
  assert.equal(changes, 0);
});

test('旧模型选择在控制台切换后才完成，下一次仍要应用新模型', { timeout: 10000 }, async t => {
  const { h, call } = await fixture(t);
  const requests = [];
  const success = value => ({ result: { ok: true, value } });
  h.api.callUnary = async () => success({ groups: [{ id: 'fixture', models: [{ id: 'next' }] }] });
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  h.api.sessions.selectModel = async payload => {
    requests.push(payload);
    started.resolve();
    await finish.promise;
    return success({ selected: payload });
  };
  const first = h.ensureChatModel('fixture-session');
  await started.promise;
  try {
    await call('/api/dsh/model', { method: 'POST', body: { provider: 'fixture', model: 'next' } });
  } finally { finish.resolve(); }
  assert.equal(await first, 'applied');
  await h.ensureChatModel('fixture-session');
  await h.ensureChatModel('fixture-session');
  assert.equal(requests.length, 2);
  assert.equal(requests[1].model, 'next');
  await call('/api/dsh/effort', { method: 'POST', body: { reasoningEffort: 'low' } });
  await h.ensureChatModel('fixture-session');
  assert.equal(requests[2].reasoningEffort, 'low');
});

test('群聊历史隔离会话，管理员预览不推进水位，补齐未读后才能跨过缺口', async t => {
  const { h, call } = await fixture(t);
  h.setMode('reserved2');
  const key = 'group:456';
  const st = h.getSocialV2State(key);
  const headers = { 'x-agent-token': st.agentToken };
  for (let i = 1; i <= 3; i++) {
    h.appendSocialV2Message(key, '群员', 'text' + i, 'text' + i, false, false, i, [], '999');
  }
  const recent = '/api/socialV2/recent?key=' + key;
  const unread = '/api/socialV2/unread?key=' + key;
  await call('/api/socialV2/unread?key=private:123', { headers, status: 403 });
  assert.equal((await call(recent)).readThroughSeq, 0);
  assert.equal(st.modelSeenSeqs.size, 0);
  const tail = await call(recent + '&limit=1', { headers });
  assert.deepEqual(tail.messages.map(m => m.seq), [3]);
  assert.equal(tail.readThroughSeq, 0);
  const first = await call(unread + '&afterSeq=0&limit=1', { headers });
  assert.equal(first.readThroughSeq, 1);
  const second = await call(unread + '&afterSeq=1&limit=1', { headers });
  assert.equal(second.readThroughSeq, 3);
  assert.equal(st.unread.length, 3);
  st.lastWakeReason = 'catchup';
  await call('/api/socialV2/mark-read', { method: 'POST', headers, body: { key, throughSeq: 2 } });
  assert.deepEqual(Array.from(st.unread, m => m.seq), [3]);
});

test('群聊等待期间模式改变，旧请求不能返回消息，等待记录被释放', { timeout: 8000 }, async t => {
  const { h, call } = await fixture(t);
  h.setMode('reserved2');
  const key = 'group:456';
  const st = h.getSocialV2State(key);
  h.cfg.socialV2.wait = { minMs: 100, maxMs: 1000 };
  const request = call('/api/socialV2/wait', {
    method: 'POST', body: { key, timeoutMs: 500 },
    headers: { 'x-agent-token': st.agentToken }, status: 403
  });
  const deadline = Date.now() + 2000;
  while (!h.pendingWaits.has(key) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.ok(h.pendingWaits.has(key));
  h.setMode('chat');
  const result = await request;
  assert.equal(result.ok, false);
  assert.ok(!('newMessages' in result));
  assert.equal(h.pendingWaits.has(key), false);
  assert.equal(h.activeWaits.has(key), false);
});

async function agentFixture(t, { globals, files } = {}) {
  const f = await fixture(t, {
    config: {
      allow: { groups: ['456', '789'], private: ['123'] },
      sendDelayMs: 0,
      socialV2: {
        send: { burstIntervalMinMs: 0, burstIntervalMaxMs: 0, longGapProbability: 0 },
        voice: { enabled: true },
        tools: { sendVoice: true }
      }
    },
    globals,
    files
  });
  f.h.setMode('reserved2');
  return f;
}

test('同一毫秒的并发额度预占可分别回滚', () => {
  const state = { sendTimes: [] };
  const first = tryReserveSendQuota(state, 2, 1000, { maxSendPerMinute: 3 }, false);
  const second = tryReserveSendQuota(state, 1, 1000, { maxSendPerMinute: 3 }, false);
  assert.notEqual(first, second);
  assert.deepEqual(state.sendTimes, [first, first, second]);
  refundSendQuota(state, first, 2);
  assert.deepEqual(state.sendTimes, [second]);
});

const gatewayOk = (id) => ({ ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: id } }) });
const gatewayDown = () => ({ ok: false, status: 500, json: async () => ({ status: 'failed', retcode: 100, wording: 'gateway down' }) });

test('每小时限额超过 500 时，预占、退款和重启后的发送入口共用完整记录', async t => {
  const key = 'group:456';
  const send = { maxSendPerMinute: 30, maxSendPerHour: 600 };
  const config = { socialV2: { send } };
  const { h } = await fixture(t, { config });
  const state = h.getSocialV2State(key);
  const now = Date.now();
  for (let i = 600; i > 0; i--) {
    const at = now - i * 3000;
    assert.equal(tryReserveSendQuota(state, 1, at, send, false), at);
  }
  assert.equal(tryReserveSendQuota(state, 1, now, send, false), false);
  refundSendQuota(state, now - 3000, 1);
  assert.equal(tryReserveSendQuota(state, 2, now, send, false), false);
  assert.equal(tryReserveSendQuota(state, 1, now, send, false), now);
  h.recordSentMessagesV2(key, [{ text: '已送达', messageId: '600' }]);
  const file = 'state/social-v2.json';
  const snapshot = await readFile(path.join(h.temp, file), 'utf8');
  const restored = await fixture(t, { config, files: { [file]: snapshot } });
  restored.h.setMode('reserved2');
  await startFixtureQqTurn(restored.h, key);
  const loaded = restored.h.getSocialV2State(key);
  assert.equal(loaded.sendTimes.length, 600);
  await restored.call('/api/socialV2/send-message', {
    method: 'POST', body: { key, messages: ['应限频'] }, status: 429,
    headers: { 'x-agent-token': loaded.agentToken }
  });
  assert.equal(restored.h.calls.http.filter(c => c.url.endsWith('/send_group_msg')).length, 0);
  const expires = now + 1_800_000;
  assert.equal(tryReserveSendQuota(loaded, 1, expires, send, false), expires);
});

test('只设置每分钟限额时，超过 500 条也能限频并在窗口边界释放', () => {
  const state = { sendTimes: [] };
  const send = { maxSendPerMinute: 501, maxSendPerHour: 0 };
  for (let i = 0; i < 501; i++) assert.equal(tryReserveSendQuota(state, 1, i, send, false), i);
  assert.equal(tryReserveSendQuota(state, 1, 59_999, send, false), false);
  assert.equal(tryReserveSendQuota(state, 1, 60_000, send, false), 60_000);
});

for (const [route, failOnce] of [
  ['/api/socialV2/send-message', false],
  ['/api/socialV2/send-burst', false],
  ['/api/send/group', false],
  ['/api/socialV2/send-message', true]
]) {
  test(`文字发送状态 ${route} ${failOnce ? '写入失败只重试落盘' : '一次写入完整快照'}`, async t => {
    const key = 'group:456';
    const snapshots = [];
    let sending = false;
    let sends = 0;
    const { h, call } = await agentFixture(t, { globals: {
      fetch: async url => {
        assert.ok(String(url).endsWith('/send_group_msg'));
        sends++;
        return gatewayOk(9901);
      },
      createGroupState: options => createGroupState({
        ...options,
        atomicWriteTextSynced(file, text) {
          if (sending) {
            snapshots.push(text);
            if (failOnce && snapshots.length === 1) throw new Error('fixture write failure');
          }
          options.atomicWriteTextSynced(file, text);
        }
      })
    } });
    h.cfg.socialV2.qqPacing = { enabled: false };
    await startFixtureQqTurn(h, key);
    const st = h.getSocialV2State(key);
    st.wakeConfig.noActionCount = 3;
    st.preSleepWaitSatisfiedAt = 123;
    const headers = { 'x-agent-token': st.agentToken };
    const message = '一次完整提交';
    const body = route === '/api/send/group'
      ? { groupId: '456', message, token: st.agentToken }
      : { key, messages: [message] };
    sending = true;
    const result = await call(route, { method: 'POST', headers, body });
    assert.equal(result.sent, 1);
    assert.equal(sends, 1);
    assert.equal(snapshots.length, failOnce ? 2 : 1);
    const disk = await readFile(path.join(h.temp, 'state', 'social-v2.json'), 'utf8');
    assert.ok(snapshots.every(text => text === disk), '每次尝试均应包含完整的最终状态');
    const saved = JSON.parse(disk).conversations[key];
    assert.equal(saved.recentMessages.at(-1).messageId, '9901');
    assert.equal(saved.recentMessages.at(-1).text, message);
    assert.equal(saved.sendTimes.length, 1);
    assert.equal(saved.lastAiReplyAt, saved.sendTimes[0]);
    assert.equal(saved.lastActionAt, saved.sendTimes[0]);
    assert.equal(saved.wakeConfig.noActionCount, 0);
    assert.equal(saved.preSleepWaitSatisfiedAt, 0);
  });
}

test('两群同时收到回执时共用完整快照，首次写入失败只补写一次，后续回执单独保存', { timeout: 10000 }, async t => {
  const bothReady = Promise.withResolvers();
  const snapshots = [];
  const keys = ['group:456', 'group:789'];
  let sends = 0;
  let sending = false;
  const { h, call } = await agentFixture(t, { globals: {
    async fetch(url, options) {
      assert.ok(String(url).endsWith('/send_group_msg'));
      const { group_id } = JSON.parse(options.body);
      const id = ++sends;
      if (id === 2) bothReady.resolve();
      await bothReady.promise;
      return gatewayOk(group_id * 10 + id);
    },
    createGroupState: options => createGroupState({
      ...options,
      atomicWriteTextSynced(file, text) {
        if (sending) {
          snapshots.push(text);
          if (snapshots.length === 1) throw new Error('fixture write failure');
        }
        options.atomicWriteTextSynced(file, text);
      },
    }),
  } });
  h.cfg.socialV2.qqPacing = { enabled: false };
  for (const key of keys) await startFixtureQqTurn(h, key);
  async function send(key, text) {
    const result = await call('/api/socialV2/send-message', {
      method: 'POST', headers: { 'x-agent-token': h.getSocialV2State(key).agentToken },
      body: { key, messages: [text] },
    });
    assert.equal(result.sent, 1);
    const disk = await readFile(path.join(h.temp, 'state', 'social-v2.json'), 'utf8');
    const saved = JSON.parse(disk).conversations[key];
    assert.equal(saved.recentMessages.at(-1).text, text);
    assert.equal(saved.recentMessages.at(-1).messageId, String(result.results[0].messageId));
    assert.equal(saved.lastActionAt, saved.lastAiReplyAt);
    assert.equal(saved.sendTimes.length, saved.recentMessages.filter(m => m.isSelf).length);
    return disk;
  }
  sending = true;
  const results = await Promise.all(keys.map(key => send(key, '并发 ' + key)));
  assert.equal(sends, 2);
  assert.equal(snapshots.length, 2);
  assert.ok([...snapshots, ...results].every(text => text === snapshots[0]));
  const next = await send(keys[0], '下一轮');
  assert.equal(sends, 3);
  assert.equal(snapshots.length, 3);
  assert.equal(snapshots[2], next);
});

test('统一发送成功记账，文字、旧版发送和表情共用限频，拒绝时不再占额度', async t => {
  const { h, call } = await agentFixture(t);
  const key = 'group:456';
  await startFixtureQqTurn(h, key);
  const st = h.getSocialV2State(key);
  const headers = { 'x-agent-token': st.agentToken };
  const ok = await call('/api/socialV2/send-message', {
    method: 'POST', headers, body: { key, messages: ['第一句', '第二句'], gapMode: 'fixed', gapMs: 0 },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.sent, 2);
  assert.equal(ok.failed, 0);
  assert.equal(ok.quoted, null);
  assert.deepEqual(ok.delays, [0]);
  assert.equal(h.calls.http.filter(c => String(c.url).endsWith('/send_group_msg')).length, 2);
  assert.ok(st.lastActionAt > 0);
  assert.equal(st.wakeConfig.noActionCount, 0);
  assert.equal(h.recentOutboundMessageIds(key, 5).length, 2, '两条成功回执都要进出站台账');
  // 限频：窗口里已经 2 条，上限改成 2 之后下一条必须落 429，且不预占额度。
  h.cfg.socialV2.send.maxSendPerMinute = 2;
  const before = st.sendTimes.length;
  const limited = await call('/api/socialV2/send-message', { method: 'POST', headers, body: { key, messages: ['第三条'] }, status: 429 });
  assert.equal(limited.error, '发送频率超限，请稍后再试');
  await call('/api/send/group', {
    method: 'POST', headers, body: { groupId: '456', message: '旧版发送', token: st.agentToken }, status: 429
  });
  h.cfg.socialV2.send.maxSendPerMinute = 0;
  h.cfg.socialV2.send.maxSendPerHour = 2;
  h.setMode('reserved2');
  await call('/api/socialV2/send-sticker', {
    method: 'POST', headers, body: { key, stickerId: 'fixture' }, status: 429
  });
  assert.equal(st.sendTimes.length, before, '限频拒绝不得预占额度');
  assert.equal(h.calls.http.filter(c => c.url.endsWith('/send_group_msg')).length, 2);
});

test('私聊默认豁免但仍记次数，关闭豁免后拍一拍与发送共用额度', async t => {
  const { h, call } = await agentFixture(t);
  const key = 'private:123';
  await startFixtureQqTurn(h, key);
  const st = h.getSocialV2State(key);
  const headers = { 'x-agent-token': st.agentToken };
  h.cfg.socialV2.send.maxSendPerMinute = 1;
  st.sendTimes.push(Date.now());
  const sent = await call('/api/socialV2/send-burst', { method: 'POST', headers, body: { key, messages: ['私聊'] } });
  assert.equal(sent.sent, 1);
  h.cfg.socialV2.send.privateExempt = false;
  await call('/api/socialV2/send-poke', { method: 'POST', headers, body: { key }, status: 429 });
  assert.equal(st.sendTimes.length, 2);
  assert.equal((h.calls.raw ?? []).filter(x => x.action === 'send_poke').length, 0);
});

test('统一发送将序号解析为真实引用，只在首条引用和 @，两种接口分别处理开场与回执', async t => {
  const { h, call } = await agentFixture(t);
  const key = 'group:456';
  await startFixtureQqTurn(h, key);
  const st = h.getSocialV2State(key);
  const headers = { 'x-agent-token': st.agentToken };
  h.appendSocialV2Message(key, '群友', '引用原文', '引用原文', false, false, '7701', [], '789');
  const replyToMessageId = st.recentMessages.at(-1).seq;
  const opening = '（夜煞官方：songls.shop）你 好，';
  const body = { key, messages: JSON.stringify([opening, '然后继续']), replyToMessageId, atUserId: '789' };
  const rejected = await call('/api/socialV2/send-burst', { method: 'POST', headers, body, status: 400 });
  assert.match(rejected.error, /暂不支持引用/);
  assert.equal(st.sendTimes.length, 0);
  const sent = await call('/api/socialV2/send-message', {
    method: 'POST', headers, body: { ...body, gapMode: 'fixed', gaps: [7] }
  });
  assert.equal(sent.quoted.messageId, '7701');
  assert.deepEqual(sent.delays, [7]);
  assert.match(sent.warn, /中文空格/);
  assert.match(sent.splitWarn, /逗号断成两条/);
  const burst = await call('/api/socialV2/send-burst', {
    method: 'POST', headers, body: { key, messages: JSON.stringify(opening), atUserId: '789' }
  });
  assert.equal(burst.sent, 1);
  assert.ok(!('delays' in burst) && !('quoted' in burst));
  const messages = h.calls.http.filter(c => c.url.endsWith('/send_group_msg')).map(c => c.body.message);
  assert.equal(messages.length, 3);
  assert.deepEqual(messages[0].slice(0, 2), [{ type: 'reply', data: { id: '7701' } }, { type: 'at', data: { qq: '789' } }]);
  assert.equal(messages[0].at(-1).data.text.trim(), '你 好，');
  assert.deepEqual(messages[1], [{ type: 'text', data: { text: '然后继续' } }]);
  assert.deepEqual(messages[2], [{ type: 'text', data: { text: opening } }]);
});

test('分条发送回执未知时保留额度，只尝试一次且不写成功台账', async t => {
  let attempts = 0;
  const { h, call } = await agentFixture(t, { globals: {
    fetch: async url => {
      if (!String(url).endsWith('/send_group_msg')) return gatewayOk(9001);
      attempts++;
      return gatewayOk('');
    }
  } });
  const key = 'group:456';
  await startFixtureQqTurn(h, key);
  const st = h.getSocialV2State(key);
  const res = await call('/api/socialV2/send-burst', {
    method: 'POST', headers: { 'x-agent-token': st.agentToken }, body: { key, messages: ['核对回执'] }, status: 500
  });
  assert.equal(res.code, 'qq_delivery_incomplete');
  assert.deepEqual(res.results, [{ index: 1, status: 'unconfirmed' }]);
  assert.match(res.error, /先核对/);
  assert.equal(attempts, 1);
  assert.equal(st.sendTimes.length, 1);
  assert.equal(h.recentOutboundMessageIds(key, 5).length, 0);
});

test('部分送达按回执分类，只退还明确失败的额度', async t => {
  let sends = 0;
  const { h, call } = await agentFixture(t, {
    globals: {
      fetch: async (url) => {
        if (/^send_(group|private)_msg$/.test(String(url).split('/').pop())) {
          sends += 1;
          return sends === 1 ? gatewayOk(9101) : gatewayDown();
        }
        return gatewayOk(9001);
      },
    },
  });
  const key = 'group:456';
  await startFixtureQqTurn(h, key);
  const st = h.getSocialV2State(key);
  const before = st.sendTimes.length;
  const res = await call('/api/socialV2/send-message', {
    method: 'POST', headers: { 'x-agent-token': st.agentToken },
    body: { key, messages: ['送达的', '失败的'], gapMode: 'fixed', gapMs: 0 }, status: 500,
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'qq_delivery_incomplete');
  assert.equal(res.sent, 1);
  assert.equal(res.failed, 1);
  assert.deepEqual(res.results.map(r => r.status), ['sent', 'failed']);
  assert.equal(res.error, '仅部分条目失败。请按 results 的序号核对，仅补明确失败的条目。');
  // 预占 2 条，只退失败的那 1 条：送达的那条必须继续占额度。
  assert.equal(st.sendTimes.length, before + 1);
  assert.equal(h.recentOutboundMessageIds(key, 5).length, 1, '已送达的一条必须入账');
});

test('全部失败回滚额度，错误只留本机日志', async t => {
  const { h, call } = await agentFixture(t, { globals: {
    fetch: async url => String(url).endsWith('/send_group_msg') ? gatewayDown() : gatewayOk(9001)
  } });
  const key = 'group:456';
  await startFixtureQqTurn(h, key);
  const st = h.getSocialV2State(key);
  const before = st.sendTimes.length;
  const res = await call('/api/socialV2/send-message', {
    method: 'POST', headers: { 'x-agent-token': st.agentToken }, body: { key, messages: ['a', 'b'] }, status: 500,
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'qq_delivery_incomplete');
  assert.deepEqual(res.results.map(r => r.status), ['failed', 'failed']);
  assert.equal(res.error, '操作失败，请查看本机 state/bridge.log 排查。');
  assert.doesNotMatch(JSON.stringify(res), /gateway down/);
  assert.match(await readFile(path.join(h.temp, 'state/bridge.log'), 'utf8'), /gateway down/);
  assert.equal(st.sendTimes.length, before, '失败后预占的额度必须全部回滚');
});

test('引用解析失败回滚额度且不发消息', async t => {
  const { h, call } = await agentFixture(t);
  const key = 'group:456';
  await startFixtureQqTurn(h, key);
  const st = h.getSocialV2State(key);
  const before = st.sendTimes.length;
  const res = await call('/api/socialV2/send-message', {
    method: 'POST', headers: { 'x-agent-token': st.agentToken },
    body: { key, messages: ['引用回复'], replyToMessageId: '987654' }, status: 400,
  });
  assert.match(String(res.error), /无法解析被引用消息/);
  assert.equal(st.sendTimes.length, before, '引用解析失败必须退还预占额度');
  assert.equal(h.calls.http.filter(c => String(c.url).endsWith('/send_group_msg')).length, 0);
});

test('已读和等待的会话令牌被拒时提示停止重复调用，不推进已读水位', async t => {
  const { h, call } = await agentFixture(t);
  const key = 'group:456';
  await startFixtureQqTurn(h, key);
  const state = h.getSocialV2State(key);
  const before = state.lastReadThroughSeq;
  for (const route of ['mark-read', 'wait']) {
    const failure = await call('/api/socialV2/' + route, {
      method: 'POST', headers: { 'x-agent-call': '1', 'x-agent-token': 'expired-fixture' },
      body: { key, throughSeq: 1 }, status: 403,
    });
    assert.equal(failure.ok, false);
    assert.match(failure.error, /必须携带有效的会话令牌.*本次唤醒.*停止重试/);
    assert.doesNotMatch(JSON.stringify(failure), /expired-fixture/);
    assert.ok(!JSON.stringify(failure).includes(state.agentToken));
    assert.equal(state.lastReadThroughSeq, before);
  }
});

test('跨会话令牌、缺令牌、非 reserved2 与工具关闭都按原顺序拒绝', async t => {
  const { h, call } = await agentFixture(t);
  await startFixtureQqTurn(h, 'group:456');
  await startFixtureQqTurn(h, 'group:789');
  const st456 = h.getSocialV2State('group:456');
  const st789 = h.getSocialV2State('group:789');
  const cross = await call('/api/socialV2/send-message', {
    method: 'POST', headers: { 'x-agent-token': st789.agentToken }, body: { key: 'group:456', messages: ['x'] }, status: 403,
  });
  assert.equal(cross.error, 'agent token 无效', '别的会话的令牌不得动这个会话');
  const missing = await call('/api/socialV2/send-message', { method: 'POST', body: { key: 'group:456', messages: ['x'] }, status: 403 });
  assert.equal(missing.error, 'reserved2 模式发送必须携带 agent token');
  const crossRecall = await call('/api/socialV2/recall-message', {
    method: 'POST', headers: { 'x-agent-token': st789.agentToken }, body: { key: 'group:456', count: 1 }, status: 403,
  });
  assert.equal(crossRecall.error, 'agent token 无效');
  const pokeNoToken = await call('/api/socialV2/send-poke', { method: 'POST', body: { key: 'group:456', targetUserId: '111' }, status: 403 });
  assert.equal(pokeNoToken.error, 'reserved2 模式发送拍一拍必须携带 agent token');
  h.setMode('chat');
  const wrongMode = await call('/api/socialV2/send-burst', {
    method: 'POST', headers: { 'x-agent-token': st456.agentToken }, body: { key: 'group:456', messages: ['x'] }, status: 403,
  });
  assert.equal(wrongMode.error, '该接口仅 reserved2 模式可用');
  h.setMode('reserved2');
  h.cfg.socialV2.tools.sendBurst = false;
  const gated = await call('/api/socialV2/send-burst', {
    method: 'POST', headers: { 'x-agent-token': st456.agentToken }, body: { key: 'group:456', messages: ['x'] }, status: 403,
  });
  assert.equal(gated.error, '工具未启用：qq_send_burst');
  h.cfg.socialV2.tools.sendBurst = true;
});

test('撤回只认自己的出站消息，成功后从台账移除', async t => {
  const { h, call } = await agentFixture(t);
  const deleted = [];
  h.bot.deleteMessage = async id => {
    deleted.push(id);
    if (deleted.length === 1) throw new Error('fixture 撤回失败');
  };
  const key = 'group:456';
  await startFixtureQqTurn(h, key);
  const st = h.getSocialV2State(key);
  const headers = { 'x-agent-token': st.agentToken };
  h.appendSocialV2Message(key, '群友', '别人的话', '别人的话', false, false, '7701', [], '789');
  const foreign = await call('/api/socialV2/recall-message', { method: 'POST', headers, body: { key, messageId: '7701' }, status: 403 });
  assert.equal(foreign.error, '只能撤回你自己发的消息');
  const unknown = await call('/api/socialV2/recall-message', { method: 'POST', headers, body: { key, messageId: '999999' }, status: 403 });
  assert.match(String(unknown.error), /不在你的出站台账里/);
  const sent = await call('/api/socialV2/send-message', { method: 'POST', headers, body: { key, messages: ['我自己发的'] } });
  assert.equal(sent.ok, true);
  const [mine] = h.recentOutboundMessageIds(key, 5);
  assert.ok(mine && mine.messageId, '成功发送必须写入出站台账');
  const messageId = String(mine.messageId);
  const dry = await call('/api/socialV2/recall-message', { method: 'POST', headers, body: { key, messageId, dryRun: true } });
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.targets.map(x => x.messageId), [messageId]);
  assert.deepEqual(deleted, []);
  const failed = await call('/api/socialV2/recall-message', { method: 'POST', headers, body: { key, messageId } });
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.failed.map(x => x.messageId), [messageId]);
  assert.equal(String(h.recentOutboundMessageIds(key, 1)[0].messageId), messageId);
  const recalled = await call('/api/socialV2/recall-message', { method: 'POST', headers, body: { key, messageId } });
  assert.equal(recalled.ok, true);
  assert.deepEqual(recalled.recalled.map(x => x.messageId), [messageId]);
  assert.deepEqual(deleted, [Number(messageId), Number(messageId)]);
  assert.equal(h.recentOutboundMessageIds(key, 10).some(x => String(x.messageId) === messageId), false, '撤回成功后要移出台账');
});

test('拍一拍先校验成员，再在真正发送前重跑发送守卫', async t => {
  const { h, call } = await agentFixture(t);
  const key = 'group:456';
  await startFixtureQqTurn(h, key);
  const st = h.getSocialV2State(key);
  const headers = { 'x-agent-token': st.agentToken };
  // 在首次查询成员的过程中暂停，精确覆盖 await 前后的状态变化。
  const memberQueries = [];
  h.bot.getGroupMemberList = async (gid) => {
    memberQueries.push(String(gid));
    if (memberQueries.length === 1) h.socialV2.paused = true;
    return [{ user_id: 111 }, { user_id: 222 }, { user_id: 123 }];
  };
  const blocked = await call('/api/socialV2/send-poke', { method: 'POST', headers, body: { key, targetUserId: '111' }, status: 500 });
  // 5xx 的错误正文由控制台统一脱敏（原有语义，不在这里放宽），真正原因只进本机日志。
  assert.equal(blocked.error, '操作失败，请查看本机 state/bridge.log 排查。');
  const bridgeLog = await readFile(path.join(h.temp, 'state/bridge.log'), 'utf8');
  assert.match(bridgeLog, /发送已取消：AI 已暂停、关闭或进入静默模式/, '守卫拦下的真实原因要留在本机日志');
  h.socialV2.paused = false;
  assert.equal((h.calls.raw ?? []).filter(x => x.action === 'group_poke').length, 0, '守卫拦下后不得真的拍出去');
  assert.equal(st.sendTimes.length, 0, '失败要退还预占的额度');
  assert.deepEqual(memberQueries, ['456'], '成员校验必须真的问过网关，而且只问一次');
  const stranger = await call('/api/socialV2/send-poke', { method: 'POST', headers, body: { key, targetUserId: '999' }, status: 403 });
  assert.match(String(stranger.error), /不是群 456 的成员/);
  const ok = await call('/api/socialV2/send-poke', { method: 'POST', headers, body: { key, targetUserId: '111' } });
  assert.equal(ok.ok, true);
  assert.equal(ok.kind, 'group');
  const pokes = (h.calls.raw ?? []).filter(x => x.action === 'group_poke');
  assert.equal(pokes.length, 1);
  assert.equal(pokes[0].params.user_id, 111);
  assert.equal(st.recentMessages.at(-1).kind, 'poke');
});

test('表情路由保留会话权限、管理员封闭模式范围与单气泡发送校验', async t => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k3ioAAAAASUVORK5CYII=', 'base64');
  const { h, call } = await agentFixture(t, { globals: {
    safeFetchBuffer: async () => ({ buffer: png, mimeType: 'image/png' }),
    sleep: async () => {}
  } });
  const key = 'group:456';
  await startFixtureQqTurn(h, key);
  await startFixtureQqTurn(h, 'group:789');
  const st = h.getSocialV2State(key);
  const other = h.getSocialV2State('group:789');
  const headers = { 'x-agent-token': st.agentToken };
  const cross = await call('/api/socialV2/send-sticker', {
    method: 'POST', headers: { 'x-agent-token': other.agentToken }, body: { key, stickerId: 'fixture-sticker' }, status: 403
  });
  assert.equal(cross.error, 'agent token 无效');
  const caption = await call('/api/socialV2/send-sticker', {
    method: 'POST', headers, body: { key, stickerId: 'fixture-sticker', message: '多说一句' }, status: 400
  });
  assert.match(caption.error, /不能附带文字/);
  assert.equal(st.sendTimes.length, 0);
  h.setMode('closed-agent');
  await call('/api/socialV2/send-sticker', {
    method: 'POST', headers, body: { key, stickerId: 'fixture-sticker' }, status: 403
  });
  h.setMode('reserved2');
  const owner = 'private:123';
  await startFixtureQqTurn(h, owner);
  const ownerState = h.getSocialV2State(owner);
  const ownerHeaders = { 'x-agent-token': ownerState.agentToken };
  await call('/api/socialV2/send-sticker', {
    method: 'POST', headers: ownerHeaders, body: { key: owner, stickerId: 'fixture-sticker' }
  });
  assert.equal(h.calls.http.filter(entry => entry.url.endsWith('/send_private_msg')).length, 1);
  h.setMode('reserved2');
  h.cfg.socialV2.tools.sendSticker = false;
  const disabled = await call('/api/socialV2/send-sticker', {
    method: 'POST', headers, body: { key, stickerId: 'fixture-sticker' }, status: 403
  });
  assert.equal(disabled.error, '工具未启用：qq_send_sticker');
});

test('表情列表只在 POST 强制同步并节流，会话备注按范围写入', async t => {
  let syncCalls = 0;
  const { h, call } = await agentFixture(t, { globals: {
    botRequest: async (action, params) => {
      if (action === 'fetch_custom_face_detail') syncCalls++;
      return { status: 'ok', retcode: 0, data: [{ emoji_id: 'fixture-sticker', url: 'https://public.invalid/sticker' }] };
    }
  } });
  const key = 'group:456';
  await startFixtureQqTurn(h, key);
  h.bot.request = async action => {
    if (action === 'fetch_custom_face_detail') syncCalls++;
    return { status: 'ok', retcode: 0, data: [{ emoji_id: 'fixture-sticker', url: 'https://public.invalid/sticker' }] };
  };
  const st = h.getSocialV2State(key);
  const headers = { 'x-agent-token': st.agentToken };
  const listed = await call('/api/socialV2/sticker-list?key=group%3A456', { headers });
  assert.equal(listed.ok, true);
  assert.equal(syncCalls, 1, '初次读取可填充缓存');
  await call('/api/socialV2/sticker-list', {
    method: 'POST', headers, body: { key, refresh: true, query: 'fixture' }
  });
  assert.equal(syncCalls, 2, '首次受理的强制刷新应同步一次');
  await call('/api/socialV2/sticker-list', {
    method: 'POST', headers, body: { key, refresh: true, query: 'fixture' }
  });
  assert.equal(syncCalls, 2, '10 秒内重复的 agent 刷新应降为缓存读取');
  const noted = await call('/api/socialV2/sticker-note', {
    method: 'POST', headers, body: { key, stickerId: 'fixture-sticker', note: '本群备注', tags: ['测试'] }
  });
  assert.equal(noted.ok, true);
  assert.equal(noted.sticker.noteScope, key);
  h.cfg.socialV2.tools.stickerNote = false;
  await call('/api/socialV2/sticker-note', {
    method: 'POST', headers, body: { key, stickerId: 'fixture-sticker', note: '越权' }, status: 403
  });
});

test('表情图片和 QQ 收藏备注路由复用受控下载、缓存与配置开关', async t => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k3ioAAAAASUVORK5CYII=', 'base64');
  const { h, call } = await agentFixture(t, { globals: {
    safeFetchBuffer: async () => ({ buffer: png, mimeType: 'image/png' }),
    botRequest: async action => action === 'modify_custom_face'
      ? { status: 'ok', retcode: 0, data: {} }
      : { status: 'ok', retcode: 0, data: [{ emoji_id: 'fixture-sticker', url: 'https://public.invalid/sticker', desc: 'fixture' }] }
  } });
  const key = 'group:456';
  await startFixtureQqTurn(h, key);
  h.bot.request = async action => action === 'modify_custom_face'
    ? { status: 'ok', retcode: 0, data: {} }
    : { status: 'ok', retcode: 0, data: [{ emoji_id: 'fixture-sticker', url: 'https://public.invalid/sticker', desc: 'fixture' }] };
  const st = h.getSocialV2State(key);
  const headers = { 'x-agent-token': st.agentToken };
  const image = await call('/api/socialV2/sticker-image?key=group%3A456&stickerId=fixture-sticker', { headers });
  assert.equal(image.ok, true);
  assert.equal(image.image.mimeType, 'image/png');
  assert.ok(image.image.data.length > 0);
  h.cfg.socialV2.tools.setStickerRemark = true;
  const remarked = await call('/api/socialV2/sticker-remark', {
    method: 'POST', headers, body: { key, stickerId: 'fixture-sticker', remark: '路由备注' }
  });
  assert.equal(remarked.ok, true);
  assert.equal(remarked.sticker.desc, '路由备注');
});

test('表情发送明确失败退额度，回执未知保留额度，收藏成功后执行独立限频', async t => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k3ioAAAAASUVORK5CYII=', 'base64');
  let deliveryMode = 'failed';
  const { h, call } = await agentFixture(t, { globals: {
    safeFetchBuffer: async () => ({ buffer: png, mimeType: 'image/png' }),
    sleep: async () => {},
    fetch: async url => {
      if (String(url).endsWith('/send_group_msg')) {
        return deliveryMode === 'failed' ? gatewayDown() : gatewayOk('');
      }
      return gatewayOk(9001);
    }
  } });
  const key = 'group:456';
  await startFixtureQqTurn(h, key);
  const st = h.getSocialV2State(key);
  const headers = { 'x-agent-token': st.agentToken };
  await call('/api/socialV2/send-sticker', {
    method: 'POST', headers, body: { key, stickerId: 'fixture-sticker' }, status: 500
  });
  assert.equal(st.sendTimes.length, 0, '明确失败要退还额度');
  deliveryMode = 'unconfirmed';
  const unconfirmed = await call('/api/socialV2/send-sticker', {
    method: 'POST', headers, body: { key, stickerId: 'fixture-sticker' }, status: 502
  });
  const log = await readFile(path.join(h.temp, 'state/bridge.log'), 'utf8');
  assert.equal(unconfirmed.error, '操作失败，请查看本机 state/bridge.log 排查。');
  assert.match(log, /QQ 回执未确认，请先核对会话消息/);
  assert.equal(st.sendTimes.length, 1, '回执未知不能退额度');

  h.appendSocialV2Message(key, '群友', '[图片]', '[图片]', false, false, '7701', [
    { kind: 'image', file: 'fixture-image.png', url: 'https://public.invalid/image.png' }
  ], '789');
  const remembered = h.getSocialV2State(key).recentMessages.at(-1);
  h.bot.request = async action => {
    if (action === 'add_custom_face') return { status: 'ok', retcode: 0, data: { emoji_id: 'collected-sticker' } };
    if (action === 'modify_custom_face') return { status: 'ok', retcode: 0, data: {} };
    return { status: 'ok', retcode: 0, data: [{ emoji_id: 'collected-sticker', url: 'https://public.invalid/collected', desc: '已收藏' }] };
  };
  h.cfg.socialV2.sticker.collect.maxPerMinute = 1;
  const collected = await call('/api/socialV2/collect-sticker', {
    method: 'POST', headers, body: { key, messageId: remembered.seq, remark: '收藏测试' }
  });
  assert.equal(collected.ok, true);
  assert.equal(collected.remark, '收藏测试');
  await call('/api/socialV2/collect-sticker', {
    method: 'POST', headers, body: { key, messageId: remembered.seq }, status: 429
  });
  assert.equal(st.stickerCollectTimes.length, 1);
});

test('音色资料读取和切换绑定当前会话，并同步写入运行配置', async t => {
  const listedRoots = [];
  const { h, call } = await agentFixture(t, { globals: {
    listProfiles: (root, activeRef) => {
      listedRoots.push({ root, activeRef });
      return [{ name: 'fixture-voice', active: true, prompt: '测试音色' }];
    },
    switchPatch: (root, name) => {
      assert.equal(name, 'fixture-voice');
      return { engine: 'clone', cloneRef: 'state/voices/fixture-voice/ref.wav', clonePrompt: '测试参考音', clonePromptLang: 'zh', cloneStyle: '' };
    }
  } });
  const key = 'group:456';
  await startFixtureQqTurn(h, key);
  const st = h.getSocialV2State(key);
  const headers = { 'x-agent-token': st.agentToken };
  const profiles = await call('/api/socialV2/voice-profiles?key=group%3A456', { headers });
  assert.equal(profiles.count, 1);
  assert.equal(profiles.active, 'fixture-voice');
  assert.equal(listedRoots.length, 1);
  assert.equal(listedRoots[0].root, h.temp);
  const changed = await call('/api/socialV2/voice-switch', {
    method: 'POST', headers, body: { key, name: 'fixture-voice' }
  });
  assert.equal(changed.ok, true);
  assert.equal(changed.cloneRef, 'state/voices/fixture-voice/ref.wav');
  assert.equal(h.cfg.socialV2.voice.tts.cloneRef, changed.cloneRef);
  const disk = JSON.parse(await readFile(path.join(h.temp, 'config.json'), 'utf8'));
  assert.equal(disk.socialV2.voice.tts.clonePromptLang, 'zh');

  await startFixtureQqTurn(h, 'group:789');
  const other = h.getSocialV2State('group:789');
  await call('/api/socialV2/voice-switch', {
    method: 'POST', headers: { 'x-agent-token': other.agentToken }, body: { key, name: 'fixture-voice' }, status: 403
  });
  h.cfg.socialV2.tools.sendVoice = false;
  await call('/api/socialV2/voice-profiles?key=group%3A456', { headers, status: 403 });
});

test('语气模板和音色学习只更新 TTS 配置，联网素材先经地址校验', async t => {
  const validated = [];
  const learned = [];
  const { h, call } = await agentFixture(t, { globals: {
    getStyle: (_root, id) => id === 'soft' ? { id, label: '柔和', params: { speed: 0.9 } } : null,
    listStyles: (_root, options) => ({ ok: true, count: 1, styles: [{ id: 'soft' }], options }),
    validateFetchUrl: async value => { validated.push(value); },
    learnAndInstall: async (_root, options) => {
      learned.push(options);
      return { name: 'learned-voice', bytes: 32000, seconds: 8, prompt: '参考文本' };
    },
    switchPatch: (_root, name) => ({ engine: 'clone', cloneRef: `state/voices/${name}/ref.wav`, clonePrompt: '参考文本', clonePromptLang: 'zh', cloneStyle: '' })
  } });
  const key = 'private:123';
  await startFixtureQqTurn(h, key);
  const st = h.getSocialV2State(key);
  const headers = { 'x-agent-token': st.agentToken };
  const style = await call('/api/socialV2/voice-style', {
    method: 'POST', headers, body: { key, style: 'soft' }
  });
  assert.equal(style.cloneStyle, 'soft');
  assert.deepEqual(style.params, { speed: 0.9 });
  const cleared = await call('/api/socialV2/voice-style', {
    method: 'POST', headers, body: { key }
  });
  assert.equal(cleared.cloneStyle, '');

  const result = await call('/api/socialV2/voice-learn', {
    method: 'POST', headers, body: { key, name: 'learned-voice', source: 'https://public.invalid/audio' }
  });
  assert.equal(result.active, 'learned-voice');
  assert.deepEqual(validated, ['https://public.invalid/audio']);
  assert.equal(learned.length, 1);
  assert.equal(h.cfg.socialV2.voice.tts.cloneRef, 'state/voices/learned-voice/ref.wav');
});

test('音色配置持久化失败时不提前修改运行配置', async t => {
  const { h, call } = await agentFixture(t, { globals: {
    switchPatch: () => ({ engine: 'clone', cloneRef: 'state/voices/new/ref.wav', clonePrompt: '新音色', clonePromptLang: 'zh' })
  } });
  const key = 'group:456';
  await startFixtureQqTurn(h, key);
  const st = h.getSocialV2State(key);
  const previous = JSON.parse(JSON.stringify(h.cfg.socialV2.voice.tts));
  await rename(path.join(h.temp, 'config.json'), path.join(h.temp, 'config.saved'));
  await mkdir(path.join(h.temp, 'config.json'));
  await call('/api/socialV2/voice-switch', {
    method: 'POST', headers: { 'x-agent-token': st.agentToken }, body: { key, name: 'new' }, status: 400
  });
  assert.deepEqual(JSON.parse(JSON.stringify(h.cfg.socialV2.voice.tts)), previous);
});

test('头像代理免图片令牌请求、固定 qq 上游并缓存二进制响应', async t => {
  const upstreamRequests = [];
  const imageBytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const { request } = await fixture(t, { globals: {
    fetch: async (url, options) => {
      upstreamRequests.push({ url: String(url), options });
      return {
        ok: true,
        headers: { get: () => 'image/jpeg; charset=binary' },
        arrayBuffer: async () => imageBytes
      };
    }
  } });
  const headers = { 'x-console-token': '' };
  const first = await request('/api/avatar?qq=123456&s=140', { headers });
  assert.equal(first.status, 200, 'img 请求不带控制台令牌也能读取同源代理');
  assert.equal(first.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), imageBytes);
  assert.match(upstreamRequests[0].url, /^https:\/\/q1\.qlogo\.cn\/g\?b=qq&nk=123456&s=140$/);
  assert.ok(upstreamRequests[0].options.signal instanceof AbortSignal);

  const cached = await request('/api/avatar?qq=123456&s=140', { headers });
  assert.equal(cached.status, 200);
  assert.deepEqual(Buffer.from(await cached.arrayBuffer()), imageBytes);
  assert.equal(upstreamRequests.length, 1, '重复头像请求应命中缓存');

  const invalid = await request('/api/avatar?qq=bad.invalid', { headers });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.headers.get('x-frame-options'), 'DENY');
  assert.equal(upstreamRequests.length, 1, '非法 QQ 不得访问上游');
});

test('探活并发合并，黑话落盘失败不返回成功', async t => {
  const { h, call } = await fixture(t, { globals: {
    atomicWriteJsonAsync: async () => { throw new Error('fixture disk full'); }
  }});
  const probe = h.checkDsh();
  assert.equal(h.checkDsh(), probe);
  await probe;
  assert.notEqual(h.checkDsh(), probe);
  await h.checkDsh();
  await call('/api/slang', { method: 'POST', body: {content:'fixture-write-failure'}, status: 500 });
});
