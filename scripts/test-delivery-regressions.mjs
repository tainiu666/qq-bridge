// 交付链路回归（真实 bridge 源码在内存 VM 里跑，不发真实 QQ/DSH）：
//   1) 普通聊天的「图片 + 文本」必须按到达顺序提交 —— 图片解析慢时不能被纯文本超车；
//   2) prompt 拒绝不外发原始错误，reserved2 不自动通知，其他模式固定提示并节流；
//   3) 断线期间完成的回复要从重连快照补发，并且按 turn 去重（重复快照/重连不重发）；
//   4) 已由 MCP 发送工具发出的回合、静默/空回复/中止回合不得补发；
//   5) reserved2 只重放具备 QQ 来源的定向兜底回复。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createVideoDeliveryTracker, videoSourceId } from '../src/video-delivery.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

let failures = 0;
async function test(name, run) {
  try {
    await run();
    console.log('PASS', name);
  } catch (error) {
    failures++;
    console.error('FAIL', name, '—', error?.stack ?? error);
  }
}

const KEY = 'group:456';
const SID = 'session-delivery';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function attachSession(h) {
  h.setMode('chat');
  h.state.sessions[KEY] = SID;
  h.state.sessionPolicies[KEY] = h.sessionPolicy(KEY);
  h.reverse.set(SID, KEY); // 真实 bridge 在 ensureSession 里维护；夹具直接建映射时要同步。
  for (const turn of ['T0', 'T1', 'T2', 'T3', 'T4']) {
    h.replyOrigins.register(`rpc-${turn}`, { sessionId: SID });
  }
}

const entry = (type, data) => ({ type: 'event', event: { type, data } });
const start = (turn) => entry('turn/start', { turn });
const input = (rpcId) => entry('user/message', { source: { kind: 'user', rpcId } });
const reply = (turn, text) => entry('assistant/message', {
  turn,
  message: { content: [{ type: 'text', text }] }
});
const end = (turn, kind = 'completed') => entry('turn/end', { turn, reason: { kind } });
const sendToolCall = (callId) => entry('tool/call', { callId, name: 'mcp__snowluma__qq_send_group_message', arguments: '{}' });
const sendToolResult = (callId, message = { source: { callId }, content: [{ isError: false }] }) => entry('tool/result', {
  message: { ...message, source: { callId } }
});
const turn = (id, text, { kind = 'completed', sendTool = false, rpcId = `rpc-${id}` } = {}) => [
  start(id),
  input(rpcId),
  ...(text ? [reply(id, text)] : []),
  ...(sendTool ? [sendToolCall(`call-${id}`), sendToolResult(`call-${id}`)] : []),
  end(id, kind)
];

// 带 seq 的快照记录：真实 DSH 的 SessionEvent 自带单调 seq，补发水位优先用它。
const turnWithSeq = (id, text, startSeq, endSeq) => [
  { type: 'event', seq: startSeq, event: { type: 'turn/start', data: { turn: id } } },
  input(`rpc-${id}`),
  ...(text ? [{ type: 'event', seq: startSeq + 1, event: { type: 'assistant/message', data: { turn: id, message: { content: [{ type: 'text', text }] } } } }] : []),
  { type: 'event', seq: endSeq, event: { type: 'turn/end', data: { turn: id, reason: { kind: 'completed' } } } }
];

const dispatch = (h, sessionId, records) => Promise.all(records.map(({ event, seq }) =>
  h.dispatchDshFrame({ payload: { type: 'session/event', sessionId, event: { ...event, seq } } })));

await test('图片先到、文本后到：普通聊天也必须按到达顺序提交（图片解析慢不超车）', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    let imageStarted;
    const started = new Promise((resolve) => { imageStarted = resolve; });
    h.bot.getImage = async () => {
      imageStarted();
      await sleep(150);
      // 1×1 PNG，和夹具网关返回的一致。
      return { base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k3ioAAAAASUVORK5CYII=' };
    };
    const imageEvent = {
      post_type: 'message', message_type: 'group', self_id: 10002, group_id: 456,
      user_id: 999, message_id: 8001,
      sender: { nickname: '小明', card: '小明' },
      raw_message: '[图片]', message: [{ type: 'image', data: { file: 'fixture.png' } }]
    };
    const textEvent = {
      post_type: 'message', message_type: 'group', self_id: 10002, group_id: 456,
      user_id: 999, message_id: 8002,
      sender: { nickname: '小明', card: '小明' },
      raw_message: '第二句', message: [{ type: 'text', data: { text: '第二句' } }]
    };

    const imageDelivery = h.handleIncoming('group', '456', imageEvent, h.cfg);
    await started; // 图片已经进入队列、正卡在媒体解析
    const textDelivery = h.handleIncoming('group', '456', textEvent, h.cfg);
    await Promise.all([imageDelivery, textDelivery]);

    assert.equal(h.calls.prompts.length, 2, '两条消息都应提交');
    const [first, second] = h.calls.prompts;
    assert.ok(first.content.some((part) => part.type === 'image'), '第一条提交必须包含图片（不能被后到的文本超车）');
    assert.ok(second.content.length === 1 && second.content[0].type === 'text' && second.content[0].text.includes('第二句'), '第二条提交应为纯文本');
  } finally { await h.close(); }
});

