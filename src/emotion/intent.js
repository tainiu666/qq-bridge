// 夜煞 · 攻击对象归类（纯函数、无 IO、无状态）
//
// classifyAttack(text) 对单个分句做「攻击落在谁身上」的归因，返回：
//   'self'    自责/自贬（我真是个废物、我讨厌自己）
//   'object'  骂事物/作品（垃圾天气、这功能太垃圾了、代码写得跟垃圾一样、别给我发这种垃圾图）
//   'third'   说第三人（我说的是别人傻逼、他真蠢、我讨厌他）
//   'direct'  冲着对话对方（你真蠢、我讨厌你、你就是垃圾、你这废物）
//   'unknown' 没有明确攻击、被否定、或看不出对象
// 只做词法与结构判断，不读写任何状态；输入不是字符串或为空时返回 'unknown'。
//
// 判定顺序：先看第二人称（除非中间出现了事物名词/第三人/转述给「我」），
// 再看自责（自己/我 + 自贬谓语，或「讨厌/恨 + 自己」），
// 再看第三人（他/她/别人 + 谓语，或「讨厌 + 他/别人」），
// 最后看事物（命题里出现天气/语音/功能/代码/图等事物名词）。

const INSULT_WORDS = [
  '傻逼', '傻比', '煞笔', '沙比', '傻屌', '傻狗', '智障', '弱智', '白痴',
  '蠢货', '蠢猪', '蠢蛋', '笨蛋', '傻子', '脑残', '神经病', '有病',
  '废物', '废柴', '垃圾', '烂货', '贱人', '贱货', '下贱', '婊子', '骚货',
  '杂种', '狗东西', '狗腿子', '没用的东西', '没用的废物', '没用的',
  '讨厌', '厌恶', '恶心', '去死', '滚蛋', '滚开', '滚', '闭嘴',
  '恨死', '恨', '烦死', '烦', '蠢', '笨', '傻', '丑八怪', '丑',
  '烂', '差劲', '不行', '没用', '烂透'
];

// 能当自贬谓语的词（讨厌/恨这类关系动词要后面接「自己」才算自责）。
const SELF_PREDICATES = new Set([
  '傻逼', '傻比', '煞笔', '沙比', '傻屌', '傻狗', '智障', '弱智', '白痴',
  '蠢货', '蠢猪', '蠢蛋', '笨蛋', '傻子', '脑残', '神经病', '有病',
  '废物', '废柴', '垃圾', '烂货', '贱人', '贱货', '下贱', '婊子', '骚货',
  '杂种', '狗东西', '狗腿子', '没用的东西', '没用的废物', '没用的',
  '恶心', '闭嘴', '蠢', '笨', '傻', '丑八怪', '丑', '烂', '差劲', '不行', '没用', '烂透'
]);

// 关系动词：讨厌你/恨他/讨厌自己 里的谓语，后面接谁就归给谁。
const RELATION_VERBS = new Set(['讨厌', '厌恶', '恨', '恨死', '烦', '烦死', '去死', '滚蛋', '滚开', '滚']);

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function wordPattern(w) {
  switch (w) {
    case '烦': return '(?<!麻)烦';
    case '丑': return '(?<!小)丑';
    case '烂': return '(?<!灿)烂';
    case '滚': return '滚(?!烫)';
    case '恨': return '恨(?!不得)';
    case '不行': return '(?<!行)不行';
    case '没用': return '(?<!没)没用(?!过)';
    default: return escapeRe(w);
  }
}

const INSULT_SRC = INSULT_WORDS.slice().sort((a, b) => b.length - a.length).map(wordPattern).join('|');

