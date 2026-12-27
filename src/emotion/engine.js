import {updateTopicBoundary} from './episodes.js';
import {mediaLimits} from './media-policy.js';
import {normalizeGrowth} from './adapt.js';
import { appendTrend } from './history.js';
import { updatePersonal, memberTrend, groupTraits } from './continuity.js';
import { normalizeBond } from './bonds.js';
import { createHash } from 'node:crypto';
import { decayedScore, isGoodwill } from '../attitude.js';
import { BOND_CAPS, EMOTION_PRIMITIVES, DEFAULT_EMOTION, normalizeEmotionConfig, emotionKey, baselineMood,
  decayMood, snapshotOf, num, clamp, clamp01, r2, dayKeyOf, scoreAtOf, isPrivateConv,
  emptyFatigueWindow, fatigueKeyOf, ensureFatigueWindow, pruneFatigueWindow,
  countFatigueInWindow, pushFatigueTs } from './state.js';
import { appraise } from './appraisal.js';
import { isAttackEvent } from './priority.js';
import { evolveBond } from './bonds.js';
import { positiveMoodFactor, nextReaction } from './expression.js';
import { normalizeRepair } from './repair.js';
import { ownerLocked, lockOwnerRelation, relationTierOf, decayedAffinity, getRelation } from './relations.js';

// 只提高确认为冒犯的好感损失，普通反馈、记仇和情绪强度仍沿用原规则。
const INSULT_LOSS_FACTOR = 1.2;

// 关系分与本轮情绪分开计算。相同表达不因跨过 20 分而突然涨价。
const AFFINITY_WEIGHTS = Object.freeze({
  hug:0.5, flirt:0.6, praise_work:1.1, order:0.35, tool_use:0.6,
  poke:0.4, sticker:0.5, media:0.5
});
function guestAffinity(parts, prior, before, now) {
  const notes=[];
  const attack=parts.find(p=>isAttackEvent(p.id));
  if (attack) {
    // 一条攻击只按冒犯计，不叠加催促，也不允许感谢、拥抱抵扣。
    const count=(prior?.strikes||[]).filter(s=>s.at<=now && now-s.at<10*60000).length;
    const extra=Math.min(3,count)*0.1;
    if (extra) notes.push('连续冒犯加重 '+Math.round(extra*100)+'%');
    if (parts.some(p=>p.value>0)) notes.push('冒犯不抵扣');
    const loss=-attack.value*(1+extra);
    if (loss>20.4) notes.push('单次冒犯扣分封顶');
    return {delta:-Math.min(20.4,loss),notes};
  }
  const loss=Math.min(0,...parts.map(p=>p.value));
  if (loss<0) return {delta:loss,notes};
  const gains=parts.filter(p=>p.value>0);
  if (!gains.length) return {delta:0,notes};
  const peak=Math.max(...gains.map(p=>p.value));
  const rest=gains.reduce((sum,p)=>sum+p.value,0)-peak;
  if (gains.length>1) notes.push('次要正向事件只计 25%');
  const progress=clamp((before.affinity-20)/80,0,1);
  const factor=1-progress*0.4;
  if (progress>0) notes.push('高好感增长放缓');
  const apology=gains.some(p=>p.id==='apology');
  if (apology && !(before.grudge>0)) return {delta:0,notes:['无记仇时道歉只缓和情绪']};
  const stage=normalizeRepair(prior?.repair,now).stage;
  const recovery=apology ? 1 : ({hurt:0.4,apologized:0.65,rebuilding:0.85}[stage]??1);
  if (recovery<1) notes.push('修复期收益 '+Math.round(recovery*100)+'%');
  const value=(peak+rest*0.25)*factor*recovery;
  if (value>1.2) notes.push('单条正向上限 1.20');
  return {delta:Math.min(1.2,value),notes};
}

// ---------------------------------------------------------------- 观察：更新心情与关系

function tenderConv(store, convKey, nowMs, cfg) {
  if (!store.convs) store.convs = {};
  let conv = store.convs[convKey];
  if (!conv) {
    conv = {
      mood: baselineMood(cfg),
      moodAt: nowMs,
      lastMessageAt: 0,
      lastIncomingAt: 0,
      lastSelfAt: 0,
      ignoredCountedAt: 0,
      lastIgnoredAt: 0,
      lastLateNightAt: 0,
      events: 0,
      lastEvents: [],
      fatigue: emptyFatigueWindow()
    };
    store.convs[convKey] = conv;
  }
  return conv;
}

function tenderUser(store, convKey, userId, name, nowMs) {
  if (!store.users) store.users = {};
  const key = emotionKey(convKey, userId);
  let u = store.users[key];
  if (!u) {
    u = { convKey, userId, name: name || '某个群友', affinity: 0, score: 0, scoreAt: nowMs, strikes: [], firstAt: nowMs, lastAt: nowMs, events: 0 };
    store.users[key] = u;
  }
  if (name && name !== u.name) u.name = name;
  return u;
}

