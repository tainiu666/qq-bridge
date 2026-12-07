import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const KEY = 'group:456';
const STATE_FILE = 'state/social-v2.json';
const seqs = (items) => Array.from(items, (message) => message.seq);

async function withBridge(run, options = {}) {
  const h = await bridgeHarness(options);
  h.setMode('reserved2');
  try { await run(h, h.getSocialV2State(KEY)); }
  finally { await h.close(); }
}

function append(h, n, text = 'message ' + n) {
  h.appendSocialV2Message(KEY, 'fixture', text, text, false, false, n);
}

function config(context) {
  return { socialV2: { context, proactive: { enabled: false } } };
}

test('最新快照后的自动标读不跨过中间缺口；补看优先补最早的缺口', async () => {
  await withBridge(async (h, st) => {
    for (let i = 1; i <= 5; i++) append(h, i);
    const snapshot = h.buildWakeSnapshotV2(KEY);
    assert.deepEqual(seqs(snapshot.messages), [4, 5]);
    h.noteModelMessagesV2(st, snapshot.messages);
    assert.equal(h.autoAckDisplayedV2(st, KEY), 0);
    assert.deepEqual(seqs(st.unread), [1, 2, 3, 4, 5]);
    assert.equal(h.scheduleCatchupWakeV2(KEY).count, 3);
    assert.deepEqual(seqs(h.buildWakeSnapshotV2(KEY, 'catchup').messages), [1, 2]);
    h.noteModelMessagesV2(st, h.buildWakeSnapshotV2(KEY, 'catchup').messages);
    assert.equal(h.autoAckDisplayedV2(st, KEY), 2);
    assert.deepEqual(seqs(h.buildWakeSnapshotV2(KEY, 'catchup').messages), [3]);
    h.noteModelMessagesV2(st, h.buildWakeSnapshotV2(KEY, 'catchup').messages);
    assert.equal(h.autoAckDisplayedV2(st, KEY), 5);
    assert.equal(h.scheduleCatchupWakeV2(KEY), null);
  }, { config: config({ wakeMessageLimit: 2, unreadLimit: 5 }) });
});

test('未传游标的智能体标读只能确认连续展示过的消息', async () => {
  await withBridge(async (h, st) => {
    append(h, 1);
    append(h, 2);
    h.noteModelMessagesV2(st, [st.unread[0]]);
    assert.equal(h.requestedReadThroughSeqV2(st, {}, true), 1);
    assert.equal(h.requestedReadThroughSeqV2(st, {}, false), null);
  });
});

test('超大群聊上下文空闲时归档，保留未读和睡眠定时器', async () => {
  await withBridge(async (h, st) => {
    const sid = await h.ensureSession(KEY);
    h.setInitialPrompt(KEY, '轮换后还要记得这是天文观测群。');
    await h.dispatchDshFrame({ payload: { type: 'session/event', sessionId: sid, event: {
      type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, usage: { inputTokens: 330000 } }
    } } });
    append(h, 1);
    st.bootstrapSent = true;
    st.wakeConfig.infinite = false;
    st.wakeConfig.sleepUntil = new Date(Date.now() + 60000).toISOString();
    h.setupSleepTimerV2(KEY);
    const sleepTimer = st.sleepTimer;
    const oldToken = st.agentToken;

    for (const active of [sid]) {
      h.v2TurnStartAt.set(active, Date.now());
      await h.rotateOversizedContexts();
      assert.equal(h.state.sessions[KEY], sid, '运行中的群聊不能被打断');
      h.v2TurnStartAt.delete(active);
    }
    await h.rotateOversizedContexts();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.state.sessions[KEY], undefined);
    assert.deepEqual(h.calls.archived, [sid]);
    assert.ok(h.calls.forgotten.includes(sid));
    assert.notEqual(st.agentToken, oldToken);
    assert.equal(st.sleepTimer, sleepTimer);
    assert.equal(st.bootstrapSent, true);
    assert.equal(st.needsSessionBootstrap, true);
    assert.deepEqual(seqs(st.unread), [1]);
    const submit = h.api.sessions.prompt;
    h.api.sessions.prompt = async () => ({ result: { ok: false, error: { code: 'fixture', message: 'rejected' } } });
    assert.equal((await h.deliverPromptNow(KEY, '', { wakeReason: 'atMention@seq1' })).ok, false);
    assert.equal(st.needsSessionBootstrap, true);
    h.api.sessions.prompt = submit;
    await h.sendWakePromptV2(KEY, 'atMention@seq1');
    assert.notEqual(h.calls.prompts.at(-1).sessionId, sid);
    const prompt = h.calls.prompts.at(-1).content[0].text;
    assert.match(prompt, /message 1/);
    assert.match(prompt, /轮换后还要记得这是天文观测群/);
    assert.match(prompt, /称呼群友用昵称，自称小鲸鱼/);
    assert.equal(st.needsSessionBootstrap, false);
    await h.deliverPromptNow(KEY, '', { wakeReason: 'atMention@seq1' });
    assert.doesNotMatch(h.calls.prompts.at(-1).content[0].text, /轮换后还要记得这是天文观测群/);
  }, { files: { 'roles/小鲸鱼.md': '# 小鲸鱼\n称呼群友用昵称，自称小鲸鱼。' } });
});

