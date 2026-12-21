import { advanceGrowth } from './adapt.js';
import { advanceNuance } from './nuance.js';
import { decayMood, clamp01, clamp, EMOTION_PRIMITIVES, snapshotOf, scoreAtOf } from './state.js';
import { normalizeBond } from './bonds.js';
import { advanceRepair } from './repair.js';
import { evolveEpisodes, updateTopicBoundary } from './episodes.js';
import { positiveMoodFactor, nextReaction } from './expression.js';
import { growTraits, projectMood, traitFactors } from './personality.js';
import { appendTrend } from './history.js';
import { decayedScore } from '../attitude.js';
import { decayedAffinity } from './relations.js';

export function memberTrend(u,c,at,reason) {
  const {trust,intimacy} = normalizeBond(u.bond,at);
  u.history = appendTrend(u.history,{at,trust,intimacy,reason,
    affinity:decayedAffinity(u.affinity,u.lastAt,at,c.relationDecayDays),
    grudge:decayedScore(u.score,scoreAtOf(u),at,c.grudge.decayDays)});
}

import {mediaFeedback} from './media-policy.js';
export {mediaFeedback};

export function initialPersonal(conv,c,at,u) {
  const src = u?.personal || (c.v32 && conv?.manual);
  return decayMood(src?.mood,c,src?.at,at);
}

export function updatePersonal(u,conv,c,input,events,empathy,before,at,targeted,positiveScale=1,attack=false) {
  const prev = u.personal;
  const mood = initialPersonal(conv,c,at,u);
  // 只取属于本人的事件，环境信号不记在发言人身上。
  for (const p of EMOTION_PRIMITIVES) {
    const d = events.reduce((sum,e)=>sum+(e.mood?.[p] || 0)*e.w,0);
    const factor=positiveMoodFactor(p,d,positiveScale);
    mood[p] = clamp01(mood[p]+clamp(d,-c.maxMessageDelta,c.maxMessageDelta)*factor);
  }
  if (c.v32 && events.some(e=>e.id==='apology') && u.repair?.stage==='hurt') {
    const old=initialPersonal(conv,c,at,u);
    for (const k of ['anger','hurt']) mood[k]=c.baseline[k]+Math.max(0,old[k]-c.baseline[k])*0.55;
    mood.joy=Math.min(c.baseline.joy,mood.joy);
  }
  const reaction = events.length || empathy ? nextReaction(prev?.reaction,{at,events,empathy,positiveScale}) : prev?.reaction;
  u.personal = {mood,at,...(reaction ? {reaction} : {})};
  if (!targeted) return '';
  const previousProgress=u.repair?.progress;
  const {bond,repair} = advanceRepair(u.repair,{at,events,before,after:u.bond,
    factor:traitFactors(conv.traits || c.traits).repair});
  u.bond = bond;
  u.repair = repair;
  const oldEpisodes = u.episodes;
  u.episodes = attack ? updateTopicBoundary(u.episodes,{text:input.text,at,messageId:input.messageId,targeted:true}) : evolveEpisodes(u.episodes,{text:input.text,at,messageId:String(input.messageId ?? '').slice(0,80),
    events,empathy:empathy ? 0.7 : traitFactors(conv.traits || c.traits).empathy*0.5,targeted,lastAt:u.lastAt,affinity:u.affinity});
  if (c.v32) {
    const extra=positiveScale>0 ? mediaFeedback(input.text) : [];
    if (u.episodes?.items?.some(m=>m.status==='completed' && oldEpisodes?.items?.some(old=>old.id===m.id && old.status==='pending')))
      extra.push({id:'relief',w:1});
    const ctx={at,mood,events:[...events,...extra],empathy,affinity:u.affinity,grudge:u.score,bond,repair,
      traits:conv.traits||c.traits,owner:!!input.isOwner};
    // 成长模块接收本次互动的信号强度，不能每次重复结算累计记仇和已有好感。
    const improvement=Math.max(0,repair.progress-(previousProgress||0));
    u.growth=advanceGrowth(u.growth,{at,positiveScale,events:ctx.events,
      empathy:empathy ? 0.25 : 0,affinity:Math.max(0,u.affinity)/100*(events.some(e=>e.id==='thanks'||e.id==='praise')?0.2:0),
      bond:Math.max(0,bond.trust-before.trust)/10,grudge:0,repair:improvement/100});
    if (events.length || empathy || extra.some(e=>e.id==='relief')) u.nuance=advanceNuance(u.nuance,{...ctx,repair:repair.stage==='apologized'?0.5:improvement/100});
    if (repair.stage!=='steady') {
      for (const m of bond.memories) {
        if (m.type==='reconcile' && !m.manual) m.summary='已经收到道歉，信任还在恢复';
        if (m.type==='conflict' && before.memories.some(o=>o.at===m.at && !o.resolved)) m.resolved=false;
      }
    } else if (repair.lastConflictAt) {
      for (const m of bond.memories) if (m.type==='conflict' && m.at<=repair.lastConflictAt) m.resolved=true;
    }
  }
  return u.episodes?.items?.findLast(m=>m.at===at && m.type!=='manual')?.summary || '';
}

export function groupTraits(conv,c,at,events=[]) {
  // 计分事件的强度先降到十分之一，避免一轮闲聊就把人格推到边界。
  const slow = events.map(({id,w})=>({id,w:w*0.1}));
  return growTraits(conv?.traits || c.traits,{at,events:slow,baseline:c.traits});
}

export function spirit(store,c,at) {
  const global = {tired:c.baseline.tired,bored:c.baseline.bored};
  for (const [key,conv] of Object.entries(store.convs)) {
    if (!key.startsWith('group:') || !conv) continue;
    const m = decayMood(conv.mood,c,conv.moodAt,at);
    for (const p of ['tired','bored']) global[p] = Math.max(global[p],m[p]);
  }
  return global;
}

export function listenerSnapshot(store,key,c,at,u,traits,global) {
  const groupMood = snapshotOf(store,key,c,at).mood;
  const personalMood = initialPersonal(store.convs[key],c,at,u);
  if (c.v32) for (const k of ['anger','hurt','joy','shy','smug','lust']) groupMood[k]=c.baseline[k];
  // 性格模块用百分制，运行时心情统一为 0..1。
  const scale = (m,n)=>Object.fromEntries(Object.entries(m).map(([k,v])=>[k,v*n]));
  const projected = projectMood({groupMood:scale(groupMood,100),personalMood:scale(personalMood,100),
    globalMood:scale(global || spirit(store,c,at),100),baseline:scale(c.baseline,100),traits});
  const mood=scale(projected,0.01);
  if (c.v32 && !u?.personal && store.convs[key]?.manual) Object.assign(mood,personalMood);
  const conv = {...store.convs[key], mood,moodAt:at};
  return snapshotOf({convs:{[key]:conv}},key,c,at);
}
