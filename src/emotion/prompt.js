import { growthView } from './adapt.js';
import { nuanceView } from './nuance.js';
import { listAttitude, renderAttitudePrompt, renderGoodwillPrompt, tierText } from '../attitude.js';
import { EMOTION_PRIMITIVES, DEFAULT_EMOTION, emotionKey, baselineMood, snapshotOf, num, clamp } from './state.js';
import {relationBond,ownerLocked} from './relations.js';
import { describeBond, forgetBond } from './bonds.js';
import { decideExpression } from './expression.js';
import { getRelation, listRelations } from './relations.js';
import { toneProfile, voiceToneParams } from './tone.js';

// ---------------------------------------------------------------- 提示词不变式
// 行为底线句子统一放这里，测试与运行期共用同一份文本；改文案只改这一处。
export const PROMPT_RULES = Object.freeze({
  ownerDuty: (boss) => '- 心情只改语气，不改该做的事：' + boss + '叫你干活、' + boss + '问你话、' + boss + '@你，照常回应，该调工具就调，不许拿情绪当借口不干。',
  ownerOnly: (boss) => '- 这条只对' + boss + '一个人开后门。其他人不在豁免里：你印象不好的人，可以冷着、可以骂回去、可以不帮；心情不好就是不好，不用对谁强撑。',
  moodChanges: '- 心情会被他下一句话改：被夸会飘、被凶会冷、被冷落会蔫。别解释自己在什么情绪里，也别报数值，让它从说话的样子里露出来。',
  groupTone: '下面是对群友的语气参考。逐条确认对象，回主人时按对他的专属设定。',
  groupGrace: '- 日常接话、感谢和熟人打趣先按原话的善意接住。需要冷淡或回击时，只针对当下确实挑衅的群友。',
  grudgeBoundary: (ownerLabel) => '。对当事人不许撒娇，遇到挑衅明确表达边界，正事照常处理。名单外的人（包括' + ownerLabel + '）照旧。'
});

// 返回缺失的不变式名（空数组 = 通过）。只给回归用，不参与业务逻辑。
export function promptInvariantMisses(text, opts = {}) {
  const s = String(text || '');
  const boss = String(opts?.ownerLabel || '爸爸');
  const misses = [];
  const mode = opts?.mode || (opts?.group ? 'group' : opts?.ownerReply ? 'ownerReply' : 'default');
  if (mode === 'group') {
    if (!s.includes('逐条确认对象')) misses.push('group-target-check');
    if (!s.includes('只针对当下确实挑衅的群友')) misses.push('group-grace');
  } else if (mode === 'ownerReply') {
    if (!s.includes('他有事找你就照常回应')) misses.push('owner-reply');
    if (!s.includes('按对他的专属设定')) misses.push('owner-special');
  } else {
    if (!s.includes('心情只改语气，不改该做的事：' + boss)) misses.push('owner-duty');
    if (!s.includes('不许拿情绪当借口不干')) misses.push('owner-no-excuse');
    if (!s.includes('这条只对' + boss + '一个人开后门')) misses.push('owner-only');
  }
  if (opts?.grudge) {
    if (!s.includes('对当事人不许撒娇')) misses.push('grudge-boundary');
    if (!s.includes('照旧')) misses.push('grudge-outsiders');
  }
  return misses;
}


function moodNumbers(mood) {
  return EMOTION_PRIMITIVES.map((p) => p + ' ' + num(mood?.[p], 0).toFixed(2)).join('｜');
}

