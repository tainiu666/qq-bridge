import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { bridgeHarness, startFixtureQqTurn } from './audit-bridge-harness.mjs';
import { normalizeSocialToolFlags } from '../src/social-tool-flags.js';
import { listAudioFiles } from '../src/send-voice-lib.js';

const KEY = 'group:456';
const CONSOLE_TOKEN = 'fixture-console-token';
const root = path.resolve(import.meta.dirname, '..');
const tmpRoot = path.join(root, '.tmp');

async function withMcp(config, run) {
  await fs.mkdir(tmpRoot, { recursive: true });
  const fixture = await fs.mkdtemp(path.join(tmpRoot, 'delivery-mcp-'));
  const src = path.join(fixture, 'src');
  const client = new Client({ name: 'offline-delivery-test', version: '1.0.0' });
  try {
    await fs.mkdir(src);
    for (const file of ['mcp-snowluma-safe.js', 'mcp-qq-arguments.js', 'sensitive.js', 'qq-model-view.js', 'meme-wiki.js', 'social-tool-flags.js', 'video-clip.js', 'ffmpeg-run.js', 'resource-budget.js', 'share-card.js']) {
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
    try { await client.close(); } catch { /* 关闭失败也必须继续清理隔离夹具 */ }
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
      assert.notEqual(result.isError, true, '流程控制回执不应标 isError（否则 DSH 标红）');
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

test('合并探测异常时回落分项检查，源片或转码音轨未确认时拦截并清理转码文件', async t => {
  let originalAudio = false;
  let converted;
  let attempted = 0;
  const h = await bridgeHarness({ globals: {
    hasAudioStreamAsync: async file => file === converted ? null : originalAudio,
    runMediaProcess: async (_command, args, { stage, timeoutMs }) => {
      if (stage === 'video-upload-probe') return { status: 0, stdout: '{' };
      if (stage === 'video-codec-probe') return { status: 0, stdout: 'hevc\r\n' };
      assert.equal(stage, 'video-transcode');
      assert.equal(timeoutMs, 300_000);
      converted = args.at(-1);
      await fs.writeFile(converted, Buffer.alloc(9000));
      return { status: 0 };
    },
    fetch: async () => { attempted++; return response({ status: 'failed', retcode: 100 }); }
  } });
  t.after(() => h.close());
  h.setMode('chat');
  const file = path.join(h.temp, 'source.mp4');
  await fs.writeFile(file, Buffer.alloc(9000));
  const upload = () => h.uploadVideoToQQ(KEY, file, { requireAudio: true });
  const silent = await upload();
  assert.equal(silent.status, 'failed');
  assert.match(silent.error, /没有音轨/);
  originalAudio = null;
  assert.match((await upload()).error, /无法确认/);
  assert.equal(converted, undefined);
  originalAudio = true;
  const result = await upload();
  assert.equal(result.status, 'failed');
  assert.match(result.error, /转码后音轨/);
  assert.ok(converted);
  await assert.rejects(fs.stat(converted), { code: 'ENOENT' });
  assert.equal((await fs.stat(file)).size, 9000);
  assert.equal(attempted, 0);
});

test('视频上传合并为一次探测，跨群文字可先收到回执，同群文字排在视频之后', { timeout: 10000 }, async t => {
  const probing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const probes = [];
  let segment;
  const h = await bridgeHarness({
    config: { allow: { groups: ['456', '457'] }, socialV2: { qqPacing: { enabled: false } } },
    globals: {
      hasAudioStreamAsync: async () => { probes.push('audio'); return null; },
      runMediaProcess: async (_command, args, { stage }) => {
        probes.push(args);
        if (stage === 'video-upload-probe') {
          probing.resolve();
          await release.promise;
          return { status: 0, stdout: JSON.stringify({
            streams: [{ codec_type: 'video', codec_name: 'h264', width: 320, height: 180 }, { codec_type: 'audio' }],
            format: { duration: '1.9' },
          }) };
        }
        throw new Error(`意外的媒体操作 ${stage}`);
      },
      makeVideoThumb: async (_file, { out }) => out,
      fetch: async (_url, options) => {
        const { group_id, message } = JSON.parse(options.body);
        segment = message[0];
        calls.push(`video:${group_id}`);
        return response({ status: 'ok', retcode: 0, data: { message_id: 42 } });
      }
    }
  });
  t.after(() => { release.resolve(); return h.close(); });
  h.setMode('chat');
  h.bot.sendGroupMessage = async group => {
    calls.push(`text:${group}`);
    return { message_id: group };
  };
  const file = path.join(h.temp, 'fixture.mp4');
  const video = h.uploadVideoToQQ(KEY, file, { requireAudio: true });
  await Promise.race([probing.promise, video.then(() => assert.fail('探测前已结束'))]);
  const same = h.sendToQQ(KEY, '同群文字');
  try {
    assert.equal((await h.sendToQQ('group:457', '跨群文字')).sent, 1);
    assert.deepEqual(calls, ['text:457']);
  } finally { release.resolve(); }
  assert.equal((await video).status, 'sent');
  assert.equal((await same).sent, 1);
  assert.deepEqual(calls, ['text:457', 'video:456', 'text:456']);
  assert.equal(probes.length, 1);
  const [args] = probes;
  assert.equal(args.at(-1), file);
  assert.equal(args.includes('-select_streams'), false);
  assert.equal(args[args.indexOf('-of') + 1], 'json');
  const entries = args[args.indexOf('-show_entries') + 1];
  for (const field of ['codec_type', 'codec_name', 'width', 'height', 'format=duration']) {
    assert.ok(entries.includes(field), field);
  }
  assert.equal(segment.type, 'video');
  assert.equal(segment.data.file, file);
  assert.match(segment.data.thumb, /\.thumb\.jpg$/);
  assert.deepEqual([segment.data.width, segment.data.height, segment.data.duration], [320, 180, 2]);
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
  assert.equal((await h.uploadVideoToQQ(KEY, file, { requireAudio: true })).status, 'sent');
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

// 语音标记只需打开语音功能。发语音、音色和唱歌工具还需打开工具组。
const speechTools = ['qq_send_voice', 'qq_list_voices', 'qq_voice_profiles', 'qq_voice_switch', 'qq_voice_learn', 'qq_sing_song'];
const listeningTools = ['qq_listen_voice', 'qq_asmr_search', 'qq_asmr_tracks', 'qq_asmr_learn', 'qq_asmr_styles'];
for (const [enabled, sendVoice] of [
  [true, undefined], [true, false], [true, true], [false, false], [false, true], [undefined, true],
  ['false', 'true'], ['true', 'false'], ['true', 'true']
]) {
  const flags = 'voice.enabled=' + JSON.stringify(enabled) + ' sendVoice=' + JSON.stringify(sendVoice);
  test('R24/R30 语音提示、MCP 注册和列语音接口一致，' + flags, async t => {
    const socialV2 = { voice: { enabled }, tools: { sendVoice }, sticker: { enabled: false } };
    let scans = 0;
    const h = await bridgeHarness({
      config: { socialV2 }, files: { 'audio/sample.wav': 'fixture' },
      globals: { listAudioFiles(dir) { scans++; return listAudioFiles(dir); } }
    });
    h.setMode('reserved2');
    const server = h.startConsoleServer();
    t.after(async () => {
      await new Promise(resolve => server.close(resolve));
      await h.close();
    });
    if (!server.listening) await once(server, 'listening');
    const port = server.address().port;
    const token = h.getSocialV2State(KEY).agentToken;
    const outputOn = enabled === true || enabled === 'true';
    const toolsOn = sendVoice === true || sendVoice === 'true';
    const allowSpeech = outputOn && toolsOn;
    const response = await fetch('http://127.0.0.1:' + port + '/api/socialV2/voices?key=' + encodeURIComponent(KEY) + '&probe=0', {
      headers: { 'x-console-token': CONSOLE_TOKEN, 'x-agent-token': token, 'x-agent-call': '1' }
    });
    assert.equal(response.status, allowSpeech ? 200 : 403);
    const data = await response.json();
    if (!allowSpeech) assert.match(data.error, outputOn ? /工具未启用/ : /语音功能已关闭/);
    await withMcp({ consolePort: port, consoleToken: CONSOLE_TOKEN, socialV2 }, async client => {
      const names = new Set((await client.listTools()).tools.map(tool => tool.name));
      const invoke = (name, args = {}) => client.callTool({ name, arguments: { key: KEY, token, ...args } });
      const before = scans;
      const result = await invoke('qq_get_prompt');
      assert.ok(!result.isError);
      assert.equal(scans - before, allowSpeech ? 1 : 0, '提示中只按需读取一次语音库');
      const { enabledTools, voices } = JSON.parse(result.content[0].text);
      const advertised = new Set(enabledTools.flatMap(item => item.split(' / ')));
      for (const name of [...speechTools, ...listeningTools]) {
        assert.equal(names.has(name), speechTools.includes(name) ? allowSpeech : toolsOn, name);
        assert.equal(advertised.has(name), names.has(name), name + ' 提示与注册');
      }
      if (allowSpeech) {
        const library = await invoke('qq_list_voices', { probe: false });
        assert.ok(!library.isError);
        assert.deepEqual(voices.names, ['sample.wav']);
        assert.equal(JSON.parse(library.content[0].text).count, voices.total);
        assert.match(voices.hint, /qq_list_voices/);
      } else if (outputOn) {
        assert.deepEqual(voices.names, []);
        assert.doesNotMatch(voices.hint, /qq_\w+/);
        assert.match(voices.hint, /\[voice:/);
        assert.match(voices.hint, /\[sing:/);
      } else assert.deepEqual(voices, { enabled: false });
    });
  });
}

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
