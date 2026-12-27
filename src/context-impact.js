// 群消息对已有任务的影响：只放松确认、纯语气和不改义闲聊。
import { groupCorrection, relevantGroupUpdate } from './group-context.js';

const PUNCT = /[\s\p{P}\p{S}]+/gu;
const PARTICLE = '(?:了|吧|啦|啊|呀|哈|哟|嘛|谢谢|多谢|好吗|行吗|真的)';
const CANCEL_ATOM = '(?:算了|取消(?:任务|掉|了|吧)?|停(?:止|下|一下|了|吧)?|暂停(?:一下|了|吧)?|拒绝|不同意|否决|不行|不可以|不要(?:了)?|不用(?:了)?|不需要(?:了)?|不必(?:了)?|不做了|不干了|不画了|不写了|不弄了|不发了|不继续了|不改(?:了|吧)?|(?:不要|不用|不需要|不必|别)(?:再)?(?:说|发|画|做|弄|写|传|回|生成|继续|改)(?:了|吧)?|别(?:了|吧)?)';
const CANCEL = new RegExp(`^(?:(?:好(?:的|了|嘞|滴)?|行(?:的|了|吧)?|可以(?:的)?|嗯|收到(?:了)?|知道(?:了)?|明白(?:了)?|没问题|okay|ok|那就|还是|这个|那个|这样|那样|那|我){0,3}${CANCEL_ATOM}(?:${PARTICLE}){0,3}(?:${CANCEL_ATOM}(?:${PARTICLE}){0,3})?)$`, 'u');
const CANCEL_REFUSED = /^(?:不|别|不要|不用|不需要|不能|不可以|不得|禁止)(?:可以|用|要|能|准|许)?(?:取消|算了|停止|停|暂停|拒绝)/u;
const FEEDBACK = /^(?:这只|这个|那只|那个|这张|那张|图|画|猫猫|猫|狗狗|狗|它|你|真|好|挺|太|很|非常|有点|也太|确实|画得|画的|看着|看起来|小){0,6}(?:可爱|好看|漂亮|不错|棒|厉害|优秀|酷|萌|美|清晰|牛|强|离谱|搞笑|好)(?:了|的|啊|呀|哦|啦|吧|呢|吗|哈)*$/u;
const ACKS = [
  '笑死我了', '乐死我了', '今天天气不错', '天气不错', '今天好热', '今天好冷', '笑死了',
  '笑死', '好家伙', '没问题', '知道了', '明白了', '收到啦', '收到', '辛苦了', '有道理',
  '我的天', '好久不见', '早上好', '上午好', '中午好', '下午好', '晚上好', '大家好',
  '吃饭了吗', '吃饭没', '吃了吗', '吃了没', '在不在', '在吗', '早安', '晚安', '午安',
  '可以的', '好的', '好滴', '好嘞', '好吧', '谢谢', '多谢', '厉害', '牛逼', '不错',
  '确实如此', '确实', '真的', '离谱', '卧槽', '我靠', '天哪', '你好', 'hello', 'okay', 'ok', '是的', '对的',
  '谢谢老板', '谢谢大家', '太好笑了', '好笑', '搞笑',
  '可以', '明白', '了解', '知道', '懂了', '行了', '行吧', '同意', '没错', '感谢', '辛苦',
  '太好了', '太棒了', '真棒', '真好看', '真可爱', '好看', '可爱', '漂亮', '优秀',
  '哈哈', '嘿嘿', '嘻嘻', '呵呵', '嗯嗯', '嗯呢', '么么哒', '下雨了', '好耶',
  '666', '牛', '绝了', '草', '艹', '我去', '早', '嗨', 'hi', '嗯', '哦', '噢', '喔',
  '啊', '哈', '嘿', '呵', '嘻', '好', '行', '对', '是', '6', '了', '啦', '呀', '吧', '呢', '嘛', '咯', '哇',
].sort((a, b) => b.length - a.length);

function normalized(text) {
  return String(text || '').toLowerCase()
    .replace(/(^|\s)@\S+(?=\s)/gu, ' ')
    .replace(PUNCT, '');
}

function onlyAck(text) {
  const s = normalized(text);
  if (!s) return false;
  let i = 0;
  while (i < s.length) {
    const token = ACKS.find((it) => s.startsWith(it, i));
    if (!token) return false;
    i += token.length;
  }
  return true;
}

export function contextImpact(target, m, previous) {
  if (!target || !m || m.isSelf || m.recalled) return 'ignore';
  const probe = m.replyToSeq == null && m.inReplyToSeq != null ? { ...m, replyToSeq: m.inReplyToSeq } : m;
  if (!relevantGroupUpdate(target, probe, previous)) return 'ignore';
  const text = probe.plain || probe.text || '';
  if (text.length > 64 || /[?？]/u.test(text)) return 'review';
  const clean = normalized(text);
  const same = !!target.userId && probe.userId === target.userId;
  if (same && probe.address !== 'other' && (probe.address === 'declined' || (!CANCEL_REFUSED.test(clean) && CANCEL.test(clean)))) return 'cancel';
  if (probe.hasMedia || probe.hasForward || probe.correction || groupCorrection(text)) return 'review';
  if (/\d/u.test(text) && clean !== '666') return 'review';
  return onlyAck(text) || FEEDBACK.test(clean) ? 'minor' : 'review';
}