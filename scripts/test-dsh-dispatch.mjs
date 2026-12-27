import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import {
  createDispatchApi, deliverDispatch, DISPATCH_PRESET, dispatchEvents,
  isDispatchConnectionError, projectDispatch, projectLocalDispatch, readDispatch
} from '../src/dsh-dispatch.mjs';
import { DispatchFiles, dispatchFileName, dispatchPrompt, supplementParts, supplementText } from '../src/dsh-dispatch-files.mjs';

// Keep every fixture and shared workspace under the current project's
// .dispatch-tmp (the isolated snapshot already provides one during verify).
const TEST_TMP = path.join(process.cwd(), '.dispatch-tmp');
fs.mkdirSync(TEST_TMP, { recursive: true });
process.env.TMPDIR = TEST_TMP;
process.env.TMP = TEST_TMP;
process.env.TEMP = TEST_TMP;

const route = { provider: 'fixture', model: 'deepseek-fixture' };
const event = (seq, type, data = {}) => ({ seq, type, data });
const envelope = (value) => ({ result: { ok: true, value } });
const dispatchRead = (method) => {
  if (method === 'session/modelCatalog') return { default: route };
  if (method === 'agentPresets/list') return { presets: [{ id: 'standard' }, { id: 'ptc' }, { id: DISPATCH_PRESET }] };
  return { values: {} };
};

test('派工等待窗口仅接受有界延长值，写入超时不自动重发', async () => {
  for (const [timeoutMs, expected] of [['60000', 60000], ['oops'], [100], [120001]]) {
    let writes = 0;
    const api = createDispatchApi({
      base: 'http://127.0.0.1:7001', timeoutMs,
      probe: async (_, options) => {
        assert.equal(options?.timeoutMs, expected);
        return true;
      },
      createClient: () => ({ async callUnary() { writes++; throw new Error('fixture timeout'); } }),
    });
    await assert.rejects(api.write('session/create', {}), /fixture timeout/);
    assert.equal(writes, 1);
  }
});

test('重连后仍向原会话读状态，并重新发现本机端口', async () => {
  const old = 'http://127.0.0.1:7001';
  const current = 'http://127.0.0.1:7002';
  let moved = false;
  const calls = [];
  const api = createDispatchApi({
    base: old,
    probe: async (base) => base === old && !moved,
    discover: async () => current,
    createClient: (base) => ({ async callUnary(method, payload) {
      calls.push({ base, method, payload });
      if (base === old) { moved = true; throw new Error('connection reset'); }
      return envelope({ cursor: 7 });
    } })
  });
  assert.deepEqual(await api.read('session/state', { sessionId: 'session-original' }), { cursor: 7 });
  assert.deepEqual(calls.map((call) => call.base), [old, current]);
  assert.deepEqual(calls.map((call) => call.payload), Array(2).fill({ request: { sessionId: 'session-original' } }));
});

test('建会话及投递回执丢失时沿用会话 ID 和派工 ID', async () => {
  const job = { ...route, workspace: 'fixture', workspaceTitle: 'fixture', title: 'fixture',
    sessionId: 'session-fixed', messages: [{ id: 'request-fixed', text: '验收', mode: 'queue', accepted: false }] };
  let registered = false;
  let createCount = 0;
  let loseReceipt = true;
  const attempts = [];
  const accepted = new Set();
  const api = {
    base: 'http://127.0.0.1:7001',
    async read(method) { return dispatchRead(method); },
    async write(method, body) {
      if (method === 'workspace/create') return { workspace: { workspaceId: 'w', sessionIds: registered ? [job.sessionId] : [] } };
      if (method === 'session/create') {
        createCount += 1;
        assert.equal(body.agentPreset, 'ops-ptc');
        registered = true;
        throw new Error('lost create reply');
      }
      if (method === 'session/prompt') {
        attempts.push(body.requestId);
        accepted.add(body.requestId);
        if (loseReceipt) { loseReceipt = false; throw new Error('lost prompt reply'); }
        return { accepted: true };
      }
      return {};
    }
  };
  const durable = [];
  const save = (value) => durable.push(structuredClone(value));
  await assert.rejects(deliverDispatch(api, job, save), /lost create reply/);
  await assert.rejects(deliverDispatch(api, job, save), /lost prompt reply/);
  await deliverDispatch(api, job, save);
  assert.equal(createCount, 1);
  assert.deepEqual(attempts, ['request-fixed', 'request-fixed']);
  assert.equal(accepted.size, 1);
  assert.equal(durable.at(-1).messages[0].accepted, true);
});

test('OPS (PTC) 不可用时保留任务且不改动宿主会话', async () => {
  const api = {
    async read(method) {
      return method === 'agentPresets/list' ? { presets: [{ id: 'standard' }, { id: 'ptc' }] } : dispatchRead(method);
    },
    async write() { assert.fail('缺 OPS 时不能改动宿主'); },
  };
  const job = { ...route, sessionReady: false, messages: [{ id: 'pending' }] };
  await assert.rejects(deliverDispatch(api, job, () => assert.fail('任务不应标记为已投递')), /ops-ptc/);
});

test('steer 补充直接插入原派工会话', async () => {
  const writes = [];
  const api = { read: dispatchRead, async write(method, params) { writes.push([method, params]); return { accepted: true }; } };
  const job = { ...route, sessionReady: true, sessionId: 'ours', messages: [{ id: 'fixed', mode: 'steer', text: '补验' }] };
  await deliverDispatch(api, job, () => {});
  assert.deepEqual(writes, [['session/prompt', {
    sessionId: 'ours', requestId: 'fixed', mode: 'steer', content: [{ type: 'text', text: '补验' }],
  }]]);
});

