import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { bridgeHarness, startFixtureQqTurn } from './audit-bridge-harness.mjs';
import { normalizeSocialToolFlags } from '../src/social-tool-flags.js';

const KEY = 'group:456';
const CONSOLE_TOKEN = 'fixture-console-token';
const root = path.resolve(import.meta.dirname, '..');

async function withMcp(config, run) {
  const fixture = await fs.mkdtemp(path.join(root, '.tmp-delivery-mcp-'));
  const src = path.join(fixture, 'src');
  const client = new Client({ name: 'offline-delivery-test', version: '1.0.0' });
  try {
    await fs.mkdir(src);
    for (const file of ['mcp-snowluma-safe.js', 'sensitive.js', 'qq-model-view.js', 'meme-wiki.js', 'social-tool-flags.js', 'video-clip.js', 'share-card.js']) {
      await fs.copyFile(path.join(root, 'src', file), path.join(src, file));
    }
    await fs.writeFile(path.join(fixture, 'config.json'), JSON.stringify(config));
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [path.join(src, 'mcp-snowluma-safe.js')],
      cwd: fixture,
      env: { ...process.env, QQ_BRIDGE_SELF_KEY: KEY },
      stderr: 'pipe'
    }));
    return await run(client);
  } finally {
    await client.close();
    await fs.rm(fixture, { recursive: true, force: true });
  }
}

function response(data, ok = true) {
  return { ok, status: ok ? 200 : 500, json: async () => data };
}

