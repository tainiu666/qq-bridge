// 提示词美术指导：按场景意图补短句，保留原有权重与角色词；纯 ESM，无 IO。
// directPrompt({ prompt, negative, base, brief, style, locked, edit, enhance })
//   → { prompt, negative, notes, checklist }；notes/checklist 为中文字符串数组。
// 仅在 enhance 为真且未 locked/edit 时改写；其余情况原样返回，只给建议。

const CJK = /[\u3400-\u9fff]/;
const norm = s => String(s || '').toLowerCase().replace(/[\s,，、;；。.!！?？()（）:：]+/g, '');
const shown = (text, clause) => !!clause && norm(text).includes(norm(clause));
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function targetOf(base, style, text) {
  const s = `${base ?? ''} ${style ?? ''}`.toLowerCase();
  if (/qwen|千问/.test(s)) return 'qwen21';
  if (/illustrious|sdxl|hq2|光辉|animagine|pony|noob/.test(s)) return 'illustrious';
  if (/中文|chinese/.test(s)) return 'qwen21';
  if (/英文|english/.test(s)) return 'illustrious';
  if (/写实|真人|摄影|photo|realistic/.test(s)) return 'qwen21';
  if (/二次元|动漫|插画|anime|illustration|cel/.test(s)) return 'illustrious';
  return CJK.test(text) ? 'qwen21' : 'illustrious';
}

// 空提示词时用场景意图作底，只去掉开头的请求语气词。
function briefPrompt(brief) {
  return String(brief || '').trim().replace(/^(?:请|麻烦)?\s*(?:帮我|帮忙|给我|替我)?\s*(?:(?:绘制|生成|做|出|来)(?:一下)?\s*(?:一张|一幅|一个)?|画(?:一下)?\s*(?:(?:一张|一幅|一个)\s*|(?=[\s,，:：]|$|大肥鱼|鱼鱼|你|自己|[a-zA-Z])))\s*/, '').trim();
}

function appendClause(prompt, clause, target) {
  if (!clause) return prompt;
  if (!prompt) return clause;
  if (target === 'qwen21') {
    const sep = /[，,、；;。！？!?]$/.test(prompt) ? '' : '，';
    return prompt + sep + clause;
  }
  return prompt + (/,$/.test(prompt) ? ' ' : ', ') + clause;
}

function appendNeg(neg, terms, target) {
  const sep = target === 'qwen21' ? '，' : ', ';
  const add = terms.join(sep);
  const trimmed = String(neg || '').replace(/[，,、;；\s]+$/, '');
  return trimmed ? trimmed + sep + add : add;
}

function negativeHas(neg, term) {
  if (!neg) return false;
  if (CJK.test(term)) return neg.includes(term);
  const t = term.toLowerCase();
  if (t.includes(' ')) return neg.toLowerCase().includes(t);
  return new RegExp(`\\b${esc(t)}s?\\b`, 'i').test(neg);
}

