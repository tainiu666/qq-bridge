import assert from 'node:assert/strict';
import test from 'node:test';
import * as E from '../src/emotion.js';
import {createEmotionReplay} from '../src/emotion-replay.js';
import {bridgeHarness} from './audit-bridge-harness.mjs';

const key='group:42',id=key+'::111',uid='111',cfg={...E.normalizeEmotionConfig(),ownerQQ:222},t=Date.now()-300000;
function setup(){
  const store=E.emptyEmotionStore(),r=createEmotionReplay();
  let n=0;
  const say=(text,extra={})=>{const m={text,userId:uid,convKey:key,cfg,atMs:t+1000*(++n),addressedToSelf:true,hour:12,dedup:true,messageId:String(n),...extra};
  const c=r.capture(store,cfg,m,n,m.messageId);
  const v=E.observe(store,m);
  r.record(m,cfg,c,v,store);
  return v};
  return {store,r,say,u:()=>store.users[id]}
}

async function bridge(){
  const h=await bridgeHarness({config:{allow:{groups:['42']},ownerQQ:'222'}});
  h.setMode('reserved2');
  let seq=0;
  const send=async(user_id,text,at=true)=>{await h.handleIncoming('group','42',{self_id:3333333333,user_id,message_id:++seq,sender:{nickname:'合成'+user_id},message:[...(at?[{type:'at',data:{qq:3333333333}}]:[]),{type:'text',data:{text}}]},h.cfg);
  return h.emotionStore.users[key+'::'+user_id]};
  return {h,send}
}

import {BOND_CAPS} from '../src/emotion/state.js';
test('V3.4 桥接分句指令、媒体边界和一次性任务复查',async()=>{
  const {h,send}=await bridge();
  try {
    const a=await send(111,'你真蠢'),b=await send(333,'你真蠢');
    for (const text of ['不是让你原谅111','算了，帮我画画','原谅']) {
      await send(222,text);
      assert.equal(a.score,1);
      assert.equal(b.score,1);
    }
    await send(222,'别原谅111，原谅333');
    assert.equal(a.score,1);assert.equal(b.score,0);
    const x=await send(444,'我讨厌你发语音');
    assert.equal(x.affinity,0);
    for (const text of ['我不是说以后可以发语音了','我没让你给我发一条语音','他让我给他发一条语音','你能发语音吗']) {
      await send(444,text);
      assert.ok(x.mediaLimits.voice);
      assert.ok(h.mediaBlocked(key,'voice',{userId:'444'},true));
    }
    await send(444,'给我发一条语音');
    const who={userId:'444'};
    assert.equal(h.mediaBlocked(key,'voice',who,true),false);
    assert.ok(who.mediaTask);
    assert.equal(h.mediaBlocked(key,'voice',structuredClone(who)),false);
    assert.ok(h.mediaBlocked(key,'voice',{userId:'444'},true));
    await send(444,'别发语音');
    assert.ok(h.mediaBlocked(key,'voice',who));
    const plain={};
    await send(555,'你好');
    assert.equal(h.mediaBlocked(key,'voice',plain,true),false);
    await send(555,'不要发语音了');
    await send(666,'你好');
    assert.ok(h.mediaBlocked(key,'voice',plain));
    for (const [kind,no,yes] of [['art','别画图了','给我画一张图'],['sing','别唱歌了','给我唱首歌'],['sticker','别发表情包了','给我发个表情包']]) {
      await send(777,no);await send(777,yes);
      const target={userId:'777'};
      assert.equal(h.mediaBlocked(key,kind,target,true),false,kind);
      assert.equal(h.mediaBlocked(key,kind,target),false,kind);
      assert.equal(h.mediaBlocked(key,kind,{userId:'777'},true),true,kind);
    }
  } finally {await h.close()}
});

