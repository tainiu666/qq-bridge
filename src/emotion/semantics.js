// 夜煞 · 语义预处理（纯函数、无 IO、无状态）
//
// analyzeMeaning 为旧 appraise 提供一份净化文本：把否定、转述/引用、反讽、
// 日常词误判和友好玩笑处理掉，真实攻击和作品反馈原样保留。
// hint 只做白名单内的消歧：可以削弱误判、补充情绪，但永远不会凭空气增加攻击。

export const EMPATHY_TAGS = Object.freeze(['sad', 'tired', 'anxious', 'angry', 'lonely', 'happy', 'vent']);
const EMPATHY_SET = new Set(EMPATHY_TAGS);

export const HINT_INTENTS = Object.freeze([
  'attack', 'insult', 'abuse',
  'praise', 'compliment', 'praise_work', 'feedback', 'critique',
  'flirt', 'affection', 'hug',
  'joke', 'tease', 'teasing', 'kidding', 'playful',
  'sarcasm', 'sarcastic', 'irony', 'ironic',
  'negation', 'denial', 'reported', 'quote', 'quoted',
  'refusal', 'refuse', 'reject', 'rejection',
  'neutral', 'other', 'vent', 'sad', 'tired', 'anxious', 'angry', 'lonely', 'happy',
  'comfort', 'empathy', 'question', 'request', 'order', 'thanks', 'apology', 'greeting'
]);
const HINT_INTENT_SET = new Set(HINT_INTENTS);

// ---------------------------------------------------------------- 词表

const HARD_ATTACK_WORDS = [
  '傻逼', '傻比', '煞笔', '沙比', '智障', '弱智', '废物', '废柴', '白痴',
  '去死', '滚蛋', '滚开', '滚出去', '闭嘴', '恶心', '丑八怪', '下贱', '贱人',
  '骚货', '婊子', '垃圾', '臭鱼', '土狗', '有病', '神经病', '没用的东西',
  '你妈', '草泥马', 'cnm', 'nmsl',
  '彪子', '杂种', '蠢货', '蠢猪', '傻狗', '狗东西', '骚逼', '傻屌', '破鞋', '烂货', '贱货', '死全家',
  '脑残', '猪脑子'
];
const SOFT_ATTACK_WORDS = [
  '蠢', '笨', '丑', '傻', '讨厌', '没用', '烦死', '别吵', '走开', '别烦',
  '笨蛋', '傻子', '蠢蛋', '坏蛋', '小笨蛋', '狗腿子'
];
const PRAISE_WORDS = [
  '好可爱', '可爱死', '太可爱', '可爱', '好萌', '太萌', '萌死', '萌',
  '好乖', '真乖', '乖', '好看', '好漂亮', '真漂亮', '漂亮', '好美', '真美',
  '厉害', '太强', '好强', '牛逼', '牛啊', '太牛', '绝了', '靠谱', '贴心', '温柔',
  '聪明', '真棒', '好棒', '棒棒', '神了', '爱了', '喜欢你', '爱你', '羡慕',
  '厨力', '高质量', '有点东西', '可以啊', '不错'
];
const FLIRT_WORDS = [
  '亲亲', '亲一口', '亲一下', '抱抱', '抱一下', '抱一个', '抱紧', '贴贴',
  '抱抱你', '摸头', '摸摸头', '摸摸', '捏捏', '蹭蹭', '蹭', 'rua', '想你了', '想你',
  '馋你', '想操', '要你', '嫁给我', '娶你', '喜欢你', '爱你', '宝贝', '乖宝'
];
const WORK_CONTEXT_RE = /(?:画得|画的|画风|画图|画了|画作|作品|这张图|这个图|那张图|那张画|立绘|插画|插图|线稿|构图|上色|配音|唱得|唱的真|表情包|出图|调教|原画|草稿|建模|动画|手绘|成图|图里|图中|画面|画画|涂鸦|改图)/;
const WORK_NEG_RE = /(?:不好|不行|难看|好丑|很丑|太丑|真丑|差|烂|崩|拉胯|退步|不如|失望|敷衍|粗糙|糊|歪|垃圾|恶心|丑八怪|僵硬)/;
const WORK_POS_RE = /(?:好|棒|美|漂亮|可爱|厉害|绝|牛|不错|像|神|强|精致|到位)/;

const EMOTION_ANY_RE = /(?:好累|累了|累死|疲惫|好困|困死|犯困|难过|伤心|焦虑|紧张|害怕|担心|生气|气死|愤怒|火大|孤独|孤单|寂寞|开心|高兴|快乐|吐槽|倒苦水|倾诉|烦躁|烦死|难受|不舒服|崩溃|委屈|失落)/;

function escapeRe(s) {
  return String(s).replace(/[.*+?^$\{\}()|[\]\\]/g, '\\$&');
}
function uniq(list) {
  return Array.from(new Set(list));
}
function alt(words) {
  return uniq(words).sort((a, b) => b.length - a.length).map(escapeRe).join('|');
}

