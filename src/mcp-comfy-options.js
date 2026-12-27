// LoRA 参数规范化与目录匹配（从 mcp-comfy.js 抽出）。
// 纯函数、零外部依赖：不读配置/状态文件，不联网，不拉起任何服务。
// 供 comfy_draw 实际绘图路径与离线回归脚本共用同一份口径。
import { normalizeLoraWeight } from './draw-tuning.js';

// 兼容旧版 normalizeLoraWeight 导出（draw-tuning 的合法旧口径不变）。
export { normalizeLoraWeight };

// 只校验「是有限数字」，不收紧旧前缀/列表已接受的合法权重（如 2.5、-3）。
// 超出常用区间只记 notes 提醒，不拒绝提交。
export const LORA_WEIGHT_NOTICE_MIN = -2;
export const LORA_WEIGHT_NOTICE_MAX = 2;

const NUMBER_TEXT = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

const describe = (value) => {
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  try {
    const text = JSON.stringify(value);
    if (text !== undefined) return text;
  } catch { /* 走兜底字符串 */ }
  return String(value);
};

function parseWeightText(token, label, errors) {
  const text = String(token ?? '').trim();
  if (!text) {
    errors.push(label + '权重为空，应写成 文件名:权重。');
    return null;
  }
  if (!NUMBER_TEXT.test(text)) {
    errors.push(label + '权重「' + text + '」不是合法数字，应为有限数字（如 0.8、2.5）。');
    return null;
  }
  const weight = Number(text);
  if (!Number.isFinite(weight)) {
    errors.push(label + '权重「' + text + '」不是有限数字。');
    return null;
  }
  return weight;
}

function parseWeightValue(value, label, errors) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      errors.push(label + ' 的 weight 必须是有限数字（如 0.8、2.5），收到 ' + describe(value) + '。');
      return null;
    }
    return value;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) {
      errors.push(label + ' 的 weight 不能为空字符串，应为有限数字（如 0.8、2.5）。');
      return null;
    }
    if (!NUMBER_TEXT.test(text)) {
      errors.push(label + ' 的 weight 必须是有限数字（如 0.8、2.5），收到 ' + describe(value) + '。');
      return null;
    }
    const weight = Number(text);
    if (!Number.isFinite(weight)) {
      errors.push(label + ' 的 weight 必须是有限数字（如 0.8、2.5），收到 ' + describe(value) + '。');
      return null;
    }
    return weight;
  }
  errors.push(label + ' 的 weight 必须是有限数字（如 0.8、2.5），收到 ' + describe(value) + '。');
  return null;
}

// 匹配键：去首尾空白、统一斜杠、去掉 .safetensors、忽略大小写；保留目录层级。
export function normalizeLoraName(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value)
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\.\//, '')
    .replace(/\.safetensors$/i, '')
    .replace(/^\/+|\/+$/g, '')
    .trim()
    .toLowerCase();
}

// 只取文件名部分（仍按同一套规则归一），兼容嵌套目录只给 basename 的旧输入。
export function loraBaseName(value) {
  const key = normalizeLoraName(value);
  const slash = key.lastIndexOf('/');
  return slash >= 0 ? key.slice(slash + 1) : key;
}

// 旧肌肉记忆：prompt 前缀 lora:文件名:权重。抽出来同时校验，残缺前缀也明确报错。
const LORA_PREFIX_RE = /(^|[,\s])lora:\s*([^:,，;；\n]+?)\s*:\s*([^\s,，;；]+)/gi;

export function parseLoraPrompt(prompt) {
  const original = prompt == null ? '' : String(prompt);
  const errors = [];
  const loras = [];
  let extracted = 0;
  let out = original.replace(LORA_PREFIX_RE, (whole, _lead, rawName, rawWeight) => {
    const name = String(rawName).trim();
    if (!name) {
      errors.push('提示词里的 LoRA 前缀「' + whole.trim() + '」缺少文件名。');
      return whole;
    }
    const weight = parseWeightText(rawWeight, '提示词里的 LoRA 前缀「lora:' + name + '」', errors);
    if (weight == null) return whole;
    extracted += 1;
    loras.push([name, weight]);
    return '';
  });
  if (!errors.length) {
    const leftover = /(^|[,\s])lora:/i.exec(out);
    if (leftover) {
      const start = leftover.index + leftover[1].length;
      const snippet = out.slice(start).split(/[,\n，;；]/)[0].trim().slice(0, 60);
      errors.push('提示词里的 LoRA 前缀「' + snippet + '」格式不完整，应写成 lora:文件名:权重。');
    }
  }
  if (extracted > 0) {
    // 只清理抽取前缀留下的分隔符（连续逗号/开头结尾逗号），不动普通提示词原有标点。
    out = out.replace(/(?:\s*[,，;；]\s*){2,}/g, ', ');
    out = out.replace(/^[\s,，;；]+/, '').replace(/[\s,，;；]+$/, '');
  }
  return { prompt: out.trim(), loras, errors };
}