const PERSON = /人物|人像|女孩|女人|女性|男孩|男人|男性|少女|少年|女士|男士|模特|角色|行人|路人|情侣|撑伞|她|他|\b(?:\d+\s*)?(?:girls?|boys?|women|woman|men|man|person|people|lady|gentleman|traveler|model|portrait|couple|figure)\b/i;
const NO_PERSON = /no\s+(?:people|humans?|persons?|figures?)|\bempty\b|无人|没有人|空镜/i;
const SUN = /墨镜|太阳镜|太阳眼镜|蛤蟆镜|\b(?:sunglasses|shades)\b/i;
const BIRD = /鸟|乌鸦|鹦鹉|鸽子|猫头鹰|\b(?:birds?|crows?|ravens?|parrots?|pigeons?|owls?|sparrows?|doves?)\b/i;
const PERCH = /\bperched\b/i;
const SUN_HEAD = /(?:墨镜|太阳镜|sunglasses|shades)[^。.;；,，]{0,24}(?:架在|搁在|别在|停在|头顶|头上|发间|发上|hair|head|top)|(?:头顶|头上|发间|发上|on top of (?:the |her |his |their )?head|in (?:the |her |his |their )?hair)[^。.;；,，]{0,24}(?:墨镜|太阳镜|sunglasses|shades)/i;
const PROP = /伞|杯|花|扇|书|笔|剑|刀|杖|篮|包|箱|盒|灯|手机|相机|钥匙|礼物|盘|碗|勺|枝|茎|袋|帽|镜|吉他|琴|笛|烟|道具|扫把|拖把|\b(?:umbrella|cup|mug|glass|bouquet|flowers?|fan|book|pen|sword|blade|staff|cane|basket|bag|box|gift|lamp|phone|camera|key|bowl|plate|spoon|bottle|hat|guitar|instrument|broom|prop)\b/i;
const HAND_ACTION = /手持|手拿|手握|手捧|拿着|端着|撑着?|握(?!拳)|托住|托着|捧着|递(?:给|出|来)?|接过|举起|指向|牵手|\b(?:holding|holds?|grip(?:s|ping)?|grasp(?:s|ing)?|carrying|handing|offering|receiving|cradling)\b(?!\s+(?:hands?|breath|still)\b)/i;
const HAND_SIDE = /左手|右手|左右手|双手|单手|\b(?:left|right)[- ]?(?:hand|palm)\b|\bleft and right hands?\b|\bboth hands?\b|\b(?:one|single) hand\b/i;
const HAND_CONTACT = /手指|指尖|指腹|掌心|手掌|接触|贴合|握住|托住|握柄|扇柄|伞柄|杯柄|花茎|把柄|\b(?:fingers?|fingertips?|palm)\b|\b(?:hand|palm|fingers?)\s+(?:on|around|under|against|over)\b|\b(?:gripping|grasping|holding)\s+(?:the|a|by)\b|\b(?:in contact|touching|resting on)\b/i;
const LIGHT_TRIGGER = /主光|光源|光线|灯光|阳光|月光|烛光|侧光|逆光|顶光|底光|轮廓光|打光|布光|补光|柔光|自然光|暖光|冷光|窗光|晨光|夕照|照明|光晕|背光|\b(?:light(?!\s+(?:blue|green|gr[ae]y|brown|pink|purple|yellow|colou?r|weight|beige|lavender|duty|ly))\b|lighting|backlit|backlighting|rim[- ]?light|glow|shadow\w*|illuminat\w*|sunlight|moonlight|lamplight|lantern|candlelight|neon)\b/i;
const LIGHT_DIR = /(?:左上方|右上方|左前方|右前方|左后方|右后方|左侧|右侧|左面|右面|顶部|上方|下方|背后|窗外|正面|头顶)[^，。；,;]{0,6}(?:照|打|射|来|光)|(?:主光|灯光|阳光|月光|烛光|窗光|光线|照明)[^，。；,;]{0,8}(?:从左|从右|从上|从下|从背|从窗|来自左|来自右|来自上|斜射|侧照|直射|逆光|背光|顶光)|(?:侧光|逆光|侧逆光|顶光|底光|轮廓光|背光|顺光|斜光|窗光|夕照)|\b(?:from|through)\s+(?:the\s+)?(?:left|right|above|upper|behind|side|window|ceiling|top)\b|\b(?:upper|lower)[- ](?:left|right)\b|\b(?:left|right|top|side|overhead|window|back|rim|key)[- ]?(?:light|lighting|lit)\b|\b(?:backlit|backlighting|side[- ]?lit|top[- ]?lit|rim[- ]?lit|key light|fill light)\b/i;
const VOLUME = /体积光|丁达尔|光束|光柱|光雾|\b(?:volumetric\s+(?:light|lighting|rays?)|god rays?|light\s+(?:beams?|shafts?|rays?)|crepuscular|sunbeams?|rays of light)\b/i;
const REFLECT = /反光|倒影|倒映|高光|镜面|反射|光泽|\b(?:reflections?|reflecting|reflect(?:s|ed|ive)?|specular|highlights?|glossy|gloss|sheen|mirror[- ]like)\b/i;
const MATERIAL = /材质|质感|纹理|布料|面料|丝绸|绸缎|缎面|皮革|金属|木质|木纹|陶瓷|玻璃|皮肤质感|哑光|毛绒|蕾丝|织纹|\b(?:texture|material|fabric|cloth|silk|satin|velvet|leather|metal|wood(?:en)?|ceramic|glass|lace|knit|linen|matte|skin texture|grain)\b/i;
const MATERIAL_DONE = /纹理|质感|织纹|褶皱|哑光|光泽|高光|反光|柔光|细腻|\b(?:texture|textured|grain|weave|sheen|matte|glossy|highlights?|specular|reflections?)\b/i;
const DOF = /景深|虚化|背景模糊|焦外|散景|背景.{0,4}(?:糊|模糊)|\b(?:depth of field|dof|bokeh|blurred background|background blur|out of focus|shallow focus)\b/i;
const RAIN_NIGHT = /夜雨|雨夜|(?:夜晚|夜间|夜色|夜幕|\bnight(?:time)?\b).{0,16}(?:雨|\brain\b)|(?:雨|\brain\b).{0,16}(?:夜晚|夜间|夜色|夜幕|\bnight(?:time)?\b)|\brainy night\b|\bnight rain\b/i;
const BUSY_BG = /背景.{0,8}(?:抢|太亮|喧宾夺主|抢戏|压过)|(?:抢|盖过).{0,6}主体|background.{0,16}(?:too busy|distract\w*|overpower\w*|steal\w*)/i;

