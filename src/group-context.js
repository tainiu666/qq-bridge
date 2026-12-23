import { runChat, historyIndex } from './chat-core.js';

// 群聊的弱文本线索只用于选择要看的话题。昵称不授予身份或权限。
const declined = /(?:没(?:有)?|不是|并不是|又没|别|不用|不需要)(?:在|让|找)?(?:问|叫|喊|找|跟|和|请)?\s*@?$/u;
const callStart = /^(?:你(?!们)|请|帮|麻烦|来|快|给我|看看|在吗|在不在|能不能|能否|可以|怎么|为啥|为什么|说说|讲讲|画|发个|查一下|听我|别|停|出来)/u;
const punctuation = /[，,：:、。！？!?~～\s]/gu;
const directDecline = /^(?:我\s*)?(?:你\s*)?(?:没(?:有)?问你|不是(?:在)?问你|没叫你|不用(?:你)?回|别插嘴|别回了|不要回|别说话)/u;

export function groupAddress(text, nickname, self, other) {
  if (other && !self) return 'other';
  const s = String(text || '').trim().toLowerCase();
  if (self) {
    const names = [String(nickname || '').trim().toLowerCase(), '大肥鱼', '小鲸鱼'].filter(Boolean);
    const afterName = names.some((name) => {
      if (!s.startsWith(name)) return false;
      return directDecline.test(s.slice(name.length).replace(punctuation, '').trim());
    });
    if (afterName || directDecline.test(s.replace(punctuation, '').trim())) return 'declined';
  }
  if (self) return 'self';
  const names = new Set([String(nickname || '').trim().toLowerCase(), '大肥鱼', '小鲸鱼']);
  let mentioned = false;
  for (const name of names) {
    if (!name) continue;
    const i = s.indexOf(name);
    if (i < 0) continue;
    const before = s.slice(0, i).trimEnd();
    const after = s.slice(i + name.length);
    if (declined.test(before) || directDecline.test(after.replace(punctuation, '').trim())
        || /^(?:不用回|别回了|别插嘴)/u.test(after.replace(punctuation, '').trim())) return 'declined';
    mentioned = true;
    // “你们觉得大肥鱼…”、“大肥鱼刚才说的…”只在谈论她。句首、句尾称呼和请求另判。
    if (/^(?:刚才|昨天|今天|之前|刚刚|上次)?(?:说的|发的|写的|画的|做的|的|是不是|好像|怎么又|这[个人只])/u.test(after)) continue;
    if (/^(?:@|喂|嘿|嗨|你好|请问|麻烦|谢谢|辛苦|快看|叫一下)?[，,！!\s]*$/u.test(before)
        && (!after || /^[，,：:！!？?、~～\s]/u.test(after) || callStart.test(after))) return 'name';
    if (/[，,！!。？?\s]@?$/u.test(before) && (!after || /^[！!？?~～。]+$/u.test(after) || callStart.test(after))) return 'name';
  }
  return mentioned ? 'discussion' : null;
}

// 只用有限的高置信度线索分开话题。没有线索时保留同一人的短时补充。
const subjects = [
  /画图|画一|生图|图片|建模|模型渲染|三维|3d|美术|作图/i,
  /额度|价格|计费|token|百分之|[%％]|用量|便宜/i,
  /游戏|排位|上分|战绩|开黑|匹配|英雄|上号|打团/u,
  /吃饭|午饭|早饭|晚饭|点餐|外卖|下班|睡觉|出门/u,
];
const switches = /^(?:换个话题|说点别的|另[一外]个(?:话题|问题)|对了[，, ]|话说回来|我(?:先|要|得|准备|去|出去|出门|回家|下楼)*(?:吃饭|睡觉|下班|出门|上班|开会)(?:了|啦|去|咯)?[！!。~～\s]*$)/u;
const correction = /(?:你(?:理解|听|看|搞|弄|做|说)错了|纠正一下|更正|说反了|弄反了|(?:他|她|我|人家)(?:说|想要|要|指)的?是.{0,32}(?:不[是对]|而非)|不是.{1,24}[，, ](?:而?是|要)|不是.{1,20}是.{1,20})/u;
const stop = /(?:^|[，。！!、,\s])(?:先?别(?:再|继续)?(?:发|画|做|弄|写|传|回|生成|继续)|停一下|停下[来吧]?|取消(?:了|吧|任务)|不用(?:发|画|做|继续)|不要(?:发|画|做|继续))/u;