const ATTACK_SRC = alt([...HARD_ATTACK_WORDS, ...SOFT_ATTACK_WORDS]);
const ATTACK_RE = new RegExp(ATTACK_SRC);
const ATTACK_G = new RegExp(ATTACK_SRC, 'g');
const ATTACK_HARD_RE = new RegExp(alt(HARD_ATTACK_WORDS));
const PRAISE_SRC = alt(PRAISE_WORDS);
const PRAISE_RE = new RegExp(PRAISE_SRC);
const PRAISE_G = new RegExp(PRAISE_SRC, 'g');
const FLIRT_SRC = alt(FLIRT_WORDS);
const FLIRT_RE = new RegExp(FLIRT_SRC);
const FLIRT_G = new RegExp(FLIRT_SRC, 'g');
const NEG_TRIGGER_SRC = alt([...HARD_ATTACK_WORDS, ...SOFT_ATTACK_WORDS, ...PRAISE_WORDS, ...FLIRT_WORDS]);
const NEG_TRIGGER_RE = new RegExp(NEG_TRIGGER_SRC);
const NEG_TRIGGER_G = new RegExp(NEG_TRIGGER_SRC, 'g');

function hasAnyTrigger(s) {
  if (!s) return false;
  if (ATTACK_RE.test(s) || PRAISE_RE.test(s) || FLIRT_RE.test(s)) return true;
  if (EMOTION_ANY_RE.test(s)) return true;
  if (WORK_CONTEXT_RE.test(s) && (WORK_NEG_RE.test(s) || WORK_POS_RE.test(s))) return true;
  return false;
}

// ---------------------------------------------------------------- 分句

function splitSegments(text) {
  const out = [];
  const re = /([^，,。.！!？?；;~～\n\r]+)([，,。.！!？?；;~～\n\r]*)/g;
  let m;
  while ((m = re.exec(text))) {
    if (!m[0]) { re.lastIndex++; continue; }
    out.push({ body: m[1].trim(), sep: m[2] || '' });
  }
  return out;
}

// 句尾归属：「你好可爱，这是小明说的」是在转述别人的话，前面那截不能算在她头上。
const ATTRIBUTION_RE = /^(?:这|那|这个|那个|刚才那句|那句话)?(?:都|就)?(?:是)?(?!我|你|妳|咱|咱们|俺|谁|什么|啥|哪)(?:他|她|它|他们|她们|别人|有人|朋友|同事|同学|网友|群里|人家|大家|[\u4e00-\u9fff]{1,4})(?:刚才|刚刚|之前|以前)?(?:说|讲|告诉|发|写)的(?:话|呢|吧|呀|啊|哦)?$/;
function isAttribution(s) {
  return ATTRIBUTION_RE.test(s);
}

// 「他抱抱我」是第三人称动作，不是对着她撒娇；去掉，避免误加 hug/flirt 分。
const THIRD_AFFECTION_RE = /^(?!我|你|妳|咱|俺)(?:他|她|它|他们|她们|别人|有人|人家|某人|对方|[\u4e00-\u9fff]{1,4})(?:刚才|刚刚|之前|一直|都|还|又|要|想|在)?(?:抱抱|抱一下|抱一个|抱紧|亲亲|亲一口|亲一下|贴贴|摸摸头|摸摸|蹭蹭)我/;
function isThirdPartyAffection(s) {
  return !/^(?:请|快|来|可以|能不能|求|想让你|给|再|要不要|麻烦|能|多)/.test(s) && THIRD_AFFECTION_RE.test(s);
}

// ---------------------------------------------------------------- 拒绝 / 转述 / 引用

const REFUSAL_RE = /(?:^|[你请快])(?:别|不要|不许|不准|不用|少|甭)(?:再)?(?:这样|这么)?(?:给我|跟我|对我)?(?:抱|亲|摸|碰|撩|贴|蹭|搂|牵|靠|rua|叫我|喊我|说(?:喜欢|爱)我|抱抱|亲亲)/i;
const REFUSAL_RE2 = /(?:我|俺)?(?:不|没)(?:喜欢|爱|想要)(?:你|妳)/;
const REFUSAL_RE3 = /(?:离我远(?:一)?点|别靠近我|别碰我|别理我|别烦我|别吵我|别来烦我|少来烦我|走开|一边去|别管我|不要你管|我不想(?:要)?(?:抱|亲|被抱|被亲|理你)|不想理你)/;

function isRefusal(s) {
  return REFUSAL_RE.test(s) || REFUSAL_RE2.test(s) || REFUSAL_RE3.test(s);
}

