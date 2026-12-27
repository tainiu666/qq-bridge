// 语音动作路由定向单测：只用 Node 内置模块 + 注入假依赖，不触碰真实音频/服务/网络。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConsoleRouter } from '../src/console/router.js';
import { registerVoiceActionRoutes } from '../src/console/voice-actions.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NUL = String.fromCharCode(0);
const VOICE_DIR = path.join(ROOT, 'fake-voices');

class FakeVoiceRateLimitError extends Error {}

function makeHarness(overrides = {}) {
  const calls = {};
  const state = {
    cfg: {
      allow: { groups: ['123', '789'], private: ['456'] },
      snowluma: { httpUrl: 'http://bridge.test', accessToken: 'secret-token' }
    },
    currentMode: 'reserved2',
    voice: {
      enabled: true,
      dir: VOICE_DIR,
      maxBytes: 2048,
      maxSeconds: 30,
      ffmpegPath: 'ffmpeg-fake',
      defaultVolume: 1,
      loudness: 0,
      maxPerMinute: 3,
      maxPerHour: 10,
      maxPerDayGroup: 20,
      maxPerDayPrivate: 10,
      listen: { enabled: true }
    },
    socialV2: { conversations: new Map() },
    voiceListenActive: 0,
    voiceListenLimits: new Map(),
    voiceOutbox: { size: () => 2, isBusy: () => true, stats: { delivered: 5, failed: 1 } },
    singOutbox: { snapshot: () => ({ pending: 1, finished: 4 }) },
    emotionReplay: { reply: (...args) => { (calls.emotionReplayReply ||= []).push(args); } }
  };
  Object.assign(state, overrides.state ?? {});

  const defaultFns = {
    voiceCfg: () => state.voice,
    v2SessionInterjectionError: () => '',
    parseTargetKey: key => {
      const m = /^(group|private):(\d+)$/.exec(String(key));
      return m ? { kind: m[1], id: m[2] } : null;
    },
    modeAllowed: () => true,
    resolveVoicePathForOperator: input => ({
      path: path.join(state.voice.dir, path.basename(String(input || 'x.wav'))),
      via: 'library'
    }),
    resolveAudioProcessing: opts => ({ ...opts }),
    inspectAudio: async () => ({ ok: true, size: 111, duration: 1.5, codec: 'wav', warnings: ['probe-warning'] }),
    describeAudio: probe => probe.codec + ' ' + probe.duration + 's',
    voiceBudgetCheck: () => ok => { (calls.finishBudget ||= []).push([ok]); },
    sendVoiceV2: async () => ({
      messageId: 9001, detail: '1.5s wav', audioMode: 'original', audioProcessing: 'none',
      volume: 1, loudness: 0, file: path.join(state.voice.dir, 'out.wav'), warnings: []
    }),
    sendVoiceForV2: async () => ({
      messageId: 9002, file: path.join(state.voice.dir, 'out.wav'), detail: 'wav 1.5s',
      audioProcessing: 'none', verification: { confirmed: true }, readback: '回读文本',
      warnings: ['orig-warn'], volume: 1, loudness: 0
    }),
    verifyVoiceMessageSent: async () => ({ confirmed: true }),
    reportUnconfirmedSend: sendJson => { sendJson({ ok: false, error: '投递结果未确认', status: 'unconfirmed' }, 500); },
    appendActivity: () => {},
    log: () => {},
    agentTokenOk: (key, token) => Boolean(token) && token !== 'bad-token',
    v2ToolEnabled: () => true,
    v2SessionAllowed: () => true,
    shouldBlockSilentReply: () => false,
    normalizeConvKeyInput: key => String(key).trim(),
    resolveReplyAudienceV2: (key, extra) => ({
      key, targetSeq: extra.targetSeq, atUserId: extra.atUserId,
      replyToMessageId: extra.replyToMessageId, resolved: true
    }),
    synthesizeVoiceForV2: async () => ({ rel: 'tts/1.wav', moodBias: 0.25, degraded: null, cached: false }),
    resolveVoicePathForV2: ref => ({ path: path.join(state.voice.dir, String(ref)) }),
    listAudioFiles: () => [path.join(state.voice.dir, 'a.wav'), path.join(state.voice.dir, 'sub', 'b.mp3')],
    canonicalV2Key: key => String(key ?? '').trim(),
    unifiedAgentToken: (req, body) => ({ token: String(body?.token ?? req.headers['x-agent-token'] ?? '').trim() }),
    onebotHttpAction: async () => ({
      data: { message: [{ type: 'record', data: { file: 'x.amr', url: 'http://fake/voice.amr' } }] }
    }),
    validateFetchUrl: async () => {},
    listenRecord: async () => ({ ok: true, text: '听写结果' }),
    renderVoiceLine: res => '> ' + res.text,
    searchIndex: () => ({ ok: true, hits: [{ id: 'h1' }] }),
    getTracks: async () => ({
      tracks: [{ id: 1, isAudio: true }, { id: 2, isAudio: false }, { id: 3, isAudio: true }]
    }),
    learnStyle: async (root, opts) => ({ id: 'style-1', root, opts }),
    listStyles: () => ({ ok: true, styles: [{ id: 's1' }] }),
    voiceProfileGuard: (req, bodyKey) => ({
      key: String(bodyKey ?? '').trim(),
      agentCall: Boolean(req.headers['x-agent-token'])
    }),
    voiceTaskIdentity: key => ({ owner: 'owner:' + key, generation: 7 }),
    singSong: async (root, opts) => ({ ok: true, file: 'song.wav', source: opts.source }),
    songReviewWarning: () => '',
    deliverSongV2: async (key, info, assertAllowed) => {
      assertAllowed();
      return { sent: [{ messageId: 1 }], landed: 1, unconfirmed: 0, cancelled: false };
    },
    songTaskAllowed: () => true,
    fetch: async () => ({
      ok: true,
      json: async () => ({ status: 'ok', retcode: 0, data: { text: '回读文本' } })
    })
  };
  const allFns = { ...defaultFns, ...(overrides.fns ?? {}) };
  const raw = {
    VoiceRateLimitError: FakeVoiceRateLimitError,
    AbortSignal,
    path,
    ROOT,
    MEDIA_FETCH_ALLOW_PORTS: [80, 443, 8080, 8443],
    fs: { readFileSync: () => { throw new Error('ENOENT'); } },
    ...(overrides.raw ?? {})
  };
  const deps = { ...raw };
  for (const [name, impl] of Object.entries(allFns)) {
    deps[name] = (...args) => {
      (calls[name] ||= []).push(args);
      return impl(...args);
    };
  }
  Object.defineProperties(deps, {
    cfg: { enumerable: true, get: () => state.cfg },
    currentMode: { enumerable: true, get: () => state.currentMode },
    socialV2: { enumerable: true, get: () => state.socialV2 },
    voiceListenActive: {
      enumerable: true,
      get: () => state.voiceListenActive,
      set: value => { state.voiceListenActive = value; }
    },
    voiceListenLimits: { enumerable: true, get: () => state.voiceListenLimits },
    voiceOutbox: { enumerable: true, get: () => state.voiceOutbox },
    singOutbox: { enumerable: true, get: () => state.singOutbox },
    emotionReplay: { enumerable: true, get: () => state.emotionReplay }
  });

  const router = createConsoleRouter();
  registerVoiceActionRoutes(router.on, deps);

  const h = {
    router, deps, state, calls,
    dispatch: opts => dispatch(h, opts)
  };
  return h;
}

function createContext({ method = 'GET', url = '/', headers = {}, body } = {}) {
  const parsed = new URL(url, 'http://127.0.0.1:3100');
  const req = { method, headers: { ...headers }, url: parsed.pathname + parsed.search };
  const res = { statusCode: 200, sent: false, json: undefined };
  let readBodyCalls = 0;
  const readBody = async () => {
    readBodyCalls += 1;
    return typeof body === 'function' ? await body() : (body ?? {});
  };
  const sendJson = (obj, status = 200) => {
    res.statusCode = status;
    res.sent = true;
    res.json = obj === undefined ? undefined : JSON.parse(JSON.stringify(obj));
  };
  return {
    context: { req, res, url: parsed, readBody, sendJson },
    res,
    getReadBodyCalls: () => readBodyCalls
  };
}

async function dispatch(h, opts = {}) {
  const { context, res, getReadBodyCalls } = createContext(opts);
  let matched = false;
  let error = null;
  try {
    matched = await h.router.dispatch(context);
  } catch (e) {
    error = e;
  }
  return {
    matched, error, status: res.statusCode, json: res.json, sent: res.sent,
    readBodyCalls: getReadBodyCalls()
  };
}

function callCount(h, name) {
  return (h.calls[name] ?? []).length;
}

// ── 路由表 ────────────────────────────────────────────────────────────────

test('路由表：12 条路由（含别名）注册且按方法精确匹配', async () => {
  const h = makeHarness();
  const cases = [
    ['POST', '/api/voice/send', { body: { target: 'group:123', file: 'a.wav', dryRun: true } }],
    ['POST', '/api/send/voice', { body: { target: 'group:123', file: 'a.wav', dryRun: true } }],
    ['POST', '/api/socialV2/send-voice', { body: { key: 'group:123', token: 'good-token', voice: 'a.wav', dryRun: true } }],
    ['GET', '/api/socialV2/voices', { url: '/api/socialV2/voices?probe=0' }],
    ['GET', '/api/voice/list', { url: '/api/voice/list?probe=0' }],
    ['POST', '/api/voice/listen', { body: { key: 'group:123', token: 'good-token', url: 'https://example.test/a.amr' } }],
    ['POST', '/api/asmr/search', { body: { q: 'x' } }],
    ['POST', '/api/asmr/tracks', { body: { workId: 1 } }],
    ['POST', '/api/asmr/learn', { body: { workId: 1 } }],
    ['GET', '/api/asmr/styles', { url: '/api/asmr/styles?lang=ja' }],
    ['GET', '/api/voice/stats', { url: '/api/voice/stats' }],
    ['POST', '/api/socialV2/sing', { body: { key: 'group:123', source: 's', send: false } }]
  ];
  for (const [method, pathname, opts] of cases) {
    const r = await h.dispatch({ method, url: opts.url ?? pathname, headers: {}, body: opts.body });
    assert.equal(r.error, null, method + ' ' + pathname + ' 不应抛错');
    assert.equal(r.matched, true, method + ' ' + pathname + ' 应命中');
    assert.equal(r.sent, true, method + ' ' + pathname + ' 应回包');
    assert.equal(r.status, 200, method + ' ' + pathname + ' 应 200');
  }
  const wrongMethod = await h.dispatch({ method: 'GET', url: '/api/voice/send' });
  assert.equal(wrongMethod.matched, false);
  assert.equal(wrongMethod.sent, false);
  assert.equal(wrongMethod.readBodyCalls, 0);
  assert.equal((await h.dispatch({ method: 'POST', url: '/api/asmr/styles' })).matched, false);
  assert.equal((await h.dispatch({ method: 'GET', url: '/api/socialV2/sing' })).matched, false);
  assert.equal((await h.dispatch({ method: 'GET', url: '/api/voice/unknown' })).matched, false);
  // 别名复用同一处理器：两个别名都发一次，两者都产生发送调用
  const before = callCount(h, 'sendVoiceV2');
  const aliasA = await h.dispatch({ method: 'POST', url: '/api/voice/send', body: { target: 'group:123', file: 'a.wav' } });
  const aliasB = await h.dispatch({ method: 'POST', url: '/api/send/voice', body: { target: 'group:123', file: 'a.wav' } });
  assert.equal(aliasA.status, 200);
  assert.equal(aliasB.status, 200);
  assert.equal(callCount(h, 'sendVoiceV2'), before + 2);
});

