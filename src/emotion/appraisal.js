import {classifyAttack} from './intent.js';
import { detectDisrespect, detectTargeting } from '../attitude.js';
import { DEFAULT_EMOTION, num, clamp, r2 } from './state.js';
import { analyzeMeaning } from './semantics.js';
import { EVENT_TABLE } from './events.js';

const RE_PRAISE = /(好可爱|可爱死|太可爱|可爱|好萌|太萌|萌死|好乖|真乖|好看|好漂亮|真漂亮|漂亮|好美|真美|厉害|太强|好强|牛逼|牛啊|太牛|绝了|靠谱|贴心|温柔|聪明|真棒|好棒|棒棒|神了|爱了|喜欢你|爱你|羡慕|厨力|高质量|有点东西|可以啊|不错)/;
const RE_WORK = /(画得|画的|出图|画图|这张图|这个图|立绘|画风|插画|线稿|构图|上色|技术进步|越来越会|表情包做|声音好像|配音|唱得|唱的真|调教)/;
// 「画得/出图/画风」本身只是话题，不是夸奖。必须有正向语境才算 praise_work，
// 这样「给我画一张」「这张图不行」「你画得真难看」就不会被当成夸她本事。
const RE_WORK_POSITIVE = /(画得(?:真|太|很|挺|特别|超|蛮|这么|那么)?(?:好|棒|美|漂亮|可爱|厉害|绝|牛|不错|像|神|强|精致|到位)|画的(?:真|太|很|挺|特别|超|蛮|这么|那么)?(?:好|棒|美|漂亮|可爱|厉害|绝|牛|不错|像|神|强|精致|到位)|(?:这张图|这个图|立绘|出图|画风|表情包)(?:真|太|很|挺|特别|超|蛮|这么|那么)?(?:好|棒|美|漂亮|可爱|厉害|绝|牛|不错|像|神|强|精致|到位)|技术进步|越来越会|声音好像|配音(?:真|太|很|挺|特别|超)?(?:好|棒|厉害|绝|像)|唱得(?:真|太|很|挺|特别|超)?(?:好|棒|美|好听|厉害))/;
const RE_WORK_NEGATIVE = /(不好|不行|难看|好丑|很丑|太丑|真丑|差|烂|崩|拉胯|退步|不如|失望|敷衍|粗糙|糊|歪|垃圾|恶心|丑八怪|僵硬)/;
function isWorkPraise(text) {
  return RE_WORK.test(text) && RE_WORK_POSITIVE.test(text) && !RE_WORK_NEGATIVE.test(text);
}
const RE_FLIRT = /(亲亲|亲一口|亲一下|抱抱|抱一下|抱一个|抱紧|贴贴|抱抱你|摸头|摸摸头|摸摸|捏捏|蹭蹭|蹭|rua|想你了|想你|馋你|想操|要你|嫁给我|娶你|喜欢你|爱你|宝贝|乖宝)/;
const RE_HUG = /(抱抱|抱一下|抱一个|抱紧|抱抱你|亲亲|亲一口|亲一下|贴贴|摸摸头|蹭蹭)/;
// 「不谢谢你 / 我不感谢你」是在拒绝道谢，不算正面事件；「我替小明谢谢你」仍算。
function hasPositiveThanks(text) {
  const re = /(谢谢|谢啦|感谢|辛苦了|thanks|thank you|thx)/gi;
  let m;
  while ((m = re.exec(text))) {
    const before = text.slice(Math.max(0, m.index - 4), m.index);
    if (!/(?:不|没|没有|并不|才不|别|不要|不用|不必|不想|不会|未)(?:再|太|怎么)?(?:用|必)?$/.test(before)) return true;
  }
  return false;
}
const RE_APOLOGY = /(对不起|抱歉|我错了|是我错|原谅我|sorry|别生气|不气了|消消气|哄哄你|下不为例)/i;
const RE_SELF_CORRECTION = /^我改(?:还不行|就是了|好了|行了吧|嘛|啊|啦|呗|$)/;
const RE_ORDER = /(去|给我|帮我|赶紧|快点|马上|立刻|现在就)[一-鿿]{0,8}(画|做|查|写|找|发|看|弄|改|翻译|整理|总结)/;
const RE_TOOL = /(画一[张个幅]|出[张个]图|查一下|搜一下|写一个|写个|做一个|做个|生成一?[张个]?|来一[张个]|帮我[画的写查做])/;
const RE_POLITE = /(请|麻烦|拜托|感谢|谢谢|好不好|可以吗|行吗|帮个忙)/;
// 明确催促：只有这几种才算「使唤」，常规委托和客气请求一律不记账（2026-11-26 主人要求）。
const RE_URGE = /(赶紧|赶快|快点|快点儿|马上|立刻|现在就|抓紧|速度点|速度啊|别磨蹭|麻利点|赶紧的)/;
// 夹着贬低的委托：「这么慢」「你行不行」「还不动」这种已经不是正常请求了。
const RE_SCORN = /(磨蹭|墨迹|拖到|拖了|这么慢|这么磨叽|你行不行|就这速度|还不动|怎么还没|要等多久)/;
const RE_DIRTY = /(操你|操死|干你|艹你|日你|想操|射你|插|穴|骚|发情|脱掉|脱了|内裤|奶子|胸|腿|舔|硬了|湿了|夹紧|鸡巴|肉棒|上你|要我|骑|高潮)/;
const RE_POKE = /^\[拍一拍\]/;