// 事物名词：攻击词修饰/描述它们时归为 object。
const THING_WORDS = [
  '天气', '下雨', '雨天', '雨', '语音', '声音', '声线', '功能', '代码', '程序', '软件', '系统',
  '服务器', '接口', '网络', '信号', '手机', '电脑', '平板', '游戏', '图片', '照片', '表情包',
  '图', '画作', '作品', '视频', '音频', '音乐', '歌', '电影', '剧情', '结局', '文案', '文字',
  '内容', '文本', '回复', '回答', '答案', '翻译', '设计', '界面', '页面', '网页', '网站', '应用',
  '作业', '工作', '考试', '成绩', '饭', '菜', '食物', '味道', '环境', '生活', '世界', '东西',
  '玩意', '操作', '表现', '效果', '质量', '水平', '技术', '地方', '问题', '节奏', '速度', '网速',
  '画风', '建模', '插图', '立绘', '封面', '标题', '排版', '人设', '模型', 'bug', 'BUG'
];
const THING_SRC = THING_WORDS.slice().sort((a, b) => b.length - a.length).map(escapeRe).join('|');
const THING_RE = new RegExp(THING_SRC);
const START_THING_RE = new RegExp('^(?:的)?(?:' + THING_SRC + ')');

// 第三人称指代；排除「其他/吉他」和语气词「他妈/特么」。
const THIRD_CUE_SRC = '(?:他们|她们|(?<!其)(?<!吉)他(?!妈|么)|她|别人|人家|某人|对方|那家伙|那货|这货|这家伙|某些人|有人)';
const THIRD_CUE_RE = new RegExp(THIRD_CUE_SRC);
const START_THIRD_RE = new RegExp('^' + THIRD_CUE_SRC);
const SECOND_RE = /(?:你|您|妳)(?:们)?/g;

// 代词和攻击词之间允许出现的程度副词/系词/语气词。
const FILL = '(?:真是|真的|就是|简直|根本|完全|实在|确实|特别|有点|一点|这么|那么|怎么|觉得|认为|感觉|自己|他妈|特么|居然|竟然|纯属|纯纯|妥妥|是|算|会|要|太|真|很|好|挺|也|都|还|又|可|就|才|个|这|那|的|死|一)';
const SELF_BEFORE_RE = new RegExp('(?:我|俺|咱|本人|自己)(?:' + FILL + '){0,6}$');
const CAUSATIVE_SELF_RE = new RegExp('(?:让|使|叫|害|把)(?:我|俺|咱|自己)(?:' + FILL + '){0,6}$');
const THIRD_BEFORE_RE = new RegExp(THIRD_CUE_SRC + '(?:' + FILL + '){0,6}$');
const CAUSATIVE_INTERVENING_RE = /(?:让|使|叫|害|把)(?:我|俺|咱|自己)/;
const SELF_INTERVENING_RE = /(?:我|俺|咱|自己)/;
const PUNCT_RE = /[，,。！!？?；;\n]/;
const NEG_STRIP_RE = /(?:真是|真的|就是|简直|根本|完全|实在|确实|特别|有点|一点|这么|那么|怎么|觉得|认为|感觉|自己|别人|人家|我们|你们|他们|她们|这种|那种|这个|那个|这些|那些|家伙|是|算|会|要|太|真|很|好|挺|也|都|还|又|可|就|才|有|个|这|那|种|些|的|地|得|你|妳|您|我|俺|咱|他|她|它)+$/;
const NEG_TAIL_RE = /(?:不|没|没有|别|不要|不许|不准|并非|并不是|绝非|从未|未曾|从不|毫不|根本不|完全不|才不|并不)$/;

function isNegated(text, idx) {
  let before = text.slice(0, idx);
  let prev;
  let n = 0;
  do {
    prev = before;
    before = before.replace(NEG_STRIP_RE, '');
    n++;
  } while (before !== prev && before.length && n < 10);
  return NEG_TAIL_RE.test(before);
}

