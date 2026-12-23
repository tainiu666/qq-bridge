import assert from 'node:assert/strict';
import test from 'node:test';
import { createChatCore, chatCoreStatus, historyBatch, historyDetail, historyPage } from '../src/chat-core.js';
import { chatThread } from '../src/chat-threads.js';
import { groupLinks, relevantGroupUpdate } from '../src/group-context.js';
import { createGroupDelivery } from '../src/group-delivery.js';
import { findV2MessageBySeq, readThroughSeqV2 } from '../src/group-history.js';
import { evaluateWakeTrigger } from '../src/group-wake.js';

test('缺件、格式无效和关闭开关均安全回退', () => {
  for (const mode of ['js', 'shadow', 'native']) {
    const c = createChatCore(mode, () => Buffer.from('not wasm'));
    assert.deepEqual(c.run('context', () => [1], () => [42]), [42]);
    assert.equal(c.status().mode, 'js');
    assert.equal(c.status().operations.context.fallback, 1);
  }
});

test('真实入口逐项执行，保留原消息身份、展示范围、引用关系和关键词优先级', () => {
  const target = { seq:1, userId:'u', plain:'华山夜景', messageId:'100' };
  const rows = [target, {seq:2,isSelf:true}, {seq:3,recalled:true}, {seq:4},
    {seq:5,userId:'u',plain:'改成蓝色'}, {seq:6,isSelf:true}];
  const st = { lastUnreadSeq:6, lastReadThroughSeq:1, modelSeenSeqs:new Set([4]),
    unread:rows.slice(3), pendingCatchup:rows.slice(0,3), recentMessages:rows };
  const {groupReplyUpdateV2} = createGroupDelivery({
    getMode:()=> 'reserved2', getSocialV2State:()=>st, v2ToolEnabled:()=>true, log() {}
  });
  assert.equal(groupReplyUpdateV2('group:123',{seq:1}).updateSeq,5);
  assert.equal(readThroughSeqV2(st,[rows[1],rows[2]]),4);
  assert.equal(findV2MessageBySeq(st,1),target);
  assert.equal(historyDetail(rows,'100'),target);
  assert.equal(historyDetail(rows,'001'),undefined);
  assert.deepEqual(historyBatch(rows,[1,8,1,6]),[1,0,1,6]);
  assert.deepEqual(historyPage(rows,2,3),rows.slice(3,5));
  assert.deepEqual(historyPage(rows,1,null,true),[rows[5]]);
  assert.deepEqual(groupLinks(rows,{replyId:'100'}),{replyToSeq:1,threadSeq:1});
  const chain = [1,2,3,4].map(seq=>({seq, userId:String(seq), plain:'问题', replyToSeq:seq===4?99:seq-1}));
  assert.deepEqual(chatThread(chain,3).relatedSeqs,[1,2,3]);
  assert.equal(relevantGroupUpdate(target,{seq:8,userId:'u',plain:'华山山顶'}),true);
  const trigger = text => evaluateWakeTrigger({triggers:{keywords:['DS','山顶','🙂']},plainText:text});
  assert.equal(trigger('ads DS_x 山顶'), 'keyword:山顶');
  assert.equal(trigger('山顶，DS！'), 'keyword:DS');
  assert.equal(trigger('今晚🙂'), 'keyword:🙂');

  const status = chatCoreStatus();
  if (process.env.QQB_REQUIRE_RUST === '1') assert.equal(status.mode, process.env.QQB_CHAT_CORE || 'auto');
  for (const [name, counter] of Object.entries(status.operations)) {
    assert.equal(counter.mismatch,0,name);
    if (status.mode === 'auto') assert.ok(counter.js + counter.native > 0, name);
    else if (status.mode !== 'js') assert.ok(counter.native + counter.compared > 0,name);
  }
});

test('跨缓存重复序号、随机分页和乱序未读水位与独立结果一致', () => {
  let seed = 743;
  const rand = n => ((seed = (Math.imul(seed,1664525) + 1013904223) >>> 0) % n);
  for (let n=0;n<250;n++) {
    const rows = Array.from({length: 1+rand(120)},()=>({seq:1+rand(180),isSelf:rand(5)===1}));
    const queries = Array.from({length:15},()=>1+rand(180));
    const seen = new Set(queries);
    const st = {pendingCatchup: rows.slice(0,3),unread:rows.slice(3),recentMessages:rows,
      lastUnreadSeq:180,lastReadThroughSeq:10,modelSeenSeqs:seen};
    const expect = rows.filter(m=>m.seq>10&&!seen.has(m.seq)).map(m=>m.seq-1);
    assert.equal(readThroughSeqV2(st),Math.min(180,...expect));
    assert.deepEqual(historyBatch(rows,queries),queries.map(q=>rows.findIndex(m=>m.seq===q)+1));
    const cursor = rand(100), limit = rand(30)+1;
    assert.deepEqual(historyPage(rows,limit,cursor),rows.filter(m=>m.seq>cursor).slice(0,limit));
    assert.deepEqual(historyPage(rows,limit,null,true),rows.filter(m=>m.isSelf).slice(-limit));
    const q = queries[0];
    assert.equal(findV2MessageBySeq(st,q),st.unread.find(m=>m.seq===q)??rows.find(m=>m.seq===q)??null);
  }
  assert.ok(Object.values(chatCoreStatus().operations).every(v=>v.mismatch===0));
});

test('多轮交叉引用、撤回、关键词与 Unicode 话题不串联', () => {
  const words = ['𠀀𠀁', '猫a咪', '我的', '🌙', '月亮', '华山', 'R1', 'DS', 'ADS', 'ds_x', '12345'];
  const target = { seq: 1, userId: 'u', plain: '华山夜景' };
  const st = { recentMessages: [], lastReadThroughSeq: 1 };
  const delivery = createGroupDelivery({
    getMode: () => 'reserved2', getSocialV2State: () => st,
    v2ToolEnabled: () => true, log() {}
  });
  for (let n = 0; n < 110; n++) {
    const term = words[n % words.length];
    const keyword = evaluateWakeTrigger({ triggers: { keywords: ['DS', 'R1', '月亮', '🌙'] }, plainText: term });
    assert.equal(keyword || null, ['DS', 'R1', '月亮', '🌙'].includes(term) ? 'keyword:' + term : null);
    const rows = Array.from({ length: 30 }, (_, i) => ({
      seq: 2 + i, userId: String(i), plain: term, replyToSeq: i === 0 ? 0 : i + 1,
      recalled: (n+i)%7 === 0, isSelf: (n+i)%11 === 0
    }));
    st.unread = [{ ...target }, ...rows, { seq: 35, userId: 'u', plain: '改成蓝色' }];
    st.recentMessages = st.unread;
    st.modelSeenSeqs = new Set([2 + n%30, 3 + n%25]);
    assert.equal(delivery.groupReplyUpdateV2('group:456', {seq: 1}).updateSeq, 35);
    chatThread(rows, 2 + (n%30));
    relevantGroupUpdate({ ...target, plain: term }, { seq: 2, userId:'u', plain: term + '新消息' });
  }
  const status = chatCoreStatus();
  if (process.env.QQB_REQUIRE_RUST === '1') assert.equal(status.mode, process.env.QQB_CHAT_CORE || 'auto');
  assert.ok(Object.values(status.operations).every(v => v.mismatch === 0));
});
