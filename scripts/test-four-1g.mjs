// 离线行为回归：合并转发顶层/嵌套预览媒体登记，以及转发媒体读取的会话校验与限额。
// 运行：node scripts/test-four-1g.mjs（仅 Node 内置库 + 本仓库冻结源码；不联网、不读写真实配置/服务）。
import assert from 'node:assert/strict';
import { registerGroupForwardRoutes } from '../src/console/group-forward.js';

const KEY = 'group:10001';
const AGENT_TOKEN = 'test-agent-token';
const TOP_ID = 'fw-top-1';
const NESTED_ID = 'fw-nested-1';
const MAX_MEDIA_COUNT = 8;
const MEDIA_TTL_MS = 60_000;

const topMedia = { url: 'https://media.invalid/top.png', file: 'top.png', type: 'image' };
const nestedMedia = { url: 'https://media.invalid/nested.png', file: 'nested.png', type: 'image' };

function mediaRef(media) {
  return `${String(media.url ?? '').trim()}|${String(media.file ?? '').trim()}`;
}

function makeHarness({ failNested = false } = {}) {
  const routes = new Map();
  const on = (method, path, handler) => routes.set(`${method} ${path}`, handler);

  const forwardMediaRefs = new Map();
  const seenForwardIds = new Map();
  const rawCalls = [];
  const fetchCalls = [];
  const logs = [];

  const canonicalV2Key = (key) => String(key);
  const forwardMediaKey = (media) => {
    if (!media) return '';
    const url = String(media.url ?? '').trim();
    const file = String(media.file ?? '').trim();
    if (!url && !file) return '';
    return `${url}|${file}`;
  };
  const rememberForwardMedia = (key, messages) => {
    const ck = canonicalV2Key(key);
    let refs = forwardMediaRefs.get(ck);
    if (!refs) { refs = new Map(); forwardMediaRefs.set(ck, refs); }
    for (const message of messages || []) {
      for (const item of message?.media || []) {
        const ref = forwardMediaKey(item);
        if (!ref) continue;
        if (refs.size >= MAX_MEDIA_COUNT && !refs.has(ref)) continue;
        refs.set(ref, { media: { ...item }, until: Date.now() + MEDIA_TTL_MS });
      }
    }
  };
  const fetchMediaData = async (media) => {
    fetchCalls.push(media.map((m) => ({ ...m })));
    return media.map((m) => ({ mime: 'image/png', data: `mock:${m.file}` }));
  };

  const formatForwardResponse = (data, opts = {}) => {
    const source = Array.isArray(data?.messages) ? data.messages : [];
    const messages = source.map((m) => ({
      sender: m.sender,
      text: String(m.text ?? '').slice(0, opts.maxCharsPerMessage ?? 10000),
      media: Array.isArray(m.images) ? m.images.map((x) => ({ ...x })) : [],
      nestedForwardIds: Array.isArray(m.forwards) ? [...m.forwards] : []
    }));
    return { messages: messages.slice(0, opts.maxMessages ?? messages.length), total: source.length };
  };

  const bot = {
    async raw(action, params) {
      rawCalls.push({ action, params: { ...params } });
      if (action !== 'get_forward_msg') throw new Error(`意外调用 ${action}`);
      if (params.id === TOP_ID) {
        return { messages: [{ sender: '甲', text: '顶层消息', images: [topMedia], forwards: [NESTED_ID] }] };
      }
      if (params.id === NESTED_ID) {
        if (failNested) throw new Error('嵌套读取失败（模拟）');
        return { messages: [{ sender: '乙', text: '嵌套消息', images: [nestedMedia], forwards: [] }] };
      }
      throw new Error(`未知 forward id: ${params.id}`);
    }
  };

  const deps = {
    authorizeGroup(req, key, tool, sendJson) {
      const token = String(req.headers['x-agent-token'] ?? '').trim();
      if (key !== KEY || token !== AGENT_TOKEN) {
        sendJson({ ok: false, error: 'agent token 无效' }, 403);
        return false;
      }
      return true;
    },
    normalizeConvKeyInput: (k) => String(k ?? '').trim(),
    agentTokenOk: (key, token) => key === KEY && token === AGENT_TOKEN,
    modeAllowed: (key, kind, num, cfg, mode) => kind === 'group' && num === 10001 && mode === 'reserved2',
    cfg: {},
    v2ToolEnabled: (tool) => tool === 'getForwardMsg',
    getSocialV2State: (key) => ({ recentMessages: [{ forwardIds: [TOP_ID] }], unread: [] }),
    seenForwardIds,
    bot,
    formatForwardResponse,
    log: (...args) => { logs.push(args.map(String).join(' ')); },
    rememberForwardMedia,
    MAX_MEDIA_COUNT,
    forwardMediaRefs,
    canonicalV2Key,
    forwardMediaKey,
    fetchMediaData,
    currentMode: 'reserved2'
  };

  registerGroupForwardRoutes(on, deps);

  const getForward = async ({ id = TOP_ID, token = AGENT_TOKEN, key = KEY } = {}) => {
    const handler = routes.get('GET /api/socialV2/forward-message');
    assert.equal(typeof handler, 'function');
    const url = new URL(`http://127.0.0.1/api/socialV2/forward-message?key=${encodeURIComponent(key)}&id=${encodeURIComponent(id)}`);
    const responses = [];
    await handler({
      req: { headers: token ? { 'x-agent-token': token } : {} },
      url,
      sendJson: (body, status = 200) => responses.push({ body, status })
    });
    assert.equal(responses.length, 1, 'GET 应恰好响应一次');
    return responses[0];
  };

  const postMedia = async ({ media, key = KEY, token = AGENT_TOKEN } = {}) => {
    const handler = routes.get('POST /api/socialV2/forward-media');
    assert.equal(typeof handler, 'function');
    const responses = [];
    await handler({
      req: { headers: token ? { 'x-agent-token': token } : {} },
      url: new URL('http://127.0.0.1/api/socialV2/forward-media'),
      readBody: async () => ({ key, media }),
      sendJson: (body, status = 200) => responses.push({ body, status })
    });
    assert.equal(responses.length, 1, 'POST 应恰好响应一次');
    return responses[0];
  };

  return { getForward, postMedia, forwardMediaRefs, seenForwardIds, rawCalls, fetchCalls, logs };
}