await test('普通聊天改走 promptQueues 后仍按原语义发送 ack', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0, ackMessage: '已收到' } });
  try {
    attachSession(h);
    await h.handleIncoming('group', '456', {
      post_type: 'message', message_type: 'group', self_id: 10002, group_id: 456,
      user_id: 999, message_id: 8101,
      sender: { nickname: '小明', card: '小明' },
      raw_message: '在吗', message: [{ type: 'text', data: { text: '在吗' } }]
    }, h.cfg);
    assert.equal(h.calls.prompts.length, 1, '消息应照常提交');
    assert.deepEqual(h.calls.sent.map((m) => m.text), ['已收到'], 'ack 仍应在提交成功后发送');
  } finally { await h.close(); }
});

await test('语音转写期间撤回，后续消息按序入库且撤回原文不出现', async () => {
  const started = Promise.withResolvers();
  const transcript = Promise.withResolvers();
  const h = await bridgeHarness({ globals: {
    listenRecord: async () => { started.resolve(); return transcript.promise; },
    renderVoiceLine: ({ text }) => text,
  } });
  try {
    h.setMode('reserved2');
    h.socialV2.paused = true;
    const inbound = { post_type: 'message', message_type: 'group', self_id: 10002, group_id: 456, user_id: 999 };
    const voice = h.handleIncoming('group', '456', {
      ...inbound, message_id: 8201, message: [{ type: 'record', data: { file: 'fixture.amr' } }],
    }, h.cfg);
    await Promise.race([started.promise, sleep(1000).then(() => { throw new Error('语音未开始转写'); })]);
    const next = h.handleIncoming('group', '456', {
      ...inbound, message_id: 8202, message: [{ type: 'text', data: { text: '后到的正文' } }],
    }, h.cfg);
    const stillPending = await Promise.race([next.then(() => false), sleep(20).then(() => true)]);
    assert.equal(stillPending, true, '后到的文字需要等语音完成提交');
    assert.equal(h.handleRecallNotice({ notice_type: 'group_recall', group_id: 456, message_id: 8201 }), true);
    transcript.resolve({ ok: true, text: '已撤回的语音正文' });
    await Promise.all([voice, next]);
    const st = h.getSocialV2State(KEY);
    assert.equal(st.recentMessages.map(m => String(m.messageId)).join(','), '8202');
    assert.ok(!JSON.stringify(st.unread).includes('已撤回的语音正文'));
  } finally {
    transcript.resolve({ ok: false });
    await h.close();
  }
});

await test('#104 prompt 拒绝不外发原始错误：reserved2 保持私密，其他模式固定提示并节流', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    const raw = '503 {"gateway_hint":"private-account-pool-detail"}';
    h.api.sessions.prompt = async () => ({
      result: { ok: false, error: { code: 'UPSTREAM_ERROR', message: raw } }
    });

    h.setMode('reserved2');
    const rejected = await h.deliverPrompt(KEY, 'fixture');
    assert.equal(rejected.ok, false);
    assert.equal(h.calls.sent.length, 0, 'reserved2 不得自动外发 prompt 拒绝详情');

    h.setMode('chat');
    await h.deliverPrompt(KEY, 'fixture');
    await h.deliverPrompt(KEY, 'fixture');
    assert.deepEqual(h.calls.sent.map((m) => m.text), ['⚠️ 暂时无法处理消息，请稍后再试。']);
    assert.ok(!h.calls.sent.some((m) => m.text.includes('private-account-pool-detail')));
  } finally { await h.close(); }
});

await test('重连快照：补发断线期间完成的回复，且重复快照不重发', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    // 第一次快照只有历史：没有游标 → 初始化，不把旧回复灌进 QQ。
    await h.handleSessionSnapshot(SID, { records: turn('T1', '历史回复') });
    assert.equal(h.calls.sent.length, 0, '首次建立游标时不得补发历史回复');
    assert.equal(h.deliveryCursors.get(SID).deliveredTurn, 'T1');

    // 断线期间跑完 T2：live turn/end 没到，快照里有完整回复。
    await h.handleSessionSnapshot(SID, { records: [...turn('T1', '历史回复'), ...turn('T2', '断线期间的回复')] });
    assert.equal(h.calls.sent.length, 1, '断线期间完成的回复应补发一次');
    assert.equal(h.calls.sent[0].text, '断线期间的回复');
    assert.equal(h.deliveryCursors.get(SID).deliveredTurn, 'T2');

    // 重复下发同一份快照（每次重连都会重发快照）→ 不得重复。
    await h.handleSessionSnapshot(SID, { records: [...turn('T1', '历史回复'), ...turn('T2', '断线期间的回复')] });
    assert.equal(h.calls.sent.length, 1, '重复快照不得重复补发');

    // 游标落盘：bridge 重启后仍能去重。
    const file = path.join(h.temp, 'state', 'delivery-cursors.json');
    assert.ok(fs.existsSync(file), '交付游标应持久化到 state/delivery-cursors.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.sessions[SID].deliveredTurn, 'T2');
  } finally { await h.close(); }
});

await test('重连快照：同一会话交错出现桌面和 QQ 回复时只补发 QQ 正文', async () => {
  const h = await bridgeHarness();
  try {
    attachSession(h);
    await h.handleSessionSnapshot(SID, { records: turn('T1', '历史') });
    await h.submitBridgePrompt(SID, [{ type: 'text', text: 'QQ 问题' }]);
    const rpcId = h.calls.prompts.at(-1).requestId;
    await h.submitBridgePrompt(SID, [{ type: 'text', text: '另一条 QQ 问题' }]);
    const mixedRpcId = h.calls.prompts.at(-1).requestId;
    await h.handleSessionSnapshot(SID, { records: [
      ...turn('T1', '历史'),
      ...turn('T2', '桌面内容', { rpcId: 'desktop-rpc' }),
      ...turn('T3', 'QQ 回复', { rpcId }),
      ...turn('T4', '混入了桌面输入', { rpcId: mixedRpcId }).flatMap((event) =>
        event.event.type === 'assistant/message' ? [input('desktop-steer'), event] : [event])
    ] });
    assert.deepEqual(h.calls.sent.map((m) => m.text), ['QQ 回复']);
    assert.equal(h.deliveryCursors.get(SID).deliveredTurn, 'T4');
  } finally { await h.close(); }
});