// ── 操作者发送 ────────────────────────────────────────────────────────────

test('操作者发送：成功路径、音频参数、预算释放与回执三态', async () => {
  const h = makeHarness();
  const resolvedPath = path.join(VOICE_DIR, 'a.wav');
  const r = await h.dispatch({
    method: 'POST', url: '/api/voice/send',
    body: { target: 'group:123', file: 'a.wav', volume: 0.5, normalize: true, loudness: -3 }
  });
  assert.equal(r.error, null);
  assert.equal(r.matched, true);
  assert.equal(r.status, 200);
  assert.equal(r.readBodyCalls, 1);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.dryRun, undefined);
  assert.equal(r.json.key, 'group:123');
  assert.equal(r.json.file, resolvedPath);
  assert.equal(r.json.via, 'library');
  assert.equal(r.json.bytes, 111);
  assert.equal(r.json.duration, 1.5);
  assert.equal(r.json.codec, 'wav');
  assert.equal(r.json.detail, 'wav 1.5s');
  assert.deepEqual(r.json.warnings, ['probe-warning']);
  assert.deepEqual(r.json.limits, { maxSeconds: 30, maxBytes: 2048, maxPerMinute: 3, maxPerHour: 10 });
  assert.equal(r.json.messageId, 9001);
  assert.equal(r.json.verified, true);
  assert.equal(r.json.verifyAttempted, true);
  assert.equal(r.json.verifyFailed, false);
  assert.equal(r.json.readback, null);
  assert.equal(r.json.audioProcessing, 'none');
  assert.equal(r.json.volume, 1);
  assert.equal(r.json.loudness, 0);

  assert.deepEqual(h.calls.parseTargetKey, [['group:123']]);
  assert.deepEqual(h.calls.modeAllowed, [['group:123', 'group', 123, h.state.cfg, 'reserved2']]);
  assert.deepEqual(h.calls.resolveVoicePathForOperator, [['a.wav']]);
  assert.deepEqual(h.calls.resolveAudioProcessing, [[{ volume: 0.5, normalize: true, loudness: -3 }]]);
  assert.deepEqual(h.calls.inspectAudio, [[resolvedPath, { maxBytes: 2048, maxSeconds: 30, ffmpegPath: 'ffmpeg-fake' }]]);
  assert.deepEqual(h.calls.voiceBudgetCheck, [['operator:cli', h.state.voice]]);
  assert.deepEqual(h.calls.finishBudget, [[true], [undefined]]);
  assert.deepEqual(h.calls.sendVoiceV2, [[
    'group:123', resolvedPath,
    { guard: false, audit: true, audio: { volume: 0.5, normalize: true, loudness: -3 } }
  ]]);
  assert.deepEqual(h.calls.verifyVoiceMessageSent, [[9001]]);
  assert.equal(callCount(h, 'appendActivity'), 1);
  assert.equal(h.calls.appendActivity[0][0], 'group:123 [voice] (操作者) 发送语音 a.wav (1.5s wav)');
  assert.equal(callCount(h, 'log'), 1);
  assert.match(h.calls.log[0][0], /\[voice\] \(操作者\) group:123 已发送语音 a\.wav/);
  assert.equal(callCount(h, 'emotionReplayReply'), 0);

  // 别名 /api/send/voice（无 agent token）走操作者通道，并检查默认音频参数
  const r2 = await h.dispatch({ method: 'POST', url: '/api/send/voice', body: { key: 'private:456', path: 'b.wav' } });
  assert.equal(r2.status, 200);
  assert.equal(callCount(h, 'sendVoiceV2'), 2);
  assert.equal(h.calls.sendVoiceV2[1][0], 'private:456');
  assert.equal(h.calls.sendVoiceV2[1][1], path.join(VOICE_DIR, 'b.wav'));
  assert.deepEqual(h.calls.resolveAudioProcessing[1], [{ volume: 1, normalize: false, loudness: 0 }]);
  assert.deepEqual(h.calls.sendVoiceV2[1][2], { guard: false, audit: true, audio: { volume: 1, normalize: false, loudness: 0 } });
  assert.equal(r2.json.verified, true);
});

test('操作者发送：操作者通道不受 AI 语音开关影响，回执三态与转写回读', async () => {
  const h = makeHarness();
  // voice.enabled=false 只关 AI 通道，操作者手动试发仍可用
  h.state.voice.enabled = false;
  const ok = await h.dispatch({ method: 'POST', url: '/api/voice/send', body: { target: 'group:123', file: 'a.wav' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.ok, true);
  h.state.voice.enabled = true;

  // verify:false 不回读，三态均为 false
  const h2 = makeHarness();
  const r = await h2.dispatch({ method: 'POST', url: '/api/voice/send', body: { target: 'group:123', file: 'a.wav', verify: false } });
  assert.equal(r.json.verified, false);
  assert.equal(r.json.verifyAttempted, false);
  assert.equal(r.json.verifyFailed, false);
  assert.equal(callCount(h2, 'verifyVoiceMessageSent'), 0);

  // 回读失败：verified=false / verifyAttempted=true / verifyFailed=true
  const h3 = makeHarness({ fns: { verifyVoiceMessageSent: async () => ({ confirmed: false }) } });
  const r3 = await h3.dispatch({ method: 'POST', url: '/api/voice/send', body: { target: 'group:123', file: 'a.wav' } });
  assert.equal(r3.json.verified, false);
  assert.equal(r3.json.verifyAttempted, true);
  assert.equal(r3.json.verifyFailed, true);

  // readback=true：校验 URL / 鉴权头 / body / timeout signal
  const h4 = makeHarness();
  const r4 = await h4.dispatch({ method: 'POST', url: '/api/voice/send', body: { target: 'group:123', file: 'a.wav', readback: true } });
  assert.equal(r4.status, 200);
  assert.equal(r4.json.readback, '回读文本');
  assert.equal(callCount(h4, 'fetch'), 1);
  const [fetchUrl, fetchOpts] = h4.calls.fetch[0];
  assert.equal(fetchUrl, 'http://bridge.test/fetch_ptt_text');
  assert.equal(fetchOpts.method, 'POST');
  assert.deepEqual(fetchOpts.headers, { 'content-type': 'application/json', authorization: 'Bearer secret-token' });
  assert.deepEqual(JSON.parse(fetchOpts.body), { message_id: '9001' });
  assert.ok(fetchOpts.signal instanceof AbortSignal);

  // 回读请求抛错：被捕获、响应仍 ok、readback 为 null、记日志
  const h5 = makeHarness({ fns: { fetch: async () => { throw new Error('net down'); } } });
  const r5 = await h5.dispatch({ method: 'POST', url: '/api/voice/send', body: { target: 'group:123', file: 'a.wav', readback: true } });
  assert.equal(r5.status, 200);
  assert.equal(r5.json.readback, null);
  assert.ok(h5.calls.log.some(call => String(call[0]).includes('转写回读失败：net down')));

  // 回读响应非 ok：不抛错，readback 为 null
  const h6 = makeHarness({ fns: { fetch: async () => ({ ok: false, json: async () => ({ status: 'failed' }) }) } });
  const r6 = await h6.dispatch({ method: 'POST', url: '/api/voice/send', body: { target: 'group:123', file: 'a.wav', readback: true } });
  assert.equal(r6.json.readback, null);
  assert.ok(r6.json.ok);

  // messageId 为空时不做 readback 请求
  const h7 = makeHarness({ fns: { sendVoiceV2: async () => ({ messageId: null, detail: 'd', audioMode: 'original', audioProcessing: 'none', volume: 1, loudness: 0 }) } });
  const r7 = await h7.dispatch({ method: 'POST', url: '/api/voice/send', body: { target: 'group:123', file: 'a.wav', readback: true } });
  assert.equal(r7.json.readback, null);
  assert.equal(callCount(h7, 'fetch'), 0);
});

test('操作者发送：校验分支与错误状态码', async () => {
  // /api/send/voice 带 agent token：拒绝走操作者通道
  const h1 = makeHarness();
  let r = await h1.dispatch({ method: 'POST', url: '/api/send/voice', headers: { 'x-agent-token': 'anything' }, body: { target: 'group:123', file: 'a.wav' } });
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'AI 请改用 /api/socialV2/send-voice（带 key + token）');
  assert.equal(r.readBodyCalls, 1);
  assert.equal(callCount(h1, 'sendVoiceV2'), 0);
  // 同样带 token 但走 /api/voice/send：仍是操作者通道
  r = await h1.dispatch({ method: 'POST', url: '/api/voice/send', headers: { 'x-agent-token': 'anything' }, body: { target: 'group:123', file: 'a.wav' } });
  assert.equal(r.status, 200);
  assert.equal(callCount(h1, 'sendVoiceV2'), 1);

  // 会话内硬拦截
  const h2 = makeHarness({ fns: { v2SessionInterjectionError: () => 'interject-x' } });
  r = await h2.dispatch({ method: 'POST', url: '/api/voice/send', body: { key: 'private:456', target: 'group:123', file: 'a.wav' } });
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'interject-x');
  assert.equal(h2.calls.v2SessionInterjectionError[0][1], 'group:123');
  assert.equal(h2.calls.v2SessionInterjectionError[0][2].file, 'a.wav');
  assert.equal(callCount(h2, 'parseTargetKey'), 0);

  // target 格式错误
  const h3 = makeHarness();
  r = await h3.dispatch({ method: 'POST', url: '/api/voice/send', body: { target: 'nope', file: 'a.wav' } });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'target 格式应为 group:群号 或 private:QQ号');
  assert.equal(callCount(h3, 'modeAllowed'), 0);

  // 白名单：读取动态 cfg，错误文案列出 allow.groups / allow.private
  const h4 = makeHarness({ fns: { modeAllowed: () => false } });
  h4.state.cfg = { allow: { groups: ['123', '789'], private: [] }, snowluma: {} };
  r = await h4.dispatch({ method: 'POST', url: '/api/voice/send', body: { target: 'group:123', file: 'a.wav' } });
  assert.equal(r.status, 403);
  assert.equal(r.json.error, '目标 group:123 不在白名单内（config.json allow.groups / allow.private：群 123, 789；私聊 空）');
  assert.deepEqual(h4.calls.modeAllowed[0], ['group:123', 'group', 123, h4.state.cfg, 'reserved2']);

  // 动态 currentMode 在每次请求时读取
  const h4b = makeHarness();
  h4b.state.currentMode = 'chat';
  await h4b.dispatch({ method: 'POST', url: '/api/voice/send', body: { target: 'group:123', file: 'a.wav' } });
  assert.equal(h4b.calls.modeAllowed[0][4], 'chat');

  // 路径解析失败
  const h5 = makeHarness({ fns: { resolveVoicePathForOperator: () => { throw new Error('bad path'); } } });
  r = await h5.dispatch({ method: 'POST', url: '/api/voice/send', body: { target: 'group:123', file: 'a.wav' } });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'bad path');
  assert.equal(callCount(h5, 'inspectAudio'), 0);

  // 音量参数校验失败
  const h6 = makeHarness({ fns: { resolveAudioProcessing: () => { throw new Error('bad volume'); } } });
  r = await h6.dispatch({ method: 'POST', url: '/api/voice/send', body: { target: 'group:123', file: 'a.wav' } });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'bad volume');
  assert.equal(callCount(h6, 'inspectAudio'), 0);

  // 音频探测失败
  const h7 = makeHarness({ fns: { inspectAudio: async () => ({ ok: false, error: 'too big' }) } });
  r = await h7.dispatch({ method: 'POST', url: '/api/voice/send', body: { target: 'group:123', file: 'a.wav' } });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'too big');
  assert.equal(callCount(h7, 'voiceBudgetCheck'), 0);
  assert.equal(callCount(h7, 'sendVoiceV2'), 0);

  // dryRun：只探测不扣额度/不发送/不校验
  const h8 = makeHarness();
  r = await h8.dispatch({ method: 'POST', url: '/api/voice/send', body: { target: 'group:123', file: 'a.wav', dryRun: true } });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.dryRun, true);
  assert.equal(r.json.key, 'group:123');
  assert.equal(r.json.file, path.join(VOICE_DIR, 'a.wav'));
  assert.equal(r.json.detail, 'wav 1.5s');
  assert.deepEqual(r.json.warnings, ['probe-warning']);
  assert.equal(r.json.messageId, undefined);
  assert.equal(callCount(h8, 'voiceBudgetCheck'), 0);
  assert.equal(callCount(h8, 'sendVoiceV2'), 0);
  assert.equal(callCount(h8, 'verifyVoiceMessageSent'), 0);
  assert.equal(callCount(h8, 'log'), 0);
  assert.equal(callCount(h8, 'appendActivity'), 0);

  // 额度检查抛错：500，不发送、不释放
  const h9 = makeHarness({ fns: { voiceBudgetCheck: () => { throw new Error('quota'); } } });
  r = await h9.dispatch({ method: 'POST', url: '/api/voice/send', body: { target: 'group:123', file: 'a.wav' } });
  assert.equal(r.status, 500);
  assert.equal(r.json.error, 'quota');
  assert.equal(callCount(h9, 'sendVoiceV2'), 0);
  assert.equal(callCount(h9, 'finishBudget'), 0);

  // 限流错误：429，finally 释放额度（无参）
  const h10 = makeHarness({ fns: { sendVoiceV2: async () => { throw new FakeVoiceRateLimitError('rate'); } } });
  r = await h10.dispatch({ method: 'POST', url: '/api/voice/send', body: { target: 'group:123', file: 'a.wav' } });
  assert.equal(r.status, 429);
  assert.equal(r.json.error, 'rate');
  assert.deepEqual(h10.calls.finishBudget, [[undefined]]);

  // 普通发送错误：500，finally 仍释放额度
  const h11 = makeHarness({ fns: { sendVoiceV2: async () => { throw new Error('boom'); } } });
  r = await h11.dispatch({ method: 'POST', url: '/api/voice/send', body: { target: 'group:123', file: 'a.wav' } });
  assert.equal(r.status, 500);
  assert.equal(r.json.error, 'boom');
  assert.deepEqual(h11.calls.finishBudget, [[undefined]]);

  // 回执未确认：交给 reportUnconfirmedSend，finally 仍释放额度
  const h12 = makeHarness({ fns: { sendVoiceV2: async () => { throw Object.assign(new Error('x'), { deliveryStatus: 'unconfirmed' }); } } });
  r = await h12.dispatch({ method: 'POST', url: '/api/voice/send', body: { target: 'group:123', file: 'a.wav' } });
  assert.equal(r.status, 500);
  assert.equal(r.json.error, '投递结果未确认');
  assert.equal(r.json.status, 'unconfirmed');
  assert.equal(callCount(h12, 'reportUnconfirmedSend'), 1);
  assert.deepEqual(h12.calls.finishBudget, [[undefined]]);
});

