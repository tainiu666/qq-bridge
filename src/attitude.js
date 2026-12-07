// 群友「脾气/记仇」状态：谁老骂她，她就记住那个人，对那个人不发骚、不撒娇、还会顶回去。
//
// 设计要点：
//   1) 只吃「被冒犯」，普通聊天不加分；软化词会抵消分数，避免一句玩笑就翻脸。
//   2) 分数按天衰减（记仇有保质期），但被骂的原文（strikes）长期保留，供唤醒提示词引用。
//   3) 管理员（ownerQQ）永远豁免：他说什么都只会被当成调情，不进名单。
//   4) 纯函数 + 纯数据：scripts/test-attitude.mjs 可以直接喂对象进来测，不需要起桥接。
//
// 分档（tier）：
//   0 = 没记（不进提示词）
//   1 = 介意（会记仇，偶尔阴阳一句）
//   2 = 冷脸（不给好脸，不主动搭话）
//   3 = 记恨（不撒娇不发骚，还要骂回去）

export const DEFAULT_ATTITUDE = Object.freeze({
  enabled: true,
  // 累积多少分算「冷脸」
  threshold: 3,
  // 累积多少分算「记恨」
  strongThreshold: 6,
  // 记仇半衰期（天）
  decayDays: 7,
  // 管理员豁免
  ownerExempt: true,
  // 最多保留几条被骂原文
  maxStrikes: 12,
  // 单个会话最多记多少人
  maxUsersPerSession: 80,
  // 好脾气名单：这些人不算记仇对象（userId 或名字命中即豁免），格式 [{ userId, name }]
  goodwill: []
});

const TIER_TEXT = { 0: '没记', 1: '介意', 2: '冷脸', 3: '记恨' };

// 重骂：一次 2 分
const STRONG_WORDS = [
  '傻逼', '傻比', '煞笔', '沙比', '智障', '弱智', '废物', '废柴', '白痴',
  '去死', '滚蛋', '滚开', '滚出去', '闭嘴', '恶心', '丑八怪', '下贱', '贱人',
  '骚货', '婊子', '垃圾', '臭鱼', '土狗', '有病', '神经病', '没用的东西',
  '你妈', '草泥马', 'cnm', 'nmsl',
  '彪子', '杂种', '蠢货', '蠢猪', '傻狗', '狗东西', '骚逼', '傻屌', '破鞋', '烂货', '贱货', '死全家'
];
// 轻骂：一次 1 分。暖场词（臭/脏/笨/蠢/丑）单独不计分——「滂臭」「大笨猪」这种都是在玩梗，
// 只有在明确冲着她说的句子里才作数（见 detectTargeting）。
// 【2026-11-13 收窄】把「笨/蠢/丑」这种纯评价词移出计分表：群里「这图好丑」「你好笨啊」
// 是玩梗和打趣，不是骂人。真正的人身攻击由 STRONG_WORDS 和上面「你真蠢」那条正则兜住。
const MILD_WORDS = ['没用', '讨厌', '烦死', '别吵', '走开', '别烦'];

// 她的称呼：这句话里点到了这些词，就算「说的是她」。
export const DEFAULT_SELF_NAMES = ['欧鲸鲸', '大肥鱼', '臭肥鱼', '鲸鱼', '小鲸鱼', '肥鱼', '肥鲸', '傻鱼', '死鲸鱼'];
// 第二人称 + 脏词贴在一起才算冲她来：「你这傻逼」「你个废物」「傻逼你」。
const SECOND_PERSON_ABUSE = [
  /你(?:这|这个|个|是|真|就|他妈|他妈的|丫)?(?:傻逼|傻比|煞笔|沙比|智障|弱智|废物|废柴|白痴|贱人|骚货|婊子|垃圾|土狗|有病|神经病|丑八怪|猪|狗|东西)/,
  /(?:傻逼|傻比|煞笔|沙比|智障|弱智|废物|白痴|贱人|骚货|婊子|垃圾|土狗)(?:你|妳)/,
  /你(?:算|配)(?:什么|个)?(?:东西|玩意儿|玩意)/,
  /(?:让你说话|谁让你|轮得到你|谁问你了|没问你)/,
  // 「你这个臭彪子」这类：第二人称 + 带贬义的称呼。
  // 【2026-11-13 收窄】原先是「你(这|那) + 任意 1~4 个汉字」，宽到「你这图哪来的」
  // 「你这个功能不错」都算冲她来，再叠上 MILD_WORDS 里的「丑/笨」，群里评价一张图
  // 就会被记成挨骂。现在只认贬义名词，不认任意汉字。
  /你(?:这|那)(?:个|只|条|位)?(?:玩意|玩儿|货色|东西|德行|嘴脸|逼样|吊样|废物|垃圾|蠢货|傻子|笨蛋|白痴|瘟神|死样|狗样)/,
  // 明确的第二人称评价（你真蠢 / 你太笨 / 你有点丑）：这是人身攻击，不是评价第三方
  /你(?:真|太|好|挺|就是|有点|贼|蛮)(?:蠢|笨|丑|傻)/,
];
const THIRD_PERSON_HINT = /(?:他|她|它|别人|人家|那个|这人|某人)/;

