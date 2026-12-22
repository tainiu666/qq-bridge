// Offline replay. Never connect the private group or the live meme database.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
import { createGroupScheduler } from '../src/group-scheduler.js';
import { groupAddress, groupLinks, inferLikelyAddressee } from '../src/group-context.js';
import { createMessageOutboundPolicy } from '../src/message-outbound-policy.js';
import { bridgeHarness, startFixtureQqTurn } from './audit-bridge-harness.mjs';
import { addMemeWiki, listMemeWiki, memePrefetchText, searchMemeWiki } from '../src/meme-wiki.js';
// 分槽记忆与唤醒配置的纯策略模块：不启动桥接也能验证（见文件末尾那组用例）。
import {
  appendMemory, computeThoughtExpiresAt, emptyMemoryBucket, ensureMemoryBucket,
  formatMemoryBucketText, memoryBucketSnapshot, memoryScopeForToken, normalizeMemoryState
} from '../src/group-memory.js';
import {
  batchWindowMsOf, computeWakeSafety, createDefaultWakeConfig, directedBatchMs, evaluateWakeTrigger,
  hasExplicitEnd, isDirectedWakeReason, isSleepingConfig, isTimerWakeReason, isWakeable, normalizeSpeakerIds,
  ownerSleepCommand, pickWakeTriggers, preSleepWaitBlocked, refreshDefaultWakeConfig, sameWakeConfig,
  shouldUpgradePendingWake,
  slideBatchDelayMs, wakePriority, wakeReasonWithSeq
} from '../src/group-wake.js';

const key = 'group:456';
test('普通唤醒分钟或小时额度已满时，明确点名仍走独立额度', () => {
  const wake = { maxWakePerMinute: 4, maxWakePerHour: 60, maxDirectedPerMinute: 10, maxDirectedPerHour: 60 };
  const triggers = { anyMessage: true, atMention: true, nameMention: true };
  for (const times of [Array(4).fill(Date.now()), Array(60).fill(Date.now() - 90000)]) {
    const st = { wakeTimes: [...times], directedWakeTimes: [], wakeConfig: createDefaultWakeConfig(wake) };
    const { beginWakeV2 } = createGroupScheduler({
      cfg: { socialV2: { wake } }, socialV2: { conversations: new Map([[key, st]]) },
      beforeWake() {}, saveSocialV2State() {}
    });
    const run = input => beginWakeV2(key, st, evaluateWakeTrigger({ triggers, ...input }), { requireDelivery: true }, false);
    assert.equal(run({}).status, 'skipped');
    for (const input of [{ address: 'name' }, { quoteTargetIsSelf: true },
      { event: { self_id: 42, message: [{ type: 'at', data: { qq: '42' } }] } }]) {
      const request = run(input);
      assert.equal(st.directedWakeTimes.length, 1);
      request.rollback();
      assert.equal(st.directedWakeTimes.length, 0);
      assert.deepEqual(st.wakeTimes, times);
    }
    st.directedWakeTimes = Array(10).fill(Date.now());
    assert.equal(run({ address: 'name' }).status, 'skipped');
  }
});
async function fixture(t, options = {}) {
  const h = await bridgeHarness({ ...options, globals: { countMemeWiki: () => 0, memePrefetchText: () => '', ...options.globals } });
  t.after(() => h.close());
  h.setMode('reserved2');
  const st = h.getSocialV2State(key);
  st.bootstrapSent = true;
  st.wakeConfig.batchWindowMs = 30000;
  st.wakeConfig.triggers = { question: true, probability: 1, atMention: true };
  const say = (text, user_id = 123, segments = []) => h.handleIncoming('group', 456, {
    user_id, self_id: 10002, group_id: 456, message_id: 3000 + st.lastUnreadSeq,
    sender: { card: '群员' + user_id }, message: [...segments, { type: 'text', data: { text } }]
  }, h.cfg);
  return { h, st, say };
}
const at = qq => ({ type: 'at', data: { qq: String(qq) } });
const reply = id => ({ type: 'reply', data: { id: String(id) } });

test('互聊不因问句或概率抢答，真正的 @、回复和同时点名保留', async t => {
  const message = user_id => ({ group_id: 456, sender: { user_id }, message: [{ type: 'text', data: { text: '原话' } }] });
  const { h, st, say } = await fixture(t, { fixtures: { messages: { 61: message(789), 62: message(10002) } } });
  await say('你是不是福瑞控', 123, [at(789)]);
  await say('你能不能带我？', 123, [reply(61)]);
  await say('送我', 123, [at(789)]);
  assert.equal(st.pendingWakeTimer, null);
  assert.doesNotMatch(h.buildWakePromptV2(key, 'probability@seq3'), /有人直接找你|先接 seq=|首步直接用/);
  await say('你看看', 123, [reply(62)]);
  assert.equal(st.pendingWakeReason, 'atMention');
  await say('也看看', 789, [at(123), at(10002)]);
  assert.deepEqual(Array.from(h.buildWakeSnapshotV2(key).messages, m => m.address),
    ['other', 'other', 'other', 'self', 'self']);
});

test('大号小号原场景保留前文，普通问句不指定收件人，也不催回主人', async t => {
  const { h, st, say } = await fixture(t);
  st.wakeConfig.triggers.probability = 0;
  await say('原来是群主');
  await say('你大号不是回来了吗');
  await say('插话', 999);
  await say('咋还用小号');
  assert.equal(st.pendingWakeReason, 'question');
  await h.deliverPromptNow(key, '', { wakeReason: 'question@seq2' });
  const text = h.calls.prompts.at(-1).content[0].text;
  assert.match(text, /原来是群主.*你大号不是回来了吗.*插话.*咋还用小号/);
  assert.match(text, /只触发看群/);
  assert.doesNotMatch(text, /有人直接找你|先接 seq=|首步直接用|【接主人的这条消息】/);
  assert.equal(st.unread.at(-1).previousBySender, 2);
});

test('否定点名和禁回要求不会错误触发唤醒', () => {
  for (const text of ['我没问你', '我没问你。', '不是问你', '没叫你', '不用你回', '别插嘴'])
    assert.equal(groupAddress(text, '大肥鱼', true, false), 'declined', text);
  assert.equal(groupAddress('大肥鱼，别回了', '大肥鱼', false, false), 'declined');
  assert.equal(groupAddress('问你呢', '大肥鱼', true, false), 'self', '明确 @ 自己仍是直接消息');
  assert.equal(groupAddress('大肥鱼，问你呢', '大肥鱼', false, false), 'name');
  assert.equal(groupAddress('大肥鱼刚才说的那个', '大肥鱼', false, false), 'discussion');
  assert.equal(groupAddress('我没问你，我问他', '大肥鱼', true, false), 'declined', '否定主语关系由显式 @/引用信息判断');
});

