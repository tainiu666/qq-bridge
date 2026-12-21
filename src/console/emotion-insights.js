import {relationBond} from '../emotion/relations.js';
import { expressionFor, emotionKey } from '../emotion.js';
import { normalizeBond } from '../emotion/bonds.js';
import { growthView } from '../emotion/adapt.js';
import { decayMood, BOND_CAPS, dayKeyOf } from '../emotion/state.js';
import { normalizeEpisodes, editEpisode, setEpisodeStatus } from '../emotion/episodes.js';
import { normalizeRepair } from '../emotion/repair.js';
import { trendWindow } from '../emotion/history.js';

export function preview(store,key,c,id,at,owner,global) {
  const plan = expressionFor(store,key,c,id,at,owner,global);
  if (!plan) return null;
  const {prompt,snapshot,...safe} = plan;
  return {...safe,moodValues:snapshot.mood};
}
export function profile(store,key,row,c,now,global,redact) {
  const u = store.users[emotionKey(key,row.userId)];
  const bond = relationBond(u,now,row.isOwner);
  const episodes = normalizeEpisodes(u?.episodes,now).items.map(m=>({...m,status:m.status}));
  for (const m of [...bond.memories,...episodes]) m.summary = redact(m.summary);
  const personal=u?.personal ? {...u.personal,mood:decayMood(u.personal.mood,c,u.personal.at,now)} : null;
  const budget=row.isOwner || !c.v32 || !c.v31 || c.mode!=='v3' ? null : Object.fromEntries(
    Object.entries(BOND_CAPS).map(([k,max])=>[k,{max,used:u?.bondBudget?.day===dayKeyOf(now)?u.bondBudget[k]:0}]));
  return {...row,budget,noFollow:!!u.episodes?.noFollow,mediaLimits:u.mediaLimits||{},personal,growth:growthView(u.growth,now,row.isOwner),bond,episodes,repair:normalizeRepair(u?.repair,now),
    history:trendWindow(u?.history,'30d',now),
    plan:preview(store,key,c,row.userId,now,row.isOwner,global)};
}

export function reviseMemory(u,patch,at) {
  if (patch?.action==='status' && u && ['pending','completed','cancelled','blocked'].includes(patch.status)) {
    u.episodes=setEpisodeStatus(u.episodes,patch.id,patch.status,at);
    return;
  }
  if (!patch || !u || !['add','edit','delete'].includes(patch.action)) throw Error('无效记忆');
  if (patch.source !== 'bond') {
    u.episodes = editEpisode(u.episodes,patch,at);
    return;
  }
  const memories = normalizeBond(u.bond,at).memories;
  const m = memories.find(x=>x.at===patch.at && x.type===patch.type && x.messageId===patch.messageId);
  if (!m || patch.action==='add') throw Error('记录已更新');
  if (m.locked && (patch.action!=='edit' || patch.locked!==false || patch.summary!=null || patch.pinned!=null))
    throw Error('请先解锁');
  if (patch.action==='delete') memories.splice(memories.indexOf(m),1);
  else {
    if (patch.summary!==undefined) {
      if (typeof patch.summary!=='string' || !patch.summary.trim() || patch.summary.length>48) throw Error('无效摘要');
      m.summary=patch.summary.trim();
      m.manual=true;
    }
    for (const field of ['pinned','locked']) if (typeof patch[field]==='boolean') m[field]=patch[field];
  }
  u.bond={...u.bond,memories};
}