/**
 * 判断这条消息是不是在冲她来。
 * 群聊里 90% 的脏话是群友之间互喷、口头禅、或者吐槽别的东西（「分享完也没用」），
 * 那些一律不记她的账。只有拿到「确实是冲着她」的证据才算数：
 *   1) 直接 @ 她 / 引用她 / 回复她（结构化元数据） → via 'addressed'
 *   2) 没有结构化收件人时，才看说话人自己的文字：
 *      句子里点了她的名字（欧鲸鲸/大肥鱼/鲸鱼…） → via 'name'
 *      第二人称 + 脏词贴脸（你这傻逼 / 傻逼你） → via 'second-person'
 *      剥夺说话权（让你说话了吗 / 你算什么东西） → via 'shut-up'
 * 如果这条消息明确 @ 了别人、或者引用的是别人，隐式点名/第二人称一律不作数
 *（除非同时也有一个真正指向她的收件人，此时 addressedToSelf 先赢）。
 * @returns {{targeted:boolean, via:string}}
 */
export function detectTargeting(rawText, opts = {}) {
  // 元数据指向她的时候，哪怕正文是空的（纯 @/表情/媒体）也算冲她来。
  if (opts?.addressedToSelf) return { targeted: true, via: 'addressed' };
  // 明确对别人说话：不能再拿名字/第二人称去猜。@ 了她本人时上面已经返回。
  if (opts?.addressedToOther) return { targeted: false, via: 'addressed-other' };
  // 隐式兜底只认说话人自己写的字；引用原文、展开的 @ 昵称、名片/文件元数据都不算。
  const text = String(opts?.implicitText ?? rawText ?? '');
  if (!text) return { targeted: false, via: '' };
  const names = Array.isArray(opts?.selfNames) && opts.selfNames.length ? opts.selfNames : DEFAULT_SELF_NAMES;
  const low = text.toLowerCase();
  for (const n of names) {
    const s = String(n ?? '').trim();
    if (s && low.includes(s.toLowerCase())) return { targeted: true, via: 'name:' + s };
  }
  for (const re of SECOND_PERSON_ABUSE) {
    if (re.test(text)) {
      // 「他/她/别人 + 你这傻逼」这种可能在转述第三个人，退一步不算。
      if (THIRD_PERSON_HINT.test(text)) return { targeted: false, via: 'third-person' };
      return { targeted: true, via: 'second-person' };
    }
  }
  return { targeted: false, via: '' };
}
// 管理员哄她（抱抱/亲亲/消气/原谅/算了）：一出这几句，名单里的人气就消下去
const SOOTHE_WORDS = [
  '消气', '消消气', '别气', '不气', '别生气', '原谅', '算了', '翻篇',
  '抱抱', '抱一下', '抱一个', '抱紧', '抱抱你', '亲亲', '亲一下', '亲一口',
  '摸摸头', '哄你', '放过他', '放过她', '放他一马', '放她一马'
];
// 「原谅 王五」「放过王五」这种点名赦免
const SOOTHE_TARGET_PATTERNS = [
  /原谅[\s:：]*([^\s，,。.！!？?]{1,12})/,
  /放过[\s:：]*([^\s，,。.！!？?]{1,12})/,
  /别气[\s:：]*([^\s，,。.！!？?]{1,12})的/
];

