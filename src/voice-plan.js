// 纯语气计划：style baseline → intent → mood → 可选 variation。
// 不读文件、不读全局、不随机（variation 需显式 seed），方便单测和缓存。
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// 文本本身的语气（不是心情）。值是旧的 voiceEmotionParams 里的离散档位。
const INTENT_RULES = [
  { name: 'soft', re: /(呜|嘛|啦|呀|好不好|抱抱|亲亲|人家|哼唧|求你)/, speed: 0.97, temp: 0.99, topK: 18, rep: 1.18 },
  { name: 'happy', re: /(哈哈|嘿嘿|太好了|好耶|开心|爽|哇|真的假的|！！)/, speed: 1.12, temp: 1.0, topK: 20, rep: 1.2 },
  { name: 'angry', re: /(哼|讨厌|烦|滚|别碰|谁让你|气死|过分|闭嘴|就不)/, speed: 1.15, temp: 0.93, topK: 12, rep: 1.15 },
  { name: 'sleepy', re: /(困|睡觉了|累|哈欠|懒得|晚安|唔)/, speed: 0.93, temp: 0.82, topK: 10, rep: 1.3 },
];

// 日语语气词/喘腔：假名句尾、拖长音。
const JA_SOFT_RE = /(ね|よ|の|て|って|かな|もん|だめ|やだ|いや|すご|きもち|気持ち|はぁ|んっ|あっ|ふー|ちゅ|ぺろ)/;
const JA_DRAG_RE = /[っー…〜]{2,}|[ぁぃぅぇぉ]{2,}/;
const KANA_RE = /[ぁ-んァ-ヶ]/;

function mulberry32(seed) {
  let a = Number(seed) >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function intentFromText(text) {
  const s = String(text || '');
  for (const r of INTENT_RULES) {
    if (r.re.test(s)) return { name: r.name, speed: r.speed, temp: r.temp, topK: r.topK, rep: r.rep };
  }
  if (KANA_RE.test(s)) {
    let speed = 1.06, temp = 0.9, topK = 15, rep = 1.25;
    if (JA_SOFT_RE.test(s)) { speed = 0.9; temp = 1.02; topK = 18; rep = 1.15; }
    if (JA_DRAG_RE.test(s)) { speed = 0.84; temp = 1.06; topK = 20; rep = 1.1; }
    return { name: 'ja-soft', speed, temp, topK, rep };
  }
  return null;
}

export function resolveVoicePlan({ text = '', textLang = 'zh', styleParams = null, moodBias = null, topP = 0.95, variation = 0, explicit = null, topKBase = null, splitPref = null } = {}) {
  const s = String(text || '');
  let speed = 1.06, temp = 0.9, topK = 15, rep = 1.25;
  const intent = intentFromText(s);
  let intentName = 'neutral';
  if (intent) {
    speed = intent.speed; temp = intent.temp; topK = intent.topK; rep = intent.rep;
    intentName = intent.name;
  }
  if (s.length <= 12) speed *= 0.97; else if (s.length > 60) speed *= 1.03;

  // style 是底色，intent 是偏移。
  // 原来 style 直接覆盖 speed/temp/topK/rep，一挂语气模板，intent 就完全失效
  // （实测 soft/sleepy/angry 三条最终参数一模一样）。现在改成：
  //   final = style × (intent 相对中性的偏移，权重 INTENT_WEIGHT)
  const NEUTRAL = { speed: 1.06, temp: 0.9, topK: 15, rep: 1.25 };
  const INTENT_WEIGHT = 0.55;
  if (styleParams) {
    const baseSpeed = Number(styleParams.speed) || NEUTRAL.speed;
    const baseTemp = Number(styleParams.temperature) || NEUTRAL.temp;
    // config 的 cloneTopK 是主人手调的基准值，优先于 style 自带值
    const baseTopK = Number(topKBase) || Number(styleParams.topK) || NEUTRAL.topK;
    const baseRep = Number(styleParams.rep) || NEUTRAL.rep;
    if (intent) {
      speed = baseSpeed * (1 + ((speed / NEUTRAL.speed) - 1) * INTENT_WEIGHT);
      temp = baseTemp + (temp - NEUTRAL.temp) * INTENT_WEIGHT;
      topK = baseTopK + (topK - NEUTRAL.topK) * INTENT_WEIGHT;
      rep = baseRep + (rep - NEUTRAL.rep) * INTENT_WEIGHT;
    } else {
      speed = baseSpeed; temp = baseTemp; topK = baseTopK; rep = baseRep;
    }
  }
  // 日语在 GPT-SoVITS 上天生偏慢，需要额外补偿
  if (textLang === 'ja') speed *= 1.2;

  // mood 是最外层的状态偏置：只加 delta，不覆盖 style
  const mood = moodBias ? { mode: moodBias.mode || 'calm', band: moodBias.band || '' } : null;
  if (moodBias) {
    speed *= 1 + Number(moodBias.speed || 0);
    temp += Number(moodBias.temperature || 0);
    topK += Number(moodBias.topK || 0);
    rep += Number(moodBias.rep || 0);
  }

  // 可选的确定性抖动（默认 0，不随机；需要变化就传 variation seed）
  if (Number(variation)) {
    const rnd = mulberry32(variation);
    speed *= 1 + (rnd() - 0.5) * 0.05;
    temp += (rnd() - 0.5) * 0.08;
  }

  if (explicit && typeof explicit === 'object') {
    if (explicit.speed_factor != null) speed = Number(explicit.speed_factor);
    if (explicit.temperature != null) temp = Number(explicit.temperature);
    if (explicit.top_k != null) topK = Number(explicit.top_k);
    if (explicit.repetition_penalty != null) rep = Number(explicit.repetition_penalty);
  }

  // 断句优先级：config 显式指定 > style 指定 > 按长度自适应
  const split = splitPref || (styleParams && styleParams.split) || (s.length <= 70 ? 'cut0' : 'cut1');
  return {
    synth: {
      speed_factor: Number(clamp(speed, 0.6, 1.45).toFixed(3)),
      temperature: Number(clamp(temp, 0.6, 1.1).toFixed(3)),
      top_k: Math.round(clamp(topK, 5, 30)),
      top_p: clamp(Number(topP) || 0.95, 0.5, 1),
      repetition_penalty: Number(clamp(rep, 1, 1.5).toFixed(2)),
      text_split_method: split,
    },
    meta: { intent: intentName, style: Boolean(styleParams), mood, variation: Number(variation) || 0 },
  };
}