await test('同一会话并发到达两份相同快照也只补发一次', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    await h.handleSessionSnapshot(SID, { records: turn('T1', 'anchor') });
    const records = [...turn('T1', 'anchor'), ...turn('T2', '并发快照回复')];
    await Promise.all([
      h.handleSessionSnapshot(SID, { records }),
      h.handleSessionSnapshot(SID, { records })
    ]);
    assert.deepEqual(h.calls.sent.map((m) => m.text), ['并发快照回复'], '并发快照必须串行并去重');
  } finally { await h.close(); }
});

await test('live turn/end 已交付的回合不会在重连快照里重发（含工具已发送的回合）', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    await dispatch(h, SID, turn('T1', '已经发过的回复'));
    assert.deepEqual(h.calls.sent.map(m => m.text), ['已经发过的回复']);
    assert.equal(h.deliveryCursors.get(SID).deliveredTurn, 'T1');

    await h.handleSessionSnapshot(SID, { records: turn('T1', '已经发过的回复') });
    assert.equal(h.calls.sent.length, 1, 'live 已交付的回合不得补发');

    // T2 断线期间完成，但本回合已用 MCP 发送工具发出 → 只推进游标，不重复发文本。
    await h.handleSessionSnapshot(SID, { records: [...turn('T1', '已经发过的回复'), ...turn('T2', '工具已发', { sendTool: true })] });
    assert.equal(h.calls.sent.length, 1, '工具已发送的回合不得自动补发');
    assert.equal(h.deliveryCursors.get(SID).deliveredTurn, 'T2');
  } finally { await h.close(); }
});

await test('空回复 / 中止回合只推进游标，不补发', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    await h.handleSessionSnapshot(SID, { records: turn('T1', 'anchor') });
    await h.handleSessionSnapshot(SID, { records: [...turn('T1', 'anchor'), ...turn('T2', ''), ...turn('T3', '被中止', { kind: 'aborted' })] });
    assert.equal(h.calls.sent.length, 0);
    assert.equal(h.deliveryCursors.get(SID).deliveredTurn, 'T3');
  } finally { await h.close(); }
});

await test('首轮就崩溃（没有 deliveredTurn）：用 inflight 锚点补发该回合及之后', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    // 模拟上一进程已看到 turn/start、但还没交付就退出：只有 inflight 游标。
    h.deliveryCursors.set(SID, { deliveredTurn: '', inflightTurn: 'T1' });
    await h.handleSessionSnapshot(SID, { records: [...turn('T1', '首轮回复'), ...turn('T2', '第二轮回复')] });
    assert.deepEqual(h.calls.sent.map((m) => m.text), ['首轮回复', '第二轮回复']);
    assert.equal(h.deliveryCursors.get(SID).deliveredTurn, 'T2');
  } finally { await h.close(); }
});

await test('已交付锚点掉出窗口时，仍能用 inflight 锚点补发', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    h.deliveryCursors.set(SID, { deliveredTurn: 'T0', deliveredSeq: -1, inflightTurn: 'T2', inflightSeq: -1 });
    await h.handleSessionSnapshot(SID, { records: [...turn('T2', '窗口内新回复'), ...turn('T3', '后续回复')] });
    assert.deepEqual(h.calls.sent.map((m) => m.text), ['窗口内新回复', '后续回复']);
  } finally { await h.close(); }
});

for (const source of ['实时', '快照']) {
  await test(`${source}回执未知：并发快照和重启后都不会对同一回合再发`, async () => {
    const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
    const anchor = turnWithSeq('T1', '历史', 1, 4);
    const next = turnWithSeq('T2', '回执丢失', 5, 8);
    const records = [...anchor, ...next];
    let attempts = 0;
    let files;
    try {
      attachSession(h);
      await h.handleSessionSnapshot(SID, { records: anchor });
      h.bot.sendGroupMessage = async () => {
        attempts++;
        if (source === '实时') throw Object.assign(new Error('socket closed'), { code: 'ECONNRESET' });
        return { status: 'async', retcode: 1 };
      };
      if (source === '实时') await dispatch(h, SID, next);
      await Promise.all([h.handleSessionSnapshot(SID, { records }), h.handleSessionSnapshot(SID, { records })]);
      assert.equal(attempts, 1);
      assert.equal(h.recentOutboundMessageIds(KEY).length, 0);
      files = { 'state/delivery-cursors.json': fs.readFileSync(path.join(h.temp, 'state/delivery-cursors.json'), 'utf8') };
    } finally { await h.close(); }
    const restarted = await bridgeHarness({ files });
    try {
      attachSession(restarted);
      await restarted.handleSessionSnapshot(SID, { records: [...records, ...turnWithSeq('T3', '后续消息', 9, 12)] });
      assert.deepEqual(restarted.calls.sent.map(m => m.text), ['后续消息']);
    } finally { await restarted.close(); }
  });
}

await test('普通聊天重复入站只提交一次，跨群相同 ID 相互独立', async () => {
  const h = await bridgeHarness({ config: { allow: { groups: ['456', '789'] } } });
  try {
    attachSession(h);
    const send = id => h.handleIncoming('group', id, {
      post_type: 'message', message_type: 'group', self_id: 10002, group_id: id, user_id: 999, message_id: 0,
      sender: { nickname: '小明' }, message: [{ type: 'text', data: { text: '问候' } }]
    }, h.cfg);
    await Promise.all([send('456'), send('456')]);
    await send('456');
    await send('789');
    assert.equal(h.calls.prompts.length, 2);
  } finally { await h.close(); }
});