/** 她开口了（发消息/发语音）。用来判断「她说的话是不是没人接」。 */
export function noteSelfSpoke(store, convKey, nowMs) {
  const now = num(nowMs, Date.now());
  const conv = tenderConv(store, convKey, now, null);
  conv.lastSelfAt = now;
  conv.lastMessageAt = now;
  return conv;
}

/**
 * 吃一条进来的消息，更新心情和关系。
 * 入参：{ convKey, userId, name, text, targetText, addressedToSelf, isOwner, isSelf, atMs, hour }
 * 返回：{ changed, events, snapshotBefore, snapshotAfter, relation }
 */
export function observe(store, input) {
  const c = (input?.cfg && input.cfg.halfLife) ? input.cfg : normalizeEmotionConfig(input?.emotionCfg, input?.grudgeCfg);
  const convKey = String(input?.convKey || '');
  const userId = String(input?.userId || '');
  const now = num(input?.atMs, Date.now());
  const name = String(input?.name || '').trim();
  if (!c.enabled || !convKey) {
    return { changed: false, mutated: false, events: [], reason: c.enabled ? 'missing-conv' : 'emotion-disabled' };
  }
  // 私聊不记情绪：主人 2026-11-25 要求，私聊里心情不起伏，只留好感账。
  if (isPrivateConv(convKey, c)) {
    return { changed: false, mutated: false, events: [], reason: 'private-skip' };
  }
  const conv = tenderConv(store, convKey, now, c);
  const enhanced = c.v31 && c.mode === 'v3';
  const unified = enhanced && c.v32;
  const id = String(input.messageId ?? '').slice(0,80);
  if (enhanced && input.dedup && id) {
    if (conv.seen?.includes(id)) return {changed:false,mutated:false,events:[],reason:'duplicate'};
    conv.seen = [...(conv.seen || []),id].slice(-160);
  }
  const beforeMood = decayMood(conv.mood, c, conv.moodAt, now);
  const before = { ...snapshotOf(store, convKey, c, now) };
  const relBefore = userId ? getRelation(store, convKey, userId, c, now) : { affinity: 0, grudge: 0 };

  // 「被无视」：她说完之后没人回她，然后来了条不冲她的话（每条她自己发的话最多算一次）
  // 「被无视」得同时满足：不是她自己发的、不是管理员主动找她、距她开口已过 grace、上一段自发言没记过、且过了冷却
  const locked=ownerLocked(c,userId);
  const fromOwner = c.ownerQQ ? locked : !!input?.isOwner;
  if (fromOwner!==!!input.isOwner) input={...input,isOwner:fromOwner};
  let positiveScale=fromOwner ? 1 : c.guestPositiveScale ?? 0.5;
  const selfGapMin = (now - num(conv.lastSelfAt, 0)) / 60000;
  const ignoreCooled = (now - num(conv.lastIgnoredAt, 0)) >= num(c.ignoredCooldownMin, 30) * 60000;
  const ignoredSelf = !!input?.isSelf ? false
    : (!fromOwner
      && conv.lastSelfAt > 0
      && conv.lastSelfAt !== num(conv.ignoredCountedAt, 0)
      && selfGapMin >= num(c.ignoredGraceMin, 4)
      && ignoreCooled);

  const gapMinutes = conv.lastIncomingAt > 0 ? Math.max(0, (now - conv.lastIncomingAt) / 60000) : 0;
  const hour = Number.isFinite(Number(input?.hour)) ? Number(input.hour) : new Date(now).getHours();
  const stimulus = {
    context: input.context, hint: input.hint,
    text: input?.text,
    targetText: input?.targetText,
    addressedToSelf: input?.addressedToSelf,
    addressedToOther: input?.addressedToOther,
    isOwner: input?.isOwner,
    selfNames: input?.selfNames,
    stickerOnly: input?.stickerOnly,
    hasMedia: input?.hasMedia,
    isPoke: input?.isPoke,
    gapMinutes,
    hour,
    atMs: now,
    lastLateNightAt: conv.lastLateNightAt,
    lateNightAllowed: input?.lateNightAllowed,
    ignoredSelf
  };
  const assess = mode => appraise(stimulus, { ...c, mode }, { affinity: relBefore.affinity });
  const legacy = assess('legacy');
  const current = c.mode === 'legacy' ? legacy : assess('v3');
  const appraisal = c.mode === 'v3' || !c.mode ? current : legacy;
  const meaning = appraisal.meaning;
  const messageId = String(input.messageId ?? '').slice(0, 80);

  // 来源权重：主人 > 熟人 > 路人
  const sourceWeight = input?.isOwner
    ? c.ownerWeight
    : (relBefore.affinity >= 20 ? c.familiarWeight : c.strangerWeight);

  const prior = store.users?.[emotionKey(convKey,userId)];
  const apologyAt = prior?.repair?.apologyAt || 0;
  const repeatApology = unified && apologyAt>0 && apologyAt>=(prior.repair.lastConflictAt||0) &&
    (prior.repair.stage!=='steady' || now-apologyAt<3600000) && appraisal.events.some(e=>e.id==='apology');
  const moodDelta = {};
  for (const p of EMOTION_PRIMITIVES) moodDelta[p] = 0;
  const calibrated=unified && !fromOwner;
  const parts=[];
  let relDelta = 0, affinityNotes=[];
  const applied = [];
  // 疲劳系数数的是「这条之前」的历史：同一条消息里推两次不算连刷。
  // 计分窗口和 conv.lastEvents 分家：图、表情、拍一拍再多，也挤不掉窗口里的同种事件。
  const fatigue = ensureFatigueWindow(conv);
  pruneFatigueWindow(fatigue, now, c.fatigueWindowMin);
  const pendingEvents = [];
  const pendingTexts = [];
  const normalizedText = String(input?.text || '').trim().toLowerCase();
  // 同一人的重复善意按内容衰减，第四次起不再累计长期收益。
  const attack=calibrated && appraisal.events.some(e=>isAttackEvent(e.id));
  const signals=attack ? appraisal.events.filter(e=>e.rel<=0) : appraisal.events;
  const normalizedKey=normalizedText.normalize('NFKC').replace(/[\s\p{P}]/gu,'');
  // 短句末尾的序号和装饰符不制造新的复读额度，作品反馈保留作品编号。
  const repeatText=calibrated && signals.some(e=>['thanks','hug','praise','flirt'].includes(e.id))
    ? normalizedKey.replace(/[\p{N}\p{Extended_Pictographic}\uFE0F\u200D]+$/gu,'') : normalizedKey;
  const digest=normalizedText && createHash('sha256').update(repeatText).digest('hex').slice(0,24);
  const firstPositive=signals.find(e=>e.rel>0);
  const repeatKey=digest && userId && unified && !fromOwner && appraisal.targeted
    ? fatigueKeyOf(userId,firstPositive?.id||'positive',digest) : '';
  const repeated=repeatKey ? countFatigueInWindow(fatigue.tx,repeatKey,now,c.fatigueWindowMin) : 0;
  if (repeatKey && !firstPositive) pendingTexts.push(repeatKey);
  const repeatScale=c.fatigueStrength>0 && repeated>=3 ? 0 : 1;
  positiveScale*=attack ? 0 : repeatScale;
  const textHash = userId && normalizedText && appraisal.events.some((event) => event.rel > 0)
    ? digest
    : '';
  for (const ev of signals) {
    if (repeatApology && (ev.id==='apology' || ev.rel>0)) continue;
    // 计数读的是「本条之前」的窗口：同一条消息里同种事件推两次也不自我加倍。
    const eventKey=unified && ev.rel>0 && userId ? userId+'_'+ev.id : ev.id;
    if (eventKey!==ev.id && fatigue.ev[ev.id] && !Object.keys(fatigue.ev).some(k=>k.endsWith('_'+ev.id)))
      fatigue.ev[eventKey]=[...fatigue.ev[ev.id]];
    const repeats = countFatigueInWindow(fatigue.ev, eventKey, now, c.fatigueWindowMin);
    const fatigueRate = 1 / (1 + c.fatigueStrength * repeats);
    const w = ev.weight * sourceWeight * fatigueRate * c.gain;
    for (const [p, d] of Object.entries(ev.mood)) moodDelta[p] = (moodDelta[p] || 0) + num(d, 0) * w;
    // 正向关系收益也受「同一个人复读同一句话」的疲劳限制；骂人/记仇不吃这层，
    // 免得靠复读把好感刷满，也免得真挨骂时被疲劳吞掉。
    const hasPositiveText = ev.rel > 0 && textHash;
    const textKey = hasPositiveText ? fatigueKeyOf(userId, ev.id, textHash) : '';
    let relFactor = 1;
    if (textKey) {
      const sameText = countFatigueInWindow(fatigue.tx, textKey, now, c.fatigueWindowMin);
      relFactor = 1 / (1 + c.fatigueStrength * sameText);
    }
    // 群友正向倍率叠加在好感倍率上，负向仍按原规则。
    if (calibrated) {
      if (ev.rel>0) relFactor=Math.min(relFactor,fatigueRate);
      relFactor*=AFFINITY_WEIGHTS[ev.id]??1;
    }
    const relPiece = ev.rel * ev.weight * (calibrated?c.strangerWeight:sourceWeight) * relFactor;
    const value=relPiece > 0 ? relPiece * c.relGainScale * positiveScale : relPiece * c.relLossScale * (ev.id==='insult' && !fromOwner ? INSULT_LOSS_FACTOR : 1);
    if (calibrated) parts.push({id:ev.id,value});
    else relDelta+=value;
    applied.push({ id: ev.id, label: ev.label, weight: r2(ev.weight), w: r2(w), fatigue: r2(fatigueRate), relFactor: r2(relFactor), detail: ev.detail });
    // UI 那份照旧只留最近 8 条，计分另走 fatigue 表。
    conv.lastEvents.push({ id: ev.id, at: now, w: r2(w), uid: hasPositiveText ? userId : '', textHash: hasPositiveText ? textHash : '' });
    pendingEvents.push(eventKey);
    if (eventKey!==ev.id) pendingEvents.push(ev.id);
    if (textKey) pendingTexts.push(textKey);
  }
  if (calibrated) {
    const score=guestAffinity(parts,prior,relBefore,now);
    relDelta=score.delta;
    affinityNotes=score.notes;
    if (attack && signals.length!==appraisal.events.length) affinityNotes.push('冒犯不抵扣，不生成正向经历');
    if (!repeatScale) affinityNotes.push('复读不再增加好感');
    if (repeatApology) affinityNotes.push('重复道歉不增加好感');
  }
  for (const id of pendingEvents) pushFatigueTs(fatigue.ev, id, now);
  for (const key of pendingTexts) pushFatigueTs(fatigue.tx, key, now);
  if (conv.lastEvents.length > 8) conv.lastEvents = conv.lastEvents.slice(-8);

  // 主人主动找她说话本身就是「没被冷落」：气先落一点，不然一条条累上去永远哄不好
  if (fromOwner && (!meaning || !input.addressedToOther || appraisal.targeted) && !appraisal.disrespect) {
    moodDelta.hurt = num(moodDelta.hurt, 0) - 0.04;
    moodDelta.bored = num(moodDelta.bored, 0) - 0.03;
    moodDelta.anger = num(moodDelta.anger, 0) - 0.02;
  }

  // 落到心情上（先夹住单条上限，再夹 0..1）
  const nextMood = {};
  for (const p of EMOTION_PRIMITIVES) {
    const d = clamp(num(moodDelta[p], 0), -c.maxMessageDelta, c.maxMessageDelta);
    const factor=positiveMoodFactor(p,d,positiveScale);
    nextMood[p] = clamp01(beforeMood[p] + d*factor);
  }
  conv.mood = nextMood;
  conv.moodAt = now;
  conv.events = Math.max(0, Math.floor(num(conv.events, 0))) + (applied.length ? 1 : 0);
  conv.lastIncomingAt = now;
  conv.lastMessageAt = now;
  if (applied.some((e) => e.id === 'late_night')) conv.lastLateNightAt = now;
  // 只有真的记了「没人接」才消费冷却；冲她来的回应/主人找她只是把这段沉默关掉。
  const ignoreApplied = applied.some((e) => e.id === 'ignore_self');
  if (ignoreApplied) { conv.ignoredCountedAt = conv.lastSelfAt; conv.lastIgnoredAt = now; }
  else if ((appraisal.targeted || fromOwner) && conv.lastSelfAt) conv.ignoredCountedAt = conv.lastSelfAt;

  // 关系：好感 + 记仇分 + 骂人原文
  let relation = null, episode = '', penalty=0, limited=0;
  const implicitFollow = unified && prior && !input.addressedToOther && !appraisal.targeted &&
    now>=prior.lastAt && now-prior.lastAt<600000;
  if (implicitFollow && (prior.episodes || prior.mediaLimits)) {
    prior.mediaLimits=mediaLimits(prior.mediaLimits,input.text);
    prior.episodes=updateTopicBoundary(prior.episodes,{text:input.text,at:now,messageId,targeted:true});
  }
  if (userId && (applied.length > 0 || !relBefore.name || meaning?.empathy || (meaning && appraisal.targeted))) {
    const u = tenderUser(store, convKey, userId, name, now);
    if (unified && !fromOwner && !prior) {
      u.bond=normalizeBond({resetAt:now},now);
      u.growth=normalizeGrowth({score:0},now);
    }
    if (unified && appraisal.targeted) {
      u.mediaLimits=mediaLimits(u.mediaLimits,input.text);
      if (repeatApology || meaning?.uncertain)
        u.episodes=updateTopicBoundary(u.episodes,{text:input.text,at:now,messageId,targeted:true});
    }
    u.scoreAt = scoreAtOf(u);
    const baseAffinity = decayedAffinity(u.affinity, u.lastAt, now, c.relationDecayDays);
    // 【每日正向封顶 2026-11-25】群友靠一天猛夸把好感刷上去的路堵死：
    // 正向增量先扣掉今天已涨的部分，超出的直接丢掉；负向不受这个上限约束。
    let relApplied = locked ? 0 : relDelta;
    if (relDelta > 0 && !locked) {
      const dayKey = dayKeyOf(now);
      if (u.gainDay !== dayKey) { u.gainDay = dayKey; u.gainToday = 0; }
      const remain = Math.max(0, num(c.dailyGainCap, DEFAULT_EMOTION.dailyGainCap) - num(u.gainToday, 0));
      relApplied = Math.min(relDelta, remain, 100-baseAffinity);
      if (relApplied<relDelta) affinityNotes.push(remain<=100-baseAffinity?'当日额度限制':'好感已达上限');
      u.gainToday = r2(num(u.gainToday, 0) + Math.max(0, relApplied));
    }
    limited=locked ? 0 : r2(Math.max(0,relDelta-relApplied));
    u.affinity = clamp(r2(baseAffinity + relApplied), -100, 100);
    u.firstAt = num(u.firstAt, now) || now;
    u.events = Math.max(0, Math.floor(num(u.events, 0))) + 1;
    const insult = applied.find((e) => e.id === 'insult');
    const soothe = applied.find((e) => e.id === 'apology');
    if (insult && !locked && !(input?.isOwner && c.grudge.ownerExempt) && !isGoodwill(c.grudge, userId, name)) {
      const baseScore = decayedScore(u.score, scoreAtOf(u), now, c.grudge.decayDays);
      u.score = Math.min(50,r2(baseScore + Math.max(1, insult.weight * 2)));
      u.scoreAt = now;
      u.strikes = [...(Array.isArray(u.strikes) ? u.strikes : []), {
        at: now,
        weight: r2(insult.weight),
        text: String(input?.text || '').slice(0, 40),
        hits: [],
        messageId, via: 'emotion'
      }].slice(-c.grudge.maxStrikes);
      penalty=3 * INSULT_LOSS_FACTOR;
      u.affinity = clamp(r2(u.affinity - penalty), -100, 100);
    }
    if (soothe) {
      u.score = r2(Math.max(0, decayedScore(u.score, scoreAtOf(u), now, c.grudge.decayDays) * (unified ? 0.65 : 0.35)));
      u.scoreAt = now;
    }
    if (meaning && !meaning.uncertain && !repeatApology && (appraisal.targeted || input.isPoke ||
        (!input.addressedToOther && (input.hasMedia || input.stickerOnly)))) {
      const relevant = applied.filter(e => !['silence','ignore_self','gossip','envy'].includes(e.id));
      const beforeBond = normalizeBond(u.bond, now);
      u.bond = evolveBond(u.bond, { events: relevant, at: now, messageId,
        empathy: meaning.empathy ? 0.7 : 0.5, targeted: appraisal.targeted });
      if (enhanced) episode = updatePersonal(u,conv,c,input,relevant.map(e=>({...e,mood:appraisal.events.find(a=>a.id===e.id)?.mood})),
        attack?'':meaning.empathy,beforeBond,now,appraisal.targeted,positiveScale,attack);
      // 只缩放本次结算净增量，不改变存量、自然衰减、失望和冲突惩罚。
      const day=dayKeyOf(now);
      const budget=u.bondBudget?.day===day ? u.bondBudget :
        {day,...Object.fromEntries(Object.keys(BOND_CAPS).map(k=>[k,0]))};
      const capped=[];
      for (const [k,limit] of Object.entries(BOND_CAPS)) {
        const delta=r2((u.bond[k]-beforeBond[k])*positiveScale);
        if (u.bond[k]<=beforeBond[k]) continue;
        const gain=calibrated ? Math.min(delta,Math.max(0,r2(limit-budget[k]))) : delta;
        u.bond[k]=r2(beforeBond[k]+gain);
        if (calibrated && gain>0) {
          budget[k]=r2(budget[k]+gain);
          u.bondBudget=budget;
        }
        if (gain<delta) capped.push(k);
      }
      if (capped.length) affinityNotes.push('今日关系额度已达上限：'+capped.map(k=>({trust:'信任',familiarity:'熟悉',intimacy:'亲密',respect:'尊重',comfort:'舒适'})[k]).join('、'));
    }
    u.lastAt = now;
    if (locked) lockOwnerRelation(u,now);
    if (enhanced) memberTrend(u,c,now,applied.map(e=>e.label).join('、') || (meaning.empathy ? '共情' : episode || '互动'));
    relation = { name: u.name, affinity: u.affinity, grudge: u.score, tier: relationTierOf(u.affinity).key, label: relationTierOf(u.affinity).label };
  }

  // 会话数量上限：最久没说话的先扔
  const convKeys = Object.keys(store.convs || {});
  if (convKeys.length > c.maxConvs) {
    convKeys.sort((a, b) => num(store.convs[a]?.lastMessageAt, 0) - num(store.convs[b]?.lastMessageAt, 0));
    for (const k of convKeys.slice(0, convKeys.length - c.maxConvs)) delete store.convs[k];
  }

  // 主人安抚作为同一次入站结算的一部分，重算也使用原时间。
  let intervention;
  if (locked && input.intervention) {
    const target=input.intervention.target;
    const result=target ? forgive(store,convKey,target,{cfg:c,nowMs:now})
      : sootheMood(store,convKey,{cfg:c,nowMs:now,amount:0.35});
    intervention={action:target?'原谅':'安抚',changed:result.changed,count:result.affected?.length||0};
  }
  const after = snapshotOf(store, convKey, c, now);
  if (meaning) {
    if (applied.length || meaning.empathy) conv.reaction = nextReaction(conv.reaction, {at: now, events: applied, empathy: meaning.empathy, positiveScale});
    const person = store.users[emotionKey(convKey, userId)];
    if (person && meaning.empathy) person.concern = {
      at:now, messageId, empathy:meaning.empathy, directed:appraisal.targeted
    };
    if (person && !meaning.empathy && appraisal.targeted) delete person.concern;
  }
  if (enhanced && applied.length) conv.traits = groupTraits(conv,c,now,applied);
  const labels = a => {
    const names = a.events.map(e=>e.label);
    if (a.meaning?.empathy) names.push('共情');
    if (a===current && episode && !a.events.length) names.push(episode);
    return names.join('、') || '无';
  };
  conv.history = appendTrend(conv.history,{at:now,valence:after.valence,reason:labels(appraisal)});
  const why = repeatApology ? '重复道歉，等待后续行动，不重复结算' : current.meaning?.reason;
  const reason = (!why || why.includes('无可判定信号')) && labels(current) !== '无' ? '识别到' + labels(current) : why;
  return {
    trace:{sourceWeight,affinityNotes,positiveScale,locked,intervention,penalty,limited,repeated,rawDelta:locked?0:r2(relDelta),
      relDelta:locked?0:r2((relation?.affinity??relBefore.affinity)-relBefore.affinity),cap:c.dailyGainCap,reason,
      events:applied.map(({label,w,fatigue,relFactor})=>({label,w,fatigue,relFactor}))},
    diagnostics: {legacy: labels(legacy), current: labels(current), ...current.meaning, reason,
      delta: r2(after.valence - before.valence)},
    changed: applied.length > 0,
    // 即使没有事件，lastIncomingAt/moodAt/关系展示名也已经被这条消息推进过；
    // 上层保存逻辑据此落盘「主人平静安抚」「最后来消息时间」这类无事件变更。
    mutated: true,
    events: applied,
    ignoredSelf: ignoreApplied,
    gapMinutes: r2(gapMinutes),
    snapshotBefore: before,
    snapshotAfter: after,
    relation
  };
}

