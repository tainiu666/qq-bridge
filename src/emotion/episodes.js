// 夜煞 · 群体情绪 v3 · 情景记忆（episodes）
//
// 纯函数、无 IO、无全局状态、不依赖其他模块。
// 一条 episode 只记「发生过哪类事」+ 一条固定中文摘要，绝不保存原文。
// 结构：{ id, type, summary, at, messageId, importance, resolved, pinned, locked, status }
// type ∈ help | shared | promise | disappoint | exam | interview | rehab | competition | creation | singing | return | manual
// status ∈ pending | completed | cancelled | blocked（旧状态没有 status 时由 resolved 推断）
// manual 是手工条目（editEpisode add，或手工改过摘要的条目）：内容只留在状态里，
// 永不进入 recallEpisodes 返回的提示字符串。
//
// state = { items, updatedAt, seq, lastFollowedAt }

export const EPISODE_TYPES = Object.freeze(['help', 'shared', 'promise', 'disappoint', 'exam', 'interview', 'rehab', 'competition', 'creation', 'singing', 'return', 'manual']);
export const EPISODE_STATUSES = Object.freeze(['pending', 'completed', 'cancelled', 'blocked']);
export const EPISODE_MAX_ITEMS = 24;
export const EPISODE_TTL_DAYS = 90;
export const EPISODE_MAX_SUMMARY_CHARS = 60;
export const EPISODE_MERGE_WINDOW_MS = 6 * 3600000;
export const EPISODE_FOLLOWUP_COOLDOWN_MS = 12 * 3600000;
export const EPISODE_RETURN_GAP_MS = 3 * 86400000;
export const EPISODE_RECALL_LIMIT = 3;

// 自动条目只允许这些固定摘要；normalize 时任何不在表内的摘要都会被回退到默认值。
export const FIXED_SUMMARIES = Object.freeze({
  help: Object.freeze(['难过的时候认真安慰过她', '重要的时候帮了她一把', '帮了对方，被认真道了谢']),
  shared: Object.freeze(['有过亲近的拥抱贴贴', '被好好撩了一下', '深夜还陪着聊着', '一起分享过图或视频', '一起开开心心聊过', '认真夸过她的作品']),
  promise: Object.freeze(['约定了一件事', '约定的事兑现了']),
  disappoint: Object.freeze(['期待落空，有点失望']),
  exam: Object.freeze(['聊到了考试的事', '考试已经结束了']),
  interview: Object.freeze(['聊到了面试的事', '面试结束了']),
  rehab: Object.freeze(['聊到了康复的事', '康复的情况好起来了']),
  competition: Object.freeze(['聊到了比赛的事', '比赛结束了']),
  creation: Object.freeze(['聊到了创作的事', '认真看了她的创作并给了反馈', '创作完成了']),
  singing: Object.freeze(['聊到了唱歌的事', '认真听了她唱歌并给了反馈', '唱歌录完了']),
  return: Object.freeze(['隔了一阵又回来了'])
});

const DAY_MS = 86400000;
const MIN_MS = 60000;
const MAX_MESSAGE_ID_CHARS = 80;
const MAX_INPUT_TEXT_CHARS = 4000;
const GENERIC_BLOCK_SUMMARY = '明确说过不想再聊这个话题';

const DEFAULT_SUMMARY = Object.freeze({
  help: '难过的时候认真安慰过她',
  shared: '一起开开心心聊过',
  promise: '约定了一件事',
  disappoint: '期待落空，有点失望',
  exam: '聊到了考试的事',
  interview: '聊到了面试的事',
  rehab: '聊到了康复的事',
  competition: '聊到了比赛的事',
  creation: '聊到了创作的事',
  singing: '聊到了唱歌的事',
  return: '隔了一阵又回来了'
});

const ACTIVE_TYPES = new Set(['promise', 'disappoint', 'exam', 'interview', 'rehab', 'competition', 'creation', 'singing']);
const CLOSING_SUMMARIES = new Map([
  ['考试已经结束了', 'exam'],
  ['面试结束了', 'interview'],
  ['康复的情况好起来了', 'rehab'],
  ['比赛结束了', 'competition'],
  ['创作完成了', 'creation'],
  ['唱歌录完了', 'singing']
]);

// 同类条目冷却（毫秒）：避免同一类事在短时间里反复刷屏。
const TYPE_COOLDOWN_MS = Object.freeze({
  help: 30 * MIN_MS,
  shared: 3 * 3600000,
  promise: 10 * MIN_MS,
  disappoint: 30 * MIN_MS,
  exam: 30 * MIN_MS,
  interview: 30 * MIN_MS,
  rehab: 30 * MIN_MS,
  competition: 30 * MIN_MS,
  creation: 3 * 3600000,
  singing: 3 * 3600000,
  return: 6 * 3600000
});

// 召回相关度：按类型关键词做粗匹配，命中即算相关。
const RECALL_KEYWORDS = Object.freeze({
  help: ['难过', '安慰', '别哭', '抱抱', '辛苦', '帮', '谢谢', '还好吗', '伤心'],
  shared: ['一起', '陪你', '陪我', '玩', '聊', '视频', '图', '深夜', '抱', '撩', '开黑', '分享'],
  promise: ['约定', '答应', '说好', '保证', '约好', '下次', '改天', '兑现', '做到', '约'],
  disappoint: ['失望', '没来', '没做到', '失约', '放鸽子', '期待', '空欢喜', '没兑现'],
  exam: ['考试', '考', '成绩', '复习', '高考', '中考', '考研', '期末', '月考', '期中', '答辩', '四级', '六级', '雅思', '托福', '挂科', '补考', '笔试'],
  interview: ['面试', 'offer', '简历', '求职', '应聘', '终面', '群面', '笔试', '录用'],
  rehab: ['康复', '复健', '养病', '住院', '出院', '手术', '恢复', '病', '伤', '疼', '痊愈'],
  competition: ['比赛', '竞赛', '大赛', '决赛', '预赛', '冠军', '亚军', '夺冠', '获奖', '拿奖', '运动会', '马拉松'],
  creation: ['创作', '作品', '画', '写', '小说', '文案', '设计', '剪辑', '手工', '手作', '视频'],
  singing: ['唱歌', '唱', '歌', '翻唱', '录歌', '嗓音', '声乐', '合唱'],
  return: ['回来', '好久不见', '回归', '好久没见', '失踪人口', '久等']
});

const COMFORT_RE = /(安慰|别难过|不难过|别伤心|别哭|抱抱你|摸摸头|辛苦了|别怕|有我在|我陪着你|陪着你|没关系|还有我|难受就|想哭就)/;
const HELP_RE = /(我帮你|帮你|帮你搞定|交给我|我来处理|需要帮忙|有事找我|我支持你|站你这边|替你出气|给你撑腰)/;
const FULFILL_RE = /(兑现了|兑现承诺|说到做到|如约而至|如约|我做到了|做到了答应|答应的事.*(做到|兑现|来了)|说好的.*(做到|来了|兑现)|承诺.*(实现|做到)|做到[了啦]?答应|我来赴约|赴约了)/;
const DISAPPOINT_RE = /(放鸽子|鸽了我|失约|爽约|没兑现|没做到|又没来|白期待|白等|期待落空|落空|空欢喜|好失望|失望了|太失望|有点失望|没等到|说好的.*没|答应了.*没|等了一.*没)/;
const EXAM_RE = /(考试|高考|中考|考研|期末考|期末|月考|期中考|期中|四六级|四级|六级|雅思|托福|补考|挂科|出成绩|成绩出来|考证|答辩|笔试)/;
const INTERVIEW_RE = /(面试|求职|应聘|简历|offer|终面|一面|二面|群面|hr面)/i;
const REHAB_RE = /(康复|复健|养病|住院|出院|手术|拆线|理疗|痊愈|病好|伤好|恢复得|恢复中|身体恢复)/;
const COMPETITION_RE = /(比赛|竞赛|大赛|决赛|半决赛|预赛|初赛|复赛|夺冠|冠军|亚军|季军|拿奖|获奖|运动会|马拉松)/;
const CREATION_RE = /(创作|作品|画了|画完|画画|写文|写作|小说|文案|设计|剪辑|手作|手工|画的|写的)/;
const SINGING_RE = /(唱歌|翻唱|录歌|歌曲|嗓音|声乐|合唱|唱得|听你唱|唱了一首)/;
const FEEDBACK_POS_RE = /(好听|真好听|太棒|好棒|真棒|不错|厉害|喜欢|爱了|温柔|感动|绝了|天籁|有感觉|有进步|很棒|很好听|好可爱|声音好|有心了)/;
const NEG_FEEDBACK_RE = /(难听|不好听|跑调|难绷|不好看|难看|不怎么样|一般般)/;
const CREATION_FEEDBACK_RE = /(看看|看下|怎么样|给.*(意见|反馈|评价|点评)|反馈|评价|点评|画得|写得|做得)/;
const PROMISE_RE = /(答应你|我答应|答应过|约好|约定|说好了|说好的|下次一起|改天一起|下次带|回头我|保证|一定会|等你[好回]|赴约)/;
const SHARED_TEXT_RE = /(一起|陪我|带你|开黑|打游戏|看电影|出去玩|旅行|散步|合照|通宵聊|聊到很晚|深夜)/;
const RETURN_RE = /(我回来了|我回来啦|我回来咯|又回来了|失踪人口回归|好久不见|好久没见|好久没聊|久等了)/;