// loras 列表：字符串（文件名或 文件名:权重）与 {name, weight} 对象都归一到 {name, weight}。
export function parseLoraList(loras) {
  const errors = [];
  const entries = [];
  if (loras == null) return { entries, errors };
  if (!Array.isArray(loras)) {
    errors.push('loras 必须是数组。');
    return { entries, errors };
  }
  loras.forEach((item, index) => {
    const label = 'loras[' + index + ']';
    if (typeof item === 'string') {
      const text = item.trim();
      if (!text) return; // 旧行为：空串项跳过
      const colon = text.lastIndexOf(':');
      if (colon < 0) {
        entries.push({ name: text, weight: null });
        return;
      }
      const name = text.slice(0, colon).trim();
      const token = text.slice(colon + 1).trim();
      if (!name) {
        errors.push(label + '「' + text + '」缺少 LoRA 名称。');
        return;
      }
      if (name.includes(':')) {
        errors.push(label + '「' + text + '」的 LoRA 名称不能包含冒号。');
        return;
      }
      const weight = parseWeightText(token, label + '「' + name + '」', errors);
      if (weight == null) return;
      entries.push({ name, weight });
      return;
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const name = typeof item.name === 'string' ? item.name.trim() : '';
      if (!name) {
        errors.push(label + ' 缺少 LoRA 名称（name 必须是非空字符串）。');
        return;
      }
      if (name.includes(':')) {
        errors.push(label + ' 的 LoRA 名称不能包含冒号。');
        return;
      }
      if (item.weight == null) {
        entries.push({ name, weight: null });
        return;
      }
      const weight = parseWeightValue(item.weight, label, errors);
      if (weight == null) return;
      entries.push({ name, weight });
      return;
    }
    errors.push(label + ' 必须是文件名字符串或 {name, weight} 对象，收到 ' + describe(item) + '。');
  });
  return { entries, errors };
}

// 组合入口：prompt 前缀先抽、再处理 loras 列表；errors 非空时调用方应直接返回错误、不出图。
export function normalizeLoras(options = {}) {
  const promptPart = parseLoraPrompt(options?.prompt);
  const listPart = parseLoraList(options?.loras);
  const entries = [
    ...promptPart.loras.map(([name, weight]) => ({ name, weight })),
    ...listPart.entries,
  ];
  return {
    prompt: promptPart.prompt,
    entries,
    loras: entries.map(({ name, weight }) => [name, weight]),
    errors: [...promptPart.errors, ...listPart.errors],
  };
}

function candidateName(row) {
  return String(row?.name || row?.label || '').trim() || '(未命名)';
}

function ambiguousResult(name, hits) {
  const names = [];
  const seen = new Set();
  for (const row of hits) {
    const label = candidateName(row);
    if (seen.has(label)) continue;
    seen.add(label);
    names.push(label);
  }
  const shown = names.slice(0, 4).join('、') + (names.length > 4 ? ' 等 ' + names.length + ' 条' : '');
  const dupNote = hits.length > names.length ? '（共 ' + hits.length + ' 条记录）' : '';
  return {
    status: 'ambiguous',
    row: null,
    matches: hits.slice(),
    message: 'LoRA「' + String(name).trim() + '」匹配到多条同名记录：' + shown + dupNote
      + '。请写完整文件名或带目录的路径区分。',
  };
}

function finishLookup(name, hits, status) {
  return hits.length === 1
    ? { status, row: hits[0], matches: hits, message: '' }
    : ambiguousResult(name, hits);
}

