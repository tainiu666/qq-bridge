import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {bridgeHarness} from './audit-bridge-harness.mjs';
import {createEmotionReplay} from '../src/emotion-replay.js';
import {editMember} from '../src/console/emotion-members.js';
import {normalizeEmotionConfig,emptyEmotionStore,normalizeEmotionStore,observe,expressionFor,formatEmotionPrompt,
  noteSelfSpoke,finishConcern,setMoodState,decayMood} from '../src/emotion.js';

const key='group:456', id='789', person=key+'::'+id, at=1800000000000, day=86400000;
const cfg=normalizeEmotionConfig();
const input=(text,n,extra={})=>({convKey:key,cfg,userId:id,messageId:String(n),atMs:at+n*1000,
  addressedToSelf:true,dedup:true,hour:12,text,...extra});

test('撤回较早消息，重算跨成员后续消息、回放和出站钟，手工编辑优先',()=>{
  const store=emptyEmotionStore(), replay=createEmotionReplay(), ref=emptyEmotionStore();
  const sequence=[input('你真蠢',1),input('谢谢你',2,{userId:'456'}),input('我明天要考试',3)];
  for (const [n,msg] of sequence.entries()) {
    const cap=replay.capture(store,cfg,msg,n,msg.messageId);
    replay.record(msg,cfg,cap,observe(store,msg));
    if (n) observe(ref,msg);
    else for (const s of [store,ref]) noteSelfSpoke(s,key,at+1500);
  }
  assert.equal(replay.retract(store,key,'1',cfg),true);
  assert.deepEqual(structuredClone(store),structuredClone(ref));
  assert.equal(replay.list(key).length,2);
  assert.ok(replay.correction(store,key,cfg));
  assert.equal(observe(store,sequence[2]).reason,'duplicate');
  store.users[person].affinity=55;
  assert.equal(replay.retract(store,key,'2',cfg),false);
  assert.equal(store.users[person].affinity,55);
});

test('群、个人、共情、冲突修复与开关隔离',()=>{
  const s=emptyEmotionStore();
  observe(s,input('你真蠢',1));
  const plan=uid=>expressionFor(s,key,cfg,uid,at+2000);
  assert.equal(plan(id).mood,'生气');
  assert.notEqual(plan('333').mood,'生气');
  assert.ok(plan(id).initiative<plan('333').initiative);
  assert.equal(expressionFor(s,'group:1',cfg,id,at+2000).snapshot.mood.anger,cfg.baseline.anger);
  assert.equal(s.users[person].repair.stage,'hurt');
  const trust=s.users[person].bond.trust;
  observe(s,input('对不起',2));
  assert.equal(s.users[person].repair.stage,'apologized');
  assert.ok(s.users[person].bond.trust<=trust);
  observe(s,input('谢谢你',3));
  assert.equal(s.users[person].repair.stage,'rebuilding');
  const v3=emptyEmotionStore();
  observe(v3,input('你真蠢',1,{cfg:normalizeEmotionConfig({v31:false})}));
  assert.ok(!v3.users[person].personal && !v3.users[person].repair);
  const e=observe(s,input('我今天很难过',4));
  assert.match(e.diagnostics.current,/共情/);
  assert.equal(expressionFor(s,key,cfg,'333',at+5000).empathy,'');
  const exam=emptyEmotionStore();
  observe(exam,input('我明天要考试',1));
  const proactive=()=>formatEmotionPrompt(exam,key,cfg,{followUpUserId:id,nowMs:at+1800000});
  assert.match(proactive(),/考试/);
  finishConcern(exam,key,id,at+1799999);
  assert.doesNotMatch(proactive(),/考试/);
  assert.doesNotMatch(formatEmotionPrompt(exam,key,cfg,{followUpUserId:'333',nowMs:at+1800000}),/考试/);
});

test('欢迎回归、作品反馈、过期和主动关心不复读',()=>{
  for (const [line,expected] of [['我回来了',/欢迎/],['你画得真好看',/得意/],['我明天要考试',/考试/]]) {
    const s=emptyEmotionStore();
    const result=observe(s,input(line,1));
    assert.notEqual(result.diagnostics.current,'无');
    const prompt=offset=>formatEmotionPrompt(s,key,cfg,{followUpUserId:id,nowMs:at+offset});
    assert.match(prompt(1200000),expected);
    assert.doesNotMatch(prompt(8*day),/【主动关心】/);
    finishConcern(s,key,id,at+1200001);
    assert.doesNotMatch(prompt(day),/【主动关心】/);
  }
});