/** 心情段：这是每次唤醒都进 base 的核心。没有心情数据也要给一段「平静」。 */
export function renderMoodPrompt(snapshot, cfg, opts) {
  const c = cfg || DEFAULT_EMOTION;
  if (!c.enabled) return '';
  const snap = snapshot || { mood: baselineMood(c) };
  const tone = toneProfile(snap, c, { group: opts?.group });
  const lines = [];
  lines.push('【此刻的心情】' + tone.label);
  lines.push('自己的读数（0~1，只给你自己看，别念出来）：' + moodNumbers(snap.mood));
  lines.push('心情值 ' + tone.valence + '（正=松快，负=堵得慌）｜兴奋度 ' + tone.arousal + '（高=坐不住话多手快）');
  if (opts?.ownerReply) {
    lines.push('这份心情只供你感知自己。接主人的话按对他的专属设定，开心可以笑着认，心情不好可以坦白说感受。他有事找你就照常回应。');
    lines.push('群友的火气留在上一句。主人明确开玩笑时顺着接，认真指出作品或做事的问题时先接反馈，按他说的方向改。');
    return lines.join('\n');
  }
  lines.push(opts?.group ? PROMPT_RULES.groupTone : '这一阵只能这么说话：');
  lines.push('- 语气：' + tone.text);
  lines.push('- 句子：' + tone.length + '；基调 ' + tone.tone + '。');
  lines.push('- 主动：' + tone.initiative + '。');
  lines.push('- 表情包：' + tone.sticker + '。');
  if (opts?.group) {
    lines.push(PROMPT_RULES.groupGrace);
    return lines.join('\n');
  }
  const boss = String(opts?.ownerLabel || '爸爸');
  lines.push(PROMPT_RULES.ownerDuty(boss));
  lines.push(PROMPT_RULES.ownerOnly(boss));
  lines.push(PROMPT_RULES.moodChanges);
  return lines.join('\n');
}

/** 关系段：只列「她心里真有数的人」，并按亲疏给不同的给脸色。 */
export function renderRelationPrompt(relations, opts) {
  const list = Array.isArray(relations) ? relations : [];
  const ownerQQ = String(opts?.ownerQQ || '');
  const ownerLabel = String(opts?.ownerLabel || '爸爸');
  const limit = clamp(Math.floor(num(opts?.limit, 6)), 1, 12);
  const rows = list.filter((r) => r && (Math.abs(num(r.affinity, 0)) >= 6 || num(r.grudge, 0) >= 1));
  if (!rows.length) return '';
  const lines = ['【你心里对这几个人的位置】好感是你自己的私心刻度，别对谁都一样热：'];
  for (const r of rows.slice(0, limit)) {
    const isOwner = ownerQQ && String(r.userId || '') === ownerQQ;
    const who = isOwner ? ownerLabel : (r.name || '某个群友');
    const sign = num(r.affinity, 0) >= 0 ? '+' : '';
    const rel = (isOwner ? '（主人）' : '') + r.label + '（好感 ' + sign + r.affinity + (num(r.grudge, 0) >= 1 ? '，记着仇 ' + r.grudge : '') + '）';
    let how = '';
    if (opts?.v3 && (num(r.grudge, 0) >= 3 || num(r.affinity, 0) < -10))
      how = '保持距离，语气简短克制。对事不对人，正常请求照常处理。';
    else if (num(r.grudge, 0) >= 3) how = '冷着脸，短句，不给他画图不发福利；他嘴欠就骂回去。';
    else if (num(r.affinity, 0) >= 75) how = '心尖上的人：他说什么都好使，可以黏、可以骚、可以先软下来。';
    else if (num(r.affinity, 0) >= 45) how = '很吃得开：可以主动贴、给好脸色、多给一点。';
    else if (num(r.affinity, 0) >= 20) how = '熟：正常聊，可以接梗，不用刻意客气。';
    else if (num(r.affinity, 0) >= -10) how = '普通：客气但有边界，不主动献殷勤。';
    else if (num(r.affinity, 0) >= -35) how = '有点膈应：话少、少给脸、不主动找他；他使唤你，能拖就拖、能装没看见就装没看见，嘴欠就顶回去。';
    else how = '仇人档：能不理就不理，回了也是硬邦邦一句；他求你帮忙也可以不帮，凭什么给他脸。';
    lines.push('- ' + who + '：' + rel + '→ ' + how);
  }
  lines.push('（好感正=愿意给，负=不愿意搭理；这是你心里的账，不是要念出来的表。）');
  return lines.join('\n');
}