// ---------------------------------------------------------------- 干预

/** 哄：气消一大半、委屈掉、开心抬到基线以上。 */
export function sootheMood(store, convKey, opts) {
  const c = opts?.cfg || DEFAULT_EMOTION;
  const now = num(opts?.nowMs, Date.now());
  const amount = clamp(num(opts?.amount, 0.35), 0, 0.95);
  const conv = store?.convs?.[convKey];
  if (!conv) return { changed: false };
  const mood = decayMood(conv.mood, c, conv.moodAt, now);
  const next = { ...mood };
  next.anger = clamp01(c.baseline.anger + (mood.anger - c.baseline.anger) * amount);
  next.hurt = clamp01(c.baseline.hurt + (mood.hurt - c.baseline.hurt) * amount);
  next.joy = clamp01(Math.max(mood.joy, c.baseline.joy + 0.2));
  next.shy = clamp01(mood.shy + 0.12);
  next.lust = clamp01(mood.lust + 0.1);
  next.bored = clamp01(c.baseline.bored + (mood.bored - c.baseline.bored) * amount);
  const targeted=!!opts?.userId;
  if (!targeted) delete conv.reaction;
  if (c.v31 && c.v32) {
    if (!targeted) delete conv.manual;
    if (!opts?.moodOnly) for (const u of Object.values(store.users || {})) {
      if (u.convKey!==convKey || !u.personal || (opts?.userId && String(opts.userId)!==String(u.userId))) continue;
      const m=decayMood(u.personal.mood,c,u.personal.at,now);
      for (const p of ['anger','hurt']) m[p]=c.baseline[p]+(m[p]-c.baseline[p])*amount;
      m.joy=Math.max(m.joy,c.baseline.joy);
      u.personal={at:now,mood:m};
      delete u.nuance;
    }
  }
  if (!targeted) {
    conv.mood = next;
    conv.moodAt = now;
    recordIntervention(store,convKey,c,now,'安抚');
  }
  // 记仇分一起顺下去：气消一大半，剩下的不够 1 分就直接出名单（跟老脾气表一致）。
  // moodOnly 用于「点名赦免」：只降共享心情，绝不能顺手改到别人的记仇。
  const affected = [];
  if (opts?.moodOnly !== true && opts?.withGrudge !== false) {
    for (const u of Object.values(store?.users || {})) {
      if (!u || u.convKey !== convKey || (opts?.userId && String(opts.userId)!==String(u.userId))) continue;
      const was = decayedScore(u.score, scoreAtOf(u), now, c.grudge.decayDays);
      if (was <= 0) continue;
      const eased = r2(was * amount);
      u.score = eased < 1 ? 0 : eased;
      // 只动记仇自己的钟；不能碰 lastAt，否则会顺手给旧好感续命。
      u.scoreAt = now;
      if (c.v31) memberTrend(u,c,now,"安抚");
      affected.push({ name: u.name, userId: u.userId, before: was, after: u.score });
    }
  }
  return { changed: true, before: mood, after: targeted ? mood : next, affected, moodOnly: opts?.moodOnly === true || opts?.withGrudge === false };
}