test('群聊下一轮唤醒在投递前检查 DSH 的上下文', async () => {
  await withBridge(async (h) => {
    const sid = await h.ensureSession(KEY);
    await h.dispatchDshFrame({ payload: { type: 'session/event', sessionId: sid, event: {
      type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, usage: { inputTokens: 210000 } }
    } } });
    append(h, 1, 'new question');
    assert.equal(await h.sendWakePromptV2(KEY, 'atMention@seq1'), 'delivered');
    assert.notEqual(h.calls.prompts.at(-1).sessionId, sid);
    assert.match(h.calls.prompts.at(-1).content[0].text, /new question/);
  });
});

test('补看保存被挤出的正文；重启恢复，拒绝时保留，接受后可以确认', async () => {
  let saved;
  const options = { config: config({ unreadLimit: 1, recentLimit: 1, wakeMessageLimit: 1 }) };
  await withBridge(async (h, st) => {
    append(h, 1, 'older body');
    append(h, 2, 'newer body');
    assert.equal(st.recentMessages.some((m) => m.seq === 1), false);
    assert.equal(h.scheduleCatchupWakeV2(KEY).count, 2);
    assert.deepEqual(seqs(st.pendingCatchup), [1]);
    saved = fs.readFileSync(path.join(h.temp, STATE_FILE), 'utf8');
  }, options);

  await withBridge(async (h, st) => {
    assert.equal(st.pendingCatchup[0].text, 'older body');
    assert.equal(st.catchupNeeded, true);
    h.socialLoopTick();
    assert.equal(st.pendingWakeReason, 'catchup');
    const deliver = () => h.deliverPromptNow(KEY, '', { wakeReason: 'catchup', silent: true });
    const accept = h.api.sessions.prompt;
    h.api.sessions.prompt = async () => ({ result: { ok: false, error: { code: 'fixture', message: 'rejected' } } });
    assert.equal((await deliver()).ok, false);
    assert.deepEqual(seqs(st.pendingCatchup), [1]);
    h.api.sessions.prompt = accept;
    assert.equal((await deliver()).ok, true);
    assert.match(h.calls.prompts.at(-1).content[0].text, /older body/);
    assert.deepEqual(seqs(st.pendingCatchup), [1], '回合里仍可根据消息引用查看详情或媒体');
    assert.deepEqual(seqs(h.buildWakeSnapshotV2(KEY, 'catchup').messages), [2], '已接收的消息不必重复投递');
    assert.equal(h.autoAckDisplayedV2(st, KEY), 1);
    assert.deepEqual(seqs(st.pendingCatchup), []);
    assert.deepEqual(seqs(st.unread), [2]);
  }, { ...options, files: { [STATE_FILE]: saved } });
});

test('坏掉的状态文件保持原样；有效状态按配置保留超过 100 条未读', async () => {
  for (const invalid of ['{"conversations":', '{"conversations":[]}', '{"conversations":{"group:456":{"unread":true}}}']) {
    await withBridge(async (h) => {
      append(h, 1);
      assert.equal(fs.readFileSync(path.join(h.temp, STATE_FILE), 'utf8'), invalid);
    }, { files: { [STATE_FILE]: invalid } });
  }
  const options = { config: config({ unreadLimit: 120 }) };
  let saved;
  await withBridge(async (h) => {
    for (let i = 1; i <= 120; i++) append(h, i);
    saved = fs.readFileSync(path.join(h.temp, STATE_FILE), 'utf8');
  }, options);
  await withBridge(async (_h, st) => {
    assert.equal(st.unread.length, 120);
    assert.equal(st.unread[0].seq, 1);
  }, { ...options, files: { [STATE_FILE]: saved } });
});

test('普通缓冲已经滚掉的消息也能被撤回，补看不会恢复原文', async () => {
  await withBridge(async (h) => {
    append(h, 1, 'withdrawn text');
    append(h, 2);
    assert.equal(h.handleRecallNotice({ notice_type: 'group_recall', group_id: '456', message_id: '1' }), true);
    const [entry] = h.buildWakeSnapshotV2(KEY, 'catchup').messages;
    assert.equal(entry.seq, 1);
    assert.match(entry.text, /已被撤回/);
    assert.doesNotMatch(entry.text, /withdrawn text/);
  }, { config: config({ unreadLimit: 1, recentLimit: 1 }) });
});

test('作息窗口拦下首次唤醒后，下次聊天投递仍带初始提示词', async () => {
  let active = false;
  await withBridge(async (h, st) => {
    h.setInitialPrompt(KEY, 'fixture onboarding note');
    await h.handleIncoming('group', '456', {
      self_id: 999, user_id: 123, message_id: 42,
      sender: { nickname: 'fixture' }, message: [{ type: 'text', data: { text: '大家好' } }]
    }, h.cfg);
    assert.equal(st.bootstrapSent, false);
    assert.equal(st.pendingWakeTimer, null);
    assert.equal(h.calls.prompts.length, 0);
    active = true;
    await h.sendWakePromptV2(KEY, 'catchup:window', { silent: true });
    assert.match(h.calls.prompts[0].content[0].text, /fixture onboarding note/);
    assert.equal(st.bootstrapSent, true);
    await h.deliverPromptNow(KEY, '', { wakeReason: 'admin' });
    assert.doesNotMatch(h.calls.prompts[1].content[0].text, /fixture onboarding note/);
  }, { globals: { activeWindowState: () => ({ active, label: 'fixture', untilNextChangeMs: 60000 }) } });
});