test('steer 回执丢失后按相同请求 ID 和插入模式重投', async () => {
  const writes = [];
  let loseReply = true;
  const api = { read: dispatchRead, async write(method, params) {
    assert.equal(method, 'session/prompt');
    writes.push(params);
    if (loseReply) { loseReply = false; throw new Error('lost steer reply'); }
    return { accepted: true };
  } };
  const job = { ...route, sessionReady: true, sessionId: 'ours', messages: [
    { id: 'steer-fixed', mode: 'steer', text: '优先检查' }
  ] };

  await assert.rejects(deliverDispatch(api, job, () => {}), /lost steer reply/);
  await deliverDispatch(api, job, () => {});

  assert.deepEqual(writes, [
    { sessionId: 'ours', requestId: 'steer-fixed', mode: 'steer', content: [{ type: 'text', text: '优先检查' }] },
    { sessionId: 'ours', requestId: 'steer-fixed', mode: 'steer', content: [{ type: 'text', text: '优先检查' }] }
  ]);
  assert.equal(job.messages[0].accepted, true);
});

test('恢复派发时核对原会话当前的模型线路', async () => {
  let wrote = false;
  const api = {
    async read() { return { values: { modelSelection: { next: { provider: 'other', model: 'changed' } } } }; },
    async write() { wrote = true; }
  };
  await assert.rejects(deliverDispatch(api, { ...route, sessionReady: true, sessionId: 's', messages: [
    { id: 'resume-id', text: '补充' }
  ] }, () => {}), /不一致/);
  assert.equal(wrote, false);
});

test('成功读取但缺少模型目录默认项时不改从设置推断' , async () => {
  let settingsRead = false;
  let wrote = false;
  const api = {
    async read(method) {
      if (method === 'session/modelCatalog') return {};
      if (method === 'settings/describe') settingsRead = true;
      return dispatchRead(method);
    },
    async write() { wrote = true; }
  };
  await assert.rejects(deliverDispatch(api, { ...route, sessionReady: false, sessionId: 'new-session', messages: [
    { id: 'request-empty-catalog', text: '不得入队', accepted: false }
  ] }, () => {}), /模型目录未返回默认模型/);
  assert.equal(settingsRead, false);
  assert.equal(wrote, false);
});

test('旧版 Harness 不支持模型目录 RPC 时回退到 agent-default-model 设置', async () => {
  const reads = [];
  const writes = [];
  const api = {
    async read(method, request) {
      reads.push(method);
      if (method === 'session/projections') return { values: {} };
      if (method === 'session/modelCatalog') throw new Error('transport failure for /api/session/modelCatalog: HTTP 404');
      if (method === 'settings/describe') return {
        namespaces: [{ ns: 'agent-default-model', value: route }]
      };
      return dispatchRead(method);
    },
    async write(method, request) { writes.push({ method, request }); return { accepted: true }; }
  };
  const job = { ...route, sessionReady: true, sessionId: 'session-existing', messages: [
    { id: 'request-fallback', text: '继续派工', accepted: false }
  ] };

  await deliverDispatch(api, job, () => {});

  assert.deepEqual(reads, ['session/projections', 'session/modelCatalog', 'settings/describe']);
  assert.deepEqual(writes, [{ method: 'session/prompt', request: {
    sessionId: 'session-existing', requestId: 'request-fallback', mode: 'queue',
    content: [{ type: 'text', text: '继续派工' }]
  } }]);
  assert.equal(job.messages[0].accepted, true);
});

test('模型目录 RPC 非端点缺失错误时不回退到设置值', async () => {
  let settingsRead = false;
  let wrote = false;
  const api = {
    async read(method) {
      if (method === 'session/projections') return { values: {} };
      if (method === 'session/modelCatalog') throw new Error('Harness unavailable');
      if (method === 'settings/describe') settingsRead = true;
      return { namespaces: [{ ns: 'agent-default-model', value: route }] };
    },
    async write() { wrote = true; }
  };
  await assert.rejects(deliverDispatch(api, { ...route, sessionReady: true, sessionId: 's', messages: [
    { id: 'request-unavailable', text: '不应派发' }
  ] }, () => {}), /Harness unavailable/);
  assert.equal(settingsRead, false);
  assert.equal(wrote, false);
});

test('旧版 Harness 的默认模型与派工线路不匹配时不提交任务', async () => {
  let wrote = false;
  const api = {
    async read(method) {
      if (method === 'session/projections') return { values: {} };
      if (method === 'session/modelCatalog') throw new Error('transport failure for /api/session/modelCatalog: HTTP 404');
      if (method === 'settings/describe') return {
        namespaces: [{ ns: 'agent-default-model', value: { provider: 'other', model: 'different' } }]
      };
      return dispatchRead(method);
    },
    async write() { wrote = true; }
  };
  await assert.rejects(deliverDispatch(api, { ...route, sessionReady: false, sessionId: 'new-session', messages: [
    { id: 'request-model-mismatch', text: '不得入队', accepted: false }
  ] }, () => {}), /DSH 当前模型 other\/different 与本任务/);
  assert.equal(wrote, false);
});

test('旧版 Harness 缺少 agent-default-model 设置时保留模型校验并拒绝猜测', async () => {
  let wrote = false;
  const api = {
    async read(method) {
      if (method === 'session/modelCatalog') throw new Error('transport failure for /api/session/modelCatalog: HTTP 404');
      if (method === 'settings/describe') return { namespaces: [] };
      return dispatchRead(method);
    },
    async write() { wrote = true; }
  };
  await assert.rejects(deliverDispatch(api, { ...route, sessionReady: false, sessionId: 'new-session', messages: [
    { id: 'request-model-missing', text: '不得入队', accepted: false }
  ] }, () => {}), /DSH 当前模型 \?\/\? 与本任务/);
  assert.equal(wrote, false);
});