function recordIntervention(store,key,c,at,reason) {
  const conv = store.convs[key];
  conv.history = appendTrend(conv.history,{at,valence:snapshotOf(store,key,c,at).valence,reason});
  delete conv.reaction;
}

export function resetMood(store, convKey, cfg, nowMs) {
  const c = cfg || DEFAULT_EMOTION;
  const now = num(nowMs, Date.now());
  const conv = tenderConv(store, convKey, now, c);
  conv.mood = baselineMood(c);
  conv.moodAt = now;
  delete conv.reaction;
  recordIntervention(store,convKey,c,now,'重置心情');
  delete conv.manual;
  for (const u of Object.values(store.users || {})) if (u.convKey === convKey) {delete u.personal; delete u.nuance;}
  conv.lastEvents = [];
  // 重置要连计分窗口一起清：不然刚「重新认识」，下一句夸还被上次的连刷压着。
  conv.fatigue = emptyFatigueWindow();
  return { changed: true, after: snapshotOf(store, convKey, c, now) };
}

/**
 * 手动设定心情分量（控制台用）。
 * 只覆盖传入的分量，其余保留当前值；moodAt 会更新成现在，避免被衰减钟立刻吃掉。
 * reset=true 时直接回到基准心情，等价于「重新认识」。
 */