function classifyReport(s) {
  if (!hasAnyTrigger(s)) return '';
  if (/(?:没|没有|没人|没有人|谁也没|并没有|不是|并非|并不是|不是在|没在|未曾|从未)(?:再)?(?:说|讲|骂|觉得|认为|指|是说你|说你|讲你)/.test(s)) return '否定转述';
  if (/(?:没|没有)(?:再)?(?:夸|表扬|赞|称赞|肯定)/.test(s)) return '否定转述';
  if (/(?:别|不要|不许|不准)(?:再)?(?:说|讲|骂|夸|叫我|喊我)/.test(s)) return '否定转述';
  if (/(?:转述|引用|引述|原话|听说|据说|传言|辟谣|据.{0,4}说)/.test(s)) return '转述/引用';
  if (/(?:朋友|同事|同学|别人|有人|大家|网友|群里|网上|评论区|他|她|它|他们|她们|人家|某人|对方).{0,6}(?:觉得|认为|感觉)/.test(s)) return '转述/引用';
  if (/^(?:说真的|讲真|讲真话|说实话|实话实说|老实说|老实讲|坦白说|坦白讲|直说|明说|简单说|总之|反正|说到底|说白了|说句实话|我跟你说|告诉你|我就直说|不客气地说|客观地说|公正地说|实话说|老实跟你讲)/.test(s)) return '';
  const m = s.match(/^(.{1,16}?)(?:们)?(?:都|也|还|一直|老|总是|刚才|刚刚|成天|天天)?(?:说|讲|评论|回复|写道|写着|表示|问我|夸|骂|觉得|认为|感觉)(?:过|了)?[:：]?\s*/);
  if (!m) return '';
  let subj = m[1];
  let prev;
  do {
    prev = subj;
    subj = subj.replace(/(?:都|也|还|一直|老|总是|刚才|刚刚|才|刚|成天|天天|就|又|再|们|总)$/, '');
  } while (subj !== prev);
  if (!subj) return '';
  if (/^(?:我|你|妳|咱|咱们|俺|俺们|本人|自己)(?:也|都|还|真|真的|真心|一直|总|总是|老|老是|很|特别|确实|其实|就是|实在|发自内心地?|打心底里?|由衷地?|终于|现在|还是|又|再|才|刚|刚才|刚刚|本来|原本|压根|根本|完全|不|没|没太|不太)*$/.test(subj)) return '';
  if (/^(?:就|才|又|也|都|还|真|不|没|别|在|正|要|想|会|能|可以|应该)$/.test(subj)) return '';
  return '转述/引用';
}

function hasQuotedTrigger(inner) {
  return ATTACK_RE.test(inner) || PRAISE_RE.test(inner) || FLIRT_RE.test(inner) || EMOTION_ANY_RE.test(inner);
}

function stripQuoted(clause) {
  let changed = false;
  const hasReportVerb = /(?:说|讲|骂|写|评论|回复|引用|原话|转述|听说|据说|问|喊|叫)/.test(clause);
  const text = clause.replace(/[“"「『]([^”"」』]{1,60})[”"」』]/g, (m, inner) => {
    if (hasQuotedTrigger(inner) || (hasReportVerb && /(?:不行|不好|难看|丑|差|烂|歪|糊)/.test(inner))) {
      changed = true;
      return '';
    }
    return m;
  });
  return { text, changed };
}

// ---------------------------------------------------------------- 日常词净化