const CUES = [
  {
    key: 'frame',
    check: '核对画面四周留白，高头饰、头顶与道具没有被裁切。',
    test: t => /留白|余量|呼吸空间|贴边|裁切|边距|高头饰|全身|从头到脚|headroom|negative space|breathing room|margin|cropped|cropping|cut off|space above|full[- ]?body|head[- ]to[- ]toe/i.test(t),
    build: ({ text, prompt }) => {
      const tall = /高头饰|高冠|凤冠|头冠|冠冕|发冠|高耸.{0,4}(?:头饰|发饰)|大(?:型)?头饰|\b(?:tall|high|large|big)\s+(?:headpiece|headdress|headwear|crown)|\b(?:headpiece|headdress)\b|\bcrown\b/i.test(text);
      const full = /全身|从头到脚|\bfull[- ]?body\b|\bhead[- ]to[- ]toe\b/i.test(text);
      const cover = tall || full
        ? /留边|完整入镜|不贴边|不裁切|头顶.{0,6}(?:留白|留空间|空间|余量)|脚下.{0,6}留|headroom|space (?:above|below|around)|fully in (?:the )?frame|no tight crop/i
        : /留白|留边|余量|呼吸空间|完整入镜|不贴边|不裁切|headroom|negative space|breathing room|space (?:above|around|below)|fully in (?:the )?frame|no tight crop/i;
      if (cover.test(prompt)) return null;
      if (tall && full) return { zh: '头顶与脚下留边，高头饰完整入镜', en: 'extra headroom and space below the feet, tall headpiece fully in frame', label: '头顶与脚下留白、高头饰完整入镜' };
      if (tall) return { zh: '头顶多留空间，高头饰完整入镜', en: 'extra headroom above, tall headpiece fully in frame', label: '头顶留白与高头饰完整入镜' };
      if (full) return { zh: '头顶与脚下留边，全身完整入镜', en: 'full body in frame, headroom and space below the feet', label: '全身留白与头顶脚下留边' };
      return { zh: '主体周围留出呼吸空间，不贴边裁切', en: 'breathing room around the subject, no tight cropping', label: '主体周围留白、不贴边裁切' };
    },
  },
  {
    key: 'hands',
    check: '放大核对左右手与道具：按人物自身左右区分，手指或掌心确实接触道具。',
    test: t => HAND_ACTION.test(t) && PROP.test(t),
    build: ({ prompt }) => {
      const side = HAND_SIDE.test(prompt);
      const contact = HAND_CONTACT.test(prompt);
      if (side && contact) return null;
      if (side) return { zh: '手指与掌心贴合道具，接触点明确', en: 'fingers and palm in contact with the prop', label: '手指与道具的接触点' };
      return { zh: '左右手分工清楚，手指贴合道具表面', en: 'clear left and right hand placement, fingers resting on the prop', label: '左右手分工与道具接触点' };
    },
  },
  {
    key: 'fan',
    check: '核对折扇颜色、握点和展开的扇骨。没有展开、变成细杆或被饰件替代时，下一版把握扇动作和扇面移到角色词之后。',
    test: t => /折扇|折叠扇|纸扇|\b(?:folding fan|hand fan|paper fan)\b/i.test(t) && !/合拢|闭合|收拢|收起|合上|\b(?:closed|folded)\s+(?:folding\s+)?fan\b|\bfan (?:is )?(?:closed|folded|shut)\b/i.test(t),
    build: ({ prompt }) => {
      const open = /扇骨|扇面|扇形|展开的折扇|折扇展开|扇柄|\bfan[- ]?shaped\b|\bfan (?:leaf|ribs?|blades?)\b|\bribs? (?:of|on) (?:the )?fan\b|\bfan handle\b/i.test(prompt);
      const res = { label: '折扇展开的扇面与扇骨', negZh: ['长杆', '棍棒', '扇面缺失'], negEn: ['stick', 'pole', 'rod', 'missing fan leaf'] };
      if (!open) { res.zh = '展开的折扇，扇面与扇骨清晰，握住扇柄'; res.en = 'open folding fan with visible fan-shaped leaf and ribs, held by the handle'; }
      return res;
    },
  },
  {
    key: 'sunglasses',
    check: '核对头顶只有墨镜，没有鸟、羽毛或多余动物。',
    test: t => !BIRD.test(t) && SUN.test(t) && (PERCH.test(t) || SUN_HEAD.test(t)),
    build: ({ prompt }) => {
      const placed = /(?:resting|sitting|placed|lying|tucked|set)(?::[\d.]+)?\)?\s+(?:on|atop|in)\s+(?:top of\s+)?(?:the\s+|her\s+|his\s+|their\s+)?(?:head|hair)|架在头顶|搁在头顶|别在头顶|头顶.{0,4}(?:墨镜|太阳镜)|(?:墨镜|太阳镜).{0,6}(?:头顶|头上)|on top of (?:the|her|his|their) head|in (?:the|her|his|their) hair/i.test(prompt);
      const res = { label: '墨镜架在头顶的位置描述', negZh: ['鸟'], negEn: ['bird'] };
      if (!placed) { res.zh = '墨镜架在头顶'; res.en = 'sunglasses resting on top of the head'; }
      return res;
    },
  },
  {
    key: 'material',
    check: '放大核对指定材质的纹理、光泽与高光。',
    test: t => MATERIAL.test(t),
    build: ({ text, prompt }) => {
      if (MATERIAL_DONE.test(prompt)) return null;
      const pick = [
        [/丝绸|绸缎|缎面|\b(?:silk|satin)\b/i, '绸缎褶皱处有柔和反光', 'soft sheen along the satin folds', '绸缎织物的褶皱反光'],
        [/皮革|皮衣|\bleather\b/i, '皮革细腻纹理与柔和高光', 'fine leather grain with soft highlights', '皮革纹理与柔和高光'],
        [/金属|银饰|金饰|铜|\b(?:metal|metallic|gold|silver|brass|steel)\b/i, '金属表面有清晰高光', 'crisp highlights on the metal surface', '金属表面的清晰高光'],
        [/木质|木纹|\b(?:wood|wooden)\b/i, '木纹清晰可见', 'visible wood grain', '木纹材质细节'],
        [/陶瓷|釉面|\bceramic\b/i, '釉面有柔和高光', 'soft glaze highlights', '陶瓷釉面高光'],
        [/玻璃|\bglass\b/i, '玻璃边缘有清晰折射与高光', 'clear refraction and highlights on the glass', '玻璃折射与高光'],
        [/蕾丝|\blace\b/i, '蕾丝花纹清晰，边缘细腻', 'intricate lace pattern, delicate edges', '蕾丝花纹与边缘'],
        [/布料|面料|棉|麻|\b(?:fabric|cloth|linen|cotton|knit)\b/i, '布料织纹清晰', 'visible fabric weave', '布料织纹'],
      ].find(([re]) => re.test(text));
      if (pick) return { zh: pick[1], en: pick[2], label: pick[3] };
      return { zh: '材质纹理清晰', en: 'clear material texture', label: '材质纹理细节' };
    },
  },
  {
    key: 'reflection',
    check: '核对反光落在对应材质上，方向和光源一致，高光不过曝。',
    test: t => REFLECT.test(t),
    build: ({ text, prompt }) => {
      if (REFLECT.test(prompt)) return null;
      const pick = [
        [/雨|湿地|水洼|\b(?:rain|wet|puddle)\b/i, '湿地面倒映灯光', 'wet ground reflecting the lights', '湿地面倒影反光'],
        [/绸缎|丝绸|缎面|\b(?:silk|satin)\b/i, '绸缎褶皱处有柔和反光', 'soft sheen along the satin folds', '绸缎褶皱的柔和反光'],
        [/金属|银饰|金饰|铜|\b(?:metal|metallic|gold|silver|brass|steel)\b/i, '金属表面有清晰高光', 'crisp specular highlights on metal', '金属表面的清晰高光'],
      ].find(([re]) => re.test(text));
      if (pick) return { zh: pick[1], en: pick[2], label: pick[3] };
      return { zh: '受光面有清晰反光', en: 'clear reflections on the lit surfaces', label: '受光面的反光层次' };
    },
  },
  {
    key: 'light',
    check: '核对主光方向与受光面、暗部反光一致，光源不抢主体。',
    test: t => LIGHT_TRIGGER.test(t),
    build: ({ prompt }) => LIGHT_DIR.test(prompt) ? null : { zh: '主光从左上方照入，暗部有柔和反光', en: 'key light from upper left, soft fill reflection in the shadows', label: '主光方向与暗部反光（默认左上，可按原意改方向）' },
  },
  {
    key: 'volume',
    check: '核对体积光束方向与光源一致，薄雾没有遮住主体。',
    test: t => VOLUME.test(t),
    build: ({ prompt }) => VOLUME.test(prompt) ? null : { zh: '薄雾中透出清晰光束', en: 'visible light shafts through thin mist', label: '体积光束与薄雾介质' },
  },
  {
    key: 'dof',
    check: '核对景深符合要求：主体清晰，背景虚化自然。',
    test: t => DOF.test(t),
    build: ({ prompt }) => /景深|虚化|焦外|散景|\b(?:depth of field|dof|bokeh|blurred background|background blur|out of focus|shallow focus)\b/i.test(prompt) ? null : { zh: '浅景深，主体清晰', en: 'shallow depth of field, sharp subject', label: '浅景深与主体清晰' },
  },
  {
    key: 'background',
    check: '核对雨夜背景、雨丝与灯光没有盖过主体和脸部。',
    test: t => (RAIN_NIGHT.test(t) && PERSON.test(t) && !NO_PERSON.test(t)) || BUSY_BG.test(t),
    build: ({ text, prompt }) => {
      if (/低对比|不抢|压暗.{0,6}背景|背景.{0,6}(?:虚化|柔和|压暗|弱化)|low[- ]contrast|muted background|subdued background|subject stands out|background.{0,20}(?:soft|blurred|muted|subdued)/i.test(prompt)) return null;
      if (RAIN_NIGHT.test(text)) return { zh: '雨夜背景低对比，灯光柔和，不抢主体', en: 'low-contrast rainy night background, soft lights, subject stands out', label: '雨夜背景低对比、不抢主体' };
      return { zh: '背景低对比，主体清晰突出', en: 'low-contrast background, subject stands out', label: '背景低对比、突出主体' };
    },
  },
];

