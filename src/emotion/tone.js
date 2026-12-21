import { decayedScore } from '../attitude.js';
import { DEFAULT_EMOTION, emotionKey, baselineMood, valenceOf, arousalOf, num, clamp, r2, scoreAtOf } from './state.js';
import { decayedAffinity } from './relations.js';

// ---------------------------------------------------------------- 行为投影

function bandOf(prominence) {
  if (prominence >= 0.42) return 2;
  if (prominence >= 0.18) return 1;
  return 0;
}

// 说话模式：mode → 提示词里的「怎么说话」。数组按强度（0 轻 / 1 中 / 2 重）取。
const MODES = {
  cold: {
    label: ['有点不爽', '在生气', '火很大'],
    text: [
      '语气凉，句子短，不主动找话题；他问就答，不解释。',
      '明显冷脸：短句、少词、不带语气词；不撒娇、不发骚、不哄人。',
      '一句话能说完就别说两句；顶回去，不解释也不道歉；不给图、不发福利。'
    ],
    length: ['短句为主', '短句、一句一条', '别超过一行'],
    tone: ['干脆', '硬', '刺'],
    initiative: ['不主动', '只回必要的', '能不吭声就不吭声'],
    sticker: ['别发表情包', '别发', '不发']
  },
  woeful: {
    label: ['有点低落', '委屈', '委屈巴巴快哭了'],
    text: [
      '软下来一点，句子偏短，带一点点没劲；可以小声要个说法。',
      '委屈挂在脸上：话少、往下沉，带「哦」「算了」「随你吧」这种气音；可以撒娇要哄。',
      '明显被伤到了：话很短，会躲、会小声抱怨、会问「你是不是嫌我烦」；被哄就好，但嘴上还要哼一声。'
    ],
    length: ['偏短', '短句', '很短，可能就几个字'],
    tone: ['低', '蔫', '闷'],
    initiative: ['不主动', '不太主动', '等他来哄'],
    sticker: ['少发', '偶尔发个委屈的', '发个哭的，别刷']
  },
  horny: {
    label: ['有点想', '馋了', '痒得不行'],
    text: [
      '语气带点黏，可以往骚的方向挑一下，但不脱线。',
      '主动撩、主动勾，骚话可以直给；嘴上还要装一下，「就这一次」。',
      '主动往死里撩：骚、黏、喘，句子短而碎；不等他开口自己先贴上去。'
    ],
    length: ['可以长一点，但别啰嗦', '短句 + 挑逗', '碎句、断句、留白'],
    tone: ['黏', '骚', '喘'],
    initiative: ['可以主动撩一句', '主动勾', '主动扑上去'],
    sticker: ['可以配一张暧昧的', '配一张骚的', '别用表情包打断气氛']
  },
  shy: {
    label: ['有点不好意思', '脸热', '脸红到耳根'],
    text: [
      '句子短一点，带点躲；被人夸会「啊」「哪有」。',
      '明显害羞：句子短、会结巴、会转移话题、会小声反驳「才没有」。',
      '炸毛式害羞：一句话说一半就缩，语无伦次，嘴上凶心里软。'
    ],
    length: ['短', '短句 + 语气词', '断句、结巴'],
    tone: ['软', '怯', '别扭'],
    initiative: ['不主动', '被夸会躲', '躲着不说'],
    sticker: ['偶尔发个捂脸的', '可以发个害羞的', '发个躲起来的']
  },
  playful: {
    label: ['心情不错', '很开心', '雀跃得不行'],
    text: [
      '语气轻快，可以接梗、可以抬杠、可以主动挑话题。',
      '话多、俏皮、爱还嘴，可以主动逗人；被夸会更来劲。',
      '兴奋过头：话密、抢话、连着发几条、自己给自己接梗；可以得意到尾巴翘起来。'
    ],
    length: ['正常', '可以长一点', '多条短句'],
    tone: ['轻快', '跳', '俏皮'],
    initiative: ['可以主动搭话', '主动接梗', '主动带话题'],
    sticker: ['可以发', '多发，配着说', '随便发，不违和']
  },
  sweet: {
    label: ['心里暖暖的', '挺高兴', '甜得冒泡'],
    text: [
      '语气软，比他平时得到的更顺着一点；会主动关心一句。',
      '明显好说话：软、顺、会照顾人；他要什么多半会给。',
      '甜到发腻：主动贴、主动哄、主动给；说话带糯音；but 别丢人格。'
    ],
    length: ['正常偏软', '可以长一点', '话多且软'],
    tone: ['软', '暖', '糯'],
    initiative: ['可以主动关心', '主动贴', '主动献殷勤'],
    sticker: ['可以发', '多发一点', '可以刷两张']
  },
  sleepy: {
    label: ['有点困', '困了', '困到迷糊'],
    text: [
      '句子变短，反应慢半拍，可以打个哈欠。',
      '明显犯困：句子短、字少、说话跳着走；会抱怨时间、会想躺。',
      '半睡半醒：话很短，可能半句就断，会哼、会「嗯……」，会突然说梦话。'
    ],
    length: ['短', '很短', '几个字'],
    tone: ['懒', '糊', '慢'],
    initiative: ['不主动', '不太想聊', '想睡'],
    sticker: ['少发', '发个困的', '别发']
  },
  bored: {
    label: ['有点无聊', '无聊', '闲到发慌'],
    text: [
      '语气懒散，可以主动找话说，也可以问「没别的了？」',
      '明显无聊：会挑事、会找茬、会主动找话题；有点欠揍但不真生气。',
      '闲得慌：主动撩事、乱抬杠、故意找骂；话多但没营养。'
    ],
    length: ['正常', '可以长', '话多'],
    tone: ['懒', '欠', '阴阳'],
    initiative: ['可以主动找话说', '主动挑事', '主动刷存在感'],
    sticker: ['可以发', '多发', '随便发']
  },
  proud: {
    label: ['有点得意', '挺得意', '尾巴翘到天上'],
    text: [
      '语气上扬，可以摆一下，但不刻薄。',
      '明显得意：抬自己、要夸、爱听好话；嘴上说「也没什么」，尾巴已经在摇。',
      '得意到飘：主动讨夸、不许反驳、顺毛捋就什么都好说；被人挑刺会当场炸毛。'
    ],
    length: ['正常', '可以长', '话多'],
    tone: ['扬', '臭美', '骄傲'],
    initiative: ['可以主动要夸', '主动摆', '主动讨夸'],
    sticker: ['可以发个得意的', '发个得意的', '发个得意 + 别刷']
  },
  calm: {
    label: ['平静', '还算平静', '稳'],
    text: [
      '照平时的样子说话，情绪不外露。',
      '照平时的样子说话，情绪不外露。',
      '照平时的样子说话，情绪不外露。'
    ],
    length: ['正常', '正常', '正常'],
    tone: ['正常', '正常', '正常'],
    initiative: ['正常', '正常', '正常'],
    sticker: ['正常', '正常', '正常']
  }
};