/** 提示词与语音共用按听者计算的表达方案。 */
import { listenerSnapshot, groupTraits } from './continuity.js';
import { traitFactors } from './personality.js';
import { repairPrompt, normalizeRepair } from './repair.js';
import { recallEpisodes, episodeReferencesMessage, forgetEpisode, markFollowed } from './episodes.js';

export function finishConcern(store,key,target,at) {
  const u = store.users[emotionKey(key,target)];
  if (u?.episodes) u.episodes = markFollowed(u.episodes,at);
}

export function expressionFor(store, key, cfg, target, at = Date.now(), owner = false, global) {
  const scopeOk = key.startsWith('group:') || (key.startsWith('private:') && cfg.privateScope === 'full');
  if (!cfg.enabled || cfg.mode !== 'v3' || !scopeOk) return null;
  const locked=ownerLocked(cfg,target);
  if (locked) owner=true;
  const u = target && store.users[emotionKey(key, target)];
  const unified=cfg.v31 && cfg.v32;
  const scoped = unified || (cfg.v31 && target && !owner);
  const traits = groupTraits(store.convs[key], cfg, at);
  const factors = traitFactors(traits);
  const snapshot = scoped ? listenerSnapshot(store,key,cfg,at,u,traits,global) : snapshotOf(store,key,cfg,at);
  // 无明确听者时保留群体喜悦，避免把个人怒气带入群体回复。
  if (unified && !target && !owner) {
    const group=snapshotOf(store,key,cfg,at);
    if (group.mood.joy>snapshot.mood.joy) {
      const mood={...snapshot.mood,joy:group.mood.joy};
      Object.assign(snapshot,snapshotOf({convs:{[key]:{...store.convs[key],mood,moodAt:at}}},key,cfg,at));
    }
  }
  const bond = u?.bond || locked ? relationBond(u,at,locked) : null;
  const empathy = u?.concern && at - u.concern.at < 15 * 60000 ? u.concern.empathy : '';
  const { affinity, grudge } = getRelation(store, key, target, cfg, at);
  const plan = decideExpression({ snapshot, reaction:scoped ? u?.personal?.reaction : store.convs[key]?.reaction,
    bond, affinity, grudge, empathy, at, owner, baseline:cfg.baseline });
  if (!owner && grudge >= cfg.grudge.threshold) {
    plan.voiceProfile = 'daily';
    plan.prompt = empathy ? '认真听对方说，保持边界，语气平稳。' : '保持距离，简短回应，正事照常处理。';
    plan.stickerMood = '平静';
  }
  const memory = !owner && u?.bond ? describeBond(bond).split('\n').slice(1, 5).join('\n') : '';
  const repair = scoped && !owner && u?.repair && normalizeRepair(u.repair,at);
  const caution = repair && repair.stage !== 'steady';
  if (cfg.v31 && !owner) {
    const initiative = plan.initiative*factors.initiative + (empathy ? (factors.empathy-1)*0.25 : 0);
    plan.initiative = Math.min(1,Math.max(0,initiative*(caution ? 0.55 : 1)));
    if (caution && plan.voiceProfile === 'sweet') plan.voiceProfile = 'daily';
  }
  const growth=unified && u?.growth && growthView(u.growth,at,locked);
  const nuance=unified && u?.nuance && at>=u.nuance.at && at-u.nuance.at<3600000 && nuanceView(u.nuance,{at,mood:snapshot.mood,events:[],empathy,affinity,repair:repair?.stage==='apologized'?0.5:0,traits,owner});
  const guarded=unified && !owner && (caution || grudge>=cfg.grudge.threshold);
  if (unified) {
    plan.initiative=clamp(plan.initiative*(growth?.initiative||1)*(nuance?.initiative||1),0,1);
    plan.compound=nuance?.compound || '';
    plan.stage=growth?.stage || '';
    if (guarded) {
      const hurt=(repair?.stage==='hurt' || grudge>=cfg.grudge.threshold) && snapshot.mood.anger>=cfg.baseline.anger+0.1;
      plan.mood=hurt ? '生气' : '平静';
      plan.secondary='';
      plan.compound=hurt?'闹别扭':repair?.stage==='apologized'?'缓和':'谨慎';
      plan.voiceProfile='daily';
      plan.stickerMood=empathy || !hurt ? '平静' : '生气';
      plan.attitude=hurt?'疏离':'谨慎';
      plan.replyStyle='克制';
      plan.initiative=Math.min(plan.initiative,hurt?0.16:0.35);
      plan.prompt=(empathy?'对方在倾诉，先认真听，温和回应。':'')+'保持分寸，暂时不撒娇、不调情。正事照常处理。';
    } else if (!empathy && !(owner && ['疏离', '冷淡'].includes(plan.attitude)) && nuance?.compound) {
      if (nuance.voiceProfile) plan.voiceProfile=nuance.voiceProfile;
      if (nuance.stickerMood) plan.stickerMood=nuance.stickerMood;
      plan.prompt=(owner?'按主人的专属设定接话。':'')+nuance.prompt;
    }
    const limits=u?.mediaLimits || {};
    for (const [k,label] of Object.entries({voice:'语音',sing:'唱歌',art:'画作',sticker:'表情包'}))
      if (limits[k]) plan.prompt+=' 对方拒绝主动发送'+label+'，仅限本人本次明确点播。';
    if (growth && !guarded) {
      const {art,sing}=growth.preferences;
      if (art<-0.2) plan.prompt+=' 对方不喜欢主动发图，仅按明确请求画图。';
      if (sing<-0.2) plan.prompt+=' 对方不喜欢主动唱歌，仅按明确请求唱歌。';
      if (!limits.art && art>0.2) plan.prompt+=' 对方喜欢你的画作，聊到创作时可以分享心得。';
      if (!limits.sing && sing>0.2) plan.prompt+=' 对方喜欢听你唱歌，聊音乐时可自然接话。';
    }
    if (growth?.preferences?.voice< -0.1 && !guarded) plan.prompt+=' 对方偏好文字，除非明确要求，优先文字。';
    if (limits.sticker || growth?.preferences?.sticker< -0.1) plan.stickerMood='';
    if (!limits.sticker && growth?.preferences?.sticker>0.1 && !guarded) plan.prompt+=' 合适时可以搭配一张表情，避免重复。';
    if (!limits.voice && growth?.preferences?.voice>0.1 && !guarded) plan.prompt+=' 对方喜欢语音，话题适合时可用短语音。';
  }
  const reasons = [owner ? '主人专属表达' : '好感 '+affinity+' · 记仇 '+grudge,
    bond && '信任 '+bond.trust+' · 亲密 '+bond.intimacy,
    growth?.reason,!guarded && nuance?.reason,empathy && '优先共情',caution && repair.reason,scoped && '按个人情绪与群内性格调整'].filter(Boolean);
  const prompt = [plan.prompt, !guarded && !owner && growth && '你们的关系处于'+growth.stage+'，按熟悉程度自然交流，不要念出阶段。', guarded ? '' : memory, caution && repairPrompt(repair,at), plan.stickerMood && '若适合发表情，可选' + plan.stickerMood]
    .filter(Boolean).join(' ');
  return {...plan, prompt, empathy, reasons, snapshot};
}

