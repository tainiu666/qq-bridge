// 媒体偏好纯函数：识别用户对画/歌/语音/表情包的好恶、长期禁止与单次点播。
// 所有函数无副作用，不读写外部状态；输入按 1000 字符截断。

const KIND_LIST = ['art', 'sing', 'voice', 'sticker'];

// 这些词含“画/图/歌”等字，但不是对媒体的指代，判断种类前先整体剔除。
const NON_MEDIA = /图书馆|动画片|动画|动漫|漫画|连环画|地图|意图|试图|蓝图|诗歌|颂歌/g;

const KIND_RE = {
  art: /立绘|插画|画作|画得|画的|画画|画风|画师|画了|画个|画一|画张|画出来|壁纸|照片|配图|美图|图片|图|画/,
  sing: /唱|歌声|歌曲|歌/,
  voice: /语音|声音|配音|嗓音/,
  sticker: /表情包|贴纸|表情|斗图/,
};

// 转述、假设、引号内的话不算用户本人的当下态度。
const REPORT = /别人|他(?:说|觉得|讲|认为)|她(?:说|觉得|讲|认为)|它说|听说|据说|据传|转述|有人说|据报道|跟我说|和我说|告诉我|(?:爸|妈|朋友|同学|老师|同事|老公|老婆|男友|女友|对象)说|听人说|(?:他|她|它|别人|有人|对方|人家)(?:让|叫|请|求|要)我|(?:让|叫)我(?:给|跟|对)(?:他|她|它|别人|对方)/;
const HYPOTHETICAL = /如果|假如|要是|假设|万一|倘若/;
const QUOTED = /["“”「」『』]/;

// 双重否定或对负面评价的否定：不是不喜欢、没说不好看、不觉得难听。
const NEGATED_NEG = /不是(?:很|太|那么)?不喜欢|不是(?:很|太|那么)?不想|没(?:有)?(?:很|太)?不喜欢|并没有(?:很|太)?不喜欢|不觉得.{0,8}(?:不好|难听|难看)|不是(?:说|觉得|认为|嫌).{0,6}(?:不好|难听|难看)|没(?:有)?(?:说|觉得|认为|嫌|讲).{0,10}(?:不好|难听|难看|不喜欢|别再|不要)|并不是.{0,8}(?:不好|难听|难看|不喜欢)/;
const NEGATED_REFUSAL = /没(?:有)?(?:说|让|叫|要求|提).{0,8}(?:别|不要|不准|不许|禁止|讨厌)|谁说|哪有|什么时候说|并没有/;
// 否定授权："我不是说以后可以发语音了""我没说以后可以发语音"，不解禁。
const NEGATED_ALLOW = /(?:没(?:有)?(?:说|讲|让|叫|表示|同意|允许)|不是(?:说|讲|让|叫|表示))[^，。！？；?!,;\n]{0,12}(?:可以|允许|恢复|解除|继续|能(?:发|唱|画|用|放|来|说))/;
// 否定点播："我没让你给我发一条语音""我没说可以发语音"，不算点播。
const NEGATED_REQUEST = /没(?:有)?(?:让|叫|说|要|想|同意|允许|提)[^，。！？；?!,;\n]{0,10}(?:发|唱|画|用|放|来|整|给|听|看)/;
// 索要文字稿/文本而非媒体本体。
const TRANSCRIPT = /文字稿|文字版|逐字稿|文本|字幕|转写/;

const BAD = /不喜欢|不太喜欢|不爱(?:听|看|发|收到)?|讨厌|烦(?:死|人|透)?|受不了|难听|难看|不好听|不好看|不太好|不好|别(?:再)?(?:发|唱|画|用|放|来|给我)|不想(?:再)?(?:听|看|要|收到)|不要(?:再)?(?:发|唱|画|用|放|来|给我)|少(?:发|画|唱|来)|太多|太频繁|太过了|够了/;
const GOOD = /喜欢|爱听|爱看|真好|好听|好看|多发|多画|多唱|很棒|太棒|不错|好可爱|可爱|好棒|挺好|赞|棒|厉害|绝了/;

// 明确拒绝：别/不要/… + 发/唱/画/… ，或讨厌/不喜欢/不想听/…
const REFUSE_VERB = /(?:别|不要|不用|不准|不许|不能|禁止|甭)(?:再|老是|总是|一直|动不动|一天到晚)?(?:给我|跟我|对我)?(?:发|唱|画|用|放|来|说|整|弄|提|要)/;
const REFUSE_KIND = /(?:别|不要|不用|不准|不许|禁止)(?:再)?(?:语音|表情包|贴纸|表情|图|画|歌|唱)/;
const REFUSE_NAKED = /讨厌|不喜欢|不太喜欢|不爱(?:听|看)|受不了|烦(?:死|人)?|够了|不想(?:再)?(?:听|看|收到|要)|禁止/;
const REFUSE_EXTRA = /不再(?:再)?(?:给我)?(?:发|唱|画|用|放|来|说|听|看)|再也不(?:发|唱|画|用|来|说|听|看)/;
const isRefusal = (part) => REFUSE_VERB.test(part) || REFUSE_KIND.test(part) || REFUSE_NAKED.test(part) || REFUSE_EXTRA.test(part);

// 明确长期重新允许：必须同时带长期时间词与允许词，单次点播/好评不解除。
const LONG_TERM = /以后|今后|之后|往后|从今|从今天|从现在起|长期|永远|一直|将来/;
const ALLOW = /可以|允许|恢复|解除|不用(?:再)?禁|不要(?:再)?禁|别禁|别再禁|又能|又可以|继续|开放|放开|能(?:发|唱|画|用|来|说)/;

// 单次点播：动词+量词/种类，或想听/想看 + 种类。
const REQUEST_RE = {
  art: [
    /(?:画|发|来|整|放|给)(?:一?[个张幅副份]|个|张|幅|副|份|点|一下)?(?:给我|跟我|对我)?(?:画|图|立绘|插画|壁纸|照片)/,
    /(?:给我|帮我|替我)画(?:一?[张幅副])/,
    /(?:想看你|想看|要看你|想要|要)(?:的)?(?:画|图|立绘|插画|壁纸|照片)/,
  ],
  sing: [
    /(?:唱|来|整|放|哼|吼|点)(?:一?[个首句段]|个|首|句|段|点|一下)?(?:给我|跟我|对我)?(?:歌|唱|歌声|歌曲)/,
    /(?:给我|帮我|替我|来|唱|哼)(?:一?[个首])/,
    /(?:想听你|想听|听听|听你|我要听|要听)(?:的)?(?:唱|歌|歌声|歌曲|你唱)/,
  ],
  voice: [
    /(?:发|来|整|放|录|说|讲|回)(?:一?[个句条段点]|个|句|条|段|点|一下)?(?:给我|跟我|对我)?(?:语音|配音|声音)/,
    /(?:语音|配音|声音)(?:来|发|给|整|录)(?:一?[个句条段])?/,
    /(?:想听你|想听|听听|听你|我要听|要听)(?:的)?(?:语音|声音|配音)/,
  ],
  sticker: [
    /(?:发|来|整|放|甩|丢|斗)(?:一?[个张套组]|个|张|套|组|点|一下)?(?:给我|跟我|对我)?(?:表情包|贴纸|表情|斗图)/,
    /(?:表情包|贴纸|表情)(?:来|发|整|甩|丢)(?:一?[个张套组])?/,
    /(?:想看你|想看|要)(?:的)?(?:表情包|贴纸|表情)/,
  ],
};
const SOFT = /给我|帮我|求你|请|能不能|可不可以|能(?:发|唱|画|来|放|说|哼|整)|吗|呗|吧|[？?]|(?:发|唱|画|来|整|放|说|哼|吼|录)(?:一?[个首张句条段点])/;
// 承接式点播：机器人刚问“要看吗/发出来吗”后，对方回“发出来/发吧/唱一个”这类短答，
// 不重复说媒体名词也要算单次点播（否则带媒体限制的人会一直点不动）。
const FOLLOW_UP = {
  art: /^(?:那|你|就|快|赶紧)?(?:发出来|发过来|发一下|发吧|发来看看|发我|拿出来)(?:吧|呗|啊|呀|嘛|！|!)?$/,
  sing: /^(?:那|你|就|快)?(?:唱吧|唱一个|唱一首|来一个|来一首|来一句)(?:吧|呗|啊|呀|嘛|！|!)?$/,
  voice: /^(?:那|你|就|快)?(?:发吧|发出来|发一个|发一条|来一条|来一个|来一句)(?:吧|呗|啊|呀|嘛|！|!)?$/,
  sticker: /^(?:那|你|就|快)?(?:发吧|发出来|发一个|发一张|发一套|来一张|来一套)(?:吧|呗|啊|呀|嘛|！|!)?$/,
};
const PAST = /上次|之前|刚才|以前|昨天|前天|那次|已经|曾经|发过了|唱过了|画过了|说过了|听到过|看过/;
const NOT_REQUEST = /你在(?:唱|画|发|听|看)|正在(?:唱|画|发)|会不会|是不是在|有没有(?:发|唱)|(?:能不能|可不可以|能|会)(?:发|唱|画|用|放|来|说|哼|整)(?:语音|声音|歌|图|画|表情包|表情|斗图)?(?:吗|么)/;

const splitClauses = (text) => String(text ?? '').slice(0, 1000).split(/[，。！？；?!,;\n]+/);

const kindsIn = (part) => {
  const cleaned = part.replace(NON_MEDIA, '');
  return KIND_LIST.filter((kind) => KIND_RE[kind].test(cleaned));
};

export function mediaFeedback(text) {
  const out = [];
  for (const raw of splitClauses(text)) {
    const part = raw.trim();
    if (!part) continue;
    if (REPORT.test(part) || HYPOTHETICAL.test(part) || QUOTED.test(part)) continue;
    if (NEGATED_NEG.test(part) || NEGATED_REFUSAL.test(part) || NEGATED_ALLOW.test(part) || NEGATED_REQUEST.test(part)) continue;
    const bad = BAD.test(part);
    const good = GOOD.test(part);
    if (!bad && !good) continue;
    for (const kind of kindsIn(part)) {
      const id = kind + (bad ? '_dislike' : '_like');
      if (!out.some((m) => m.id === id)) out.push({ id, w: 1 });
    }
  }
  return out;
}

export function mediaLimits(prev, text) {
  const out = {};
  if (prev && typeof prev === 'object') for (const kind of KIND_LIST) if (prev[kind]) out[kind] = true;
  for (const raw of splitClauses(text)) {
    const part = raw.trim();
    if (!part) continue;
    if (REPORT.test(part) || HYPOTHETICAL.test(part) || QUOTED.test(part)) continue;
    if (NEGATED_NEG.test(part) || NEGATED_REFUSAL.test(part) || NEGATED_ALLOW.test(part) || NEGATED_REQUEST.test(part)) continue;
    const kinds = kindsIn(part);
    if (!kinds.length) continue;
    if (isRefusal(part)) {
      for (const kind of kinds) out[kind] = true;
      continue;
    }
    if (LONG_TERM.test(part) && ALLOW.test(part)) {
      for (const kind of kinds) delete out[kind];
    }
  }
  return out;
}

export function mediaRequest(text, kind) {
  if (!KIND_LIST.includes(kind)) return false;
  for (const raw of splitClauses(text)) {
    const part = raw.trim();
    if (!part) continue;
    if (REPORT.test(part) || HYPOTHETICAL.test(part) || QUOTED.test(part)) continue;
    if (NEGATED_NEG.test(part) || NEGATED_REFUSAL.test(part) || NEGATED_ALLOW.test(part) || NEGATED_REQUEST.test(part)) continue;
    if (/不是(?:要|让|叫|说|想)/.test(part)) continue;
    if (TRANSCRIPT.test(part)) continue;
    if (PAST.test(part) || /了吗|了没|过没|了$/.test(part) || NOT_REQUEST.test(part)) continue;
    if (isRefusal(part)) continue;
    if (LONG_TERM.test(part) && ALLOW.test(part)) continue;
    const cleaned = part.replace(NON_MEDIA, '');
    const followPart = cleaned.replace(/^(?:@(?:\d+|\{\{[^}]+\}\})[\s,，:：]*)+/, '');
    if (FOLLOW_UP[kind]?.test(followPart)) return true;
    if (!KIND_RE[kind].test(cleaned)) continue;
    if (!REQUEST_RE[kind].some((re) => re.test(part))) continue;
    if (GOOD.test(part) && !SOFT.test(part)) continue;
    return true;
  }
  return false;
}