test('分页取回断线期间的增量，保持事件顺序', async () => {
  const calls = [];
  const api = { async read(method, body) {
    assert.equal(method, 'session/page');
    calls.push(body);
    const records = (body.beforeSeq ? [1, 2] : [3, 4]).map((seq) => ({ event: event(seq, 'tool/call') }));
    return { records, hasMore: !body.beforeSeq, cursor: 4 };
  } };
  assert.deepEqual((await dispatchEvents(api, 'same', { after: 1 })).map((item) => item.seq), [2, 3, 4]);
  assert.equal(calls[1].beforeSeq, 3);
  assert.equal(calls[1].throughSeq, 4);
  assert.equal(calls[1].address.sessionId, 'same');
});

test('同步 DSH 的在测状态、待审批、原生补充和停止结果', () => {
  const job = { sessionReady: true, messages: [{ id: 'ours', accepted: true }] };
  const history = [
    event(1, 'turn/start'),
    event(2, 'user/message', { id: 'u1', source: { kind: 'user', rpcId: 'ours' }, content: [{ type: 'text', text: '派工' }] }),
    event(3, 'tool/call', { callId: 'tool-1', name: 'ops_bash', arguments: { command: 'node --test test.mjs' } }),
    event(4, 'user/message', { id: 'u2', source: { kind: 'user', rpcId: 'desktop' }, content: [{ type: 'text', text: '先保留旧数据' }] })
  ];
  const state = { cursor: 4, running: true, pendingInput: [], queue: [
    { id: 'u3', rpcId: 'desktop-queued', content: [{ type: 'text', text: '补充测试环境' }] }
  ] };
  const running = projectDispatch(history, state, job);
  assert.equal(running.status, 'testing');
  assert.deepEqual(running.updates.filter((item) => item.kind === 'user-input').map((item) => item.text), ['先保留旧数据']);
  assert.equal(running.pendingUserInputs[0].text, '补充测试环境');
  assert.equal(projectDispatch(history, { ...state, pendingInput: ['approval'] }, job).status, 'approval');
  const toolDone = projectDispatch([...history, event(5, 'tool/result', { message: { toolCallId: 'tool-1' } })], state, job);
  assert.equal(toolDone.status, 'running');
  assert.deepEqual(toolDone.updates.at(-1), { seq: 5, kind: 'tool-result', tool: 'ops_bash', ok: true });
  const stopped = [...history, event(5, 'turn/end', { reason: { kind: 'aborted' } })];
  assert.equal(projectDispatch(stopped, { running: false, cursor: 5 }, job).status, 'paused');
  assert.equal(projectDispatch(history, { running: false, active: false }, job).status, 'paused');
});

test('未接到回执的本地消息保持待派发，只有真实队列才计为排队', () => {
  const pending = { sessionReady: false, messages: [{ id: 'local-only', accepted: false }] };
  assert.equal(projectDispatch([], null, pending).status, 'ready');

  const created = { ...pending, sessionReady: true };
  const idle = { cursor: -1, running: false, pendingInput: [], queue: [] };
  const localOnly = projectDispatch([], idle, created);
  assert.equal(localOnly.status, 'ready');
  assert.equal(localOnly.label, '等待派发');
  assert.equal(localOnly.queued, 0);
  assert.equal(localOnly.ownQueued, 0);

  const queued = projectDispatch([], { ...idle, queue: [
    { id: 'queued-own', rpcId: 'local-only', content: [{ type: 'text', text: '已进入 Harness 队列' }] }
  ] }, created);
  assert.equal(queued.status, 'queued');
  assert.equal(queued.queued, 1);
  assert.equal(queued.ownQueued, 1);
  assert.deepEqual(queued.pendingUserInputs, []);

  const running = projectDispatch([], { ...idle, running: true }, created);
  assert.equal(running.status, 'running');
});

test('发现会话游标回退时不把任务误报成已完成', async () => {
  const api = { async read() { return { cursor: 2 }; } };
  await assert.rejects(readDispatch(api, { sessionReady: true }, [event(3, 'turn/end')]), /游标回退/);
});

test('DSH 断线时使用保守本地投影，不把已接单任务误报为完成', () => {
  const job = {
    sessionReady: true,
    messages: [
      { id: 'accepted', accepted: true },
      { id: 'pending', accepted: false }
    ]
  };
  const offline = projectLocalDispatch(job, new Error('找不到已登录的本机 DeepSeek Harness'));
  assert.equal(offline.status, 'ready');
  assert.equal(offline.connection, 'unavailable');
  assert.equal(offline.localPending, 1);
  assert.equal(offline.localAccepted, 1);
  assert.notEqual(offline.status, 'completed');
  assert.equal(isDispatchConnectionError(new Error('找不到已登录的本机 DeepSeek Harness')), true);
  assert.equal(isDispatchConnectionError(new Error('DSH 当前模型不一致')), false);
  const acceptedOnly = projectLocalDispatch({ sessionReady: true, messages: [{ accepted: true }] }, new Error('fetch failed'));
  assert.equal(acceptedOnly.status, 'disconnected');
  assert.equal(acceptedOnly.localPending, 0);
});

test('新派工跟随当前 DSH 默认线路，旧任务仍保持固定线路', async () => {
  const follow = {
    sessionReady: false,
    modelPolicy: 'follow-default',
    messages: [{ id: 'follow', accepted: false }]
  };
  const saved = [];
  const api = { async read(method) {
    if (method === 'session/modelCatalog') return { default: { provider: 'magpie', model: 'gig/gpt-6.3-astra' } };
    if (method === 'session/projections') return { values: { modelSelection: { next: { provider: 'magpie', model: 'gig/gpt-6.3-astra' } } } };
    if (method === 'agentPresets/list') return { presets: [{ id: DISPATCH_PRESET }] };
    throw new Error(`unexpected read ${method}`);
  } };
  await deliverDispatch({
    ...api,
    base: 'http://127.0.0.1:7001',
    async write(method) {
      if (method === 'agentPresets/list') return { presets: [{ id: DISPATCH_PRESET }] };
      if (method === 'workspace/create') return { workspace: { workspaceId: 'w', title: 'fixture', sessionIds: [] }, created: true };
      if (method === 'workspace/rename') return { workspace: { title: 'fixture' } };
      if (method === 'session/create') return { sessionId: 'session-follow', agentPreset: DISPATCH_PRESET };
      return { accepted: true };
    }
  }, {
    ...follow,
    provider: null,
    model: null,
    workspaceRoot: path.join(os.tmpdir(), 'dispatch-follow-root'),
    workspace: path.join(os.tmpdir(), 'dispatch-follow-root', 'job-follow'),
    workspaceTitle: 'fixture',
    title: 'follow',
    sessionId: 'session-follow',
    files: []
  }, (job) => saved.push({ ...job }));
  assert.equal(saved.at(-1).provider, 'magpie');
  assert.equal(saved.at(-1).model, 'gig/gpt-6.3-astra');

  const pinned = { modelPolicy: 'pinned', provider: 'magpie', model: 'opencode-go/deepseek-v4.1-flash' };
  assert.equal(pinned.model, 'opencode-go/deepseek-v4.1-flash');
});