await test('同一会话排队期间换绑，旧回复不能投递到新会话', async () => {
  const h = await bridgeHarness();
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  try {
    attachSession(h);
    h.bot.sendGroupMessage = async () => { started.resolve(); await gate.promise; return { message_id: -10 }; };
    const active = h.sendToQQ(KEY, '第一条');
    await started.promise;
    const queued = h.sendMessagesV2(KEY, ['旧回复'], []);
    h.state.sessions[KEY] = 'new-session';
    gate.resolve();
    await active;
    await assert.rejects(queued, /会话、模式或白名单已变化/);
    assert.equal(h.calls.http.filter(call => call.url.endsWith('/send_group_msg')).length, 0);
  } finally { gate.resolve(); await h.close(); }
});

await test('发送失败不推进游标，下一次快照重试', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    await h.handleSessionSnapshot(SID, { records: turn('T1', 'anchor') });
    const original = h.bot.sendGroupMessage.bind(h.bot);
    let failOnce = true;
    h.bot.sendGroupMessage = async (...args) => {
      if (failOnce) { failOnce = false; throw new Error('fixture send failure'); }
      return original(...args);
    };
    await h.handleSessionSnapshot(SID, { records: [...turn('T1', 'anchor'), ...turn('T2', '需要重试的回复')] });
    assert.equal(h.calls.sent.length, 0, '发送失败时不能算已交付');
    assert.equal(h.deliveryCursors.get(SID).deliveredTurn, 'T1', '失败后游标应停在失败回合之前');

    await h.handleSessionSnapshot(SID, { records: [...turn('T1', 'anchor'), ...turn('T2', '需要重试的回复')] });
    assert.deepEqual(h.calls.sent.map((m) => m.text), ['需要重试的回复'], '下一次快照应重试成功');
    assert.equal(h.deliveryCursors.get(SID).deliveredTurn, 'T2');
  } finally { await h.close(); }
});

await test('seq 水位：旧游标掉出快照窗口后，窗口内的新回合仍能补发且不重复', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    // live 跑完 T1（seq 5..10），随后断线：快照窗口已被截断，T1 不在 records 里。
    await dispatch(h, SID, turnWithSeq('T1', '已经发过', 5, 10));
    assert.equal(h.deliveryCursors.get(SID).deliveredSeq, 10);

    const window = [...turnWithSeq('T2', '断线回复一', 21, 30), ...turnWithSeq('T3', '断线回复二', 31, 40)];
    await h.handleSessionSnapshot(SID, { records: window });
    assert.deepEqual(h.calls.sent.map((m) => m.text), ['已经发过', '断线回复一', '断线回复二'], '窗口内 seq > 10 的回合都应补发');
    assert.equal(h.deliveryCursors.get(SID).deliveredSeq, 40);

    await h.handleSessionSnapshot(SID, { records: window });
    assert.equal(h.calls.sent.length, 3, '同一窗口重放不得重复补发');
  } finally { await h.close(); }
});

await test('新回合成功后，较早的发送失败仍可从快照补发', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    const earlier = turnWithSeq('T1', '先失败的正文', 5, 10);
    const later = turnWithSeq('T2', '后成功的正文', 11, 20);
    const send = h.bot.sendGroupMessage.bind(h.bot);
    h.bot.sendGroupMessage = async () => { throw new Error('fixture send failure'); };
    await dispatch(h, SID, earlier);
    h.bot.sendGroupMessage = send;
    await dispatch(h, SID, later);
    const cursors = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'delivery-cursors.json'), 'utf8'));
    assert.equal(cursors.sessions[SID].deliveredSeq, 20);
    assert.deepEqual(cursors.sessions[SID].retryTurns, ['T1']);
    const records = [...earlier, ...later];
    await h.handleSessionSnapshot(SID, { records });
    await h.handleSessionSnapshot(SID, { records });
    assert.deepEqual(h.calls.sent.map(m => m.text), ['后成功的正文', '先失败的正文']);
    assert.equal(h.deliveryCursors.get(SID).deliveredSeq, 20);
    assert.equal(h.deliveryCursors.get(SID).retryTurns.size, 0);
  } finally { await h.close(); }
});

await test('旧快照没有事件序号时，补发早先失败的回复不会回退已交付锚点', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    const earlier = turn('T1', '先失败的正文');
    const later = turn('T2', '后成功的正文');
    const send = h.bot.sendGroupMessage.bind(h.bot);
    h.bot.sendGroupMessage = async () => { throw new Error('fixture send failure'); };
    await dispatch(h, SID, earlier);
    h.bot.sendGroupMessage = send;
    await dispatch(h, SID, later);
    const records = [...earlier, ...later];
    await h.handleSessionSnapshot(SID, { records });
    await h.handleSessionSnapshot(SID, { records });
    assert.deepEqual(h.calls.sent.map(m => m.text), ['后成功的正文', '先失败的正文']);
    assert.equal(h.deliveryCursors.get(SID).deliveredTurn, 'T2');
  } finally { await h.close(); }
});