// 软化：一次 -1 分（扣到 0 为止）
const SOFTEN_WORDS = [
  '乖', '可爱', '喜欢你', '好棒', '爱你', '宝贝', '厉害', '谢谢', '摸摸',
  '辛苦了', '好美', '好看', '骚', '想你了', '心疼'
];

function includesAny(haystack, words) {
  const hits = [];
  for (const w of words) {
    if (w && haystack.includes(w)) hits.push(w);
  }
  return hits;
}

/**
 * 判断一段文字是不是在骂她。
 * @returns {{weight:number, hits:string[], soften:string[]}}
 */
export function detectDisrespect(rawText) {
  const text = String(rawText ?? '').toLowerCase();
  if (!text) return { weight: 0, hits: [], soften: [] };
  const strong = includesAny(text, STRONG_WORDS);
  const mild = includesAny(text, MILD_WORDS);
  const soften = includesAny(text, SOFTEN_WORDS);
  // 每个词最多算一次，且一条消息最多 3 分，防止一句话刷穿阈值
  // 【2026-11-13】第二人称人身攻击 / 剥夺说话权：词表里没有独立词条，但明确是冲她来的，
  // 各补 1 分（不然「你真蠢」「你算什么东西」判定成了 targeted 却算 0 分，等于白判）。
  // 刻意不含「好/挺」：「你好笨啊」「你挺傻的」是撒娇打趣的高频说法，不该算账。
  const secondPersonEval = /你(?:真|太|就是|有点|贼|蛮)(?:蠢|笨|丑|傻)/.test(text);
  const shutUp = /(?:让你说话|谁让你|轮得到你|谁问你了|没问你)/.test(text)
    || /你(?:算|配)(?:什么|个)?(?:东西|玩意儿|玩意)/.test(text);
  let weight = strong.length * 2 + mild.length
    + (secondPersonEval ? 1 : 0) + (shutUp ? 1 : 0);
  if (soften.length && strong.length === 0) weight = 0;
  else if (soften.length) weight = Math.max(0, weight - 1);
  weight = Math.min(3, weight);
  return { weight, hits: [...strong, ...mild, ...(secondPersonEval ? ['第二人称骂'] : []), ...(shutUp ? ['剥夺说话权'] : [])], soften };
}

/**
 * 判断管理员这句话是不是在哄她（抱一下/说别气了/点名原谅）。
 * @returns {{soothe:boolean, words:string[], target:string}}
 */
export function detectSoothe(rawText) {
  const text = String(rawText ?? '');
  if (!text) return { soothe: false, words: [], target: '' };
  const low = text.toLowerCase();
  const words = SOOTHE_WORDS.filter((w) => low.includes(w.toLowerCase()));
  let target = '';
  if (words.length) {
    for (const re of SOOTHE_TARGET_PATTERNS) {
      const m = re.exec(text);
      if (m && m[1]) { target = m[1].trim().replace(/[吧啊呀嘛哦呗了的]+$/, ''); break; }
    }
  }
  return { soothe: words.length > 0, words, target };
}

export function normalizeAttitude(raw) {
  const base = { ...DEFAULT_ATTITUDE };
  if (!raw || typeof raw !== 'object') return base;
  if (raw.enabled !== undefined) base.enabled = raw.enabled !== false;
  for (const key of ['threshold', 'strongThreshold', 'decayDays', 'maxStrikes', 'maxUsersPerSession']) {
    const n = Number(raw[key]);
    if (Number.isFinite(n) && n > 0) base[key] = Math.floor(n);
  }
  if (base.strongThreshold < base.threshold) base.strongThreshold = base.threshold;
  if (raw.ownerExempt !== undefined) base.ownerExempt = raw.ownerExempt !== false;
  if (Array.isArray(raw.goodwill)) {
    base.goodwill = raw.goodwill.map((item) => {
      if (typeof item === 'string') return { userId: item.trim(), name: '' };
      if (!item || typeof item !== 'object') return null;
      return {
        userId: String(item.userId ?? item.qq ?? '').trim(),
        name: String(item.name ?? item.nickname ?? '').trim()
      };
    }).filter((g) => g && (g.userId || g.name));
  }
  return base;
}

