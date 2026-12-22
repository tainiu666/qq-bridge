import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';

import path from 'node:path';
import test from 'node:test';
import { withDispatchAdmission, deliverDispatch } from '../src/dsh-dispatch.mjs';

const scratch = path.resolve('.dispatch-tmp');
mkdirSync(scratch, { recursive: true });

test('同一工作区新建串行，补充消息绕过排队，异常后释放锁', async t => {
  const root = mkdtempSync(path.join(scratch, 'qqb-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const id = randomUUID();
  await assert.rejects(withDispatchAdmission(root, async () => {
    await assert.rejects(withDispatchAdmission(root, () => assert.fail(), { timeoutMs: 0 }), /recover/);
    const route = { provider: 'mock', model: 'mock' };
    const job = { ...route, workspaceRoot: root, sessionReady: true, sessionId: id, messages: [{ id, text: 'test' }] };
    const api = { read: async () => ({ values: { modelSelection: { next: route } } }), write: async (name, args) => {
      assert.equal(name, 'session/prompt');
      assert.equal(args.requestId, id);
      return { accepted: true };
    }};
    await deliverDispatch(api, job, () => {});
    assert.equal(job.messages[0].accepted, true);
    throw Error('fixture');
  }), /^Error: fixture$/);
  assert.equal(await withDispatchAdmission(root, () => 42), 42);
});

test('建单耗时按 RPC 分列，恢复已接收任务不重复提交', async t => {
  const root = mkdtempSync(path.join(scratch, 'qqb-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const route = { provider: 'mock', model: 'mock' };
  const job = { ...route, sessionId: randomUUID(), workspaceRoot: root, messages: [{ id: randomUUID(), text: 'fixture' }] };
  const calls = [];
  const api = {
    read: async name => name === 'agentPresets/list' ? { presets: [{ id: 'ops-ptc' }] } : { default: route },
    write: async name => {
      calls.push(name);
      if (name === 'workspace/create') return { workspace: { title: 'fixture', workspaceId: 'w', sessionIds: [] } };
      if (name === 'session/create') return { sessionId: job.sessionId };
      return { accepted: true };
    }
  };
  const times = await deliverDispatch(api, job, () => {});
  for (const key of ['waitMs', 'session/create', 'session/modelCatalog', 'session/prompt']) assert.ok(times[key] >= 0);
  await deliverDispatch(api, job, () => {});
  assert.deepEqual(calls, ['workspace/create', 'session/create', 'session/rename', 'session/prompt']);
});