test('管理员可把衰减后的数值改回原分，未调整分量保持衰减',()=>{
  const s=emptyEmotionStore();
  observe(s,input('你真蠢',1));
  const u=s.users[person];
  u.affinity=50; u.score=6;
  const now=at+day*20;
  assert.ok(editMember(s,person,id,{affinity:50,grudge:6},cfg,now).ok);
  assert.equal(s.users[person].lastAt,now);
  assert.equal(s.users[person].scoreAt,now);
  assert.equal(editMember(s,person,id,{affinity:50,grudge:6},cfg,now).status,409);
  const c=s.convs[key], old=decayMood(c.mood,cfg,c.moodAt,now);
  setMoodState(s,key,{joy:.8},{cfg,nowMs:now});
  assert.equal(c.mood.anger,old.anger);
  assert.equal(c.history.at(-1).reason,'手动调整');
  assert.equal(u.history[0].affinity<0,true);
});

test('90 天合成流量，采样保留长周期，重启、边界与容量',()=>{
  let store=emptyEmotionStore();
  const lines=['谢谢你','你真蠢','对不起','我明天考试','你好','你真棒','一起打游戏','我好难过'];
  const start=performance.now();
  const count=90*48;
  for (let i=0;i<count;i++) {
    observe(store,input(lines[i%lines.length],i,{atMs:at+i*day/48}));
    if (i%480===479) store=normalizeEmotionStore(JSON.parse(JSON.stringify(store)));
  }
  const ms=performance.now()-start;
  const u=store.users[person], c=store.convs[key];
  for (const h of [c.history,u.history]) {
    assert.ok(h.length<=300 && h.length>50);
    assert.ok(h.at(-1).at-h[0].at>28*day);
    assert.ok(h.at(-1).at-h[0].at<=30*day);
  }
  assert.ok(c.seen.length<=160 && u.episodes.items.length<=24);
  for (const k of Object.keys(cfg.traits)) assert.ok(Math.abs(c.traits[k]-50)<=12);
  for (const v of Object.values(u.personal.mood)) assert.ok(v>=0 && v<=1);
  assert.ok(Math.abs(u.affinity)<=100);
  const size=Buffer.byteLength(JSON.stringify(store));
  assert.ok(size<96*1024);
  console.log('V3.1 synthetic',count,'events',Math.round(ms),'ms',size,'bytes',c.history.length,u.history.length);
});

test('隔离桥接 HTTP 多轮试算、记忆锁、备份、跨群拒绝和恢复',async()=>{
  const h=await bridgeHarness({config:{allow:{groups:['456','457']}}});
  h.setMode('reserved2');
  const server=h.startConsoleServer();
  try {
    if (!server.listening) await once(server,'listening');
    const url='http://127.0.0.1:'+server.address().port+'/api/socialV2/emotion-v3';
    const headers={'content-type':'application/json','x-console-token':'fixture-console-token'};
    const post=async(action,body={})=>(await fetch(url,{method:'POST',headers,body:JSON.stringify({key,userId:id,action,...body})})).json();
    const read=async()=>(await fetch(url+'?key='+key,{headers})).json();
    const record=(n,text)=>h.recordEmotionV2(h.cfg,key,{messageId:String(n),seq:n,userId:id,atMs:Date.now(),text,addressedToSelf:true});
    record(1,'你真蠢');record(2,'我明天考试');
    h.handleRecallNotice({notice_type:'group_recall',group_id:456,message_id:1});
    const first=await read();
    assert.equal(first.version,'3.4');
    assert.equal(first.members[0].grudge,0);
    assert.equal(first.members[0].affinity,0);
    assert.ok(first.members[0].plan && first.events[0].before.mood);
    const before=JSON.stringify(h.emotionStore);
    const sim=await post('simulate',{text:'你真蠢\n对不起\n谢谢你'});
    assert.equal(sim.rows.length,3);
    assert.equal(JSON.stringify(h.emotionStore),before);
    const b=await post('backup');
    assert.ok(b.id);
    const memory=patch=>post('memory',{patch});
    assert.ok((await memory({action:'add',summary:'测试手工记录',locked:true})).ok);
    const m=(await read()).members[0].episodes.find(e=>e.type==='manual');
    assert.ok(m);
    assert.equal((await memory({action:'delete',id:m.id})).ok,false);
    assert.ok((await memory({action:'edit',id:m.id,locked:false})).ok);
    assert.ok((await memory({action:'edit',id:m.id,pinned:true})).ok);
    assert.ok((await post('export')).data.users[person]);
    assert.equal((await post('restore',{id:b.id,confirm:true,key:'group:457'})).ok,false);
    assert.equal((await post('restore',{id:'../x',confirm:true})).ok,false);
    assert.equal((await post('restore',{id:b.id})).ok,false);
    assert.ok((await post('restore',{id:b.id,confirm:true})).ok);
    const last=await read();
    assert.equal(last.backups.length,2);
    assert.deepEqual(last.members[0].episodes,first.members[0].episodes);
    assert.equal(last.events.length,0);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await h.close();
  }
});