// ── AI 发送 ──────────────────────────────────────────────────────────────

test('AI 发送：成功路径、参数映射、动态情绪回调与降级告警', async () => {
  const h = makeHarness();
  const audience = { key: 'group:123', targetSeq: 5, atUserId: 456, replyToMessageId: -1, resolved: true };
  const body = {
    key: 'group:123', token: 'good-token', voice: 'a.wav', label: 'hello',
    verify: true, readback: true, volume: 0.8, normalize: true, loudness: -2,
    targetSeq: 5, atUserId: 456, replyToMessageId: -1
  };
  const r = await h.dispatch({ method: 'POST', url: '/api/socialV2/send-voice', body });
  assert.equal(r.error, null);
  assert.equal(r.matched, true);
  assert.equal(r.status, 200);
  assert.equal(r.readBodyCalls, 1);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.key, 'group:123');
  assert.equal(r.json.messageId, 9002);
  assert.equal(r.json.file, 'out.wav');
  assert.equal(r.json.detail, 'wav 1.5s');
  assert.equal(r.json.audioProcessing, 'none');
  assert.equal(r.json.verified, true);
  assert.equal(r.json.readback, '回读文本');
  assert.deepEqual(r.json.warnings, ['orig-warn']);

  assert.equal(h.calls.v2SessionInterjectionError[0][1], 'group:123');
  assert.equal(h.calls.v2SessionInterjectionError[0][2], body);
  assert.equal(h.calls.agentTokenOk[0][0], 'group:123');
  assert.equal(h.calls.agentTokenOk[0][1], 'good-token');
  assert.deepEqual(h.calls.v2ToolEnabled, [['sendVoice']]);
  assert.deepEqual(h.calls.v2SessionAllowed, [['group:123']]);
  assert.deepEqual(h.calls.shouldBlockSilentReply, [['group:123']]);
  assert.deepEqual(h.calls.normalizeConvKeyInput, [['group:123']]);
  assert.deepEqual(h.calls.modeAllowed, [['group:123', 'group', 123, h.state.cfg, 'reserved2']]);
  assert.deepEqual(h.calls.resolveReplyAudienceV2, [[
    'group:123', { targetSeq: 5, atUserId: 456, replyToMessageId: -1 }
  ]]);
  assert.equal(callCount(h, 'synthesizeVoiceForV2'), 0);
  assert.deepEqual(h.calls.resolveVoicePathForV2, [['a.wav']]);
  const beforePosting = h.calls.sendVoiceForV2[0][2].beforePosting;
  assert.equal(typeof beforePosting, 'function');
  assert.doesNotThrow(beforePosting);
  assert.deepEqual(h.calls.sendVoiceForV2, [[
    'group:123', 'a.wav',
    { beforePosting, label: 'hello', verify: true, readback: true, audio: { volume: 0.8, normalize: true, loudness: -2 } }
  ]]);
  assert.deepEqual(h.calls.emotionReplayReply, [['group:123', audience, 'voice', null]]);

  // 动态读取 deps.emotionReplay：注册后替换对象，新对象被调用
  const replaced = [];
  h.state.emotionReplay = { reply: (...args) => replaced.push(args) };
  // 默认参数：label 空、verify undefined、readback false、audio null
  const r2 = await h.dispatch({ method: 'POST', url: '/api/socialV2/send-voice', body: { key: 'group:123', token: 'good-token', voice: 'b.wav' } });
  assert.equal(r2.status, 200);
  const secondGuard = h.calls.sendVoiceForV2[1][2].beforePosting;
  assert.equal(typeof secondGuard, 'function');
  assert.deepEqual(h.calls.sendVoiceForV2[1], [
    'group:123', 'b.wav', { beforePosting: secondGuard, label: '', verify: undefined, readback: false, audio: null }
  ]);
  assert.equal(replaced.length, 1);
  assert.deepEqual(replaced[0], ['group:123', { key: 'group:123', targetSeq: undefined, atUserId: undefined, replyToMessageId: undefined, resolved: true }, 'voice', null]);
  assert.equal(callCount(h, 'emotionReplayReply'), 1);

  // label 截断到 100 字符；audio 只要有 volume/loudness/normalize 任一就传对象
  const r3 = await h.dispatch({ method: 'POST', url: '/api/socialV2/send-voice', body: { key: 'group:123', token: 'good-token', voice: 'c.wav', label: 'x'.repeat(150), loudness: -1 } });
  assert.equal(r3.status, 200);
  assert.equal(h.calls.sendVoiceForV2[2][2].label.length, 100);
  assert.deepEqual(h.calls.sendVoiceForV2[2][2].audio, { volume: undefined, normalize: false, loudness: -1 });

  // 返回中传递 sent.verification/readback/warnings 缺省值
  const h2 = makeHarness({
    fns: {
      sendVoiceForV2: async () => ({
        messageId: 1, file: path.join(VOICE_DIR, 'y.wav'), detail: 'd', audioProcessing: 'none',
        readback: null, warnings: undefined, verification: undefined
      })
    }
  });
  const r4 = await h2.dispatch({ method: 'POST', url: '/api/socialV2/send-voice', body: { key: 'group:123', token: 'good-token', voice: 'a.wav' } });
  assert.equal(r4.status, 200);
  assert.equal(r4.json.verified, false);
  assert.equal(r4.json.readback, null);
  assert.equal('warnings' in r4.json, false);
  assert.equal(r4.json.file, 'y.wav');
});

