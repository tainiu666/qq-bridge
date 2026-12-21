import assert from 'node:assert/strict';
import test from 'node:test';
import {encodeJournal,decodeJournal} from '../src/emotion/journal.js';
import {registerEmotionRoutes} from '../src/console/emotion.js';
import {simulate} from '../src/console/emotion-sandbox.js';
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

test('V3.3 桥接区分自责、作品评价、第三人和直接攻击，主人否定不改账',async()=>{
  const {h,send}=await bridge();
  try {
    for (const w of ['我讨厌下雨','我真是个废物','我讨厌语音','你这个功能太垃圾了','我说的是别人傻逼']) {
      const a=await send(111,w);
      assert.equal(a.score,0,w);
      assert.equal(a.affinity,0,w);
    }
    const a=await send(111,'我讨厌下雨，你真蠢');
    assert.equal(a.affinity,-10.99);
    for(const w of ['别原谅111','不要原谅111，别生气了','算了，不画了','我不会原谅111','你能原谅111吗']){
      await send(222,w);
      assert.equal(a.score,1,w);
    }
    await send(222,'原谅111');
    assert.equal(a.score,0);
    const replay=h.emotionReplay,store=h.emotionStore,c=h.emotionCfgOf(h.cfg);
    const last=replay.list(key)[0];
    assert.equal(last.trace.intervention.count,1);
    assert.ok(replay.correction(store,key,c));
    assert.equal(replay.retract(store,key,String(last.seq),c),true);
    assert.equal(store.users[id].score,1);
  } finally {await h.close()}
});
test('V3.3 同人无@拒绝、明确同意、全局拒绝、媒体边界进入真实唤醒词',async()=>{
  const {h,send}=await bridge();
  try{
    const care=()=>h.buildWakePromptV2(key,'proactiveCheck').includes('【主动关心】');
    await send(111,'我明天考试');assert.ok(care());
    await send(111,'别再问我考试的事了',false);assert.ok(!care());
    await send(111,'可以问问天气');assert.ok(!care());
    await send(111,'可以问考试了');assert.ok(care());
    await send(111,'别再关心我了');assert.ok(!care());
    await send(111,'你可以问我天气');assert.ok(!care());
    await send(111,'你声音真好听');await send(111,'你声音真好听');
    const u=await send(111,'别再发语音和表情包了');
    assert.ok(u.mediaLimits.voice && u.mediaLimits.sticker);
    const prompt=h.buildWakePromptV2(key,'message@seq9');
    assert.doesNotMatch(prompt,/【随手表情】|对方喜欢语音/);
    assert.match(prompt,/拒绝主动发送语音/);
    await send(111,'给我发一条语音');assert.ok(u.mediaLimits.voice);
    const seq=h.socialV2.conversations.get(key).recentMessages.at(-1).seq;
    assert.equal(h.mediaBlocked(key,'voice',{seq}),false);
    await send(111,'别再发语音了');
    assert.equal(h.mediaBlocked(key,'voice',{seq}),true);
  }finally{await h.close()}
});
test('零分起点、重复正向收益上限、跨成员隔离、负向照扣、账目一致',()=>{
  const {store,say,u,r}=setup();
  say('谢谢你');assert.equal(u().bond.trust,.73);
  for(let i=1;i<3;i++)say('谢谢你');
  const prev=structuredClone(u());
  for(let i=3;i<100;i++)say('谢谢你');
  assert.equal(u().affinity,prev.affinity);
  assert.equal(u().bond.trust,prev.bond.trust);
  assert.equal(u().growth.score,prev.growth.score);
  assert.ok(u().personal.mood.joy<=prev.personal.mood.joy);
  assert.equal(say('谢谢你',{userId:'555'}).relation.affinity,.49);
  for(let i=0;i<4;i++)say('你真蠢');
  assert.ok(u().affinity<-40);
  for(const e of r.list(key))assert.equal(e.trace.relDelta,e.affinityChange);
});
test('管理员跨成员操作可重启重算，预览不写，应用复核，保留随后互动',async()=>{
  const {store,say,r}=setup();
  say('你真蠢');say('原谅111',{userId:'222',isOwner:true,intervention:{target:uid}});
  const event=r.list(key)[0].id;
  say('谢谢你',{userId:'333'});
  const copy=E.normalizeEmotionStore(JSON.parse(JSON.stringify(store)));
  const restored=createEmotionReplay();
  restored.restore(decodeJournal(encodeJournal(r.snapshot(),Date.now()),Date.now()));
  let handler,success=false;
  registerEmotionRoutes((method,url,fn)=>{if(method==='POST'&&url.endsWith('emotion-v3'))handler=fn},
    {cfg,emotionStore:copy,emotionReplay:restored,emotionCfgOf:()=>cfg,canonicalV2Key:x=>x,
      v2SessionAllowed:()=>true,emotionGroupKeys:()=>[key],saveEmotionStore(){},flushEmotionStore:()=>success,appendActivity(){}});
  async function call(action,stamp){
    let data;
    await handler({readBody:async()=>({key,action,id:event,stamp}),sendJson:(v,status=200)=>data={...v,status}});
    return data;
  }
  const p=await call('previewUndo');
  assert.ok(p.changes.some(c=>c.userId===uid && c.after[1]===1));
  assert.equal(copy.users[id].score,0);
  assert.equal((await call('applyUndo',p.stamp)).status,503);
  assert.equal(copy.users[id].score,0);
  success=true;
  assert.equal((await call('applyUndo',p.stamp)).status,409);
  assert.equal((await call('applyUndo',(await call('previewUndo')).stamp)).status,200);
  assert.equal(copy.users[id].score,1);
  assert.equal(copy.users[key+'::333'].affinity,.49);
  const sim=simulate(copy,key,cfg,222,uid,['222|原谅111'],{},t+5000);
  assert.equal(sim.rows[0].intervention.count,1);
  assert.equal(copy.users[id].score,1);
});
test('降级撤回不能从后续检查点复原旧原文，其他群不受影响',()=>{
  const {store,r,say}=setup(); const text='你真蠢 特征测试标记';
  say(text);say('你好');say('好',{convKey:'group:88'});
  E.setMoodState(store,key,{joy:.8},{cfg,nowMs:t+6000});
  assert.equal(r.retract(store,key,'1',cfg),false);
  assert.ok(r.invalidate(key,'1'));
  E.forgetEmotionMessage(store,key,'1');
  const disk=decodeJournal(encodeJournal(r.snapshot(),Date.now()),Date.now());
  assert.ok(!JSON.stringify([disk,store]).includes(text));
  assert.equal(r.health('group:88').replayable,1);
  assert.equal(r.health(key).replayable,0);
});