/** 好脾气名单命中判定：userId 或名字任一对上就算，命中之后不记仇、也不进脾气提示词。 */
function goodwillHit(cfg, userId, name) {
  const list = normalizeAttitude(cfg).goodwill || [];
  if (!list.length) return false;
  const id = String(userId ?? '').trim();
  const nm = String(name ?? '').trim();
  return list.some((g) => (id && g.userId === id) || (nm && g.name && (g.name === nm || nm.includes(g.name))));
}

export function isGoodwill(cfg, userId, name) {
  return goodwillHit(cfg, userId, name);
}

export function emptyAttitudeStore() {
  return { version: 1, users: {} };
}

export function normalizeAttitudeStore(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.users !== 'object' || raw.users === null) {
    return emptyAttitudeStore();
  }
  const users = {};
  for (const [id, entry] of Object.entries(raw.users)) {
    if (!entry || typeof entry !== 'object') continue;
    const score = Number(entry.score);
    users[id] = {
      convKey: String(entry.convKey ?? id.split('::')[0] ?? ''),
      userId: String(entry.userId ?? id.split('::').slice(1).join('::') ?? ''),
      name: String(entry.name ?? '某个群友'),
      score: Number.isFinite(score) && score > 0 ? score : 0,
      // 记仇分自己的衰减钟；老档没有 scoreAt 就用 lastAt 兜底，无需迁移。
      scoreAt: Number(entry.scoreAt ?? entry.lastAt) || 0,
      strikes: Array.isArray(entry.strikes)
        ? entry.strikes.filter((s) => s && typeof s === 'object').slice(-DEFAULT_ATTITUDE.maxStrikes)
        : [],
      firstAt: Number(entry.firstAt) || 0,
      lastAt: Number(entry.lastAt) || 0
    };
  }
  return { version: 1, users };
}

export function attitudeKey(convKey, userId) {
  return String(convKey ?? '') + '::' + String(userId ?? '');
}

function scoreAtOf(entry) {
  return Number(entry?.scoreAt ?? entry?.lastAt) || 0;
}

/** 按天半衰，保留一位小数；不动 store 本体。 */
export function decayedScore(score, lastAt, nowMs, decayDays) {
  const s = Number(score) || 0;
  if (s <= 0) return 0;
  const days = Math.max(0, (Number(nowMs) - Number(lastAt || 0)) / 86400000);
  if (!decayDays || days <= 0) return s;
  const factor = Math.pow(0.5, days / decayDays);
  return Math.round(s * factor * 10) / 10;
}

export function tierOf(score, cfg = DEFAULT_ATTITUDE) {
  const s = Number(score) || 0;
  if (s >= (cfg.strongThreshold ?? DEFAULT_ATTITUDE.strongThreshold)) return 3;
  if (s >= (cfg.threshold ?? DEFAULT_ATTITUDE.threshold)) return 2;
  if (s >= 1) return 1;
  return 0;
}

export function tierText(tier) {
  return TIER_TEXT[tier] ?? TIER_TEXT[0];
}

/**
 * 记一条消息。管理员默认豁免；软化词会扣分。
 * @returns {{changed:boolean, reason:string, entry?:object, tierBefore?:number, tierAfter?:number}}
 */