await test('网关卡住一个群的发送时，另一个群仍能处理回合结束并发出回复', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0, allow: { groups: ['456', '789'] } } });
  const blocker = Promise.withResolvers();
  const started = Promise.withResolvers();
  let first;
  try {
    attachSession(h);
    const otherKey = 'group:789';
    const otherSession = 'session-fast';
    h.state.sessions[otherKey] = otherSession;
    h.state.sessionPolicies[otherKey] = h.sessionPolicy(otherKey);
    h.reverse.set(otherSession, otherKey);
    h.replyOrigins.register('rpc-fast', { sessionId: otherSession });
    const send = h.bot.sendGroupMessage.bind(h.bot);
    h.bot.sendGroupMessage = async (id, text) => {
      if (id === 456) { started.resolve(); await blocker.promise; }
      return send(id, text);
    };
    first = dispatch(h, SID, turn('T1', '慢群的回复'));
    await Promise.race([started.promise, sleep(1000).then(() => { throw new Error('慢群未开始发送'); })]);
    const second = dispatch(h, otherSession, turn('fast', '快群的回复'));
    await Promise.race([second, sleep(1000).then(() => { throw new Error('快群仍被阻塞'); })]);
    assert.deepEqual(h.calls.sent.map(m => m.text), ['快群的回复']);
  } finally {
    blocker.resolve();
    await first;
    await h.close();
  }
});

await test('reserved2 未展示的更正同样阻止定向兜底和重连补发', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 }, globals: { memePrefetchText: () => '' } });
  try {
    h.setMode('reserved2');
    h.appendSocialV2Message(KEY, '群友', '一个点', '一个点', false, false, '8301', [], '999');
    await h.sendWakePromptV2(KEY, 'atMention@seq1');
    const { sessionId, requestId } = h.calls.prompts.at(-1);
    h.appendSocialV2Message(KEY, '群友', '更正，三个点', '更正，三个点', false, false, '8302', [], '999');
    const records = turn('T1', '才一个点', { rpcId: requestId });
    await dispatch(h, sessionId, records);
    await h.handleSessionSnapshot(sessionId, { records });
    assert.equal(h.calls.sent.length, 0);
    assert.equal(h.getSocialV2State(KEY).modelSeenSeqs.has(2), false);
  } finally { await h.close(); }
});

await test('reserved2 定向兜底发送失败不记成已读或已发，重连确认后才记发言', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    h.setMode('reserved2');
    h.appendSocialV2Message(KEY, '测试群友', '想请你回答', '想请你回答', false, false, '8301', [], '999');
    await h.sendWakePromptV2(KEY, 'atMention@seq1');
    const { sessionId, requestId } = h.calls.prompts.at(-1);
    const records = turn('T1', '收到了，马上看看', { rpcId: requestId });
    const send = h.bot.sendGroupMessage.bind(h.bot);
    h.bot.sendGroupMessage = async () => { throw new Error('fixture send failure'); };
    await dispatch(h, sessionId, records);
    const st = h.getSocialV2State(KEY);
    assert.equal(st.lastReadThroughSeq || 0, 0);
    assert.ok(!st.recentMessages.some(m => m.isSelf));
    assert.equal(h.deliveryCursors.get(sessionId).deliveredTurn, '');
    assert.ok(h.deliveryCursors.get(sessionId).retryTurns.has('T1'));
    h.bot.sendGroupMessage = send;
    await h.handleSessionSnapshot(sessionId, { records });
    await h.handleSessionSnapshot(sessionId, { records });
    assert.deepEqual(h.calls.sent.map(m => m.text), ['收到了，马上看看']);
    assert.ok(st.recentMessages.some(m => m.isSelf && m.text === '收到了，马上看看'));
  } finally { await h.close(); }
});

await test('reserved2 内部文本不能当普通聊天回复补发', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    h.setMode('reserved2');
    await h.handleSessionSnapshot(SID, { records: turn('T1', 'reserved2 内部输出') });
    assert.equal(h.calls.sent.length, 0);
    assert.equal(h.deliveryCursors.get(SID), undefined, 'reserved2 不应改动补发游标');
  } finally { await h.close(); }
});

await test('模式未确定时快照先暂存，refreshMode 之后再决定（不能按初始 chat 补发）', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    // 注意：这里刻意不调用 setMode，模拟 mux 快照先于 checkDsh/refreshMode 到达。
    await h.handleSessionSnapshot('retired', { records: turn('stale', '旧会话') });
    assert.equal(h.pendingDeliveryReplays.size, 0);
    h.state.sessions[KEY] = SID;
    h.state.sessionPolicies[KEY] = h.sessionPolicy(KEY);
    h.reverse.set(SID, KEY);
    await h.handleSessionSnapshot(SID, { records: turn('T1', '历史回复') });
    assert.equal(h.calls.sent.length, 0);
    assert.equal(h.deliveryCursors.get(SID), undefined, '模式未知时不得读写交付游标');
    assert.equal(h.pendingDeliveryReplays.size, 1);

    await h.refreshMode(); // 夹具 settings 无 qq-mode → 回退本地 mode.json（缺失时保持 chat）
    await Promise.all([h.replayDeferredDeliveries(), h.replayDeferredDeliveries()]);
    assert.equal(h.pendingDeliveryReplays.size, 0);
    assert.equal(h.calls.sent.length, 0, '暂存快照只用于建立游标，不得补发历史');
    assert.equal(h.deliveryCursors.get(SID).deliveredTurn, 'T1');
  } finally { await h.close(); }
});

await test('截断快照恢复当前 QQ 回合，数字和字符串轮号可混用', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    h.replyOrigins.hydrate({ open: { [SID]: { turn: '12', origin: { sessionId: SID, at: Date.now() } } } });
    await h.handleSessionSnapshot(SID, { hasMore: true, records: [reply(12, '上半句')] });
    await dispatch(h, SID, [reply('12', '下半句'), end(12)]);
    assert.deepEqual(h.calls.sent.map(m => m.text), ['上半句下半句']);
    assert.equal(h.deliveryCursors.get(SID).deliveredTurn, '12');
  } finally { await h.close(); }
});