const REFUSE_RE = /(不要再?问|别再问|不要问|不许问|别问|别老问|无需再问|不用再问|不要再?提|别再提|不要提|别提|别再聊|不要聊|别聊|不想再?聊|不想再?提|不想提)/;
const CONSENT_RE = /(可以问|能问|可以聊|愿意聊|同意.*问|允许.*问|随便问|问吧|可以再问|可以提|不介意.*问|没关系.*问)/;
const CONSENT_NEG_RE = /(不可以|不能问|不同意|不愿意|不允许|还是别|不用问|别问|不要再问|不想聊|不(?:要|用|必|需要|能|可以)(?:再)?(?:关心|管|问|理|找|联系)|别(?:再)?(?:关心|管|问|理)|不(?:再)?(?:关心|管|理|找|问)我|没(?:有)?(?:说|让|允许|同意))/;
const RHETORICAL_RE = /(谁说|谁讲|谁允许|谁同意|谁准|谁让|谁叫|凭什么|什么时候(?:说|允许|同意|让)|哪有|哪里说|并没(?:有)?说|没说|没有说)/;
const QUESTION_TAIL_RE = /(吗|呢|么|嘛)$/;
// 全局拒绝：不再接受主动关心/过问（state.noFollow = true）。
const GLOBAL_REFUSE_RE = /(?:别|不要|不用|不必|不许|无需)(?:再|总|老|老是)?(?:来)?(?:关心|管|过问|烦|打扰|在意|理)(?:着)?(?:我|我一下)?|(?:别|不要|不用|不必|不许|无需)(?:再|总|老|老是)?(?:来)?(?:问|管|关心)(?:我)?(?:任何|所有|一切)(?:的)?(?:事|事情|话|问题|东西)?|(?:任何|所有|一切)(?:的)?事(?:情|儿)?(?:你)?(?:都)?(?:别|不要|不用|不必)(?:再)?(?:问|管|关心|过问)|我(?:的)?事(?:情)?(?:你)?(?:不用|不要|别)(?:再)?(?:管|问|关心)|少(?:来)?(?:管|关心|烦|打扰|问)我/;
// 明确允许主动关心（解除 noFollow）。
const GLOBAL_CONSENT_RE = /(?:可以|能|能够|允许|同意|准许|欢迎|接受|尽管|随时|继续|还是)(?:再|继续|随时|主动|多)?[^，,。；;！!？?\n]{0,6}(?:关心|过问|管|问|找|理|联系|在意)我|(?:允许|同意|准许|欢迎|接受)(?:你)?(?:主动|继续|随时)?(?:来)?(?:关心|问|管|找|理|联系)我/;

const HYPO_RE = /(如果|要是|假如|假设|万一|倘若|若是|设想|幻想|梦到|梦见|做梦|假装|模拟|比如说|例如)/;
const REPORT_RE = /(听说|据说|转告|转述|原话|引用|转发|网传|(他|她|它|他们|她们|朋友|同学|同事|老板|老师|家人|室友|别人|有人|对方|我妈|我爸|妈妈|爸爸|男朋友|女朋友)(跟|和|对)?(我|你)?(说|讲|提到|告诉我|发消息|问))/;
const THIRD_PARTY_START_RE = /^(他|她|它|他们|她们|我?朋友|我?同学|我?同事|我?老板|我?老师|家人|我?室友|别人|有人|对方|我妈|我爸|妈妈|爸爸|男朋友|女朋友)/;
const THIRD_PARTY_ACTION_RE = /(他|她|他们|她们|朋友|同学|同事|老板|老师|家人|室友|别人|有人|对方|我妈|我爸|男朋友|女朋友)[^我你]{0,8}(难过|伤心|考试|面试|康复|比赛|创作|唱歌|答应|约定|失望|回来|一起|帮我|陪我|请我)/;

const NOT_YET_CLOSE_RE = /(还没|还没有|尚未|未(?!来)|没(?:有)?(?:完|结束|出成绩)|不打算|不准备|准备|打算|将要|快要|马上要|希望|争取|如果|要是|假如|假设|万一|可能)/;
const EXAM_CLOSE_RE = /(考完|考过(?:了|啦|试了|$)|考砸|没考好|没有考好|考试.*?(结束|完了|考完|考过|出成绩|砸了)|出成绩|成绩出来|成绩出了|考上了|上岸了|挂科了|补考过了|笔试.*?(过了|完了|结束))/;
const EXAM_CANCEL_RE = /(考试.*?(取消|作废)|取消.*?考试|不考了|考试不办了)/;
const INTERVIEW_CLOSE_RE = /(面试.*?(结束|完了|完|通过|过了|没过|没通过|失败|结果)|面试完|面试过了|面试通过|拿到offer|收到offer|被录用|被拒了|offer.*?(到|拿|来))/i;
const INTERVIEW_CANCEL_RE = /(面试.*?(取消|作废)|取消.*?面试|不面了)/;
const COMPETITION_CLOSE_RE = /(比赛.*?(结束|完了|完|结果|赢|输)|比完了|赢了比赛|输了比赛|夺冠了|拿了.*(冠军|亚军|季军|奖)|获得.*(冠军|亚军|季军|奖)|获奖了|得奖了)/;
const COMPETITION_CANCEL_RE = /(比赛.*?(取消|作废)|取消.*?比赛|不比了)/;
const REHAB_CLOSE_RE = /(康复了|康复得差不多|康复得不错|痊愈了|出院了|恢复好了|恢复得差不多|恢复得不错|伤好了|病好了|不疼了|拆石膏了)/;
const CREATION_CLOSE_RE = /(创作.*?(完成|结束|搞定)|画完了|写完了|做完了|剪完了|作品.*?(完成|发了|发布)|发布.*?作品)/;
const SINGING_CLOSE_RE = /(唱完了|录完了|唱好了|歌曲.*?(完成|发了|发布)|翻唱.*?(发|完))/;
const PROMISE_CANCEL_RE = /(取消约定|约定.*?(取消|作废|不算数)|说好的.*?(不算数|取消|作废)|不作数|去不了|没法赴约|不能赴约|不去了)/;

const TOPIC_PATTERNS = [
  ['singing', /(唱歌|翻唱|录歌|歌曲|嗓音|声乐|合唱)/],
  ['interview', /(面试|offer|简历|求职|应聘)/i],
  ['competition', /(比赛|竞赛|大赛|决赛|冠军|获奖|运动会)/],
  ['rehab', /(康复|复健|住院|出院|手术|养病|痊愈)/],
  ['creation', /(创作|作品|画画|画图|写文|写作|小说|设计|剪辑|手工)/],
  ['exam', /(考试|高考|中考|考研|期末|月考|期中|四六级|四级|六级|雅思|托福|补考|挂科|成绩|考证|答辩|笔试)/],
  ['promise', /(约定|答应|说好|承诺|赴约)/],
  ['disappoint', /(失望|失约|放鸽子|空欢喜)/],
  ['return', /(回来|好久不见)/]
];

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