/**
 * 按自然标点/换行切句。作品负评和人身攻击经常是同一句里的两截：
 * 「@鱼 这张图不行，你真蠢」——前半截是改图意见，后半截是骂人，必须分开判。
 * 只按标点切，不猜语义；切不开的长句仍然整体当一个分句。
 */
function splitClauses(text) {
  return String(text || '')
    .split(/[，,。.！!？?；;~～\n\r]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 事件识别：只判断「这条消息对她意味着什么」，不改任何状态。
 * 顺序有意义 —— 先判脏话/使唤这些强信号，再判夸和撩，避免「你好骚」被当成夸。
 */
export function appraise(input, cfg, ctx) {
  const c = cfg || DEFAULT_EMOTION;
  let text = String(input?.text ?? '');
  const rel = num(ctx?.affinity, 0);
  const isOwner = !!input?.isOwner;
  const out = [];
  const push = (id, weight, extra) => {
    const spec = EVENT_TABLE[id];
    if (!spec) return;
    const w = clamp(num(weight, 1), 0, 3);
    if (w <= 0) return;
    out.push({
      id,
      label: spec.label,
      weight: r2(w),
      mood: { ...spec.mood },
      rel: num(spec.rel, 0),
      detail: extra ? String(extra) : ''
    });
  };

  const { targeted } = detectTargeting(String(input?.targetText || text), {
    addressedToSelf: !!input?.addressedToSelf,
    addressedToOther: !!input?.addressedToOther,
    selfNames: input?.selfNames,
    // 名字 / 第二人称兜底只看说话人自己这条消息的文字，不看引用原文和展开的 @ 昵称。
    implicitText: text
  });
  const structured = !text.trim() && (input.isPoke || input.hasMedia || input.stickerOnly);
  const meaning = c.mode === 'legacy' ? null : structured
    ? {text:'', confidence:1, empathy:'', reason:'结构化互动', uncertain:false}
    : analyzeMeaning({
    text, targeted, context: input.context, hint: input.hint
  });
  if (meaning) text = meaning.text;
  const clauses = splitClauses(text);
  const isWorkCritique = (clause) => RE_WORK.test(clause) && RE_WORK_NEGATIVE.test(clause)
    && detectTargeting(clause, { implicitText: clause }).via !== 'second-person';
  const workFeedback = targeted && clauses.some(isWorkCritique);
  // 只豁免作品负评所在的分句，后续点名骂人依然按原规则处理。
  const abuseText = clauses.filter(part=>!isWorkCritique(part) &&
    (!meaning || !['self','third','object'].includes(classifyAttack(part)))).join('，');
  const apology = RE_APOLOGY.test(text) || clauses.some((clause) => RE_SELF_CORRECTION.test(clause));
  // 纯作品意见：这一截在聊她的画/图/配音。里面的身体词（腿/胸/糊/歪）是画面描述，
  // 不能拿去当「黄腔 / 调情」的判据；另起一截的真实骚扰照旧算。
  const dirtyOutsideWork = clauses.some((s, index) => {
    if (RE_WORK.test(s)) return false;
    const continuation = meaning && index > 0 && RE_WORK.test(clauses[index - 1]);
    const body = continuation ? s.replace(/(?:腿|胸)(?=(?:又|都|还|有点)?(?:画|比例|位置|歪|太长|太短|太大|太小|崩))/g, '') : s;
    return RE_DIRTY.test(body);
  });

  // 1) 脏话：冲她来才算；主人骂她直接转成情趣。
  // 【客套不能洗账 2026-11-26】attitude.detectDisrespect 把「谢谢/感谢」当软化词直接抵掉分数，
  // 于是「谢谢，你真蠢」会被洗成 0 分、夹带的骂人白骂。这里先把纯客套词剥掉再判一次，
  // 取更高的那份——只保证夹带的人身攻击照记账，不改变软化词在别处的语义。
  let disrespect = detectDisrespect(abuseText);
  const courtesyStripped = abuseText.replace(/谢谢|谢啦|感谢|thanks|thank you|thx/gi, ' ');
  if (courtesyStripped !== abuseText) {
    const withoutCourtesy = detectDisrespect(courtesyStripped);
    if (withoutCourtesy.weight > disrespect.weight) disrespect = withoutCourtesy;
  }
  if (disrespect.weight > 0) {
    if (targeted) {
      if (isOwner) push('rough_flirt', clamp(disrespect.weight * 0.6, 0.6, 1.6), '主人凶她');
      else push('insult', clamp(disrespect.weight * 0.5, 0.5, 1.5), disrespect.hits.slice(0, 2).join('/'));
    } else {
      push('gossip', 0.8, '');
    }
  }

  // 2) 使唤 / 当工具人：只有「明确催促」或「夹着贬低/骂」才算账。
  // 群里的「帮我查一下」「麻烦画一张，谢谢」是常规/客气委托，不扣好感、不记成被使唤；
  // 只有催命（赶紧/马上/快点…）或者嫌她慢/嘴欠（磨蹭/这么慢…）才记，且不冲她来的不做数。
  const orderAsk = targeted && (RE_ORDER.test(text) || RE_TOOL.test(text));
  if (orderAsk) {
    const polite = RE_POLITE.test(text);
    const urged = RE_URGE.test(abuseText) || RE_SCORN.test(abuseText) || disrespect.weight > 0;
    if (urged) {
      const w = (polite ? 0.6 : 0.9) * (isOwner ? 0.5 : 1) * (rel >= 45 ? 0.6 : 1);
      push(RE_ORDER.test(text) ? 'order' : 'tool_use', w, polite ? '催着办事（客气版）' : '催着办事');
    }
  }

  // 3) 黄腔：主人算调情，别人算冒犯（尺度差很多，别混）。
  // 只认「作品分句之外」的脏词：纯作品意见（这张图腿画歪了）不是骚扰。
  if (targeted && dirtyOutsideWork) {
    if (!isOwner) push('dirty_talk', 0.8, '外人');
    else if (!apology && !RE_HUG.test(text)) push('flirt', 0.6, '骚话');
  }

  // 4) 夸：夸本事比夸长相更让她飘（她吃「厉害」这一口）。
  const workPraise = isWorkPraise(text);
  const positivePraise = RE_PRAISE.test(text) && !RE_WORK_NEGATIVE.test(text);
  if (targeted) {
    if (workPraise) push('praise_work', 1, '');
    else if (positivePraise) push('praise', 1, '');
    // 认真作品反馈单独成一条事件：不算夸、不算骂，不记仇也不当调情。
    if (workFeedback && !workPraise) push('feedback', 1, '作品点评');
  } else if (positivePraise || workPraise) {
    // 群里夸别人没夸她：少见的「吃醋」入口，但只在关系比较近的时候才在意。
    // 明确 @ 别人 / 引用别人时，正面词说的是别人，不能凭这个记吃醋。
    if (!input?.addressedToOther && rel >= 30) push('envy', 0.7, '');
  }

  // 5) 抱/亲 > 一般撩拨；道歉最管用（气直接掉一半以上）。
  if (targeted && RE_HUG.test(text)) push('hug', 1, '');
  else if (targeted && RE_FLIRT.test(text)) push('flirt', 1, '');
  if (targeted && hasPositiveThanks(text)) push('thanks', 1, '');
  if (targeted && apology) push('apology', isOwner ? 1.2 : 1, '');

  // 6) 不针对人的环境事件
  if (input?.isPoke || RE_POKE.test(text)) push('poke', 1, '');
  if (input?.stickerOnly) push('sticker', 1, '');
  if (input?.hasMedia) push('media', 1, '');

  // 7) 她上一句没人接：只在「她说完之后没人回她、接着来了条跟她无关的」时候算一次。
  // 有人正在跟她说话（点名/@/回她）就谈不上「没人接」
  if (input?.ignoredSelf && !targeted) push('ignore_self', 1, '');

  // 8) 冷场：上次消息隔了很久（越久越无聊，但上限 2.2，不然放一天回来直接抑郁）。
  const gap = num(input?.gapMinutes, 0);
  if (gap >= c.silenceMinutes) {
    push('silence', clamp(gap / c.silenceMinutes * 0.8, 0.8, 2.2), '隔了' + Math.round(gap) + '分钟');
  }

  // 9) 深夜：2 点到 6 点困；23 点后有一点困和一点别的（看关系）
  // 影响按间隔限流：同一个后半夜刷一百条也只吃一次，不随聊天量线性叠加。
  const hour = num(input?.hour, -1);
  const lateNow = num(input?.atMs, Date.now());
  const lastLateNightAt = num(input?.lastLateNightAt, 0);
  const lateNightAllowed = input?.lateNightAllowed !== undefined
    ? !!input.lateNightAllowed
    : (!lastLateNightAt || lateNow - lastLateNightAt >= c.lateNightCooldownMin * 60000);
  if (lateNightAllowed) {
    if (hour >= 2 && hour < 6) push('late_night', 1, '凌晨');
    else if (hour >= 23 || (hour >= 0 && hour < 2)) push('late_night', 0.55, '深夜');
  }

  if (!meaning) return { events: out, targeted, disrespect: disrespect.weight };
  // 同一句攻击不能靠夹带道歉抵消。歧义不影响作息类事件。
  const attack = out.some(e => ['insult','dirty_talk','rough_flirt'].includes(e.id));
  const uncertain = meaning.uncertain || meaning.confidence < 0.65;
  const events = out.filter(e => !(attack && e.id === 'apology')
    && !(uncertain && !['poke','sticker','media'].includes(e.id) && (e.rel || e.id === 'apology' || e.id === 'insult')));
  return { events, targeted, disrespect: disrespect.weight, meaning: {
    confidence: meaning.confidence, reason: meaning.reason, uncertain,
    empathy: input.addressedToOther && !input.addressedToSelf ? '' : meaning.empathy
  } };
}