test('群聊补充从桥接穿过 MCP，整批未发，补读后可改答', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  h.setMode('reserved2');
  const server = h.startConsoleServer();
  if (!server.listening) await once(server, 'listening');
  try {
    await startFixtureQqTurn(h, KEY);
    const state = h.getSocialV2State(KEY);
    await withMcp({ consolePort: server.address().port, consoleToken: CONSOLE_TOKEN }, async client => {
      const invoke = (name, args = {}) => client.callTool({ name, arguments: { key: KEY, token: state.agentToken, ...args } });
      h.appendSocialV2Message(KEY, '群友', '大概一个点', '大概一个点', false, false, '501', [], '999');
      await invoke('qq_get_unread_messages');
      h.appendSocialV2Message(KEY, '群友', '三个点', '三个点', false, false, '502', [], '999');
      const result = await invoke('qq_send_message', { targetSeq: 1, messages: ['只花一个点', '很省'] });
      assert.equal(result.isError, true);
      const payload = JSON.parse(result.content[0].text);
      assert.equal(payload.code, 'qq_context_changed');
      assert.equal(payload.sent, 0);
      assert.match(payload.error, /qq_get_unread_messages/);
      const read = await invoke('qq_get_unread_messages', { afterSeq: 1 });
      assert.equal(JSON.parse(read.content[0].text).messages[0].text, '三个点');
      const sent = await invoke('qq_send_message', { targetSeq: 2, messages: '原来是三个点' });
      assert.equal(JSON.parse(sent.content[0].text).sent, 1);
      assert.equal(state.sendTimes.length, 1);
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
    await h.close();
  }
});

test('批量部分送达、明确失败、回执未知贯穿实际桥接和 MCP', async () => {
  const attempted = [];
  const h = await bridgeHarness({
    config: { socialV2: { send: { burstIntervalMinMs: 1, burstIntervalMaxMs: 1, longGapProbability: 0 } } },
    globals: {
      fetch: async (url, init = {}) => {
        if (!String(url).endsWith('/send_group_msg')) return response({ status: 'ok', retcode: 0, data: {} });
        attempted.push(JSON.parse(init.body).message);
        switch (attempted.length) {
          case 1: return response({ status: 'ok', retcode: 0, data: { message_id: 0 } });
          case 2: return response({ status: 'failed', retcode: 100, wording: 'fixture-only gateway detail' }, false);
          default: return response({ status: 'ok', retcode: 0, data: { message_id: '' } });
        }
      }
    }
  });
  h.setMode('reserved2');
  const server = h.startConsoleServer();
  if (!server.listening) await once(server, 'listening');
  try {
    await startFixtureQqTurn(h, KEY);
    const state = h.getSocialV2State(KEY);
    await withMcp({ consolePort: server.address().port, consoleToken: CONSOLE_TOKEN }, async (client) => {
      const result = await client.callTool({ name: 'qq_send_message', arguments: {
        key: KEY, token: state.agentToken, messages: ['第一条', '第二条', '第三条'], gapMode: 'fixed', gapMs: 0
      } });
      assert.equal(result.isError, true);
      const payload = JSON.parse(result.content[0].text);
      assert.deepEqual(payload.results, [
        { index: 1, status: 'sent', messageId: 0 },
        { index: 2, status: 'failed' },
        { index: 3, status: 'unconfirmed' }
      ]);
      assert.equal(payload.sent, 1);
      assert.equal(payload.failed, 1);
      assert.equal(payload.unconfirmed, 1);
      assert.match(payload.error, /先核对/);
      assert.doesNotMatch(JSON.stringify(payload), /fixture-only/);
    });
    assert.equal(attempted.length, 3);
    assert.equal(state.sendTimes.length, 2);
    const self = state.recentMessages.filter((message) => message.isSelf);
    assert.deepEqual(Array.from(self, (message) => [message.text, message.messageId]), [['第一条', '0']]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await h.close();
  }
});

test('GIF 预览接受合法 ID 0，标记语音缺回执时释放成功额度', async () => {
  let attempts = 0;
  class ReceiptBot {
    async sendGroupMessage() { return { message_id: 0 }; }
  }
  const h = await bridgeHarness({
    config: { socialV2: { voice: { maxPerMinute: 1, maxPerHour: 10 } } },
    globals: {
      SnowLumaWebSocketClient: ReceiptBot,
      inspectAudio: async () => ({ ok: true }),
      fetch: async (url) => {
        if (!String(url).endsWith('/send_group_msg')) return response({ status: 'ok', retcode: 0 });
        attempts += 1;
        return response({ status: 'ok', retcode: 0, data: attempts === 1 ? null : { message_id: 0 } });
      }
    }
  });
  try {
    h.setMode('reserved2');
    await startFixtureQqTurn(h, KEY);
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
    const preview = await h.sendVideoPreviewToQQ(KEY, gif, 'gif');
    assert.equal(preview.status, 'sent');
    assert.equal(preview.messageId, 0);
    assert.equal(h.recentOutboundMessageIds(KEY)[0].kind, 'image');
    assert.equal((await h.sendVoiceDirectV2(KEY, 'fixture.wav')).sendStatus, 'unconfirmed');
    assert.equal(h.recentOutboundMessageIds(KEY)[0].kind, 'image');
    assert.equal((await h.sendVoiceDirectV2(KEY, 'fixture.wav')).message_id, 0);
    assert.deepEqual(h.recentOutboundMessageIds(KEY).map(row => [row.kind, row.messageId]), [['voice', '0']]);
    await assert.rejects(() => h.sendVoiceDirectV2(KEY, 'fixture.wav'), /频率超限/);
    assert.equal(attempts, 2);
  } finally {
    await h.close();
  }
});

test('视频仅在连接建立前重试一次，响应超时停止，明确拒绝时降级 GIF', { timeout: 10000 }, async t => {
  let attempts = 0;
  let previews = 0;
  let scenario;
  const h = await bridgeHarness({ config: { socialV2: { qqPacing: { enabled: false } } }, globals: {
    hasAudioStream: () => true,
    makeVideoThumb: async () => '',
    videoToGif: async file => {
      previews++;
      await fs.writeFile(file + '.gif', Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
      return { ok: true, file: file + '.gif' };
    },
    fetch: async (url, options) => {
      if (!String(url).endsWith('/send_group_msg')) return response({ status: 'ok', retcode: 0 });
      assert.equal(JSON.parse(options.body).group_id, 456);
      attempts++;
      if (scenario === 'rejected') return response({ status: 'failed', retcode: 100 });
      if (scenario === 'connect' && attempts === 2) return response({ status: 'ok', retcode: 0, data: { message_id: -32 } });
      throw Object.assign(new Error('fetch failed'), {
        cause: { code: scenario === 'headers' ? 'UND_ERR_HEADERS_TIMEOUT' : 'UND_ERR_CONNECT_TIMEOUT' }
      });
    },
  } });
  t.after(() => h.close());
  h.setMode('chat');
  const file = path.join(h.temp, 'test.mp4');
  scenario = 'connect';
  assert.equal((await h.uploadVideoToQQ(KEY, file)).status, 'sent');
  assert.equal(attempts, 2);
  assert.equal(h.recentOutboundMessageIds(KEY)[0].messageId, '-32');
  scenario = 'headers';
  attempts = 0;
  assert.equal((await h.uploadVideoToQQ(KEY, file)).status, 'unconfirmed');
  assert.equal(attempts, 1);
  assert.equal(previews, 0);
  scenario = 'rejected';
  attempts = 0;
  assert.equal((await h.uploadVideoToQQ(KEY, file)).status, 'fallback');
  assert.equal(attempts, 1);
  assert.equal(previews, 1);
  scenario = 'offline';
  attempts = 0;
  await h.uploadVideoToQQ(KEY, file);
  assert.equal(attempts, 2);
});

test('旧配置的布尔字符串按原意恢复，未配置的敏感开关保持关闭', async () => {
  assert.equal(normalizeSocialToolFlags({ aliasRemember: 'false' }).aliasRemember, false);
  assert.equal(normalizeSocialToolFlags({ sendVoice: 'true' }).sendVoice, true);
  await withMcp({ socialV2: { tools: { aliasRemember: 'false', generateImage: false } } }, async (client) => {
    const names = new Set((await client.listTools()).tools.map(({ name }) => name));
    for (const name of ['qq_send_voice', 'qq_listen_voice', 'qq_sing_song', 'qq_asmr_search', 'qq_set_sticker_remark', 'qq_alias_remember', 'qq_send_local_image']) {
      assert.equal(names.has(name), false, name);
    }
  });
  await withMcp({ socialV2: { tools: { sendVoice: true, setStickerRemark: true }, voice: { enabled: true } } }, async (client) => {
    const names = new Set((await client.listTools()).tools.map(({ name }) => name));
    for (const name of ['qq_send_voice', 'qq_sing_song', 'qq_set_sticker_remark', 'qq_alias_remember', 'qq_send_local_image']) {
      assert.equal(names.has(name), true, name);
    }
  });
});

test('控制台拒绝非布尔开关，关闭媒体后桥接直接拦截智能体', async () => {
  const h = await bridgeHarness();
  h.setMode('reserved2');
  const server = h.startConsoleServer();
  if (!server.listening) await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const admin = { 'content-type': 'application/json', 'x-console-token': CONSOLE_TOKEN };
  const update = (tools) => fetch(base + '/api/socialV2/config', {
    method: 'POST', headers: admin, body: JSON.stringify({ tools })
  });
  try {
    assert.equal((await update({ aliasRemember: 'false' })).status, 400);
    const changed = await update({ aliasRemember: false, generateImage: false });
    assert.equal(changed.status, 200);
    const settings = await (await fetch(base + '/api/socialV2/config', { headers: admin })).json();
    assert.equal(settings.config.tools.aliasRemember, false);
    assert.equal(settings.config.tools.generateImage, false);
    assert.equal(settings.config.tools.sendVoice, false);
    await startFixtureQqTurn(h, KEY);
    const agent = { ...admin, 'x-agent-call': '1', 'x-agent-token': h.getSocialV2State(KEY).agentToken };
    const denied = await fetch(base + '/api/images/send-file', {
      method: 'POST', headers: agent, body: JSON.stringify({ key: KEY, path: 'refs/out/fixture.png' })
    });
    assert.equal(denied.status, 403);
    assert.match((await denied.json()).error, /工具未启用/);
    assert.equal(h.calls.images.length, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await h.close();
  }
});