test('AI 发送：语音开关、模式、令牌、工具、会话、静默、格式与白名单校验', async () => {
  const sendAi = async (fns, stateFn, body = { key: 'group:123', token: 'good-token', voice: 'a.wav' }, headers = {}) => {
    const h = makeHarness({ fns });
    if (stateFn) stateFn(h.state);
    const r = await h.dispatch({ method: 'POST', url: '/api/socialV2/send-voice', headers, body });
    return { h, r };
  };

  // 会话内硬拦截最先执行
  let { h, r } = await sendAi({ v2SessionInterjectionError: () => 'interject-ai' });
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'interject-ai');
  assert.equal(callCount(h, 'voiceCfg'), 0);

  // voice.enabled=false：AI 通道关闭（且先于 key 校验）
  ({ h, r } = await sendAi({}, s => { s.voice.enabled = false; }));
  assert.equal(r.status, 403);
  assert.equal(r.json.error, '语音功能已关闭');
  ({ h, r } = await sendAi({}, s => { s.voice.enabled = false; }, { token: 'good-token', voice: 'a.wav' }));
  assert.equal(r.status, 403);
  assert.equal(r.json.error, '语音功能已关闭');

  // key 为空
  ({ h, r } = await sendAi({}, null, { token: 'good-token', voice: 'a.wav' }));
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'key 不能为空（格式 group:群号 或 private:QQ号）');

  // 非 reserved2 模式
  ({ h, r } = await sendAi({}, s => { s.currentMode = 'chat'; }));
  assert.equal(r.status, 403);
  assert.equal(r.json.error, '该接口仅 reserved2 模式可用');

  // 缺少 agent token
  ({ h, r } = await sendAi({}, null, { key: 'group:123', voice: 'a.wav' }));
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'reserved2 模式发送必须携带 agent token');

  // token 可从 x-agent-token 头回退读取
  ({ h, r } = await sendAi({}, null, { key: 'group:123', voice: 'a.wav' }, { 'x-agent-token': 'hdr-token' }));
  assert.equal(r.status, 200);
  assert.deepEqual(h.calls.agentTokenOk[0], ['group:123', 'hdr-token']);

  // token 无效
  ({ h, r } = await sendAi({}, null, { key: 'group:123', token: 'bad-token', voice: 'a.wav' }));
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'agent token 无效');
  assert.deepEqual(h.calls.agentTokenOk[0], ['group:123', 'bad-token']);

  // 工具未启用
  ({ h, r } = await sendAi({ v2ToolEnabled: flag => flag !== 'sendVoice' }));
  assert.equal(r.status, 403);
  assert.equal(r.json.error, '工具未启用：qq_send_voice');
  assert.deepEqual(h.calls.v2ToolEnabled[0], ['sendVoice']);

  // 目标不在当前模式允许范围
  ({ h, r } = await sendAi({ v2SessionAllowed: () => false }));
  assert.equal(r.status, 403);
  assert.equal(r.json.error, '目标不在当前模式允许范围内');

  // 静默模式
  ({ h, r } = await sendAi({ shouldBlockSilentReply: () => true }));
  assert.equal(r.status, 403);
  assert.equal(r.json.error, '静默模式已开启，当前不允许发送');
  assert.deepEqual(h.calls.shouldBlockSilentReply[0], ['group:123']);

  // key 规范化后格式错误
  ({ h, r } = await sendAi({ normalizeConvKeyInput: () => 'not-a-key' }));
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'key 格式应为 group:群号 或 private:QQ号');
  assert.deepEqual(h.calls.normalizeConvKeyInput[0], ['group:123']);

  // id <= 0（数字正则命中但非正数）→ 403，且不调用 modeAllowed
  ({ h, r } = await sendAi({}, null, { key: 'group:0', token: 'good-token', voice: 'a.wav' }));
  assert.equal(r.status, 403);
  assert.equal(r.json.error, '目标不在当前模式允许范围内');
  assert.equal(callCount(h, 'modeAllowed'), 0);

  // modeAllowed 拒绝
  ({ h, r } = await sendAi({ modeAllowed: () => false }));
  assert.equal(r.status, 403);
  assert.equal(r.json.error, '目标不在当前模式允许范围内');
  assert.deepEqual(h.calls.modeAllowed[0], ['group:123', 'group', 123, h.state.cfg, 'reserved2']);
});

test('AI 发送：TTS 合成、dryRun、路径解析与发送错误', async () => {
  // 合成失败：500，不解析路径/不发送
  let h = makeHarness({ fns: { synthesizeVoiceForV2: async () => { throw new Error('synth down'); } } });
  let r = await h.dispatch({ method: 'POST', url: '/api/socialV2/send-voice', body: { key: 'group:123', token: 'good-token', text: '你好' } });
  assert.equal(r.status, 500);
  assert.equal(r.json.error, '语音合成失败：synth down');
  assert.equal(callCount(h, 'resolveVoicePathForV2'), 0);
  assert.equal(callCount(h, 'sendVoiceForV2'), 0);
  assert.equal(h.calls.synthesizeVoiceForV2[0][0], '你好');

  // 引用路径解析失败：400
  h = makeHarness({ fns: { resolveVoicePathForV2: () => { throw new Error('missing ref'); } } });
  r = await h.dispatch({ method: 'POST', url: '/api/socialV2/send-voice', body: { key: 'group:123', token: 'good-token', voice: 'missing.wav' } });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'missing ref');
  assert.equal(callCount(h, 'sendVoiceForV2'), 0);

  // dryRun 探测失败：400
  h = makeHarness({ fns: { inspectAudio: async () => ({ ok: false, error: 'probe bad' }) } });
  r = await h.dispatch({ method: 'POST', url: '/api/socialV2/send-voice', body: { key: 'group:123', token: 'good-token', voice: 'a.wav', dryRun: true } });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'probe bad');
  assert.equal(callCount(h, 'sendVoiceForV2'), 0);

  // dryRun 成功（无 TTS 降级）：不发送、不触发情绪回调、无 warnings 字段
  h = makeHarness();
  r = await h.dispatch({ method: 'POST', url: '/api/socialV2/send-voice', body: { key: 'group:123', token: 'good-token', voice: 'a.wav', dryRun: true } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, {
    ok: true, dryRun: true, key: 'group:123',
    file: path.join(VOICE_DIR, 'a.wav'), detail: 'wav 1.5s'
  });
  assert.deepEqual(h.calls.inspectAudio[0], [path.join(VOICE_DIR, 'a.wav'), { maxBytes: 2048, maxSeconds: 30, ffmpegPath: 'ffmpeg-fake' }]);
  assert.equal(callCount(h, 'sendVoiceForV2'), 0);
  assert.equal(callCount(h, 'emotionReplayReply'), 0);

  // dryRun + TTS 降级：降级痕迹必须出现在 warnings
  const degradedDry = { rel: 'tts/2.wav', moodBias: 0.1, degraded: { reason: 'clone-down' }, cached: true };
  h = makeHarness({ fns: { synthesizeVoiceForV2: async () => degradedDry } });
  r = await h.dispatch({ method: 'POST', url: '/api/socialV2/send-voice', body: { key: 'group:123', token: 'good-token', text: '你好', dryRun: true } });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.dryRun, true);
  assert.deepEqual(r.json.warnings, ['音色克隆失败，这条是 edge 通用音色：clone-down']);
  assert.deepEqual(h.calls.resolveReplyAudienceV2[0], ['group:123', { targetSeq: undefined, atUserId: undefined, replyToMessageId: undefined }]);
  assert.deepEqual(h.calls.synthesizeVoiceForV2[0][0], '你好');
  assert.equal(h.calls.synthesizeVoiceForV2[0][1].convKey, 'group:123');
  assert.equal(callCount(h, 'sendVoiceForV2'), 0);
  assert.equal(callCount(h, 'emotionReplayReply'), 0);
  assert.ok(h.calls.log.some(call => call[0] === '[tts] 语音已就绪 tts/2.wav（命中缓存）'));
  assert.deepEqual(h.calls.inspectAudio[0][0], path.join(VOICE_DIR, 'tts/2.wav'));

  // 正常发送 + TTS 降级：warnings 合并原 warnings；moodBias 传给情绪回调；使用合成后的 rel
  const degradedSend = { rel: 'tts/3.wav', moodBias: 0.4, degraded: { reason: 'clone-fail' }, cached: false };
  h = makeHarness({ fns: { synthesizeVoiceForV2: async () => degradedSend } });
  r = await h.dispatch({ method: 'POST', url: '/api/socialV2/send-voice', body: { key: 'group:123', token: 'good-token', text: '说点啥' } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.warnings, ['orig-warn', '音色克隆失败，这条是 edge 通用音色：clone-fail']);
  assert.equal(h.calls.sendVoiceForV2[0][0], 'group:123');
  assert.equal(h.calls.sendVoiceForV2[0][1], 'tts/3.wav');
  const { beforePosting, ...voiceOptions } = h.calls.sendVoiceForV2[0][2];
  assert.equal(typeof beforePosting, 'function');
  assert.deepEqual(voiceOptions, { label: '', verify: undefined, readback: false, audio: null });
  const audience = { key: 'group:123', targetSeq: undefined, atUserId: undefined, replyToMessageId: undefined, resolved: true };
  assert.deepEqual(h.calls.emotionReplayReply[0], ['group:123', audience, 'voice', 0.4]);
  assert.ok(h.calls.log.some(call => call[0] === '[tts] 语音已就绪 tts/3.wav'));

  // body.voice 或 body.file 存在时不做 TTS；voice 优先于 file
  h = makeHarness();
  r = await h.dispatch({ method: 'POST', url: '/api/socialV2/send-voice', body: { key: 'group:123', token: 'good-token', voice: 'v.wav', file: 'f.wav', text: 'ignored' } });
  assert.equal(r.status, 200);
  assert.equal(callCount(h, 'synthesizeVoiceForV2'), 0);
  assert.equal(h.calls.resolveVoicePathForV2[0][0], 'v.wav');
  r = await h.dispatch({ method: 'POST', url: '/api/socialV2/send-voice', body: { key: 'group:123', token: 'good-token', file: 'f.wav', text: 'ignored' } });
  assert.equal(r.status, 200);
  assert.equal(callCount(h, 'synthesizeVoiceForV2'), 0);
  assert.equal(h.calls.resolveVoicePathForV2[1][0], 'f.wav');

  // 发送错误：限流 429 / 回执未确认 / 普通 500
  h = makeHarness({ fns: { sendVoiceForV2: async () => { throw new FakeVoiceRateLimitError('ai-rate'); } } });
  r = await h.dispatch({ method: 'POST', url: '/api/socialV2/send-voice', body: { key: 'group:123', token: 'good-token', voice: 'a.wav' } });
  assert.equal(r.status, 429);
  assert.equal(r.json.error, 'ai-rate');

  h = makeHarness({ fns: { sendVoiceForV2: async () => { throw Object.assign(new Error('x'), { deliveryStatus: 'unconfirmed' }); } } });
  r = await h.dispatch({ method: 'POST', url: '/api/socialV2/send-voice', body: { key: 'group:123', token: 'good-token', voice: 'a.wav' } });
  assert.equal(r.status, 500);
  assert.equal(r.json.error, '投递结果未确认');
  assert.equal(r.json.status, 'unconfirmed');
  assert.equal(callCount(h, 'reportUnconfirmedSend'), 1);

  h = makeHarness({ fns: { sendVoiceForV2: async () => { throw new Error('ai-boom'); } } });
  r = await h.dispatch({ method: 'POST', url: '/api/socialV2/send-voice', body: { key: 'group:123', token: 'good-token', voice: 'a.wav' } });
  assert.equal(r.status, 500);
  assert.equal(r.json.error, 'ai-boom');
  assert.equal(callCount(h, 'emotionReplayReply'), 0);
});

