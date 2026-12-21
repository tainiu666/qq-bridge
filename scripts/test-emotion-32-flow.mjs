import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {bridgeHarness} from './audit-bridge-harness.mjs';
import {createEmotionReplay} from '../src/emotion-replay.js';
import {registerEmotionRoutes} from '../src/console/emotion.js';
import {editMember,resetGuestScores} from '../src/console/emotion-members.js';
import {archiveAction} from '../src/console/emotion-archive.js';
import {normalizeBond,BOND_KEYS} from '../src/emotion/bonds.js';
import {editEpisode} from '../src/emotion/episodes.js';
import * as E from '../src/emotion.js';

const cfg=E.normalizeEmotionConfig(),key='group:42',uid='111',person=key+'::'+uid,t=Date.now()-300000;
function setup() {
  const store=E.emptyEmotionStore();
  let n=0;
  const msg=(text,extra={})=>({cfg,convKey:key,userId:uid,addressedToSelf:true,atMs:t+(++n)*1000,
    messageId:String(n),text,hour:12,dedup:true,...extra});
  const say=(...args)=>E.observe(store,msg(...args));
  const plan=(id=uid,owner=false)=>E.expressionFor(store,key,cfg,id,t+n*1000,owner);
  const follow=()=>E.formatEmotionPrompt(store,key,cfg,{followUpUserId:uid,nowMs:t+1200000});
  return {store,say,plan,msg,follow};
}
test('拒绝、转述、取消、结束和重新同意遵守话题边界',()=>{
  for (const text of ['我没有考试','考试已经结束了','不要再问我考试的事了','他说“我明天考试”','我不想聊考试','我不打算参加考试','我不是来考试的']) {
    const {say,follow}=setup();
    say(text);
    assert.doesNotMatch(follow(),/【主动关心】/,text);
  }
  for (const text of ['不要再问我考试的事了','我不想聊考试','我考过了','考试已经结束了']) {
    const {say,follow}=setup();
    say('我明天考试');
    assert.match(follow(),/【主动关心】/);
    say(text);
    assert.doesNotMatch(follow(),/【主动关心】/,text);
  }
});

test('隔离桥接唤醒不迁怒主人，尊重拒绝',async()=>{
  const h=await bridgeHarness({config:{allow:{groups:['42']},ownerQQ:'222'}});
  h.setMode('reserved2');
  try {
    const send=(message_id,user_id,text)=>h.handleIncoming('group','42',{self_id:3333333333,user_id,message_id,
      sender:{nickname:'合成'},message:[{type:'at',data:{qq:3333333333}},{type:'text',data:{text}}]},h.cfg);
    await send(11,111,'不要再问我考试的事了');
    assert.doesNotMatch(h.buildWakePromptV2(key,'proactiveCheck'),/【主动关心】/);
    await send(12,111,'你真蠢');await send(13,222,'在吗');
    const line=h.buildWakePromptV2(key,'message@seq3').split('\n').find(x=>x.includes('【本轮表达】'));
    assert.ok(line);
    assert.doesNotMatch(line,/有点气|生气|闹别扭/);
    assert.ok(h.emotionReplay.list(key).find(x=>x.seq===2)?.trace?.plan);
  } finally {await h.close();}
});