function sanitizeDaily(s) {
  let t = s;

  // 不要我了 / 要我帮忙：日常句里的「要我」不是黄腔
  t = t.replace(/不要我们(?=了|啦|啊|呀|吗|嘛|！|!|。|$)/g, '别抛下我们');
  t = t.replace(/不要我(?=了|啦|啊|呀|吗|嘛|！|!|。|$)/g, '别抛下我');
  t = t.replace(/需要我/g, '让我');
  t = t.replace(/要我(?=(?:帮|去|来|做|看|改|查|写|给|处理|管|陪|回答|说|提醒|拿|买|送|干|弄|加|进|出|回|交|签|填|扫|洗|煮|吃|睡|怎么|咋|干嘛|做什么|如何))/g, '让我');

  // 要你帮忙 / 要你的命：不是调情
  t = t.replace(/要你管/g, '别管');
  t = t.replace(/要你(?=(?:帮|去|来|做|看|改|查|写|给|处理|陪|回答|说|提醒|拿|买|送|干|弄|知道|做事|帮忙))/g, '请你');
  t = t.replace(/要你(?:的)?(?:命|好看|钱|东西|资料|文件|地址|联系|微信|电话|回复|答案|结果|意见|建议)/g, (m) => '问你要' + m.slice(2));

  // 想你帮忙：不是想你
  t = t.replace(/想你(?=(?:帮|去|来|做|看|改|查|写|给|处理|管|陪|回答|说|提醒|拿|买|送|问|确认|试试))/g, '想请你');

  // 骑车 / 骑手
  t = t.replace(/骑(?:自行车|单车|电动车|摩托车|车|行|马|到|了|着|出去|一圈|会儿|去|在|楼|射)/g, '出门');
  t = t.replace(/骑手/g, '送货员');
  t = t.replace(/骑士/g, '勇士');
  if (!/(?:我|你|妳|身上|下面|床上|上来|操|做爱|干|夹|腿间)/.test(t)) t = t.replace(/骑/g, '乘');

  // 插书签 / 插队 / 插头 / 插画（作品分句不会进来）
  t = t.replace(/插(?:个|一张|一个|条|只)?(书签|队|花|头|座|一句|句话|话|嘴|播|入|进|上|兜|曲|秧|手|班|页|图)/g, (m, tail) => {
    if (tail === '书签') return '放书签';
    if (tail === '队') return '加塞';
    if (tail === '花') return '摆花';
    if (tail === '头') return '接头';
    if (tail === '座') return '电座';
    if (tail === '一句' || tail === '句话' || tail === '话') return '说一句';
    if (tail === '嘴') return '多嘴';
    if (tail === '播') return '播放';
    if (tail === '入' || tail === '进') return '放进';
    if (tail === '上') return '接上';
    if (tail === '兜') return '放兜';
    if (tail === '曲') return '片段';
    if (tail === '秧') return '种田';
    if (tail === '手') return '参与';
    if (tail === '班') return '加班';
    if (tail === '页') return '加页';
    if (tail === '图') return '配图';
    return '放';
  });
  if (!/(?:你|妳|我|她|他|下面|身体|里面|进去|穴|嘴|床上)/.test(t)) t = t.replace(/插/g, '放');

  // 腿疼 / 火腿 / 二郎腿
  t = t.replace(/(?:火|鸡|鸭|羊|牛|猪)腿/g, '肉');
  t = t.replace(/二郎腿/g, '翘脚');
  t = t.replace(/腿(?:都|也|好|很|太|有点|特别|快|已经)?(?:疼|痛|酸|麻|抽筋|受伤|肿|软|累|没劲|发软|不舒服|拉伤|骨折)/g, '脚疼');
  t = t.replace(/(?:跑|走|站|坐)(?:得|到|了)?腿(?:疼|酸|麻|累|软)?/g, '活动');

  // 胸：胸口/胸闷/胸针等日常词
  t = t.replace(/胸口/g, '心口');
  t = t.replace(/胸闷/g, '心口闷');
  t = t.replace(/胸痛/g, '心口痛');
  t = t.replace(/胸肌/g, '上身肌肉');
  t = t.replace(/胸围/g, '尺寸');
  t = t.replace(/胸片/g, '肺部片子');
  t = t.replace(/胸透/g, '肺部检查');
  t = t.replace(/胸针/g, '别针');
  t = t.replace(/胸牌/g, '工牌');
  t = t.replace(/胸花/g, '礼花');
  t = t.replace(/胸科/g, '呼吸科');

  // 剧情高潮
  t = t.replace(/(剧情|电影|比赛|情绪|气氛|活动|故事|小说|演出|游戏|项目|工作)的?高潮/g, '$1高峰');
  t = t.replace(/高潮(来了|到了|部分)/g, '高峰$1');

  // 脱鞋 / 脱外套
  t = t.replace(/脱(?:了|下|掉)(?=鞋|鞋子|外套|大衣|袜子|手套|帽子|口罩|雨衣|围巾)/g, '换下');

  // 夹紧书包
  t = t.replace(/夹紧(?=书包|文件夹|书本|文件|行李|袋子|尾巴)/g, '夹好');

  // 湿了 / 硬了：非身体语境
  t = t.replace(/淋湿了/g, '淋湿透');
  t = t.replace(/(衣服|裤子|鞋子|袜子|头发|全身|身上|地面|地板|被子|毛巾|手|脸)(都|全|已经|被)?湿了/g, '$1$2湿透');
  t = t.replace(/(饼干|石头|床|心|态度|嘴|骨头|面包|馒头|木头|铁|地面|地板|手机|脸皮|拳头|脖子|腰|肩膀|肌肉)硬了/g, '$1变硬');
  if (!/(?:我|你|她|他|下面|身体|内裤|裤裆|那里)(?:已经|都|全)?湿了/.test(t)) t = t.replace(/湿了/g, '湿透');
  if (!/(?:我|你|他|她)(?:已经|都)?硬了/.test(t)) t = t.replace(/硬了/g, '变硬');

  // 蹭网 / 蹭饭 / 蹭热度
  t = t.replace(/蹭(?:WiFi|wifi|网络?|饭|吃|车|空调|热度|流量|热点|课|经验|沙发)/gi, (m) => {
    const tail = m.slice(1);
    if (/^(?:WiFi|wifi|网|网络)$/i.test(tail)) return '用' + tail;
    if (tail === '饭' || tail === '吃') return '去吃饭';
    if (tail === '车') return '搭车';
    if (tail === '空调') return '吹空调';
    if (tail === '热度' || tail === '热点') return '跟' + tail;
    if (tail === '流量') return '借流量';
    if (tail === '课') return '听课';
    if (tail === '经验') return '积累经验';
    if (tail === '沙发') return '坐沙发';
    return '借用';
  });

  // 摸摸鱼 / 摸猫 / 抱抱枕 / rua猫
  t = t.replace(/摸摸鱼/g, '摸鱼');
  t = t.replace(/抱抱(?=枕)/g, '抱');
  t = t.replace(/摸摸(?=猫|狗|口袋|钱包|小动物|宠物)/g, '撸');
  t = t.replace(/rua(?=猫|狗|小动物|宠物)/gi, '撸');

  // 干你什么事 / 上你的课
  t = t.replace(/干你(?:什么事|屁事|啥事|什么|嘛|干嘛)/g, '与你无关');
  t = t.replace(/上你(?:的)?当/g, '中计');
  t = t.replace(/上你(?:的)?(?:课|班|学)/g, '去上课');
  t = t.replace(/上你(?:的)?车/g, '坐你的车');
  t = t.replace(/上你(?:的)?家/g, '去你家');
  t = t.replace(/上你(?:的)?楼/g, '去那楼');
  t = t.replace(/上你(?:的)?号/g, '登你号');

  // 穴位 / 骚操作 / 骚扰
  t = t.replace(/穴位|穴道/g, '按点');
  t = t.replace(/洞穴/g, '山洞');
  t = t.replace(/墓穴/g, '墓地');
  t = t.replace(/空穴来风/g, '传言');
  t = t.replace(/点穴/g, '点按');
  t = t.replace(/骚扰/g, '打扰');
  t = t.replace(/发牢骚/g, '抱怨');
  t = t.replace(/牢骚/g, '抱怨');
  t = t.replace(/骚操作/g, '操作');
  t = t.replace(/骚年/g, '少年');

  return t;
}

