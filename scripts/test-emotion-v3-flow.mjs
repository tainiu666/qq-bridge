import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import {
  emptyEmotionStore, normalizeEmotionStore, normalizeEmotionConfig, observe, expressionFor,
  forgetEmotionMessage, getRelation, forgive, formatEmotionPrompt
} from '../src/emotion.js';
import { pruneEmotionStore } from './emotion-prune.mjs';
import { localEmotionHint } from '../src/emotion/model.js';

const key = 'group:456';
const person = key + '::789';
const cfg = normalizeEmotionConfig({});
const at = new Date(2026, 11, 21, 12).getTime();
function say(store, text, extra = {}) {
  return observe(store, {cfg,convKey:key,userId:'789',messageId:'100',atMs:at,
    text,addressedToSelf:true,...extra});
}

test('V3 旧库迁移、语义案例、双轨和回退', () => {
  const migrated = normalizeEmotionStore({version:2,users:{[person]:{
    affinity:23,score:3,scoreAt:at,lastAt:at,gainDay:'2026-12-21',gainToday:4
  }}});
  assert.equal(migrated.version,3);
  assert.equal(getRelation(migrated,key,'789',cfg,at).grudge,3);
  assert.equal(migrated.users[person].gainToday,4);
  for (const text of ['你一点也不可爱','我不喜欢你','别抱抱我','我没说你真蠢','你帮我插个书签','我今天骑车摔了，腿好疼']) {
    const store = emptyEmotionStore();
    const result = say(store,text);
    assert.equal(store.users[person].affinity,0,text);
    assert.equal(store.users[person].score,0,text);
    assert.ok(!result.events.some(e => /^(praise|flirt|hug|dirty_talk|insult)$/.test(e.id)),text);
  }
  assert.equal(say(emptyEmotionStore(),'我今天骑车摔了，腿好疼').diagnostics.empathy,'sad');
  const feedback = say(emptyEmotionStore(),'你这张图画得不行，腿画歪了');
  assert.deepEqual(feedback.events.map(e=>e.id),['feedback']);
  const old = emptyEmotionStore(), shadow = emptyEmotionStore();
  say(old,'我不喜欢你',{cfg:normalizeEmotionConfig({mode:'legacy'})});
  const result = say(shadow,'我不喜欢你',{cfg:normalizeEmotionConfig({mode:'shadow'})});
  assert.notEqual(result.diagnostics.current,result.diagnostics.legacy);
  assert.deepEqual(old,shadow);
  assert.ok(old.users[person].affinity > 0);
  assert.equal(say(old,'你好',{convKey:'private:123'}).mutated,false);
});

test('冲突、道歉、管理员原谅、撤回、重启、按人共情', () => {
  const s = emptyEmotionStore();
  const insult = say(s,'对不起，你真蠢');
  assert.ok(insult.events.some(e => e.id === 'insult'));
  assert.ok(!insult.events.some(e => e.id === 'apology'));
  assert.ok(s.users[person].score >= 1);
  const restored = normalizeEmotionStore(JSON.parse(JSON.stringify(s)));
  assert.ok(restored.users[person].bond.memories.some(m => m.type === 'conflict'));
  forgive(restored,key,'789',{cfg,nowMs:at+1});
  assert.ok(restored.users[person].bond.memories.every(m => m.resolved));
  restored.users[person].affinity = 0;
  pruneEmotionStore(restored,cfg,at+2);
  assert.ok(restored.users[person]?.bond.memories.length);
  assert.equal(forgetEmotionMessage(s,key,'100'),true);
  assert.equal(s.users[person].strikes.length,0);
  assert.equal(s.users[person].bond.memories.length,0);
  say(s,'我今天有点难过',{messageId:'101',atMs:at+1});
  const reloaded = normalizeEmotionStore(s);
  const plan = expressionFor(reloaded,key,cfg,'789',at+2);
  assert.equal(plan.empathy,'sad');
  assert.match(formatEmotionPrompt(reloaded,key,cfg,{followUpUserId:'789',nowMs:at+1200000}),/轻声关心/);
  assert.doesNotMatch(formatEmotionPrompt(reloaded,key,cfg,{followUpUserId:'456',nowMs:at+1200000}),/轻声关心/);
  assert.equal(plan.voiceProfile,'sweet');
  assert.equal(expressionFor(reloaded,key,cfg,'456',at+2).empathy,'');
  assert.equal(expressionFor(reloaded,'group:123',cfg,'789',at+2).empathy,'');
  assert.equal(expressionFor(reloaded,key,cfg,'789',at+16*60000).empathy,'');
  assert.match(formatEmotionPrompt(reloaded,key,cfg,{targetUserId:'789',nowMs:at+2}),/难过/);
});