// 目录匹配（分层）：完整名字 → basename/目录后缀 → 别名精确 → 子串。任一层多命中即明确判歧义，不静默乱选。
export function resolveLoraRow(name, rows) {
  const display = name == null ? '' : String(name).trim();
  const want = normalizeLoraName(display);
  if (!want) return { status: 'empty', row: null, matches: [], message: 'LoRA 名称为空。' };
  const list = Array.isArray(rows)
    ? rows.filter(row => row && typeof row === 'object' && !Array.isArray(row))
    : [];
  if (!list.length) return { status: 'unavailable', row: null, matches: [], message: '' };
  const keyOf = row => normalizeLoraName(row.name);
  const baseOf = key => { const i = key.lastIndexOf('/'); return i >= 0 ? key.slice(i + 1) : key; };
  const hasDir = want.includes('/');

  let hits = list.filter(row => keyOf(row) === want);
  if (hits.length) return finishLookup(display, hits, 'exact');

  if (hasDir) hits = list.filter(row => { const key = keyOf(row); return key && key.endsWith('/' + want); });
  else hits = list.filter(row => { const key = keyOf(row); return key && baseOf(key) === want; });
  if (hits.length) return finishLookup(display, hits, 'path');

  const aliasKeys = row => {
    const raw = [row.label, row.cn, ...(Array.isArray(row.aliases) ? row.aliases : [])];
    const keys = new Set();
    for (const value of raw) {
      const key = normalizeLoraName(value);
      if (!key) continue;
      keys.add(key);
      const body = key.includes('·') ? key.slice(key.indexOf('·') + 1) : key;
      const short = body.replace(/（[^（）]*）$/, '');
      for (const piece of [body, short]) {
        if (!piece) continue;
        keys.add(piece);
        keys.add(piece.replace(/[·・_\-\s]/g, ''));
      }
    }
    return [...keys];
  };
  const wantFlat = want.replace(/[·・_\-\s]/g, '');
  hits = list.filter(row => aliasKeys(row).some(key => key === want || key === wantFlat));
  if (hits.length) return finishLookup(display, hits, 'alias');

  hits = list.filter(row => {
    const keys = [keyOf(row), ...aliasKeys(row)];
    return keys.some(key => key && key.includes(want));
  });
  if (hits.length) return finishLookup(display, hits, 'fuzzy');

  return {
    status: 'missing',
    row: null,
    matches: [],
    message: '没有找到匹配的 LoRA「' + display + '」。',
  };
}

// 兼容旧签名：唯一命中返回行，找不到或歧义返回 null（歧义详情用 resolveLoraRow）。
export function matchLoraRow(name, rows) {
  const result = resolveLoraRow(name, rows);
  return result.row || null;
}

// 选中后的解析：产出 {name, weight, row, spec, match}；歧义/非法权重进 errors。
export function selectLoras(entries, rows) {
  const selected = [];
  const errors = [];
  const notes = [];
  const list = Array.isArray(entries) ? entries : [];
  list.forEach((item, index) => {
    const label = 'loras[' + index + ']';
    let name = '';
    let rawWeight;
    if (Array.isArray(item)) {
      name = item[0] == null ? '' : String(item[0]).trim();
      rawWeight = item[1];
    } else if (item && typeof item === 'object') {
      name = typeof item.name === 'string' ? item.name.trim() : '';
      rawWeight = item.weight;
    } else {
      errors.push(label + ' 必须是 [名称, 权重] 或 {name, weight}。');
      return;
    }
    if (!name) {
      errors.push(label + ' 缺少 LoRA 名称。');
      return;
    }
    let weight = null;
    if (rawWeight != null) {
      weight = parseWeightValue(rawWeight, label, errors);
      if (weight == null) return;
    }
    const resolved = resolveLoraRow(name, rows);
    if (resolved.status === 'empty') { errors.push(label + ' 缺少 LoRA 名称。'); return; }
    if (resolved.status === 'ambiguous') { errors.push(resolved.message); return; }
    const row = resolved.row || null;
    const target = row?.name ? String(row.name) : name;
    const spec = weight == null ? target : target + ':' + weight;
    if (weight != null && (weight < LORA_WEIGHT_NOTICE_MIN || weight > LORA_WEIGHT_NOTICE_MAX)) {
      notes.push('LoRA「' + name + '」权重 ' + weight + ' 偏离常用范围（'
        + LORA_WEIGHT_NOTICE_MIN + ' 到 ' + LORA_WEIGHT_NOTICE_MAX + '），已按原值保留，请确认。');
    }
    if (resolved.status === 'missing' && rows && rows.length) {
      notes.push('LoRA「' + name + '」未在目录中匹配，已按原名提交绘图端核对。');
    }
    selected.push({ name, weight, row, spec, match: resolved.status });
  });
  return { selected, errors, notes };
}