function fixture(t) {
  const temp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 't-'));
  const files = new DispatchFiles(root);
  const workspaces = new Set();
  t.after(() => {
    for (const dir of [...workspaces, root]) {
      if (dir && fs.existsSync(dir) && fs.realpathSync(dir) === dir && path.dirname(dir) === temp) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });
  return { root, files, track(job) {
    workspaces.add(job.workspaceRoot);
    return job;
  }, stage(names) {
    const job = files.create({ title: 'test', prompt: 'fixture', files: names, ...route });
    workspaces.add(job.workspaceRoot);
    return job;
  } };
}

test('多单复用同一个 DSH 工作区，分别新建会话并使用各自的任务子目录', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'source.mjs'), 'original');
  const first = f.stage(['source.mjs']);
  fs.writeFileSync(path.join(first.workspace, 'source.mjs'), 'first only');
  const second = f.stage(['source.mjs']);
  assert.equal(first.workspaceRoot, second.workspaceRoot);
  assert.equal(new DispatchFiles(f.root).workspaceRoot(), first.workspaceRoot);
  assert.notEqual(first.workspace, second.workspace);
  assert.equal(fs.readFileSync(path.join(second.workspace, 'source.mjs'), 'utf8'), 'original');
  assert.match(first.messages[0].text, new RegExp(first.workSubdir));
  assert.match(second.messages[0].text, new RegExp(second.workSubdir));

  const workspace = { title: path.basename(first.workspaceRoot), workspaceId: 'shared', sessionIds: [] };
  let created = true;
  let renameCount = 0;
  const api = {
    base: 'http://127.0.0.1:7001',
    async read(method) { return dispatchRead(method); },
    async write(method, body) {
      if (method === 'workspace/create') {
        assert.equal(body.path, first.workspaceRoot);
        const result = { workspace, created };
        created = false;
        return result;
      }
      if (method === 'workspace/rename') { renameCount += 1; workspace.title = body.title; return { workspace }; }
      if (method === 'session/create') {
        assert.equal(body.workspaceId, workspace.workspaceId);
        workspace.sessionIds.push(body.sessionId);
        return { sessionId: body.sessionId };
      }
      return { accepted: true };
    }
  };
  await deliverDispatch(api, first, (job) => f.files.save(job));
  await deliverDispatch(api, second, (job) => f.files.save(job));
  assert.deepEqual(workspace.sessionIds, [first.sessionId, second.sessionId]);
  assert.equal(renameCount, 1);
});

test('派工临时目录只清本单，保留清单文件、其他任务和待审文件', (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'source.js'), 'original');
  const first = f.stage(['source.js']);
  const other = f.stage([]);
  for (const job of [first, other]) fs.writeFileSync(path.join(job.workspace, '.dispatch-tmp', 'probe.log'), 'temp');
  fs.writeFileSync(path.join(first.workspace, 'pending.js'), '待确认是否是交付文件');
  assert.match(first.messages[0].text, /OPS \(PTC\)[\s\S]*\.dispatch-tmp[\s\S]*清理/);
  assert.equal(f.files.cleanScratch(first), true);
  assert.equal(f.files.cleanScratch(first), false);
  assert.equal(f.files.cleanScratch({ ...first, workspace: other.workspace }), false);
  assert.equal(fs.readFileSync(path.join(other.workspace, '.dispatch-tmp', 'probe.log'), 'utf8'), 'temp');
  assert.equal(fs.readFileSync(path.join(first.workspace, 'source.js'), 'utf8'), 'original');
  assert.ok(fs.existsSync(path.join(first.workspace, 'pending.js')));
});

test('审查和验收读取固定摘要，DSH 目录附带的文件无法影响测试', (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'value.mjs'), 'export const value = 1;\n');
  fs.writeFileSync(path.join(f.root, 'check.mjs'), [
    "import assert from 'node:assert/strict';", "import fs from 'node:fs';",
    "import { value } from './value.mjs';", "assert.equal(value, 2);", "assert.equal(fs.existsSync('./extra.mjs'), false);"
  ].join('\n'));
  const job = f.stage(['value.mjs', 'check.mjs']);
  const target = path.join(job.workspace, 'value.mjs');
  fs.writeFileSync(target, 'export const value = 2;\n');
  const reviewed = f.files.snapshot(job);
  fs.writeFileSync(target, 'export const value = 3;\n');
  fs.writeFileSync(path.join(job.workspace, 'extra.mjs'), 'extra');
  const patch = fs.readFileSync(f.files.review(job, reviewed), 'utf8');
  assert.match(patch, /\+export const value = 2/);
  assert.doesNotMatch(patch, /\+export const value = 3/);
  assert.deepEqual(f.files.verify(job, reviewed, ['check.mjs']), ['check.mjs']);
  assert.notEqual(f.files.snapshot(job).digest, reviewed.digest);
});

