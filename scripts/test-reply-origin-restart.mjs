// 回复来源跨重启回归（真实 bridge 源码 VM + 真实 reply-origin 模块，不发真实 QQ/DSH）：
//   1) 在途轮被重启打断后，来源要从 state/reply-origins.json 认回来（turnId 必须一致）；
//   2) 桌面手打轮绝不落盘、绝不认回（否则等于把桌子上的话倒进群）；
//   3) silent / rejected 投递不落盘也不放行；
//   4) 真实桥接在来源变化后会把白名单字段写到 state/reply-origins.json（不含 token/正文）；
//   5) 重启后重连补发能用落盘 recent 索引认回来源（这正是 2026-11-17 丢正文的现场）；
//   6) 旧版 force 字段须兼容，工具说明仍按来源闸门解释外发。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { createReplyOriginTracker } from '../src/reply-origin.js';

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
const SID = 'session-reply-origin';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const canReplyToQQ = (origin) => Boolean(origin && !origin.silent);

// 一条完整回合的原始事件（和 DSH 真实帧同形：turn/start → user/message(rpcId) → assistant/message → turn/end）。
function turnEvents(turn, { rpcId, text = '回复正文' } = {}) {
  return [
    { type: 'turn/start', data: { turn } },
    ...(rpcId ? [{ type: 'user/message', data: { source: { kind: 'user', rpcId } } }] : []),
    { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text }] } } },
    { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } }
  ];
}

// 把事件流喂给一个 tracker（模拟桥接在重启前走完这一轮的一半）。
function feed(tracker, sessionId, events) {
  let last = null;
  for (const event of events) last = tracker.observe(sessionId, event, ) ?? last;
  return last;
}

await test('重启后在途轮：turnId 一致时从落盘认回来源', async () => {
  const before = createReplyOriginTracker();
  const at = Date.now();
  before.register('rpc-open', { sessionId: SID, at, wakeReason: 'atMention@seq11' });
  before.observe(SID, { type: 'turn/start', data: { turn: 87 } });
  before.observe(SID, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'rpc-open' } } });
  const saved = JSON.parse(JSON.stringify(before.exportState()));
  assert.equal(saved.open[SID]?.turn, '87', '在途轮应被导出');
  assert.equal(saved.open[SID]?.origin?.wakeReason, 'atMention@seq11', 'wakeReason 应保留（收尾兜底要用）');
  assert.ok(!JSON.stringify(saved).includes('agentToken'), '落盘内容不得含 token');

  // —— 进程重启 —— 新 tracker 水合落盘，再用重放结果（origin=null）做合并
  const after = createReplyOriginTracker();
  after.hydrate(saved);
  // 只回放「已开始、未结束」的在途轮：这正是 19:42:15 重启时 DSH 给出的快照形态。
  const openOnly = turnEvents(87, { rpcId: 'rpc-open', text: '' }).slice(0, 2)
    .map((event) => ({ type: 'event', event }));
  const replayed = after.snapshot(SID, openOnly);
  const recovered = after.restore(SID, replayed.open);
  // 认回来源有两条等价路径：落盘 open 同 turnId（recovered='87'），或落盘 pending 让重放
  // 自己命中 rpcId（此时 recovered 为空但 origin 已有效）。断言只认结果：这一轮必须放行。
  assert.ok(canReplyToQQ(after.current(SID)), '重启后该轮仍应放行（这正是群里丢正文的修复点）');
  assert.ok(recovered === '87' || recovered === '', 'recovered 只可能是这两条来源路径之一');
});

await test('在途轮 turnId 不一致时不得认回（防旧 origin 错扣到新轮）', async () => {
  const before = createReplyOriginTracker();
  const at = Date.now();
  before.register('rpc-open', { sessionId: SID, at });
  before.observe(SID, { type: 'turn/start', data: { turn: 87 } });
  before.observe(SID, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'rpc-open' } } });

  const after = createReplyOriginTracker();
  after.hydrate(JSON.parse(JSON.stringify(before.exportState())));
  // 重放显示在途轮已经是 91（重启期间翻过页）：不许拿 87 的 origin 兜底。
  const recovered = after.restore(SID, { id: '91', startedInput: true, origin: null });
  assert.equal(recovered, '', 'turnId 不一致必须不认回');
  assert.equal(canReplyToQQ(after.current(SID)), false, 'turnId 不一致时仍按未确认来源处理');
});