test('V3.4 五维按人按日封顶，重载不重置，负向照常，隔日恢复',()=>{
  const {say,u,store}=setup();
  const at=new Date(2026,11,20,10).getTime();
  for(let i=0;i<270;i++) say(['谢谢你','抱抱','你画得真好看'][i%3]+i,{atMs:at+i*30000});
  for(const [k,max] of Object.entries(BOND_CAPS)){
    assert.ok(u().bond[k]<=max && u().bondBudget[k]<=max,k);
  }
  assert.equal(u().bondBudget.trust,3);
  const saved=E.normalizeEmotionStore(JSON.parse(JSON.stringify(store)));
  assert.deepEqual(saved.users[id].bondBudget,u().bondBudget);
  assert.equal(say('谢谢你',{userId:'333',atMs:at+9000000}).relation.affinity,.49);
  const before=u().bond.trust;
  say('你真蠢',{atMs:at+9000000});
  assert.ok(u().bond.trust<before);
  const old=u().bondBudget.day;
  say('谢谢你',{atMs:at+86400000});
  assert.notEqual(u().bondBudget.day,old);
  assert.ok(u().bondBudget.trust<3);
});

test('V3.4 混合攻击无亲密、成长、帮助经历，复读编号不刷新额度',()=>{
  const {say,u}=setup();
  say('你真蠢，谢谢你，抱抱，别再发语音了');
  assert.equal(u().affinity,-10.99);
  assert.equal(u().bond.intimacy,0);
  assert.equal(u().growth.score,0);
  assert.ok(!u().episodes?.items?.some(x=>x.type==='help'));
  assert.ok(u().mediaLimits.voice);
  const r=setup();
  for(let i=0;i<10;i++)r.say('谢谢你'+i);
  assert.equal(r.u().affinity,1.09);
  assert.ok(setup().say('请抱抱我').relation.affinity>0);
});

test('V3.4 撤销列出解除的拒绝，评分模式保留边界与用户意愿',async()=>{
  const {say,u,store,r}=setup();
  say('我明天考试');say('你真蠢，别再问我考试了，别发语音');
  const event=r.list(key)[0].id;
  const all=await r.previewAsync(store,key,event,cfg);
  assert.ok(all.changes[0].reopened.includes('语音'));
  assert.ok(all.changes[0].reopened.includes('跟进考试'));
  const scores=await r.previewAsync(store,key,event,cfg,true);
  assert.ok(scores.apply());
  assert.equal(u().affinity,0);assert.equal(u().score,0);
  assert.ok(u().mediaLimits.voice);
  assert.equal(u().episodes.items[0].status,'blocked');
});

test('V3.4 长回放后台计算，不覆盖并发写入，保留其他群',async()=>{
  const {say,r,store}=setup();
  for(let i=0;i<50;i++)say(i%2?'谢谢你':'你好',{userId:String(111+i%5)});
  const id=r.snapshot()[0].view.id;
  const pending=r.previewAsync(store,key,id,cfg);
  assert.equal(r.health(key).replayBusy,true);
  say('你真蠢');
  assert.equal(await pending,null);
  assert.equal(r.health(key).entries,51);
  const again=r.previewAsync(store,key,id,cfg);
  say('你好',{convKey:'group:88'});
  const plan=await again;
  assert.ok(plan.apply());
  assert.equal(r.health(key).entries,50);
  assert.equal(r.health('group:88').entries,1);
  assert.equal(store.users[key+'::111'].score,1);
});

test('V3.4 长回放确认前再次验证，原群改动或撤销快照失效不得落地',async()=>{
  const {say,r,store,u}=setup();
  for(let i=0;i<30;i++)say(i%2?'你好':'谢谢你');
  const row=r.snapshot()[0];
  const plan=await r.previewAsync(store,key,row.view.id,cfg);
  assert.ok(plan);
  u().affinity=37;
  assert.equal(plan.apply(),false);
  assert.equal(u().affinity,37);
  assert.equal(r.health(key).entries,30);
});
test('V3.4 只改评分不改主人锁定，不为纯许可变化制造分值变更',async()=>{
  const {say,r,store}=setup();
  say('你好',{userId:'222',isOwner:true});
  assert.equal(await r.previewAsync(store,key,r.list(key)[0].id,cfg,true),null);
  assert.equal(store.users[key+'::222'].affinity,100);
  say('别再发语音了');
  assert.equal(await r.previewAsync(store,key,r.list(key)[0].id,cfg,true),null);
});