const incompleteMcpDelivery = (status) => ({
  isError: true,
  content: [{ type: 'text', text: JSON.stringify({
    ok: false,
    code: 'qq_delivery_incomplete',
    sent: status === 'sent' ? 1 : 0,
    queued: status === 'queued' ? 1 : 0,
    unconfirmed: status === 'unconfirmed' ? 1 : 0,
    failed: 0,
    results: [{ index: 1, status }],
  }) }],
});

for (const resultInSnapshot of [true, false]) {
  await test('重连保留当前回合的发送调用，结果在' + (resultInSnapshot ? '快照' : '实时帧'), async () => {
    const h = await bridgeHarness();
    try {
      attachSession(h);
      const records = [start('T1'), input('rpc-T1'), sendToolCall('call')];
      if (resultInSnapshot) records.push(sendToolResult('call'));
      await h.handleSessionSnapshot(SID, { records });
      if (!resultInSnapshot) await dispatch(h, SID, [sendToolResult('call')]);
      await dispatch(h, SID, [reply('T1', '工具已发'), end('T1')]);
      assert.deepEqual(h.calls.sent, []);
      assert.equal(h.deliveryCursors.get(SID).deliveredTurn, 'T1');
    } finally { await h.close(); }
  });
}

for (const status of ['sent', 'queued', 'unconfirmed']) {
  await test(`MCP ${status} 结果：实时回合与重连快照都禁止自动重发整段回复`, async () => {
    const live = await bridgeHarness({ config: { sendDelayMs: 0 } });
    try {
      attachSession(live);
      await dispatch(live, SID, [
        start('T1'),
        input('rpc-T1'),
        reply('T1', `工具发送后的整段回复 ${status}`),
        sendToolCall('partial-live'),
        sendToolResult('partial-live', incompleteMcpDelivery(status)),
        end('T1'),
      ]);
      assert.deepEqual(live.calls.sent, [], `${status} 的实时结果不得触发整段兜底`);
      assert.equal(live.deliveryCursors.get(SID).deliveredTurn, 'T1');
    } finally { await live.close(); }

    const snapshot = await bridgeHarness({ config: { sendDelayMs: 0 } });
    try {
      attachSession(snapshot);
      await snapshot.handleSessionSnapshot(SID, { records: turn('T1', '历史回复') });
      const records = [
        ...turn('T1', '历史回复'),
        start('T2'),
        input('rpc-T2'),
        reply('T2', `工具发送后的整段回复 ${status}`),
        sendToolCall('partial-snapshot'),
        sendToolResult('partial-snapshot', incompleteMcpDelivery(status)),
        end('T2'),
      ];
      await snapshot.handleSessionSnapshot(SID, { records });
      assert.deepEqual(snapshot.calls.sent, [], `${status} 的重连快照不得触发整段兜底`);
      assert.equal(snapshot.deliveryCursors.get(SID).deliveredTurn, 'T2');
    } finally { await snapshot.close(); }
  });
}

for (const [source, messageId] of [
  ['实时', 0],
  ['重连快照', 0],
  ['实时', '9007199254740993'],
  ['重连快照', '9007199254740993'],
]) {
  await test(`reserved2 ${source}兜底保留合法 message_id ${messageId}`, async () => {
    const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
    try {
      h.setMode('reserved2');
      const target = h.appendSocialV2Message(KEY, '群友', '你在吗？', '你在吗？', false, false, '8401', [], '999');
      const wakeReason = `atMention@seq${target.seq}`;
      await h.sendWakePromptV2(KEY, wakeReason);
      const { sessionId, requestId } = h.calls.prompts.at(-1);
      h.bot.sendGroupMessage = async () => ({ message_id: messageId });
      const messageText = `收到啦 ${source}`;
      const records = turn('T1', messageText, { rpcId: requestId });
      if (source === '实时') await dispatch(h, sessionId, records);
      else {
        h.deliveryCursors.set(sessionId, { deliveredTurn: 'T0', deliveredSeq: -1, inflightTurn: '', inflightSeq: -1, retryTurns: new Set() });
        await h.handleSessionSnapshot(sessionId, { records: [...turn('T0', '历史回复'), ...records] });
      }
      const recorded = h.getSocialV2State(KEY).recentMessages.find((message) =>
        message.isSelf && message.text === messageText);
      assert.ok(recorded, '兜底文本应写入会话消息记录');
      assert.equal(recorded.messageId, String(messageId));
    } finally { await h.close(); }
  });
}

await test('重启后快照缺少发送调用，仍按落盘的调用结果去重', async () => {
  const before = await bridgeHarness();
  let files;
  try {
    attachSession(before);
    await dispatch(before, SID, [start('T1'), input('rpc-T1'), sendToolCall('C')]);
    files = {
      'state/delivery-cursors.json': fs.readFileSync(path.join(before.temp, 'state/delivery-cursors.json'), 'utf8'),
      'state/reply-origins.json': before.replyOrigins.exportState()
    };
    files['state/reply-origins.json'].open[SID].origin.at = Date.now();
  } finally { await before.close(); }

  for (const finishInSnapshot of [false, true]) {
    const h = await bridgeHarness({ files });
    try {
      attachSession(h);
      const records = [sendToolResult('C'), reply('T1', '已由工具交付')];
      if (finishInSnapshot) records.push(end('T1'));
      await h.handleSessionSnapshot(SID, { hasMore: true, records });
      if (!finishInSnapshot) await dispatch(h, SID, [end('T1')]);
      assert.equal(h.deliveryCursors.get(SID).deliveredTurn, 'T1');
      await dispatch(h, SID, turn('T2', '下一轮'));
      assert.deepEqual(h.calls.sent.map(m => m.text), ['下一轮']);
    } finally { await h.close(); }
  }
});

