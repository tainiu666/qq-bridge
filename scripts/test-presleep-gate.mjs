#!/usr/bin/env node
// 收尾观察闸门与等待水位在临时会话中验收，不连接正在运行的桥接。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { bridgeHarness } from './audit-bridge-harness.mjs';

test('智能体自己观察后才允许收尾，且只能确认它已查看的消息', async () => {
  const key = 'group:456';
  const h = await bridgeHarness({ config: { socialV2: {
    wake: { preSleepWaitEnabled: true, preSleepWaitMs: 180000 },
    wait: { minMs: 100, maxMs: 240000, minQuietAfterNewMs: 0 },
    proactive: { enabled: false },
    sticker: { enabled: false },
  } } });
  h.setMode('reserved2');
  const st = h.getSocialV2State(key);
  const config = { mode: 'diving', infinite: true, triggers: { atMention: true, keywords: ['fixture'] } };
  h.appendSocialV2Message(key, '演示群友', '这是一条普通消息', '这是一条普通消息', false, false, '5101', [], '999');

  const server = h.startConsoleServer();
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  const call = async (route, body) => {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/socialV2/' + route + '?key=' + encodeURIComponent(key), {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', 'x-console-token': 'fixture-console-token', 'x-agent-token': st.agentToken },
      body: body ? JSON.stringify({ key, ...body }) : undefined,
      signal: AbortSignal.timeout(5000),
    });
    return { status: res.status, data: await res.json() };
  };
  try {
    const read = await call('unread');
    assert.equal(read.data.readThroughSeq, 1);
    const close = { config, throughSeq: 1 };
    for (const route of ['wake-config', 'mark-read']) {
      const { status, data } = await call(route, close);
      assert.equal(status, 409);
      assert.equal(data.needWait, true);
      assert.equal(data.nextAction, 'qq_wait_for_messages');
      assert.equal(data.suggested.timeoutMs, 180000);
      assert.equal(data.queued, undefined);
      assert.equal(data.autoClose, undefined);
      assert.equal(st.unread.length, 1);
    }

    h.cfg.socialV2.wake.preSleepWaitMs = 100;
    const observed = await call('wait', { timeoutMs: 100, quietMs: 0 });
    assert.equal(observed.status, 200);
    assert.equal(observed.data.preSleepWaitSatisfied, true);

    const result = await call('wake-config', { config, throughSeq: observed.data.readThroughSeq });
    assert.equal(result.status, 200);
    assert.equal(result.data.markedCount, 1);
    assert.equal(result.data.queued, undefined);
    assert.equal(st.unread.length, 0);
    const state = JSON.parse(fs.readFileSync(path.join(h.temp, 'state/social-v2.json'), 'utf8'));
    assert.equal(state.conversations[key].autoClosePending ?? null, null);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await h.close();
  }
});

test('等待基线使用实际展示过的水位，日志记录当前未展示消息', () => {
  const source = fs.readFileSync(new URL('../src/console/group-wait.js', import.meta.url), 'utf8');
  assert.match(source, /const shownSeq = readThroughSeqV2\(st\);[\s\S]{0,600}?const baseline = Math\.min\(requestSeq, /);
  assert.ok(source.includes('开始时还有') && source.includes('条未展示消息'));
  assert.match(source, /seen=\$\{baseline\} latest=\$\{st\.lastUnreadSeq/);
});