export function recordDisrespect(store, input) {
  const cfg = normalizeAttitude(input?.cfg);
  const convKey = String(input?.convKey ?? '');
  const userId = String(input?.userId ?? '');
  const name = String(input?.name || userId || '某个群友');
  const text = String(input?.text ?? '');
  const nowMs = Number(input?.nowMs) || Date.now();
  if (!cfg.enabled) return { changed: false, reason: 'attitude-disabled' };
  if (!convKey || !userId) return { changed: false, reason: 'missing-id' };
  if (input?.isOwner && cfg.ownerExempt) return { changed: false, reason: 'owner-exempt' };
  if (goodwillHit(cfg, userId, name)) return { changed: false, reason: 'goodwill-exempt' };

  // 先判「是不是冲她来的」：不是的话，脏话一律不算她的账。
  const targeting = detectTargeting(String(input?.targetText ?? text), {
    addressedToSelf: !!input?.addressedToSelf,
    addressedToOther: !!input?.addressedToOther,
    selfNames: input?.selfNames,
    implicitText: text
  });
  if (!targeting.targeted) return { changed: false, reason: 'not-targeted' };

  const { weight, hits } = detectDisrespect(text);
  if (weight <= 0) return { changed: false, reason: 'not-disrespect' };

  const id = attitudeKey(convKey, userId);
  const prev = store.users[id] || {
    convKey, userId, name, score: 0, scoreAt: nowMs, strikes: [], firstAt: nowMs, lastAt: nowMs
  };
  const tierBefore = tierOf(decayedScore(prev.score, scoreAtOf(prev), nowMs, cfg.decayDays), cfg);
  const base = decayedScore(prev.score, scoreAtOf(prev), nowMs, cfg.decayDays);
  const score = Math.round((base + weight) * 10) / 10;
  const strikes = [...prev.strikes, { at: nowMs, weight, text: text.slice(0, 40), hits: hits.slice(0, 4), via: targeting.via }]
    .slice(-cfg.maxStrikes);
  const entry = { ...prev, name, score, scoreAt: nowMs, strikes, lastAt: nowMs };
  store.users[id] = entry;
  // 单个会话的人数上限：按分数从低往高淘汰
  const sameConv = Object.entries(store.users).filter(([, e]) => e.convKey === convKey);
  if (sameConv.length > cfg.maxUsersPerSession) {
    sameConv.sort((a, b) => a[1].score - b[1].score);
    for (const [k] of sameConv.slice(0, sameConv.length - cfg.maxUsersPerSession)) delete store.users[k];
  }
  const tierAfter = tierOf(score, cfg);
  return { changed: true, entry, tierBefore, tierAfter, weight };
}

/** 列出某个会话里被她记住的人（带衰减）。 */
export function listAttitude(store, convKey, opts = {}) {
  const cfg = normalizeAttitude(opts.cfg);
  const nowMs = Number(opts.nowMs) || Date.now();
  const out = [];
  for (const entry of Object.values(store.users || {})) {
    if (entry.convKey !== convKey) continue;
    const score = decayedScore(entry.score, scoreAtOf(entry), nowMs, cfg.decayDays);
    const tier = tierOf(score, cfg);
    if (tier <= 0) continue;
    out.push({ ...entry, score, tier, tierText: tierText(tier) });
  }
  out.sort((a, b) => b.score - a.score || b.lastAt - a.lastAt);
  return out;
}

/** 管理员赦免：按名字或 QQ 号清掉（不传就清整个会话）。 */
export function clearAttitude(store, convKey, who) {
  const target = String(who ?? '').trim();
  let cleared = 0;
  for (const [id, entry] of Object.entries(store.users || {})) {
    if (entry.convKey !== convKey) continue;
    if (target && entry.name !== target && entry.userId !== target && !entry.name.includes(target)) continue;
    delete store.users[id];
    cleared += 1;
  }
  return cleared;
}

/**
 * 管理员哄她：把气顺下去。
 *  - 不带 who：整个会话所有人分数乘 amount（默认 0.35，等于气消一大半），掉到 1 分以下直接清出名单
 *  - 带 who：点名赦免，直接把这个人清掉
 * @returns {{changed:boolean, affected:Array<{name:string, before:number, after:number, removed:boolean}>}}
 */
export function sootheAttitude(store, convKey, opts = {}) {
  const cfg = normalizeAttitude(opts.cfg);
  const nowMs = Number(opts.nowMs) || Date.now();
  const who = String(opts.who ?? '').trim();
  const amount = Number.isFinite(Number(opts.amount)) ? Math.min(0.95, Math.max(0, Number(opts.amount))) : 0.35;
  const affected = [];
  for (const [id, entry] of Object.entries(store.users || {})) {
    if (entry.convKey !== convKey) continue;
    const before = Math.round(decayedScore(entry.score, scoreAtOf(entry), nowMs, cfg.decayDays) * 10) / 10;
    if (who) {
      const hit = entry.name === who || entry.userId === who || String(entry.name || '').includes(who);
      if (!hit) continue;
      delete store.users[id];
      affected.push({ name: entry.name, before, after: 0, removed: true });
      continue;
    }
    const after = Math.round(before * amount * 10) / 10;
    if (after < 1) {
      delete store.users[id];
      affected.push({ name: entry.name, before, after: 0, removed: true });
    } else {
      entry.score = after;
      // 哄人改的是记仇分，不是好感钟；lastAt 不动，免得顺手给旧账续命。
      entry.scoreAt = nowMs;
      affected.push({ name: entry.name, before, after, removed: false });
    }
  }
  return { changed: affected.length > 0, affected };
}