// ── 语音库列表 ────────────────────────────────────────────────────────────

test('voices list：操作者/代理双通道、开关、探针、脱敏与上限', async () => {
  // 操作者通道（默认 probe）：逐条探测，失败条目带 error，成功条带 detail/seconds
  let h = makeHarness({
    fns: {
      inspectAudio: async file => file.endsWith('a.wav')
        ? { ok: true, size: 120, duration: 2.5, codec: 'wav', warnings: [] }
        : { ok: false, size: 0, error: 'bad audio' }
    }
  });
  let r = await h.dispatch({ method: 'GET', url: '/api/socialV2/voices' });
  assert.equal(r.error, null);
  assert.equal(r.status, 200);
  assert.equal(r.readBodyCalls, 0);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.key, null);
  assert.equal(r.json.dir, VOICE_DIR);
  assert.equal(r.json.count, 2);
  assert.deepEqual(r.json.voices, [
    { name: 'a.wav', ok: true, bytes: 120, detail: 'wav 2.5s', seconds: 2.5 },
    { name: 'sub/b.mp3', ok: false, bytes: 0, detail: null, seconds: null, error: 'bad audio' }
  ]);
  assert.deepEqual(r.json.limits, {
    maxSeconds: 30, maxBytes: 2048, maxPerMinute: 3, maxPerHour: 10,
    maxPerDayGroup: 20, maxPerDayPrivate: 10, nightQuietHalf: true
  });
  assert.equal(r.json.hint, '用 qq_send_voice 传 name 即可把其中一个当语音发出去');
  assert.deepEqual(h.calls.listAudioFiles, [[VOICE_DIR]]);
  assert.deepEqual(h.calls.inspectAudio, [
    [path.join(VOICE_DIR, 'a.wav'), { maxBytes: 2048, maxSeconds: 30, ffmpegPath: 'ffmpeg-fake' }],
    [path.join(VOICE_DIR, 'sub', 'b.mp3'), { maxBytes: 2048, maxSeconds: 30, ffmpegPath: 'ffmpeg-fake' }]
  ]);
  assert.equal(callCount(h, 'agentTokenOk'), 0);
  assert.equal(callCount(h, 'v2SessionAllowed'), 0);
  assert.equal(callCount(h, 'v2ToolEnabled'), 0);

  // 别名 /api/voice/list + probe=0：不做探测，条目只含 name
  h = makeHarness();
  r = await h.dispatch({ method: 'GET', url: '/api/voice/list?probe=0' });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.key, null);
  assert.equal(r.json.dir, VOICE_DIR);
  assert.equal(r.json.count, 2);
  assert.deepEqual(r.json.voices, [{ name: 'a.wav' }, { name: 'sub/b.mp3' }]);
  assert.equal(callCount(h, 'inspectAudio'), 0);
  assert.equal(callCount(h, 'readBody'), 0);

  // 最多 100 条
  h = makeHarness({
    fns: {
      listAudioFiles: () => Array.from({ length: 120 }, (_, i) => path.join(VOICE_DIR, 'f' + i + '.wav'))
    }
  });
  r = await h.dispatch({ method: 'GET', url: '/api/socialV2/voices?probe=0' });
  assert.equal(r.status, 200);
  assert.equal(r.json.count, 100);
  assert.equal(r.json.voices.length, 100);
  assert.equal(r.json.voices[0].name, 'f0.wav');
  assert.equal(r.json.voices[99].name, 'f99.wav');

  // 空语音库：操作者提示含目录，代理提示不泄露路径
  h = makeHarness({ fns: { listAudioFiles: () => [] } });
  r = await h.dispatch({ method: 'GET', url: '/api/socialV2/voices' });
  assert.equal(r.status, 200);
  assert.equal(r.json.count, 0);
  assert.deepEqual(r.json.voices, []);
  assert.equal(r.json.hint, '语音库为空：把音频文件放进 ' + VOICE_DIR + ' 后重试');
  assert.equal(r.json.key, null);
  assert.equal(r.json.dir, VOICE_DIR);

  r = await h.dispatch({ method: 'GET', url: '/api/voice/list?key=group:123', headers: { 'x-agent-token': 'good-token' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.key, 'group:123');
  assert.equal('dir' in r.json, false);
  assert.equal(r.json.hint, '语音库为空：请让管理员先把音频放进语音库');
  assert.deepEqual(h.calls.agentTokenOk[0], ['group:123', 'good-token']);
  assert.deepEqual(h.calls.v2SessionAllowed[0], ['group:123']);
  assert.deepEqual(h.calls.v2ToolEnabled[0], ['sendVoice']);

  // 代理通道守门：语音关闭 / 缺 key / token 无效 / 会话不允许 / 工具未启用
  const agentGet = async (fns, stateFn, url = '/api/socialV2/voices?key=group:123', headers = { 'x-agent-token': 'good-token' }) => {
    const hh = makeHarness({ fns });
    if (stateFn) stateFn(hh.state);
    const rr = await hh.dispatch({ method: 'GET', url, headers });
    return { h: hh, r: rr };
  };
  let res = await agentGet({}, s => { s.voice.enabled = false; });
  assert.equal(res.r.status, 403);
  assert.equal(res.r.json.error, '语音功能已关闭');
  assert.equal(callCount(res.h, 'listAudioFiles'), 0);

  res = await agentGet({}, null, '/api/socialV2/voices');
  assert.equal(res.r.status, 400);
  assert.equal(res.r.json.error, 'key 不能为空');
  assert.equal(callCount(res.h, 'listAudioFiles'), 0);

  res = await agentGet({ agentTokenOk: (k, t) => t === 'ok' }, null, '/api/socialV2/voices?key=group:123', { 'x-agent-token': 'bad' });
  assert.equal(res.r.status, 403);
  assert.equal(res.r.json.error, 'agent token 无效');
  assert.equal(callCount(res.h, 'listAudioFiles'), 0);

  res = await agentGet({ v2SessionAllowed: () => false });
  assert.equal(res.r.status, 403);
  assert.equal(res.r.json.error, '目标不在当前模式允许范围内');
  assert.equal(callCount(res.h, 'listAudioFiles'), 0);

  res = await agentGet({ v2ToolEnabled: flag => flag !== 'sendVoice' });
  assert.equal(res.r.status, 403);
  assert.equal(res.r.json.error, '工具未启用：qq_send_voice');
  assert.deepEqual(res.h.calls.v2ToolEnabled[0], ['sendVoice']);
  assert.equal(callCount(res.h, 'listAudioFiles'), 0);

  // 操作者通道不受 voice.enabled 影响
  res = await agentGet({}, s => { s.voice.enabled = false; }, '/api/voice/list?probe=0', {});
  assert.equal(res.r.status, 200);
  assert.equal(res.r.json.ok, true);
  assert.equal(res.r.json.dir, VOICE_DIR);

  // listAudioFiles 抛错：500
  res = await agentGet({ listAudioFiles: () => { throw new Error('disk'); } }, null, '/api/socialV2/voices', {});
  assert.equal(res.r.status, 500);
  assert.equal(res.r.json.error, '读取语音库失败：disk');
});

// ── 听写 ──────────────────────────────────────────────────────────────────