function isDirect(before, after, word) {
  // 1) 第二人称出现在攻击词前面：你真蠢 / 你就是垃圾 / 你这废物 / 你这个功能太垃圾（后者被事物名词挡住）。
  SECOND_RE.lastIndex = 0;
  let last = null;
  let m;
  while ((m = SECOND_RE.exec(before))) last = m;
  if (last) {
    const between = before.slice(last.index + last[0].length);
    if (between.length <= 12 && !PUNCT_RE.test(between) && !/^(?:不|没)/.test(after)) {
      const hasThing = THING_RE.test(between) || START_THING_RE.test(after);
      const hasThird = THIRD_CUE_RE.test(between);
      const hasSelf = SELF_INTERVENING_RE.test(between);
      const causative = CAUSATIVE_INTERVENING_RE.test(between);
      const relationToMe = RELATION_VERBS.has(word) && /^(?:我|俺|咱|自己)/.test(after);
      // 「讨厌你发语音 / 讨厌你的声音」吐槽的是语音，不是人身攻击。
      const afterThing = RELATION_VERBS.has(word) && THING_RE.test(after);
      // 中间夹着事物名词（功能/代码/图）或第三人（别人/他）时不归 direct；
      // 夹着「我」时只有「让我/使我/叫我」这种使役结构才仍算冲对方（你让我恶心）。
      if (!hasThing && !hasThird && !relationToMe && !afterThing && (!hasSelf || causative)) return true;
    }
  }
  // 2) 讨厌你 / 恨死你了 / 去死吧你：关系动词后直接跟第二人称。
  if ((RELATION_VERBS.has(word) || word === '恶心' || word === '闭嘴')
    && /^(?:死|透|够)?了?[啊呀吧嘛呢哦]?\s*(?:你|您|妳)/.test(after)
    && !(RELATION_VERBS.has(word) && THING_RE.test(after))) return true;
  return false;
}

function isSelf(before, after, word) {
  if ((RELATION_VERBS.has(word) || word === '恶心' || word === '闭嘴')
    && /^(?:我|俺|咱)?自己/.test(after)) return true;
  if (!SELF_PREDICATES.has(word)) return false;
  if (CAUSATIVE_SELF_RE.test(before)) return false; // 他让我恶心：不是自责
  return SELF_BEFORE_RE.test(before);
}

function isThird(before, after, word) {
  if (THIRD_BEFORE_RE.test(before)) return true; // 别人傻逼 / 他真蠢 / 我说的是别人傻逼
  if ((RELATION_VERBS.has(word) || word === '恶心') && START_THIRD_RE.test(after)) return true; // 我讨厌他
  return false;
}

function isObject(_before, after, _word, whole) {
  if (START_THING_RE.test(after)) return true; // 垃圾图 / 垃圾天气 / 垃圾语音
  if (THING_RE.test(whole)) return true; // 这个功能太垃圾了 / 代码写得跟垃圾一样 / 我讨厌下雨
  return false;
}

/**
 * 把单分句里的攻击归到 self / object / third / direct / unknown 之一。
 * @param {string} text 单个分句
 * @returns {'self'|'object'|'third'|'direct'|'unknown'}
 */
export function classifyAttack(text) {
  const s = typeof text === 'string' ? text.trim() : '';
  if (!s) return 'unknown';
  const re = new RegExp(INSULT_SRC, 'g');
  const hits = [];
  let m;
  while ((m = re.exec(s))) {
    if (m[0].length === 0) { re.lastIndex++; continue; }
    if (!isNegated(s, m.index)) hits.push({ word: m[0], index: m.index });
  }
  if (!hits.length) return 'unknown';

  let direct = false;
  let self = false;
  let third = false;
  let object = false;
  for (const hit of hits) {
    const before = s.slice(0, hit.index);
    const after = s.slice(hit.index + hit.word.length);
    if (isDirect(before, after, hit.word)) { direct = true; continue; }
    if (isSelf(before, after, hit.word)) { self = true; continue; }
    if (isThird(before, after, hit.word)) { third = true; continue; }
    if (isObject(before, after, hit.word, s)) { object = true; continue; }
    if (THIRD_CUE_RE.test(before)) { third = true; continue; } // 他让我恶心
  }
  if (direct) return 'direct';
  if (self) return 'self';
  if (third) return 'third';
  if (object) return 'object';
  return 'unknown';
}