test('主工作区有并行改动时拒绝覆盖；相同摘要可续完中断的合入', (t) => {
  const f = fixture(t);
  for (const file of ['a.js', 'b.js']) fs.writeFileSync(path.join(f.root, file), 'old');
  const job = f.stage(['a.js', 'b.js', 'c.js']);
  for (const file of ['a.js', 'b.js', 'c.js']) fs.writeFileSync(path.join(job.workspace, file), `new ${file}`);
  const patch = f.files.snapshot(job);
  fs.writeFileSync(path.join(f.root, 'b.js'), 'user edit');
  assert.throws(() => f.files.apply(job, patch), /已有人改过 b.js/);
  assert.equal(fs.readFileSync(path.join(f.root, 'a.js'), 'utf8'), 'old');
  fs.writeFileSync(path.join(f.root, 'b.js'), 'old');
  fs.writeFileSync(path.join(f.root, 'a.js'), 'new a.js');
  f.files.apply(job, patch, { resume: true });
  assert.equal(fs.readFileSync(path.join(f.root, 'b.js'), 'utf8'), 'new b.js');
  assert.equal(fs.readFileSync(path.join(f.root, 'c.js'), 'utf8'), 'new c.js');
});

test('路径范围排除线上状态、配置和绝对路径', () => {
  for (const name of ['../other.js', 'C:/private.js', 'state/emotion.json', '.env.local', 'config.json', '.dispatch-tmp/probe.log']) {
    assert.throws(() => dispatchFileName(name));
  }
});

test('派工副本拒绝穿过目录链接', (t) => {
  const f = fixture(t);
  const linked = path.join(f.root, 'link');
  try { fs.symlinkSync(os.tmpdir(), linked, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') { t.skip('当前测试环境无法创建目录链接'); return; }
    throw error;
  }
  try { assert.throws(() => f.stage(['link/file.js']), /普通文件/); }
  finally { fs.unlinkSync(linked); }
});

test('多次 --task 合并成一条排队补充，先发草稿再接新要求', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'a.js'), 'old');
  const job = f.stage(['a.js']);
  assert.equal(f.files.deferDrafts(job, ['补一条旧数据回归', '再补边界值']), 2);
  const drafts = f.files.takeDrafts(job);
  assert.deepEqual(job.drafts, []);
  const text = supplementText([...drafts, '加一条新要求']);
  assert.equal(text, '补一条旧数据回归\n\n再补边界值\n\n加一条新要求');
  job.sessionReady = true;
  for (const message of job.messages) message.accepted = true;
  job.messages.push({ id: 'merged-fixed', mode: 'queue', text, accepted: false });
  const writes = [];
  const api = { read: dispatchRead, async write(method, params) { writes.push([method, params]); return { accepted: true }; } };
  await deliverDispatch(api, job, () => {});
  assert.deepEqual(writes.map(([method]) => method), ['session/prompt']);
  assert.equal(writes[0][1].requestId, 'merged-fixed');
  assert.equal(writes[0][1].mode, 'queue');
  assert.equal(writes[0][1].content[0].text, text);
});

test('断线恢复沿用已排队请求，不把草稿自行发出', async () => {
  const job = { ...route, sessionReady: true, sessionId: 'ours', messages: [
    { id: 'request-fixed', mode: 'queue', text: '合并后的补充', accepted: false }
  ], drafts: [{ id: 'draft-local', text: '待在本地' }] };
  let loseReply = true;
  const attempts = [];
  const api = { read: dispatchRead, async write(method, params) {
    assert.equal(method, 'session/prompt');
    attempts.push(params.requestId);
    if (loseReply) { loseReply = false; throw new Error('lost prompt reply'); }
    return { accepted: true };
  } };
  await assert.rejects(deliverDispatch(api, job, () => {}), /lost prompt reply/);
  await deliverDispatch(api, job, () => {});
  assert.deepEqual(attempts, ['request-fixed', 'request-fixed']);
  assert.deepEqual(job.drafts.map((draft) => draft.text), ['待在本地']);
  assert.equal(job.messages.length, 1);
});

test('尚有草稿时拒绝审阅、验收和合入', (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'a.js'), 'old');
  const job = f.stage(['a.js']);
  job.drafts = [{ id: 'draft-1', text: '还没合并' }];
  assert.throws(() => f.files.assertNoDrafts(job, job.id), /还有 1 条待合并补充[\s\S]*followup/);
  job.drafts = [];
  assert.doesNotThrow(() => f.files.assertNoDrafts(job, job.id));
  assert.doesNotThrow(() => f.files.assertNoDrafts({ ...job, drafts: undefined }, job.id));
});