await test('桌面手打轮：不落盘、重启后也不认回', async () => {
  const tracker = createReplyOriginTracker();
  const events = turnEvents(5, { rpcId: 'rpc-from-desktop' }).map((event) => ({ type: 'event', event }));
  const { open } = tracker.snapshot(SID, events);
  tracker.restore(SID, open);
  assert.equal(canReplyToQQ(tracker.current(SID)), false, '未注册的 rpcId 不算 QQ 来源');
  const saved = tracker.exportState();
  assert.equal(saved.open[SID], undefined, '桌面手打轮不得进在途落盘');
  assert.equal(saved.recent[SID], undefined, '桌面手打轮不得进 recent 落盘');

  const after = createReplyOriginTracker();
  after.hydrate(saved);
  after.restore(SID, { id: '5', startedInput: true, origin: null });
  assert.equal(canReplyToQQ(after.current(SID)), false, '重启后也不能把桌面手打轮当 QQ 来源');
});

await test('silent / rejected 投递：不落盘也不放行', async () => {
  const tracker = createReplyOriginTracker();
  const at = Date.now();
  tracker.register('rpc-silent', { sessionId: SID, at, silent: true });
  tracker.observe(SID, { type: 'turn/start', data: { turn: 1 } });
  tracker.observe(SID, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'rpc-silent' } } });
  tracker.observe(SID, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.equal(canReplyToQQ(tracker.current(SID)), false, 'silent 轮不放行');
  const silentState = tracker.exportState();
  const silentRecent = silentState.recent[SID]?.find((item) => item.turn === '1');
  assert.ok(silentRecent, 'silent 轮应带标记留在 recent（补发时靠这个标记继续拦）');
  assert.equal(canReplyToQQ(silentRecent.origin), false, 'silent 标记必须在落盘里保留');

  const rejected = createReplyOriginTracker();
  rejected.register('rpc-rej', { sessionId: SID, at });
  rejected.reject('rpc-rej');
  rejected.observe(SID, { type: 'turn/start', data: { turn: 2 } });
  rejected.observe(SID, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'rpc-rej' } } });
  const endTurn = rejected.observe(SID, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
  assert.equal(endTurn?.origin ?? null, null, '被 reject 的投递不得产生来源');
  assert.equal(rejected.exportState().open[SID], undefined, 'rejected 不落盘');
});

await test('提交前写入待处理来源，拒绝时立即撤销，正文不落盘', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    h.reverse.set(SID, KEY);
    const file = path.join(h.temp, 'state', 'reply-origins.json');
    const read = () => JSON.parse(fs.readFileSync(file, 'utf8')).pending;
    let rpc;
    h.api.sessions.prompt = async ({ requestId }) => {
      rpc = requestId;
      assert.ok(read().some(p => p.rpcId === rpc && p.sessionId === SID));
      assert.ok(!fs.readFileSync(file, 'utf8').includes('private-fixture'));
      return { result: { ok: false } };
    };
    await h.submitBridgePrompt(SID, [{ type: 'text', text: 'private-fixture' }]);
    assert.ok(rpc);
    assert.ok(!read().some(p => p.rpcId === rpc));
  } finally { await h.close(); }
});

await test('真实桥接：来源变化后落盘 state/reply-origins.json（只含白名单字段）', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    h.setMode('reserved2');
    h.state.sessions[KEY] = SID;
    h.state.sessionPolicies[KEY] = h.sessionPolicy(KEY);
    h.reverse.set(SID, KEY);
    const at = Date.now();
    h.replyOrigins.register('rpc-live', { sessionId: SID, at, wakeReason: 'reply@seq22' });
    h.replyOrigins.observe(SID, { type: 'turn/start', data: { turn: 12 } });
    h.replyOrigins.observe(SID, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'rpc-live' } } });
    await sleep(1000); // 去抖 800ms
    const file = path.join(h.temp, 'state', 'reply-origins.json');
    assert.ok(fs.existsSync(file), '应生成 state/reply-origins.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.version, 1);
    assert.equal(saved.open[SID]?.turn, '12', '在途轮应落盘');
    assert.equal(saved.open[SID]?.origin?.wakeReason, 'reply@seq22');
    assert.ok(!JSON.stringify(saved).includes(KEY + '.agentToken'), '不得落 token');
    // 深挖层字段：待处理投递必须真实出现在桥接写出的文件里（不是只有单测里有）。
    assert.ok(Array.isArray(saved.pending), '落盘必须包含 pending 数组');
    assert.ok(saved.pending.some((item) => item.rpcId === 'rpc-live'), '已投递的 rpcId 应进 pending');
  } finally { await h.close(); }
});

