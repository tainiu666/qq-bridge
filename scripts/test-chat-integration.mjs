import test from 'node:test';
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { chatLatency } from '../src/chat-observer.js';
import { pendingQuestions } from '../src/chat-questions.js';
import { planWakeRecovery } from '../src/wake-recovery.js';
import { revisionPlan } from '../src/chat-revision.js';
import { formatMemoryBucketText } from '../src/group-memory.js';
import { createChatLatency } from '../src/chat-latency.js';
import { personaCapsule } from '../src/chat-persona.js';

const key = 'group:456';
const now = Date.now();
const ask = (seq, userId) => ({ seq, userId, isSelf: false, address: 'self', time: now, plain: '几点开始？' });

test('多人的问题分别核对，机器人引用回执没有入站序号，重启不能复答', () => {
  const a = ask(1, 'a'), b = ask(2, 'b');
  const reply = { isSelf: true, inReplyToSeq: 1, time: now };
  assert.deepEqual(pendingQuestions([a, b, { isSelf: true }]), [a, b]);
  assert.deepEqual(pendingQuestions([a, b, reply]), [b]);
  assert.equal(revisionPlan([a, b, reply], { targetSeq: 1, updateSeq: 2 }).action, 'drop');
  const state = { recentMessages: [a,b,reply], unread: [a,b],
    restartWakes: [1,2].map(seq => ({ reason: 'followup', seq, owner: false, due: now })) };
  assert.deepEqual(planWakeRecovery(state, now).keep.map(i => i.seq), [2]);
});

test('人格分层给每类设定留空间；性格、玩笑、临时状态和明确更正分别处理', () => {
  const card = ['## 你是谁', '我是测试员。'.repeat(100), '## 边界', '不代答。', '## 禁忌', '禁止复述。', '## 聊天怎么接', '简短自然。'].join('\n');
  const capsule = personaCapsule(card);
  for (const tag of ['身份','边界','禁忌','口吻']) assert.ok(capsule.includes('【' + tag + '】'));
  const bucket = { activeTopics: ['我喜欢咖啡','我不喜欢咖啡','开玩笑的','暂时在忙'].map((text, i) => ({
    text, participants: ['甲'], createdAt: now - 10800000 + i, lastMentionAt: now
  })), memberImpressions: { 甲: { traits: ['爱开玩笑'] } } };
  const out = formatMemoryBucketText(bucket, { now });
  assert.match(out, /我不喜欢咖啡/);
  assert.match(out, /爱开玩笑/);
  assert.doesNotMatch(out, /我喜欢咖啡|开玩笑的|暂时在忙/);
  assert.equal(bucket.activeTopics.length, 4);
});

test('实际桥接入站：给别人只入上下文，点名快速唤醒，私聊完整问题缩短聚合', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('reserved2');
    const st = h.getSocialV2State(key);
    st.bootstrapSent = false;
    st.wakeConfig = { mode: 'active', infinite: true, triggers: { anyMessage: true, atMention: true }, batchWindowMs: 5000 };
    const send = (id, at) => h.handleIncoming('group', '456', {
      self_id: 333333, group_id: 456, user_id: 7001, message_id: id, sender: { card: '甲' },
      message: [{ type: 'at', data: { qq: String(at) } }, { type: 'text', data: { text: '几点开始？' } }]
    }, h.cfg);
    await send(21, 7002);
    assert.equal(st.recentMessages.at(-1).address, 'other');
    assert.ok(!st.pendingWakeTimer);
    st.bootstrapSent = true;
    assert.equal(h.scheduleCatchupWakeV2(key), null);
    assert.ok(!st.pendingWakeTimer);
    assert.equal(st.unread.length, 1);
    await send(22, 333333);
    assert.equal(st.pendingWakeReason, 'atMention');
    assert.ok(st.pendingWakeInitialMs > 0 && st.pendingWakeInitialMs <= 2000);
    const pk = 'private:123';
    const p = h.getSocialV2State(pk);
    p.bootstrapSent = true;
    const q = h.appendSocialV2Message(pk, '甲', '几点开始？', '几点开始？', false, true, 12);
    h.scheduleWakeV2(pk, 'private', { seq: q.seq, owner: true });
    assert.ok(p.pendingWakeInitialMs >= 650 && p.pendingWakeInitialMs <= 1400);
  } finally { await h.close(); }
});

test('私聊模拟确认后才计入延迟，同一消息只计一次；不输出标识', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('reserved2');
    const pk = 'private:123';
    const q = h.appendSocialV2Message(pk, '甲', '几点？', '几点？', false, true, 97);
    const st = h.getSocialV2State(pk);
    const before = chatLatency.summary().private.total.samples;
    const submitted = chatLatency.summary().private.stages.submit.samples;
    chatLatency.mark(pk, q.seq, 'wake');
    chatLatency.mark(pk, q.seq, 'dispatched', st);
    const receipt = await h.sendMessagesV2(pk, ['明天见','九点'], [], null);
    assert.equal(receipt.sent.length, 2);
    assert.ok(receipt.sent.every(m => m.confirmedAt <= Date.now()));
    assert.equal(chatLatency.summary().private.total.samples, before + 1);
    assert.equal(chatLatency.summary().private.stages.submit.samples, submitted + 1);
    assert.ok(!JSON.stringify(chatLatency.summary()).includes(pk));
    const tiny = createChatLatency({ maxEntries: 0.5 });
    tiny.mark(pk, 1, 'incoming');
    tiny.mark(pk, 2, 'incoming');
    assert.equal(tiny.summary().private.stages.incoming.samples, 1);
  } finally { await h.close(); }
});
