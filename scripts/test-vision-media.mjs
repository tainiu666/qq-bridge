// 视觉链路回归使用本地夹具，独立于实时 QQ、DSH 和所选模型。
import assert from 'node:assert/strict';
import test from 'node:test';
import { safeFetchBuffer } from '../src/safe-fetch.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

test('安全抓图客户端拒绝本机目标', async () => {
  await assert.rejects(safeFetchBuffer('http://127.0.0.1/'), /内网|本机|禁止/);
});

test('图片端点在当前会话返回真实图片数据，并按会话权限和撤回状态处理', async () => {
  const key = 'group:456';
  const h = await bridgeHarness({ config: { allow: { groups: ['456', '789'] } } });
  h.setMode('reserved2');
  const agentToken = h.getSocialV2State(key).agentToken;
  const otherToken = h.getSocialV2State('group:789').agentToken;
  let gatewayReads = 0;
  const image = { type: 'image', data: { file: 'fixture.png' } };
  h.bot.getMessage = async (messageId) => {
    gatewayReads++;
    return { ...(messageId === 8102 ? {} : { group_id: 456 }), message: [image] };
  };
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  const request = (messageId, token) => {
    const params = new URLSearchParams({ key, messageId });
    return fetch(`http://127.0.0.1:${server.address().port}/api/images/message?${params}`, {
      headers: { 'x-console-token': 'fixture-console-token', ...(token ? { 'x-agent-token': token } : {}) },
      signal: AbortSignal.timeout(5000),
    });
  };
  try {
    assert.equal((await request('8101')).status, 403);
    assert.equal((await request('8101', otherToken)).status, 403);
    assert.equal(gatewayReads, 0);

    const response = await request('8101', agentToken);
    assert.equal(response.status, 200);
    const { ok, images } = await response.json();
    assert.equal(ok, true);
    assert.equal(images.length, 1);
    assert.equal(images[0].mimeType, 'image/png');
    assert.ok(images[0].data.length > 0);
    assert.equal(gatewayReads, 1);

    const unknownOwner = await request('8102', agentToken);
    assert.deepEqual((await unknownOwner.json()).images, []);
    assert.equal(gatewayReads, 2);

    h.handleRecallNotice({ notice_type: 'group_recall', group_id: 456, message_id: 8101 });
    const recalled = await request('8101', agentToken);
    assert.deepEqual((await recalled.json()).images, []);
    assert.equal(gatewayReads, 2, '撤回后的图片不从网关缓存补取');

    h.cfg.socialV2.tools.getImages = false;
    assert.equal((await request('8101', agentToken)).status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await h.close();
  }
});
