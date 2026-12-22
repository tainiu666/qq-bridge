// 离线回归：撤回与 message-detail 并发读取。
// 仅使用 Node 内置库、冻结的 src/console/group-history.js 与 src/group-reply-context.js；外部依赖全部为模拟。
import assert from 'node:assert/strict';
import { registerGroupHistoryRoutes } from '../src/console/group-history.js';
import { createGroupReplyContext } from '../src/group-reply-context.js';

const GROUP_KEY = 'group:123456';
const GROUP_ID = 123456;
const PLACEHOLDER = '[已撤回占位#自定义]';

function rawMessage(text) {
  return {
    group_id: GROUP_ID,
    sender: { card: '甲', user_id: 1001 },
    message: [{ type: 'text', data: { text } }],
  };
}

function createHarness(initialMessages, options = {}) {
  const routes = new Map();
  const on = (method, routePath, handler) => { routes.set(`${method} ${routePath}`, handler); };
  const st = {
    recentMessages: initialMessages.recent ?? [],
    unreadMessages: initialMessages.unread ?? [],
  };
  const recalled = new Set();
  let getMessageCalls = 0;
  let getMessageImpl = async () => null;
  let resolveReplyInfoImpl = (...args) => ctx.resolveReplyInfo(...args);
  const segmentsToText = options.segmentsToText
    ?? (async (segments) => (segments ?? []).map((seg) => String(seg?.data?.text ?? '')).join(''));
  const ctx = createGroupReplyContext({
    bot: {
      getMessage: (id) => { getMessageCalls += 1; return getMessageImpl(id); },
      getGroupMemberList: async () => [],
      getGroupMemberInfo: async () => null,
    },
    log: () => {},
    messageWasRecalled: (convKey, ref) => recalled.has(`${convKey}:${ref}`),
    segmentsToText,
    convKey: (kind, convId) => `${kind}:${convId}`,
  });
  registerGroupHistoryRoutes(on, {
    authorizeGroup: () => true,
    getSocialV2State: () => st,
    unreadMessagesV2: (state) => state.unreadMessages,
    noteModelMessagesV2: () => 0,
    readThroughSeqV2: () => 0,
    requestedReadThroughSeqV2: () => 0,
    ownerSleepCommandV2: () => false,
    log: () => {},
    wakeReasonBase: () => '',
    isAgentCall: () => false,
    isSleepingConfigV2: () => false,
    preSleepWaitBlockedV2: () => false,
    preSleepObservationMs: () => 100,
    saveSocialV2State: () => {},
    acknowledgeMessagesV2: () => 0,
    ensureWakeableV2: () => {},
    markReadCalledKeys: new Set(),
    canonicalV2Key: (k) => k,
    unreadCountV2: () => 0,
    computeWakeSafetyV2: () => ({ guaranteed: true }),
    normalizeConvKeyInput: (k) => String(k).trim(),
    resolveReplyInfo: (...args) => resolveReplyInfoImpl(...args),
  });
  const detailHandler = routes.get('GET /api/socialV2/message-detail');
  assert.equal(typeof detailHandler, 'function', 'message-detail 路由应已注册');

  // 模拟桥接既有的撤回占位替换：用新的占位对象替换原消息，清空引用缓存/作废进行中的解析。
  const recall = (target) => {
    const placeholder = {
      seq: target.seq,
      messageId: target.messageId,
      sender: target.sender || '',
      userId: target.userId ?? null,
      isSelf: !!target.isSelf,
      recalled: true,
      text: PLACEHOLDER,
      plain: PLACEHOLDER,
      forwardIds: [],
      hasForward: false,
    };
    for (const list of [st.recentMessages, st.unreadMessages]) {
      const index = list.indexOf(target);
      if (index !== -1) list[index] = placeholder;
    }
    recalled.add(`${GROUP_KEY}:${target.messageId}`);
    ctx.clearReplyInfoForConversation(GROUP_KEY);
    return placeholder;
  };

  async function getDetail(messageId) {
    const url = new URL('http://127.0.0.1/api/socialV2/message-detail');
    url.searchParams.set('key', GROUP_KEY);
    url.searchParams.set('messageId', messageId);
    let captured = null;
    await detailHandler({
      req: { headers: {} },
      url,
      sendJson: (body, status = 200) => { captured = { body, status }; },
    });
    assert.ok(captured, '应调用 sendJson');
    return captured;
  }

  return {
    st,
    ctx,
    recall,
    getDetail,
    getMessageCalls: () => getMessageCalls,
    setGetMessageImpl: (fn) => { getMessageImpl = fn; },
    setResolveReplyInfo: (fn) => { resolveReplyInfoImpl = fn; },
  };
}

async function waitFor(predicate, label) {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`等待条件超时：${label}`);
}

