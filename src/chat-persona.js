// 角色卡胶囊：按中文标题/行把长角色卡压成上限固定的摘要。纯函数、无依赖、不改原卡。
const CATEGORIES = [
  ['禁忌', /别这么说|禁忌|禁止|雷区|红线|规避|禁语/],
  ['边界', /对象判定|尺度|边界|关系|称呼|距离|权限|原则|互动|约束/],
  ['口吻', /接话|聊天|节奏|口吻|语气|说话|风格|表达|语言|口头禅|习惯|性格|脾气/],
  ['身份', /你是谁|你的样子|身份|角色|基本|资料|背景|名字|设定|简介|外貌|能力|职业/],
];
const ORDER = ['身份', '边界', '禁忌', '口吻', '设定'];
const EXAMPLE_TITLE = /示范对话|示例|例句|范例|样例|台词|语录|开场白|参考回复|对话例|example|few.?shot/i;
const EXAMPLE_LINE = /^(?:例|例句|示例|比如|例如|对话|台词|开场白)\s*[:：]|^(?:用户|角色|助手|user|assistant)\s*[:：]/i;
const QUOTE_ONLY = /^[「『“"][^」』”"]+[」』”"][。！？!?]?$/;

function categoryOf(title) {
  for (const [name, re] of CATEGORIES) if (re.test(title)) return name;
  return '设定';
}

function cleanLine(raw) {
  return raw.replace(/^\s*(?:[-*+•·]\s+|\d+[.、)]\s+)/, '').replace(/\*\*|__|~~|`/g, '').trim();
}

function normalizeKey(s) {
  return s.replace(/[\s，。！？；：、,.!?;:「」『』“”"'（）()【】\[\]-]/g, '').toLowerCase();
}

function splitSentences(line) {
  return line.split(/(?<=[。！？!?；;])/).map((s) => s.trim()).filter(Boolean);
}

function parseHeading(line) {
  let m = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
  if (m) return { title: m[1].trim(), rest: '' };
  m = line.match(/^【([^】]{1,24})】\s*(.*)$/);
  if (m) return { title: m[1].trim(), rest: m[2].trim() };
  m = line.match(/^[一二三四五六七八九十]+[、.．]\s*(.+)$/);
  if (m) return { title: m[1].trim(), rest: '' };
  return null;
}

function clip(text, limit) {
  if (text.length <= limit) return text;
  if (limit <= 1) return text.slice(0, limit);
  return text.slice(0, limit - 1) + '…';
}

export function personaCapsule(text, maxChars = 1100) {
  const rawLimit = maxChars == null ? 1100 : Number(maxChars);
  const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : 1100;
  if (typeof text !== 'string' || !text.trim() || limit === 0) return '';

  const buckets = new Map(ORDER.map((name) => [name, []]));
  const seen = new Set();
  let current = '设定';
  let inExample = false;
  let inCode = false;

  const pushLine = (raw) => {
    const line = cleanLine(raw);
    if (!line || EXAMPLE_LINE.test(line) || QUOTE_ONLY.test(line)) return;
    const all = splitSentences(line);
    const fresh = [];
    for (const s of all) {
      const key = normalizeKey(s);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      fresh.push(s);
    }
    if (!fresh.length) return;
    buckets.get(current).push({ text: fresh.length === all.length ? line : fresh.join(''), sentences: fresh });
  };

  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = raw.trim();
    if (trimmed.startsWith('```')) { inCode = !inCode; continue; }
    if (inCode) continue;
    const heading = parseHeading(trimmed);
    if (heading) {
      inExample = EXAMPLE_TITLE.test(heading.title);
      current = inExample ? '示例' : categoryOf(heading.title);
      if (heading.rest && !inExample) pushLine(heading.rest);
      continue;
    }
    if (!inExample) pushLine(raw);
  }

  const candidates = [];
  for (const name of ORDER) for (const item of buckets.get(name)) candidates.push(item);
  if (!candidates.length) return '';

  let out = '';
  const active = ORDER.filter(name => buckets.get(name).length);
  for (const [index, name] of active.entries()) {
    const items = buckets.get(name);
    if (!items.length) continue;
    const header = `【${name}】`;
    // 为后面的规则预留位置，避免长背景把边界和禁忌全部挤掉。
    const slots = limit < 120 ? 1 : active.length - index;
    const reserve = active.at(-1) === '设定' && slots > 1 ? 0.5 : 0;
    let avail = Math.floor((limit - out.length) / (slots - reserve)) - (out ? 1 : 0) - header.length - 1;
    if (avail <= 0) continue;
    const kept = [];
    for (const item of items) {
      const sepLen = kept.length ? 1 : 0;
      if (item.text.length <= avail - sepLen) {
        avail -= item.text.length + sepLen;
        kept.push(item.text);
        continue;
      }
      let part = '';
      for (const s of item.sentences) {
        if (s.length <= avail - sepLen - part.length) part += s;
        else break;
      }
      if (part) { avail -= part.length + sepLen; kept.push(part); }
    }
    if (kept.length) out += (out ? '\n' : '') + header + '\n' + kept.join('\n');
  }
  if (!out) return clip(candidates[0].text, limit);
  return out;
}