async function testTopAndNestedRegistered() {
  const h = makeHarness();
  const res = await h.getForward();
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.id, TOP_ID);
  assert.equal(res.body.messages.length, 1);
  assert.equal(res.body.nestedPreviews.length, 1);
  assert.equal(res.body.nestedPreviews[0].id, NESTED_ID);
  assert.equal(res.body.nestedPreviews[0].messages[0].media[0].file, 'nested.png');
  assert.equal(h.rawCalls.length, 2, '顶层 + 嵌套各读取一次');
  const refs = h.forwardMediaRefs.get(KEY);
  assert.ok(refs && refs.has(mediaRef(topMedia)), '顶层媒体应被登记');
  assert.ok(refs && refs.has(mediaRef(nestedMedia)), '嵌套预览媒体应被登记（回归点）');
  assert.equal(h.seenForwardIds.get(KEY)?.has(NESTED_ID), true, '嵌套 forward id 仍登记为已见');

  const topRes = await h.postMedia({ media: [topMedia] });
  assert.equal(topRes.status, 200);
  assert.equal(topRes.body.ok, true);
  assert.equal(topRes.body.images.length, 1);
  assert.equal(topRes.body.images[0].data, 'mock:top.png');

  const nestedRes = await h.postMedia({ media: [nestedMedia] });
  assert.equal(nestedRes.status, 200);
  assert.equal(nestedRes.body.ok, true);
  assert.equal(nestedRes.body.images.length, 1);
  assert.equal(nestedRes.body.images[0].data, 'mock:nested.png');

  assert.equal(h.fetchCalls.length, 2);
  assert.deepEqual(h.fetchCalls[0], [topMedia]);
  assert.deepEqual(h.fetchCalls[1], [nestedMedia]);
}