// ── 2026-12-06：投递事件账本 ────────────────────────────────────────────────
// 去重成败/期限/队列/回执语义都不变，只把「最近发生了什么」变成有界、脱敏的账本。
await test('投递账本：真去重才记账，被动 lookup 与同一记录重领都不算去重', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-ledger-'));
  const file = path.join(dir, 'video-delivery.json');
  let clock = 5_000_000;
  try {
    const tracker = createVideoDeliveryTracker({ file, now: () => clock, write: (target, data) => fs.writeFileSync(target, JSON.stringify(data)) });
    const scope = 'group:456';
    const source = videoSourceId('https://www.bilibili.com/video/BV1xx411c7mD?p=1');
    assert.ok(source.startsWith('bili:'));
    const { record } = tracker.claim(scope, [source], 'queued');
    assert.ok(record, '首次 claim 应建记录');
    const beforeLookup = tracker.snapshot().events.length;
    tracker.lookup(scope, [source]);
    assert.equal(tracker.snapshot().events.length, beforeLookup, '被动 lookup 不得记账');
    clock += 5;
    assert.equal(tracker.claim(scope, [source], 'processing', record).existing, undefined, '同一记录重领不是去重');
    const duplicate = tracker.claim(scope, [source], 'processing');
    assert.ok(duplicate.existing, '第二条 claim 应命中既有记录');
    const deduped = tracker.snapshot().events.filter((event) => event.status === 'deduped');
    assert.equal(deduped.length, 1, '一次真去重只记一条事件');
    assert.match(deduped[0].note, /原状态：处理中/, '去重事件要写清命中时的原状态');
    assert.match(deduped[0].note, /发送前占用/, 'claim 冲突要标明来自哪个环节');
    tracker.finish(record, { status: 'sent', format: 'mp4', messageId: 'm-1' });
    assert.equal(tracker.lookup(scope, [source]).status, 'sent', '已完成记录在窗口内仍能命中去重');
    const sentEvent = tracker.snapshot().events.find((event) => event.status === 'sent');
    assert.ok(sentEvent);
    assert.equal(JSON.stringify(sentEvent).includes('m-1'), false, '回执 messageId 不得进入运维视图');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('投递账本：失败/去重事件跨去重窗口保留，快照脱敏且可持久化往返', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-ledger-'));
  const file = path.join(dir, 'video-delivery.json');
  let clock = 9_000_000;
  const write = (target, data) => fs.writeFileSync(target, JSON.stringify(data));
  try {
    const tracker = createVideoDeliveryTracker({ file, now: () => clock, write });
    const scope = 'private:100001';
    const source = videoSourceId('https://x.com/someone/status/1234567890123456789/video/1');
    const { record } = tracker.claim(scope, [source], 'processing');
    assert.ok(tracker.claim(scope, [source], 'processing').existing, '处理中的记录参与去重');
    tracker.finish(record, { status: 'failed' });
    clock += 11 * 60 * 1000;
    assert.equal(tracker.lookup(scope, [source]), undefined, '10 分钟去重窗口过后不再命中');
    const snapshot = tracker.snapshot();
    assert.ok(snapshot.events.some((event) => event.status === 'failed'), '失败事件跨去重窗口保留');
    assert.ok(snapshot.events.some((event) => event.status === 'deduped'), '去重事件跨去重窗口保留');
    const serialized = JSON.stringify(snapshot);
    for (const leak of ['x.com', 'file:', 'url:', 'digest']) assert.equal(serialized.includes(leak), false, '快照不得包含 ' + leak);
    assert.equal(serialized.includes(source), false, '指纹不得出现在快照里');
    assert.equal(serialized.includes('1234567890123456789'), false, '原始帖子 ID 也不该外泄');
    const reloaded = createVideoDeliveryTracker({ file, now: () => clock, write });
    const persisted = reloaded.snapshot();
    assert.ok(persisted.events.length > 0, '事件应随文件持久化');
    for (const event of persisted.events) {
      assert.deepEqual(Object.keys(event).sort(), ['at', 'note', 'scope', 'source', 'status'], '事件字段必须收敛在白名单内');
    }
    assert.equal(JSON.stringify(persisted).includes(source), false, '重载后仍不得出现指纹');
    clock += 3 * 60 * 60 * 1000;
    assert.equal(tracker.snapshot().events.length, 0, '事件超过保留周期后清空');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('投递账本：显式提前退出记去重、仅查询无副作用、源类型优先平台', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-ledger-'));
  const file = path.join(dir, 'video-delivery.json');
  const clock = 12_000_000;
  const write = (target, data) => fs.writeFileSync(target, JSON.stringify(data));
  try {
    const tracker = createVideoDeliveryTracker({ file, now: () => clock, write });
    const scope = 'group:456';
    const bili = videoSourceId('https://www.bilibili.com/video/BV1xx411c7mD');
    const fileId = 'file:' + 'b'.repeat(64);
    // 文件哈希排在平台指纹前面时，源类型仍必须判成 B站
    const { record } = tracker.claim(scope, [fileId, bili], 'queued');
    const queued = tracker.snapshot().events.find((event) => event.status === 'queued');
    assert.equal(queued.source, 'B站', '平台 ID 必须优先于文件哈希');
    // 攒视频这类纯查询不得记账
    const beforeQuery = tracker.snapshot().events.length;
    tracker.lookup(scope, [bili]);
    tracker.sourceIds(scope, 'no-such-hash');
    assert.equal(tracker.snapshot().events.length, beforeQuery, '纯查询必须零副作用');
    // 显式提前退出用 recordDedupe 补记
    assert.equal(tracker.recordDedupe(record, [bili], 'bili-job'), true);
    assert.equal(tracker.recordDedupe(null, [bili], 'bili-job'), false, '没有命中记录时不得空记');
    const deduped = tracker.snapshot().events.filter((event) => event.status === 'deduped');
    assert.equal(deduped.length, 1);
    assert.match(deduped[0].note, /B站投稿任务/);
    assert.match(deduped[0].note, /原状态：已排队/);
    // 未知原因也必须收敛成白名单文案，不能把传入的自由文本带进 note
    tracker.recordDedupe(record, [bili], 'evil https://leak.example/?t=1');
    const lastNote = tracker.snapshot().events.filter((event) => event.status === 'deduped')[0].note;
    assert.equal(lastNote.includes('leak.example'), false, '原因参数不能把 URL 带进 note');
    assert.match(lastNote, /发送前占用/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('投递账本：历史落盘的异常 note 收敛成固定文案，不带出 URL', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-ledger-'));
  const file = path.join(dir, 'video-delivery.json');
  const clock = 15_000_000;
  const write = (target, data) => fs.writeFileSync(target, JSON.stringify(data));
  try {
    fs.writeFileSync(file, JSON.stringify({
      records: [],
      sources: [],
      events: [
        { at: clock, status: 'failed', scope: 'group:456', source: 'B站', note: '拉取失败：https://www.bilibili.com/video/BV1secret?p=2' },
        { at: clock, status: 'deduped', scope: 'group:456', source: 'B站', note: '命中已有记录（原状态：sending）' },
        { at: clock, status: 'sent', scope: 'group:456', source: 'B站', note: '' },
      ],
    }));
    const tracker = createVideoDeliveryTracker({ file, now: () => clock, write });
    const events = tracker.snapshot().events;
    const serialized = JSON.stringify(events);
    assert.equal(serialized.includes('bilibili.com'), false, '历史异常内容不得带出原始 URL');
    assert.equal(serialized.includes('BV1secret'), false);
    assert.ok(events.some((event) => event.note === '历史记录'), '异常 note 收敛为历史记录');
    assert.ok(events.some((event) => event.note === ''), '空 note 保持空');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('投递账本：同一次投递只保留最新状态，清除记录保留进行中且不动去重', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-ledger-'));
  const file = path.join(dir, 'video-delivery.json');
  let clock = 20_000_000;
  const write = (target, data) => fs.writeFileSync(target, JSON.stringify(data));
  try {
    const tracker = createVideoDeliveryTracker({ file, now: () => clock, write });
    const scope = 'group:456';
    const source = videoSourceId('https://www.bilibili.com/video/BV1xx411c7mD?p=1');
    clock += 1000;
    const { record } = tracker.claim(scope, [source], 'queued');
    clock += 1000;
    tracker.claim(scope, [source], 'processing', record);
    assert.equal(tracker.snapshot().events.length, 1, '排队→处理中只保留最新一条');
    assert.equal(tracker.snapshot().events[0].status, 'processing');
    clock += 1000;
    tracker.finish(record, { status: 'sent', format: 'mp4', messageId: 'm-2' });
    assert.equal(tracker.snapshot().events.length, 1, '完成后中间态应被最终状态替换');
    assert.equal(tracker.snapshot().events[0].status, 'sent');
    clock += 1000;
    const activeSource = videoSourceId('https://www.bilibili.com/video/BV1yy411c7mE?p=1');
    const active = tracker.claim(scope, [activeSource], 'queued').record;
    assert.ok(active, '新的排队记录应创建');
    const result = tracker.clearEvents();
    assert.equal(result.cleared, 1, '应清除已结束的事件');
    assert.equal(result.kept, 1, '进行中的事件应保留');
    assert.equal(tracker.snapshot().events.length, 1);
    assert.equal(tracker.snapshot().events[0].status, 'queued');
    assert.equal(tracker.lookup(scope, [source]).status, 'sent', '清除事件不得动去重记录');
    assert.equal(tracker.lookup(scope, [activeSource]).status, 'queued', '进行中记录保持原样');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('投递账本：历史无 eventId 的中间态事件在加载时清理', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-ledger-'));
  const file = path.join(dir, 'video-delivery.json');
  const clock = 25_000_000;
  try {
    fs.writeFileSync(file, JSON.stringify({
      records: [],
      sources: [],
      events: [
        { at: clock - 1000, status: 'queued', scope: 'group:456', source: 'B站', note: '' },
        { at: clock - 900, status: 'processing', scope: 'group:456', source: 'B站', note: '' },
        { at: clock - 800, status: 'sent', scope: 'group:456', source: 'B站', note: '' },
      ],
    }));
    const tracker = createVideoDeliveryTracker({ file, now: () => clock, write: (target, data) => fs.writeFileSync(target, JSON.stringify(data)) });
    const events = tracker.snapshot().events;
    assert.equal(events.length, 1, '历史孤立的中间态不应继续占着计数');
    assert.equal(events[0].status, 'sent');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

console.log(failures === 0 ? '\n✅ 交付链路回归通过' : `\n❌ ${failures} 项失败`);
process.exitCode = failures === 0 ? 0 : 1;