test('点名原谅保留完整长编号，未命中不按数字昵称赦免',()=>{
  const {store,say}=setup();
  const long='999999999999999991',prefix=long.slice(0,12);
  for (const userId of [prefix,long]) say('你真蠢',{userId,name:'成员123456'});
  for (const verb of ['原谅','放过']) {
    const sim=simulate(store,key,cfg,222,long,['222|'+verb+'123456','222|'+verb+long,long+'|你好',prefix+'|你好'],{},t+5000);
    assert.equal(sim.rows[0].intervention.count,0);
    assert.equal(sim.rows[1].intervention.count,1);
    assert.equal(sim.rows[2].grudge,0);
    assert.ok(sim.rows[3].grudge>0);
  }
});

test('好感按主要事件结算，催促后道歉不赚分，冒犯不被正向词抵消',()=>{
  const first=text=>setup().say(text).trace.relDelta;
  assert.equal(first('帮我画一张图'),0);
  assert.equal(first('抱抱'),.41);
  assert.equal(first('你画得真好看'),.8);
  assert.equal(first('谢谢你，你画得真好看，抱抱'),1.02);
  assert.equal(first('抱抱，谢谢你，你真蠢'),first('你真蠢'));
  const {say,u}=setup();
  assert.equal(say('快点画').trace.relDelta,-.65);
  assert.equal(say('对不起').trace.relDelta,0);
  assert.equal(u().affinity,-.65);
  const boosted={...cfg,relGainScale:3};
  assert.equal(setup().say('谢谢你',{cfg:boosted}).trace.relDelta,1.2);
  assert.equal(setup().say('你真蠢',{cfg:{...cfg,relLossScale:6}}).trace.relDelta,-24);
});

test('连续冒犯有时间窗和上限，跨人隔离，修复期分阶段恢复',()=>{
  const {say}=setup();
  assert.deepEqual(Array.from({length:5},()=>say('你真蠢').trace.relDelta),[-10.99,-11.73,-12.46,-13.2,-13.2]);
  assert.equal(say('你真蠢',{userId:'333'}).trace.relDelta,-10.99);
  assert.equal(say('你真蠢',{atMs:t+620000}).trace.relDelta,-10.99);
  const r=setup();
  r.say('你真蠢');
  assert.equal(r.say('对不起').trace.relDelta,.81);
  assert.equal(r.say('对不起').trace.relDelta,0);
  assert.equal(r.say('谢谢你').trace.relDelta,.32);
});

test('同类改写也衰减，高好感放慢，满分只占实际获得的额度',()=>{
  const {say}=setup();
  assert.deepEqual(['A','B','C'].map(k=>say('谢谢你'+k).trace.relDelta),[.49,.34,.26]);
  for (const [start,gain] of [[20,.49],[80,.34],[99.9,.1],[100,0]]) {
    const r=setup();
    r.say('你好');
    r.u().affinity=start;
    assert.equal(r.say('谢谢你').trace.relDelta,gain);
    assert.equal(r.u().gainToday,gain);
  }
});