test('明确 @ 自己但正文否定提问对象时记录为 declined 且不唤醒', async t => {
  const { st, say } = await fixture(t);
  await say('我没问你。', 123, [at(10002)]);
  assert.equal(st.unread.at(-1).address, 'declined');
  assert.equal(st.pendingWakeReason ?? null, null);
  await say('问你呢？', 123, [at(10002)]);
  assert.equal(st.pendingWakeReason, 'atMention');
});

test('真实 @ 自己后加称呼和明确拒绝时不唤醒', async t => {
  const { st, say } = await fixture(t);
  await say('大肥鱼，别回了', 123, [at(10002)]);
  assert.deepEqual([st.unread.at(-1).address, st.pendingWakeReason ?? null], ['declined', null]);
  await say('大肥鱼，问你呢', 123, [at(10002)]);
  assert.equal(st.pendingWakeReason, 'atMention');
});

test('连续短补句从最初 @ 别人起算，30 秒内继承，之后不续期', () => {
  const start = 100000;
  const recent = [{ seq: 1, time: start, userId: '789', address: 'other', plain: '你发给我' }];
  for (const offset of [14000, 24000, 30000, 30001]) {
    const now = start + offset;
    const msg = { seq: recent.length + 1, userId: '789', plain: '还有这个', time: now };
    const link = groupLinks(recent, { ...msg, now });
    assert.equal(link.previousAddress, offset <= 30000 ? 'other' : undefined, '距原消息 ' + offset + 'ms');
    recent.push({ ...msg, ...link });
  }
});

test('明确发给别人的短补句保留收件人上下文，但时效、换题或长消息会断链', () => {
  const now = Date.now();
  const prev = { seq: 31, userId: '789', address: 'other', plain: '@k9 我105', time: now - 2000 };
  const link = groupLinks([prev], { userId: '789', plain: '怎么说', now });
  assert.deepEqual(link, { previousBySender: 31, previousAddress: 'other', threadSeq: 31 });
  assert.equal(groupLinks([prev], { userId: '789', plain: '怎么说', now: now + 31000 }).previousBySender, undefined);
  assert.equal(groupLinks([prev], { userId: '789', plain: '怎么说', now: now + 30001 }).previousBySender, undefined);
  assert.equal(groupLinks([prev], { userId: '789', plain: '这是一段明显太长的补充，不能再默认继续沿用刚才那句话里指向别人的收件人', now }).previousBySender, undefined);
  assert.equal(groupLinks([prev], { userId: '789', plain: '换个话题', now }).previousBySender, undefined);
  const follow = { seq: 32, userId: '789', previousBySender: 31, previousAddress: 'other', threadSeq: 31,
    plain: '怎么说', time: now - 1000 };
  assert.deepEqual(groupLinks([prev, follow], { userId: '789', plain: '你定吧', now }),
    { previousBySender: 32, previousAddress: 'other', threadSeq: 31 });
  assert.equal(groupLinks([{ ...prev }, { seq: 32, userId: '456', plain: '插句话', time: now - 1000 }],
    { userId: '789', plain: '怎么说', now }).previousBySender, undefined);
  assert.deepEqual(groupLinks([prev], { userId: '789', replyId: 900, plain: '引用', now }), {});
});

test('短补句延续 @ 别人的收件人，不会因问句或概率唤醒来抢话', async t => {
  const { h, st, say } = await fixture(t);
  await say('@k9 我105', 123, [at(789)]);
  await say('怎么说', 123);
  assert.equal(st.unread.at(-1).previousAddress, 'other');
  assert.equal(st.unread.at(-1).previousBySender, st.unread.at(-2).seq);
  assert.equal(st.pendingWakeReason ?? null, null);
  assert.equal(st.pendingWakeTimer, null);
  const snapshot = h.buildWakeSnapshotV2(key);
  assert.equal(snapshot.messages.at(-1).previousAddress, 'other');
});

test('inferLikelyAddressee：主人对群友的追问不会被当成在问小鲸鱼', () => {
  const now = Date.now();
  const prev = { seq: 10, userId: '123', sender: 'Liberation', address: 'other', replyToSeq: 9,
    plain: '@Eimy_✨ 你这任务这么长吗', text: '...@Eimy_✨ 你这任务这么长吗', time: now - 13 * 60000 };
  const eimy1 = { seq: 11, userId: '789', sender: 'Eimy_✨', plain: '我经常给他无限时间限制', text: '我经常给他无限时间限制', time: now - 7 * 60000 };
  const eimy2 = { seq: 12, userId: '789', sender: 'Eimy_✨', plain: '从40%多到90的进度', text: '从40%多到90的进度', time: now - 6 * 60000 };
  const cur = { seq: 13, userId: '123', sender: 'Liberation', plain: '你用的6.3持续模式吗', text: '你用的6.3持续模式吗', time: now - 10 * 1000 };
  assert.deepEqual(inferLikelyAddressee([prev, eimy1, eimy2, cur], cur, { now }),
    { name: 'Eimy_✨', userId: '789', viaSeq: 10, replies: 2 });
  // 中间小鲸鱼插过话、点名了小鲸鱼、或不是同一个目标，都不能猜
  const selfMsg = { seq: 11, userId: '10002', sender: '小鲸鱼', isSelf: true, plain: '插一句', time: now - 60000 };
  assert.equal(inferLikelyAddressee([prev, selfMsg, eimy2, cur], cur, { now }), null);
  assert.equal(inferLikelyAddressee([prev, eimy1, { ...cur, address: 'self' }], { ...cur, address: 'self' }, { now }), null);
  assert.equal(inferLikelyAddressee([prev, eimy1, { seq: 12, userId: '888', sender: '路人', plain: '路过', time: now - 1000 }, cur], cur, { now }), null);
  assert.equal(inferLikelyAddressee([prev, eimy1, eimy2, { ...cur, time: now + 31 * 60000 }], { ...cur, time: now + 31 * 60000 }, { now }), null);
});

