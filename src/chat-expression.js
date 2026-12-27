// 生成群聊表达提示：只给说话策略，不携带、不引述用户原话。
const MAX = 125;
const DIRECT_RE = /[?？]|怎么|为什么|为啥|如何|什么|哪(?:个|里|些|儿)?|谁|几(?:个|时|点)?|多少|是否|能否|可否|可以吗|行吗|好不好|请(?:问|帮|告诉|解释|说明|分析|对比|推荐|写|做|查|教|给|看|评)|帮(?:我|忙)?|麻烦|告诉|解释|说明|分析|对比|推荐|写(?:一|个|段)|做(?:一|个|下)|查(?:一|下|查)?|教(?:我|一下)?|有没有|是不是|吗/;
const EN_DIRECT_RE = /\b(?:how|why|what|when|where|who|which|can you|could you|would you|please|help)\b/i;
const COMPLEX_RE = /为什么|怎么|如何|分析|对比|区别|步骤|方案|原理|原因|详细|具体|举例|代码|实现|优化|设计|计算|推导|解释|判断|评估|总结|梳理|规划|流程|条件|影响|利弊|优缺点|脚本|算法|架构|报错|故障|排查|修复|兼容|性能|部署|配置/;
const JOKE_RE = /哈哈|笑死|绷不住|乐了|开个玩笑|玩梗|什么梗|😂|🤣|😆|狗头|doge/i;
const CLOSING_RE = /先这样|到这|睡了|晚安|拜拜|再见|走了|下了|撤了|回头聊|改天聊|先忙|收工|溜了/;
const FILLER_RE = /^(?:嗯+|哦+|噢+|啊+|好+|行+|收到|ok|1|哈+|6+)[。！!~～\s]*$/i;

function textOf(value) {
  if (typeof value === 'string') return value.trim();
  if (!value || typeof value !== 'object') return '';
  return String(value.plain ?? value.text ?? value.tail ?? '').trim();
}
function isSelf(m) { return !!m && (m.isSelf === true || (m.isSelf == null && !m.userId && m.sender === '我') || m.role === 'assistant' || m.author === 'self' || m.fromSelf === true); }
function shortHash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}
function openingOf(text) {
  return Array.from(String(text).trim()).slice(0, 2).join('');
}
function hasCloseSignal(m) {
  if (!m || typeof m !== 'object') return false;
  if (m.isOwner === true || m.isClose === true || m.isFamiliar === true || m.isAcquaintance === true || m.isFriend === true || m.familiar === true || m.intimate === true || (typeof m.ownerLabel === 'string' && m.ownerLabel.trim())) return true;
  const rel = `${m.relation ?? ''} ${m.relationship ?? ''} ${m.familiarity ?? ''} ${m.relationSignal ?? ''}`;
  return /熟人|自己人|亲近|朋友|老友|亲密|owner|friend|close|familiar|intimate/i.test(rel);
}
function readMode(kindText, text, msg) {
  const meta = `${kindText} ${msg.mode ?? ''} ${msg.intent ?? ''} ${msg.kind ?? ''}`;
  if (DIRECT_RE.test(text) || EN_DIRECT_RE.test(text)) return { mode: 'direct', direct: true };
  if (/收尾|结束|告别|close|closing|wrap|bye|goodbye|farewell|end/i.test(meta) || (text.length <= 16 && CLOSING_RE.test(text))) return { mode: 'closing', direct: false };
  if (/沉默|不回|潜水|安静|silent|silence|quiet|skip|ignore|wait/i.test(meta)) return { mode: 'silent', direct: false };
  if (/接梗|玩梗|梗|玩笑|调侃|joke|meme|banter|playful|funny|humor/i.test(meta) || JOKE_RE.test(text) || msg.kind === 'sticker' || msg.kind === 'face') return { mode: 'joke', direct: false };
  if (!text || FILLER_RE.test(text)) return { mode: 'silent', direct: false };
  return { mode: 'normal', direct: false };
}