export function setMoodState(store, convKey, patch, opts) {
  const c = opts?.cfg || DEFAULT_EMOTION;
  const now = num(opts?.nowMs, Date.now());
  const conv = tenderConv(store, convKey, now, c);
  const before = snapshotOf(store, convKey, c, now);
  if (opts?.reset) {
    resetMood(store,convKey,c,now);
    return { changed: true, changedKeys: [], before, after: snapshotOf(store, convKey, c, now) };
  }
  const next = {...before.mood};
  const changedKeys = [];
  for (const p of EMOTION_PRIMITIVES) {
    const raw = patch?.[p];
    if (raw === undefined || raw === null || raw === '') continue;
    const value = clamp01(raw);
    if (Math.abs(value - num(next[p], 0)) > 1e-6) changedKeys.push(p);
    next[p] = value;
  }
  if (changedKeys.length) {
    if (c.v31 && c.v32) {
      const prior=conv.manual;
      const manual=decayMood(prior?.mood,c,prior?.at,now);
      const keys=[...new Set([...Object.keys(prior?.mood||{}),...changedKeys])];
      conv.manual={at:now,mood:Object.fromEntries(keys.map(k=>[k,changedKeys.includes(k)?next[k]:manual[k]]))};
      for (const u of Object.values(store.users||{})) if (u.convKey===convKey && u.personal) {
        const mood=decayMood(u.personal.mood,c,u.personal.at,now);
        for (const k of changedKeys) mood[k]=next[k];
        u.personal={mood,at:now};
        delete u.nuance;
      }
    }
    conv.mood = next;
    conv.moodAt = now;
    recordIntervention(store,convKey,c,now,'手动调整');
  }
  return { changed: changedKeys.length > 0, changedKeys, before, after: snapshotOf(store, convKey, c, now) };
}