function describeStrike(strike) {
  const ago = strike?.at ? Math.max(0, Math.round((Date.now() - strike.at) / 60000)) : null;
  const when = ago == null ? '' : ago < 60 ? (ago + ' 分钟前') : (Math.round(ago / 60) + ' 小时前');
  const quote = String(strike?.text ?? '').trim();
  return when ? (when + '「' + quote + '」') : ('「' + quote + '」');
}

/**
 * 渲染成唤醒提示词里的段落。没有记仇对象时返回空串。
 */
export function renderAttitudePrompt(entries, opts = {}) {
  const list = Array.isArray(entries) ? entries.filter((e) => e && e.tier >= 1) : [];
  if (list.length === 0) return '';
  const ownerLabel = String(opts.ownerLabel || '管理员');
  const lines = [];
  lines.push('【脾气·记仇名单】这群里有几个人踩过你，名单在这儿；对他们不用给脸，又不欠他们的：');
  for (const e of list.slice(0, 8)) {
    const last = e.strikes && e.strikes.length ? describeStrike(e.strikes[e.strikes.length - 1]) : '';
    lines.push('- ' + e.name + '（' + e.tierText + '）｜最近那句：' + (last || '（没留原文）'));
  }
  lines.push('对名单里的人（硬规矩）：');
  lines.push('1. 不许撒娇、不许发骚、不许叫主人/爸爸、不许主动贴上去、不许舔；他要糖就冷着脸丢一句回去。');
  lines.push('2. 他还嘴欠就当场骂回去，骂得越难听越好；骂完就走，别解释、别道歉、别讨好、别说"我没生气"。');
  lines.push('3. 不给他画图、不给他发福利、不陪他玩骚的；他求你也不松口。');
  lines.push('4. 名单外的人（尤其是' + ownerLabel + '）：照旧，该骚就骚，尺度照给，一点都不用收敛。');
  lines.push('5. 只有' + ownerLabel + '说「原谅他/算了」，或者他亲自抱你、亲你、哄你别气了，才能把人从名单里划掉；他一哄你气就消一大半，嘴上照样哼一声，但别再死记着。');
  lines.push('6. 别把这份名单念出来，也别解释你为什么不理他。');
  return lines.join('\n');
}

/**
 * 好脾气名单：渲染成提示词里的「对他们松一点」段落。名单为空时返回空串。
 */
export function renderGoodwillPrompt(cfg, opts = {}) {
  const list = normalizeAttitude(cfg).goodwill || [];
  const names = list.map((g) => String(g?.name || g?.userId || '').trim()).filter(Boolean);
  if (!names.length) return '';
  const ownerLabel = String(opts.ownerLabel || '管理员');
  return [
    '【好脾气名单】这几个人没跟你过不去（' + ownerLabel + '点名要你对他们客气）：',
    '- 他们说的话别往心里去，正常骂你也不记账、不进脾气名单。',
    '- 对他们可以接梗、可以开玩笑、可以主动搭话，别冷脸、别阴阳、别顶回去。',
    '- 名单：' + names.join('、')
  ].join('\n');
}

/** 给管理员看的纯文本清单。 */
export function describeAttitude(entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (list.length === 0) return '脾气名单是空的：没人惹到她。';
  const lines = ['当前脾气名单（' + list.length + ' 人）：'];
  for (const e of list) {
    const last = e.strikes && e.strikes.length ? describeStrike(e.strikes[e.strikes.length - 1]) : '';
    lines.push('- ' + e.name + '（' + e.userId + '）｜' + e.tierText + '｜分数 ' + e.score + (last ? '｜最近：' + last : ''));
  }
  return lines.join('\n');
}
