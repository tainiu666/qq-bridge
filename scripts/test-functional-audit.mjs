import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { bridgeHarness, startFixtureQqTurn } from './audit-bridge-harness.mjs';
import { medianF0 } from '../src/singing.js';
import { closeRevisionDb, findMemeWiki } from '../src/meme-wiki.js';

async function fixture(context, options = {}) {
  const bridge = await bridgeHarness(options);
  const server = bridge.startConsoleServer();
  context.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await bridge.close();
  });
  if (!server.listening) await once(server, 'listening');
  const request = async (route, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/${route}`, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'x-console-token': bridge.cfg.consoleToken },
    });
    const data = await response.json();
    return { ...data, status: response.status };
  };
  bridge.setMode('reserved2');
  const config = path.join(bridge.temp, 'config.json');
  return { bridge, request, config, disk: () => JSON.parse(fs.readFileSync(config, 'utf8')) };
}

const group = 'group:456';

async function deliveredToolPrompt(context, text, tools) {
  const bridge = await bridgeHarness({
    config: { socialV2: { voice: { enabled: true }, tools } },
    globals: { countMemeWiki: () => 0, memePrefetchText: () => '' },
  });
  context.after(() => bridge.close());
  bridge.setMode('reserved2');
  bridge.appendSocialV2Message(group, '群友', text, text, false, false, '123', [], 123, [], false, 'self');
  await bridge.deliverPromptNow(group, '', { wakeReason: 'catchup@seq1' });
  const prompt = bridge.calls.prompts.at(-1).content[0].text;
  assert.ok(prompt.includes(text), '投递内容应包含触发消息');
  return { prompt, fallback: bridge.calls.prompts.at(-1).fallback ?? null };
}

test('R24 群聊请求发语音时，工具默认关闭仍可用语音标记', async context => {
  const { prompt } = await deliveredToolPrompt(context, '发语音说句话', {});
  assert.doesNotMatch(prompt, /qq_(?:send_voice|list_voices|voice_\w+|sing_song)\b/);
  assert.match(prompt, /\[voice:/);
});

test('R28 群聊想听唱歌且语音工具默认关闭时，只推荐标记', async context => {
  const { prompt } = await deliveredToolPrompt(context, '你唱一首歌', {});
  assert.deepEqual(prompt.match(/qq_(?:sing_song|send_voice|voice_profiles|voice_switch)\b/g) ?? [], []);
  assert.match(prompt, /\[sing:/);
});

for (const [flag, name] of [['waitMessages', 'qq_wait_for_messages'], ['videoClip', 'qq_video_clip']]) {
  test('R29 最终唤醒提示遵守工具开关 ' + flag, async context => {
    const text = '截取前10秒';
    const { prompt: enabled } = await deliveredToolPrompt(context, text, { [flag]: true });
    assert.ok(enabled.includes(name), '开启时应给出 ' + name);
    const { prompt: disabled } = await deliveredToolPrompt(context, text, { [flag]: false });
      assert.equal(disabled.includes(name), false, '关闭后仍提示 ' + name);
  });
}
const configRoute = 'socialV2/config';
const activityRoute = 'socialV2/activity';

test('01 / 08 修改单个间隔不改变其余配置，零值通过配置文件和运行时', async context => {
  const { bridge, request, disk } = await fixture(context, { config: { socialV2: {
    tools: { sendVoice: false, generateImage: false }, agentPreset: 'qq-chat-v2', slangLevel: 31,
    wake: { sleepMinMs: 0 }, send: { maxMessageChars: 359 },
  } } });
  const send = { burstIntervalMinMs: 0, burstIntervalMaxMs: 0, gapBaseMs: 0, gapPerCharMs: 0, longGapProbability: 0 };
  assert.equal((await request(configRoute, { send })).ok, true);
  for (const settings of [disk().socialV2, bridge.cfg.socialV2, (await request(configRoute)).config]) {
    assert.equal(settings.tools.sendVoice, false);
    assert.equal(settings.tools.generateImage, false);
    assert.equal(settings.agentPreset, 'qq-chat-v2');
    assert.equal(settings.slangLevel, 31);
    assert.equal(settings.wake.sleepMinMs, 0);
    assert.equal(settings.send.maxMessageChars, 359);
    for (const name of Object.keys(send)) assert.equal(settings.send[name], 0);
    for (const mode of ['auto', 'fixed', 'byLength']) {
      assert.deepEqual([...bridge.computeGapsV2(['你好', '晚安'], mode, 0, null, settings.send)], [0]);
    }
  }
});

test('02 暂停和恢复写盘失败均报告即时状态，重试后重启读取正确', async context => {
  const { bridge, request, config, disk } = await fixture(context, { config: { socialV2: { paused: false } } });
  for (const paused of [true, false]) {
    const original = fs.readFileSync(config);
    fs.writeFileSync(config, '{');
    const failed = await request(activityRoute, { paused });
    assert.equal(failed.status, 500);
    assert.equal(failed.ok, false);
    assert.equal(failed.persisted, false);
    assert.equal(bridge.socialV2.paused, paused);
    assert.equal((await request(activityRoute)).persisted, false);
    fs.writeFileSync(config, original);
    const retried = await request(activityRoute, { paused });
    assert.equal(retried.persisted, true);
    assert.equal(disk().socialV2.paused, paused);
    const mirror = fs.readFileSync(path.join(bridge.temp, 'state/social-v2.json'), 'utf8');
    const restarted = await bridgeHarness({ config: disk(), files: { 'state/social-v2.json': JSON.parse(mirror) } });
    try { assert.equal(restarted.socialV2.paused, paused); } finally { await restarted.close(); }
  }
});

test('03 重复保存保留截止时间，有限和无限互切分别取消和重建定时器', async context => {
  const wake = { sleepMinMs: 0, recommendedSleepMinMs: 600000, recommendedSleepMaxMs: 600000, recommendedDefaultInfinite: false };
  const { bridge, request } = await fixture(context, { config: { socialV2: { wake, proactive: { enabled: false } } } });
  const state = bridge.getSocialV2State(group);
  state.bootstrapSent = true;
  state.wakeConfig = bridge.defaultWakeConfigV2();
  const manual = bridge.getSocialV2State('private:123');
  manual.wakeConfig = { ...bridge.defaultWakeConfigV2(), confirmedBy: 'admin' };
  const manualSettings = manual.wakeConfig;
  const deadline = new Date(Date.now() + 120000).toISOString();
  state.wakeConfig.sleepUntil = deadline;
  bridge.setupSleepTimerV2(group);
  const timer = state.sleepTimer;
  assert.ok(timer);
  for (const change of [{ send: { maxMessageChars: 357 } }, { wake: { ...wake, sleepMinMs: '0' } }, { wake: { recommendedProbability: 0.25 } }]) {
    assert.equal((await request(configRoute, change)).ok, true);
    assert.equal(state.wakeConfig.sleepUntil, deadline);
    assert.equal(state.sleepTimer, timer);
  }
  const short = { recommendedSleepMinMs: 350, recommendedSleepMaxMs: 350 };
  await request(configRoute, { wake: short });
  assert.notEqual(state.sleepTimer, timer);
  await request(configRoute, { wake: { recommendedDefaultInfinite: true } });
  assert.equal(state.sleepTimer, null);
  assert.equal(state.wakeConfig.sleepUntil, null);
  await sleep(550);
  assert.equal(bridge.calls.prompts.length, 0);
  await request(configRoute, { wake: { recommendedDefaultInfinite: false } });
  assert.ok(state.sleepTimer);
  for (let attempt = 0; attempt < 80 && !bridge.calls.prompts.length; attempt++) await sleep(25);
  assert.equal(bridge.calls.prompts.length, 1);
  assert.equal(manual.wakeConfig, manualSettings);
});

test('05 一代私聊首次、活跃和试探各投递一次，活跃群聊等待批量处理', async context => {
  const { bridge } = await fixture(context, { config: { ackMessage: '', sendDelayMs: 0, social: {
    activeReplyDelayMinMs: 0, activeReplyDelayMaxMs: 0, triggerProbability: 0,
  } } });
  bridge.setMode('reserved');
  const incoming = (id, kind) => bridge.handleIncoming(kind, kind === 'private' ? '123' : '456', {
    self_id: 10002, user_id: 123, message_id: id, sender: { nickname: '测试' },
    message: [{ type: 'text', data: { text: `第${id}条消息` } }],
  }, bridge.cfg);
  for (const id of [1, 2, 3]) {
    if (id === 3) bridge.socialState('private:123').phase = 'probing';
    await incoming(id, 'private');
    for (let attempt = 0; attempt < 50 && bridge.calls.prompts.length < id; attempt++) await sleep(20);
    assert.equal(bridge.calls.prompts.length, id);
  }
  bridge.socialState(group).phase = 'active';
  await incoming(4, 'group');
  await sleep(50);
  assert.equal(bridge.calls.prompts.length, 3);
});

test('07 改名时先校验正文，失败能原地重试，当前启用人格跟随', async context => {
  const { request, bridge } = await fixture(context, { files: {
    'roles/原名.md': '原有正文', 'state/current-role.json': { role: '原名', mode: 'active' },
  } });
  const rename = content => request('roles/rename', { from: '原名', to: '改名', content });
  const original = path.join(bridge.temp, 'roles/原名.md');
  const renamed = path.join(bridge.temp, 'roles/改名.md');
  assert.equal((await rename('  ')).status, 400);
  assert.equal(fs.existsSync(renamed), false);
  assert.equal(fs.readFileSync(original, 'utf8').trim(), '原有正文');
  assert.equal((await rename('已修改')).currentFollowed, true);
  assert.equal(fs.existsSync(original), false);
  assert.equal(fs.readFileSync(renamed, 'utf8').trim(), '已修改');
  assert.equal(JSON.parse(fs.readFileSync(path.join(bridge.temp, 'state/current-role.json'))).role, '改名');
});

test('09 重置写盘失败不清空会话，恢复配置后重试成功', async context => {
  const timer = {};
  let cancelled = false;
  const { bridge, config, request, disk } = await fixture(context, {
    config: { socialV2: { paused: true } },
    globals: { clearTimeout(handle) {
      if (handle === timer) cancelled = true;
      else clearTimeout(handle);
    } },
  });
  for (const key of [group, 'private:123', 'group:789']) bridge.getSocialV2State(key);
  const sid = await startFixtureQqTurn(bridge, group);
  assert.ok(bridge.replyOrigins.current(sid));
  bridge.pending.set(group, { timer, kind: 'fixture' });
  const original = fs.readFileSync(config);
  fs.writeFileSync(config, '{');
  assert.equal((await request('socialV2/reset', {})).ok, false);
  assert.equal(bridge.socialV2.conversations.size, 3);
  assert.equal(bridge.socialV2.paused, true);
  assert.ok(bridge.pending.has(group));
  assert.equal(cancelled, false);
  assert.ok(bridge.replyOrigins.current(sid));
  fs.writeFileSync(config, original);
  assert.equal((await request('socialV2/reset', {})).ok, true);
  assert.equal(bridge.pending.has(group), false);
  assert.equal(bridge.replyOrigins.current(sid), null);
  assert.equal(bridge.state.sessions[group], undefined);
  assert.equal(cancelled, true);
  assert.equal(bridge.socialV2.conversations.size, 0);
  assert.equal(disk().socialV2.paused, false);
});

test('12 抖音作品页省略类型走视频下载，保存成功不投递', async context => {
  const url = 'https://www.douyin.com/video/900000000000000001';
  const downloads = [];
  const { bridge, request } = await fixture(context, { globals: {
    validateFetchUrl: async target => ({ url: new URL(target) }),
    downloadDouyinVideo: async target => {
      downloads.push(target);
      return { ok: true, buffer: Buffer.alloc(400 * 1024), sourceUrl: target };
    },
    safeFetchRawBuffer: async () => { throw new Error('不应下载为图片'); },
  } });
  const result = await request('media/save', { url, key: group, token: bridge.getSocialV2State(group).agentToken });
  assert.equal(result.saved, true, JSON.stringify(result));
  assert.equal(result.sent, false);
  assert.equal(result.kind, 'video');
  assert.deepEqual(downloads, [url]);
  assert.equal(bridge.calls.sent.length, 0);
});

test('15 原唱和参考音高均调用指定解释器，探测失败不影响唱转', async () => {
  const calls = [];
  const execute = async (python, args) => {
    calls.push([python, ...args]);
    return { code: 0, tail: ['探测', '{"ok":true,"medianHz":221}'] };
  };
  for (const file of ['原唱.wav', '参考.wav']) {
    assert.equal(await medianF0(file, 'fixture', 'svc-python', execute), 221);
    assert.deepEqual(calls.at(-1), ['svc-python', path.join('fixture', 'scripts', 'f0-median.py'), file]);
  }
  assert.equal(await medianF0('无声.wav', 'fixture', 'svc-python', async () => ({ tail: [] })), 0);
});

async function markerFixture(context) {
  const bridge = await bridgeHarness({ config: { socialV2: { voice: { enabled: true } } } });
  context.after(() => bridge.close());
  const events = [];
  const send = bridge.captureMarkerDeliveries(events);
  return {
    events,
    send: text => send('group', 456, text),
    messages: () => bridge.calls.http.filter(call => call.url.endsWith('/send_group_msg')).map(call => call.body.message),
  };
}

test('有正文的混合标记分别提交正文、语音、唱歌和表情', async context => {
  const { send, events, messages } = await markerFixture(context);
  await send('晚安[sticker:笑][voice:晚安][sing:晴天]');
  assert.deepEqual(events.slice().sort(), ['sing:晴天', 'sticker:笑', 'voice:晚安']);
  assert.deepEqual(messages().map(parts => parts[0]?.data.text), ['晚安']);
});

for (const [text, expected] of [
  ['[voice:好呀][sing:晴天]', ['voice:好呀', 'sing:晴天']],
  ['[sticker:笑][voice:晚安][sing:晴天]', ['sticker:笑', 'voice:晚安', 'sing:晴天']],
]) {
  test('混合标记无正文时每种媒体各交付一次 ' + text, async context => {
    const { send, events, messages } = await markerFixture(context);
    await send(text);
    assert.deepEqual(events.slice().sort(), expected.slice().sort());
    assert.deepEqual(messages(), []);
  });
}

for (const text of ['[voice:]', '[voice:ja]']) {
  test('空语音标记不提交空消息 ' + text, async context => {
    const { send, events, messages } = await markerFixture(context);
    await send(text).catch(error => assert.match(error.message, /空|无有效|没有可发送/));
    assert.deepEqual(events, []);
    assert.deepEqual(messages(), []);
  });
}

test('14 模拟 QQ 收到超长和超额语音的完整正文，仅合成两条有效语音', async context => {
  const { bridge } = await fixture(context, { config: { socialV2: { voice: { enabled: true } } } });
  const longText = '甲'.repeat(201);
  const send = text => bridge.sendMessagesV2(group, [text], [], null);
  await send(`测试[voice:${longText}]`);
  await send('正文[voice:一][voice:二][voice:三]');
  await send('尾声[voice:sweet:ja]');
  const messages = bridge.calls.http.filter(call => call.url.endsWith('/send_group_msg'));
  assert.deepEqual(messages.map(call => call.body.message[0].data.text), ['测试' + longText, '正文三', '尾声']);
  assert.deepEqual(bridge.voiceOutboxEvents.filter(event => event.ev === 'synthesize').map(event => event.text), ['一', '二']);
});

test('18 / 19 两份未归属快照可按完整键查看，已登记模型没有缺价提示', async context => {
  const { bridge, request } = await fixture(context);
  for (const count of [1, 2]) {
    await bridge.handleSessionSnapshot('session-unique-' + count, {
      projections: { asOfSeq: 10, values: { tokenUsage: { uncachedInputTokens: count * 1000, outputTokens: 1 } } }, records: [],
    });
  }
  const summary = await request('tokens/summary');
  assert.equal(summary.nowTier.estimated, false);
  assert.ok(summary.priceTable.models[summary.nowTier.model]);
  assert.equal(summary.conversations.length, 2);
  for (const row of summary.conversations) {
    assert.match(row.key, /^未归属:session-unique-[12]$/);
    const detail = await request('tokens/turns?key=' + encodeURIComponent(row.key));
    assert.equal(detail.status, 200);
    assert.equal(detail.buckets.cacheMiss, Number(row.key.at(-1)) * 1000);
  }
});

test('20 / 21 临时 SQLite 只改别名保留用法和出处，删除后重新读取第一页', async context => {
  const { bridge, request } = await fixture(context);
  const originalPath = process.env.QQB_MEMEWIKI_DB;
  const file = path.join(bridge.temp, 'memes.db');
  fs.writeFileSync(file, '');
  process.env.QQB_MEMEWIKI_DB = file;
  try {
    for (let index = 0; index < 51; index++) {
      const result = await request('memewiki', { title: '梗' + String(index).padStart(2, '0'), aliases: '原名', summary: '摘要', usage: '用法', origin: '出处' });
      assert.equal(result.ok, true, result.error);
    }
    const edit = title => request('memewiki', { title, aliases: '别名', action: 'update', overwrite: true });
    assert.equal((await edit('梗00')).ok, true);
    const entry = findMemeWiki('梗00');
    assert.deepEqual([entry.aliases, entry.usage, entry.origin, entry.summary], ['别名', '用法', '出处', '摘要']);
    const last = await request('memewiki?offset=50&limit=50');
    assert.equal(last.items.length, 1);
    const title = last.items[0].title;
    assert.equal((await request('memewiki', { action: 'delete', title })).ok, true);
    assert.equal((await edit(title)).ok, false);
    const first = await request('memewiki?offset=0&limit=50');
    assert.equal(first.total, 50);
    assert.equal(first.items.length, 50);
  } finally {
    closeRevisionDb();
    if (originalPath === undefined) delete process.env.QQB_MEMEWIKI_DB;
    else process.env.QQB_MEMEWIKI_DB = originalPath;
  }
});