test('主人在群里问 Eimy 的追问：快照标出 likelyAddressee，非定向唤醒先判收件人', async t => {
  const { h, st } = await fixture(t);
  st.wakeConfig.triggers.probability = 0;
  const send = (text, userId, card, segments = []) => h.handleIncoming('group', 456, {
    user_id: userId, self_id: 10002, group_id: 456, message_id: 9500 + st.lastUnreadSeq,
    sender: { card }, message: [...segments, { type: 'text', data: { text } }],
  }, h.cfg);
  await send('你这任务这么长吗', 123, 'Liberation', [at(789)]);
  await send('我经常给他无限时间限制去研究一下东西', 789, 'Eimy_✨');
  await send('从之前的算法优化40%多到90的进度', 789, 'Eimy_✨');
  await send('你用的6.3持续模式吗', 123, 'Liberation');
  const cur = st.unread.at(-1);
  assert.equal(cur.address, undefined, '没 @ 没引用，不能武断标成别人');
  assert.equal(cur.isOwner, true, '主持人身份仍保留');
  const snapshot = h.buildWakeSnapshotV2(key, `question@seq${cur.seq}`);
  const view = snapshot.messages.find(m => m.seq === cur.seq);
  assert.equal(view.likelyAddressee, 'Eimy_✨');
  assert.match(view.addresseeNote, /不是问你/);
  const prompt = h.buildWakePromptV2(key, `question@seq${cur.seq}`);
  assert.match(prompt, /只触发看群/);
  assert.match(prompt, /先判收件人·硬约束/);
  assert.match(prompt, /isOwner:true 只表示发言人是主人，不代表他在叫你/);
  assert.doesNotMatch(prompt, /先接 seq=|桥接已确认对方是主人|【接主人的这条消息】/);
});

async function sending(t, socialV2 = {}, globals = {}) {
  const { h, st } = await fixture(t, { config: { sendDelayMs: 0, socialV2 }, globals });
  const server = h.startConsoleServer();
  if (!server.listening) await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await startFixtureQqTurn(h, key);
  const append = (text, id = 123, address = null) => h.appendSocialV2Message(key, '群员' + id,
    text, text, false, id === 123, String(8800 + st.lastUnreadSeq), [], id, [], false, address);
  const request = async (route, body) => {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/socialV2/' + route, {
      headers: { 'x-console-token': 'fixture-console-token', 'x-agent-token': st.agentToken, 'content-type': 'application/json' },
      ...body && { method: 'POST', body: JSON.stringify({ key, ...body }) }
    });
    return { status: res.status, ...await res.json() };
  };
  const send = (targetSeq, messages) => request('send-message', { targetSeq, messages, gapMode: 'fixed', gapMs: 0 });
  return { h, st, append, send, request, count: () => h.calls.http.filter(c => c.url.endsWith('/send_group_msg')).length };
}

test('乙对丙的补句“别发了”不拦截给甲的回复', async t => {
  const { st, append, send, request, count } = await sending(t);
  append('你吃饭没', 123);
  await request('unread?key=' + key);
  append('你发给我', 777, 'other');
  append('别发了', 777);
  assert.equal(st.unread.at(-1).previousAddress, 'other');
  const result = await send(1, '吃了');
  assert.deepEqual([result.status, result.sent, count()], [200, 1, 1], result.code);
  assert.equal(st.recentMessages.at(-1).inReplyToSeq, 1);
});

test('目标撤回时整批取消并退额，向调用方保留撤回原因', async t => {
  const { h, st, append, send, count } = await sending(t);
  append('这条随后撤回');
  const { messageId, seq } = st.unread.at(-1);
  assert.equal(h.handleRecallNotice({ notice_type: 'group_recall', group_id: 456, message_id: messageId }), true);
  const result = await send(seq, ['第一条', '第二条']);
  assert.equal(result.status, 409);
  assert.equal(result.code, 'qq_target_recalled');
  assert.equal(result.sent, 0);
  assert.equal(count(), 0);
  assert.equal(st.sendTimes.length, 0);
});

test('1% 改 3% 时整批不发、不消耗额度、不冒充已读，补读后只发送新回复', async t => {
  const { st, append, send, request, count } = await sending(t);
  append('这个吃了百分之1周额度吧');
  await request('unread?key=' + key);
  append('百分之3最后是 校验了一下');
  const r = await send(1, ['才吃一个点', '饭量算克制的']);
  assert.equal(r.status, 409);
  assert.equal(r.code, 'qq_context_changed');
  assert.deepEqual(r.reread, { tool: 'qq_get_unread_messages', args: { afterSeq: 1, limit: 30 }, targetSeq: 1, autoReplay: false });
  assert.equal(r.sent, 0);
  assert.equal(count(), 0);
  assert.equal(st.sendTimes.length, 0);
  assert.equal(st.modelSeenSeqs.has(2), false);
  assert.equal((await request('unread?key=' + key + '&afterSeq=1')).readThroughSeq, 2);
  assert.equal((await send(2, '校验完是三个点')).sent, 1);
  assert.equal(count(), 1);
  assert.equal(st.recentMessages.at(-1).inReplyToSeq, 2);
});

test('建模纠正会退回旧草稿，普通插话和对别人的话不阻塞', async t => {
  const { append, send, request, count } = await sending(t);
  append('666');
  await request('unread?key=' + key);
  append('偷懒搞生图模型去了', 999);
  append('人家是建模', 999);
  assert.equal((await send(1, '夸一句我能记一天')).updateSeq, 3);
  assert.equal(count(), 0);
  await request('unread?key=' + key);
  append('人家是学文的', 777);
  append('你吃饭了吗', 777, 'self');
  append('先别发', 999, 'other');
  assert.equal((await send(3, '看清了，是建模')).sent, 1);
});

test('排队期间收到更正，先前已开送的批次完整送完，后面整批取消', async t => {
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let count = 0;
  const { h, st } = await fixture(t, {
    config: { sendDelayMs: 0 },
    globals: { fetch: async url => {
      if (String(url).endsWith('/send_group_msg')) {
        count++;
        entered.resolve();
        await gate.promise;
      }
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 5100 + count } }) };
    } }
  });
  const append = (s, id) => h.appendSocialV2Message(key, '甲', s, s, false, false, id, [], '999');
  append('用掉一个点', '111');
  st.modelSeenSeqs.add(1);
  const audience = { seq: 1, userId: '999' };
  const send = messages => h.sendMessagesV2(key, messages, [0], null, null, audience);
  const first = send(['收到', '我看看']);
  await entered.promise;
  const queued = send(['一个点', '很省']);
  append('三个点才对', '112');
  gate.resolve();
  assert.equal((await first).sent.length, 2);
  await assert.rejects(queued, { code: 'qq_context_changed', updateSeq: 2 });
  assert.equal(count, 2);
  st.modelSeenSeqs.add(2);
  assert.equal((await send(['三个点'])).sent.length, 1);
});