test('统一道歉、修复、原谅和控分，保留语音与文字边界',()=>{
  const {say,store,plan}=setup();
  for(let i=0;i<60;i++) say('你真蠢');
  assert.equal(store.users[person].score,50);
  assert.notEqual(plan('222',true).mood,'生气');
  assert.notEqual(plan('').mood,'生气');
  say('对不起');
  const {score,affinity}=store.users[person];
  for (const line of ['对不起','抱歉','对不起','对不起']) say(line);
  const u=store.users[person];
  assert.equal(u.affinity,affinity);
  assert.equal(u.score,score);
  assert.doesNotMatch(plan().prompt,/语气甜|心情不错|矛盾翻篇/);
  assert.equal(plan().voiceProfile,'daily');
  u.score=0;
  for(const m of u.bond.memories) m.resolved=true;
  assert.ok(editMember(store,person,uid,{action:'forgive'},cfg,t+100000).ok);
  assert.ok(!store.users[person].repair);
});
test('主动调心情和定向安抚，单独保留未选成员与主人',()=>{
  const {say,store,plan}=setup();
  say('你真蠢');say('你真蠢',{userId:'333'});
  const old=plan().snapshot.mood.anger;
  const group=structuredClone(store.convs[key]);
  E.sootheMood(store,key,{cfg,userId:uid,nowMs:t+2000});
  assert.deepEqual(structuredClone(store.convs[key]),group);
  assert.ok(plan().snapshot.mood.anger<old);
  assert.ok(plan('333').snapshot.mood.anger>plan().snapshot.mood.anger);
  E.setMoodState(store,key,{joy:1},{cfg,nowMs:t+2000});
  assert.ok(plan('555').snapshot.mood.joy>0.95);
  assert.ok(plan().snapshot.mood.joy>0.95);
  let a;
  for(let i=0;i<24;i++)a=editEpisode(a,{action:'add',summary:'锁定'+i,locked:true},t+i);
  assert.throws(()=>editEpisode(a,{action:'add',summary:'满额'},t+100));
});