export function forgetEmotionMessage(store, key, messageId) {
  if (!messageId || !key.startsWith('group:')) return false;
  let changed = false;
  for (const u of Object.values(store.users)) {
    if (u.convKey !== key) continue;
    if (u.episodes && episodeReferencesMessage(u.episodes, messageId)) {
      const next = forgetEpisode(u.episodes,messageId);
      if (JSON.stringify(next) !== JSON.stringify(u.episodes)) {
        u.episodes = next;
        changed = true;
      }
    }
    if (u.bond?.memories.some(m => m.messageId === messageId)) {
      const conflict = u.bond.memories.find(m=>m.type==='conflict' && m.messageId===messageId);
      u.bond = forgetBond(u.bond, messageId);
      if (conflict && !u.bond.memories.some(m=>m.type==='conflict' && !m.resolved)) {
        if (u.repair?.lastConflictAt===conflict.at) delete u.repair;
        if (u.personal?.at===conflict.at) delete u.personal;
      }
      changed = true;
    }
    if (u.concern?.messageId === messageId) { delete u.concern; changed = true; }
    if (u.strikes?.some(s => s.messageId === messageId)) {
      u.strikes = u.strikes.filter(s => s.messageId !== messageId);
      changed = true;
    }
  }
  return changed;
}

export function formatEmotionPrompt(store, convKey, cfg, opts) {
  const c = cfg || DEFAULT_EMOTION;
  if (!c.enabled) return '';
  const now = num(opts?.nowMs, Date.now());
  const snap = snapshotOf(store, convKey, c, now);
  const group = String(convKey).startsWith('group:');
  const ownerReply = group && opts?.ownerReply === true;
  const parts = [];
  const target = ownerReply && opts?.ownerQQ ? String(opts.ownerQQ) : opts?.followUpUserId || opts?.targetUserId;
  const plan = expressionFor(store, convKey, c, target, now, ownerReply);
  const moodText = renderMoodPrompt(plan?.snapshot || snap, c, { ownerLabel: opts?.ownerLabel, group, ownerReply });
  const u = target && store.users[emotionKey(convKey,target)];
  const proactive = !!opts?.followUpUserId;
  const epItems = Array.isArray(u?.episodes?.items) ? u.episodes.items : [];
  const blocked = u?.episodes?.noFollow || u?.episodes?.muted?.length || epItems.some(m => m && m.status === 'blocked');
  const conflict = u?.repair && normalizeRepair(u.repair,now).stage !== 'steady';
  if (c.v31 && plan && !ownerReply && u?.episodes && (!proactive || !conflict)) {
    const pending = {
      ...u.episodes,
      items: proactive
        ? epItems.filter(m => m && (m.status === 'blocked' || (Number(m.at) || 0) > (u.episodes.lastFollowedAt || 0)))
        : epItems
    };
    const cue = recallEpisodes(pending,{text:opts?.text || ' ',at:now,proactive});
    if (proactive) {
      const care = cue.split('\n').find(line=>line.startsWith('【主动关心】'));
      if (care && !(u.concern?.directed && now-u.concern.at<3600000)) {
        parts.push(care+'。仅限话题合适时轻轻带过，不点名、不公开私事、不追问。');
        opts.onConcern?.(target);
      }
    } else if (opts?.text && cue) parts.push(cue);
  }
  // 主动窗口只延续最近一位主动倾诉者的话题，不指名，不带原文，也不绕过调度。
  const concern = opts?.followUpUserId && store.users[emotionKey(convKey, opts.followUpUserId)]?.concern;
  const followUp = plan && !blocked && (!c.v31 || !conflict) && concern?.directed && concern.empathy !== 'happy'
    && now - concern.at < 3600000 && (store.convs[convKey]?.lastSelfAt || 0) <= concern.at;
  if (followUp) parts.push('上一位群友曾向你倾诉。先确认话题还合适，可以轻声关心一句，不点名、不复述隐私、不追问。');
  const expression = plan?.prompt ? '【本轮表达】' + plan.prompt : '';
  if (ownerReply) return [moodText, expression].filter(Boolean).join('\n');
  if (moodText) parts.push(moodText);
  if (expression) parts.push(expression);
  const ownerQQ = String(opts?.ownerQQ || '');
  const otherGroupMember = (row) => !group || !ownerQQ || String(row.userId) !== ownerQQ;
  const relations = listRelations(store, convKey, { cfg: c, nowMs: now, minAbs: 6 }).filter(otherGroupMember);
  const relText = renderRelationPrompt(relations, {
    ownerQQ: opts?.ownerQQ,
    ownerLabel: opts?.ownerLabel,
    v3:c.mode === 'v3', limit: c.relationRenderLimit
  });
  if (relText) parts.push(relText);
  const grudgeEntries = listAttitude(store, convKey, { cfg: c.grudge, nowMs: now }).filter(otherGroupMember);
  const held = grudgeEntries.filter(e => e.tier >= 1).slice(0,8);
  const grudgeText = group && c.mode === 'v3'
    ? (held.length ? '【脾气·记仇名单】' + held.map(e => e.name + '（' + e.tierText + '）').join('、')
      + PROMPT_RULES.grudgeBoundary(opts?.ownerLabel || '主人') : '')
    : renderAttitudePrompt(grudgeEntries, { ownerLabel: opts?.ownerLabel });
  if (grudgeText) parts.push(grudgeText);
  const goodwillText = renderGoodwillPrompt(c.grudge, { ownerLabel: opts?.ownerLabel });
  if (goodwillText) parts.push(goodwillText);
  // 【同批混入主人消息时】关系/记仇/好脾气三段只在「这一轮要回的是群友」这条链上生效；
  // 同一轮里主人插一句，回他那条必须整段作废，否则记仇名单和傲气会顺手糊到他头上（2026-11-24 实测踩过）。
  if (group && parts.length) {
    parts.push('（上面这些心情、关系、记仇、好脾气的账，只算在群友头上。这一轮里只要有主人的消息，回他那一条就整段作废——按对他的专属设定接，先认再顺，不反问、不记账、不阴阳。）');
  }
  return parts.join('\n\n');
}

