import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { deliverDispatch, dispatchBackoffMs, withDispatchAdmission } from '../src/dsh-dispatch.mjs';

test('探活延迟触发建单退避并按在途数量放大，封顶 3 秒', () => {
  assert.equal(dispatchBackoffMs({ probeMs: 1000, elapsedMs: 1000, inFlight: 1 }), 0);
  assert.equal(dispatchBackoffMs({ probeMs: 1600, elapsedMs: 300, inFlight: 1 }), 800);
  assert.equal(dispatchBackoffMs({ probeMs: 1600, elapsedMs: 300, inFlight: 2 }), 1200);
  assert.equal(dispatchBackoffMs({ probeMs: 1600, elapsedMs: 300, inFlight: 5 }), 2400);
  assert.equal(dispatchBackoffMs({ probeMs: 5000, elapsedMs: 100, inFlight: 1 }), 2500);
  assert.equal(dispatchBackoffMs({ probeMs: 9000, elapsedMs: 9000, inFlight: 5 }), 3000);
});

test('建单在探活延迟与在途数量下等待退避后再释放锁', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-admission-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let clock = 0;
  const sleeps = [];
  const now = () => clock;
  const sleep = async (ms) => {
    sleeps.push(ms);
    if (ms < 300) { await new Promise((resolve) => setTimeout(resolve, 1)); return; }
    clock += ms;
  };
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let entered;
  const ready = new Promise((resolve) => { entered = resolve; });
  const first = withDispatchAdmission(root, async (waitMs, context) => {
    assert.equal(context.inFlight, 1);
    context.probeMs = 1600;
    clock += 300;
    entered();
    await gate;
    return 'first';
  }, { now, sleep });
  await ready;
  const second = withDispatchAdmission(root, async (waitMs) => {
    assert.ok(waitMs >= 0);
    return 'second';
  }, { now, sleep });
  await new Promise((resolve) => setTimeout(resolve, 10));
  release();
  assert.equal(await first, 'first');
  assert.equal(await second, 'second');
  assert.ok(sleeps.includes(1200), `期望在途 2 单退避 1200ms，实际 ${sleeps.join(',')}`);
  assert.equal(await withDispatchAdmission(root, () => 42, { now, sleep }), 42);
});

test('已有会话补充不进入建单队列和退避', async () => {
  const job = {
    provider: 'fixture', model: 'fixture', sessionReady: true, sessionId: 'existing',
    messages: [{ id: 'supplement', text: '补一条', accepted: false }]
  };
  const api = {
    base: 'http://127.0.0.1:1',
    probeMs: 9000,
    async read(method) {
      assert.equal(method, 'session/projections');
      return { values: { modelSelection: { next: { provider: 'fixture', model: 'fixture' } } } };
    },
    async write(method) {
      assert.equal(method, 'session/prompt');
      return { accepted: true };
    }
  };
  const result = await deliverDispatch(api, job, () => {});
  assert.equal(result, undefined);
  assert.equal(job.messages[0].accepted, true);
});

import { buildDispatchPlan, chooseRoute } from '../src/dsh-auto-route.mjs';

const base = { title: '并行检查', goal: '拆分互不重叠的子任务', files: ['src/a.mjs'], tests: ['src/a.mjs'] };

test('仅声明 subagents 的单文件任务也进入 DSH 派工', () => {
  assert.equal(chooseRoute(base), 'direct');
  assert.equal(chooseRoute({ ...base, subagents: true }), 'dsh');
  const plan = buildDispatchPlan({ ...base, subagents: true });
  assert.equal(plan.route, 'dsh');
  assert.equal(plan.command, 'node');
  assert.deepEqual(plan.args, [
    'scripts/dsh-dispatch.mjs', 'start', '--title', '并行检查', '--task', '拆分互不重叠的子任务',
    '--file', 'src/a.mjs', '--require-test', 'src/a.mjs', '--subagents'
  ]);
});