test('听写：令牌校验、引用互斥、并发队列与限流窗口', async () => {
  const listen = async (fns, stateFn, body, headers = {}) => {
    const h = makeHarness({ fns });
    if (stateFn) stateFn(h.state, h);
    const r = await h.dispatch({ method: 'POST', url: '/api/voice/listen', headers, body });
    return { h, r };
  };
  const base = { key: 'group:123', token: 'good-token', url: 'https://example.test/a.amr', file: 'a.amr' };

  // 成功（URL 来源）
  let { h, r } = await listen({}, null, base);
  assert.equal(r.error, null);
  assert.equal(r.matched, true);
  assert.equal(r.status, 200);
  assert.equal(r.readBodyCalls, 1);
  assert.deepEqual(r.json, { ok: true, text: '听写结果', line: '> 听写结果' });
  assert.equal(h.state.voiceListenActive, 0);
  assert.deepEqual(h.calls.canonicalV2Key, [['group:123']]);
  assert.equal(h.calls.unifiedAgentToken[0][1], base);
  assert.deepEqual(h.calls.agentTokenOk, [['group:123', 'good-token']]);
  assert.deepEqual(h.calls.validateFetchUrl, [[
    'https://example.test/a.amr', { allowPorts: h.deps.MEDIA_FETCH_ALLOW_PORTS }
  ]]);
  assert.deepEqual(h.calls.listenRecord, [[
    ROOT,
    { url: 'https://example.test/a.amr', file: 'a.amr' },
    { lang: 'auto', messageId: '' }
  ]]);
  assert.deepEqual(h.calls.renderVoiceLine, [[{ ok: true, text: '听写结果' }]]);
  assert.equal(h.state.voiceListenLimits.get('group:123').length, 1);

  // key 缺失 / key 为空字符串 / token 解析错误
  ({ h, r } = await listen({}, null, { token: 'good-token', url: 'https://e.test/a.amr' }));
  assert.equal(r.status, 400);
  assert.equal(r.json.error, '需要有效的会话 key');
  ({ h, r } = await listen({}, null, { key: '   ', token: 'good-token', url: 'https://e.test/a.amr' }));
  assert.equal(r.status, 400);
  assert.equal(r.json.error, '需要有效的会话 key');
  ({ h, r } = await listen({ unifiedAgentToken: () => ({ token: 'x', error: 'token parse error' }) }, null, base));
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'token parse error');
  assert.equal(callCount(h, 'agentTokenOk'), 0);

  // token 缺失或与会话不匹配
  ({ h, r } = await listen({}, null, { key: 'group:123', url: 'https://e.test/a.amr' }));
  assert.equal(r.status, 403);
  assert.equal(r.json.error, '需要与会话匹配的有效 agent token');
  assert.equal(callCount(h, 'agentTokenOk'), 0); // 空 token 不进入比对
  ({ h, r } = await listen({}, null, { key: 'group:123', token: 'bad-token', url: 'https://e.test/a.amr' }));
  assert.equal(r.status, 403);
  assert.equal(r.json.error, '需要与会话匹配的有效 agent token');
  assert.deepEqual(h.calls.agentTokenOk, [['group:123', 'bad-token']]);

  // 引用三选一互斥
  for (const body of [
    { key: 'group:123', token: 'good-token' },
    { key: 'group:123', token: 'good-token', messageId: '', seq: null, url: '   ' },
    { key: 'group:123', token: 'good-token', messageId: 1, seq: 2 },
    { key: 'group:123', token: 'good-token', seq: 2, url: 'https://e.test/a.amr' }
  ]) {
    ({ h, r } = await listen({}, null, body));
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'messageId、seq、url 需要且只能传一个');
    assert.equal(callCount(h, 'listenRecord'), 0);
  }

  // seq 必须为正安全整数
  for (const seq of [0, -1, 1.5, '5', true]) {
    ({ h, r } = await listen({}, null, { key: 'group:123', token: 'good-token', seq }));
    assert.equal(r.status, 400, 'seq=' + String(seq));
    assert.equal(r.json.error, 'seq 必须是正安全整数');
    assert.equal(callCount(h, 'listenRecord'), 0);
  }

  // messageId 长度限制：65 拒绝；64 通过长度校验（随后缓存未命中 403）
  const longId = 'm'.repeat(65);
  ({ h, r } = await listen({}, null, { key: 'group:123', token: 'good-token', messageId: longId }));
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'messageId 太长');
  assert.equal(callCount(h, 'onebotHttpAction'), 0);
  ({ h, r } = await listen({}, null, { key: 'group:123', token: 'good-token', messageId: 'm'.repeat(64) }));
  assert.equal(r.status, 403);
  assert.equal(r.json.error, '这条消息不属于当前会话或不在桥接缓存中，拒绝转写');

  // 不接受 body.data
  ({ h, r } = await listen({}, null, { ...base, data: 'AAAA' }));
  assert.equal(r.status, 400);
  assert.equal(r.json.error, '不接受直接传入语音数据，请传当前会话 messageId 或公网 URL');
  assert.equal(callCount(h, 'validateFetchUrl'), 0);
  assert.equal(callCount(h, 'listenRecord'), 0);

  // 并发队列满：429，不占额度、不改 active、不写限流桶
  ({ h, r } = await listen({}, s => { s.voiceListenActive = 2; }, base));
  assert.equal(r.status, 429);
  assert.equal(r.json.error, '语音识别队列已满，请稍后再试');
  assert.equal(h.state.voiceListenActive, 2);
  assert.equal(h.state.voiceListenLimits.size, 0);
  assert.equal(callCount(h, 'listenRecord'), 0);

  // 执行期间 active +1，结束后 -1
  let hRef; let activeDuring = null;
  const fnsActive = {
    listenRecord: async () => { activeDuring = hRef.state.voiceListenActive; return { ok: true, text: 't' }; }
  };
  const hA = makeHarness({ fns: fnsActive });
  hRef = hA;
  r = await hA.dispatch({ method: 'POST', url: '/api/voice/listen', body: base });
  assert.equal(r.status, 200);
  assert.equal(activeDuring, 1);
  assert.equal(hA.state.voiceListenActive, 0);
  // active=1 时仍可进入（上限 2），结束后回到 1
  hA.state.voiceListenActive = 1;
  r = await hA.dispatch({ method: 'POST', url: '/api/voice/listen', body: base });
  assert.equal(r.status, 200);
  assert.equal(activeDuring, 2);
  assert.equal(hA.state.voiceListenActive, 1);

  // 预置 5 条同一分钟内的限流记录：429，不进入 listenRecord
  h = makeHarness();
  const now = Date.now();
  h.state.voiceListenLimits.set('group:123', [now - 1, now - 2, now - 3, now - 4, now - 5]);
  r = await h.dispatch({ method: 'POST', url: '/api/voice/listen', body: base });
  assert.equal(r.status, 429);
  assert.equal(r.json.error, '语音识别太频繁，请稍后再试');
  assert.equal(callCount(h, 'listenRecord'), 0);
  assert.equal(h.state.voiceListenLimits.get('group:123').length, 5);
  assert.equal(h.state.voiceListenActive, 0);

  // 超过 60s 的旧记录被过滤，不占额度
  h = makeHarness();
  h.state.voiceListenLimits.set('group:123', [now - 60001, now - 60002, now - 60003, now - 60004, now - 60005]);
  r = await h.dispatch({ method: 'POST', url: '/api/voice/listen', body: base });
  assert.equal(r.status, 200);
  assert.equal(callCount(h, 'listenRecord'), 1);
  assert.equal(h.state.voiceListenLimits.get('group:123').length, 1);

  // 限流按会话 key 分桶；动态替换 voiceListenLimits 后按新 Map 读写
  h = makeHarness();
  const seeded = new Map();
  seeded.set('group:456', [now - 1, now - 2, now - 3, now - 4, now - 5]);
  h.state.voiceListenLimits = seeded;
  r = await h.dispatch({ method: 'POST', url: '/api/voice/listen', body: base });
  assert.equal(r.status, 200);
  assert.equal(seeded.get('group:123').length, 1);
  assert.equal(seeded.get('group:456').length, 5);

  // 桶数量超过 500 时清理过期 key；动态替换后的 Map 上生效
  h = makeHarness();
  const many = new Map();
  for (let i = 0; i < 501; i++) many.set('stale-' + i, [now - 60001]);
  h.state.voiceListenLimits = many;
  r = await h.dispatch({ method: 'POST', url: '/api/voice/listen', body: base });
  assert.equal(r.status, 200);
  assert.equal(many.size, 1);
  assert.equal(many.has('group:123'), true);

  // listenRecord 抛错：外层捕获 500，finally 仍递减 active，限流桶已消耗
  h = makeHarness({ fns: { listenRecord: async () => { throw new Error('asr down'); } } });
  r = await h.dispatch({ method: 'POST', url: '/api/voice/listen', body: base });
  assert.equal(r.status, 500);
  assert.equal(r.json.error, 'asr down');
  assert.equal(h.state.voiceListenActive, 0);
  assert.equal(h.state.voiceListenLimits.get('group:123').length, 1);

  // URL 分支：超长 / validateFetchUrl 拒绝 / file 默认空串
  ({ h, r } = await listen({}, null, { key: 'group:123', token: 'good-token', url: 'https://e.test/' + 'a'.repeat(2048) }));
  assert.equal(r.status, 400);
  assert.equal(r.json.error, '语音 URL 太长');
  assert.equal(callCount(h, 'validateFetchUrl'), 0);
  ({ h, r } = await listen({ validateFetchUrl: async () => { throw new Error('private ip'); } }, null, base));
  assert.equal(r.status, 403);
  assert.equal(r.json.error, '地址被拒绝：private ip');
  assert.equal(callCount(h, 'listenRecord'), 0);
  assert.equal(h.state.voiceListenActive, 0);
  assert.equal(h.state.voiceListenLimits.size, 0);
  ({ h, r } = await listen({}, null, { key: 'group:123', token: 'good-token', url: 'https://e.test/a.amr' }));
  assert.equal(r.status, 200);
  assert.equal(h.calls.listenRecord[0][1].file, '');
});

test('听写：messageId/seq 本地缓存归属、get_msg 语音段提取与错误', async () => {
  const NUL = String.fromCharCode(0);
  const conv = {
    recentMessages: [{ seq: 10, messageId: 555 }],
    pendingCatchup: [{ seq: 11, messageId: 777 }],
    unread: [
      { seq: 12, messageId: '888' },
      { seq: 13, messageId: 0 },
      { seq: 14, messageId: 'abc' }
    ]
  };
  const seed = s => {
    s.socialV2 = {
      conversations: new Map([
        ['group:123', conv],
        ['group:456', { recentMessages: [{ seq: 20, messageId: 999 }] }]
      ])
    };
  };
  const listen = async (fns, stateFn, body) => {
    const h = makeHarness({ fns });
    if (stateFn) stateFn(h.state, h);
    const r = await h.dispatch({ method: 'POST', url: '/api/voice/listen', body });
    return { h, r };
  };
  const token = 'good-token';

  // seq 命中 pendingCatchup：get_msg 用命中的 messageId，data 注入 'key\0messageId'
  let { h, r } = await listen({}, seed, { key: 'group:123', token, seq: 11 });
  assert.equal(r.status, 200);
  assert.deepEqual(h.calls.onebotHttpAction, [['get_msg', { message_id: 777 }]]);
  const data11 = { file: 'x.amr', url: 'http://fake/voice.amr', messageId: 'group:123' + NUL + '777' };
  assert.deepEqual(h.calls.listenRecord, [[ROOT, data11, { lang: 'auto', messageId: 'group:123' + NUL + '777' }]]);
  assert.equal(h.calls.listenRecord[0][1].messageId, 'group:123' + NUL + '777');

  // messageId 直接命中（数字与字符串比较）
  ({ h, r } = await listen({}, seed, { key: 'group:123', token, messageId: 555 }));
  assert.equal(r.status, 200);
  assert.deepEqual(h.calls.onebotHttpAction, [['get_msg', { message_id: 555 }]]);
  assert.equal(h.calls.listenRecord[0][1].messageId, 'group:123' + NUL + '555');
  assert.equal(h.calls.listenRecord[0][2].messageId, 'group:123' + NUL + '555');

  // messageId 字段传 seq 数字：旧 MCP 兼容路径（messageId '12' -> seq 12 -> messageId '888'）
  ({ h, r } = await listen({}, seed, { key: 'group:123', token, messageId: '12' }));
  assert.equal(r.status, 200);
  assert.deepEqual(h.calls.onebotHttpAction, [['get_msg', { message_id: 888 }]]);
  assert.equal(h.calls.listenRecord[0][1].messageId, 'group:123' + NUL + '888');

  // lang 覆盖传给 listenRecord
  ({ h, r } = await listen({}, seed, { key: 'group:123', token, seq: 11, lang: 'ja' }));
  assert.equal(r.status, 200);
  assert.equal(h.calls.listenRecord[0][2].lang, 'ja');

  // 跨会话借用 seq：即使别的会话有同 seq 也拒绝
  ({ h, r } = await listen({}, seed, { key: 'group:456', token, seq: 11 }));
  assert.equal(r.status, 403);
  assert.equal(r.json.error, '这条消息不属于当前会话或不在桥接缓存中，拒绝转写');
  assert.equal(callCount(h, 'onebotHttpAction'), 0);
  assert.equal(callCount(h, 'listenRecord'), 0);
  assert.equal(h.state.voiceListenActive, 0);
  assert.equal(h.state.voiceListenLimits.size, 0);

  // 不存在的会话 / 缓存未命中
  ({ h, r } = await listen({}, seed, { key: 'group:999', token, seq: 11 }));
  assert.equal(r.status, 403);
  assert.equal(callCount(h, 'onebotHttpAction'), 0);
  ({ h, r } = await listen({}, seed, { key: 'group:123', token, seq: 999 }));
  assert.equal(r.status, 403);

  // 命中但 messageId 为 0 或非整数：一律拒绝
  ({ h, r } = await listen({}, seed, { key: 'group:123', token, seq: 13 }));
  assert.equal(r.status, 403);
  assert.equal(r.json.error, '这条消息不属于当前会话或不在桥接缓存中，拒绝转写');
  assert.equal(callCount(h, 'onebotHttpAction'), 0);
  ({ h, r } = await listen({}, seed, { key: 'group:123', token, seq: 14 }));
  assert.equal(r.status, 403);
  assert.equal(callCount(h, 'onebotHttpAction'), 0);

  // 提前返回时 active 仍递减（进入前 active=1，退出后应为 1）
  ({ h, r } = await listen({}, s => { seed(s); s.voiceListenActive = 1; }, { key: 'group:456', token, seq: 11 }));
  assert.equal(r.status, 403);
  assert.equal(h.state.voiceListenActive, 1);

  // get_msg 顶层 message 变体
  const topLevel = { onebotHttpAction: async () => ({ message: [{ type: 'record', data: { file: 'top.amr' } }] }) };
  ({ h, r } = await listen(topLevel, seed, { key: 'group:123', token, seq: 11 }));
  assert.equal(r.status, 200);
  assert.deepEqual(h.calls.listenRecord[0][1], { file: 'top.amr', messageId: 'group:123' + NUL + '777' });

  // 消息里没有 record 段 -> 404（大小写：无语音段）；空响应/非数组消息同样 404
  for (const onebot of [
    async () => ({ data: { message: [{ type: 'text', data: {} }] } }),
    async () => ({}),
    async () => ({ data: { message: { type: 'record', data: { file: 'x' } } } })
  ]) {
    ({ h, r } = await listen({ onebotHttpAction: onebot }, seed, { key: 'group:123', token, seq: 11 }));
    assert.equal(r.status, 404);
    assert.equal(r.json.error, '这条消息里没有语音段');
    assert.equal(callCount(h, 'listenRecord'), 0);
    assert.equal(h.state.voiceListenActive, 0);
    assert.equal(h.state.voiceListenLimits.size, 0);
  }

  // get_msg 网关抛错：外层 500，active 释放
  ({ h, r } = await listen({ onebotHttpAction: async () => { throw new Error('onebot down'); } }, seed, { key: 'group:123', token, seq: 11 }));
  assert.equal(r.status, 500);
  assert.equal(r.json.error, 'onebot down');
  assert.equal(h.state.voiceListenActive, 0);
});