/**
 * 手动改写某个群友的好感 / 记仇分（控制台用）。
 * 好感夹在 −100..100，记仇夹在 0..50；改写记仇时同时重设 scoreAt，
 * 否则老衰减钟会拿旧时间戳当场把数值削掉一截，控制台看起来像没保存。
 */
export function setRelationValues(store, convKey, userId, patch, opts) {
  const c = opts?.cfg || DEFAULT_EMOTION;
  const now = num(opts?.nowMs, Date.now());
  const id = String(userId ?? '').trim();
  if (!id) throw new Error('缺少 QQ 号');
  if (ownerLocked(c,id)) throw new Error('主人关系已锁定');
  const u = tenderUser(store, convKey, id, patch?.name, now);
  const before = {
    affinity: r2(num(u.affinity, 0)),
    grudge: r2(decayedScore(u.score, scoreAtOf(u), now, c.grudge.decayDays))
  };
  if (patch?.name) u.name = String(patch.name).slice(0, 40);
  if (patch?.affinity !== undefined && patch?.affinity !== null && patch?.affinity !== '') {
    u.affinity = r2(clamp(num(patch.affinity, u.affinity), -100, 100));
  }
  if (patch?.grudge !== undefined && patch?.grudge !== null && patch?.grudge !== '') {
    u.score = r2(clamp(num(patch.grudge, u.score), 0, 50));
    u.scoreAt = now;
  }
  u.lastAt = now;
  return { changed: true, userId: id, name: u.name, before, after: { affinity: u.affinity, grudge: u.score } };
}