export function groupCorrection(text) {
  return correction.test(text) || stop.test(text);
}

export function changesSubject(previous, next) {
  if (groupCorrection(next) || /^(?:不对|改成|说错|其实|是指|应该是|再补充|还有|刚才)/u.test(next)) return false;
  if (switches.test(next)) return true;
  const prior = subjects.filter(re => re.test(previous));
  return prior.length > 0 && !prior.some(re => re.test(next)) && subjects.some(re => re.test(next));
}

// 引用链只使用本群已经记下的消息 ID。群员正文里的“seq=…”不能改变归属。
export function groupLinks(recent, { replyId, userId, address, plain, now }) {
  if (replyId) {
    const quoted = recent[historyIndex(recent, replyId, true, 'messageId')];
    if (!quoted || quoted.recalled) return {};
    const seq = quoted.isSelf ? quoted.inReplyToSeq : quoted.seq;
    if (!seq) return {};
    const original = quoted.isSelf ? recent[historyIndex(recent, seq, true)] : quoted;
    if (original?.recalled) return {};
    return { replyToSeq: seq, threadSeq: original?.threadSeq || seq };
  }
  if (!userId || address) return {};
  const prev = recent.slice(-10).reverse().find(m => !m.isSelf && m.userId === String(userId));
  if (!prev?.seq || prev.recalled || now - prev.time > 45000 || changesSubject(prev.plain || prev.text, plain)) return {};
  // 同一人 @ 别人后紧接的短补句仍属于旁观话题。保留链路，让模型看到收件人，
  // 但只在相邻的短补句和有限时间内承接，避免把之后的新话题误串进来。
  if (prev.address === 'other' || prev.previousAddress === 'other') {
    if (recent.at(-1) !== prev) return {};
    const rootSeq = prev.address === 'other' ? prev.seq : (prev.threadSeq || prev.previousBySender);
    const root = recent.find(m => m.seq === rootSeq);
    const age = now - Number(root?.time || prev.time || 0);
    const follow = String(plain || '').trim();
    if (!root || root.recalled || age > 30000 || follow.length > 32) return {};
    return { previousBySender: prev.seq, previousAddress: 'other', threadSeq: prev.threadSeq || root.seq };
  }
  if (['discussion', 'declined'].includes(prev.address)) return {};
  return { previousBySender: prev.seq, threadSeq: prev.threadSeq || prev.seq };
}