// ---------------------------------------------------------------- 否定 / 反讽 / 玩笑

function stripNegated(clause) {
  if (/不(?:觉得|认为).{0,16}(?:吗|嘛|么)[？?]?$/.test(clause)) return clause;
  let out = '';
  let last = 0;
  let changed = false;
  const re = new RegExp(NEG_TRIGGER_SRC, 'g');
  let m;
  while ((m = re.exec(clause))) {
    const idx = m.index;
    const before = clause.slice(0, idx);
    if (isNegatedBefore(before)) {
      out += clause.slice(last, idx);
      last = idx + m[0].length;
      changed = true;
    }
  }
  if (!changed) return clause;
  out += clause.slice(last);
  return out;
}

function isNegatedBefore(before) {
  if (!before) return false;
  if (/(?:不是不|不得不|不能不|没有不|并非不)(?:觉得|认为|是|说|算)?(?:你|妳|我)?(?:真|很|太|好|挺|有点)?$/.test(before)) return false;
  let s = before.replace(/^不过/, '');
  let prev;
  let n = 0;
  do {
    prev = s;
    s = s.replace(/(?:你|妳|我|他|她|它|咱|俺|这|那|也|都|真|很|太|好|挺|有点|一点|那么|这么|比较|特别|超|贼|蛮|实在|确实|简直|就是|算|是|的|个|说|讲|觉得|认为|感觉|夸|表扬|赞|想|要|愿意|打算|过|了|再|还|又|才|并|就|可|可是|但|但是|而且|所以|啊|呀|呢|吧|嘛|哦|嗯|种|样|些|点|下|一下|起来|出来|着|啦|咯|咧|呗)$/, '');
    n++;
  } while (s !== prev && s.length && n < 16);
  if (!s) return false;
  return /(?:不|没|没有|别|不要|不太|不怎么|并不|才不|一点也不|一点都不|没那么|不是|并非|绝非|绝不|毫不|根本不|完全不|未曾|从未|不曾|甭|不用|少|不许|不准|不能|不可以|莫)$/.test(s);
}

function cleanupResidue(s) {
  let out = String(s || '');
  let prev;
  let n = 0;
  do {
    prev = out;
    out = out.replace(/[，,。.！!？?；;~～\s]+$/, '').replace(/^[，,。.！!？?；;~～\s]+/, '');
    out = out.replace(/(?:啊|呀|呢|吧|嘛|哦|噢|啦|哈|咯|咧|呗|的|了|嘛|么)+$/, '');
    out = out.replace(/(?:我|你|妳|他|她|它|咱|俺)?(?:也|都|一点也|一点都|根本|才|并|完全|绝不|毫不)?不(?:是|算|太|怎么|咋|觉得|认为|会)?(?:真|很|太|好|挺|有点|那么|这么)?$/, '');
    out = out.replace(/(?:别|不要|不许|不准|甭|不用)(?:再)?(?:说|讲|觉得|认为)?(?:我|你|妳)?(?:真|很|太|好|挺|有点)?$/, '');
    out = out.replace(/(?:我|你|妳)?不(?:觉得|认为)(?:你|妳|我)?$/, '');
    out = out.replace(/(?:你可|你真|你太|你好|你挺|你有点|你可真|真是|可真|可真是|真|太|好|挺|有点|实在|确实|简直|就是|是)$/, '');
    n++;
  } while (out !== prev && n < 16);
  out = out.trim();
  if (/^[我你妳他她它咱俺这那的了吗呢吧啊呀哦嗯噢啦哈咯咧呗好真太挺有点实在是就都也可很个\s]*$/.test(out)) return '';
  return out;
}

// ---------------------------------------------------------------- 情绪（共情）