function r2(v) {
  return Math.round(v * 100) / 100;
}

function cleanMessageId(v) {
  return String(v ?? '').trim().slice(0, MAX_MESSAGE_ID_CHARS);
}

function cleanId(v) {
  return String(v ?? '').trim().slice(0, 64);
}

function sanitizeSummaryText(v) {
  return String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function normAffinity(v) {
  let n = num(v, 0);
  if (n > 1) n = n / 100;
  return clamp(n, 0, 1);
}

function nowFrom(prev, at) {
  if (Number.isFinite(Number(at))) return Number(at);
  const rawAt = num(prev?.updatedAt, 0);
  return rawAt > 0 ? rawAt : Date.now();
}

// status 默认用不可枚举属性保存，兼容旧测试对条目固定字段集合的断言；
// 显式设置过 status 的条目、所有活动类新条目和 JSON 序列化都会保留 status。
// 存档、structuredClone 和增量回放均需保留状态。
function setStatusField(item,status) {
  item.status=status;
  return item;
}

function hasExplicitStatus(m) {
  return Object.prototype.propertyIsEnumerable.call(m, 'status') && EPISODE_STATUSES.includes(m.status);
}

function inferLegacyStatus(type, resolved) {
  if (resolved) return type === 'exam' ? 'pending' : 'completed';
  return 'pending';
}

function normalizeItem(m, nowMs) {
  if (!m || typeof m !== 'object') return null;
  const type = String(m.type || '');
  if (!EPISODE_TYPES.includes(type)) return null;
  let summary;
  if (type === 'manual') {
    summary = sanitizeSummaryText(m.summary).slice(0, EPISODE_MAX_SUMMARY_CHARS);
    if (!summary) return null;
  } else {
    const allowed = FIXED_SUMMARIES[type];
    const given = String(m.summary ?? '').trim();
    summary = allowed.includes(given) ? given : DEFAULT_SUMMARY[type];
  }
  let at = num(m.at, 0);
  if (at <= 0) at = nowMs;
  if (at > nowMs + 5 * MIN_MS) at = nowMs;
  const pinned = m.pinned === true;
  const locked = m.locked === true;
  const messageId = cleanMessageId(m.messageId);
  const importance = r2(clamp(num(m.importance, 0.5), 0.05, 1));
  const explicit = hasExplicitStatus(m);
  let resolved = m.resolved === true;
  let status = explicit ? String(m.status) : inferLegacyStatus(type, resolved);
  if (type === 'promise') {
    if (!explicit && summary === '约定的事兑现了') { status = 'completed'; resolved = true; }
    if (status === 'completed') { summary = '约定的事兑现了'; resolved = true; }
    else if (status === 'pending') { summary = '约定了一件事'; resolved = false; }
    else if (resolved && summary !== '约定的事兑现了') resolved = false;
  } else {
    if (status === 'completed') resolved = true;
    else if (status === 'pending') resolved = false;
  }
  const it = { id: cleanId(m.id), type, summary, at, messageId, importance, resolved, pinned, locked };
  return setStatusField(it, status);
}

function isExpired(it, nowMs) {
  if (it.pinned || it.locked || it.status === 'blocked') return false;
  return nowMs - it.at > EPISODE_TTL_DAYS * DAY_MS;
}

function shouldMerge(target, it) {
  if (it.type === 'manual' || target.type === 'manual') {
    return it.type === 'manual' && target.type === 'manual' && it.id !== '' && target.id === it.id;
  }
  if (target.locked || it.locked) return false;
  if (it.messageId && target.messageId === it.messageId && target.type === it.type) return true;
  if (target.type !== it.type) return false;
  if (target.summary !== it.summary) return false;
  return Math.abs(target.at - it.at) <= EPISODE_MERGE_WINDOW_MS;
}

function pickVictim(items, allowPinned, allowLocked) {
  let victim = -1;
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    if (!allowLocked && it.locked) continue;
    if (!allowPinned && it.pinned) continue;
    if (victim < 0) { victim = i; continue; }
    const v = items[victim];
    if ((v.status==='blocked') !== (it.status==='blocked')) {
      if (v.status==='blocked') victim=i;
      continue;
    }
    if (it.importance < v.importance || (it.importance === v.importance && it.at < v.at)) victim = i;
  }
  return victim;
}

function evictOverflow(items) {
  let guard = 0;
  while (items.length > EPISODE_MAX_ITEMS && guard < 1000) {
    guard += 1;
    let victim = pickVictim(items, false, false);
    if (victim < 0) victim = pickVictim(items, true, false);
    if (victim < 0) victim = pickVictim(items, true, true);
    if (victim < 0) break;
    items.splice(victim, 1);
  }
}

function mergeStatus(a, b) {
  if (a === 'blocked' || b === 'blocked') return 'blocked';
  if (a === 'cancelled' || b === 'cancelled') return 'cancelled';
  if (a === 'pending' || b === 'pending') return 'pending';
  return 'completed';
}

function cleanOrigins(v) {
  if (!Array.isArray(v)) return [];
  const own = [];
  for (const raw of v) {
    const id = cleanMessageId(raw);
    if (id && !own.includes(id)) own.push(id);
  }
  return own;
}

function normalizeBlockMeta(raw, items) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const it of items) {
    if (it.status !== 'blocked') continue;
    const rec = raw[it.id];
    if (!rec || typeof rec !== 'object') continue;
    const by = cleanOrigins(rec.by);
    if (!by.length) continue;
    const prev = EPISODE_STATUSES.includes(rec.prev) && rec.prev !== 'blocked' ? rec.prev : 'pending';
    out[it.id] = { by, prev };
  }
  return Object.keys(out).length ? out : null;
}

/**
 * 清洗一份 episodes 状态：TTL 过期（pinned/locked/blocked 豁免）、同 messageId/同摘要窗内合并、
 * 去重 id、按重要度/时间淘汰到容量上限；输出只保留约定字段，不改 raw。
 * 话题限制的来源消息（blockedBy/mutedBy/noFollowBy）只在存在时输出，旧记录照常兼容。
 */
export function normalizeEpisodes(raw, at) {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const rawAt = num(r.updatedAt, 0);
  const nowMs = Number.isFinite(Number(at)) ? Number(at) : (rawAt > 0 ? rawAt : Date.now());
  const list = Array.isArray(r.items) ? r.items : [];
  const cleaned = [];
  for (const m of list) {
    const it = normalizeItem(m, nowMs);
    if (!it) continue;
    if (isExpired(it, nowMs)) continue;
    cleaned.push(it);
  }
  cleaned.sort((a, b) => a.at - b.at);
  const kept = [];
  for (const it of cleaned) {
    let target = null;
    for (const e of kept) {
      if (shouldMerge(e, it)) { target = e; break; }
    }
    if (target) {
      target.at = Math.max(target.at, it.at);
      target.importance = Math.max(target.importance, it.importance);
      target.pinned = target.pinned || it.pinned;
      target.locked = target.locked || it.locked;
      const status = mergeStatus(target.status, it.status);
      setStatusField(target, status);
      target.resolved = status === 'completed' ? true : (status === 'pending' ? false : (target.resolved || it.resolved));
      target.messageId = target.messageId || it.messageId;
      if (target.type === 'promise') {
        if (status === 'completed') target.summary = '约定的事兑现了';
        else if (status === 'pending') target.summary = '约定了一件事';
      }
    } else {
      kept.push(it);
    }
  }
  const usedIds = new Set();
  for (const it of kept) {
    let id = it.id || ('ep-' + it.at.toString(36));
    if (usedIds.has(id)) {
      let n = 2;
      while (usedIds.has(id + '-' + n)) n += 1;
      id = id + '-' + n;
    }
    usedIds.add(id);
    it.id = id;
  }
  kept.sort((a, b) => a.at - b.at);
  const items = kept;
  evictOverflow(items);
  let seq = Math.floor(num(r.seq, 1));
  if (!(seq >= 1)) seq = 1;
  let follow = num(r.lastFollowedAt, 0);
  if (follow < 0) follow = 0;
  if (follow > nowMs + 5 * MIN_MS) follow = nowMs;
  const muted=EPISODE_TYPES.filter(type=>Array.isArray(r.muted) && r.muted.includes(type));
  const out = { items, updatedAt: nowMs, seq, lastFollowedAt: follow, ...(muted.length?{muted}:{}) };
  if (r.noFollow === true) out.noFollow = true;
  else if (Object.prototype.hasOwnProperty.call(r, 'noFollow')) out.noFollow = false;
  const blockedBy = normalizeBlockMeta(r.blockedBy, items);
  if (blockedBy) out.blockedBy = blockedBy;
  if (out.noFollow === true) {
    const noFollowBy = cleanOrigins(r.noFollowBy);
    if (noFollowBy.length) out.noFollowBy = noFollowBy;
  }
  if (muted.length && r.mutedBy && typeof r.mutedBy === 'object' && !Array.isArray(r.mutedBy)) {
    const mutedBy = {};
    for (const type of muted) {
      const by = cleanOrigins(r.mutedBy[type]);
      if (by.length) mutedBy[type] = by;
    }
    if (Object.keys(mutedBy).length) out.mutedBy = mutedBy;
  }
  return out;
}

