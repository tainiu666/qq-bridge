// 情绪承接提示：纯函数、零依赖；只给回应方式，不复述或引用消息原文。

const REFUSAL = /(?:不用|别|不要)(?:再)?(?:回|问|追问|说|烦|管|理|插嘴|继续)|(?:不想说|不说了|算了不说|没问你|不是问你|闭嘴|滚开?|我想静静|让我静静|停一下|取消(?:了|吧)|不需要你)/u;
const CRISIS = /(?:不想活|活不下去|活着没意思|想死(?!你)|自杀|轻生|结束生命|伤害自己|自残|跳楼)/u;
const DISTRESS = /(?:难过|好累|累死|心累|崩溃|委屈|想哭|哭了|难受|抑郁|焦虑|压力(?:好|很|太)?大|失眠|孤独|烦死|好烦|烦死了|分手|失恋|吵架|被骂|挨骂|撑不住|绝望|没人懂|没人理|好苦|痛苦|伤心|憋屈|无助)/u;
const HELP = /(?:求助|请教|认真问|认真求助|帮我|帮忙|帮看|怎么办|怎么做|怎么解决|如何|能不能帮|可以帮|该不该|值不值得|选哪个|有没有(?:办法|推荐)|推荐一下|教我|请问|想了解|报错|怎么选|怎么弄|怎么处理|咋办|咋整)/u;
const JOKE = /(?:哈哈|ha(?:ha)+|笑死|绷不住|蚌埠住|233|hhh|lol|lmao|doge|狗头|玩梗|接梗|整活|抽象|开摆|摆烂|破防|小丑|典中典|急了|真的会谢|不是哥们|尊嘟假嘟|v我50|疯狂星期四|乐了|^6+$|^草$|^典$|^乐$)/iu;
const LOW_INFO = /^(?:嗯+|哦+|啊+|呃+|额+|唔+|好+|行+|是的|对的|知道了|收到|好吧|行吧|可以|好的|嗯嗯|哦哦)[呀啊哦嗯啦了！!。~～\s]*$/u;
const CASUAL = /^(?:在吗|在不在|早|早安|早上好|午安|晚上好|晚安|嗨|hi|hello|hey|哈喽|吃了吗|吃了没|最近怎么样|干嘛呢|在干嘛|睡了吗|谢谢|thanks|thx|ok|okay)[！!？?。~～\s]*$/iu;
const UNFINISHED = /(?:…|\.{2,}|[，,、：:；;\-—]|然后|就是|还有|因为|但是|不过|而且|所以|结果|另外|比如|如果|虽然|话说|我跟你讲|你听我说|我跟你说)$/u;
const SWITCH = /^(?:换(?:个)?话题|说点别的|不聊这个|不说这个|算了不说|先不说这个|跳过这个|对了(?:[，, ]|$)|话说回来|说正经的|聊点别的|聊点开心|我(?:先|要|得|准备|去)?(?:吃饭|睡觉|下班|出门|上班|开会)(?:了|啦|咯)?[！!。~～\s]*$)/u;
const RESOLVED = /(?:没事了|好多了|缓过来了|已经好了|不难过了|没事啦|解决了|想开了|不用担心我)/u;
const CONTINUED = /(?:还是|但是|可是|不过|仍然).{0,8}(?:难过|难受|累|崩溃|委屈|想哭)/u;
const PAIRS = [['“', '”'], ['「', '」'], ['（', '）'], ['(', ')'], ['《', '》'], ['【', '】']];

const HINTS = {
  refusal: '对方已明确拒绝或要停，简短收住，不追问、不辩解、不纠缠；等对方再开口再回应。',
  unfinished: '对方话还没说完，别急着下结论或抢答，先顺着接一句，等补充清楚再回应，不要催问。',
  unfinishedVent: '对方话没说完且带着情绪，先接住感受，不抢答不追问，等对方补充后再回应。',
  crisis: '对方倾诉中有自伤或轻生风险，先稳住并关心此刻是否安全，不评判不说教，鼓励马上联系身边信任的人或当地紧急、专业帮助。',
  vent: '对方在倾诉情绪，先接住感受、轻轻回应，不评判不说教，别急着给方案或追问细节。',
  help: '对方在认真求助，先确认具体目标或卡点，再给一两条可执行建议；别卖萌打岔，也别堆长篇大道理。',
  helpVent: '对方带着情绪认真求助，先简短共情，再问清卡点并给一两条可执行步骤，别只安慰或急着说教。',
  joke: '对方在玩梗接梗，轻松顺着梗回一句就行，别较真解释，也别把玩笑当认真求助。',
  chat: '对方在闲聊，轻松顺着话接住即可，别硬转成说教或过度解读，也不要把闲聊当求助。',
  contVent: '同一人刚才就在难受，对方仍在倾诉，先延续关心别像第一次听见；继续接住感受，不评判不说教，也别急着给方案。',
  contHelp: '同一人刚才情绪不佳，这次认真求助时先简短关心一句，再问清卡点给一两条可执行建议，不追问旧情绪。',
  afterDistressJoke: '同一人刚经历情绪低谷，现在在玩梗转轻松；跟着当下话题轻松接一句，不追问旧情绪，也不说教。',
  afterDistressChat: '同一人刚经历情绪低谷，现在转回闲聊；顺着当下话题轻松接住，不追问旧情绪，也不说教。',
};