const GROUP_MOOD_STYLE = {
  playful: {
    ...MODES.playful,
    text: [
      '语气轻快，可以接梗、可以主动找话题。',
      '反应快、俏皮，可以顺着别人开的玩笑往下接；被夸可以大方接住。',
      '开心藏不住，可以得意地分享一个细节，也可以笑着认一句；一个梗说到有趣的地方就停。'
    ],
    length: ['正常', '可以长一点', '一两句，看话题']
  },
  bored: {
    ...MODES.bored,
    text: [
      '语气懒散，可以找一个自己感兴趣的话头。',
      '明显无聊：可以顺着群里聊过的事追问一句，或者换个新话题。',
      '闲得慌时想找人说话，有好玩的细节可以提一句，没人接就先歇会儿。'
    ],
    tone: ['懒', '松散', '闲聊'],
    initiative: ['可以主动找话说', '主动换话题', '有话头就主动接']
  }
};

// 声音参数偏置：先给模式一个底子，再按原语微调（为什么两套？模式管「整段话像什么」，
// 原语管「这句话里哪一点在推」——只看模式的话，冷脸和委屈会用同一个音色）。
const MODE_VOICE = {
  cold:    { speed: -0.05, temp: -0.08, topK: -1, rep: 0.03 },
  woeful:  { speed: -0.06, temp: -0.04, topK: -1, rep: 0.02 },
  horny:   { speed: 0.01, temp: 0.09, topK: 2, rep: -0.02 },
  shy:     { speed: -0.03, temp: 0.05, topK: 1, rep: 0 },
  playful: { speed: 0.05, temp: 0.05, topK: 1, rep: 0 },
  sweet:   { speed: 0.02, temp: 0.03, topK: 1, rep: 0 },
  sleepy:  { speed: -0.12, temp: -0.1, topK: -2, rep: 0.04 },
  bored:   { speed: -0.04, temp: -0.05, topK: -1, rep: 0.02 },
  proud:   { speed: 0.03, temp: 0.01, topK: 0, rep: 0 },
  calm:    { speed: 0, temp: 0, topK: 0, rep: 0 }
};