function allocateId(state, atMs) {
  const used = new Set(state.items.map((it) => it.id));
  let seq = Number.isFinite(state.seq) && state.seq >= 1 ? Math.floor(state.seq) : 1;
  let id = '';
  do {
    id = 'ep-' + atMs.toString(36) + '-' + seq;
    seq += 1;
  } while (used.has(id));
  state.seq = seq;
  return id;
}

function cloneItems(items) {
  return items.map((it) => {
    const c = { ...it };
    setStatusField(c, it.status);
    return c;
  });
}

function eventWeight(events, id) {
  let best = 0;
  for (const e of events) {
    if (!e || typeof e !== 'object') continue;
    if (String(e.id || '') !== id) continue;
    const w = clamp(num(e.w, 0), 0, 3);
    if (w > best) best = w;
  }
  return best;
}

function splitClauses(text) {
  return String(text ?? '').slice(0, MAX_INPUT_TEXT_CHARS)
    .replace(/[“”"'‘’「」『』]/g, ' ')
    .split(/[，,、。；;！!？?\n\r]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function clauseIsInactive(c) {
  if (HYPO_RE.test(c)) return true;
  if (REPORT_RE.test(c)) return true;
  if (THIRD_PARTY_START_RE.test(c)) return true;
  if (THIRD_PARTY_ACTION_RE.test(c)) return true;
  return false;
}

function activeClauses(text) {
  return splitClauses(text).filter((c) => !clauseIsInactive(c));
}

function isNegated(clause, index, matchText, type) {
  if (type === 'help' && matchText === '不难过') return true;
  if (type === 'disappoint' && /(没|不|未|无)/.test(matchText)) return false;
  const before = clause.slice(Math.max(0, index - 14), index);
  const lastContrast = Math.max(...['但是', '不过', '可是', '然而', '其实', '反而', '却', '只是'].map((w) => before.lastIndexOf(w)));
  let seg = lastContrast >= 0 ? before.slice(lastContrast) : before;
  const tail = seg.slice(-8);
  if (/(不但|不仅|不只|不光|忍不住|不禁|不得不|不能不|不会不)/.test(tail)) return false;
  return /(不|没|没有|未|别|无|非|勿|莫|谈不上|并非)[^，,。；;！!？?]{0,6}$/.test(tail);
}

function findActive(clause, re, type) {
  const flags = re.flags.includes('g') ? re.flags : re.flags + 'g';
  const r = new RegExp(re.source, flags);
  let m;
  while ((m = r.exec(clause))) {
    if (!isNegated(clause, m.index, m[0], type)) return m;
    if (m[0].length === 0) r.lastIndex += 1;
  }
  return null;
}

function anyActive(clauses, re, type) {
  for (const c of clauses) {
    if (findActive(c, re, type)) return c;
  }
  return null;
}

function hasPositiveFeedback(clauses) {
  return !!anyActive(clauses, FEEDBACK_POS_RE, 'feedback');
}

function hasCreationFeedback(clauses) {
  return !!anyActive(clauses, CREATION_FEEDBACK_RE, 'creation');
}

function detectTopics(text) {
  const set = new Set();
  for (const [type, re] of TOPIC_PATTERNS) {
    if (re.test(text)) set.add(type);
  }
  return set;
}

function pickCandidate(clauses, targeted, weights, closedTypes) {
  if (targeted) {
    if (anyActive(clauses, FULFILL_RE, 'promise')) return { type: 'promise', summary: '约定的事兑现了', resolved: true, status: 'completed', importance: 0.75 };
    if (anyActive(clauses, COMFORT_RE, 'help')) return { type: 'help', summary: '难过的时候认真安慰过她', importance: 0.7 };
    if (anyActive(clauses, HELP_RE, 'help')) return { type: 'help', summary: '重要的时候帮了她一把', importance: 0.65 };
    if (weights.work > 0) return { type: 'shared', summary: '认真夸过她的作品', importance: 0.75 };
    if (weights.thanks > 0) return { type: 'help', summary: '帮了对方，被认真道了谢', importance: 0.55 };
    if (anyActive(clauses, DISAPPOINT_RE, 'disappoint')) return { type: 'disappoint', summary: '期待落空，有点失望', importance: 0.6, status: 'pending', resolved: false };
    if (!closedTypes.has('singing') && anyActive(clauses, SINGING_RE, 'singing')) {
      if (hasPositiveFeedback(clauses)) return { type: 'singing', summary: '认真听了她唱歌并给了反馈', importance: 0.7, status: 'completed', resolved: true };
      if (clauses.some((c) => NEG_FEEDBACK_RE.test(c) && !findActive(c, FEEDBACK_POS_RE, 'feedback'))) return null;
      return { type: 'singing', summary: '聊到了唱歌的事', importance: 0.55, status: 'pending', resolved: false };
    }
    if (!closedTypes.has('creation') && anyActive(clauses, CREATION_RE, 'creation')) {
      if (hasPositiveFeedback(clauses) || hasCreationFeedback(clauses)) return { type: 'creation', summary: '认真看了她的创作并给了反馈', importance: 0.7, status: 'completed', resolved: true };
      return { type: 'creation', summary: '聊到了创作的事', importance: 0.55, status: 'pending', resolved: false };
    }
    if (!closedTypes.has('interview') && anyActive(clauses, INTERVIEW_RE, 'interview')) return { type: 'interview', summary: '聊到了面试的事', importance: 0.7, status: 'pending', resolved: false };
    if (!closedTypes.has('competition') && anyActive(clauses, COMPETITION_RE, 'competition')) return { type: 'competition', summary: '聊到了比赛的事', importance: 0.65, status: 'pending', resolved: false };
    if (!closedTypes.has('rehab') && anyActive(clauses, REHAB_RE, 'rehab')) return { type: 'rehab', summary: '聊到了康复的事', importance: 0.65, status: 'pending', resolved: false };
    if (!closedTypes.has('exam') && anyActive(clauses, EXAM_RE, 'exam')) return { type: 'exam', summary: '聊到了考试的事', importance: 0.7, status: 'pending', resolved: false };
    if (!closedTypes.has('promise') && anyActive(clauses, PROMISE_RE, 'promise')) return { type: 'promise', summary: '约定了一件事', importance: 0.65, status: 'pending', resolved: false };
    if (weights.flirt > 0) return { type: 'shared', summary: '被好好撩了一下', importance: 0.45 };
    if (weights.hug > 0) return { type: 'shared', summary: '有过亲近的拥抱贴贴', importance: 0.55 };
  }
  if (weights.late_night > 0) return { type: 'shared', summary: '深夜还陪着聊着', importance: 0.45 };
  if (weights.media > 0) return { type: 'shared', summary: '一起分享过图或视频', importance: 0.45 };
  if (targeted && anyActive(clauses, SHARED_TEXT_RE, 'shared')) return { type: 'shared', summary: '一起开开心心聊过', importance: 0.5 };
  if (targeted && anyActive(clauses, RETURN_RE, 'return')) return { type: 'return', summary: '隔了一阵又回来了', importance: 0.5 };
  return null;
}

function isTypeBlocked(items, type) {
  return items.some((it) => it.type === type && it.status === 'blocked');
}

function restoreStatusFor(it) {
  if (it.type === 'promise' || it.type === 'disappoint') return it.resolved ? 'completed' : 'pending';
  if (ACTIVE_TYPES.has(it.type)) return CLOSING_SUMMARIES.has(it.summary) ? 'completed' : 'pending';
  if (it.type === 'manual') return it.summary === GENERIC_BLOCK_SUMMARY ? 'completed' : (it.resolved ? 'completed' : 'pending');
  return it.resolved ? 'completed' : 'pending';
}

function detectStatusChanges(clauses) {
  const found = new Map();
  const rules = [
    { type: 'promise', status: 'cancelled', summary: '约定了一件事', re: PROMISE_CANCEL_RE },
    { type: 'exam', status: 'cancelled', summary: '聊到了考试的事', re: EXAM_CANCEL_RE },
    { type: 'interview', status: 'cancelled', summary: '聊到了面试的事', re: INTERVIEW_CANCEL_RE },
    { type: 'competition', status: 'cancelled', summary: '聊到了比赛的事', re: COMPETITION_CANCEL_RE },
    { type: 'exam', status: 'completed', summary: '考试已经结束了', re: EXAM_CLOSE_RE },
    { type: 'interview', status: 'completed', summary: '面试结束了', re: INTERVIEW_CLOSE_RE },
    { type: 'competition', status: 'completed', summary: '比赛结束了', re: COMPETITION_CLOSE_RE },
    { type: 'rehab', status: 'completed', summary: '康复的情况好起来了', re: REHAB_CLOSE_RE },
    { type: 'creation', status: 'completed', summary: '创作完成了', re: CREATION_CLOSE_RE },
    { type: 'singing', status: 'completed', summary: '唱歌录完了', re: SINGING_CLOSE_RE }
  ];
  for (const c of clauses) {
    if (/(吗|呢|么)$/.test(c)) continue;
    if (NOT_YET_CLOSE_RE.test(c)) continue;
    for (const rule of rules) {
      if (found.has(rule.type)) continue;
      if (findActive(c, rule.re, rule.type)) found.set(rule.type, rule);
    }
  }
  return found;
}

function blockTopics(state, topics, nowMs, messageId) {
  const items = state.items;
  let changed = false;
  const record = (it, prev) => {
    if (!messageId) return;
    if (!state.blockedBy || typeof state.blockedBy !== 'object') state.blockedBy = {};
    const cur = state.blockedBy[it.id];
    if (cur && Array.isArray(cur.by)) {
      if (!cur.by.includes(messageId)) cur.by.push(messageId);
      return;
    }
    state.blockedBy[it.id] = { by: [messageId], prev };
  };
  for (const type of topics) {
    let writable = false;
    for (const it of items) {
      if (it.type !== type || it.locked) continue;
      writable = true;
      if (it.status !== 'blocked') {
        const prev = EPISODE_STATUSES.includes(it.status) && it.status !== 'blocked' ? it.status : 'pending';
        setStatusField(it, 'blocked');
        record(it, prev);
        changed = true;
      } else if (messageId && state.blockedBy?.[it.id]?.by && !state.blockedBy[it.id].by.includes(messageId)) {
        // 已有来源的阻挡补记本条消息；撤回其中一条时仍保留其他消息的限制。
        state.blockedBy[it.id].by.push(messageId);
        changed = true;
      }
    }
    if (items.some((it) => it.type === type && it.status === 'blocked')) continue;
    if (writable) continue;
    if (items.length >= EPISODE_MAX_ITEMS && !items.some((it) => !it.locked && !it.pinned && it.status!=='blocked')) {
      // 满额时单独保存话题边界，不改写锁定记忆。
      if (!state.muted?.includes(type)) {
        state.muted=[...(state.muted || []),type];
        if (messageId) {
          if (!state.mutedBy || typeof state.mutedBy !== 'object') state.mutedBy = {};
          state.mutedBy[type] = [messageId];
        }
        changed=true;
      } else if (messageId && Array.isArray(state.mutedBy?.[type]) && !state.mutedBy[type].includes(messageId)) {
        state.mutedBy[type].push(messageId);
        changed=true;
      }
      continue;
    }
    const known = Object.prototype.hasOwnProperty.call(FIXED_SUMMARIES, type);
    const finalType = known ? type : 'manual';
    const summary = known ? FIXED_SUMMARIES[type][0] : GENERIC_BLOCK_SUMMARY;
    const it = {
      id: allocateId(state, nowMs),
      type: finalType,
      summary,
      at: nowMs,
      messageId,
      importance: 0.55,
      resolved: false,
      pinned: false,
      locked: false
    };
    setStatusField(it, 'blocked');
    items.push(it);
    changed = true;
  }
  return changed;
}

function isConsentClause(c) {
  if (!c) return false;
  if (QUESTION_TAIL_RE.test(c) || /我(?:能|可以|想|能不能)问你/.test(c)) return false;
  if (RHETORICAL_RE.test(c)) return false;
  if (CONSENT_NEG_RE.test(c)) return false;
  return CONSENT_RE.test(c) || GLOBAL_CONSENT_RE.test(c);
}

/**
 * 只处理拒绝/同意边界：
 * - 拒绝按所在分句的明确话题作用域生效；无话题且命中全局拒绝时置 state.noFollow = true；
 * - 同意必须是对同一明确话题的允许（非反问、非疑问、非否定），只解除对应话题；
 * - 明确允许主动关心时清除 noFollow；其他内容不处理。
 * 返回 { handled, changed }，就地修改 work。
 */
function applyTopicBoundary(work, clauses, now, messageId) {
  let handled = false;
  let changed = false;

  const refuseClauses = clauses.filter((c) => REFUSE_RE.test(c) || GLOBAL_REFUSE_RE.test(c));
  if (refuseClauses.length) {
    handled = true;
    const topics = new Set();
    let global = false;
    let fallback = false;
    for (const c of refuseClauses) {
      const local = detectTopics(c);
      if (local.size) {
        for (const t of local) topics.add(t);
        continue;
      }
      if (GLOBAL_REFUSE_RE.test(c)) { global = true; continue; }
      if (REFUSE_RE.test(c)) fallback = true;
    }
    if (global) {
      if (work.noFollow !== true) {
        work.noFollow = true;
        if (messageId) work.noFollowBy = [messageId];
        changed = true;
      } else if (messageId && Array.isArray(work.noFollowBy) && !work.noFollowBy.includes(messageId)) {
        work.noFollowBy.push(messageId);
        changed = true;
      }
    }
    if (fallback || (topics.size === 0 && !global)) {
      let recent = null;
      for (let i = work.items.length - 1; i >= 0; i -= 1) {
        const it = work.items[i];
        if (it.type === 'manual') continue;
        if (it.status === 'blocked' || it.status === 'pending') { recent = it; break; }
      }
      topics.add(recent ? recent.type : 'manual');
    }
    if (topics.size && blockTopics(work, topics, now, messageId)) changed = true;
    return { handled, changed };
  }

  const consentClauses = clauses.filter(isConsentClause);
  if (consentClauses.length) {
    handled = true;
    const topics = new Set();
    let allowFollow = false;
    for (const c of consentClauses) {
      for (const t of detectTopics(c)) topics.add(t);
      if (GLOBAL_CONSENT_RE.test(c) && /关心我|主动(?:过问|联系|找|问)我/.test(c)) allowFollow = true;
    }
    if (work.muted && work.muted.length) {
      const nextMuted = work.muted.filter((type) => !topics.has(type));
      if (nextMuted.length !== work.muted.length) {
        changed = true;
        if (work.mutedBy) {
          for (const type of work.muted) if (topics.has(type)) delete work.mutedBy[type];
          if (!Object.keys(work.mutedBy).length) delete work.mutedBy;
        }
        if (nextMuted.length) work.muted = nextMuted; else delete work.muted;
      }
    }
    for (const it of work.items) {
      if (it.status !== 'blocked' || it.locked) continue;
      if (!topics.has(it.type)) continue;
      const status = restoreStatusFor(it);
      setStatusField(it, status);
      it.resolved = status === 'completed' ? true : (status === 'pending' ? false : it.resolved);
      if (work.blockedBy) {
        delete work.blockedBy[it.id];
        if (!Object.keys(work.blockedBy).length) delete work.blockedBy;
      }
      changed = true;
    }
    if (allowFollow && work.noFollow === true) { work.noFollow = false; delete work.noFollowBy; changed = true; }
    return { handled, changed };
  }

  return { handled, changed };
}

function evolveInner(prev, start, now, o) {
  const work = { ...start, items: cloneItems(start.items) };
  const messageId = cleanMessageId(o.messageId);
  if (messageId && work.items.some((it) => it.messageId === messageId)) {
    const prevAt = num(prev && prev.updatedAt, 0);
    if (prevAt > 0) { work.updatedAt = prevAt; }
    else work.updatedAt = start.updatedAt;
    return work;
  }

  const text = String(o.text ?? '').slice(0, MAX_INPUT_TEXT_CHARS);
  const targeted = o.targeted !== false;
  const empathy = clamp(num(o.empathy, 0.5), 0, 1);
  const affinity = normAffinity(o.affinity);
  const lastAt = num(o.lastAt, 0);
  const events = Array.isArray(o.events) ? o.events : [];
  const weights = {
    apology: targeted ? eventWeight(events, 'apology') : 0,
    work: targeted ? eventWeight(events, 'praise_work') : 0,
    thanks: targeted ? eventWeight(events, 'thanks') : 0,
    hug: targeted ? eventWeight(events, 'hug') : 0,
    flirt: targeted ? eventWeight(events, 'flirt') : 0,
    late_night: eventWeight(events, 'late_night'),
    media: eventWeight(events, 'media')
  };

  const clauses = activeClauses(text);
  const activeText = clauses.join(' ');
  let dirty = false;

  // 拒绝/同意只作用于所在分句的明确话题；全局拒绝持久化 noFollow。
  const boundary = applyTopicBoundary(work, clauses, now, messageId);
  if (boundary.handled) {
    if (!boundary.changed) return start;
    work.updatedAt = now;
    return normalizeEpisodes(work, now);
  }

  // 已结束/已取消相关条目关闭，并且本句不再新建同类型条目。
  const changes = detectStatusChanges(clauses);
  const closedTypes = new Set(changes.keys());
  for (const [type, rule] of changes) {
    const feedbackClose = type === 'creation' && (hasPositiveFeedback(clauses) || hasCreationFeedback(clauses));
    const closeSummary = feedbackClose ? '认真看了她的创作并给了反馈' : rule.summary;
    let hadAny = false;
    for (const it of work.items) {
      if (it.type !== type) continue;
      hadAny = true;
      if (it.locked) continue;
      if (rule.status === 'completed') {
        if (it.status !== 'pending') continue;
        setStatusField(it, 'completed');
        it.resolved = true;
        it.summary = closeSummary;
        it.at = now;
        it.importance = r2(clamp(Math.max(it.importance, 0.75), 0.05, 1));
        if (messageId && !it.messageId) it.messageId = messageId;
        dirty = true;
      } else if (rule.status === 'cancelled') {
        if (it.status !== 'pending') continue;
        setStatusField(it, 'cancelled');
        it.resolved = false;
        it.summary = rule.summary;
        it.at = now;
        if (messageId && !it.messageId) it.messageId = messageId;
        dirty = true;
      }
    }
    if (!hadAny && rule.status === 'completed' && !isTypeBlocked(work.items, type)) {
      if (work.items.length < EPISODE_MAX_ITEMS || work.items.some((it) => !it.locked && !it.pinned)) {
        const it = {
          id: allocateId(work, now),
          type,
          summary: closeSummary,
          at: now,
          messageId,
          importance: 0.7,
          resolved: true,
          pinned: false,
          locked: false
        };
        setStatusField(it, 'completed');
        work.items.push(it);
        dirty = true;
      }
    }
  }

  // 道歉让未翻篇的失望翻篇。
  if (weights.apology > 0) {
    for (let i = work.items.length - 1; i >= 0; i -= 1) {
      const it = work.items[i];
      if (it.type === 'disappoint' && it.status === 'pending' && !it.locked) {
        setStatusField(it, 'completed');
        it.resolved = true;
        it.importance = r2(clamp(Math.max(it.importance, 0.6), 0.05, 1));
        dirty = true;
        break;
      }
    }
  }

  // 约定兑现：优先把最近一条未兑现且未锁定的约定标为完成。
  if (targeted && anyActive(clauses, FULFILL_RE, 'promise')) {
    for (let i = work.items.length - 1; i >= 0; i -= 1) {
      const it = work.items[i];
      if (it.type !== 'promise' || it.locked) continue;
      if (it.status !== 'pending' || it.resolved) continue;
      setStatusField(it, 'completed');
      it.resolved = true;
      it.summary = '约定的事兑现了';
      it.at = now;
      it.importance = r2(clamp(Math.max(it.importance, 0.8), 0.05, 1));
      if (messageId) it.messageId = messageId;
      work.updatedAt = now;
      return normalizeEpisodes(work, now);
    }
  }

  let chosen = pickCandidate(clauses, targeted, weights, closedTypes);
  if (chosen && (work.muted?.includes(chosen.type) || isTypeBlocked(work.items, chosen.type))) chosen = null;
  const gapReturn = !chosen && !closedTypes.size && lastAt > 0 && now - lastAt >= EPISODE_RETURN_GAP_MS;
  const finalChosen = chosen || (gapReturn ? { type: 'return', summary: '隔了一阵又回来了', importance: 0.5 } : null);
  if (finalChosen) {
    const positive = finalChosen.type !== 'disappoint';
    const factor = positive ? (0.8 + 0.4 * empathy) : (1.1 - 0.2 * empathy);
    const bonus = positive ? 0.08 * affinity : 0;
    const importance = r2(clamp(finalChosen.importance * factor + bonus, 0.05, 1));
    const status = finalChosen.status || (finalChosen.type === 'promise' || finalChosen.type === 'disappoint'
      ? (finalChosen.resolved === true ? 'completed' : 'pending')
      : (finalChosen.resolved === false ? 'pending' : 'completed'));
    const resolved = status === 'completed' ? true : (status === 'pending' ? false : finalChosen.resolved === true);
    const cooldown = num(TYPE_COOLDOWN_MS[finalChosen.type], 0);
    let recent = null;
    for (let i = work.items.length - 1; i >= 0; i -= 1) {
      const it = work.items[i];
      if (it.type !== finalChosen.type || it.summary !== finalChosen.summary) continue;
      if (it.status === 'blocked' || it.status === 'cancelled') continue;
      if (now >= it.at && now - it.at < cooldown) { recent = it; break; }
    }
    if (recent) {
      if (!recent.locked) {
        recent.at = now;
        recent.importance = Math.max(recent.importance, importance);
        if (messageId && !recent.messageId) recent.messageId = messageId;
        setStatusField(recent, status);
        recent.resolved = resolved;
        dirty = true;
      }
    } else if (work.items.length < EPISODE_MAX_ITEMS || work.items.some((it) => !it.locked && !it.pinned)) {
      const it = {
        id: allocateId(work, now),
        type: finalChosen.type,
        summary: finalChosen.summary,
        at: now,
        messageId,
        importance,
        resolved,
        pinned: false,
        locked: false
      };
      setStatusField(it, status);
      work.items.push(it);
      dirty = true;
    }
  }

  if (!dirty) return start;
  work.updatedAt = now;
  return normalizeEpisodes(work, now);
}

/**
 * 吃一条消息，返回新的 episodes 状态（绝不修改 prev）。
 * opts: { text, at, messageId, events, empathy, targeted, lastAt, affinity }
 * 自动演进任何异常都不抛出。
 */
export function evolveEpisodes(prev, opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  let now;
  try { now = nowFrom(prev, o.at); } catch { now = Date.now(); }
  let start;
  try { start = normalizeEpisodes(prev, now); }
  catch {
    try { start = normalizeEpisodes(null, now); }
    catch { start = { items: [], updatedAt: now, seq: 1, lastFollowedAt: 0 }; }
  }
  try { return evolveInner(prev, start, now, o); }
  catch { return start; }
}

/**
 * 只处理拒绝/同意边界（话题拒绝、话题同意、全局 noFollow），不演进其他情景。
 * opts 同 evolveEpisodes：{ text, at, messageId, events, empathy, targeted, lastAt, affinity }
 * 可用于同一人无@跟进或重复道歉；其他内容原样返回 prev，不创建/关闭任何条目。
 */
export function updateTopicBoundary(prev, opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  let now;
  try { now = nowFrom(prev, o.at); } catch { now = Date.now(); }
  let start;
  try { start = normalizeEpisodes(prev, now); }
  catch {
    try { start = normalizeEpisodes(null, now); }
    catch { start = { items: [], updatedAt: now, seq: 1, lastFollowedAt: 0 }; }
  }
  const original = (prev && typeof prev === 'object') ? prev : start;
  try {
    const text = String(o.text ?? '').slice(0, MAX_INPUT_TEXT_CHARS);
    const clauses = activeClauses(text);
    const messageId = cleanMessageId(o.messageId);
    if (messageId && start.items.some((it) => it.messageId === messageId)) return original;
    const work = { ...start, items: cloneItems(start.items) };
    const boundary = applyTopicBoundary(work, clauses, now, messageId);
    if (!boundary.handled || !boundary.changed) return original;
    work.updatedAt = now;
    return normalizeEpisodes(work, now);
  } catch {
    return original;
  }
}

function matchesRecall(it, text) {
  if (it.summary === '认真夸过她的作品') return /作品|画|图|唱|配音/.test(text);
  const kws = RECALL_KEYWORDS[it.type];
  if (!kws || !kws.length) return false;
  for (const k of kws) {
    if (text.includes(k)) return true;
  }
  return false;
}

function recallScore(it, nowMs, matched) {
  let s = it.importance * 2;
  if (matched) s += 4;
  if (it.pinned) s += 1.5;
  if (it.type === 'promise' && it.status === 'pending') s += 1.2;
  if (it.type === 'disappoint' && it.status === 'pending') s += 1.0;
  const ageDays = Math.max(0, (nowMs - it.at) / DAY_MS);
  s += ageDays <= 7 ? 1 : (ageDays <= 30 ? 0.5 : 0);
  return s;
}

function cueText(it) {
  if (it.type === 'promise' && it.status === 'pending') return it.summary + '（还没兑现）';
  if (it.type === 'disappoint' && it.status === 'pending') return it.summary + '（还没翻篇）';
  return it.summary;
}

/**
 * 返回简短的 relevant 中文提示字符串（可能为空串）。
 * opts: { text, at, proactive }
 */
export function recallEpisodes(state, opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  const now = nowFrom(state, o.at);
  const s = normalizeEpisodes(state, now);
  const text = String(o.text ?? '').trim();
  const proactive = o.proactive === true;
  const noFollow = s.noFollow === true;
  const blockedTypes = new Set(s.items.filter((it) => it.status === 'blocked').map((it) => it.type));
  for (const type of s.muted || []) blockedTypes.add(type);
  const usable = (it) => it.type !== 'manual' && it.status !== 'blocked' && it.status !== 'cancelled' && !blockedTypes.has(it.type);
  const closedActive = new Set(['exam', 'interview', 'rehab', 'competition', 'creation', 'singing']);
  const pool = s.items.filter(usable).filter((it) => !(!text && closedActive.has(it.type) && it.status === 'completed'));
  const picked = [];
  for (const it of pool) {
    const matched = text ? matchesRecall(it, text) : false;
    if (text && !matched) continue;
    picked.push({ it, score: recallScore(it, now, matched) });
  }
  picked.sort((a, b) => (b.score - a.score) || (b.it.at - a.it.at));
  const shown = picked.slice(0, EPISODE_RECALL_LIMIT).map((x) => x.it);
  const lines = [];
  if (shown.length) {
    lines.push('【经历提示】' + shown.map(cueText).join('；'));
  }
  if (proactive && !noFollow && now - s.lastFollowedAt >= EPISODE_FOLLOWUP_COOLDOWN_MS) {
    const rev = s.items.filter((it) => {
      if (!usable(it)) return false;
      if (it.status !== 'pending' && it.type !== 'return' && it.summary !== '认真夸过她的作品') return false;
      return now >= it.at && now - it.at <= 7 * DAY_MS;
    }).reverse();
    const welcome = rev.find((it) => it.type === 'return' && now - it.at <= 3600000);
    const art = rev.find((it) => it.summary === '认真夸过她的作品' && now - it.at <= 6 * 3600000);
    const openPromise = rev.find((it) => it.type === 'promise' && it.status === 'pending' && !it.resolved);
    const exam = rev.find((it) => it.type === 'exam' && it.status === 'pending');
    const interview = rev.find((it) => it.type === 'interview' && it.status === 'pending');
    const rehab = rev.find((it) => it.type === 'rehab' && it.status === 'pending');
    const competition = rev.find((it) => it.type === 'competition' && it.status === 'pending');
    const creation = rev.find((it) => it.type === 'creation' && it.status === 'pending');
    const singing = rev.find((it) => it.type === 'singing' && it.status === 'pending');
    const sad = rev.find((it) => it.type === 'disappoint' && it.status === 'pending' && !it.resolved);
    if (welcome) lines.push('【主动关心】可以自然地欢迎对方回来，不打听离开原因');
    else if (art) lines.push('【主动关心】刚被夸过作品，可以小小得意一下，聊聊最满意的细节');
    else if (openPromise) lines.push('【主动关心】可以顺口问问之前约定的事进展怎么样了');
    else if (exam) lines.push('【主动关心】可以问一句考试相关的近况，不假定日期和结果');
    else if (interview) lines.push('【主动关心】可以问问面试准备得怎么样，不预设结果');
    else if (rehab) lines.push('【主动关心】可以关心一下康复的情况，别催进度');
    else if (competition) lines.push('【主动关心】可以问问比赛准备或进展，不预设输赢');
    else if (creation) lines.push('【主动关心】可以问问创作进展，给点真诚反馈');
    else if (singing) lines.push('【主动关心】可以提一句唱歌的事，真诚给点反馈');
    else if (sad) lines.push('【主动关心】之前让她失望的事还没翻篇，说话多照顾一点');
  }
  return lines.join('\n');
}

/**
 * 标记一次「主动关心/追问」已经做过：记录 lastFollowedAt，冷却期内 recall 不再给主动关心提示。
 * 返回新的 state。
 */
export function markFollowed(state, at) {
  const now = nowFrom(state, at);
  const s = normalizeEpisodes(state, now);
  s.lastFollowedAt = now;
  s.updatedAt = now;
  return s;
}

function releaseNoFollow(s, id) {
  if (s.noFollow !== true) return false;
  if (!Array.isArray(s.noFollowBy) || !s.noFollowBy.includes(id)) return false;
  const rest = s.noFollowBy.filter((x) => x !== id);
  if (rest.length) { s.noFollowBy = rest; return true; }
  s.noFollow = false;
  delete s.noFollowBy;
  return true;
}

function releaseMuted(s, id) {
  if (!Array.isArray(s.muted) || !s.muted.length) return false;
  let changed = false;
  const next = [];
  for (const type of s.muted) {
    const by = Array.isArray(s.mutedBy?.[type]) ? s.mutedBy[type] : null;
    if (!by || !by.includes(id)) { next.push(type); continue; }
    const rest = by.filter((x) => x !== id);
    if (rest.length) { s.mutedBy[type] = rest; next.push(type); }
    else delete s.mutedBy[type];
    changed = true;
  }
  if (!changed) return false;
  if (next.length) s.muted = next; else delete s.muted;
  if (s.mutedBy && !Object.keys(s.mutedBy).length) delete s.mutedBy;
  return true;
}

function releaseBlocked(s, id) {
  if (!s.blockedBy || typeof s.blockedBy !== 'object') return false;
  let changed = false;
  for (const it of s.items) {
    if (it.locked) continue;
    const rec = s.blockedBy[it.id];
    if (!rec || !Array.isArray(rec.by) || !rec.by.includes(id)) continue;
    const by = rec.by.filter((x) => x !== id);
    if (by.length) { rec.by = by; changed = true; continue; }
    const prev = EPISODE_STATUSES.includes(rec.prev) && rec.prev !== 'blocked' ? rec.prev : 'pending';
    setStatusField(it, prev);
    if (prev === 'completed') it.resolved = true;
    else if (prev === 'pending') it.resolved = false;
    delete s.blockedBy[it.id];
    changed = true;
  }
  if (!Object.keys(s.blockedBy).length) delete s.blockedBy;
  return changed;
}

// 群内撤回只检查有来源关联的成员，避免重写无关的旧记录。
export function episodeReferencesMessage(state, messageId) {
  const id = cleanMessageId(messageId);
  const contains = ids => Array.isArray(ids) && ids.includes(id);
  return !!id && (contains(state?.noFollowBy)
    || state?.items?.some?.(item => !item?.locked &&
      (cleanMessageId(item?.messageId) === id || contains(state.blockedBy?.[item?.id]?.by)))
    || Object.values(state?.mutedBy ?? {}).some(contains));
}

/**
 * 按 messageId 撤回自动条目；locked 条目受保护不撤。返回新的 state。
 * 同时只撤销该消息造成的阻挡/禁言/noFollow 限制，其他消息的限制和旧记录保持不动。
 */
export function forgetEpisode(state, messageId) {
  const rawAt = num(state?.updatedAt, 0);
  const now = rawAt > 0 ? rawAt : Date.now();
  const s = normalizeEpisodes(state, now);
  const id = cleanMessageId(messageId);
  if (!id) return s;
  let changed = false;
  const kept = [];
  for (const it of s.items) {
    if (it.locked) { kept.push(it); continue; }
    if (it.messageId === id) {
      const rec = s.blockedBy && s.blockedBy[it.id];
      const rest = rec && Array.isArray(rec.by) ? rec.by.filter((x) => x !== id) : [];
      if (it.status === 'blocked' && rest.length) {
        // 其他消息也下过限制：保留阻挡标记，改挂在剩余来源消息上，撤回原消息不解除限制。
        it.messageId = rest[0];
        rec.by = rest;
        changed = true;
        kept.push(it);
        continue;
      }
      if (s.blockedBy) delete s.blockedBy[it.id];
      changed = true;
      continue;
    }
    kept.push(it);
  }
  if (changed) {
    s.items = kept;
    if (s.blockedBy && !Object.keys(s.blockedBy).length) delete s.blockedBy;
  }
  if (releaseBlocked(s, id)) changed = true;
  if (releaseMuted(s, id)) changed = true;
  if (releaseNoFollow(s, id)) changed = true;
  if (!changed) return s;
  return normalizeEpisodes(s, now);
}

function requireManualSummary(raw) {
  if (typeof raw !== 'string') throw new Error('episode: summary 必须是字符串');
  const cleaned = sanitizeSummaryText(raw);
  if (!cleaned) throw new Error('episode: summary 不能为空');
  if (cleaned.length > EPISODE_MAX_SUMMARY_CHARS) throw new Error('episode: summary 过长（最多 ' + EPISODE_MAX_SUMMARY_CHARS + ' 字）');
  return cleaned;
}

/**
 * 手工维护条目：{ action: 'add' | 'edit' | 'delete', id, summary, pinned, locked }
 * 非法 action、缺 id / 找不到 id、非法字段、条目锁定（只能解锁）、满 24 条仍新增一律抛错。
 * 返回新的 state。
 */
export function editEpisode(state, edit, at) {
  const e = (edit && typeof edit === 'object') ? edit : {};
  const action = String(e.action || '');
  if (action !== 'add' && action !== 'edit' && action !== 'delete') {
    throw new Error('episode: 非法 action（只支持 add / edit / delete）');
  }
  const now = nowFrom(state, at);
  const s = normalizeEpisodes(state, now);
  const inputId = cleanId(e.id);
  const hasSummary = e.summary !== undefined;
  const hasPinned = e.pinned !== undefined;
  const hasLocked = e.locked !== undefined;
  if (hasPinned && typeof e.pinned !== 'boolean') throw new Error('episode: pinned 必须是布尔值');
  if (hasLocked && typeof e.locked !== 'boolean') throw new Error('episode: locked 必须是布尔值');

  if (action === 'add') {
    if (!hasSummary) throw new Error('episode: 添加条目需要 summary');
    const summary = requireManualSummary(e.summary);
    if (s.items.length >= EPISODE_MAX_ITEMS) throw new Error('episode: 条目已达上限（最多 ' + EPISODE_MAX_ITEMS + ' 条）');
    let id;
    if (inputId) {
      if (s.items.some((it) => it.id === inputId)) throw new Error('episode: 该 id 已存在');
      id = inputId;
    } else {
      id = allocateId(s, now);
    }
    s.items.push({
      id,
      type: 'manual',
      summary,
      at: now,
      messageId: '',
      importance: 0.5,
      resolved: true,
      pinned: e.pinned === true,
      locked: e.locked === true
    });
    s.updatedAt = now;
    return normalizeEpisodes(s, now);
  }

  if (!inputId) throw new Error('episode: ' + action + ' 需要 id');
  const idx = s.items.findIndex((it) => it.id === inputId);
  if (idx < 0) throw new Error('episode: 找不到对应的条目');
  const cur = s.items[idx];

  if (action === 'delete') {
    if (cur.locked) throw new Error('episode: 条目已锁定，不能删除');
    s.items.splice(idx, 1);
    s.updatedAt = now;
    return normalizeEpisodes(s, now);
  }

  if (!hasSummary && !hasPinned && !hasLocked) throw new Error('episode: 没有可修改的字段');
  if (cur.locked) {
    if (hasSummary || hasPinned || (hasLocked && e.locked !== false)) {
      throw new Error('episode: 条目已锁定，不能修改（只能先解锁）');
    }
    cur.locked = false;
    s.updatedAt = now;
    return normalizeEpisodes(s, now);
  }
  const next = { ...cur };
  setStatusField(next, cur.status);
  if (hasSummary) {
    next.summary = requireManualSummary(e.summary);
    next.type = 'manual';
    next.resolved = true;
    setStatusField(next, 'completed');
  }
  if (hasPinned) next.pinned = e.pinned;
  if (hasLocked) next.locked = e.locked;
  s.items[idx] = next;
  s.updatedAt = now;
  return normalizeEpisodes(s, now);
}

/**
 * 手动维护条目状态：setEpisodeStatus(state, id, status, at)
 * status ∈ pending | completed | cancelled | blocked；锁定条目需先解锁。
 * 返回新的 state。
 */
export function setEpisodeStatus(state, id, status, at) {
  if (!EPISODE_STATUSES.includes(status)) {
    throw new Error('episode: 非法 status（只支持 ' + EPISODE_STATUSES.join(' / ') + '）');
  }
  const clean = cleanId(id);
  if (!clean) throw new Error('episode: 修改状态需要 id');
  const now = nowFrom(state, at);
  const s = normalizeEpisodes(state, now);
  const idx = s.items.findIndex((it) => it.id === clean);
  if (idx < 0) throw new Error('episode: 找不到对应的条目');
  const cur = s.items[idx];
  if (cur.locked) throw new Error('episode: 条目已锁定，不能修改状态（只能先解锁）');
  const next = { ...cur };
  let resolved = cur.resolved;
  if (status === 'completed') resolved = true;
  else if (status === 'pending') resolved = false;
  let summary = cur.summary;
  if (cur.type === 'promise') {
    if (status === 'completed') summary = '约定的事兑现了';
    else if (status === 'pending') summary = '约定了一件事';
  }
  next.resolved = resolved;
  next.summary = summary;
  setStatusField(next, status);
  s.items[idx] = next;
  s.updatedAt = now;
  return normalizeEpisodes(s, now);
}

export default {
  EPISODE_TYPES,
  EPISODE_STATUSES,
  EPISODE_MAX_ITEMS,
  EPISODE_TTL_DAYS,
  EPISODE_MAX_SUMMARY_CHARS,
  EPISODE_MERGE_WINDOW_MS,
  EPISODE_FOLLOWUP_COOLDOWN_MS,
  EPISODE_RETURN_GAP_MS,
  EPISODE_RECALL_LIMIT,
  FIXED_SUMMARIES,
  normalizeEpisodes,
  evolveEpisodes,
  updateTopicBoundary,
  recallEpisodes,
  markFollowed,
  forgetEpisode,
  editEpisode,
  setEpisodeStatus
};