const EMOTION_PATTERNS = [
  { tag: 'vent', re: /(?:吐槽|吐个槽|倒苦水|倾诉|发泄|憋得慌|憋死了|憋得难受|想跟你说说|听我抱怨|抱怨一下|跟你抱怨)/g },
  { tag: 'sad', re: /(?:难过|伤心|心碎|想哭|哭了|悲伤|失落|沮丧|郁闷|心酸|痛苦|崩溃|emo|惨兮兮|好惨|委屈|难受|不舒服|心情不好|心情差|不开心|不高兴|不快乐|笑不出来)/gi },
  { tag: 'angry', re: /(?:生气|气死|气炸|气哭|好气|很气|愤怒|火大|恼火|烦死|烦躁|好烦|很烦|烦透|不爽|窝火|想骂人|受够了|气人|被气到)/g },
  { tag: 'anxious', re: /(?:焦虑|紧张|心慌|好慌|慌死|害怕|好怕|有点怕|担心|不安|压力大|忐忑|焦躁|社恐|慌得)/g },
  { tag: 'tired', re: /(?:(?<![积连拖牵])累(?!计|赘|累)|疲惫|疲累|劳累|好困|很困|太困|有点困|犯困|困死|困了|困倦|没精神|没力气|精疲力尽|熬夜|撑不住|想睡|睡眠不足|加班)/g },
  { tag: 'lonely', re: /(?:孤独|孤单|寂寞|没人陪|没人理|没人懂|没人说话|没人聊天|空虚|被冷落|冷冷清清|想有人陪|没有朋友|没朋友|孤零零|形单影只|独自一人)/g },
  { tag: 'happy', re: /(?:开心|高兴|快乐|好耶|太好了|兴奋|激动|幸福|美滋滋|乐死|好爽|心情好|心情不错)/g }
];

function cueValid(text, idx, match) {
  const before = text.slice(Math.max(0, idx - 6), idx);
  if (/(?:没有|没|并非|不是|才不|不会)$/.test(before.trim()) && /^(?:不|没)/.test(match)) return false;
  const tail4 = before.slice(-4);
  if (/(?:你|妳|他|她|它|别人|人家|有人)/.test(tail4) && !/(?:我|咱|俺)/.test(tail4)) return false;
  const after = text.slice(idx + match.length, idx + match.length + 2);
  if (/^不/.test(after) && !/^(?:不|没)/.test(match)) return false;
  if (/(?:不|没|没有|别|不要|不太|不怎么|并不|才不|一点也不|一点都不|没那么|不是|并非|不想|不要想|没能)(?:是|太|怎么|咋|很|挺|那么|这么|真的|真|好|会|想|要)?$/.test(before)) return false;
  return true;
}

function detectEmotion(text) {
  for (const { tag, re } of EMOTION_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      if (cueValid(text, m.index, m[0])) return tag;
    }
  }
  return '';
}

// ---------------------------------------------------------------- 主函数