// 同人后续补一句时，只有确实接在原来话题上才算「实质补充」。
// 纯无关插话、明确转向第三人、主动换题的都不该让整批回复被拦下重读。
const supplementLead = /^(?:还有|另外|顺便|对了|再(?:说|补充|加|强调)|补充(?:一下|一句)?|追加|更正|纠正|刚才说的|上面说的|我是说|应该说)/u;
const thirdPartyTurn = /(?:^|[，,。！!？?；;\s])(?:你们|你俩|你们俩|大家|各位|楼上|楼下|他俩|他们|她们|几位)(?:[，,：:\s]*)(?:觉得|怎么看|来|帮|说说|看看|说|聊|上|打|一起|呢)|(?:^|[，,。！!？?；;\s])(?:找|问|叫|让|跟)(?:他|她|他们|她们)(?:去|聊|说|吧|呢)?|@[^\s@，,。！!？?]{1,24}|(?:^|[，,：:\s])[^\s，,：:。！!？?]{1,10}[，,：:]\s*(?:你|您)(?:来|帮|看看|说说|觉得|怎么看|呢|试试)/u;
const topicStopChars = new Set('的了呢吗吧啊呀嘛哦嗯我你他她它们在是有就不都很也还要会这那个些和与及把被给让对跟向从到为以于之其而且但是因为所以如果可能应该已经一下一是不没别'.split(''));
function topicText(text) {
  return String(text || '').toLowerCase().replace(/[^\p{Script=Han}a-z0-9]+/gu, ' ').trim();
}
function topicBigrams(text) {
  const set = new Set();
  const s = topicText(text);
  for (const chunk of s.split(/\s+/u)) {
    if (/^[a-z0-9]+$/u.test(chunk)) { if (chunk.length >= 2) set.add(chunk); continue; }
    const han = chunk.match(/\p{Script=Han}/gu) || [];
    for (let i = 0; i + 1 < han.length; i++) {
      if (topicStopChars.has(han[i]) && topicStopChars.has(han[i + 1])) continue;
      set.add(han[i] + han[i + 1]);
    }
  }
  return set;
}
function sameTopic(targetText, text) {
  const [same] = runChat('topics', () => {
    const left = topicText(targetText), right = topicText(text);
    if (left.length + right.length > 65536) return null;
    const data = [0];
    for (const ch of left) data.push(ch.codePointAt(0));
    data[0] = data.length - 1;
    for (const ch of right) data.push(ch.codePointAt(0));
    return data;
  }, () => {
    const a = topicBigrams(targetText);
    for (const gram of topicBigrams(text)) if (a.has(gram)) return [1];
    return [0];
  });
  if (same) return true;
  const prior = subjects.filter(re => re.test(targetText));
  return prior.length > 0 && prior.some(re => re.test(text));
}
function substantiveSupplement(target, text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (changesSubject(target.plain || target.text, t)) return false;
  if (thirdPartyTurn.test(t)) return false;
  return supplementLead.test(t) || sameTopic(target.plain || target.text, t);
}

export function relevantGroupUpdate(target, m, previous) {
  const text = m.plain || m.text || '';
  const same = !!target.userId && m.userId === target.userId;
  const linked = (m.threadSeq || m.seq) === (target.threadSeq || target.seq) || m.replyToSeq === target.seq;
  if (m.replyToSeq && !linked) return false;
  if (m.address === 'declined') return same;
  if (m.address === 'discussion') return false;
  const correcting = m.correction || groupCorrection(text);
  if (m.address === 'other') return linked && correcting;
  // previousBySender 只说明 45 秒内同一人又说话，不能当作主动引用。
  if (linked && (m.replyToSeq || !m.previousBySender)) return true;
  if (m.previousAddress === 'other') return false;
  if (same) {
    if (correcting || /^(?:不对|改成|说错|等等|算了|其实|是指|应该是|要|不要|换成|用|别|先不|不用|加上|只要|记得|最好|请|能不能|可以|[0-9])/u.test(text.trim())) return true;
    if (m.address === 'name' || m.address === 'self' || m.quoteTargetIsSelf || m.hasMedia || m.hasForward) return true;
    // 很短的后续参数（如颜色、尺寸、时间）可能是原请求不可少的补充。
    if (linked && text.trim() && text.trim().length <= 8 && !thirdPartyTurn.test(text)
        && !/^(?:哈+|嘿+|[笑乐]死我了|[6]+|嗯+|好[的吧]?)[！!。~～]*$/u.test(text.trim())) return true;
    return substantiveSupplement(target, text);
  }
  return /^人家是/u.test(text) && previous?.seq > target.seq && !previous.recalled
    && /偷懒|弄错|搞错|做错|不对/u.test(previous.plain || previous.text);
}

// 判断 text 中是否存在独立的 "@token"：
// 后界必须是结尾、空白或中英文标点/符号，避免 "@小鱼" 命中 "@小鱼儿"、"@123" 命中 "@123456"；
// 前界不粘英数下划线，但允许中文直接连写（"问@小鱼 在吗"）。
const MENTION_LEFT_BLOCK = /[A-Za-z0-9_]/u;
const MENTION_RIGHT_BOUNDARY = /^[\s\p{P}\p{S}]/u;