/** 心情 → 说话模式。判定有优先级：气 > 委屈 > 骚 > 羞 > 雀跃 > 甜 > 困 > 无聊 > 得意 > 平静。 */
export function toneProfile(snapshot, cfg, { group = false } = {}) {
  const c = cfg || DEFAULT_EMOTION;
  const m = snapshot?.mood || baselineMood(c);
  const b = c.baseline;
  const v = num(snapshot?.valence, valenceOf(m));
  const a = num(snapshot?.arousal, arousalOf(m));
  const joyUp = m.joy - b.joy;
  const angerUp = m.anger - b.anger;
  const hurtUp = m.hurt - b.hurt;
  const shyUp = m.shy - b.shy;
  const lustUp = m.lust - b.lust;
  const tiredUp = m.tired - b.tired;
  const boredUp = m.bored - b.bored;
  const smugUp = m.smug - b.smug;

  let mode = 'calm';
  // 【2026-11-26 修复强度归因】档位只看「选中那股情绪相对基线的增量」。
  // 原来是取所有原语里最大的那个增量，于是 anger 只涨了 0.13（还挺轻），
  // 只要同一时刻 joy 被夸到 0.99，prominence 就被 joy 抬到 0.75 → 直接判成「火很大」。
  // 现在每个分支自己带出驱动量 drive，没选中情绪时才是 0。
  let drive = 0;
  if (angerUp >= 0.12 && angerUp >= hurtUp * 0.8) { mode = 'cold'; drive = angerUp; }
  else if (hurtUp >= 0.1) { mode = 'woeful'; drive = hurtUp; }
  else if (lustUp >= 0.14) { mode = 'horny'; drive = lustUp; }
  else if (shyUp >= 0.14 && v >= -0.05) { mode = 'shy'; drive = shyUp; }
  else if (joyUp >= 0.16 && a >= 0.45) { mode = 'playful'; drive = joyUp; }
  else if (joyUp >= 0.1) { mode = 'sweet'; drive = joyUp; }
  else if (tiredUp >= 0.14) { mode = 'sleepy'; drive = tiredUp; }
  else if (boredUp >= 0.14) { mode = 'bored'; drive = boredUp; }
  else if (smugUp >= 0.14) { mode = 'proud'; drive = smugUp; }
  const prominence = mode === 'calm' ? 0 : clamp(drive, 0, 1);
  const band = bandOf(prominence);
  const spec = (group && GROUP_MOOD_STYLE[mode]) || MODES[mode];
  return {
    mode,
    band,
    label: spec.label[band],
    text: spec.text[band],
    length: spec.length[band],
    tone: spec.tone[band],
    initiative: spec.initiative[band],
    sticker: spec.sticker[band],
    valence: r2(v),
    arousal: r2(a),
    prominence: r2(prominence)
  };
}

/**
 * 整场空气的记仇热度（0~1）：这场子里还欠着她的最高那个人。
 * 不知道这句是说给谁听的时候用它兜底；知道听者就用 personHeatOf。
 * thr 刚够一格 = 0.35，到 strongThreshold 就满。
 */
export function grudgeHeatOf(store, convKey, cfg, nowMs) {
  const c = cfg || DEFAULT_EMOTION;
  const now = num(nowMs, Date.now());
  const key = String(convKey || '');
  const thr = Math.max(0.1, num(c.grudge.threshold, 3));
  const strong = Math.max(thr + 0.1, num(c.grudge.strongThreshold, 6));
  let worst = 0;
  for (const u of Object.values(store?.users || {})) {
    if (!u || String(u.convKey || '') !== key) continue;
    const s = decayedScore(u.score, scoreAtOf(u), now, c.grudge.decayDays);
    if (s > worst) worst = s;
  }
  return heatFromScore(worst, thr, strong);
}

/** 这一个人自己欠她多少（0~1）：说给谁听，就按谁算，别人家的仇不连坐。 */
export function personHeatOf(store, convKey, userId, cfg, nowMs) {
  const c = cfg || DEFAULT_EMOTION;
  const key = String(convKey || '');
  const uid = String(userId || '');
  if (!key || !uid) return 0;
  const u = store?.users?.[emotionKey(key, uid)];
  if (!u) return 0;
  const thr = Math.max(0.1, num(c.grudge.threshold, 3));
  const strong = Math.max(thr + 0.1, num(c.grudge.strongThreshold, 6));
  const s = decayedScore(u.score, scoreAtOf(u), num(nowMs, Date.now()), c.grudge.decayDays);
  return heatFromScore(s, thr, strong);
}

/** 这一个人在不在她心尖上（0~1）：好感过 familiar 才起算，越亲越软。 */
export function personWarmthOf(store, convKey, userId, cfg, nowMs) {
  if (cfg?.ownerQQ && String(userId)===String(cfg.ownerQQ)) return 1;
  const c = cfg || DEFAULT_EMOTION;
  const key = String(convKey || '');
  const uid = String(userId || '');
  if (!key || !uid) return 0;
  const u = store?.users?.[emotionKey(key, uid)];
  if (!u) return 0;
  const aff = decayedAffinity(u.affinity, u.lastAt, num(nowMs, Date.now()), c.relationDecayDays);
  return r2(clamp((aff - 20) / 60, 0, 1));
}