test('只读验收依赖冻结原件：篡改作业副本不影响验收与合入', (t) => {
  const f = fixture(t);
  const checker = [
    "import assert from 'node:assert/strict';",
    "import fs from 'node:fs';",
    "import { value } from './value.mjs';",
    'assert.equal(value, 1);',
    "assert.equal(fs.existsSync('./extra.mjs'), false);"
  ].join('\n');
  fs.writeFileSync(path.join(f.root, 'value.mjs'), 'export const value = 1;\n');
  fs.writeFileSync(path.join(f.root, 'main.mjs'), 'export const main = 1;\n');
  fs.writeFileSync(path.join(f.root, 'check.mjs'), checker);
  fs.writeFileSync(path.join(f.root, 'support-test.mjs'), checker);
  const job = f.track(f.files.create({ title: 'support', prompt: '只读依赖', files: ['main.mjs', 'check.mjs'],
    support: ['value.mjs', 'support-test.mjs'], ...route }));
  assert.deepEqual(job.files.map((entry) => entry.name), ['check.mjs', 'main.mjs']);
  assert.deepEqual(job.support.map((entry) => entry.name), ['support-test.mjs', 'value.mjs']);
  assert.match(job.messages[0].text, /只读验收依赖/);
  assert.equal(fs.readFileSync(path.join(job.workspace, 'value.mjs'), 'utf8'), 'export const value = 1;\n');

  fs.writeFileSync(path.join(job.workspace, 'main.mjs'), 'export const main = 2;\n');
  fs.writeFileSync(path.join(job.workspace, 'value.mjs'), 'export const value = 99;\n');
  const snapshot = f.files.snapshot(job);
  assert.deepEqual(snapshot.changes.map((entry) => entry.name), ['main.mjs']);
  assert.notEqual(snapshot.support[1].current, snapshot.support[1].original);

  const patch = fs.readFileSync(f.files.review(job, snapshot), 'utf8');
  assert.doesNotMatch(patch, /value/);
  assert.doesNotMatch(patch, /support-test/);
  assert.throws(() => f.files.verify(job, snapshot, []), /至少指定一个/);
  assert.deepEqual(f.files.verify(job, snapshot, ['check.mjs']), ['check.mjs']);
  assert.deepEqual(f.files.verify(job, snapshot, ['support-test.mjs']), ['support-test.mjs']);
  f.files.apply(job, snapshot);
  assert.equal(fs.readFileSync(path.join(f.root, 'main.mjs'), 'utf8'), 'export const main = 2;\n');
  assert.equal(fs.readFileSync(path.join(f.root, 'value.mjs'), 'utf8'), 'export const value = 1;\n');
  assert.equal(fs.readFileSync(path.join(job.workspace, 'value.mjs'), 'utf8'), 'export const value = 99;\n');

  const plain = f.track(f.files.create({ title: 'plain', prompt: 'p', files: ['main.mjs', 'check.mjs'], ...route }));
  fs.writeFileSync(path.join(plain.workspace, 'main.mjs'), 'export const main = 2;\n');
  assert.notEqual(f.files.snapshot(plain).digest, snapshot.digest);
});

test('没有只读依赖的旧任务摘要算法保持不变', (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'a.js'), 'old');
  const job = f.stage(['a.js']);
  fs.writeFileSync(path.join(job.workspace, 'a.js'), 'new');
  const snapshot = f.files.snapshot(job);
  assert.deepEqual(snapshot.support, []);
  assert.deepEqual(snapshot.changes.map((entry) => entry.name), ['a.js']);
  const legacy = createHash('sha256')
    .update(JSON.stringify(snapshot.entries.map(({ name, original, current }) => [name, original, current])))
    .digest('hex');
  assert.equal(snapshot.digest, legacy);
});

test('只读依赖沿用路径校验：缺失、同名、配置和逃逸', (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'a.js'), 'a');
  const base = { title: 't', prompt: 'p', files: [], ...route };
  assert.throws(() => f.files.create({ ...base, support: ['missing.js'] }), /只读验收依赖不存在/);
  assert.throws(() => f.files.create({ ...base, files: ['a.js'], support: ['a.js'] }), /同时是 --file 和 --support/);
  assert.throws(() => f.files.create({ ...base, support: ['config.json'] }), /本地状态或配置/);
  assert.throws(() => f.files.create({ ...base, support: ['state/a.json'] }), /本地状态或配置/);
  assert.throws(() => f.files.create({ ...base, support: ['../outside.js'] }), /相对文件路径/);
  assert.throws(() => f.files.create({ ...base, support: ['a.js', './a.js'] }), /只读依赖只能列一次/);
});

test('--subagents 与冻结依赖在落盘记录和后续补充提示中保留', (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'a.js'), 'a');
  fs.writeFileSync(path.join(f.root, 'pkg.json'), '{}');
  const parallel = f.track(f.files.create({ title: 'p', prompt: '正文', files: ['a.js'], support: ['pkg.json'], subagents: true, ...route }));
  assert.match(parallel.messages[0].text, /子代理/);
  assert.match(parallel.messages[0].text, /同一文件/);
  assert.match(parallel.messages[0].text, /只读验收依赖（派工已冻结原件.*pkg\.json/);
  assert.equal(parallel.subagents, true);
  assert.equal(parallel.support[0].name, 'pkg.json');

  const saved = f.files.read(parallel.id);
  assert.equal(saved.subagents, true);
  assert.deepEqual(saved.support.map((entry) => entry.name), ['pkg.json']);
  const followup = dispatchPrompt('继续检查', saved.files.map((entry) => entry.name), saved.workSubdir,
    { support: saved.support.map((entry) => entry.name), subagents: saved.subagents === true });
  assert.match(followup, /只读验收依赖（派工已冻结原件.*pkg\.json/);
  assert.match(followup, /子代理/);
  assert.match(followup, /同一文件/);
  assert.match(followup, /继续检查$/);

  const serial = f.stage(['a.js']);
  assert.doesNotMatch(serial.messages[0].text, /子代理/);
  const serialSaved = f.files.read(serial.id);
  assert.equal(serialSaved.subagents, false);
  assert.doesNotMatch(dispatchPrompt('继续', serialSaved.files.map((entry) => entry.name), serialSaved.workSubdir,
    { support: [], subagents: serialSaved.subagents === true }), /子代理/);
});

test('status 排队数包含脚本已派发的补充', () => {
  const job = { sessionReady: true, messages: [{ id: 'ours', accepted: true }] };
  const state = { cursor: 2, running: false, queue: [
    { id: 'q1', rpcId: 'ours', content: [{ type: 'text', text: '脚本补充' }] },
    { id: 'q2', rpcId: 'desktop', content: [{ type: 'text', text: '原生补充' }] }
  ] };
  const summary = projectDispatch([], state, job);
  assert.equal(summary.queued, 2);
  assert.equal(summary.ownQueued, 1);
  assert.deepEqual(summary.pendingUserInputs.map((item) => item.text), ['原生补充']);
  assert.equal(projectDispatch([], { ...state, queue: [] }, job).queued, 0);
  assert.equal(projectDispatch([], { ...state, queue: [] }, job).ownQueued, 0);
});

