// ---------------------------------------------------------------- 事件表

// 每个事件的 delta 是「满权重 1.0 一次性打满」的量；实际用的时候乘事件权重、来源权重和疲劳系数。
export const EVENT_TABLE = {
  praise:       { label: '被夸',        mood: { joy: 0.26, shy: 0.22, smug: 0.08 }, rel: 3.5 },
  praise_work:  { label: '被夸本事',    mood: { smug: 0.34, joy: 0.18, shy: 0.06 }, rel: 4.5 },
  flirt:        { label: '被撩',        mood: { lust: 0.3, shy: 0.26, joy: 0.1 },   rel: 2.5 },
  hug:          { label: '被抱被亲',    mood: { joy: 0.28, shy: 0.3, lust: 0.08 },   rel: 5 },
  thanks:       { label: '被道谢',      mood: { joy: 0.2, smug: 0.06 },             rel: 3 },
  apology:      { label: '被道歉',      mood: { anger: -0.55, hurt: -0.4, joy: 0.12, shy: 0.08 }, rel: 5 },
  // 主人凶她 = 情趣：气只加一点点，剩下的变成羞和骚（这条是人格不是逻辑，别删）
  rough_flirt:  { label: '被凶着调情',  mood: { shy: 0.3, lust: 0.24, joy: 0.12 },  rel: 3 },
  // 使唤/当工具人：让人不爽，但不该被一条命令推进「火很大」——管理员天天使唤，权重还得再压
  order:        { label: '被使唤',      mood: { anger: 0.08, hurt: 0.05, bored: 0.04 }, rel: -1.5 },
  tool_use:     { label: '被当工具人',  mood: { bored: 0.18, hurt: 0.14, anger: 0.06 }, rel: -2 },
  dirty_talk:   { label: '被开黄腔',    mood: { shy: 0.22, lust: 0.16, anger: 0.1 },  rel: -1 },
  insult:       { label: '被骂',        mood: { anger: 0.5, hurt: 0.26 },             rel: -9 },
  // 被冷落是「她主动开口后一段时间的沉默」，不是「她上一句之后的每条群消息」
  ignore_self:  { label: '说话没人接',  mood: { hurt: 0.1, bored: 0.07, anger: 0.03 }, rel: 0 },
  silence:      { label: '冷场',        mood: { bored: 0.26, joy: -0.08 },           rel: 0 },
  late_night:   { label: '深更半夜',    mood: { tired: 0.2, lust: 0.06 },            rel: 0 },
  poke:         { label: '被拍一拍',    mood: { joy: 0.1, shy: 0.06 },               rel: 0.6 },
  sticker:      { label: '收到表情包',  mood: { joy: 0.07 },                          rel: 0.4 },
  media:        { label: '发来图/视频',  mood: { joy: 0.06, smug: 0.05 },             rel: 0.3 },
  gossip:       { label: '旁边有人挨骂', mood: { bored: -0.18, joy: 0.06, smug: 0.05 }, rel: 0 },
  envy:         { label: '夸别人没夸她', mood: { hurt: 0.1, smug: -0.14, anger: 0.05 }, rel: 0 },
  // 认真点评她的作品（画/图/配音）：这是工作反馈，不是人身攻击。
  // 不动心情、不动好感、不记仇，只在事件流里留一条记录，方便事后查「为什么这句没扣分」。
  feedback:     { label: '认真点评作品', mood: {},                               rel: 0 }
};