/** 手动删除一条群友关系记录（控制台用）。 */
export function removeRelation(store, convKey, userId, opts) {
  const id = String(userId ?? '').trim();
  const key = emotionKey(convKey, id);
  if (!id || ownerLocked(opts?.cfg,id) || !store?.users?.[key]) return { removed: false, userId: id };
  const name = store.users[key].name;
  delete store.users[key];
  return { removed: true, userId: id, name };
}


/**
 * 管理员赦免：清掉某个人（或整个会话）的记仇分，好感同时回正一点。
 *
 * 选择顺序是硬规矩：**先精确 QQ，再唯一精确名字，最后唯一子串**。
 * 精确 QQ 命中时绝不再拿名字/子串去猜（否则「111」这种数字 QQ 会误伤名字里带 111 的人）。
 * 名字/子串对上一个以上时，只有在「真实欠着记仇」的候选恰好唯一时才动手；否则算歧义，原样不动。
 * 点名赦免只碰命中的那一笔，心情单独降（moodOnly），不会顺手把别人的记仇也冲淡。
 * 整会话赦免只处理当前还有实际记仇的账，已经清零的人不会因为再喊一次「原谅」就白涨好感。
 */
export function forgive(store, convKey, who, opts) {
  const c = opts?.cfg || DEFAULT_EMOTION;
  const now = num(opts?.nowMs, Date.now());
  const target = String(who || '').trim();
  const entries = Object.entries(store?.users || {}).filter(([, u]) => u && u.convKey === convKey);
  const scoreOf = (u) => decayedScore(u?.score, scoreAtOf(u), now, c.grudge.decayDays);
  const isDebt = ([, u]) => scoreOf(u) > 0 || (c.v32 && c.v31 && u.repair && u.repair.stage!=='steady');
  const candidateInfo = ([, u]) => ({ name: u.name || '某个群友', userId: String(u.userId || ''), grudge: scoreOf(u) });

  let selected = [];
  let reason = '';
  if (!target) {
    // 整会话：只动仍然欠着的账；已经清零的记录不许再涨好感。
    selected = entries.filter(isDebt);
    reason = selected.length ? 'global' : 'empty';
  } else {
    const exactId = entries.filter(([, u]) => String(u.userId || '') === target);
    // 数字编号必须精确命中，防止回退到昵称片段而赦免其他成员。
    if (!exactId.length && /^\d+$/.test(target)) return {changed:false,affected:[],reason:'not-found'};
    if (exactId.length) {
      // 精确 QQ 优先，且不退回名字匹配。同一个 QQ 若有重复记录，只清真正欠账的那几笔。
      selected = exactId.filter(isDebt);
      reason = selected.length ? 'pardoned' : 'no-grudge';
    } else {
      const exactName = entries.filter(([, u]) => String(u.name || '').trim() === target);
      if (exactName.length) {
        if (exactName.length === 1) {
          selected = exactName.filter(isDebt);
          reason = selected.length ? 'pardoned' : 'no-grudge';
        } else {
          const debt = exactName.filter(isDebt);
          if (debt.length === 1) {
            selected = debt;
            reason = 'pardoned';
          } else {
            reason = 'ambiguous';
            return { changed: false, affected: [], reason, candidates: exactName.map(candidateInfo) };
          }
        }
      } else {
        const bySubstring = entries.filter(([, u]) => String(u.name || '').includes(target));
        if (!bySubstring.length) {
          reason = 'not-found';
        } else if (bySubstring.length === 1) {
          selected = bySubstring.filter(isDebt);
          reason = selected.length ? 'pardoned' : 'no-grudge';
        } else {
          const debt = bySubstring.filter(isDebt);
          if (debt.length === 1) {
            selected = debt;
            reason = 'pardoned';
          } else {
            reason = 'ambiguous';
            return { changed: false, affected: [], reason, candidates: bySubstring.map(candidateInfo) };
          }
        }
      }
    }
  }

  const affected = [];
  for (const [key, u] of selected) {
    const before = scoreOf(u);
    delete u.nuance;
    if (u.growth) u.growth={...u.growth,harm:0,repair:0};
    u.score = 0;
    delete u.personal;
    delete u.repair;
    for (const m of u.bond?.memories ?? []) if (m.type === 'conflict') m.resolved = true;
    u.scoreAt = now;
    if (before>0) {
      u.affinity = clamp(r2(decayedAffinity(u.affinity,u.lastAt,now,c.relationDecayDays) + Math.min(20,4+before*2)),-100,100);
      u.lastAt = now;
    }
    if (c.v31) memberTrend(u,c,now,'管理员原谅');
    affected.push({ key, name: u.name, userId: u.userId, before, after: 0 });
  }
  // 只有真的划掉了账才顺心情；没点名/没对上的情况不许偷偷改 mood。
  const mood = affected.length
    ? sootheMood(store, convKey, { cfg: c, nowMs: now, amount: 0.2, moodOnly: true })
    : null;
  return {
    changed: affected.length > 0,
    affected,
    reason: affected.length ? reason : (reason === 'pardoned' ? 'no-grudge' : reason),
    mood
  };
}