// ── ASMR ──────────────────────────────────────────────────────────────────

test('ASMR：search/tracks/learn/styles 参数映射、默认值与错误', async () => {
  // search：完整参数 + 限额 30 封顶 + tags 数组透传
  let h = makeHarness();
  let r = await h.dispatch({
    method: 'POST', url: '/api/asmr/search',
    body: { q: '雨', tags: ['a', 'b'], lang: 'ja', minSeconds: '3', maxSeconds: '40', limit: '100' }
  });
  assert.equal(r.error, null);
  assert.equal(r.status, 200);
  assert.equal(r.readBodyCalls, 1);
  assert.deepEqual(r.json, { ok: true, hits: [{ id: 'h1' }] });
  assert.deepEqual(h.calls.searchIndex, [[ROOT, {
    q: '雨', tags: ['a', 'b'], lang: 'ja', minSeconds: 3, maxSeconds: 40, limit: 30
  }]]);

  // search：默认值（空 q/lang、tags 非数组忽略、limit 0 -> 8）
  h = makeHarness();
  r = await h.dispatch({ method: 'POST', url: '/api/asmr/search', body: { tags: 'x', limit: '0' } });
  assert.equal(r.status, 200);
  assert.deepEqual(h.calls.searchIndex[0][1], {
    q: '', tags: undefined, lang: '', minSeconds: 0, maxSeconds: 0, limit: 8
  });

  // search：底层抛错 -> 500 原文
  h = makeHarness({ fns: { searchIndex: () => { throw new Error('index broken'); } } });
  r = await h.dispatch({ method: 'POST', url: '/api/asmr/search', body: { q: 'x' } });
  assert.equal(r.status, 500);
  assert.equal(r.json.error, 'index broken');

  // tracks：过滤非音频、limit 上限 60、count 是过滤后全量而非切片长度
  h = makeHarness();
  r = await h.dispatch({ method: 'POST', url: '/api/asmr/tracks', body: { workId: '42', limit: '100' } });
  assert.equal(r.status, 200);
  assert.deepEqual(h.calls.getTracks, [[42]]);
  assert.deepEqual(r.json, { ok: true, count: 2, tracks: [{ id: 1, isAudio: true }, { id: 3, isAudio: true }] });
  h = makeHarness();
  r = await h.dispatch({ method: 'POST', url: '/api/asmr/tracks', body: { workId: 7, limit: 1 } });
  assert.equal(r.status, 200);
  assert.equal(r.json.count, 2);
  assert.deepEqual(r.json.tracks, [{ id: 1, isAudio: true }]);
  // 默认 limit 25；workId 缺省为 NaN 透传
  h = makeHarness();
  r = await h.dispatch({ method: 'POST', url: '/api/asmr/tracks', body: {} });
  assert.equal(r.status, 200);
  assert.equal(h.calls.getTracks.length, 1);
  assert.ok(Number.isNaN(h.calls.getTracks[0][0]));
  // getTracks 返回缺 tracks 字段：按空数组处理
  h = makeHarness({ fns: { getTracks: async () => ({}) } });
  r = await h.dispatch({ method: 'POST', url: '/api/asmr/tracks', body: { workId: 1 } });
  assert.deepEqual(r.json, { ok: true, count: 0, tracks: [] });
  // getTracks 抛错 -> 500
  h = makeHarness({ fns: { getTracks: async () => { throw new Error('no track'); } } });
  r = await h.dispatch({ method: 'POST', url: '/api/asmr/tracks', body: { workId: 1 } });
  assert.equal(r.status, 500);
  assert.equal(r.json.error, 'no track');

  // learn：参数映射（clips 封顶 6、trackIndex 缺省 0）、两条日志、onLog 回调
  h = makeHarness();
  r = await h.dispatch({
    method: 'POST', url: '/api/asmr/learn',
    body: { workId: '7', trackIndex: '2', clips: '99', clipSeconds: '15', lang: 'zh' }
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.style.id, 'style-1');
  assert.equal(h.calls.learnStyle[0][0], ROOT);
  const learnOpts = h.calls.learnStyle[0][1];
  assert.equal(learnOpts.workId, 7);
  assert.equal(learnOpts.trackIndex, 2);
  assert.equal(learnOpts.clips, 6);
  assert.equal(learnOpts.clipSeconds, 15);
  assert.equal(learnOpts.lang, 'zh');
  assert.equal(typeof learnOpts.onLog, 'function');
  assert.equal(h.calls.log[0][0], '[asmr] 开始学语气 work=7 track=2 clips=99');
  learnOpts.onLog('middle-step');
  assert.deepEqual(h.calls.log[1], ['middle-step']);

  // learn：默认值
  h = makeHarness();
  r = await h.dispatch({ method: 'POST', url: '/api/asmr/learn', body: { workId: 7 } });
  assert.equal(r.status, 200);
  const learnDefault = h.calls.learnStyle[0][1];
  assert.deepEqual({
    workId: learnDefault.workId, trackIndex: learnDefault.trackIndex, clips: learnDefault.clips,
    clipSeconds: learnDefault.clipSeconds, lang: learnDefault.lang, onLogType: typeof learnDefault.onLog
  }, { workId: 7, trackIndex: 0, clips: 2, clipSeconds: 8, lang: 'ja', onLogType: 'function' });
  assert.equal(h.calls.log[0][0], '[asmr] 开始学语气 work=7 track=undefined clips=2');

  // learn：失败时先记开始日志再记失败日志，返回 500
  h = makeHarness({ fns: { learnStyle: async () => { throw new Error('no clips'); } } });
  r = await h.dispatch({ method: 'POST', url: '/api/asmr/learn', body: { workId: 7, clips: 3 } });
  assert.equal(r.status, 500);
  assert.deepEqual(r.json, { ok: false, error: 'no clips' });
  assert.equal(h.calls.log[0][0], '[asmr] 开始学语气 work=7 track=undefined clips=3');
  assert.equal(h.calls.log[1][0], '[asmr] 学语气失败：no clips');

  // styles：GET 查询参数 lang、固定 limit 30、不回读请求体
  h = makeHarness();
  r = await h.dispatch({ method: 'GET', url: '/api/asmr/styles?lang=zh' });
  assert.equal(r.status, 200);
  assert.equal(r.readBodyCalls, 0);
  assert.deepEqual(r.json, { ok: true, styles: [{ id: 's1' }] });
  assert.deepEqual(h.calls.listStyles, [[ROOT, { lang: 'zh', limit: 30 }]]);
  h = makeHarness();
  r = await h.dispatch({ method: 'GET', url: '/api/asmr/styles' });
  assert.equal(r.status, 200);
  assert.deepEqual(h.calls.listStyles, [[ROOT, { lang: '', limit: 30 }]]);
  // styles：底层抛错 -> 500
  h = makeHarness({ fns: { listStyles: () => { throw new Error('styles down'); } } });
  r = await h.dispatch({ method: 'GET', url: '/api/asmr/styles' });
  assert.equal(r.status, 500);
  assert.deepEqual(r.json, { ok: false, error: 'styles down' });
});

// ── 语音统计 ──────────────────────────────────────────────────────────────

test('语音统计：最近 50 行解析、坏行过滤、动态 outbox/sing 与读取失败兜底', async () => {
  const lines = [];
  for (let i = 0; i < 55; i++) {
    lines.push(i === 10 ? 'not-json' : i === 20 ? 'null' : JSON.stringify({ n: i }));
  }
  const content = lines.join('\n') + '\n';
  const readCalls = [];
  const fakeFs = {
    readFileSync: (file, encoding) => { readCalls.push([file, encoding]); return content; }
  };
  let h = makeHarness({ raw: { fs: fakeFs } });
  let r = await h.dispatch({ method: 'GET', url: '/api/voice/stats' });
  assert.equal(r.error, null);
  assert.equal(r.matched, true);
  assert.equal(r.status, 200);
  assert.equal(r.readBodyCalls, 0);
  assert.equal(r.json.ok, true);
  assert.deepEqual(readCalls, [[path.join(ROOT, 'state', 'voice-stats.jsonl'), 'utf8']]);
  // 取最后 50 行（n=5..54），i=10 非法 JSON 与 i=20 的 null 都被过滤 -> 48 条
  assert.equal(r.json.recent.length, 48);
  assert.deepEqual(r.json.recent[0], { n: 5 });
  assert.deepEqual(r.json.recent[47], { n: 54 });
  assert.equal(r.json.recent.some(row => row.n === 10 || row.n === 20), false);
  assert.deepEqual(r.json.outbox, { pending: 2, busy: true, delivered: 5, failed: 1 });
  assert.deepEqual(r.json.sing, { pending: 1, finished: 4 });

  // 动态读取 deps.voiceOutbox / deps.singOutbox：注册后替换对象立即生效
  h.state.voiceOutbox = { size: () => 9, isBusy: () => false, stats: { delivered: 1, failed: 2 } };
  h.state.singOutbox = { snapshot: () => ({ queue: [] }) };
  r = await h.dispatch({ method: 'GET', url: '/api/voice/stats' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.outbox, { pending: 9, busy: false, delivered: 1, failed: 2 });
  assert.deepEqual(r.json.sing, { queue: [] });

  // 文件不存在（默认 fake fs 抛 ENOENT）：recent 空数组，不影响 outbox/sing
  h = makeHarness();
  r = await h.dispatch({ method: 'GET', url: '/api/voice/stats' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.recent, []);
  assert.deepEqual(r.json.outbox, { pending: 2, busy: true, delivered: 5, failed: 1 });

  // 空白文件：trim 后按单空行解析失败 -> recent 空数组
  h = makeHarness({ raw: { fs: { readFileSync: () => '   \n' } } });
  r = await h.dispatch({ method: 'GET', url: '/api/voice/stats' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.recent, []);
});

// ── sing ──────────────────────────────────────────────────────────────────

test('sing：守卫、参数映射、只生成不发、review 拦截、forceSend 与回执文案', async () => {
  let h = makeHarness();
  const body = {
    source: 'https://song.test/x', voice: 'v1', name: 'n1', separate: false,
    maxSeconds: 120, segmentSeconds: 20, split: true, review: true,
    reviewMinScore: 0.8, autoCloneOriginal: true, key: 'group:123'
  };
  let r = await h.dispatch({ method: 'POST', url: '/api/socialV2/sing', body });
  assert.equal(r.error, null);
  assert.equal(r.matched, true);
  assert.equal(r.status, 200);
  assert.equal(r.readBodyCalls, 1);
  assert.deepEqual(r.json, {
    ok: true, file: 'song.wav', source: 'https://song.test/x',
    sent: [{ messageId: 1 }], cancelled: false
  });
  assert.equal(h.calls.voiceProfileGuard[0][1], 'group:123');
  assert.equal(h.calls.v2SessionInterjectionError[0][1], 'group:123');
  assert.equal(h.calls.v2SessionInterjectionError[0][2], body);
  assert.equal(h.calls.singSong[0][0], ROOT);
  const singOpts = h.calls.singSong[0][1];
  assert.deepEqual({ ...singOpts, onLog: typeof singOpts.onLog }, {
    source: 'https://song.test/x', voice: 'v1', name: 'n1', separate: false,
    maxSeconds: 120, segmentSeconds: 20, split: true, review: true,
    reviewMinScore: 0.8, autoCloneOriginal: true, onLog: 'function'
  });
  assert.deepEqual(h.calls.log[0], ['[sing] 开始唱 https://song.test/x']);
  assert.deepEqual(h.calls.log[1], ['[sing] 已确认 1/1 条语音条']);
  singOpts.onLog('progress');
  assert.deepEqual(h.calls.log[2], ['progress']);
  assert.deepEqual(h.calls.voiceTaskIdentity, [['group:123']]);
  const info = { ok: true, file: 'song.wav', source: 'https://song.test/x' };
  assert.deepEqual(h.calls.songReviewWarning, [[info]]);
  assert.equal(h.calls.deliverSongV2[0][0], 'group:123');
  assert.deepEqual(h.calls.deliverSongV2[0][1], info);
  assert.equal(typeof h.calls.deliverSongV2[0][2], 'function');
  const expectedJob = { key: 'group:123', owner: 'owner:group:123', generation: 7, mediaKind: 'sing',
    audience: { key: 'group:123', targetSeq: undefined, atUserId: undefined, replyToMessageId: undefined, resolved: true } };
  assert.deepEqual(h.calls.songTaskAllowed, [[expectedJob]]);
  assert.ok(h.calls.log.some(call => call[0] === '[sing] 已确认 1/1 条语音条'));

  // 默认参数：separate 默认 true，其余缺省透传
  h = makeHarness();
  r = await h.dispatch({ method: 'POST', url: '/api/socialV2/sing', body: { source: 's', key: 'group:123' } });
  assert.equal(r.status, 200);
  const d = h.calls.singSong[0][1];
  assert.deepEqual({ ...d, onLog: typeof d.onLog }, {
    source: 's', voice: undefined, name: undefined, separate: true,
    maxSeconds: undefined, segmentSeconds: undefined, split: undefined,
    review: undefined, reviewMinScore: undefined, autoCloneOriginal: undefined, onLog: 'function'
  });
  assert.deepEqual(h.calls.log[0], ['[sing] 开始唱 s']);

  // send:false：只生成不发，跳过会话拦截、review、任务身份与投递
  h = makeHarness();
  r = await h.dispatch({ method: 'POST', url: '/api/socialV2/sing', body: { source: 's', key: 'group:123', send: false } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, file: 'song.wav', source: 's' });
  assert.equal(callCount(h, 'v2SessionInterjectionError'), 0);
  assert.equal(callCount(h, 'voiceTaskIdentity'), 0);
  assert.equal(callCount(h, 'songReviewWarning'), 0);
  assert.equal(callCount(h, 'deliverSongV2'), 0);
  assert.equal(callCount(h, 'songTaskAllowed'), 0);

  // 守卫失败：403 原文，不进入生成
  h = makeHarness({ fns: { voiceProfileGuard: () => ({ error: '语音功能已关闭', status: 403 }) } });
  r = await h.dispatch({ method: 'POST', url: '/api/socialV2/sing', body: { source: 's', key: 'group:123' } });
  assert.equal(r.status, 403);
  assert.deepEqual(r.json, { ok: false, error: '语音功能已关闭' });
  assert.equal(r.readBodyCalls, 1);
  assert.equal(callCount(h, 'v2SessionInterjectionError'), 0);
  assert.equal(callCount(h, 'singSong'), 0);

  // 会话内硬拦截：403，不生成
  h = makeHarness({ fns: { v2SessionInterjectionError: () => 'sing-interject' } });
  r = await h.dispatch({ method: 'POST', url: '/api/socialV2/sing', body: { source: 's', key: 'group:123' } });
  assert.equal(r.status, 403);
  assert.deepEqual(r.json, { ok: false, error: 'sing-interject' });
  assert.equal(callCount(h, 'singSong'), 0);
  assert.equal(callCount(h, 'voiceTaskIdentity'), 0);

  // review 警告：默认拦下不发，sent 为空数组，文案带 forceSend 提示
  h = makeHarness({ fns: { songReviewWarning: () => '审核未通过。' } });
  r = await h.dispatch({ method: 'POST', url: '/api/socialV2/sing', body: { source: 's', key: 'group:123' } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, {
    ok: true, file: 'song.wav', source: 's', sent: [],
    warning: '审核未通过。要硬发请传 forceSend=true。'
  });
  assert.equal(callCount(h, 'voiceTaskIdentity'), 1);
  assert.equal(callCount(h, 'deliverSongV2'), 0);
  assert.equal(callCount(h, 'songTaskAllowed'), 0);

  // forceSend=true 绕过 review 拦截，正常投递
  h = makeHarness({ fns: { songReviewWarning: () => '审核未通过。' } });
  r = await h.dispatch({ method: 'POST', url: '/api/socialV2/sing', body: { source: 's', key: 'group:123', forceSend: true } });
  assert.equal(r.status, 200);
  assert.equal(r.json.sent.length, 1);
  assert.equal('warning' in r.json, false);
  assert.equal(callCount(h, 'deliverSongV2'), 1);
  assert.equal(callCount(h, 'songTaskAllowed'), 1);

  // 没给 key：只生成，提示未发送，不调用投递
  h = makeHarness();
  r = await h.dispatch({ method: 'POST', url: '/api/socialV2/sing', body: { source: 's' } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, {
    ok: true, file: 'song.wav', source: 's', sent: [],
    warning: '没给 key：只生成了音频，没有发送'
  });
  assert.equal(callCount(h, 'voiceTaskIdentity'), 0);
  assert.equal(callCount(h, 'deliverSongV2'), 0);

  // 投递结果带 cancelled / unconfirmed：组装 warning 与确认日志
  h = makeHarness({
    fns: {
      deliverSongV2: async () => ({
        sent: [{ messageId: 1 }, { messageId: 2 }], landed: 1, unconfirmed: 1, cancelled: true
      })
    }
  });
  r = await h.dispatch({ method: 'POST', url: '/api/socialV2/sing', body: { source: 's', key: 'group:123' } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, {
    ok: true, file: 'song.wav', source: 's',
    sent: [{ messageId: 1 }, { messageId: 2 }], cancelled: true,
    warning: '任务已取消，后续分段已停止，请勿整首重发。有 1 段回执未确认，请先核对消息'
  });
  assert.ok(h.calls.log.some(call => call[0] === '[sing] 已确认 1/2 条语音条'));

  // 任务授权失效：在投递的 assertAllowed 回调里抛出 -> 500 '唱歌任务已失效'
  h = makeHarness({ fns: { songTaskAllowed: () => false } });
  r = await h.dispatch({ method: 'POST', url: '/api/socialV2/sing', body: { source: 's', key: 'group:123' } });
  assert.equal(r.status, 500);
  assert.deepEqual(r.json, { ok: false, error: '唱歌任务已失效' });
  assert.deepEqual(h.calls.songTaskAllowed, [[expectedJob]]);
  assert.ok(h.calls.log.some(call => call[0] === '[sing] 失败：唱歌任务已失效'));

  // singSong 抛错：500 并记失败日志
  h = makeHarness({ fns: { singSong: async () => { throw new Error('no source'); } } });
  r = await h.dispatch({ method: 'POST', url: '/api/socialV2/sing', body: { source: 's', key: 'group:123' } });
  assert.equal(r.status, 500);
  assert.deepEqual(r.json, { ok: false, error: 'no source' });
  assert.equal(callCount(h, 'deliverSongV2'), 0);
  assert.ok(h.calls.log.some(call => call[0] === '[sing] 开始唱 s'));
  assert.ok(h.calls.log.some(call => call[0] === '[sing] 失败：no source'));

  // deliverSongV2 抛错：500 并记失败日志
  h = makeHarness({ fns: { deliverSongV2: async () => { throw new Error('deliver down'); } } });
  r = await h.dispatch({ method: 'POST', url: '/api/socialV2/sing', body: { source: 's', key: 'group:123' } });
  assert.equal(r.status, 500);
  assert.deepEqual(r.json, { ok: false, error: 'deliver down' });
  assert.ok(h.calls.log.some(call => call[0] === '[sing] 失败：deliver down'));
});

test('工具翻唱在音源就绪时报幕，纯生成和失效任务不发',async()=>{
  for(const mode of ['send','preview','expired']){
    const h=makeHarness({fns:{notifySong:async()=>{},songTaskAllowed:()=>mode!=='expired',
      singSong:async(root,opts)=>{
        const source={title:'晴天',artist:'周杰伦'};
        await opts.onSource?.(source);
        return {ok:true,source};
      }}});
    await h.dispatch({method:'POST',url:'/api/socialV2/sing',body:{key:'group:123',source:'晴天',send:mode!=='preview'}});
    assert.equal(callCount(h,'notifySong'),mode==='send'?1:0);
    if(mode==='send')assert.match(h.calls.notifySong[0][1],/翻唱《晴天》.*原唱：周杰伦/);
  }
});