await test('真实桥接：重启后重连补发用落盘 recent 认回来源', async () => {
  const seq = (n) => ({ type: 'event', seq: n, event: { type: 'turn/start', data: { turn: 'T' + n } } });
  const body = (n, text) => ({ type: 'event', seq: n, event: { type: 'assistant/message', data: { turn: 'T' + n, message: { content: [{ type: 'text', text }] } } } });
  const end = (n) => ({ type: 'event', seq: n, event: { type: 'turn/end', data: { turn: 'T' + n, reason: { kind: 'completed' } } } });
  const records = [seq(1), body(1, '历史回复'), end(1), seq(2), body(2, '断线期间的回复'), end(2)];
  const run = async (hydrate) => {
    const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
    try {
      h.setMode('chat');
      h.state.sessions[KEY] = SID;
      h.state.sessionPolicies[KEY] = h.sessionPolicy(KEY);
      h.reverse.set(SID, KEY);
      // 先建立交付游标：首个快照必须含一个**已完成**的回合，否则走的是
      // 「无锚点 → 初始化游标、不补发」分支，这个用例就测不到补发链路了。
      await h.handleSessionSnapshot(SID, { records: [seq(1), body(1, '历史回复'), end(1)] });
      assert.deepEqual(h.calls.sent, [], '首次建立游标时不得补发历史回复');
      if (hydrate) {
        // 重启后从落盘 recent 恢复：T2 的来源只有文件里有（submitted 是空的）。
        h.replyOrigins.hydrate({ open: {}, recent: { [SID]: [{ turn: 'T2', at: Date.now(), origin: { sessionId: SID, at: Date.now() } }] } });
      }
      await h.handleSessionSnapshot(SID, { records });
      return h.calls.sent.map((m) => m.text);
    } finally { await h.close(); }
  };

  const without = await run(false);
  assert.deepEqual(without, [], '没有来源记录时不得补发（保持原来的安全语义）');
  const withRecent = await run(true);
  assert.deepEqual(withRecent, ['断线期间的回复'], '有落盘来源时应补发该轮');
});

await test('旧 force 参数兼容，工具说明要求按 QQ 回合判断外发', async () => {
  const file = path.join(process.cwd(), 'src', 'mcp-snowluma-safe.js');
  const source = fs.readFileSync(file, 'utf8');
  for (const tool of ['qq_send_poke', 'qq_send_sticker', 'qq_send_voice', 'qq_sing_song']) {
    const from = source.indexOf("'" + tool + "'");
    assert.ok(from > 0, tool + ' 应存在于 MCP 源文件');
    const rest = source.slice(from);
    const nextTool = rest.indexOf('\nserver.tool(', 1);
    const block = nextTool > 0 ? rest.slice(0, nextTool) : rest;
    assert.match(block, /force: z\.boolean\(\)/, tool + ' schema 必须声明 force');
    assert.match(block, /外发由当前 QQ 回合决定/, tool + ' 不应把 force 解释为授权');
    assert.match(block, /force: force === true/, tool + ' 请求体必须透传 force');
  }
});


// ── 深挖层：重启窗口内跑完的回合（A/B/C 三种丢法） ─────────────────────────
const evStart = (seq, turn) => ({ type: 'event', seq, event: { type: 'turn/start', data: { turn } } });
const evInput = (seq, rpcId) => ({ type: 'event', seq, event: { type: 'user/message', data: { source: { kind: 'user', rpcId } } } });
const evBody = (seq, turn, text) => ({ type: 'event', seq, event: { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text }] } } } });
const evEnd = (seq, turn) => ({ type: 'event', seq, event: { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } } });

async function freshHarness() {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  h.setMode('chat');
  h.state.sessions[KEY] = SID;
  h.state.sessionPolicies[KEY] = h.sessionPolicy(KEY);
  h.reverse.set(SID, KEY);
  return h;
}

await test('B：待处理投递落盘后，重启期间才开始并跑完的轮也能补发', async () => {
  const tracker = createReplyOriginTracker();
  const at = Date.now();
  tracker.register('rpc-restart-window', { sessionId: SID, at, wakeReason: 'atMention@seq30' });
  const saved = JSON.parse(JSON.stringify(tracker.exportState()));
  assert.ok(Array.isArray(saved.pending) && saved.pending.length === 1, '待处理投递必须落盘');
  assert.equal(saved.pending[0].rpcId, 'rpc-restart-window');
  assert.equal(saved.pending[0].wakeReason, 'atMention@seq30');
  assert.ok(!JSON.stringify(saved).includes('token'), 'pending 不得含 token');

  const h = await freshHarness();
  try {
    await h.handleSessionSnapshot(SID, { records: [evStart(1, 'T1'), evBody(2, 'T1', '历史回复'), evEnd(3, 'T1')] });
    assert.deepEqual(h.calls.sent, [], '建立游标时不得补发');
    // 模拟重启：只靠落盘 pending 把 rpcId 装回来（没有 register 记录）
    h.replyOrigins.hydrate(saved);
    await h.handleSessionSnapshot(SID, { records: [
      evStart(1, 'T1'), evBody(2, 'T1', '历史回复'), evEnd(3, 'T1'),
      evStart(4, 'T2'), evInput(5, 'rpc-restart-window'), evBody(6, 'T2', '重启期间跑完的回复'), evEnd(7, 'T2')
    ] });
    assert.deepEqual(h.calls.sent.map((m) => m.text), ['重启期间跑完的回复'], 'pending 命中后必须补发');
  } finally { await h.close(); }
});

await test('B 反证：桌面输入的 rpcId 不在 pending 里，重启后仍不补发', async () => {
  const h = await freshHarness();
  try {
    await h.handleSessionSnapshot(SID, { records: [evStart(1, 'T1'), evBody(2, 'T1', '历史回复'), evEnd(3, 'T1')] });
    h.replyOrigins.hydrate({ open: {}, recent: {}, pending: [{ rpcId: 'rpc-bridge-only', sessionId: SID, at: Date.now() }] });
    await h.handleSessionSnapshot(SID, { records: [
      evStart(1, 'T1'), evBody(2, 'T1', '历史回复'), evEnd(3, 'T1'),
      evStart(4, 'T2'), evInput(5, 'rpc-from-desktop'), evBody(6, 'T2', '桌面上的话'), evEnd(7, 'T2')
    ] });
    assert.deepEqual(h.calls.sent, [], '桌面输入绝不能因为别的 pending 记录被放出去');
  } finally { await h.close(); }
});

await test('A/open 保活：重启前已开始、重启期间才结束的轮，用落盘 open 补发且只补一次', async () => {
  const h = await freshHarness();
  try {
    await h.handleSessionSnapshot(SID, { records: [evStart(1, 'T1'), evBody(2, 'T1', '历史回复'), evEnd(3, 'T1')] });
    h.replyOrigins.hydrate({
      open: { [SID]: { turn: 'T2', startedInput: true, origin: { sessionId: SID, at: Date.now() } } },
      recent: {},
      pending: []
    });
    const records = [
      evStart(1, 'T1'), evBody(2, 'T1', '历史回复'), evEnd(3, 'T1'),
      evStart(4, 'T2'), evBody(6, 'T2', '重启窗口内结束的回复'), evEnd(7, 'T2')
    ];
    await h.handleSessionSnapshot(SID, { records });
    assert.deepEqual(h.calls.sent.map((m) => m.text), ['重启窗口内结束的回复'], '落盘 open 的证据必须能补发');
    await h.handleSessionSnapshot(SID, { records });
    assert.equal(h.calls.sent.length, 1, '消费掉证据后重复快照不得再补发');
  } finally { await h.close(); }
});