async function testFabricatedMediaRejected() {
  const h = makeHarness();
  await h.getForward();
  const res = await h.postMedia({ media: [{ url: 'https://evil.invalid/x.png', file: 'x.png' }] });
  assert.equal(res.status, 403);
  assert.equal(res.body.ok, false);
  assert.match(res.body.error, /媒体不在当前会话已读取的转发节点中/);
  assert.equal(h.fetchCalls.length, 0, '未登记媒体不得触发抓取');
}

async function testMediaLimitPreserved() {
  const h = makeHarness();
  await h.getForward();
  const tooMany = Array.from({ length: MAX_MEDIA_COUNT + 1 }, (_, i) => ({
    url: `https://media.invalid/${i}.png`,
    file: `${i}.png`
  }));
  const res = await h.postMedia({ media: tooMany });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /media 数量超限/);
  assert.equal(h.fetchCalls.length, 0);
}

async function testUnseenForwardIdStillRejected() {
  const h = makeHarness();
  const res = await h.getForward({ id: 'fw-unknown' });
  assert.equal(res.status, 404);
  assert.equal(res.body.ok, false);
  assert.equal(h.rawCalls.length, 0);
  assert.equal(h.forwardMediaRefs.size, 0);
}

async function testAuthStillRequired() {
  const h = makeHarness();
  const noToken = await h.getForward({ token: '' });
  assert.equal(noToken.status, 403);
  assert.equal(h.rawCalls.length, 0);
  const badToken = await h.getForward({ token: 'wrong-token' });
  assert.equal(badToken.status, 403);
  assert.equal(h.rawCalls.length, 0);
  const ok = await h.getForward();
  assert.equal(ok.status, 200);
  const badPost = await h.postMedia({ media: [topMedia], token: 'wrong-token' });
  assert.equal(badPost.status, 403);
  assert.equal(h.fetchCalls.length, 0);
  const okPost = await h.postMedia({ media: [topMedia] });
  assert.equal(okPost.status, 200);
  assert.equal(h.fetchCalls.length, 1);
}

async function testFailedNestedPreviewNotRegistered() {
  const h = makeHarness({ failNested: true });
  const res = await h.getForward();
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.nestedPreviews.length, 1);
  assert.equal(res.body.nestedPreviews[0].id, NESTED_ID);
  assert.equal(res.body.nestedPreviews[0].error, '嵌套转发读取失败');
  const refs = h.forwardMediaRefs.get(KEY);
  assert.ok(refs.has(mediaRef(topMedia)), '顶层媒体仍应登记');
  assert.equal(refs.has(mediaRef(nestedMedia)), false, '读取失败的嵌套媒体不应登记');
  const nestedRes = await h.postMedia({ media: [nestedMedia] });
  assert.equal(nestedRes.status, 403);
  assert.equal(h.fetchCalls.length, 0);
  const topRes = await h.postMedia({ media: [topMedia] });
  assert.equal(topRes.status, 200);
  assert.equal(h.fetchCalls.length, 1);
  assert.ok(h.logs.some((line) => line.includes('嵌套转发预览失败')), '嵌套失败仍记录日志');
}

const tests = [
  ['顶层与嵌套各一图：两侧媒体均登记且可读取', testTopAndNestedRegistered],
  ['未登记的编造媒体仍被拒绝且不触发抓取', testFabricatedMediaRejected],
  ['media 数量上限仍生效', testMediaLimitPreserved],
  ['未见过的 forward id 仍被拒绝', testUnseenForwardIdStillRejected],
  ['会话 token 校验仍生效', testAuthStillRequired],
  ['嵌套读取失败时不登记其媒体，顶层不受影响', testFailedNestedPreviewNotRegistered]
];

let passed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}`);
    throw error;
  }
}
console.log(`test-four-1g: ${passed}/${tests.length} passed`);