export function directPrompt(input = {}) {
  const opts = input && typeof input === 'object' ? input : {};
  const rawPrompt = opts.prompt == null ? '' : String(opts.prompt);
  const rawNegative = opts.negative == null ? '' : String(opts.negative);
  const brief = opts.brief == null ? '' : String(opts.brief);
  const style = opts.style == null ? '' : String(opts.style);
  const locked = !!opts.locked;
  const edit = !!opts.edit;
  const enhance = !!opts.enhance;
  const keep = locked || edit || !enhance;
  const text = `${brief}\n${rawPrompt}`.trim();
  const target = targetOf(opts.base, style, rawPrompt || brief);
  const zh = target === 'qwen21';
  const notes = [];
  const checklist = [];

  if (locked) notes.push('已锁定：提示词与负向保持原样，仅提供建议。');
  else if (edit) notes.push('局部编辑：提示词与负向保持原样，仅提供建议。');
  else if (!enhance) notes.push('未开启增强：提示词与负向保持原样，仅提供建议。');

  if (!rawPrompt.trim() && !brief.trim() && !rawNegative.trim()) {
    notes.push('提示词和场景意图都为空：请至少给出主体、动作与景别。');
    return { prompt: rawPrompt, negative: rawNegative, notes, checklist: ['补充主体、动作、景别与画面氛围后再出图。'] };
  }

  let outPrompt = rawPrompt;
  let outNegative = rawNegative;
  let changed = false;

  // 墨镜 perched 易让模型联想到鸟：保留权重语法，只换单词。
  const sunCtx = !BIRD.test(text) && SUN.test(text) && (PERCH.test(text) || SUN_HEAD.test(text));
  if (sunCtx && PERCH.test(outPrompt)) {
    if (keep) notes.push('建议把 perched 改为 resting，避免墨镜描述生成鸟。');
    else {
      const next = outPrompt.replace(/\bperched\b(?=[^。,.;；]{0,28}(?:head|hair|头顶|头上|发))|\bperched\b(?=\s*[:：]?[\d.]*\)?\s*(?:on|atop|in)\s+(?:the |her |his |their )?(?:head|hair|top))/gi, m => (m[0] === m[0].toUpperCase() ? 'Resting' : 'resting'));
      if (next !== outPrompt) { outPrompt = next; changed = true; notes.push('已把 perched 改为 resting，避免墨镜描述生成鸟。'); }
    }
  }

  // 空提示词时按场景意图编写；其余情况只追加缺项，不改原文。
  if (!rawPrompt.trim() && brief.trim()) {
    if (keep) notes.push('场景意图已收到，开启增强后会据此编写提示词。');
    else {
      const base = briefPrompt(brief);
      if (base) { outPrompt = base; changed = true; notes.push('已按场景意图编写提示词。'); }
    }
  }

  const suggestedClauses = new Set();
  const suggestedNeg = new Set();
  for (const cue of CUES) {
    if (!cue.test(text) || checklist.includes(cue.check)) continue;
    checklist.push(cue.check);
    const res = cue.build({ text, prompt: outPrompt, negative: outNegative, target });
    if (!res) continue;
    const clause = zh ? res.zh : res.en;
    const negTerms = zh ? (res.negZh || []) : (res.negEn || []);
    const negMissing = negTerms.filter(term => !negativeHas(outNegative, term));
    const clauseMissing = !!clause && !shown(outPrompt, clause);

    if (keep) {
      let say = false;
      if (clauseMissing && !suggestedClauses.has(norm(clause))) { suggestedClauses.add(norm(clause)); say = true; }
      const freshNeg = negMissing.filter(t => !suggestedNeg.has(t.toLowerCase()));
      freshNeg.forEach(t => suggestedNeg.add(t.toLowerCase()));
      if (say || freshNeg.length) {
        notes.push('建议补充：' + (say ? res.label : '') + (say && freshNeg.length ? '；' : '') + (freshNeg.length ? '负向补 ' + freshNeg.join('、') : '') + '。');
      }
      continue;
    }

    let addedClause = false;
    if (clauseMissing) { outPrompt = appendClause(outPrompt, clause, target); addedClause = true; }
    const addedNeg = negMissing;
    if (addedNeg.length) outNegative = appendNeg(outNegative, addedNeg, target);
    if (addedClause || addedNeg.length) changed = true;
    if (addedClause && addedNeg.length) notes.push('已补充：' + res.label + '；负向补 ' + addedNeg.join('、') + '。');
    else if (addedClause) notes.push('已补充：' + res.label + '。');
    else if (addedNeg.length) notes.push('已补充负向：' + addedNeg.join('、') + '。');
  }

  if (!keep && !changed) notes.push('未发现需要补充的要点，提示词与负向保持不变。');
  if (keep && notes.length === 1) notes.push('未发现需要补充的要点。');

  const sample = rawPrompt.trim() || brief.trim();
  if (sample && zh && !CJK.test(sample)) notes.push('千问以中文自然句为主，当前描述不是中文；新增约束用中文，主体描述建议改写成中文。');
  if (sample && !zh && CJK.test(sample)) notes.push('光辉以英文短标签为主，当前描述含中文；新增约束用英文，主体描述建议改写成英文。');

  if (/黑色?手套|\bblack (?:leather )?glov(?:es?|ed)\b/i.test(text)) {
    checklist.push('黑手套看手背大面积底色，区分黑、暗紫、酒红和局部彩色高光。看不清就标未知。');
  }
  if (!checklist.length) checklist.push('核对主体、景别、动作与正负向一致，再提交出图。');
  return { prompt: outPrompt, negative: outNegative, notes, checklist };
}