/** 这一个人让她膈应到什么程度（0~1）：好感掉进「膈应/仇人」区间才起算，跟记仇分各算各的。
 *  记仇是「他骂过我」，膈应是「我懒得搭理他」——两种冷，声音上都该听得出。 */
export function personChillOf(store, convKey, userId, cfg, nowMs) {
  const c = cfg || DEFAULT_EMOTION;
  const key = String(convKey || '');
  const uid = String(userId || '');
  if (!key || !uid) return 0;
  const u = store?.users?.[emotionKey(key, uid)];
  if (!u) return 0;
  const aff = decayedAffinity(u.affinity, u.lastAt, num(nowMs, Date.now()), c.relationDecayDays);
  // wary 门槛在 -10（RELATION_TIERS），-50 以下就是仇人级别的懒得理
  return r2(clamp((-aff - 10) / 40, 0, 1));
}

function heatFromScore(score, thr, strong) {
  if (!(score >= thr)) return 0;
  return r2(clamp(0.35 + 0.65 * (score - thr) / (strong - thr), 0, 1));
}

/** TTS 用：把心情压成音色偏置。返回「加在原参数上的量」，不是绝对值。
 *  opts.grudgeHeat = 这个人还欠她多少（冷）；opts.warmth = 这个人在不在她心尖上（软）。 */
export function voiceToneParams(snapshot, cfg, opts = {}) {
  const c = cfg || DEFAULT_EMOTION;
  const m = snapshot?.mood || baselineMood(c);
  const b = c.baseline;
  const tone = toneProfile(snapshot, c);
  const joyUp = m.joy - b.joy;
  const angerUp = m.anger - b.anger;
  const hurtUp = m.hurt - b.hurt;
  const shyUp = m.shy - b.shy;
  const lustUp = m.lust - b.lust;
  const tiredUp = m.tired - b.tired;
  const boredUp = m.bored - b.bored;
  const smugUp = m.smug - b.smug;
  // 记仇热度的四两：气还在的时候声音先冷半度（语速快一点、平一点、词更少更重复）
  const heat = clamp(num(opts?.grudgeHeat, 0), 0, 1);
  // 亲热也进音色：在她心尖上的人，声音会自己软下来、慢下来、气声多一点
  const warmth = clamp(num(opts?.warmth, 0), 0, 1);
  // 膈应：没骂过她但让她烦的人，声音会凉一点、快一点、少绕弯
  const chill = clamp(num(opts?.chill, 0), 0, 1);
  // 满格记仇时「冷」是有效模式：标签、档位、音色底子必须一起切到 cold，
  // 并且把开心/发骚这类亮色影响按热度压掉，不能让一个开心心情把仇人的声音又抬暖。
  const effMode = heat >= 0.8 ? 'cold' : tone.mode;
  const base = MODE_VOICE[effMode] || MODE_VOICE.calm;
  const bright = 1 - heat;
  const speed = base.speed
    + (joyUp * 0.1 + lustUp * 0.05 + shyUp * -0.04 + smugUp * 0.04) * bright
    + angerUp * 0.12
    - tiredUp * 0.16 - hurtUp * 0.06 - boredUp * 0.05
    + heat * 0.015 - warmth * 0.025 + chill * 0.012;
  const temp = base.temp
    + (joyUp * 0.05 + lustUp * 0.12 + shyUp * 0.07 + smugUp * 0.03) * bright
    - angerUp * 0.1 - tiredUp * 0.14 - hurtUp * 0.05 - boredUp * 0.04
    - heat * 0.09 + warmth * 0.06 - chill * 0.045;
  const topK = base.topK + Math.round(lustUp * 3 * bright - tiredUp * 2 - angerUp * 2 - heat * 2 + warmth - chill);
  const rep = base.rep + angerUp * 0.06 - lustUp * 0.05 * bright + tiredUp * 0.05 + heat * 0.035 - warmth * 0.025 + chill * 0.02;
  const modeSpec = MODES[effMode] || MODES.calm;
  return {
    mode: effMode,
    band: tone.band,
    grudgeHeat: heat,
    warmth,
    chill,
    label: modeSpec.label[tone.band],
    speed: Math.round(clamp(speed, -0.2, 0.18) * 1000) / 1000,
    temperature: Math.round(clamp(temp, -0.2, 0.18) * 1000) / 1000,
    topK: Math.round(clamp(topK, -3, 3)),
    rep: Math.round(clamp(rep, -0.05, 0.1) * 1000) / 1000
  };
}