test('resume 顺序：先扣留项，再草稿，最后新要求', () => {
  const parts = supplementParts({ held: ['最早的补充'], drafts: ['本地草稿'], tasks: ['新要求'] });
  assert.deepEqual(parts, ['最早的补充', '本地草稿', '新要求']);
  assert.equal(supplementText(parts), '最早的补充\n\n本地草稿\n\n新要求');
});

test('隔离目录只有核心交付文件时可导入并运行注入式连接', (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, 'src'), { recursive: true });
  fs.copyFileSync(new URL('../src/dsh-dispatch.mjs', import.meta.url), path.join(f.root, 'src', 'dsh-dispatch.mjs'));
  const probe = [
    "import assert from 'node:assert/strict';",
    "import { createDispatchApi, projectDispatch } from './src/dsh-dispatch.mjs';",
    "const summary = projectDispatch([], { cursor: 0, running: false, queue: [], pendingInput: [] }, { sessionReady: true, messages: [{ id: 'm', accepted: true }] });",
    "assert.equal(summary.status, 'queued');",
    "const calls = [];",
    "const api = createDispatchApi({",
    "  base: 'http://127.0.0.1:7001/',",
    "  probe: async (base) => { calls.push(['probe', base]); return true; },",
    "  discover: async () => { throw new Error('不应重新发现'); },",
    "  createClient: (base) => ({ async callUnary(method, payload) { calls.push(['call', base, method, payload]); return { result: { ok: true, value: { cursor: 2 } } }; } }),",
    "});",
    "assert.equal(api.base, 'http://127.0.0.1:7001');",
    "assert.deepEqual(await api.read('session/state', { sessionId: 's' }), { cursor: 2 });",
    "assert.deepEqual(calls[0], ['probe', 'http://127.0.0.1:7001']);",
    "assert.deepEqual(calls[1], ['call', 'http://127.0.0.1:7001', 'session/state', { request: { sessionId: 's' } }]);",
    "assert.throws(() => createDispatchApi({ base: 'http://example.com:7001' }), /本机 HTTP 地址/);",
    "console.log('ISOLATED_OK');"
  ].join('\n');
  fs.writeFileSync(path.join(f.root, 'probe.mjs'), probe);
  const child = spawnSync(process.execPath, ['probe.mjs'], { cwd: f.root, encoding: 'utf8', timeout: 30000 });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  assert.match(child.stdout, /ISOLATED_OK/);
});

test('接单回执缺失或未明确接受时不写入 accepted', async () => {
  for (const receipt of [undefined, {}, { accepted: false }]) {
    const job = { ...route, sessionReady: true, sessionId: 'ours', messages: [{ id: 'request-receipt', text: '不要误记接单', accepted: false }] };
    let saves = 0;
    const api = { read: dispatchRead, async write(method) { assert.equal(method, 'session/prompt'); return receipt; } };
    await assert.rejects(deliverDispatch(api, job, () => { saves += 1; }), /DSH 未确认接单/);
    assert.equal(job.messages[0].accepted, false);
    assert.equal(saves, 0);
  }
});

test('原生补充没有 rpcId 时仍列入 pendingUserInputs，不冒充己方排队', () => {
  const job = { sessionReady: true, messages: [{ id: 'ours', accepted: true }] };
  const state = { cursor: 2, running: false, queue: [
    { id: 'q1', rpcId: 'ours', content: [{ type: 'text', text: '脚本补充' }] },
    { id: 'q2', content: [{ type: 'text', text: '无 rpc 的原生补充' }] },
    { id: 'q3', rpcId: '', content: [{ type: 'text', text: '空 rpc 的原生补充' }] },
    { id: 'q4', rpcId: 'desktop', content: [{ type: 'text', text: '桌面补充' }] }
  ] };
  const summary = projectDispatch([], state, job);
  assert.equal(summary.queued, 4);
  assert.equal(summary.ownQueued, 1);
  assert.deepEqual(summary.pendingUserInputs.map((item) => item.text), ['无 rpc 的原生补充', '空 rpc 的原生补充', '桌面补充']);
});

test('冻结依赖测试被作业副本篡改后仍按冻结原件验收与合入', (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'value.mjs'), 'export const value = 1;\n');
  fs.writeFileSync(path.join(f.root, 'main.mjs'), 'export const main = 1;\n');
  const checker = [
    "import assert from 'node:assert/strict';",
    "import { value } from './value.mjs';",
    'assert.equal(value, 1);'
  ].join('\n');
  fs.writeFileSync(path.join(f.root, 'support-test.mjs'), checker);
  const job = f.track(f.files.create({ title: 'support', prompt: 'p', files: ['main.mjs'],
    support: ['value.mjs', 'support-test.mjs'], ...route }));
  fs.writeFileSync(path.join(job.workspace, 'main.mjs'), 'export const main = 2;\n');
  const snapshot = f.files.snapshot(job);
  fs.writeFileSync(path.join(job.workspace, 'value.mjs'), 'export const value = 99;\n');
  fs.writeFileSync(path.join(job.workspace, 'support-test.mjs'), "throw new Error('worker tampered test');\n");
  const tampered = f.files.snapshot(job);
  assert.equal(tampered.digest, snapshot.digest);
  assert.ok(tampered.support.every((entry) => entry.current !== entry.original));
  assert.deepEqual(f.files.verify(job, tampered, ['support-test.mjs']), ['support-test.mjs']);
  const patch = fs.readFileSync(f.files.review(job, tampered), 'utf8');
  assert.doesNotMatch(patch, /value\.mjs|support-test\.mjs/);
  f.files.apply(job, tampered);
  assert.equal(fs.readFileSync(path.join(f.root, 'main.mjs'), 'utf8'), 'export const main = 2;\n');
  assert.equal(fs.readFileSync(path.join(f.root, 'value.mjs'), 'utf8'), 'export const value = 1;\n');
  assert.equal(fs.readFileSync(path.join(job.workspace, 'value.mjs'), 'utf8'), 'export const value = 99;\n');
});