await test('C：连着重启两次不丢，consume 之后证据才消失', async () => {
  const before = createReplyOriginTracker();
  const at = Date.now();
  before.register('rpc-open', { sessionId: SID, at });
  before.observe(SID, { type: 'turn/start', data: { turn: 87 } });
  before.observe(SID, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'rpc-open' } } });
  const first = JSON.parse(JSON.stringify(before.exportState()));

  const second = createReplyOriginTracker();
  second.hydrate(first);
  second.restore(SID, { id: '87', startedInput: true, origin: null });
  // 模拟「第二次重启时这一轮已经在 DSH 侧结束」：restore 拿到 open=undefined。
  second.restore(SID, undefined);
  const secondSave = second.exportState();
  assert.equal(secondSave.open[SID]?.turn, '87', '未消费的证据必须继续落盘（否则二次重启就丢）');
  assert.equal(secondSave.open[SID]?.origin?.sessionId, SID);

  assert.equal(second.consume(SID, '99'), false, 'turnId 不一致不得消费');
  assert.equal(second.exportState().open[SID]?.turn, '87');
  assert.equal(second.consume(SID, '87'), true, '同 turnId 应能消费');
  assert.equal(second.exportState().open[SID], undefined, '消费后不再落盘');
});

await test('pending 过期与 rejected：不水合、不命中', async () => {
  const stale = createReplyOriginTracker();
  stale.hydrate({ open: {}, recent: {}, pending: [{ rpcId: 'rpc-stale', sessionId: SID, at: Date.now() - 16 * 60 * 1000 }] });
  const staleSnapshot = stale.snapshot(SID, [evStart(1, 'T1'), evInput(2, 'rpc-stale'), evEnd(3, 'T1')].map((event) => ({ type: 'event', event })));
  assert.equal(canReplyToQQ(staleSnapshot.completed.get('T1')), false, '过期 pending 不得命中');

  const rejected = createReplyOriginTracker();
  rejected.register('rpc-rej', { sessionId: SID, at: Date.now() });
  rejected.reject('rpc-rej');
  assert.equal(rejected.exportState().pending.length, 0, 'rejected 投递不得落盘');
});

await test('恢复来源不能覆盖已观察到的桌面插话', async () => {
  for (const finished of [false, true]) {
    const tracker = createReplyOriginTracker();
    tracker.register('q', { sessionId: SID, at: Date.now() });
    tracker.observe(SID, evStart(1, 'T').event);
    tracker.observe(SID, evInput(2, 'q').event);
    tracker.disconnect();
    const records = [evStart(1, 'T'), evInput(2, 'q'), evInput(3, 'desktop')];
    if (finished) records.push(evEnd(4, 'T'));
    const replay = tracker.snapshot(SID, records);
    tracker.restore(SID, replay.open);
    assert.equal(tracker.current(SID), null);
    if (finished) assert.equal(replay.completed.get('T'), null);
    assert.equal(tracker.exportState().open[SID], undefined);
  }
});

await test('截断快照遇到冲突来源或未确认的桌面输入时不放行', async () => {
  const tracker = createReplyOriginTracker();
  const record = rpcId => ({ turn: 'T', origin: { sessionId: SID, rpcId, at: Date.now() } });
  tracker.hydrate({ open: { [SID]: record('one') }, recent: { [SID]: [record('two')] } });
  assert.equal(tracker.restore(SID, undefined), '');
  assert.equal(tracker.snapshot(SID, [evEnd(1, 'T')]).completed.get('T'), null);
  const legacy = createReplyOriginTracker();
  legacy.hydrate({ recent: { [SID]: [record(undefined)] } });
  assert.equal(legacy.snapshot(SID, [evInput(1, 'desktop'), evEnd(2, 'T')]).completed.get('T'), null);
});

await test('旧版在途记录恢复后保留已处理首条输入的状态', async () => {
  const tracker = createReplyOriginTracker();
  tracker.hydrate({ open: { [SID]: { turn: 'T', startedInput: true, origin: { sessionId: SID } } } });
  const replay = tracker.snapshot(SID, [evStart(1, 'T')]);
  tracker.restore(SID, replay.open);
  assert.equal(tracker.exportState().open[SID].startedInput, true);
});

console.log(failures ? `\n${failures} 个用例失败` : '\n全部通过');
process.exitCode = failures ? 1 : 0;