test('可选模型只接受白名单高置信分类，失败回退',async () => {
  const options = {enabled:true,model:'fixture',port:9999};
  const hint = {intent:'neutral',senderEmotion:'sad',confidence:0.9};
  const fake = payload => async (url,init) => {
    assert.match(url,/^http:\/\/127\.0\.0\.1:9999\//);
    assert.equal(init.redirect,'error');
    return {ok:true,json:async()=>({choices:[{message:{content:JSON.stringify(payload)}}]})};
  };
  assert.deepEqual(await localEmotionHint(options,'示例',fake({...hint,score:99})),hint);
  assert.equal(await localEmotionHint(options,'示例',fake({...hint,confidence:0.4})),undefined);
  assert.equal(await localEmotionHint(options,'示例',async()=>{throw Error('offline')}),undefined);
});

test('隔离桥接端到端，模拟只读、管理员纠正与并发保护',async () => {
  const h = await bridgeHarness({config:{allow:{groups:['456'],private:['123']}}});
  h.setMode('reserved2');
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await once(server,'listening');
    const endpoint = 'http://127.0.0.1:'+server.address().port+'/api/socialV2/emotion-v3';
    const headers = {'content-type':'application/json','x-console-token':'fixture-console-token'};
    const post = body => fetch(endpoint,{method:'POST',headers,body:JSON.stringify({key,...body})});
    const read = async () => (await fetch(endpoint+'?key='+key,{headers})).json();
    const send = (id,text) => h.handleIncoming('group','456',{self_id:3333333333,user_id:789,
      message_id:id,sender:{nickname:'测试群友'},message:[{type:'at',data:{qq:3333333333}},{type:'text',data:{text}}]},h.cfg);
    await send(201,'我今天有点难过');
    assert.equal(h.emotionVoiceBiasV2(key,{targetUserId:'789'}).voiceProfile,'sweet');
    assert.match(h.buildWakePromptV2(key,'message@seq1'),/难过/);
    assert.equal((await fetch(endpoint+'?key='+key)).status,401);
    assert.equal((await fetch(endpoint+'?key='+key,{headers:{...headers,'x-agent-call':'1'}})).status,403);
    assert.equal((await fetch(endpoint+'?key=private:123',{headers})).status,400);
    const before = JSON.stringify(h.emotionStore);
    const first = await read();
    assert.ok(first.events[0].correctable);
    assert.equal(first.members[0].userId,'789');
    const simulated = await (await post({action:'simulate',userId:'789',text:'我不喜欢你'})).json();
    assert.ok(simulated.ok);
    assert.notEqual(simulated.current,simulated.legacy);
    assert.equal(JSON.stringify(h.emotionStore),before);
    await send(202,'谢谢你');
    const latest = await read();
    assert.ok(latest.events[0].correctable, JSON.stringify(latest.events));
    assert.equal((await post({action:'undo',id:first.events[0].id})).status,409);
    assert.equal((await post({action:'undo',id:latest.events[0].id})).status,200);
    assert.equal(JSON.stringify(h.emotionStore),before);
    const mutate = body => fetch(endpoint.replace('emotion-v3','relation'),{
      headers,method:'POST',body:JSON.stringify({key,userId:'789',...body})
    });
    const index = await (await fetch(endpoint,{headers})).json();
    assert.equal(index.key,key);
    assert.deepEqual(index.groups,[key]);
    assert.equal(index.settings.mode,'v3');
    await send(203,'你个废物');
    const prior = (await read()).members[0];
    assert.ok(prior.bond.memories.some(m=>m.type==='conflict'&&!m.resolved));
    assert.equal((await mutate({bond:{trust:103}})).status,400);
    assert.equal((await mutate({bond:{trust:73}})).status,200);
    const edited = (await read()).members[0];
    assert.equal(edited.bond.trust,73);
    assert.equal(edited.affinity,prior.affinity);
    assert.equal((await mutate({action:'forgive'})).status,200);
    const forgiven = (await read()).members[0];
    assert.equal(forgiven.grudge,0);
    assert.equal(forgiven.affinity,prior.affinity);
    assert.ok(forgiven.bond.memories.every(m=>m.resolved));
    assert.equal((await mutate({action:'reset'})).status,200);
    const reset = (await read()).members[0];
    assert.equal(reset.affinity,0);
    assert.notEqual(reset.bond.trust,73);
    assert.deepEqual(reset.bond.memories,forgiven.bond.memories);
    assert.equal((await mutate({action:'remove'})).status,400);
    assert.equal((await mutate({action:'remove',confirmRemove:true})).status,200);
    assert.equal((await read()).members.length,0);
    assert.equal((await post({action:'settings',patch:{gain:9}})).status,400);
    const saved = await post({action:'settings',patch:{mode:'shadow',gain:0.7}});
    assert.equal(saved.status,200,await saved.text());
    assert.equal((await read()).settings.gain,0.7);
    assert.equal(h.emotionCfgOf(h.cfg).mode,'shadow');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await h.close();
  }
});