export function expressionHint(input = {}) {
  const { recent = [], message = null, kind = '', now = 0 } = input && typeof input === 'object' ? input : {};
  const list = Array.isArray(recent) ? recent.filter((m) => m && typeof m === 'object') : [];
  const msg = typeof message === 'string' ? { text: message } : (message && typeof message === 'object' ? message : {});
  const text = textOf(msg);
  const kindText = typeof kind === 'string' ? kind : (kind && typeof kind === 'object' ? [kind.type, kind.name, kind.reason, kind.mode].filter(Boolean).join(' ') : '');
  const mode = readMode(kindText, text, msg);
  const complex = mode.direct && (text.length >= 32 || (text.match(/[?？]/g) || []).length >= 2 || COMPLEX_RE.test(text) || msg.hasForward === true);
  const closeSignal = hasCloseSignal(msg) || /owner|主人|熟人|自己人|亲近|朋友|老友|亲密|friend|close|familiar|intimate/i.test(kindText);
  const ownTexts = list.filter(isSelf).map(textOf).filter(Boolean);
  const openers = ownTexts.slice(-3).map(openingOf).filter(Boolean);
  const repeatedOpening = openers.length >= 2 && new Set(openers).size < openers.length;
  let run = 0;
  let maxRun = 0;
  for (const m of list.slice(-6)) {
    if (isSelf(m)) { run += 1; maxRun = Math.max(maxRun, run); } else run = 0;
  }
  const burst = maxRun >= 2;
  const total = list.length;
  const bucket = total <= 3 ? 'short' : total <= 10 ? 'medium' : total <= 25 ? 'long' : 'veryLong';
  const t = typeof now === 'number' && Number.isFinite(now) ? Math.trunc(now) : 0;
  const seed = shortHash([total, ownTexts.length, mode.mode, complex ? 'c' : 's', closeSignal ? 'r' : 'n', repeatedOpening ? 'o' : 'b', burst ? 'f' : 'q', t].join('|'));
  const pick = (items, salt) => items[shortHash(`${seed}|${salt}`) % items.length];
  const core = mode.direct
    ? (complex
        ? pick(['直接回答，先给结论，再分2-3点讲清关键', '正面回应，先给答案，再挑2-3个重点说透', '问什么答什么，直接回答，再分点补关键'], 'dc')
        : pick(['直接回答，先给结论，一两句说清', '别绕，正面回答，短句给结果', '问什么答什么，直接回答，落到点上'], 'ds'))
    : mode.mode === 'closing'
      ? pick(['收个尾，顺着话说一句就停，别开新话题', '到收尾了，简短回应，别拖着续聊', '这句当收尾，轻轻接住，别再抛新话头'], 'close')
      : mode.mode === 'silent'
        ? pick(['这句不用硬接，安静也行，没点名就别抢话', '可以只读不回，不必硬找话接', '不是叫你就先沉默，真有想说的再开口'], 'silent')
        : mode.mode === 'joke'
          ? pick(['接梗要短，顺着笑点回一句，别解释梗', '可以接梗，别科普笑点，也别硬抛新梗', '顺着玩笑接一句，接得住就接，别硬捧'], 'joke')
          : pick(['顺着最近的话头接，别把旧话当新话', '接住对方话里的细节，短句自然回', '听清最后一句再开口，能一句说完就别铺开'], 'normal');
  const lengthLine = mode.direct
    ? (complex
        ? { short: '对话刚起也把问题答全', medium: '对话不长，但关键点别漏', long: '记录多，只答眼前问题，别翻旧账', veryLong: '记录很长，只认当前问题，别被旧话带偏' }[bucket]
        : { short: '对话刚起，按问题本身答就行', medium: '对话不长，紧扣问题别绕远', long: '记录多，只答眼前这句，别翻旧账', veryLong: '记录很长，只认当前问题就行' }[bucket])
    : { short: pick(['对话刚起，一两句收住', '刚起头，短一点，别铺开'], 'ls'), medium: pick(['对话不长，别铺开，一两句接住', '几轮而已，挑最近一句接'], 'lm'), long: pick(['记录多，只看最近几轮，别翻旧账', '聊得久了，先接最近一句'], 'll'), veryLong: pick(['记录很长，只认最近半段，别把旧话当新话', '线很长，抓最近两三条就够'], 'lv') }[bucket];
  const closeLine = closeSignal ? pick(['熟人局，别客套，语气自然点', '自己人，直接说，不用端着', '关系明确，语气放近，少官方腔'], 'rel') : '';
  let patternLine = '';
  if (repeatedOpening && burst) {
    patternLine = mode.direct
      ? (complex ? '刚连发且起手重复，换个开头，一条答全' : '刚连发且起手重复，换个开头，别啰嗦')
      : '刚连发且起手重复，换个开头，这轮少说';
  } else if (burst) {
    patternLine = mode.direct
      ? (complex ? '刚连发过，别重复，直接答完整' : '刚连发过，这次答清就行')
      : '刚连发过，收着点，这轮别续场';
  } else if (repeatedOpening) {
    patternLine = pick(['前几次起手太像，换个开头', '上次开头重复了，这次换种起手', '别再用同一个开头，换个说法进'], 'open');
  }
  const flavor = pick(['别用客服腔', '少用套话', '别自己总结刚说的话', '像平时聊天那样说', '别堆感叹号', '短句自然点'], 'fl');
  const parts = [core, lengthLine, closeLine, patternLine, seed % 3 === 0 ? '' : flavor].filter(Boolean);
  let out = `${parts.join('；')}。`;
  while (out.length > MAX && parts.length > 1) {
    parts.pop();
    out = `${parts.join('；')}。`;
  }
  if (out.length > MAX) out = `${out.slice(0, MAX - 1)}。`;
  return out;
}