function assertPlaceholder(response, expected = {}) {
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  const { info } = response.body;
  assert.ok(info, '应返回 info');
  assert.equal(info.text, PLACEHOLDER, '撤回后应返回本地占位文本');
  assert.equal(info.hasForward, false, '撤回占位不应携带转发标记');
  assert.deepEqual(info.forwardIds, [], '撤回占位不应携带旧转发引用');
  assert.equal(JSON.stringify(response.body).includes('原正文'), false, '响应不应泄露撤回前正文');
  if (expected.messageId !== undefined) assert.equal(info.messageId, expected.messageId);
  if (expected.seq !== undefined) assert.equal(info.seq, expected.seq);
  if (expected.sender !== undefined) assert.equal(info.sender, expected.sender);
  if (expected.userId !== undefined) assert.equal(info.userId, expected.userId);
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('正常撤回已替换占位：直接返回占位，不重复解析', async () => {
  const placeholder = {
    seq: 3,
    messageId: '3001',
    sender: '甲',
    userId: '1001',
    recalled: true,
    text: PLACEHOLDER,
    plain: PLACEHOLDER,
    forwardIds: [],
    hasForward: false,
  };
  const h = createHarness({ recent: [placeholder] });
  h.setResolveReplyInfo(() => { throw new Error('已撤回消息不应再次调用 resolveReplyInfo'); });
  const res = await h.getDetail('3001');
  assertPlaceholder(res, { messageId: '3001', seq: 3, sender: '甲', userId: '1001' });
  assert.equal(h.getMessageCalls(), 0, '已撤回消息不应回源 OneBot');
});

test('详情读取 await getMessage 期间撤回：不返回旧正文与旧转发引用', async () => {
  const target = {
    seq: 7,
    messageId: '7001',
    sender: '甲',
    userId: '1001',
    text: '原正文',
    plain: '原正文',
    forwardIds: ['fw-1'],
    hasForward: true,
  };
  const h = createHarness({ recent: [target] });
  h.setGetMessageImpl((id) => new Promise((resolve) => {
    assert.equal(id, 7001);
    h.recall(target);
    resolve(rawMessage('原正文'));
  }));
  const res = await h.getDetail('7001');
  assertPlaceholder(res, { messageId: '7001', seq: 7, sender: '甲', userId: '1001' });
  assert.equal(h.getMessageCalls(), 1);
});

test('详情读取 await segmentsToText 期间撤回：不返回旧正文与旧转发引用', async () => {
  const target = {
    seq: 8,
    messageId: '8001',
    sender: '甲',
    userId: '1001',
    text: '原正文',
    plain: '原正文',
    forwardIds: ['fw-2'],
    hasForward: true,
  };
  let releaseSegments = null;
  const h = createHarness({ recent: [target] }, {
    segmentsToText: () => new Promise((resolve) => { releaseSegments = () => resolve('原正文'); }),
  });
  h.setGetMessageImpl(async () => rawMessage('原正文'));
  const pending = h.getDetail('8001');
  await waitFor(() => typeof releaseSegments === 'function', 'segmentsToText 进入 await');
  h.recall(target);
  releaseSegments();
  const res = await pending;
  assertPlaceholder(res, { messageId: '8001', seq: 8 });
});

test('resolveReplyInfo 期间撤回仍返回旧 info：以本地最新占位覆盖', async () => {
  const target = {
    seq: 9,
    messageId: '9001',
    sender: '甲',
    userId: '1001',
    text: '原正文',
    plain: '原正文',
    forwardIds: ['fw-3'],
    hasForward: true,
  };
  let releaseResolve = null;
  const h = createHarness({ recent: [target] });
  h.setResolveReplyInfo(() => new Promise((resolve) => {
    releaseResolve = () => resolve({ sender: '甲', text: '原正文', userId: '1001' });
  }));
  const pending = h.getDetail('9001');
  await waitFor(() => typeof releaseResolve === 'function', 'resolveReplyInfo 进入 await');
  h.recall(target);
  releaseResolve();
  const res = await pending;
  assertPlaceholder(res, { messageId: '9001', seq: 9 });
});

test('未读列表中的消息在 await 期间撤回：不返回旧正文与旧转发引用', async () => {
  const target = {
    seq: 10,
    messageId: '10001',
    sender: '甲',
    userId: '1001',
    text: '原正文',
    plain: '原正文',
    forwardIds: ['fw-4'],
    hasForward: true,
  };
  const h = createHarness({ unread: [target] });
  h.setGetMessageImpl(() => new Promise((resolve) => {
    h.recall(target);
    resolve(rawMessage('原正文'));
  }));
  const res = await h.getDetail('10001');
  assertPlaceholder(res, { messageId: '10001', seq: 10 });
});

test('未撤回的正常详情读取仍返回正文、发送者与转发字段；撤回后缓存失效', async () => {
  const target = {
    seq: 11,
    messageId: '11001',
    sender: '甲',
    userId: '1001',
    text: '原正文',
    plain: '原正文',
    forwardIds: ['fw-5'],
    hasForward: true,
  };
  const h = createHarness({ recent: [target] });
  h.setGetMessageImpl(async () => rawMessage('原正文'));
  const first = await h.getDetail('11001');
  assert.equal(first.status, 200);
  assert.equal(first.body.ok, true);
  assert.equal(first.body.info.text, '原正文');
  assert.equal(first.body.info.sender, '甲');
  assert.equal(first.body.info.userId, '1001');
  assert.equal(first.body.info.hasForward, true);
  assert.deepEqual(first.body.info.forwardIds, ['fw-5']);
  assert.equal(first.body.info.textTruncated, false);
  assert.equal(h.getMessageCalls(), 1);

  h.recall(target);
  const second = await h.getDetail('11001');
  assertPlaceholder(second, { messageId: '11001', seq: 11 });
  assert.equal(h.getMessageCalls(), 1, '撤回后应命中本地占位而不重新回源');
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    process.stdout.write(`ok - ${name}\n`);
  } catch (error) {
    failed += 1;
    process.stdout.write(`not ok - ${name}\n${error?.stack ?? error}\n`);
  }
}
process.stdout.write(`\n${tests.length - failed}/${tests.length} passed\n`);
if (failed) process.exitCode = 1;