export function analyzeMeaning(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const raw = String(src.text ?? '').trim();
  const ctx = typeof src.context === 'string' ? src.context : '';
  const isTargeted = !!src.targeted;

  // hint 严格白名单：只接受规定字段、规定取值；其余全部忽略
  const hRaw = src.hint && typeof src.hint === 'object' && !Array.isArray(src.hint) ? src.hint : null;
  const hIntentRaw = hRaw && typeof hRaw.intent === 'string' ? hRaw.intent.trim() : '';
  const hIntent = HINT_INTENT_SET.has(hIntentRaw) ? hIntentRaw : '';
  const hConfProvided = !!hRaw && Object.prototype.hasOwnProperty.call(hRaw, 'confidence') && hRaw.confidence !== undefined;
  const hConfValid = !hConfProvided || (typeof hRaw.confidence === 'number' && Number.isFinite(hRaw.confidence) && hRaw.confidence >= 0 && hRaw.confidence <= 1);
  const hConf = hConfProvided && hConfValid ? hRaw.confidence : null;
  const hEmoRaw = hRaw && typeof hRaw.senderEmotion === 'string' ? hRaw.senderEmotion.trim() : '';
  const hEmo = EMPATHY_SET.has(hEmoRaw) ? hEmoRaw : '';
  const hintUsable = hConfValid && (hConf === null || hConf >= 0.5);
  const hintInt = hintUsable ? hIntent : '';
  const hintEmotion = hintUsable ? hEmo : '';
  const hintJoke = ['joke', 'tease', 'teasing', 'kidding', 'playful'].includes(hintInt);
  const hintSarcasm = ['sarcasm', 'sarcastic', 'irony', 'ironic'].includes(hintInt);
  const hintAttack = ['attack', 'insult', 'abuse'].includes(hintInt);
  const hintPraise = ['praise', 'compliment', 'praise_work', 'feedback', 'critique'].includes(hintInt);
  const hintRefusal = ['refusal', 'refuse', 'reject', 'rejection'].includes(hintInt);
  const hintNegation = ['negation', 'denial'].includes(hintInt);
  const hintReported = ['reported', 'quote', 'quoted'].includes(hintInt);

  if (!raw) {
    return { text: '', confidence: 0, empathy: '', reason: '空消息', uncertain: true };
  }

  const reasons = [];
  const addReason = (r) => { if (r && !reasons.includes(r)) reasons.push(r); };

  const markers = raw + ' ' + ctx;
  const seriousJoke = /(?:不是|没|并非|别|不要|没在)(?:在)?(?:开玩笑|逗你|闹着玩)/.test(markers);
  const explicitJoke = !seriousJoke && (
    /(?:开(?:个|一个)?玩笑|逗你(?:玩|的|呢)?|闹着玩|别当真|不是认真的|没在骂你|不是骂你|玩梗|玩抽象|just\s*kidding|狗头|doge|滑稽|🐶)/i.test(markers) ||
    hintJoke
  );
  const laughter = !seriousJoke && /(?:哈{2,}|嘿{2,}|嘻{2,}|233+|笑死|笑[:：]?哭|😂|🤣|😆|🤪)/.test(markers);
  const sarcasmFromText = /(?:呵呵|😅|🙂|🤡|就这|笑死|不愧是你|可真行|真行啊|搞砸|翻车|崩了|又错了|又崩了|又挂了|又失败|又输了|下次别|求你别|别做了|白瞎|浪费|连.{0,8}都(?:不会|不|没|搞|错|弄|做不|答不|记不|分不)|(?:做|弄|画|写|搞|答|考|干)不好|(?:做|弄|画|写|搞)不定|(?:都|也)(?:不会|不行|答不对|写不出|画不出))/.test(raw);
  const sarcasmFromCtx = /(?:阴阳|反讽|反话|在嘲讽|嘲讽|讽刺)/.test(ctx);
  const sarcasmCueReal = sarcasmFromText || sarcasmFromCtx || hintSarcasm;

  let dailyUsed = false;
  let negationUsed = false;
  let sarcasmUsed = false;
  let jokeExplicitUsed = false;
  let jokeLaughterUsed = false;
  let refusalUsed = false;
  let reportUsed = false;
  let hintToneUsed = false;
  let ambiguous = false;
  const kept = [];

  const segments = splitSegments(raw);
  for (const seg of segments) {
    let s = seg.body;
    if (!s) continue;
    let dropped = false;
    let changed = false;
    let triggerChanged = false;

    if (isRefusal(s)) {
      refusalUsed = true;
      addReason('拒绝/划清界限');
      dropped = true;
      continue;
    }

    if (isAttribution(s)) {
      reportUsed = true;
      addReason('转述/引用');
      kept.pop();
      continue;
    }
    if (isThirdPartyAffection(s)) {
      reportUsed = true;
      addReason('转述/引用');
      continue;
    }

    const rep = classifyReport(s);
    if (rep) {
      reportUsed = true;
      addReason(rep);
      dropped = true;
      continue;
    }

    const q = stripQuoted(s);
    if (q.changed) {
      s = q.text;
      changed = true;
      triggerChanged = true;
      reportUsed = true;
      addReason('引用内容，已剥离');
      if (!s) continue;
    }

    const workBefore = WORK_CONTEXT_RE.test(s);
    if (!workBefore) {
      const d = sanitizeDaily(s);
      if (d !== s) {
        s = d;
        changed = true;
        dailyUsed = true;
      }
    }

    const workContext = WORK_CONTEXT_RE.test(s);
    if (workContext) {
      const beforeNegWork = s;
      s = s.replace(/(?:一点也不|一点都不|并不|并没有|没有|不是|并非|并不是|不算|不|没)(?:是|算|太|怎么)?(?:难看|好丑|很丑|太丑|真丑|丑八怪|丑|差|烂|拉胯|崩|退步|粗糙|糊|歪|僵硬|垃圾|恶心|敷衍|失望)/g, '');
      s = s.replace(/(?:没有|不是|并非|并不是)(?:不好|不行)/g, '');
      if (s !== beforeNegWork) {
        changed = true;
        triggerChanged = true;
        negationUsed = true;
      }
    }
    const workNegative = workContext && WORK_NEG_RE.test(s);

    if (hintRefusal) {
      const beforeRefuse = s;
      s = s.replace(FLIRT_G, '');
      if (s !== beforeRefuse) { changed = true; triggerChanged = true; hintToneUsed = true; }
    }
    if (hintReported && hasAnyTrigger(s)) {
      reportUsed = true;
      hintToneUsed = true;
      addReason('转述/引用');
      continue;
    }

    if (sarcasmCueReal && !workNegative) {
      if (workContext) {
        if (WORK_POS_RE.test(s)) {
          changed = true;
          triggerChanged = true;
          sarcasmUsed = true;
          dropped = true;
        }
      } else {
        const before = s;
        s = s.replace(PRAISE_G, '');
        if (s !== before) {
          changed = true;
          triggerChanged = true;
          sarcasmUsed = true;
        }
      }
      if (dropped) { addReason('反讽，已去除正面评价'); continue; }
    }

    const attackHere = ATTACK_RE.test(s);
    const hardAttackHere = ATTACK_HARD_RE.test(s);
    if (attackHere) {
      if (explicitJoke) {
        s = s.replace(ATTACK_G, '');
        changed = true;
        triggerChanged = true;
        jokeExplicitUsed = true;
      } else if (laughter && !hardAttackHere) {
        s = s.replace(ATTACK_G, '');
        changed = true;
        triggerChanged = true;
        jokeLaughterUsed = true;
        ambiguous = true;
      } else if (laughter && hardAttackHere) {
        ambiguous = true;
      }
    }

    if (hintNegation && !workNegative) {
      const beforeNegHint = s;
      s = s.replace(NEG_TRIGGER_G, '');
      if (s !== beforeNegHint) { changed = true; triggerChanged = true; negationUsed = true; hintToneUsed = true; }
    }
    if (!workNegative) {
      const before = s;
      const stripped = stripNegated(s);
      if (stripped !== before) {
        s = stripped;
        changed = true;
        triggerChanged = true;
        negationUsed = true;
      }
    }

    if (triggerChanged) s = cleanupResidue(s);
    s = s.replace(/\s+/g, ' ').trim();
    if (!s) continue;
    kept.push({ body: s, sep: seg.sep });
  }

  let text = '';
  for (let i = 0; i < kept.length; i++) {
    if (i > 0) {
      const sep = kept[i - 1].sep;
      text += sep || ' ';
    }
    text += kept[i].body;
  }
  text = text.replace(/\s+/g, ' ').replace(/^[，,。.！!？?；;~～\s]+/, '').trim();
  if (/^[，,。.！!？?；;~～\s]*$/.test(text)) text = '';

  if (dailyUsed) addReason('日常用语，已净化误判词');
  if (negationUsed) addReason('否定句，已去除误判触发词');
  if (sarcasmUsed) addReason('反讽，已去除正面评价');
  if (jokeExplicitUsed) addReason('友好玩笑，已净化攻击词');
  if (jokeLaughterUsed) addReason('疑似友好玩笑，已净化轻攻击');

  const hasAttack = ATTACK_RE.test(text);
  const hasWork = WORK_CONTEXT_RE.test(text) && (WORK_NEG_RE.test(text) || WORK_POS_RE.test(text));
  const hasPraise = PRAISE_RE.test(text) || (WORK_CONTEXT_RE.test(text) && WORK_POS_RE.test(text));
  if (hasAttack) addReason(isTargeted ? '保留真实攻击' : '保留真实攻击(非指向)');
  if (hasWork) addReason('保留作品反馈');

  // 共情：先看文本，再用白名单 hint 兜底
  let empathy = detectEmotion(text);
  // 日常词净化会移除“腿疼”等身体词，保留第一人称求关心的线索。
  if (!empathy && !reportUsed && /我(?:今天|刚才|刚刚|刚|现在|又)?(?:骑(?:自行)?车)?(?:摔(?:伤|了|倒)|发烧|生病|头疼|肚子疼|腿疼)/.test(raw)) {
    empathy = 'sad';
    addReason('自述身体不适');
  }
  let hintEmotionUsed = false;
  if (empathy) {
    addReason('共情:' + empathy);
    if (hintEmotion && hintEmotion !== empathy) addReason('hint 情绪与文本不一致，以文本为准');
  } else if (hintEmotion) {
    empathy = hintEmotion;
    hintEmotionUsed = true;
    addReason('hint 情绪辅助:' + empathy);
  }

  // hint：允许支持已有攻击，但绝不增加攻击
  let hintSupport = false;
  let hintConflict = false;
  if (hintAttack) {
    if (hasAttack) {
      hintSupport = true;
      addReason('hint 支持攻击判定');
    } else {
      hintConflict = true;
      ambiguous = true;
      addReason('hint 与文本不符，未增加攻击');
    }
  }
  if (hintPraise && hasPraise) {
    hintSupport = true;
    addReason('hint 支持正面判定');
  }
  if ((hintJoke || hintSarcasm) && !sarcasmFromText && !sarcasmFromCtx) {
    addReason('hint 语气辅助');
  }
  if (hintToneUsed) addReason('hint 语气辅助');
  if (hintEmotionUsed) hintSupport = true;

  let uncertain = ambiguous || hintConflict;
  if ((hintJoke || hintSarcasm) && hintUsable && hConf !== null && hConf < 0.7) uncertain = true;
  if (hintEmotion && empathy && hintEmotion !== empathy) uncertain = true;

  let confidence = 0.68;
  const clearSignal = refusalUsed || reportUsed || dailyUsed || negationUsed || sarcasmUsed ||
    jokeExplicitUsed || jokeLaughterUsed || hintToneUsed || hasAttack || hasWork || !!empathy;
  if (clearSignal) confidence = 0.88;
  if (hintSupport) confidence = Math.min(0.95, confidence + 0.05);
  if (uncertain) confidence = Math.min(confidence, 0.45);
  confidence = Math.round(confidence * 100) / 100;

  if (!reasons.length) addReason('常规文本，无可判定信号');

  return {
    text,
    confidence,
    empathy,
    reason: reasons.join('；'),
    uncertain
  };
}