/** 管理员看的那一版（/心情）。 */
export function describeEmotion(store, convKey, cfg, opts) {
  const c = cfg || DEFAULT_EMOTION;
  const now = num(opts?.nowMs, Date.now());
  const snap = snapshotOf(store, convKey, c, now);
  const tone = toneProfile(snap, c, { group: String(convKey).startsWith('group:') });
  const voice = voiceToneParams(snap, c);
  const lines = [];
  lines.push('心情：' + tone.label + '（主导 ' + snap.dominant + '，突出度 ' + snap.prominence + '）');
  lines.push('读数：' + moodNumbers(snap.mood));
  lines.push('心情值 ' + tone.valence + '｜兴奋度 ' + tone.arousal + '｜已吃刺激 ' + snap.events + ' 次');
  lines.push('说话：' + tone.text);
  lines.push('声音：' + tone.mode + '｜语速 ' + voice.speed + '｜温度 ' + voice.temperature + '｜topK ' + voice.topK + '｜重复罚 ' + voice.rep);
  const rel = listRelations(store, convKey, { cfg: c, nowMs: now, minAbs: 6 });
  if (rel.length) {
    lines.push('关系：' + rel.slice(0, 8).map((r) => r.name + ' ' + r.label + '(' + (r.affinity >= 0 ? '+' : '') + r.affinity + (r.grudge >= 1 ? '/仇' + r.grudge : '') + ')').join('｜'));
  } else {
    lines.push('关系：这屋里还没有谁上过她的心。');
  }
  const grudge = listAttitude(store, convKey, { cfg: c.grudge, nowMs: now });
  lines.push(grudge.length ? ('记仇：' + grudge.map((e) => e.name + ' ' + e.tierText + '(' + e.score + ')').join('｜')) : '记仇：名单是空的。');
  return lines.join('\n');
}