test('加密回放与情绪库一致性，重启后撤回保留另一成员',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qq-emotion-32-'));
  try {
    const {store,msg}=setup(),r=createEmotionReplay(dir);
    const file=path.join(dir,'emotion.json');
    for(const m of [msg('你真蠢'),msg('谢谢你',{userId:'444'}),msg('我明天考试')]){
      const capture=r.capture(store,cfg,m,Number(m.messageId),m.messageId);
      r.record(m,cfg,capture,E.observe(store,m),store);
    }
    fs.writeFileSync(file,JSON.stringify(store));r.persist();
    const copy=E.normalizeEmotionStore(JSON.parse(fs.readFileSync(file,'utf8')));
    const restored=createEmotionReplay(dir);
    assert.equal(restored.list(key).length,3);
    assert.ok(restored.correction(copy,key,cfg));
    assert.equal(restored.retract(copy,key,'1',cfg),true);
    assert.equal(copy.users[person].score,0);
    assert.ok(copy.users[key+'::444'].affinity>0);
    fs.appendFileSync(file,' ');
    assert.equal(createEmotionReplay(dir).list(key).length,0);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('控制台写入失败原子回退、只读拒绝、分段查询和多成员跨天模拟',async()=>{
  const {store,say}=setup();say('我明天考试');
  let writable=true;
  const routes={};
  registerEmotionRoutes((method,url,fn)=>routes[method+url.split('/').at(-1)]=fn,{...E,emotionStore:store,
    emotionCfgOf:()=>cfg,emotionReplay:createEmotionReplay(),cfg:{},emotionGroupKeys:()=>[key],
    canonicalV2Key:x=>x,redactSensitiveText:x=>x,v2SessionAllowed:()=>true,saveEmotionStore:()=>{},
    flushEmotionStore:()=>false,emotionHealth:()=>({writable}),log:()=>{},appendActivity:()=>{}});
  async function call(route,body={},params={}) {
    let data;
    await routes[route]({url:new URL('http://localhost/?'+new URLSearchParams(params)),
      readBody:async()=>({key,userId:uid,...body}),sendJson:(v,status=200)=>data={...v,status}});
    return data;
  }
  const before=JSON.stringify(store);
  for(const route of ['POSTrelation','POSTmood','POSTemotion-v3']) {
    const res=await call(route,{affinity:43,mood:{joy:1},action:route==='POSTemotion-v3'?'memory':'edit',patch:{action:'add',summary:'测试'}});
    assert.equal(res.status,503);
    assert.equal(JSON.stringify(store),before);
  }
  assert.equal((await call('POSTrelation',{action:'soothe'})).status,503);
  assert.equal(JSON.stringify(store),before);
  writable=false;
  assert.equal((await call('POSTrelation',{affinity:4})).status,503);
  const sim=await call('POSTemotion-v3',{action:'simulate',text:'111|你真蠢\n222|我明天考试\n111|对不起',stepMinutes:1440,compare:'v31'});
  assert.equal(sim.rows.length,3);
  assert.equal(sim.rows[1].grudge,0);
  assert.equal(sim.comparison.length,3);
  assert.equal(sim.rows[1].at-sim.rows[0].at,86400000);
  assert.equal(JSON.stringify(store),before);
  writable=true;
  const info=await call('GETemotion-v3',{}, {view:'member',member:uid});
  assert.ok(info.detail.episodes.length);
  const u=store.users[person],now=Date.now();
  u.history=Array.from({length:200},(_,i)=>({at:now-(200-i)*10000,reason:'群聊互动',affinity:-2,trust:17,intimacy:34,grudge:1}));
  for(let i=0;i<500;i++)store.users[key+'::'+(1000+i)]={...u,userId:String(1000+i)};
  const start=performance.now(),summary=await call('GETemotion-v3',{}, {view:'summary'});
  const bytes=Buffer.byteLength(JSON.stringify(summary));
  const cached=await call('GETemotion-v3',{}, {view:'summary',since:summary.stamp});
  console.log('501 members summary',bytes,'bytes',Math.round(performance.now()-start),'ms');
  assert.equal(cached.unchanged,true);
  assert.ok(bytes<500000);
});

test('中性问候不推断复合情绪与媒体偏好，情绪惯性有时限',()=>{
  const {store,say,plan}=setup();
  say('你好');
  assert.equal(plan().compound,'');
  assert.doesNotMatch(plan().prompt,/偏好文字|喜欢语音/);
  say('谢谢你');
  assert.ok(plan().compound);
  say('别发语音了');
  assert.match(plan().prompt,/偏好文字/);
  assert.equal(E.expressionFor(store,key,cfg,uid,t+86400000).compound,'');
});

test('24条全部锁定后仍然接受拒绝，重新同意后恢复',()=>{
  const {store,say,follow}=setup();
  say('我明天考试');
  const u=store.users[person];
  let a=u.episodes;
  a=editEpisode(a,{action:'edit',id:a.items[0].id,locked:true},t+1100);
  for(let i=0;i<23;i++)a=editEpisode(a,{action:'add',summary:'锁定'+i,locked:true},t+1200+i);
  u.episodes=a;
  say('不要再问我考试的事了');
  assert.doesNotMatch(follow(),/【主动关心】/);
  assert.equal(store.users[person].episodes.items.length,24);
  say('可以问考试了');
  assert.match(follow(),/【主动关心】/);
});

test('后台压缩持久化保留最近160条，重启可以撤回',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qq-emotion-worker-'));
  try {
    const {store,msg}=setup(),r=createEmotionReplay(dir);
    for(let i=0;i<170;i++) {
      const m=msg(i%2?'谢谢你':'我明天考试',{userId:String(111+i%10)});
      const capture=r.capture(store,cfg,m,i+1,m.messageId);
      r.record(m,cfg,capture,E.observe(store,m),store);
    }
    fs.writeFileSync(path.join(dir,'emotion.json'),JSON.stringify(store));
    r.persist(true);
    const file=path.join(dir,'emotion-replay.bin');
    for(let i=0;i<300 && !fs.existsSync(file) && !r.health(key).warning;i++) await new Promise(resolve=>setTimeout(resolve,50));
    assert.equal(r.health(key).warning,'');
    assert.ok(fs.statSync(file).size<6*1024*1024);
    const restored=createEmotionReplay(dir);
    assert.equal(restored.health(key).entries,160);
    const copy=E.normalizeEmotionStore(JSON.parse(JSON.stringify(store)));
    assert.ok(restored.retract(copy,key,'170',cfg));
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('无消息序号的回复不关联过期意图，有序号时精准匹配',()=>{
  const {store,msg}=setup(),r=createEmotionReplay();
  const m=msg('谢谢你');
  const capture=r.capture(store,cfg,m,42,m.messageId);
  r.record(m,cfg,capture,E.observe(store,m),store);
  r.reply(key,{userId:uid},'text',null,{length:8});
  assert.equal(r.list(key)[0].plan,undefined);
  r.reply(key,{userId:uid,seq:42},'voice',{appliedProfile:'sweet'});
  assert.ok(r.list(key)[0].plan);
  assert.equal(r.list(key)[0].actual.profile,'sweet');
});

test('主人按账号锁定八维关系，重载及一年后保持满值，改分与删除被拒绝',async()=>{
  const {store,msg,say}=setup();
  say('你真蠢');
  const c={...cfg,ownerQQ:Number(uid)};
  assert.equal(E.lockOwnerRecords(store,c.ownerQQ,t+2000),true);
  assert.equal(E.lockOwnerRecords(store,c.ownerQQ,t+2000),false);
  for(const text of ['你真蠢','谢谢你','别再问我考试的事了']){
    const r=E.observe(store,msg(text,{cfg:c}));
    assert.equal(r.relation.affinity,100);
    assert.equal(r.relation.grudge,0);
  }
  const saved=E.normalizeEmotionStore(JSON.parse(JSON.stringify(store)));
  const now=t+365*86400000;
  const p=E.expressionFor(saved,key,c,uid,now);
  assert.equal(p.stage,'特别在意');
  assert.equal(E.getRelation(saved,key,uid,c,now).affinity,100);
  assert.equal(E.personWarmthOf(saved,key,uid,c,now),1);
  assert.throws(()=>E.setRelationValues(saved,key,uid,{affinity:1},{cfg:c}),/锁定/);
  const routes={};
  registerEmotionRoutes((method,url,fn)=>routes[method+url.split('/').at(-1)]=fn,{...E,emotionStore:saved,
    emotionCfgOf:()=>c,emotionReplay:createEmotionReplay(),cfg:c,emotionGroupKeys:()=>[key],
    canonicalV2Key:x=>x,redactSensitiveText:x=>x,v2SessionAllowed:()=>true,emotionHealth:()=>({writable:true})});
  const before=JSON.stringify(saved);
  for(const action of ['edit','remove','reset','forgive','soothe']){
    let code;
    await routes.POSTrelation({readBody:async()=>({key,userId:uid,action,confirmRemove:true}),sendJson:(_,status)=>code=status});
    assert.equal(code,409);
  }
  assert.equal(JSON.stringify(saved),before);
  let detail;
  await routes['GETemotion-v3']({url:new URL('http://localhost/?view=member&member='+uid),sendJson:r=>detail=r.detail});
  assert.equal(detail.growth.stage,'特别在意');
  for(const k of ['trust','familiarity','intimacy','respect','comfort']) assert.equal(detail.bond[k],100);
  assert.equal(detail.bond.disappointment,0);
  assert.equal(detail.grudge,0);
  assert.equal(detail.affinity,100);
  let summary;
  await routes['GETemotion-v3']({url:new URL('http://localhost/?view=summary'),sendJson:r=>summary=r});
  assert.ok(!summary.alerts.some(a=>a.includes('达到好感或记仇上限')));
  assert.ok(E.getRelation(saved,key,uid,{...c,ownerQQ:333},now).affinity<100);
});

test('群友正向情绪、短时反应、关系增量减半，不影响负向扣分或主人',()=>{
  const run=(scale,text,id=uid)=>{
    const {store,msg}=setup();
    const c={...E.normalizeEmotionConfig({guestPositiveScale:scale}),ownerQQ:222};
    E.observe(store,msg(text,{cfg:c,userId:id,isOwner:true}));
    return store.users[key+'::'+id];
  };
  const old=run(1,'谢谢你'),slow=run(.5,'谢谢你');
  assert.equal(cfg.guestPositiveScale,.5);
  assert.equal(cfg.dailyGainCap,4);
  assert.equal(slow.affinity,.49);
  assert.equal(old.affinity,.97);
  assert.equal(slow.bond.trust,old.bond.trust/2);
  assert.equal(slow.personal.mood.joy,cfg.baseline.joy+(old.personal.mood.joy-cfg.baseline.joy)/2);
  assert.equal(slow.personal.reaction.mood.joy,.058); // 短时反应保留三位小数
  assert.equal(old.personal.reaction.mood.joy,.115);
  assert.ok(slow.growth.score<old.growth.score);
  assert.deepEqual(run(.5,'你真蠢'),run(1,'你真蠢'));
  assert.deepEqual(run(.5,'谢谢你','222'),run(1,'谢谢你','222'));
});

test('仅冒犯好感扣分加重两成，清分后保持零基线、记忆与主人记录',()=>{
  const {store,msg}=setup(),c={...cfg,ownerQQ:222};
  const insult=E.observe(store,msg('你真蠢',{cfg:c}));
  assert.equal(insult.relation.affinity,-10.99);
  assert.equal(insult.relation.grudge,1);
  E.observe(store,msg('我明天考试',{cfg:c}));
  E.observe(store,msg('别再问我考试的事了',{cfg:c}));
  E.observe(store,msg('谢谢你',{cfg:c,userId:'222'}));
  const owner=key+'::222',before=structuredClone(store.users[owner]);
  const u=store.users[person], old=structuredClone(u);
  assert.throws(()=>resetGuestScores({...store,key},null));
  assert.equal(resetGuestScores({...store,key},222,t+5000),1);
  assert.deepEqual(structuredClone(store.users[owner]),before);
  assert.deepEqual(structuredClone(u.episodes),old.episodes);
  assert.equal(u.events,old.events);
  assert.deepEqual(u.growth.preferences,old.growth.preferences);
  assert.equal(u.growth.score+u.growth.harm+u.growth.stability,0);
  assert.equal(u.strikes.length,0);
  const copy=E.normalizeEmotionStore(JSON.parse(JSON.stringify(store)));
  const later=t+30*86400000;
  const b=normalizeBond(copy.users[person].bond,later);
  for(const k of BOND_KEYS) assert.equal(b[k],0);
  const plan=E.expressionFor(copy,key,c,uid,later);
  assert.equal(plan.attitude,'平常');
  assert.doesNotMatch(plan.prompt,/没翻篇|不太信|不太看得上/);
  const thanks=E.observe(copy,msg('谢谢你',{atMs:later,cfg:c}));
  assert.equal(thanks.relation.affinity,.49);
  assert.equal(copy.users[person].bond.trust,.73);
  assert.equal(copy.users[person].bond.resetAt,t+5000);
});

test('清分版本只能应用到匹配的群快照，新互动和落盘失败都不能覆盖',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qq-emotion-guest-'));
  try {
    const {store,say}=setup();say('谢谢你');
    let success=false;
    const deps={STATE_DIR:dir,emotionStore:store,emotionReplay:createEmotionReplay(),cfg:{ownerQQ:222},
      saveEmotionStore(){},flushEmotionStore(){return success}};
    const backup=()=>archiveAction(deps,key,{action:'backup'}).id;
    const basedOn=backup(),id=backup(),file=path.join(dir,'emotion-versions','42',id);
    const draft=JSON.parse(fs.readFileSync(file,'utf8'));
    resetGuestScores(draft,222);
    fs.writeFileSync(file,JSON.stringify(draft));
    const restore=()=>archiveAction(deps,key,{action:'restore',id,confirm:true,basedOn});
    const before=JSON.stringify(store);
    assert.throws(restore,/写入失败/);
    assert.equal(JSON.stringify(store),before);
    success=true;
    say('你真蠢');
    assert.throws(restore,/群状态已变更/);
    assert.ok(store.users[person].score>0);
    const next=backup();
    const newDraft=JSON.parse(fs.readFileSync(path.join(dir,'emotion-versions','42',next),'utf8'));
    resetGuestScores(newDraft,222);
    fs.writeFileSync(file,JSON.stringify(newDraft));
    assert.ok(archiveAction(deps,key,{action:'restore',id,confirm:true,basedOn:next}).ok);
    assert.equal(store.users[person].score,0);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