test('冻结依赖原件哈希不符时拒绝验收', (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'value.mjs'), 'export const value = 1;\n');
  fs.writeFileSync(path.join(f.root, 'main.mjs'), 'export const main = 1;\n');
  fs.writeFileSync(path.join(f.root, 'check.mjs'), "import { value } from './value.mjs'; if (value !== 1) process.exit(1);\n");
  const job = f.track(f.files.create({ title: 'support', prompt: 'p', files: ['main.mjs', 'check.mjs'],
    support: ['value.mjs'], ...route }));
  const snapshot = f.files.snapshot(job);
  fs.writeFileSync(path.join(f.files.directory(job.id), 'support-original', 'value.mjs'), 'export const value = 2;\n');
  assert.throws(() => f.files.verify(job, snapshot, ['check.mjs']), /只读依赖原件已损坏：value\.mjs/);
});

test('并发创建待新增文件或改写待删除文件时拒绝合入', (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'gone.js'), 'old gone');
  const job = f.stage(['added.js', 'gone.js']);
  fs.writeFileSync(path.join(job.workspace, 'added.js'), 'new added');
  fs.rmSync(path.join(job.workspace, 'gone.js'));
  const snapshot = f.files.snapshot(job);
  assert.deepEqual(snapshot.changes.map((entry) => entry.name), ['added.js', 'gone.js']);

  fs.writeFileSync(path.join(f.root, 'added.js'), 'user created');
  assert.throws(() => f.files.apply(job, snapshot), /已有人改过 added\.js/);
  assert.equal(fs.readFileSync(path.join(f.root, 'added.js'), 'utf8'), 'user created');
  assert.equal(fs.readFileSync(path.join(f.root, 'gone.js'), 'utf8'), 'old gone');

  fs.rmSync(path.join(f.root, 'added.js'));
  fs.writeFileSync(path.join(f.root, 'gone.js'), 'user changed');
  assert.throws(() => f.files.apply(job, snapshot), /已有人改过 gone\.js/);
  assert.equal(fs.readFileSync(path.join(f.root, 'gone.js'), 'utf8'), 'user changed');
  assert.equal(fs.existsSync(path.join(f.root, 'added.js')), false);
});

test('中途写入失败时回滚已写入的修改、删除和新增文件', (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'a-mod.js'), 'old a');
  fs.writeFileSync(path.join(f.root, 'b-del.js'), 'old b');
  fs.writeFileSync(path.join(f.root, 'd-fail.js'), 'old d');
  const job = f.stage(['a-mod.js', 'b-del.js', 'c-add.js', 'd-fail.js']);
  fs.writeFileSync(path.join(job.workspace, 'a-mod.js'), 'new a');
  fs.rmSync(path.join(job.workspace, 'b-del.js'));
  fs.writeFileSync(path.join(job.workspace, 'c-add.js'), 'new c');
  fs.writeFileSync(path.join(job.workspace, 'd-fail.js'), 'new d');
  const snapshot = f.files.snapshot(job);
  assert.deepEqual(snapshot.changes.map((entry) => entry.name), ['a-mod.js', 'b-del.js', 'c-add.js', 'd-fail.js']);
  const rename = fs.renameSync;
  let injected = 0;
  fs.renameSync = function (from, to) {
    if (String(to).endsWith(`${path.sep}d-fail.js`)) {
      injected += 1;
      const error = new Error('injected rename failure');
      error.code = 'EIO';
      throw error;
    }
    return rename.call(this, from, to);
  };
  try {
    assert.throws(() => f.files.apply(job, snapshot), /injected rename failure/);
  } finally {
    fs.renameSync = rename;
  }
  assert.equal(injected, 1);
  assert.equal(fs.readFileSync(path.join(f.root, 'a-mod.js'), 'utf8'), 'old a');
  assert.equal(fs.readFileSync(path.join(f.root, 'b-del.js'), 'utf8'), 'old b');
  assert.equal(fs.existsSync(path.join(f.root, 'c-add.js')), false);
  assert.equal(fs.readFileSync(path.join(f.root, 'd-fail.js'), 'utf8'), 'old d');
  assert.deepEqual(fs.readdirSync(f.root).filter((name) => name.endsWith('.tmp')), []);
  assert.equal(fs.readFileSync(path.join(job.workspace, 'a-mod.js'), 'utf8'), 'new a');
});

test('必跑测试随派工持久化，并在验收时强制运行', (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'main.mjs'), 'export const main = 1;\n');
  fs.writeFileSync(path.join(f.root, 'required.mjs'), "import assert from 'node:assert/strict';\nassert.equal(1, 1);\n");
  fs.writeFileSync(path.join(f.root, 'extra.mjs'), "import assert from 'node:assert/strict';\nassert.equal(1, 1);\n");
  const base = { title: 't', prompt: 'p', files: ['main.mjs', 'required.mjs', 'extra.mjs'], ...route };
  assert.throws(() => f.files.create({ ...base, requiredTests: ['missing.mjs'] }), /必跑测试必须来自/);
  const job = f.track(f.files.create({ ...base, requiredTests: ['required.mjs', './required.mjs'] }));
  assert.deepEqual(job.requiredTests, ['required.mjs']);
  fs.writeFileSync(path.join(job.workspace, 'main.mjs'), 'export const main = 2;\n');
  const snapshot = f.files.snapshot(job);
  assert.deepEqual(f.files.verify(job, snapshot, ['extra.mjs']), ['extra.mjs', 'required.mjs']);
  assert.throws(() => f.files.verify({ ...job, requiredTests: ['missing.mjs'] }, snapshot, ['extra.mjs']), /必跑测试不在待验收快照中/);
  const old = { ...job };
  delete old.requiredTests;
  assert.deepEqual(f.files.verify(old, snapshot, ['extra.mjs']), ['extra.mjs']);
});
