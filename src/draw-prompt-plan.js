// Prompt planning, tag hints, natural-language cloud rewriting and quality checks.
// Pure functions, no IO. Callers may pass tagItems loaded from refs/anime/anime-zh.json.
import { directPrompt } from './draw-director.js';
import { planPrompt } from './draw-feedback.js';
import { inspectDrawPrompt } from './draw-prompt.js';

const CJK = /[\u3400-\u9fff]/;
const cleanText = (v, max = 4000) => (typeof v === 'string' || typeof v === 'number')
  ? String(v).replace(/\s+/g, ' ').trim().slice(0, max) : '';
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const normTag = s => String(s || '').toLowerCase()
  .replace(/^\(+|\)+$/g, '')
  .replace(/^\s*\[([^\]]+)\]\s*$/, '$1')
  .replace(/:\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*$/, '')
  .replace(/[_]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

function hasTerm(text, term) {
  const t = normTag(term);
  if (!t) return false;
  const hay = String(text || '').toLowerCase().replace(/_/g, ' ');
  if (/^[\x20-\x7e]+$/.test(t)) {
    return new RegExp('(^|[^a-z0-9])' + escapeRe(t) + '($|[^a-z0-9])', 'i').test(hay);
  }
  return hay.includes(t);
}

function splitTags(text) {
  const out = [];
  let buf = '', depth = 0;
  for (const ch of String(text || '')) {
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    if (depth === 0 && /[,，、;；\n]/.test(ch)) {
      if (buf.trim()) out.push(buf.trim());
      buf = '';
    } else buf += ch;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

function dedupeTags(text) {
  const seen = new Set();
  const out = [];
  for (const raw of splitTags(text)) {
    const key = normTag(raw);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(raw);
  }
  return out.join(', ');
}

const LOCAL_PARAM_RE = /\b(?:steps|cfg|sampler|scheduler|hires(?:_scale|_denoise|_steps)?|denoise|seed|ckpt|unet|clip|vae|lora_default_weight)\s*[:=]\s*[^\s,，;；]+/gi;
const CLI_FLAG_RE = /(?:^|\s)--[a-zA-Z][\w-]*(?:=\S+|\s+\S+)?/g;
const LORA_PREFIX_RE = /(^|[,\s，])lora:\s*[^,，;；\n]+/gi;

function cleanLocalSyntax(text, target) {
  let out = String(text || '');
  out = out.replace(LORA_PREFIX_RE, '$1 ');
  out = out.replace(CLI_FLAG_RE, ' ');
  out = out.replace(LOCAL_PARAM_RE, ' ');
  if (target === 'cloud') {
    out = out.replace(/\(([^()]+?):[+-]?(?:\d+(?:\.\d*)?|\.\d+)\)/g, '$1');
    out = out.replace(/\b[^\s,，;；]+\.safetensors\b/gi, '');
  }
  return out.replace(/\s+/g, ' ').replace(/\s+([,，。；;])/g, '$1').replace(/([,，;；])\s*[,，;；]+/g, '$1 ').trim();
}

const QUALITY_NOISE_RE = /^(?:masterpiece|best quality|amazing quality|very aesthetic|absurdres|highres|ultra[- ]detailed|highly detailed|extremely detailed|8k|4k|hdr|sharp focus|perfect lighting)$/i;

function cleanCloudPrompt(text) {
  const parts = splitTags(cleanLocalSyntax(text, 'cloud'));
  const kept = [];
  for (const part of parts) {
    const bare = normTag(part);
    if (!bare || QUALITY_NOISE_RE.test(bare)) continue;
    kept.push(part.replace(/^\(+|\)+$/g, '').trim());
  }
  const hasZh = CJK.test(kept.join(' '));
  return { text: kept.join(hasZh ? '，' : ', '), removedQuality: parts.length - kept.length };
}

function prependTerms(prompt, terms) {
  const missing = [];
  for (const term of terms || []) {
    const t = cleanText(term, 120);
    if (!t || hasTerm(prompt, t)) continue;
    missing.push(t);
  }
  if (!missing.length) return { prompt, added: [] };
  return { prompt: prompt ? missing.join(', ') + ', ' + prompt : missing.join(', '), added: missing };
}

function resolveTarget(input) {
  const raw = String(input.target || input.base || '').trim().toLowerCase();
  if (['cloud', '云端', 'generate_image', 'edit_image'].includes(raw)) return 'cloud';
  if (['qwen', 'qwen21', '千问'].includes(raw)) return 'qwen21';
  if (['illustrious', 'ill', 'sdxl', '光辉', 'local'].includes(raw)) return 'illustrious';
  const style = `${input.style || ''}`.toLowerCase();
  if (/qwen|千问/.test(style)) return 'qwen21';
  if (/illustrious|光辉|sdxl/.test(style)) return 'illustrious';
  if (raw === 'auto' || !raw) {
    const sample = `${input.brief || ''} ${input.prompt || ''}`;
    if (/云端|cloud/i.test(sample)) return 'cloud';
    return CJK.test(sample) ? 'qwen21' : 'illustrious';
  }
  return 'illustrious';
}

// ---------------------------------------------------------------------------
// Local tag dictionary (refs/anime/anime-zh.json) helpers
// ---------------------------------------------------------------------------
const TAG_MAP_CACHE = new WeakMap();

function tagMaps(tagItems) {
  if (!Array.isArray(tagItems) || !tagItems.length) return null;
  if (TAG_MAP_CACHE.has(tagItems)) return TAG_MAP_CACHE.get(tagItems);
  const forward = [];
  const reverse = new Map();
  const seenZh = new Set();
  for (const item of tagItems) {
    if (!item || typeof item !== 'object') continue;
    const zh = cleanText(item['名称'] || item.name || '', 80).replace(/[（(].*$/, '').trim();
    const tag = cleanText(item['标签'] || item.tag || '', 160);
    const mode = cleanText(item['模式'] || item.mode || '', 20);
    if (!zh || !tag || zh.length < 2) continue;
    const key = zh.toLowerCase() + '|' + normTag(tag);
    if (!seenZh.has(key)) {
      seenZh.add(key);
      forward.push({ zh, tag, mode });
    }
    // Reverse lookup uses the primary (first) tag token so generic secondary tags don't collide.
    const primary = normTag(tag.split(/[,，]/)[0] || tag);
    if (primary && !reverse.has(primary)) reverse.set(primary, zh);
  }
  forward.sort((a, b) => b.zh.length - a.zh.length);
  const maps = { forward, reverse, items: tagItems };
  TAG_MAP_CACHE.set(tagItems, maps);
  return maps;
}

function tagHints(prompt, target, maps) {
  if (!maps) return { toEnglish: [], toChinese: [] };
  const text = String(prompt || '');
  const toEnglish = [];
  const covered = new Uint8Array(text.length);
  for (const row of maps.forward) {
    if (toEnglish.length >= 16) break;
    let at = text.indexOf(row.zh);
    while (at >= 0) {
      const end = at + row.zh.length;
      let overlap = false;
      for (let i = at; i < end; i++) if (covered[i]) { overlap = true; break; }
      if (!overlap) {
        for (let i = at; i < end; i++) covered[i] = 1;
        if (!hasTerm(text, row.tag) && !toEnglish.some(x => normTag(x.tag) === normTag(row.tag))) {
          toEnglish.push({ zh: row.zh, tag: row.tag, mode: row.mode });
        }
        break;
      }
      at = text.indexOf(row.zh, at + 1);
    }
  }
  const toChinese = [];
  if (target === 'qwen21') {
    const seen = new Set();
    for (const part of splitTags(text)) {
      const k = normTag(part);
      const zh = maps.reverse.get(k);
      if (!zh || seen.has(k)) continue;
      seen.add(k);
      toChinese.push({ tag: cleanText(part, 120), zh });
      if (toChinese.length >= 16) break;
    }
  }
  return { toEnglish, toChinese };
}

// ---------------------------------------------------------------------------
// Cloud natural-language rewrite
// ---------------------------------------------------------------------------
const COMMON_ZH = {
  '1girl': '一个女孩', '1boy': '一个男孩', '2girls': '两个女孩', '2boys': '两个男孩',
  solo: '单人', girl: '女孩', boy: '男孩', woman: '女性', man: '男性', person: '人物', people: '人群',
  standing: '站立', sitting: '坐着', lying: '躺着', kneeling: '跪着', walking: '行走', running: '奔跑', jumping: '跳跃',
  'looking at viewer': '看向镜头', 'looking away': '看向别处', smile: '微笑', crying: '哭泣',
  'holding umbrella': '撑着伞', 'holding bouquet': '捧着花束', 'holding a fan': '拿着折扇',
  'holding hands': '牵着手', 'holding cup': '拿着杯子', 'holding book': '拿着书',
  rain: '雨', night: '夜晚', 'night street': '夜晚街道', street: '街道', 'rainy street': '雨中的街道',
  'flower shop': '花店', forest: '森林', beach: '海边', ocean: '海洋', room: '房间', bedroom: '卧室',
  window: '窗边', 'train platform': '火车站台', station: '车站', city: '城市', mountain: '山', sky: '天空',
  'red coat': '红色外套', 'white dress': '白色连衣裙', 'black dress': '黑色连衣裙', 'white shirt': '白色衬衫',
  'red dress': '红色连衣裙', 'blue skirt': '蓝色裙子', 'school uniform': '校服', 'maid outfit': '女仆装',
  'long hair': '长发', 'short hair': '短发', 'twintails': '双马尾', 'ponytail': '马尾辫', 'braid': '麻花辫',
  'blue eyes': '蓝色眼睛', 'red eyes': '红色眼睛', 'green eyes': '绿色眼睛', 'purple eyes': '紫色眼睛',
  'full body': '全身', 'upper body': '半身', 'waist up': '腰上', 'close-up': '特写', portrait: '肖像',
  'medium shot': '中景', 'wide shot': '远景', 'from above': '俯拍', 'from below': '仰拍',
  'soft light': '柔和的光线', 'sunlight': '阳光', 'side light': '侧光', 'backlit': '逆光',
  'rim light': '轮廓光', 'warm light': '暖色光', 'cool light': '冷色光', 'shadow': '阴影',
  anime: '二次元动漫风格', illustration: '插画', photo: '写实照片', realistic: '写实风格',
  watercolor: '水彩风格', painting: '绘画', cinematic: '电影感', 'depth of field': '浅景深',
  'bokeh': '背景虚化', 'detailed': '细节清晰', 'clean lineart': '干净线稿',
};

const SLOT_RULES = [
  ['framing', /full[- ]?body|upper body|waist up|close[- ]?up|portrait|headshot|medium shot|wide shot|from above|from below|low angle|high angle|全身|半身|特写|近景|中景|远景|俯拍|仰拍|肖像/i],
  ['lighting', /light|lighting|sunlight|moonlight|shadow|backlit|rim light|side light|warm|cool|golden hour|dusk|光|影|照|阳光|月光|逆光|侧光|轮廓光|暖色|冷色/i],
  ['style', /anime|illustration|photo|realistic|watercolor|painting|cel shading|flat color|manga|cinematic|3d render|concept art|二次元|动漫|插画|写实|照片|水彩|油画|平涂|赛璐|漫画|电影感/i],
  ['environment', /background|scene|room|indoor|outdoor|street|rain|night|forest|beach|city|sky|window|station|platform|flower shop|sea|ocean|mountain|背景|场景|房间|室内|户外|街|雨|夜|森林|海边|沙滩|城市|天空|窗|站台|花店/i],
  ['action', /standing|sitting|lying|kneeling|walking|running|jumping|holding|grip|offering|receiving|looking|smil|crying|posing|站|坐|躺|跪|走|跑|跳|拿|握|捧|抱|递|接|看|笑|哭|转身|抬头|低头/i],
  ['outfit', /dress|shirt|coat|skirt|uniform|kimono|bikini|swimsuit|hat|glasses|shoes|boots|gloves|armor|hair|eyes|ears|tail|horns|裙|衣|外套|衬衫|制服|礼服|和服|泳装|帽|眼镜|鞋|袜|发|瞳|耳|尾|角/i],
  ['subject', /girl|boy|woman|man|person|people|character|couple|静物|风景|建筑|产品|猫|狗|女孩|男孩|女性|男性|人物|少女|少年/i],
];

function classifyTag(token) {
  const t = String(token || '');
  for (const [slot, re] of SLOT_RULES) {
    if (re.test(t)) return slot;
  }
  return 'other';
}

function translateTokenToZh(token, maps) {
  const key = normTag(token);
  if (maps && maps.reverse.has(key)) return maps.reverse.get(key);
  if (COMMON_ZH[key]) return COMMON_ZH[key];
  // Color + item fallback ("emerald green dress", "red coat").
  const color = /^(black|white|red|blue|green|yellow|pink|purple|orange|brown|grey|gray|silver|golden|gold|navy|teal|violet|crimson)\b/i.exec(key);
  if (color) {
    const zhColor = { black: '黑色', white: '白色', red: '红色', blue: '蓝色', green: '绿色', yellow: '黄色', pink: '粉色', purple: '紫色', orange: '橙色', brown: '棕色', grey: '灰色', gray: '灰色', silver: '银色', golden: '金色', gold: '金色', navy: '藏青色', teal: '青色', violet: '紫罗兰色', crimson: '深红色' }[color[1].toLowerCase()];
    const rest = key.slice(color[0].length).trim();
    if (zhColor && rest) {
      const restZh = COMMON_ZH[rest] || rest;
      return zhColor + restZh;
    }
  }
  if (CJK.test(token)) return token;
  return key.replace(/\b\w/g, c => c.toUpperCase());
}

function naturalizeCloudPrompt(prompt, brief, maps, forcedLang) {
  const parts = splitTags(prompt).map(p => p.replace(/^\(+|\)+$/g, '').trim()).filter(Boolean);
  if (!parts.length) return null;
  const zh = forcedLang === 'zh' || (forcedLang !== 'en' && CJK.test(brief || prompt));
  const slots = { subject: [], action: [], framing: [], outfit: [], environment: [], lighting: [], style: [], other: [] };
  for (const p of parts) slots[classifyTag(p)].push(p);
  if (zh) {
    const out = [];
    const subject = slots.subject.map(p => translateTokenToZh(p, maps)).join('、');
    const action = slots.action.map(p => translateTokenToZh(p, maps)).join('、');
    if (subject) out.push((action ? '画面主体是' : '画面主体是') + subject + (action ? '，' + action : ''));
    else if (action) out.push(action);
    if (slots.outfit.length) out.push('穿着' + slots.outfit.map(p => translateTokenToZh(p, maps)).join('、'));
    if (slots.framing.length) out.push('采用' + slots.framing.map(p => translateTokenToZh(p, maps)).join('、') + '景别');
    if (slots.environment.length) out.push('背景是' + slots.environment.map(p => translateTokenToZh(p, maps)).join('、'));
    if (slots.lighting.length) out.push('光线为' + slots.lighting.map(p => translateTokenToZh(p, maps)).join('、'));
    if (slots.style.length) out.push('整体呈' + slots.style.map(p => translateTokenToZh(p, maps)).join('、'));
    if (slots.other.length) out.push(slots.other.map(p => translateTokenToZh(p, maps)).join('、'));
    return out.join('，') + '。';
  }
  const out = [];
  if (slots.subject.length) out.push('A scene with ' + slots.subject.map(p => normTag(p)).join(', '));
  if (slots.action.length) out.push(slots.action.map(p => normTag(p)).join(', '));
  if (slots.outfit.length) out.push('wearing ' + slots.outfit.map(p => normTag(p)).join(', '));
  if (slots.framing.length) out.push('shot: ' + slots.framing.map(p => normTag(p)).join(', '));
  if (slots.environment.length) out.push('set in ' + slots.environment.map(p => normTag(p)).join(', '));
  if (slots.lighting.length) out.push('lit by ' + slots.lighting.map(p => normTag(p)).join(', '));
  if (slots.style.length) out.push('style: ' + slots.style.map(p => normTag(p)).join(', '));
  if (slots.other.length) out.push('details: ' + slots.other.map(p => normTag(p)).join(', '));
  return out.join('. ') + '.';
}

// ---------------------------------------------------------------------------
// Token budget / weight syntax checks
// ---------------------------------------------------------------------------
export function estimatePromptTokens(text) {
  const s = String(text || '');
  if (!s.trim()) return 0;
  let tokens = 0;
  for (const part of splitTags(s)) {
    const cleaned = part.replace(/[()[\]:]/g, ' ').trim();
    if (!cleaned) continue;
    const cjkCount = (cleaned.match(/[\u3400-\u9fff]/g) || []).length;
    const latin = cleaned.replace(/[\u3400-\u9fff]/g, ' ');
    const words = latin.split(/\s+/).filter(Boolean);
    tokens += cjkCount + words.reduce((n, w) => n + Math.max(1, Math.ceil(w.length / 6)), 0);
  }
  return tokens;
}

function lintWeights(prompt) {
  const text = String(prompt || '');
  const notes = [];
  const weights = [];
  const re = /\(([^():]+):([+-]?(?:\d+(?:\.\d*)?|\.\d+))\)/g;
  let m;
  while ((m = re.exec(text))) {
    const value = Number(m[2]);
    weights.push({ tag: m[1].trim(), value });
  }
  if (weights.length) {
    const tooHigh = weights.filter(w => w.value > 1.5);
    if (tooHigh.length) notes.push('权重过高：' + tooHigh.slice(0, 3).map(w => w.tag + ':' + w.value).join('、') + '（建议 ≤1.2~1.3，过高会糊或崩细节）。');
    const zero = weights.filter(w => w.value === 0);
    if (zero.length) notes.push('存在权重 0 的标签，直接从提示词删掉更干净。');
    if (weights.length > 6) notes.push('加权标签较多（' + weights.length + ' 个），建议只保留 1~3 个最关键约束。');
  }
  const opens = (text.match(/\(/g) || []).length;
  const closes = (text.match(/\)/g) || []).length;
  if (opens !== closes) notes.push('括号不配对（( ' + opens + ' 个 / ) ' + closes + ' 个），可能破坏权重语法或分组。');
  if (/\(\s*\)/.test(text)) notes.push('存在空括号，删掉以免产生空权重。');
  return notes;
}

function promptOrderNote(prompt, target) {
  const text = String(prompt || '');
  if (!text) return '';
  const idx = (re) => {
    const m = re.exec(text);
    return m ? m.index : -1;
  };
  if (target === 'cloud') {
    const subjectAt = idx(/女孩|男孩|女性|男性|人物|主体|girl|boy|woman|man|person|character|静物|产品|风景/i);
    const bgAt = idx(/背景|环境|街道|森林|海边|房间|background|street|forest|beach|room|scene/i);
    if (subjectAt > 0 && bgAt >= 0 && bgAt < subjectAt) return '云端提示词把背景/环境写在主体之前，建议按「主体与可见特征 → 动作 → 景别 → 服装/道具 → 背景 → 光线 → 画风」重新排序。';
    return '';
  }
  if (target === 'illustrious') {
    const subjectAt = idx(/\b(?:1girl|1boy|solo|girl|boy|woman|man|character)\b/i);
    const bgAt = idx(/\b(?:background|scenery|street|forest|room)\b/i);
    if (subjectAt > 0 && bgAt >= 0 && bgAt < subjectAt) return '光辉提示词主体标签不在最前，建议把主体/人数/景别/动作放在前 75 token，背景和画风后置。';
  }
  return '';
}

// ---------------------------------------------------------------------------
// Scene templates
// ---------------------------------------------------------------------------
export const PROMPT_TEMPLATES = Object.freeze({
  portrait: {
    label: '半身/头像立绘',
    en: 'upper body, looking at viewer, soft rim light, clean lineart, detailed eyes',
    zh: '半身人像，人物看向镜头，轮廓光柔和，眼睛和发丝细节清晰',
    cloud: '人物立绘半身构图，脸和眼睛是焦点，背景简洁低对比，柔和轮廓光，人物与衣料细节清晰',
  },
  full_body: {
    label: '全身立绘',
    en: 'full body, standing, head to toe in frame, feet visible, simple background, soft side light',
    zh: '全身入镜，头顶到脚底完整，留出头脚空间，站姿自然，背景简洁，侧光柔和',
    cloud: '全身人物构图，头顶和脚下都留出空间，鞋和地面投影完整，站姿自然，背景简洁，侧光柔和',
  },
  duo: {
    label: '双人同框',
    en: '2girls, side by side, left girl and right girl, clear separation, medium shot, consistent lighting',
    zh: '两人同框，左侧人物和右侧人物外观动作分开写，站位清楚不融合，中景，光线统一',
    cloud: '两个人同框，说明左侧人物和右侧人物各自的可见特征、动作和服装，中景构图，身体不重叠，光线统一',
  },
  handoff: {
    label: '双人递接道具',
    en: '2people, medium shot, facing each other, one shared prop between them, left person offering with right hand, right person receiving with left hand, both looking at the prop',
    zh: '两人在画面中间交接同一件道具，分别写清左右站位、各自伸出哪只手、握住或托住哪一端，两人视线落在道具上',
    cloud: '两个人面对面，在两人中间递接同一件物品；分别写清左侧人物用哪只手递出、右侧人物用哪只手接住，以及手指或掌心接触物品的具体位置，二人都看向物品，中景',
  },
  rain_night: {
    label: '雨夜街头',
    en: 'rainy night, wet street reflections, soft neon lights, low-contrast background, subject stands out',
    zh: '雨夜街道，地面湿润有倒影，灯光柔和，背景低对比不抢主体',
    cloud: '雨夜的街道，地面有倒影，远处灯光柔和虚化、低对比，背景不抢主体，人物轮廓清晰',
  },
  flower_shop: {
    label: '花店/花海',
    en: 'flower shop entrance, bouquets around, subject in focus, muted background, soft daylight',
    zh: '花店门口，周围花束作为前景和背景，背景对比柔和、主体清晰，自然光',
    cloud: '花店门口或花海环境，花束分布在两侧和前景，主体脸和关键道具清晰，背景对比柔和，自然光',
  },
  indoor_window: {
    label: '室内窗边',
    en: 'indoor, by the window, window light from the side, soft shadows, shallow depth of field, calm mood',
    zh: '室内窗边，窗光从侧面照入，暗部有柔和反光，浅景深，氛围安静',
    cloud: '室内窗边场景，侧面的窗光照亮人物和桌面，暗部保留柔和反光，背景清淡虚化，画面安静自然',
  },
  seaside: {
    label: '海边/沙滩',
    en: 'seaside, beach, ocean horizon, wind in hair, bright daylight, soft reflected light',
    zh: '海边沙滩，海平线远背景，头发被海风轻吹，白天自然光，受光面与反光柔和',
    cloud: '海边沙滩场景，远处是海平线和天空，海风轻吹头发，自然日光，皮肤和衣料有柔和反光',
  },
  product: {
    label: '静物/产品',
    en: 'still life, product on table, clean background, soft key light and reflection, material texture clear, no humans',
    zh: '静物产品放在桌面上，背景干净简洁，主光和反光清楚，材质纹理清晰，无人',
    cloud: '静物产品摄影，产品放在简洁台面上，干净背景，柔和主光和自然倒影，材质纹理清晰，画面中无人',
  },
  landscape: {
    label: '空镜/风景',
    en: 'no humans, wide shot, layered foreground midground background, low contrast distance, clear light direction',
    zh: '无人空镜风景，广阔的景别，前景中景远景有层次，远处低对比，光线方向明确',
    cloud: '无人风景空镜，广角远景，前景中景远景层次分明，远处低对比，光线方向明确，画面安静',
  },
});

export function listPromptTemplates() {
  return Object.entries(PROMPT_TEMPLATES).map(([key, v]) => ({ key, label: v.label }));
}

// ---------------------------------------------------------------------------
// Completeness scoring
// ---------------------------------------------------------------------------
const DIMENSIONS = [
  ['subject', /人物|角色|女孩|男孩|女性|男性|少女|少年|模特|主体|对象|1girl|1boy|solo|woman|man|girl|boy|person|character|portrait|静物|产品|风景|建筑|猫|狗|animal|object/i],
  ['action', /站|坐|躺|跪|走|跑|跳|拿|握|捧|抱|递|接|看|笑|哭|转身|抬头|低头|回眸|伸|举|穿|holding|standing|sitting|lying|kneeling|walking|running|jumping|looking|smil|posing|gripping|offering|receiving/i],
  ['framing', /全身|半身|特写|近景|中景|远景|头像|仰拍|俯拍|平视|镜头|构图|full[- ]?body|upper body|waist up|close[- ]?up|portrait|headshot|medium shot|wide shot|from above|from below|low angle|high angle|cowboy shot/i],
  ['identity_wardrobe', /发|瞳|眼|耳|尾|角|服装|衣|裙|外套|衬衫|制服|礼服|和服|泳装|帽|眼镜|鞋|袜|配饰|hair|eyes|ears|tail|horns|dress|shirt|coat|skirt|uniform|kimono|bikini|swimsuit|hat|glasses|shoes|boots|gloves|armor/i],
  ['environment', /背景|场景|房间|室内|户外|街道|森林|海边|沙滩|城市|夜晚|白天|天空|花|树|山|车|窗|鸟居|神社|寺庙|宫殿|站台|码头|厨房|background|scene|room|indoor|outdoor|street|forest|beach|city|sky|flowers|tree|window|torii|shrine|temple|palace|station|platform|kitchen/i],
  ['lighting', /光|影|照|阳光|月光|灯光|逆光|侧光|轮廓光|暖色|冷色|夕阳|日落|黄昏|日出|晨光|晨|light|lighting|sunlight|moonlight|shadow|backlit|rim light|side light|warm|cool|golden hour|dusk|sunset|sunrise|dawn|evening/i],
  ['material_detail', /材质|质感|纹理|细节|清晰|柔和|丝绸|皮革|金属|蕾丝|布料|陶瓷|玻璃|texture|material|detail|detailed|sharp|soft|silk|leather|metal|lace|fabric|ceramic|glass/i],
  ['style', /二次元|动漫|插画|写实|照片|水彩|油画|平涂|赛璐|漫画|anime|illustration|photo|realistic|watercolor|painting|cel shading|flat color|manga|3d render|concept art/i],
];
const DIM_LABELS = {
  subject: '主体', action: '动作/姿态', framing: '景别/机位', identity_wardrobe: '身份/服装',
  environment: '环境/背景', lighting: '光线/色彩', material_detail: '材质/细节', style: '画风/媒介',
};

function scorePrompt(prompt, target, isCharacterCard) {
  const text = String(prompt || '');
  const found = [];
  const missing = [];
  for (const [key, re] of DIMENSIONS) {
    if (re.test(text)) found.push(key);
    else missing.push(key);
  }
  if (isCharacterCard && !found.includes('identity_wardrobe') && missing.includes('identity_wardrobe')) {
    missing.splice(missing.indexOf('identity_wardrobe'), 1);
    found.push('identity_wardrobe');
  }
  const score = Math.round(found.length / DIMENSIONS.length * 100);
  const suggestions = missing.slice(0, 4).map(key => {
    if (key === 'action') return '补充可见动作或姿态（站/坐/手持什么、看向哪里）';
    if (key === 'framing') return '明确景别与机位（头像/半身/全身、平视/俯仰）';
    if (key === 'lighting') return '写明主光方向和明暗/反光，别只写高质量';
    if (key === 'environment') return '补一句背景层次或场景，不要把环境写成和主体同等焦点';
    if (key === 'material_detail') return '写可观察的材质细节（丝绸反光、皮革纹理、发丝受光）';
    if (key === 'style') return target === 'cloud' ? '说明成品风格与媒介（照片/插画/水彩）' : '补画风或媒介（anime illustration / 平涂 / 写实）';
    if (key === 'subject') return '先写清主体是谁/是什么，不要只写形容词';
    return '补身份或服装的可见特征';
  });
  return { score, dimensions: Object.fromEntries(DIMENSIONS.map(([k]) => [k, found.includes(k)])),
    missing, missingLabels: missing.map(k => DIM_LABELS[k] || k), suggestions };
}

// ---------------------------------------------------------------------------
// Main planner
// ---------------------------------------------------------------------------
export function planDrawPrompt(input = {}) {
  const opts = input && typeof input === 'object' ? input : {};
  const brief = cleanText(opts.brief, 2400);
  const rawPrompt = cleanText(opts.prompt, 4000);
  const target = resolveTarget(opts);
  const style = cleanText(opts.style, 80);
  const extraNegative = cleanText(opts.negative, 2000);
  const character = opts.character && typeof opts.character === 'object' ? opts.character : null;
  const maps = tagMaps(opts.tagItems);
  const notes = [];
  const checklist = [];
  let prompt = rawPrompt;
  let negative = extraNegative;
  let syntaxChanged = false;

  const stripped = cleanLocalSyntax(prompt, target);
  if (stripped !== prompt && (target === 'cloud' || /\blora:|\bsteps\s*[:=]|\bhires|--(?:steps|denoise)/i.test(prompt))) {
    syntaxChanged = true;
    notes.push(target === 'cloud'
      ? '已移除本地 LoRA/采样参数和权重语法，云端用完整自然语言描述。'
      : '已移除提示词里的本地参数/LoRA 前缀，LoRA 应通过 loras 参数填写。');
    prompt = stripped;
  }

  if (target === 'illustrious') {
    const deduped = dedupeTags(prompt);
    if (deduped !== prompt) { prompt = deduped; notes.push('已合并重复标签。'); }
  } else if (target === 'qwen21') {
    prompt = prompt.replace(/[,，、;；\s]+$/, '');
    if (prompt && !CJK.test(prompt)) notes.push('千问以中文自然句为主；当前描述几乎全英文，建议改写为连贯中文（触发词/镜头术语可保留英文）。');
  } else if (target === 'cloud') {
    const cleaned = cleanCloudPrompt(prompt);
    if (cleaned.text !== prompt) {
      prompt = cleaned.text;
      syntaxChanged = true;
      if (cleaned.removedQuality > 0) notes.push('已去掉云端容易稀释主体的堆砌质量词（masterpiece/best quality/8k 等），保留可观察的画面描述。');
    }
    if (negative) notes.push('云端通常没有 negative 参数：把想避免的问题改写成正向可见描述；不要直接把 negative 塞进 generate_image。');
  }

  // Character anchors
  let characterSummary = null;
  if (character) {
    const identity = Array.isArray(character.identity) ? character.identity.filter(Boolean) : [];
    const triggers = Array.isArray(character.triggers) ? character.triggers.filter(Boolean) : [];
    const aliases = Array.isArray(character.aliases) ? character.aliases.filter(Boolean) : [];
    const avoid = Array.isArray(character.avoid) ? character.avoid.filter(Boolean) : [];
    characterSummary = {
      name: character.name, label: character.label || character.cn || character.name,
      cn: character.cn || '', triggers, identity, outfit: character.outfit || [],
      avoid, notes: character.notes || '', recommended_weight: character.recommended_weight ?? null,
      variants: character.variants || [],
    };
    if (target === 'illustrious') {
      const addTriggers = prependTerms(prompt, triggers);
      prompt = addTriggers.prompt;
      if (addTriggers.added.length) notes.push('已补角色触发词：' + addTriggers.added.join(', '));
      if (opts.character_identity !== false) {
        const added = prependTerms(prompt, identity);
        prompt = added.prompt;
        if (added.added.length) notes.push('已补角色外观锚点：' + added.added.join(', '));
      }
      if (avoid.length) {
        const missingAvoid = avoid.filter(a => !hasTerm(negative, a));
        if (missingAvoid.length) {
          negative = [negative, ...missingAvoid].filter(Boolean).join(', ');
          notes.push('已把角色卡回避项加入负向：' + missingAvoid.join(', '));
        }
      }
    } else if (target === 'cloud') {
      if (opts.character_identity !== false && identity.length) {
        const anchors = identity.filter(t => !hasTerm(prompt, t)).slice(0, 6);
        if (anchors.length) {
          const zh = CJK.test(prompt || brief);
          prompt = (prompt ? prompt.replace(/[。.!！?？\s]+$/, '') + (zh ? '；' : '; ') : '')
            + (zh ? '角色可见特征：' : 'Visible character features: ')
            + anchors.join(zh ? '、' : ', ') + (zh ? '。' : '.');
          notes.push('已补角色可见特征锚点（云端不要用 LoRA 触发词/文件名）。');
        }
      }
      if (avoid.length) {
        const positive = avoid.slice(0, 4).map(a => {
          const t = String(a);
          if (/extra ears|多耳/i.test(t)) return CJK.test(brief || prompt) ? '只保留一对耳朵' : 'only one pair of ears';
          if (/extra (?:finger|hand)|多手|多指/i.test(t)) return CJK.test(brief || prompt) ? '双手五指自然完整' : 'natural hands with five fingers';
          if (/mole|泪痣/i.test(t)) return CJK.test(brief || prompt) ? '脸部干净无额外痣' : 'clean face without extra marks';
          return null;
        }).filter(Boolean);
        if (positive.length) {
          const zh = CJK.test(brief || prompt);
          prompt = (prompt ? prompt.replace(/[。.!！?？\s]+$/, '') + (zh ? '；' : '; ') : '')
            + (zh ? '可见约束：' : 'Visible constraints: ') + positive.join(zh ? '、' : ', ') + (zh ? '。' : '.');
          notes.push('已把角色卡回避项改写成云端正向可见约束。');
        }
      }
    } else if (target === 'qwen21') {
      if (triggers.length) {
        const addTriggers = prependTerms(prompt, triggers);
        prompt = addTriggers.prompt;
        if (addTriggers.added.length) notes.push('已补角色触发词：' + addTriggers.added.join(', '));
      }
      if (identity.length) notes.push('千问建议把角色卡外观锚点译成中文写进自然句：' + identity.slice(0, 6).join(', '));
    }
  }

  if (!prompt && brief) {
    prompt = brief;
    notes.push('未提供 prompt，已用 brief 作为起草基础。');
    if (target === 'illustrious' && CJK.test(prompt)) notes.push('光辉以英文短标签为主，请把 brief 改写成英文标签后使用。');
  }

  // Optional aspect/framing hint.
  const aspectRaw = cleanText(opts.aspect, 40).toLowerCase();
  if (aspectRaw) {
    const aspectMap = {
      portrait: ['vertical composition', '竖构图'], landscape: ['horizontal landscape composition', '横构图'],
      square: ['square composition', '方构图'], '竖构图': ['vertical composition', '竖构图'],
      '横构图': ['horizontal landscape composition', '横构图'], '方构图': ['square composition', '方构图'],
    };
    const pair = aspectMap[aspectRaw] || (CJK.test(aspectRaw) ? [aspectRaw, aspectRaw] : [aspectRaw, aspectRaw]);
    const phrase = target === 'qwen21' || (target === 'cloud' && CJK.test(brief || prompt)) ? pair[1] : pair[0];
    if (phrase && !hasTerm(prompt, phrase)) {
      const sep = target === 'qwen21' || (target === 'cloud' && CJK.test(brief || prompt)) ? '，' : ', ';
      prompt = prompt ? prompt + sep + phrase : phrase;
    }
  }

  // Scene template hints.
  let templateUsed = null;
  const templateKey = cleanText(opts.template, 40).toLowerCase();
  if (templateKey && PROMPT_TEMPLATES[templateKey]) {
    const tpl = PROMPT_TEMPLATES[templateKey];
    templateUsed = { key: templateKey, label: tpl.label };
    const addition = target === 'illustrious' ? tpl.en : target === 'qwen21' ? tpl.zh : tpl.cloud;
    if (prompt && !hasTerm(prompt, addition)) {
      const sep = target === 'qwen21' || (target === 'cloud' && CJK.test(prompt || brief)) ? '，' : ', ';
      prompt = prompt + sep + addition;
      notes.push('已套用场景模板「' + tpl.label + '」。');
    }
    checklist.push('核对场景模板「' + tpl.label + '」要求的构图和细节是否出现。');
  }

  // Local tag dictionary hints (also translate Chinese terms from the brief for glare/illustrious).
  const hintText = target === 'qwen21' ? prompt : `${brief} ${prompt}`;
  const hints = tagHints(hintText, target, maps);
  const tagHintsOut = { toEnglish: hints.toEnglish, toChinese: hints.toChinese };
  if (target === 'illustrious' && opts.enhance !== false && hints.toEnglish.length) {
    const add = hints.toEnglish.map(h => h.tag).filter(t => !hasTerm(prompt, t));
    if (add.length) {
      prompt = prompt ? prompt + ', ' + add.join(', ') : add.join(', ');
      notes.push('按本地标签库补充英文标签：' + hints.toEnglish.map(h => h.zh + '→' + h.tag).join('、'));
    }
  } else if (target === 'qwen21' && hints.toChinese.length) {
    notes.push('可把英文标签改写为中文：' + hints.toChinese.map(h => h.tag + '→' + h.zh).join('、'));
  }

  // Cloud: turn tag-soup drafts into a natural-language paragraph before cue planning.
  let cloudLooksTagSoup = false;
  let cloudNaturalized = false;
  if (target === 'cloud' && prompt && !opts.edit) {
    const tags = splitTags(prompt);
    const avgLen = tags.length ? tags.reduce((n, t) => n + t.length, 0) / tags.length : 0;
    cloudLooksTagSoup = tags.length >= 5 && avgLen < 28 && !/[.。!?！？]/.test(prompt);
    if (cloudLooksTagSoup && opts.naturalize !== false) {
      const natural = naturalizeCloudPrompt(prompt, brief, maps, opts.language === 'en' ? 'en' : undefined);
      if (natural && natural.length <= 1200) {
        prompt = natural;
        syntaxChanged = true;
        cloudNaturalized = true;
        notes.push('已把标签草稿整理成云端自然语言段落。');
      }
    }
  }

  const zh = target === 'qwen21' || (target === 'cloud' && CJK.test(brief || prompt));
  const enhance = opts.enhance !== false;
  if (!prompt && !brief) {
    notes.push('提示词和需求都为空：至少给出主体、动作与景别。');
    checklist.push('先写清主体、动作、景别和光线，再出图。');
  } else if (enhance && prompt) {
    if (target === 'illustrious' && CJK.test(prompt)) {
      notes.push('光辉提示词含中文，建议改写为英文短标签以免细节被忽略。');
    } else {
      const directed = directPrompt({
        prompt, negative, base: target === 'cloud' ? (zh ? 'qwen21' : 'illustrious') : target,
        style, brief, locked: false, edit: false, enhance: true,
      });
      if (directed.prompt !== prompt) { prompt = directed.prompt; notes.push('已按画面意图补充缺项。'); }
      if (target !== 'cloud' && directed.negative !== negative) negative = directed.negative;
      notes.push(...directed.notes);
      checklist.push(...directed.checklist);
    }
  }

  if (target !== 'cloud') {
    const plan = planPrompt(prompt, {
      style: style || target,
      augment: enhance && target === 'illustrious' && opts.augment !== false,
    });
    prompt = plan.prompt;
    if (plan.notes.length) notes.push(...plan.notes);
    const inspect = inspectDrawPrompt({
      prompt, negative, base: target === 'qwen21' ? 'qwen21' : 'illustrious',
      editMode: opts.edit ? 'restyle' : undefined,
    });
    if (inspect.length) notes.push(...inspect);
    if (target === 'illustrious') notes.push(...lintWeights(prompt));
  } else {
    const fmt = { looksTagSoup: cloudLooksTagSoup && !cloudNaturalized, hasLocalLeak: /\.safetensors|\blora:|\bsteps\s*[:=]|\bhires\s*[:=]|\bdenoise\s*[:=]/i.test(String(brief || prompt || '')) };
    if (fmt.looksTagSoup) notes.push('云端提示词像标签堆：建议改写成完整自然语言句子。');
    if (fmt.hasLocalLeak) notes.push('云端提示词不要带 LoRA 文件名、steps/hires/denoise 等本地参数。');
    if (prompt && !CJK.test(prompt)) notes.push('云端可用中文或英文自然语言；如果用户用中文提需求，用中文成段描述通常更不容易漏细节。');
  }

  const order = promptOrderNote(prompt, target);
  if (order) notes.push(order);

  // Append concise visible cues for missing dimensions.
  const check = scorePrompt(prompt, target, Boolean(character));
  if (enhance && check.missing.length) {
    const want = check.missing.filter(k => ['action', 'framing', 'lighting', 'environment', 'material_detail'].includes(k)).slice(0, 2);
    if (want.length) {
      const zhCues = { action: '动作具体可见', framing: '景别与构图明确', lighting: '主光方向清楚、暗部有柔和反光', environment: '背景层次简洁、主体清晰突出', material_detail: '材质纹理与发丝衣料细节清楚' };
      const enCues = { action: 'clear visible action and pose', framing: 'clear framing and composition', lighting: 'clear key light direction with soft shadows', environment: 'simple layered background, subject stands out', material_detail: 'clear material, hair and fabric details' };
      const table = zh ? zhCues : enCues;
      const addition = want.map(k => table[k]).join(zh ? '，' : ', ');
      const sep = zh ? (/[。.!！?？；;]$/.test(prompt) ? '' : '，') : (/,$/.test(prompt) ? ' ' : ', ');
      prompt = (prompt ? prompt + sep : '') + addition + (zh ? '。' : '');
      notes.push('已保守补充缺项：' + want.map(k => DIM_LABELS[k]).join('、') + '。');
    }
  }

  const finalCheck = scorePrompt(prompt, target, Boolean(character));
  const tokenEstimate = estimatePromptTokens(prompt);
  if (target === 'illustrious' && tokenEstimate > 75) {
    notes.push('提示词约 ' + tokenEstimate + ' token：超过 CLIP 75 token 一段的常见窗口，主体/动作/景别尽量放前 75 token，背景和画风后置。');
  }
  if (target === 'qwen21' && prompt.length > 700) notes.push('千问提示词偏长（' + prompt.length + ' 字符），保留主体/动作/景别/材质/光线重点即可。');
  if (target === 'cloud' && prompt.length > 2200) notes.push('云端提示词偏长（' + prompt.length + ' 字符），删除无关修饰，保留可见要求和画面层次。');

  const blocking = [];
  if (!prompt.trim()) blocking.push('提示词为空');
  if (target === 'cloud') {
    if (/\.safetensors|\blora:|\bsteps\s*[:=]|\bhires\s*[:=]|\bdenoise\s*[:=]/i.test(prompt)) blocking.push('云端提示词仍含本地参数/LoRA 文件名');
    if (cloudLooksTagSoup && !cloudNaturalized) blocking.push('云端提示词仍是标签堆');
  }
  if (target === 'illustrious' && /[\u3400-\u9fff]/.test(prompt) && (prompt.match(/[\u3400-\u9fff]/g) || []).length > Math.max(6, prompt.length * 0.35)) {
    blocking.push('光辉提示词大部分是中文，建议改写成英文标签');
  }
  if (characterSummary) checklist.push('核对成图是否保留角色卡的外观锚点：' + (characterSummary.identity.slice(0, 5).join(', ') || '见角色卡'));
  if (!checklist.length) checklist.push('核对主体、动作、景别、光线和正负向一致后再出图。');

  const templates = {
    illustrious: 'trigger, 1girl, [identity anchors], [outfit 3 details], [action + left/right hand contact], [framing/angle], [background 1-2], [light 1-2], [style/quality 2-3]',
    qwen21: '主体与可见身份 + 人数与动作/手持 + 景别与构图 + 服装材质和关键细节 + 环境层次 + 主光方向与受光材质 + 画风与清晰度',
    cloud: '一段完整自然语言：主体与 3~6 个可见特征 → 人数、位置和动作（含手与道具接触点）→ 景别与画幅 → 服装材质与关键道具 → 环境层次 → 主光、轮廓光与色彩 → 清晰度与成品要求；避免项改写成正向可见描述',
  };

  return {
    target,
    format: target === 'illustrious' ? 'danbooru-tags' : target === 'qwen21' ? 'zh-natural' : 'natural-language',
    prompt,
    negative: target === 'cloud' ? '' : negative,
    template: templates[target],
    templateUsed,
    tagHints: tagHintsOut,
    tokenEstimate,
    score: finalCheck.score,
    dimensions: finalCheck.dimensions,
    missing: finalCheck.missingLabels,
    suggestions: finalCheck.suggestions,
    ready: blocking.length === 0 && finalCheck.score >= 50,
    blocking,
    notes: [...new Set(notes)].slice(0, 20),
    checklist: [...new Set(checklist)].slice(0, 8),
    character: characterSummary,
    changed: syntaxChanged || prompt !== rawPrompt,
  };
}

/** Compact derived prompt features for local statistics; never includes raw prompt text. */
export function promptFeatureSummary(prompt, options = {}) {
  const plan = planDrawPrompt({ ...options, prompt, enhance: false });
  return {
    target: plan.target,
    score: plan.score,
    dimensions: Object.keys(plan.dimensions).filter(k => plan.dimensions[k]),
    missingKeys: Object.keys(plan.dimensions).filter(k => !plan.dimensions[k]),
    missing: plan.missing,
    tokenEstimate: plan.tokenEstimate,
    ready: plan.ready,
  };
}

/** Failure-driven concrete prompt rewrite suggestions. */
export function promptRewriteAdvice(input = {}) {
  const opts = input && typeof input === 'object' ? input : {};
  const qa = opts.qa || {};
  const got = opts.got || {};
  const target = resolveTarget(opts);
  const plan = planDrawPrompt({ ...opts, target, enhance: false });
  const text = [
    ...(Array.isArray(qa.reasons) ? qa.reasons : []),
    ...(Array.isArray(qa.warns) ? qa.warns : []),
    ...(Array.isArray(qa.issues) ? qa.issues : []),
    ...(Array.isArray(got.issues) ? got.issues : []),
    ...(Array.isArray(got.check_report?.diagnostics) ? got.check_report.diagnostics.map(d => d.issue || d.message || '') : []),
  ].join(' ').toLowerCase();
  const out = [];
  const add = s => { if (s && !out.includes(s)) out.push(s); };
  if (/low[_\s-]?saturation|低饱和|palette|pale|washed out/.test(text)) {
    add('配色偏灰：检查是否误用了低饱和/灰雾/单色词；把基础色紧贴物名（如 red coat, green robe），补材质反光。');
  }
  if (/串色|color cast|cast|色偏|banding/.test(text)) {
    add('颜色串色/色偏：把物体和颜色写在一起，材质和光向另写；减少只支配整图的单一色调词。');
  }
  if (/多脸|extra face|faces|多手|extra hand|extra limb|手数超|少手/.test(text)) {
    add('人数/手部结构：只保留一组人数标签，多人在主词写清左右站位；手部动作按人物自身左右写清每只手握住/托住哪里。');
  }
  if (/identity|身份|不像|different/.test(text)) {
    add('身份不像：核对 LoRA 触发词/权重与角色卡锚点；先查 comfy_catalog 再按角色卡写发色瞳色发型和标志物，别凭印象写冲突特征。');
  }
  if (/背景|background|busy|clutter|抢/.test(text)) {
    add('背景抢主体：把背景改成低对比/远景柔和/两侧分布，主体和关键道具保持清晰焦点。');
  }
  if (/过曝|exposure|高光|暗部|lighting|光/.test(text)) {
    add('光线问题：写明主光方向（左/右/窗光/逆光）与受光面，暗部补一句柔和环境反光；避免同时写白天和夜晚。');
  }
  if (/blur|糊|锐度|detail|mosaic/.test(text)) {
    add('画面偏糊：先核对尺寸/hires/步数等参数是否缩水；提示词层面只补一两个可见材质和发丝细节，不要继续堆质量词。');
  }
  for (const s of plan.suggestions || []) add('提示词体检：' + s + '。');
  if (text.includes('cloud') && target === 'cloud') add('云端失败后先用 comfy_prompt(target="cloud") 重写自然语言描述，再决定是否回本地重画。');
  return [...new Set(out)].slice(0, 6);
}

export default planDrawPrompt;