// 用真实节流策略，在它等待时注入群事件，避免依赖机器快慢或真实网关。
async function pacedSending(t, warmup) {
  let clock = 100000;
  const duringWait = [];
  const fixture = await sending(t, {
    send: { burstIntervalMinMs: 0 },
    voice: { enabled: true },
    qqPacing: { enabled: true, sendGapMinMs: 250, sendGapMaxMs: 250, voiceGapMinMs: 250, voiceGapMaxMs: 250 }
  }, {
    createMessageOutboundPolicy: deps => createMessageOutboundPolicy({
      ...deps, now: () => clock,
      sleep: async ms => {
        clock += ms;
        duringWait.shift()?.();
      }
    }),
    resolveSticker: async stem => ({ stem }),
    ensureStickerFile: async () => stickerFile,
    createVoiceSynthesis: () => ({ synthesizeVoiceForV2: async () => ({ path: 'fixture.wav' }) }),
    inspectAudio: async () => ({ ok: true })
  });
  const { h, st, send, append, request } = fixture;
  h.setSelfIdentity('fixture', 10002);
  const stickerFile = path.join(h.temp, 'fixture.gif');
  writeFileSync(stickerFile, Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
  assert.equal((await send(undefined, warmup)).sent, 1);
  append('用掉一个点');
  const { seq, messageId } = st.unread.at(-1);
  await request('unread?key=' + key);
  const recall = () => h.handleRecallNotice({ notice_type: 'group_recall', group_id: 456, message_id: messageId });
  return { ...fixture, seq, duringWait, recall };
}

for (const [kind, warmup, first] of [
  ['文字', '暖场', '一个点'],
  ['表情', '[sticker:笑]', '[sticker:笑][sticker:赞]'],
  ['语音', '[voice:暖场]', '[voice:一个点][voice:很省]']
]) {
  for (const code of ['qq_context_changed', 'qq_target_recalled']) {
    test('首条' + kind + '节流期间整批取消并退额 ' + code, async t => {
      const { st, send, append, request, count, seq, duringWait, recall } = await pacedSending(t, warmup);
      const correction = code === 'qq_context_changed';
      duringWait.push(correction ? () => append('三个点才对') : recall);
      const result = await send(seq, [first, '很省']);
      assert.equal(duringWait.length, 0);
      assert.deepEqual([result.status, result.code, result.sent], [409, code, 0]);
      assert.deepEqual([count(), st.sendTimes.length], [1, 1], '只有暖场消息已发且占用额度');
      if (correction) {
        assert.equal(result.updateSeq, seq + 1);
        assert.equal(st.modelSeenSeqs.has(result.updateSeq), false);
        await request('unread?key=' + key);
        assert.equal((await send(result.updateSeq, '原来是三个点')).sent, 1);
        assert.equal(count(), 2);
      }
    });
  }
}

test('首条节流期间的无关插话放行，第二条等待期间的更正保留已开送批次', async t => {
  const { send, append, count, seq, duringWait } = await pacedSending(t, '暖场');
  duringWait.push(() => append('吃饭啦', 777), () => append('三个点才对'));
  const result = await send(seq, ['一个点', '很省']);
  assert.equal(duringWait.length, 0);
  assert.deepEqual([result.status, result.sent, count()], [200, 2, 3]);
});

test('只开放近期消息时可补读，滚出未读的旧消息不会重复拦截', async t => {
  const { append, send, request, count } = await sending(t, { tools: { getUnread: false }, context: { unreadLimit: 1 } });
  append('low都比鱼高很多');
  await request('recent?key=' + key);
  append('low价格比鱼低');
  const blocked = await send(1, '我便宜');
  assert.match(blocked.error, /qq_get_recent_messages/);
  assert.equal(count(), 0);
  await request('recent?key=' + key);
  append('插话', 789);
  await request('recent?key=' + key);
  assert.equal((await send(1, '看清了，low价格更低')).sent, 1);
});

async function withMemeDb(t, run) {
  const { h } = await fixture(t);
  const old = process.env.QQB_MEMEWIKI_DB;
  process.env.QQB_MEMEWIKI_DB = path.join(h.temp, 'memes.db');
  try {
    writeFileSync(process.env.QQB_MEMEWIKI_DB, '');
    await run();
  } finally {
    if (old === undefined) delete process.env.QQB_MEMEWIKI_DB;
    else process.env.QQB_MEMEWIKI_DB = old;
  }
}

test('自动查梗只认精确标题或唯一别名，手动搜索保留模糊匹配', t =>
  withMemeDb(t, () => {
    for (const [title, aliases, summary] of [
      ['我是学生能送我吗', '', '确实'], ['好吃的猴头', '', '呵呵'],
      ['哈基米', '猫咪、HJM,同名', '例子'], ['第二条', '同名', '例子']
    ]) assert.ok(addMemeWiki({ title, aliases, summary }).ok);
    for (const s of ['送我', '好吃', '呵呵', '确实', '同名', '送我是什么意思', '%%'])
      assert.equal(memePrefetchText(s), '', s);
    for (const s of ['哈基米', '猫咪', 'hjm', '这个哈基米是什么梗？', '猫咪是什么意思', '猫咪什么梗'])
      assert.match(memePrefetchText(s), /词库已有「哈基米」/, s);
    assert.ok(searchMemeWiki('送我').length);
  }));

test('引号内的“吗”属于梗名，不能套用去掉尾字后的另一词条', t =>
  withMemeDb(t, () => {
    for (const title of ['我是学生能送我吗', '我是学生能送我']) {
      assert.ok(addMemeWiki({ title, summary: title }).ok);
    }
    assert.match(memePrefetchText('我是学生能送我吗'), /词库已有「我是学生能送我吗」/);
    assert.match(memePrefetchText('「我是学生能送我吗」是什么梗？'), /词库已有「我是学生能送我吗」/);
  }));

test('标题里的逗号不能当作别名分隔符', t =>
  withMemeDb(t, () => {
    assert.ok(addMemeWiki({ title: '不是，哥们', summary: '例子' }).ok);
    assert.equal(memePrefetchText('哥们'), '');
    assert.match(memePrefetchText('不是，哥们'), /词库已有「不是，哥们」/);
    assert.match(memePrefetchText('「不是，哥们」是什么梗？'), /词库已有「不是，哥们」/);
  }));

test('别名分隔符两侧有空格仍需识别重名，不自动选第一条', t =>
  withMemeDb(t, () => {
    assert.ok(addMemeWiki({ title: '甲词条', aliases: '喵咪,同名', summary: '甲' }).ok);
    assert.ok(addMemeWiki({ title: '乙词条', aliases: '别称, 同名 ,小猫', summary: '乙' }).ok);
    assert.equal(searchMemeWiki('同名').length, 2);
    assert.match(memePrefetchText('小猫'), /词库已有「乙词条」/);
    assert.equal(memePrefetchText('同名'), '');
  }));

for (const symbol of ['%', '_']) {
  test('查梗与控制台按字面搜索 ' + symbol + '，保留正常子串匹配', t =>
    withMemeDb(t, () => {
      const title = '测试' + symbol + '词条';
      for (const name of [title, '测试其他词条']) {
        assert.ok(addMemeWiki({ title: name, summary: '例子' }).ok);
      }
      assert.equal(searchMemeWiki('测试').length, 2);
      const page = listMemeWiki({ q: symbol });
      assert.deepEqual({
        search: searchMemeWiki(symbol).map(row => row.title),
        list: page.items.map(row => row.title), total: page.total,
      }, { search: [title], list: [title], total: 1 });
    }));
}

// ── 分槽记忆与唤醒配置的纯策略模块（src/group-memory.js / src/group-wake.js） ─────────────
// 这一段不经过桥接、不连 QQ、不起定时器：只钉规则本身（分槽隔离、上限、过期三态、
// 触发顺序、批量窗口）。桥接那边的入口名保持不变，改规则必须同时过这里和桥接回归。

const memoryState = () => ({ memory: { owner: { activeTopics: [], pendingThoughts: [], memberImpressions: {} }, guest: { activeTopics: [], pendingThoughts: [], memberImpressions: {} } } });

test('旧格式记忆只落群友槽，proto 脏键与脏条目被丢弃', () => {
  const legacy = normalizeMemoryState({
    activeTopics: [{ text: '旧话题' }, { text: '  ' }, null],
    pendingThoughts: [{ text: '旧想法' }],
    memberImpressions: JSON.parse('{"__proto__":{"traits":["x"]},"群友甲":{"traits":["话多"]},"空值":null}')
  });
  assert.deepEqual(legacy.owner, { activeTopics: [], pendingThoughts: [], memberImpressions: {} });
  assert.deepEqual(legacy.guest.activeTopics, [{ text: '旧话题' }]);
  assert.deepEqual(legacy.guest.pendingThoughts, [{ text: '旧想法' }]);
  assert.deepEqual(Object.keys(legacy.guest.memberImpressions), ['群友甲']);
  const fresh = normalizeMemoryState({ memory: { owner: { activeTopics: [{ text: '甲' }] } } });
  assert.deepEqual([fresh.owner.activeTopics, fresh.guest.activeTopics], [[{ text: '甲' }], []]);
});

test('两槽记忆互不串味，智能体令牌只能落到群友槽', () => {
  const st = memoryState();
  const now = 1_800_000_000_000;
  appendMemory(st, 'activeTopic', '只对主人说的事', {}, 'owner', { now });
  assert.deepEqual(ensureMemoryBucket(st, 'guest').activeTopics, []);
  appendMemory(st, 'activeTopic', '群友说的事', {}, 'guest', { now });
  assert.deepEqual(ensureMemoryBucket(st, 'owner').activeTopics.map(t => t.text), ['只对主人说的事']);
  assert.equal(memoryScopeForToken('agent-token', 'owner'), 'guest', '令牌派生槽优先于显式 scope');
  assert.equal(memoryScopeForToken('', 'owner'), 'owner');
  assert.equal(memoryScopeForToken('   ', ' BUILD '), 'guest');
  assert.equal(memoryScopeForToken(undefined, 'GUEST'), 'guest');
});

test('话题去重、参与者上限与 20 条硬上限', () => {
  const st = memoryState();
  const now = 1_800_000_000_000;
  appendMemory(st, 'activeTopic', '同一件事', { participants: ['甲', '乙'] }, 'guest', { now });
  appendMemory(st, 'activeTopic', '同一件事', { participants: ['乙', '丙'], pendingQuestion: '后来呢' }, 'guest', { now: now + 60_000 });
  const [topic] = ensureMemoryBucket(st, 'guest').activeTopics;
  assert.deepEqual(topic.participants, ['甲', '乙', '丙']);
  assert.equal(topic.pendingQuestion, '后来呢');
  assert.equal(topic.lastMentionAt, now + 60_000);
  for (let i = 0; i < 30; i++) appendMemory(st, 'activeTopic', '话题' + i, {}, 'guest', { now: now + i });
  const topics = ensureMemoryBucket(st, 'guest').activeTopics;
  assert.equal(topics.length, 20);
  assert.equal(topics.at(-1).text, '话题29');
  assert.equal(topics[0].text, '话题10');
  appendMemory(st, 'activeTopic', 'x'.repeat(300), {}, 'guest', { now });
  assert.equal(ensureMemoryBucket(st, 'guest').activeTopics.at(-1).text.length, 200);
});

test('待说未说的过期三态：缺省两小时、0 永不过期、负数立即作废', () => {
  const now = 1_800_000_000_000;
  assert.equal(computeThoughtExpiresAt(undefined, now), now + 2 * 60 * 60 * 1000);
  assert.equal(computeThoughtExpiresAt('', now), now + 2 * 60 * 60 * 1000);
  assert.equal(computeThoughtExpiresAt('abc', now), now + 2 * 60 * 60 * 1000);
  assert.equal(computeThoughtExpiresAt(0, now), 0);
  assert.equal(computeThoughtExpiresAt(-5, now), now - 1000);
  assert.equal(computeThoughtExpiresAt(60000, now), now + 60000);
  const st = memoryState();
  appendMemory(st, 'pendingThought', '永不过期', { expiresAtMs: 0, motivation: '好奇' }, 'guest', { now });
  appendMemory(st, 'pendingThought', '立刻作废', { expiresAtMs: -1 }, 'guest', { now });
  appendMemory(st, 'pendingThought', '两小时后', {}, 'guest', { now });
  const rendered = formatMemoryBucketText(ensureMemoryBucket(st, 'guest'), { now });
  assert.equal(ensureMemoryBucket(st, 'guest').pendingThoughts[0].expiresAt, 0);
  assert.match(rendered, /永不过期（好奇）/);
  assert.match(rendered, /两小时后/);
  assert.doesNotMatch(rendered, /立刻作废/);
  assert.equal(ensureMemoryBucket(st, 'guest').pendingThoughts.find(t => t.text === '两小时后').expiresAt, now + 2 * 60 * 60 * 1000);
});

test('对群友的印象：非法目标拒绝写入、traits 去重限长、超上限淘汰最久未互动', () => {
  const st = memoryState();
  const now = 1_800_000_000_000;
  assert.equal(appendMemory(st, 'memberImpression', '坏', { target: '__proto__' }, 'guest', { now }), false);
  assert.equal(appendMemory(st, 'memberImpression', '坏', { target: '  ' }, 'guest', { now }), false);
  appendMemory(st, 'memberImpression', '话多', { target: '甲' }, 'guest', { now });
  appendMemory(st, 'memberImpression', '话多', { target: '甲' }, 'guest', { now: now + 1 });
  appendMemory(st, 'memberImpression', 'y'.repeat(80), { target: '甲' }, 'guest', { now: now + 2 });
  const ga = ensureMemoryBucket(st, 'guest').memberImpressions['甲'];
  assert.deepEqual([ga.interactionCount, ga.traits.length, ga.traits[1].length], [3, 2, 50]);
  for (let i = 0; i < 60; i++) appendMemory(st, 'memberImpression', '标签', { target: '群友' + i }, 'guest', { now: now + 100 + i });
  const impressions = ensureMemoryBucket(st, 'guest').memberImpressions;
  assert.equal(Object.keys(impressions).length, 50);
  assert.equal(impressions['甲'], undefined);
  assert.ok(impressions['群友59']);
});

test('落盘快照只保留每类最后 50 条且不留内存别名', () => {
  const st = memoryState();
  for (let i = 0; i < 60; i++) ensureMemoryBucket(st, 'guest').activeTopics.push({ text: '话题' + i, lastMentionAt: 1 });
  const snap = memoryBucketSnapshot(st, 'guest');
  assert.equal(snap.activeTopics.length, 50);
  assert.deepEqual([snap.activeTopics[0].text, snap.activeTopics.at(-1).text], ['话题10', '话题59']);
  snap.activeTopics.push({ text: '外来' });
  assert.equal(ensureMemoryBucket(st, 'guest').activeTopics.length, 60);
});

test('记忆渲染：三类各自最多 10 条、2 小时前标已搁置、空桶为空串', () => {
  const now = 1_800_000_000_000;
  assert.equal(formatMemoryBucketText(emptyMemoryBucket(), { now }), '');
  const bucket = emptyMemoryBucket();
  for (let i = 0; i < 12; i++) bucket.activeTopics.push({ text: '话题' + i, lastMentionAt: now - 60000 });
  bucket.activeTopics.push({ text: '老话题', lastMentionAt: now - 3 * 60 * 60 * 1000 });
  bucket.pendingThoughts.push({ text: '想说的', motivation: '好奇' }, { text: '过期', expiresAt: now - 1 });
  bucket.memberImpressions['甲'] = { traits: ['话多', '爱开玩笑'], interactionCount: 3 };
  bucket.memberImpressions['乙'] = { traits: [], interactionCount: 0 };
  const text = formatMemoryBucketText(bucket, { now });
  // 12 条普通话题 + 1 条搁置话题，只渲染最后 10 条 → 其中 9 条以「- 话题」开头。
  assert.equal(text.split('\n').filter(l => l.startsWith('- 话题')).length, 9);
  assert.match(text, /- 老话题（已搁置）（180分钟前）/);
  assert.match(text, /- 话题3（/);
  assert.doesNotMatch(text, /- 话题2（/);
  assert.match(text, /- 想说的（好奇）/);
  assert.doesNotMatch(text, /过期/);
  assert.match(text, /- 甲：话多、爱开玩笑（互动 3 次）/);
  assert.match(text, /- 乙：暂无记录（互动 0 次）/);
  const tagged = formatMemoryBucketText({ activeTopics: [{ text: '清洗我', lastMentionAt: now }], pendingThoughts: [], memberImpressions: {} }, { now, sanitize: v => '@@L@@' + v + '@@R@@' });
  assert.match(tagged, /- @@L@@清洗我@@R@@/);
});

test('唤醒名单只留合法 QQ 号，triggers 只认已知键', () => {
  assert.deepEqual(normalizeSpeakerIds(undefined), []);
  assert.deepEqual(normalizeSpeakerIds('789, 456 123'), ['789', '456', '123']);
  assert.deepEqual(normalizeSpeakerIds([789, '0', '007', null, {}, 'x', '42']), ['789', '42']);
  assert.equal(normalizeSpeakerIds(Array.from({ length: 30 }, (_, i) => String(1000 + i))).length, 20);
  assert.deepEqual(pickWakeTriggers({ atMention: false, 垃圾键: 'x', probability: 0.4 }, { atMention: true, question: true }),
    { atMention: false, question: true, probability: 0.4 });
  assert.deepEqual(Object.keys(pickWakeTriggers({ speakerIds: [] }, {})), ['speakerIds']);
});

test('默认唤醒配置受 config 推荐值约束，定时截止可被注入的随机数钉死', () => {
  const now = 1_800_000_000_000;
  assert.deepEqual(createDefaultWakeConfig({}, { now, random: () => 0 }), {
    mode: 'diving', infinite: true, sleepUntil: null,
    triggers: { atMention: true, nameMention: true, speakerIds: [], keywords: [], question: true, poke: true, anyMessage: false, probability: 0 },
    batchWindowMs: 5000, lastWakeAt: 0, wakeCount: 0, noActionCount: 0, confirmedAt: 0, confirmedBy: 'default'
  });
  const finite = createDefaultWakeConfig({ recommendedDefaultInfinite: false, recommendedSleepMinMs: 900000, recommendedSleepMaxMs: 900000, sleepMinMs: 5000 }, { now: 0, random: () => 0 });
  assert.deepEqual([finite.infinite, finite.sleepUntil], [false, new Date(900000).toISOString()]);
  assert.equal(createDefaultWakeConfig({ batchWindowMs: 10 }, { random: () => 0 }).batchWindowMs, 1000);
  const active = createDefaultWakeConfig({ defaultMode: 'active', recommendedKeywords: ['猫', 5], recommendedProbability: 3 }, { random: () => 0 });
  assert.deepEqual([active.mode, active.triggers.anyMessage, active.triggers.keywords, active.triggers.probability], ['active', true, ['猫', '5'], 1]);
});

test('只刷新仍用默认配置的会话，显式设置过的不会被换回默认值', () => {
  const at = 0;
  const makeDefault = () => createDefaultWakeConfig({ recommendedDefaultInfinite: false, recommendedSleepMinMs: 1000, recommendedSleepMaxMs: 1000 }, { now: at, random: () => 0 });
  const explicit = { wakeConfig: { ...createDefaultWakeConfig({}, { now: at, random: () => 0 }), confirmedBy: 'ai', mode: 'active' } };
  assert.equal(refreshDefaultWakeConfig(explicit, { makeDefault }), false);
  assert.deepEqual([explicit.wakeConfig.confirmedBy, explicit.wakeConfig.mode], ['ai', 'active']);
  const auto = {
    wakeConfig: {
      ...createDefaultWakeConfig({}, { now: at, random: () => 0 }),
      confirmedBy: 'default', infinite: false, sleepUntil: '2030-01-01T00:00:00.000Z', wakeCount: 4, lastWakeAt: 9
    }
  };
  assert.equal(refreshDefaultWakeConfig(auto, { makeDefault }), true);
  assert.deepEqual(
    [auto.wakeConfig.confirmedBy, auto.wakeConfig.sleepUntil, auto.wakeConfig.wakeCount, auto.wakeConfig.lastWakeAt],
    ['default', '2030-01-01T00:00:00.000Z', 4, 9], '未到期的截止时刻不该被刷新顶掉');
  assert.equal(refreshDefaultWakeConfig(auto, { makeDefault, resetDeadline: true }), true);
  assert.equal(auto.wakeConfig.sleepUntil, new Date(1000).toISOString());
});


test('配置语义比较忽略运行态，防永眠判据与唤醒安全性自洽', () => {
  const base = createDefaultWakeConfig({}, { now: 0, random: () => 0 });
  assert.equal(sameWakeConfig(base, { ...base, lastWakeAt: 9, wakeCount: 3, noActionCount: 1, confirmedAt: 7, confirmedBy: 'ai' }), true);
  assert.equal(sameWakeConfig(base, { ...base, triggers: { ...base.triggers, probability: 0.2 } }), false);
  assert.equal(sameWakeConfig(base, { ...base, triggers: { ...base.triggers, keywords: ['猫'] } }), false);
  assert.equal(sameWakeConfig(base, { ...base, sleepUntil: '2030-01-01T00:00:00.000Z' }), false);
  assert.equal(sameWakeConfig(null, base), false);
  assert.equal(isSleepingConfig(base), true);
  assert.equal(isSleepingConfig({ mode: 'active', triggers: {} }), false);
  assert.equal(isSleepingConfig({ mode: 'diving', triggers: { anyMessage: true } }), false);
  assert.equal(isWakeable({ mode: 'diving', infinite: true, sleepUntil: null, triggers: {} }), false);
  assert.equal(isWakeable({ mode: 'diving', infinite: true, sleepUntil: null, triggers: { keywords: ['猫'] } }), true);
  assert.equal(isWakeable({ mode: 'diving', infinite: false, sleepUntil: '2030-01-01T00:00:00.000Z', triggers: {} }), true);
  assert.equal(isWakeable({ mode: 'diving', infinite: false, sleepUntil: '2000-01-01T00:00:00.000Z', triggers: {} }), false);
  const noTriggers = computeWakeSafety({}, { now: 1_800_000_000_000 });
  assert.deepEqual([noTriggers.hard, noTriggers.soft, noTriggers.guaranteed, noTriggers.stale], [false, false, false, true]);
  const full = computeWakeSafety({ mode: 'diving', infinite: true, confirmedAt: 1_800_000_000_000, triggers: { atMention: true } }, { now: 1_800_000_000_000 });
  assert.deepEqual([full.hard, full.guaranteed, full.stale], [true, true, false]);
  assert.equal(computeWakeSafety({ triggers: { probability: 0.5 } }).soft, true);
});

test('沉睡前观察闸门只认她自己等过，主人说「睡吧」直接放行', () => {
  const quiet = { recentMessages: [{ isSelf: false, text: '随便聊聊' }] };
  assert.equal(preSleepWaitBlocked(quiet, { socialV2Config: { wake: { preSleepWaitEnabled: false } } }), false);
  assert.equal(preSleepWaitBlocked(quiet, { waitToolEnabled: false }), false);
  assert.equal(preSleepWaitBlocked(quiet, { socialV2Config: { wake: {} } }), true);
  assert.equal(preSleepWaitBlocked({ ...quiet, preSleepWaitSatisfiedAt: 100, lastIncomingAt: 50 }), false);
  assert.equal(preSleepWaitBlocked({ ...quiet, preSleepWaitSatisfiedAt: 100, lastIncomingAt: 150 }), true);
  assert.equal(preSleepWaitBlocked({ ...quiet, preSleepWaitObservedAt: 100, lastIncomingAt: 150 }), true);
  assert.equal(preSleepWaitBlocked({ recentMessages: [{ isSelf: false, text: '先睡了' }] }), false);
  assert.equal(hasExplicitEnd({ recentMessages: [{ isSelf: true, text: '晚安' }, { isSelf: false, plain: '我走了。' }] }), true);
  assert.equal(hasExplicitEnd({ recentMessages: [{ isSelf: false, text: '我下了。' }] }), false, '结尾式正则只认「下了」开头的短句');
  assert.equal(hasExplicitEnd({ recentMessages: [{ isSelf: false, text: '晚安，明天见' }] }), false);
  assert.equal(ownerSleepCommand({ recentMessages: [{ isSelf: false, text: '睡吧' }] }, '999'), false);
  assert.equal(ownerSleepCommand({ recentMessages: [{ isSelf: false, userId: '999', text: '睡吧' }] }, '999'), true);
  assert.equal(ownerSleepCommand({ recentMessages: [{ isSelf: false, isOwner: true, text: '今天吃什么' }] }, '999'), false);
});

test('唤醒原因的 seq 后缀只加给消息类原因，定时器类原样保留', () => {
  assert.equal(wakeReasonWithSeq('atMention', 5), 'atMention' + '@seq' + 5);
  assert.equal(wakeReasonWithSeq('keyword:猫', 7), 'keyword:猫@seq7');
  assert.equal(wakeReasonWithSeq('atMention@seq9', 3), 'atMention@seq9');
  assert.equal(wakeReasonWithSeq('catchup', 5), 'catchup');
  assert.equal(wakeReasonWithSeq('poke', 5), 'poke');
  assert.equal(wakeReasonWithSeq('atMention', 0), 'atMention');
  assert.deepEqual([wakePriority('atMention@seq2'), wakePriority('keyword:猫'), wakePriority('voicelab'), wakePriority('未知名')], [90, 60, 10, 0]);
  assert.equal(isDirectedWakeReason('atMention@seq3'), true);
  assert.equal(isDirectedWakeReason('question@seq3'), false);
  assert.deepEqual([isTimerWakeReason('timeout@seq3'), isTimerWakeReason('catchup')], [true, false]);
});

test('触发判定的顺序：私聊 > 拒绝 > 定向 > anyMessage > 关键词 > 追问 > 盯人 > 概率', () => {
  const atEvent = { self_id: 10002, user_id: 123, message: [{ type: 'at', data: { qq: '10002' } }] };
  assert.equal(evaluateWakeTrigger({ kind: 'private' }), 'private');
  assert.equal(evaluateWakeTrigger({ address: 'declined', triggers: { anyMessage: true } }), null);
  assert.equal(evaluateWakeTrigger({ hasVideoClipDirective: true }), 'videoClip');
  assert.equal(evaluateWakeTrigger({ videoClipEnabled: false, hasVideoClipDirective: true, triggers: { atMention: true }, event: atEvent }), 'atMention');
  assert.equal(evaluateWakeTrigger({ triggers: { atMention: true }, quoteTargetIsSelf: true }), 'atMention');
  assert.equal(evaluateWakeTrigger({ triggers: { nameMention: true }, address: 'name' }), 'nameMention');
  assert.equal(evaluateWakeTrigger({ triggers: { keywords: ['DS'] }, plainText: 'ADS BDSM DSL' }), null);
  assert.equal(evaluateWakeTrigger({ triggers: { keywords: ['DS'] }, plainText: 'DS 是什么' }), 'keyword:DS');
  assert.equal(evaluateWakeTrigger({ triggers: { keywords: ['哈基米'] }, plainText: '这个哈基米好可爱' }), 'keyword:哈基米');
  assert.equal(evaluateWakeTrigger({ triggers: { question: true }, plainText: '你觉得呢', isDirectedAtAi: () => true }), 'question');
  assert.equal(evaluateWakeTrigger({ triggers: { question: true }, plainText: '你觉得呢', address: 'other', isDirectedAtAi: () => true }), null);
  assert.equal(evaluateWakeTrigger({
    triggers: { question: true }, plainText: '你觉得呢', isDirectedAtAi: () => true,
    recentMessages: [{ previousAddress: 'other' }]
  }), null);
  assert.equal(evaluateWakeTrigger({ triggers: { speakerIds: ['789'] }, event: { user_id: 789, sender: { card: '老王' } } }), 'speaker:老王');
  assert.equal(evaluateWakeTrigger({ triggers: { probability: 0.5 }, random: () => 0.4 }), 'probability');
  assert.equal(evaluateWakeTrigger({ triggers: { probability: 0.5 }, random: () => 0.6 }), null);
  assert.equal(evaluateWakeTrigger({ triggers: { anyMessage: true }, random: () => 0.99 }), 'anyMessage');

  // 直接组合：全开时 @/引用自己/叫名字走定向，仍先于 anyMessage 与关键词。
  const allOn = {
    atMention: true, nameMention: true, keywords: ['猫'], question: true,
    speakerIds: ['789'], anyMessage: true, probability: 1
  };
  assert.equal(evaluateWakeTrigger({ triggers: allOn, event: atEvent, plainText: '猫', random: () => 0 }), 'atMention');
  assert.equal(evaluateWakeTrigger({ triggers: allOn, quoteTargetIsSelf: true, plainText: '猫', random: () => 0 }), 'atMention');
  assert.equal(evaluateWakeTrigger({ triggers: allOn, address: 'name', plainText: '猫', random: () => 0 }), 'nameMention');
  // 定向关闭或无定向信号：anyMessage 普通兜底仍在关键词之前。
  assert.equal(evaluateWakeTrigger({ triggers: { ...allOn, atMention: false, nameMention: false }, plainText: '猫', random: () => 0 }), 'anyMessage');
  assert.equal(evaluateWakeTrigger({ triggers: { ...allOn, atMention: false, nameMention: false }, quoteTargetIsSelf: true, plainText: '猫', random: () => 0 }), 'anyMessage');
  // 明确拒绝：不升级定向，也不落普通兜底。
  assert.equal(evaluateWakeTrigger({ triggers: allOn, address: 'declined', event: atEvent, quoteTargetIsSelf: true, random: () => 0 }), null);
  // 明确发给别人：@自己/引用自己不得升级定向，只保留 anyMessage 兜底。
  assert.equal(evaluateWakeTrigger({ triggers: allOn, address: 'other', event: atEvent, plainText: '猫', random: () => 0 }), 'anyMessage');
  assert.equal(evaluateWakeTrigger({ triggers: allOn, address: 'discussion', quoteTargetIsSelf: true, plainText: '猫', random: () => 0 }), 'anyMessage');
  assert.equal(evaluateWakeTrigger({ triggers: allOn, recentMessages: [{ previousAddress: 'other' }], quoteTargetIsSelf: true, plainText: '猫', random: () => 0 }), 'anyMessage');
  // 关闭 anyMessage 后，发给别人的引用自己不会冒出普通兜底。
  assert.equal(evaluateWakeTrigger({
    triggers: { ...allOn, anyMessage: false, keywords: [], question: false, probability: 0 },
    address: 'other', quoteTargetIsSelf: true
  }), null);
});

test('批量窗口夹取、点名 2 秒上限、滑动封顶与合并升级', () => {
  assert.deepEqual([batchWindowMsOf({}), batchWindowMsOf({ batchWindowMs: 10 }), batchWindowMsOf({ batchWindowMs: 5000 })], [5000, 1000, 5000]);
  assert.deepEqual([directedBatchMs(5000, true), directedBatchMs(1500, true), directedBatchMs(5000, false)], [2000, 1500, 5000]);
  assert.deepEqual(slideBatchDelayMs({ baseMs: 8000, initialMs: 8000 }), { extends: 1, capMs: 20000, delayMs: 10000 });
  assert.deepEqual(slideBatchDelayMs({ baseMs: 8000, initialMs: 8000, extends: 9 }), { extends: 10, capMs: 20000, delayMs: 20000 });
  assert.deepEqual(slideBatchDelayMs({ baseMs: 8000, initialMs: 8000, elapsedMs: 19000 }), { extends: 1, capMs: 20000, delayMs: 1000 });
  assert.equal(slideBatchDelayMs({ baseMs: 8000, initialMs: 8000, elapsedMs: 30000 }).delayMs, 1);
  assert.equal(shouldUpgradePendingWake({ pendingReason: 'probability', newReason: 'atMention', directed: true }), true);
  assert.equal(shouldUpgradePendingWake({ pendingReason: 'atMention', newReason: 'probability', pendingDirected: true }), false);
  assert.equal(shouldUpgradePendingWake({ pendingReason: 'keyword:猫', newReason: 'question' }), true);
  assert.equal(shouldUpgradePendingWake({ pendingReason: 'question', newReason: 'speaker:老王' }), false);
  assert.equal(shouldUpgradePendingWake({ pendingReason: 'atMention', newReason: 'atMention', directed: true, owner: true, pendingOwner: false }), true);
  assert.equal(shouldUpgradePendingWake({ pendingReason: 'atMention', newReason: 'atMention' }), false);
});