function mentionTargets(text, token) {
  const s = String(text || '');
  const t = String(token ?? '').trim();
  if (!s || !t) return false;
  const needle = '@' + t;
  let from = 0;
  while (from <= s.length - needle.length) {
    const i = s.indexOf(needle, from);
    if (i < 0) return false;
    const before = i === 0 ? '' : s[i - 1];
    const after = s.slice(i + needle.length);
    if (!MENTION_LEFT_BLOCK.test(before) && !after.startsWith('_') && (after === '' || MENTION_RIGHT_BOUNDARY.test(after))) return true;
    from = i + 1;
  }
  return false;
}

// 入站消息若携带结构化 @ 目标 id，优先按 id 判定；否则返回 null 走带边界的文本兜底。
function structuredMentionIds(prev) {
  const raw = Array.isArray(prev?.mentionedUserIds) ? prev.mentionedUserIds
    : (Array.isArray(prev?.atIds) ? prev.atIds : null);
  if (!raw) return null;
  return new Set(raw.map((id) => String(id)));
}

// 高置信度的「未点名续话」推断，只给模型当收件人提示，不改变唤醒/回复策略。
// 场景：甲刚 @/引用 乙，乙连续回应，甲紧接着发了一句没有 @/引用的追问（如「你用的6.3持续模式吗」）。
// 这时「你」几乎一定是乙而不是小鲸鱼；模型看到 isOwner:true 容易误以为主人在问自己。
export function inferLikelyAddressee(recent, current, { now = Date.now(), maxGapMs = 30 * 60 * 1000 } = {}) {
  if (!Array.isArray(recent) || !current || current.isSelf) return null;
  if (current.address || current.replyToSeq || current.threadSeq || current.previousAddress) return null;
  if (!current.userId || !current.seq) return null;
  const curTime = Number(current.time || now);
  // 保留 isSelf 条目，用来判断小鲸鱼有没有在中间插过话；找上一条发送者时用 userId 区分。
  const list = recent.filter(m => m && m.seq !== current.seq);
  let prevIdx = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    if (String(list[i].userId) === String(current.userId)) { prevIdx = i; break; }
  }
  if (prevIdx < 0) return null;
  const prev = list[prevIdx];
  if (!prev?.seq || prev.recalled) return null;
  // 上一条必须是明确对别人说的（@ 别人、引用别人或 targetsOwner），否则不能推断。
  if (!(prev.address === 'other' || prev.replyToSeq || prev.targetsOwner)) return null;
  const prevTime = Number(prev.time || 0);
  if (!prevTime || curTime - prevTime > maxGapMs) return null;
  const between = list.slice(prevIdx + 1);
  if (!between.length) return null;
  // 中间只要小鲸鱼已经插过话，话题归属就可能变了，不猜。
  if (between.some(m => m.isSelf)) return null;
  const targetId = String(between[0].userId || '');
  if (!targetId || targetId === String(current.userId)) return null;
  // 中间只能有一个群友在接话，且必须是对方先回应、发送者接着追问。
  if (!between.every(m => String(m.userId) === targetId && !m.recalled)) return null;
  const last = between[between.length - 1];
  const targetName = String(last.sender || last.nickname || '').trim();
  if (!targetName) return null;
  const prevText = String(prev.plain || prev.text || '');
  // 优先结构化 @ 目标；没有时再用带边界的 "@昵称/@QQ号" 文本匹配。
  // QQ 渲染的 @ 有时是昵称、有时是 QQ 号（取决于事件里的 at 段），两种都算，但必须是完整命中。
  const explicitMentions = structuredMentionIds(prev);
  const atTarget = explicitMentions
    ? explicitMentions.has(targetId)
    : (mentionTargets(prevText, targetName) || mentionTargets(prevText, targetId));
  let quotedTarget = false;
  if (prev.replyToSeq) {
    const quoted = recent.find(m => m && m.seq === prev.replyToSeq);
    if (quoted && String(quoted.userId) === targetId) quotedTarget = true;
  }
  if (!atTarget && !quotedTarget) return null;
  return { name: targetName, userId: targetId, viaSeq: prev.seq, replies: between.length };
}