function textOf(m) {
  return String(m?.plain ?? m?.text ?? m?.message ?? m?.content ?? '').trim();
}
function idOf(m) {
  const v = m?.userId ?? m?.senderId ?? m?.user_id ?? m?.sender_id;
  return v == null ? '' : String(v);
}
function matchedId(a, b) {
  return a === b || (a?.seq != null && b?.seq != null && a.seq === b.seq) || (a?.messageId != null && b?.messageId != null && a.messageId === b.messageId);
}
function isUnfinished(s) {
  if (UNFINISHED.test(s)) return true;
  return PAIRS.some(([a, b]) => s.split(a).length > s.split(b).length);
}
function categoryOfKind(kind) {
  const k = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
  if (!k) return '';
  if (/^(?:refusal|refuse|decline|declined|stop|拒绝|停止)$/u.test(k)) return 'refusal';
  if (/^(?:unfinished|incomplete|continue|未说完)$/u.test(k)) return 'unfinished';
  if (/^(?:vent|sad|distress|rant|comfort|倾诉|情绪|吐槽|抱怨|难过)$/u.test(k)) return 'vent';
  if (/^(?:help|serious[-_ ]?help|ask|question|求助|认真求助|请教)$/u.test(k)) return 'help';
  if (/^(?:joke|meme|play|fun|banter|玩梗|梗|玩笑|调侃)$/u.test(k)) return 'joke';
  if (/^(?:chat|casual|smalltalk|small[-_ ]?talk|daily|闲聊|日常|聊天)$/u.test(k)) return 'chat';
  return '';
}
function inferCategory(s) {
  const d = DISTRESS.test(s), h = HELP.test(s), j = JOKE.test(s);
  if (CRISIS.test(s)) return 'crisis';
  if (d && h) return 'helpVent';
  if (d) return 'vent';
  if (h) return 'help';
  if (j) return 'joke';
  return 'chat';
}
function previousMood(recent, rawText, msgObj, extraId, now) {
  if (!Array.isArray(recent) || !recent.length) return false;
  const incoming = recent.filter((m) => m && !m.isSelf && !m.recalled && textOf(m));
  if (!incoming.length) return false;
  let at = -1;
  if (msgObj) at = incoming.findIndex((m) => m === msgObj || matchedId(m, msgObj));
  else if (textOf(incoming[incoming.length - 1]) === rawText) at = incoming.length - 1;
  let speakerId = extraId || (msgObj ? idOf(msgObj) : '');
  if (!speakerId && at >= 0) speakerId = idOf(incoming[at]);
  if (!speakerId) speakerId = idOf(incoming[incoming.length - 1]);
  if (!speakerId) return false;
  const history = incoming.filter((m, i) => i !== at && idOf(m) === speakerId && !(msgObj && matchedId(m, msgObj)));
  const nowMs = Number(now);
  let checked = 0;
  for (let i = history.length - 1; i >= 0 && checked < 4; i--) {
    const m = history[i], t = textOf(m);
    if (now != null && Number.isFinite(nowMs) && Number.isFinite(Number(m.time))) {
      const age = nowMs - Number(m.time);
      if (age < -60000 || age > 45 * 60 * 1000) continue;
    }
    checked++;
    if (SWITCH.test(t)) break;
    if (RESOLVED.test(t) && !CONTINUED.test(t)) break;
    if (CRISIS.test(t) || DISTRESS.test(t)) return true;
    if (JOKE.test(t)) break;
  }
  return false;
}
function cut(s) {
  return [...s].slice(0, 135).join('');
}
export function empathyHint({ recent = [], message = '', kind = '', now, userId, senderId } = {}) {
  const msgObj = message && typeof message === 'object' ? message : null;
  const raw = (msgObj ? textOf(msgObj) : message == null ? '' : String(message)).trim();
  if (!raw) return '';
  const compact = raw.replace(/[\s\p{P}\p{S}]/gu, '');
  if (!compact) return '';
  const kindCat = categoryOfKind(kind);
  if (kindCat === 'refusal' || REFUSAL.test(raw)) return HINTS.refusal;
  if (kindCat === 'unfinished' || isUnfinished(raw)) {
    return cut(CRISIS.test(raw) || DISTRESS.test(raw) ? HINTS.unfinishedVent : HINTS.unfinished);
  }
  if ([...compact].length < 2 && !/^(?:草|典|乐|6)$/u.test(compact)) return '';
  if (LOW_INFO.test(raw)) return '';
  let cat = inferCategory(raw);
  if (!/\p{Script=Han}/u.test(compact) && cat === 'chat' && !CASUAL.test(raw)) return '';
  if (kindCat && !['chat', 'refusal', 'unfinished'].includes(kindCat) && cat !== 'crisis') {
    if (kindCat !== 'joke' || !(DISTRESS.test(raw) || CRISIS.test(raw))) {
      cat = kindCat;
      if (kindCat === 'help' && DISTRESS.test(raw)) cat = 'helpVent';
      if (kindCat === 'vent' && DISTRESS.test(raw) && HELP.test(raw)) cat = 'helpVent';
      if (CRISIS.test(raw)) cat = 'crisis';
    }
  }
  if (!SWITCH.test(raw) && previousMood(recent, raw, msgObj, String(userId ?? senderId ?? ''), now)) {
    if (cat === 'joke') return HINTS.afterDistressJoke;
    if (cat === 'chat') return HINTS.afterDistressChat;
    if (cat === 'vent') return cut(HINTS.contVent);
    if (cat === 'help' || cat === 'helpVent') return cut(HINTS.contHelp);
  }
  return cut(HINTS[cat] || HINTS.chat);
}
