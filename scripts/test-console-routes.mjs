import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { registerModelsRoutes } from '../src/console/models.js';
import { once } from 'node:events';
import test from 'node:test';
import { createConsoleRouter } from '../src/console/router.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

async function fixture(t) {
  const h = await bridgeHarness({
    globals: { listMemeWiki: ({ q }) => ({ total: 1, items: [{ title: q }] }) }
  });
  t.after(() => h.close());
  const server = h.startConsoleServer();
  t.after(() => new Promise(resolve => server.close(resolve)));
  if (!server.listening) await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  async function call(path, { method = 'GET', body, headers = {}, status = 200 } = {}) {
    const response = await fetch(base + path, {
      method, headers: { 'x-console-token': h.cfg.consoleToken, 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const data = await response.json();
    assert.equal(response.status, status, method + ' ' + path + ' ' + JSON.stringify(data.error));
    return data;
  }
  return { h, call };
}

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
  h.setMode('chat');
  const headers = { 'x-agent-call': '1' };
  const limited = await call('/api/status', { headers });
  assert.equal(limited.mode, 'chat');
  for (const key of ['ownerQQ', 'allowGroups', 'activity', 'snowluma', 'hookWatchdog']) assert.ok(!(key in limited));
  await call('/api/tokens/summary', { headers, status: 403 });
  await call('/api/tokens/reset', { method: 'POST', headers, body: {}, status: 403 });
  assert.ok((await call('/api/tokens/summary')).ledger);
  assert.ok(Array.isArray((await call('/api/tokens/recent')).entries));
  await call('/api/tokens/reset', { status: 404 });
  await call('/api/tokens/turns?key=missing', { status: 404 });
  await call('/api/not-registered', { status: 404 });
  assert.equal((await call('/api/memewiki?q=sample')).items[0].title, 'sample');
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
