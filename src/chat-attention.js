// 群聊注意力纯策略：判断普通唤醒下的消息该静默、按同人追问升级，还是照常处理。
// 只处理 anyMessage/probability/question/keyword/speaker 这类非定向原因；
// 点名、私聊、定时器等由唤醒层自行决定。拒绝永不升级，明确给别人/议论她的消息静默。
const ORDINARY = new Set(['anyMessage', 'probability', 'question', 'keyword', 'speaker']);
const KNOWN_SELF_NAMES = ['大肥鱼', '小鲸鱼'];
const FOLLOW_WINDOW_MS = 60_000;
const FOLLOW_MAX_LEN = 30;
const FOLLOW_REF_MAX_LEN = 48;

const DECLINE_RE = /(?:没(?:有)?问你|不是(?:在)?问你|没叫你|不用(?:你)?回(?:复)?|别插嘴|别回了|不要回(?:复)?|别说话|闭嘴|少管|不用你管)/u;
const NOISE_RE = /^(?:哈+|嘿+|嘻+|嗯+|哦+|啊+|好(?:的|吧|呀|哒)?|行|可以|收到|谢谢|多谢|ok(?:ay)?|6+|666|赞|强|牛|厉害|笑死(?:我了)?|确实|对)[！!？?。.~～\s]*$/iu;
const REQUEST_RE = new RegExp([
  '请你', '麻烦你', '麻烦(?:帮|给)', '帮(?:我|忙)', '请(?:帮|给|画|写|发|查)',
  '你(?:帮我|帮忙|来|去|给|画|写|发|查|看|说|讲|试试|能不能|可以)',
  '给我(?:画|写|发|查|来|做|生成|找|弄|看看)',
  '来[一几](?:张|个|段|幅)', '(?:画|写|发|查|搜|生成|推荐)[一几]?(?:张|个|段|幅|下|份)',
  '(?:查|搜|找)(?:一)?下', '能不能', '能否', '告诉我', '说说', '讲讲', '解释一下', '推荐一下',
].join('|'), 'u');
const FOLLOW_REF_RE = /(?:这个|那个|它|它们|继续|接着|然后|还有|换成|改成|加上|去掉|同上|一样|刚才|上面|前面)/u;
const FOLLOW_LEAD_RE = /^(?:那|这|它|然后|还有|继续|接着|再|又|所以|可是|但是|不过|为啥|为什么|怎么|咋|哪|多少|多钱|真的|确定|不行|可以|啥|什么|呢|吗)/u;
const THIRD_PARTY_RE = /^(?:你们|你俩|你们俩|大家|各位|楼上|楼下|他俩|他们|她们|几位|他|她|它)/u;
const THIRD_TARGET_RE = /(?:帮|给|替|叫|让|跟)\s*(?:他|她|它|他们|她们)(?!们?你)/u;
const AT_RE = /@([^\s@，,。！!？?：:]{1,24})/gu;

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

export function chatAttention({ recent, message, reason, now = Date.now() } = {}) {
  const list = Array.isArray(recent) ? recent.filter((m) => m && typeof m === 'object') : [];
  const base = String(reason ?? '').replace(/@seq\d+$/u, '').split(':')[0];
  if (reason != null && reason !== '' && !ORDINARY.has(base)) return 'normal';
  if (!message || message.isSelf || message.recalled) return 'quiet';
  const text = String(message.plain ?? message.text ?? '').trim();
  const address = message.address || null;
  const selfNames = new Set(KNOWN_SELF_NAMES);
  for (const m of list) {
    if (!m.isSelf) continue;
    for (const n of [m.sender, m.nickname]) if (n && String(n).trim() && String(n).trim() !== '我') selfNames.add(String(n).trim());
  }
  const names = [...selfNames];
  const namesAlt = names.map(escapeRe).join('|');
  const nameRe = new RegExp(namesAlt, 'u');
  const isSelfAt = (token) => names.some((n) => token.startsWith(n));
  const askNameRe = new RegExp(
    `(?:请|麻烦|叫|让|找|问)\\s*(?:${namesAlt})|(?:${namesAlt})\\s*[，,]?\\s*(?:你|帮|来|给|画|写|发|查|看|说|讲|生成|推荐|能不能|可以)`, 'u');
  // 拒绝永不升级。
  if (address === 'declined' || DECLINE_RE.test(text)) return 'quiet';
  // 明确冲她来：引用她、直接对她说话。
  if (message.quoteTargetIsSelf) return 'normal';
  if (message.replyToSeq != null) {
    const quoted = list.find((m) => String(m.seq ?? '') === String(message.replyToSeq));
    return quoted?.isSelf ? 'normal' : 'quiet';
  }
  if (address === 'self' || address === 'name') return 'normal';
  if (address === 'other') return 'quiet';
  // @ 别人，或句首把话头交给第三人。
  for (const mt of text.matchAll(AT_RE)) if (!isSelfAt(mt[1])) return 'quiet';
  if (THIRD_PARTY_RE.test(text)) return 'quiet';
  if (address === 'discussion') return askNameRe.test(text) ? 'normal' : 'quiet';
  // 第三人称谈论她且没有明确对她提要求。
  if (nameRe.test(text) && !/[你您]/u.test(text) && !askNameRe.test(text)) return 'quiet';
  if (/^(?:她|它)/u.test(text) && !/[你您]/u.test(text)) return 'quiet';
  // 明确叫别人做（且没对她说“你”）。
  if (THIRD_TARGET_RE.test(text) && !/[你您]/u.test(text)) return 'quiet';
  // 明确请求不过滤。
  if (REQUEST_RE.test(text)) return 'normal';
  if (NOISE_RE.test(text)) return 'quiet';
  // 刚参与对话的同人短追问/省略/指代：升级跟进；中间有人抢话则不升级。
  const curTime = Number(message.time ?? now);
  const curId = String(message.userId ?? '');
  const prior = list.filter((m) => {
    if (m === message) return false;
    if (message.messageId != null && m.messageId != null && String(m.messageId) === String(message.messageId)) return false;
    if (message.seq != null && String(m.seq ?? '') === String(message.seq) && String(m.userId ?? '') === curId) return false;
    const t = Number(m.time);
    return !Number.isFinite(t) || t <= curTime;
  });
  let prev = null;
  for (let i = prior.length - 1; i >= 0; i--) if (!prior[i].isSelf) { prev = prior[i]; break; }
  if (prev && curId && String(prev.userId ?? '') === curId && !prev.recalled
      && prev.address !== 'other' && prev.address !== 'discussion' && prev.address !== 'declined') {
    const prevTime = Number(prev.time);
    const inWindow = !Number.isFinite(prevTime) || (curTime - prevTime >= 0 && curTime - prevTime <= FOLLOW_WINDOW_MS);
    const prevText = String(prev.plain ?? prev.text ?? '');
    const prevAtOther = [...prevText.matchAll(AT_RE)].some((mt) => !isSelfAt(mt[1]));
    const len = [...text].length;
    const referential = FOLLOW_LEAD_RE.test(text) || FOLLOW_REF_RE.test(text);
    if (inWindow && !prevAtOther && len > 0 && (len <= FOLLOW_MAX_LEN || (referential && len <= FOLLOW_REF_MAX_LEN))) return 'followup';
  }
  return 'normal';
}
