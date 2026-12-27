// 聊天事实分类策略（纯函数、零依赖）：只读文本，不改存储；渲染层据此过滤/降权，原文始终保留。
//   · memoryPolicy({ text, now, expiresAt, recent }) -> { kind, expiresAt }
//   · supersededBy(oldText, newText) -> boolean
// now / expiresAt 均为毫秒时间戳；recent 是 recentMessages 数组，为兼容调用方保留，规则不依赖它。

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** 即时/时段性措辞 → 相对 now 的默认存活时长。 */
const TEMP_CUES = [
  [/(?:一会儿|等会|等会儿|等下|待会|稍后|过会儿|过会|马上)/, HOUR],
  [/(?:今天|今晚|今早|今儿|明天|明早|明晚|这次|这回)/, DAY],
  [/(?:暂时|临时|暂且)/, 2 * HOUR],
  [/(?:这几天|这两天|最近|这阵子|这周|本周|这个月)/, 3 * DAY]
];

const RECURRING_RE = /每(?:天|日|周|月|年|晚|早|次|回|个)|经常|常常|总是|一直|平时|通常|一般|向来|从来|素来|日常/;
const PREF_RE = /喜欢|偏爱|偏好|讨厌|厌恶|受不了|忌口|过敏|习惯|爱吃|爱喝|爱玩|爱看|爱听|最爱|(?:不太|不怎么|从来不?|从不|不再|不)(?:吃|喝|碰|抽|熬夜)/;
const FACT_RE = /我叫|我名字|我姓|我住在|我家住|我来自|我老家|我在.{0,12}(?:工作|上班|上学|读书|念书|做|干)|我是.{0,10}(?:老师|学生|医生|护士|工程师|程序员|设计师|老板|员工|经理|律师|司机|厨师|客服|运营|产品|销售|妈妈|爸爸|儿子|女儿|哥哥|姐姐|弟弟|妹妹|男的|女的|男生|女生)|我养了|我有一只|我家有|我生日|我的生日|我今年.{0,3}岁|我结婚了|我毕业|我有(?:了)?(?:孩子|对象|女朋友|男朋友|老公|老婆)/;
const JOKE_RE = /开玩笑|逗你(?:玩|的)?|闹着玩|说着玩|随口(?:说|讲|说说)|别当真|不是真的|骗你的|假的吧|玩梗|整活|整个活|哈哈哈|hhh|2333?|笑死|狗头|doge|滑稽|绷不住|\bjk\b/i;
const NOT_JOKE_RE = /(?:不是|没|别|并非)(?:在)?(?:开玩笑|逗你玩?|说着玩|闹着玩|开玩笑的)/g;
const QUESTION_RE = /[?？]\s*$|吗\s*[。.!！~～]*$/;
const NUM = { 半: 0.5, 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
const UNIT = { 分钟: 60e3, 分: 60e3, 小时: HOUR, 钟头: HOUR, 天: DAY, 日: DAY, 周: 7 * DAY, 星期: 7 * DAY };

function durationMs(text) {
  const m = text.match(/(\d+(?:\.\d+)?|半|[一二两三四五六七八九十])\s*(?:个)?\s*(分钟|小时|钟头|天|日|周|星期)/);
  if (!m) return null;
  const n = m[1] === '半' ? 0.5 : (NUM[m[1]] ?? Number(m[1]));
  return Number.isFinite(n) && n > 0 && UNIT[m[2]] ? Math.round(n * UNIT[m[2]]) : null;
}

export function memoryPolicy({ text, now = Date.now(), expiresAt, recent } = {}) {
  void recent;
  const raw = String(text ?? '').trim();
  const base = Number.isFinite(now) ? now : Date.now();
  if (!raw) return { kind: 'unknown', expiresAt: null };
  // “爱开玩笑”描述的是长期性格，不代表本条记忆本身是玩笑。
  const statement = raw.replace(NOT_JOKE_RE, '');
  const literal = statement.replace(/(?:喜欢|爱|常常|经常|善于|擅长)(?:开玩笑|玩梗|整活)/gu, '');
  if (JOKE_RE.test(literal)) return { kind: 'joke', expiresAt: null };
  if (Number.isFinite(expiresAt) && expiresAt > 0) return { kind: 'temporary', expiresAt };
  if (QUESTION_RE.test(raw)) return { kind: 'unknown', expiresAt: null };
  for (const [re, ttl] of TEMP_CUES) if (re.test(raw)) return { kind: 'temporary', expiresAt: base + ttl };
  if (RECURRING_RE.test(raw) || literal !== statement) return { kind: 'preference', expiresAt: null };
  const dur = durationMs(raw);
  if (dur) return { kind: 'temporary', expiresAt: base + dur };
  if (PREF_RE.test(raw)) return { kind: 'preference', expiresAt: null };
  if (FACT_RE.test(raw)) return { kind: 'fact', expiresAt: null };
  return { kind: 'unknown', expiresAt: null };
}

const SUBJ_LEAD_RE = /^(?:其实|但是|不过|而且|然后|所以|对了|话说|反正|总之)[，,\s]*/;
const MULTI_SUBJ_RE = /我们|咱们|咱|大家|你们|他们|她们|人们|所有人|有人|别人/;
const SELF_OTHER_RE = /^我(?:和|跟|与|、)|我(?:的)?(?:朋友|妈|爸|哥|姐|弟|妹|对象|同事|同学|老婆|老公|儿子|女儿|家)/;
const LEAD_NAME_RE = /^([\u4e00-\u9fa5]{2,4}?)(?=现在|其实|已经|最近|也|都|很|最|特别|比较|喜欢|爱|讨厌|不吃|不喝|不|没|吃|喝|住在|搬到|搬家|来自|叫|是|养了|有)/;
const ATTR_RE = /(叫做?|名字|姓|住在?|搬到|搬家到|来自|老家|喜欢|偏爱|讨厌|厌恶|受不了|爱|吃|喝|玩|看|听|去|养了|有|是(?![说的真因为不]))/;
const ATTR_KEYS = { 叫: 'name', 叫做: 'name', 名字: 'name', 姓: 'name', 住: 'home', 住在: 'home', 搬到: 'home', 搬家到: 'home', 来自: 'home', 老家: 'home', 喜欢: 'like', 偏爱: 'like', 爱: 'like', 讨厌: 'like', 厌恶: 'like', 受不了: 'like', 吃: 'eat', 喝: 'drink', 玩: 'play', 看: 'watch', 听: 'listen', 去: 'go', 养了: 'pet', 有: 'have', 是: 'is' };
const SINGLE_VALUED = new Set(['name', 'home', 'is']);
const HYPOTHETICAL_RE = /如果|假如|要是|假设|万一|听说|据说|可能|也许|大概|好像/;
const NEG_PREFIX_RE = /(?:不|没|未|别|无)[\u4e00-\u9fa5]{0,2}$/;

function stripSubject(text) {
  const t = String(text ?? '').trim().replace(SUBJ_LEAD_RE, '');
  if (MULTI_SUBJ_RE.test(t)) return { subject: null, rest: t };
  if (/^我(?!们)/.test(t)) {
    if (SELF_OTHER_RE.test(t)) return { subject: null, rest: t };
    return { subject: '我', rest: t };
  }
  const m = t.match(LEAD_NAME_RE);
  return m ? { subject: m[1], rest: t } : { subject: null, rest: t };
}

function attributeOf(text) {
  const m = text.match(ATTR_RE);
  if (!m) return null;
  const keyword = m[1];
  const key = ATTR_KEYS[keyword];
  if (!key) return null;
  const prefix = text.slice(0, m.index);
  const negative = /^(?:讨厌|厌恶|受不了)$/.test(keyword) || NEG_PREFIX_RE.test(prefix);
  let target = text.slice(m.index + keyword.length).replace(/[^\p{L}\p{N}]/gu, '');
  target = target.replace(/(?:了|啦|呀|啊|哦|哈|嘛|呢|吧|的|喔|咯|喽|而已)+$/g, '');
  if (key === 'like') target = target.replace(/^(?:吃|喝|玩|看|听|去)/, '');
  return target ? { key, negative, target } : null;
}

/** 新消息是否明确纠错/替换旧记忆：同主体、同属性、极性反转且对象一致，或单值属性改值；其余一律保守返回 false。 */
export function supersededBy(oldText, newText) {
  const a = String(oldText ?? '').trim();
  const b = String(newText ?? '').trim();
  if (!a || !b || a === b) return false;
  if (memoryPolicy({ text: b }).kind === 'joke') return false;
  if (QUESTION_RE.test(b) || HYPOTHETICAL_RE.test(b)) return false;
  const sa = stripSubject(a), sb = stripSubject(b);
  if (!sa.subject || sa.subject !== sb.subject) return false;
  const aa = attributeOf(sa.rest), ab = attributeOf(sb.rest);
  if (!aa || !ab || aa.key !== ab.key) return false;
  if (SINGLE_VALUED.has(aa.key)) return true;
  if (aa.negative === ab.negative) return false;
  return aa.target === ab.target;
}
