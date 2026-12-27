import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { createGroupDelivery } from '../src/group-delivery.js';
import { prepareReview, restoreReplyTasks, reconcileReplies } from '../src/context-replies.js';

const key = 'group:456';
const changed = { code: 'qq_context_changed' };
function fixture(text = '改成蓝色') {
  const message = (seq, plain) => ({ seq, userId:'1', isOwner:false, plain, replyToSeq:1 });
  const recentMessages = [message(1,'画只猫'), message(2,text)];
  const st = { recentMessages, unread:recentMessages, lastUnreadSeq:2, lastReadThroughSeq:1, modelSeenSeqs:new Set([1]) };
  const calls = [];
  const delivery = createGroupDelivery({
    getMode: () => 'reserved2', getSocialV2State: () => st,
    v2ToolEnabled: () => true, canonicalV2Key: k => k, recalledMessageRefs:new Set(),
    resolveReplyAudienceV2: () => ({seq:1,userId:'1'}), captureSendGuard: () => () => {},
    messageSendQueue: { enqueue: (_,fn) => fn() }, sendAddressOfKey: () => ['group','456'],
    onebotSend: async (...args) => {
      st.hook?.();
      args.at(-1)();
      calls.push(1);
      return st.response ?? { message_id:123 };
    },
    saveSocialV2State: () => { st.saved = structuredClone(st.replyTasks); return true; },
    qqNoteRiskReply() {}, log() {}, sleep() {}
  });
  return { st, calls, send: () => delivery.sendMessagesV2(key,['答复'],[]) };
}

test('确认语不拦截，疑问和修改仍需补读，已答不二发', async () => {
  const ack = fixture('收到啦');
  await ack.send();
  assert.equal(ack.calls.length,1);
  for (const text of ['怎么取消订单？','不需要红色，改蓝色']) {
    const { st, calls, send } = fixture(text);
    await assert.rejects(send(), changed);
    assert.equal(st.saved[0].status,'waiting');
    st.lastReadThroughSeq = 2;
    await send();
    assert.equal(st.saved[0].status,'confirmed');
    await assert.rejects(send(), {code:'qq_reply_closed'});
    assert.equal(calls.length,1);
  }
});

test('限速期间再次改变上下文，撤销预留，重启后不盲重发', async () => {
  const { st, calls, send } = fixture();
  await assert.rejects(send(),changed);
  st.lastReadThroughSeq = 2;
  st.hook = () => {
    assert.equal(restoreReplyTasks(st.saved)[0].status,'unknown');
    st.recentMessages.push({...st.recentMessages[1],seq:3,plain:'改成红色'});
  };
  await assert.rejects(send(),changed);
  assert.equal(st.saved[0].blocks,2);
  assert.equal(st.saved[0].status,'waiting');
  assert.equal(calls.length,0);
  st.hook = null;
  st.lastReadThroughSeq = 3;
  st.response = {sendStatus:'unconfirmed'};
  await assert.rejects(send(),/未确认/);
  await assert.rejects(send(),{code:'qq_reply_closed'});
  assert.equal(st.saved[0].status,'unknown');
  assert.equal(calls.length,1);
});

test('重启后待答复核只领取一次，取消和回执未知不再提醒', async () => {
  for (const text of ['不用了','改成蓝色']) {
    const { st, send } = fixture(text);
    await assert.rejects(send(),changed);
    st.replyTasks = restoreReplyTasks(st.saved);
    const now = Date.now()+6000;
    const review = prepareReview(st,()=>true,now);
    if (text === '不用了') { assert.equal(review,null); continue; }
    assert.equal(review.claim(now),true);
    assert.equal(review.claim(now),false);
    assert.equal(restoreReplyTasks(st.replyTasks)[0].status,'abandoned');
    reconcileReplies(st,()=>true,{finished:true,now});
    assert.equal(st.replyTasks[0].status,'abandoned');
  }
});

test('排队不重投，明确失败可手动重试，撤回后禁止发送', async () => {
  for (const outcome of ['queued','failed','recalled']) {
    const { st, send, calls } = fixture();
    await assert.rejects(send(),changed);
    st.lastReadThroughSeq = 2;
    if (outcome === 'queued') {
      st.response = {queued:true};
      await send();
      assert.equal(st.saved[0].status,'unknown');
      await assert.rejects(send(),{code:'qq_reply_closed'});
      assert.equal(calls.length,1);
    } else if (outcome === 'failed') {
      st.hook = () => { throw Error('发送被拒绝'); };
      await assert.rejects(send(),/发送被拒绝/);
      assert.equal(st.saved[0].status,'failed');
      assert.equal(prepareReview(st,()=>true,Date.now()+9000),null);
      st.hook = null;
      await send();
      assert.equal(st.saved[0].status,'confirmed');
    } else {
      st.recentMessages[0].recalled = true;
      await assert.rejects(send(),{code:'qq_target_recalled'});
      assert.equal(prepareReview(st,()=>true,Date.now()+9000),null);
      assert.equal(calls.length,0);
    }
  }
});

test('桥接空闲轮询仅投递一次复核，并在提交时持久化', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('reserved2');
    h.setReady(true);
    const st = h.getSocialV2State(key);
    st.bootstrapSent = true;
    const a = h.appendSocialV2Message(key,'甲','画猫','画猫',true,false,101,[],7001);
    const b = h.appendSocialV2Message(key,'甲','改成蓝色','改成蓝色',true,false,102,[],7001);
    const at = Date.now()-12000;
    st.replyTasks = [{targetSeq:a.seq,updateSeq:b.seq,owner:!!a.isOwner,at,updatedAt:at,blocks:1,attempts:0,status:'waiting'}];
    st.lastReadThroughSeq = b.seq;
    st.unread = [];
    h.saveSocialV2State();
    h.socialLoopTick();
    for(let i=0; i<50 && !h.calls.prompts.length; i++) await new Promise(r=>setTimeout(r,10));
    h.socialLoopTick();
    assert.equal(h.calls.prompts.length,1);
    assert.match(JSON.stringify(h.calls.prompts[0]),/上下文拦截复核/);
    const disk = JSON.parse(readFileSync(h.temp+'/state/social-v2.json','utf8'));
    assert.equal(disk.conversations[key].replyTasks[0].attempts,1);
    assert.equal(h.calls.sent.length,0);
  } finally { await h.close(); }
});
