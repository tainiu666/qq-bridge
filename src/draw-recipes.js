import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

// v2：读入兼容 v1 / 无版本文件（裸数组或 {version, recipes}），保存统一写 v2。
// 旧配方里的步骤、超分、修脸等过时值迁移时原样保留，交给 lintDrawRecipe 提醒，不静默改写。
export const DRAW_RECIPE_VERSION = 2;
export const DRAW_RECIPE_LIMIT = 32;
export const DRAW_RECIPE_LORA_LIMIT = 16;

const COPY_FIELDS = [
  'engine', 'base', 'ckpt', 'negative', 'loras', 'size', 'width', 'height', 'steps', 'cfg',
  'sampler', 'scheduler', 'hires', 'upscale', 'upscale_model', 'face', 'face_denoise',
  'hand', 'hand_denoise', 'quality', 'check_style', 'no_makeup', 'no_extra_ears', 'spatial', 'character_identity',
];

const META_FIELDS = ['id', 'name', 'version', 'createdAt', 'updatedAt', 'uses', 'prompt'];
const KNOWN_FIELDS = new Set([...META_FIELDS, ...COPY_FIELDS, 'prompt_plan']);

const STRING_FIELDS = {
  engine: 20, base: 40, ckpt: 240, negative: 2400, size: 20, sampler: 40, scheduler: 40,
  upscale_model: 160, quality: 20, check_style: 20,
};
const BOOLEAN_FIELDS = ['face', 'hand', 'no_makeup', 'no_extra_ears', 'character_identity'];
const NUMBER_FIELDS = {
  width: { min: 64, max: 4096, int: true },
  height: { min: 64, max: 4096, int: true },
  steps: { min: 1, max: 200, int: true },
  cfg: { min: 0.1, max: 30 },
  face_denoise: { min: 0, max: 1 },
  hand_denoise: { min: 0, max: 1 },
};

// 现行定稿口径（docs/DRAW-SDXL.md、docs/DRAW-QWEN21.md）：
// 光辉 hq2 20 步 / hires 1.68:0.55:26 / 不超分 / 不开 face；千问 26 步 / CFG 2.5 / 不用 hires 和超分。
const LOCKED_DEFAULTS = {
  illustriousSteps: 20, qwenSteps: 26, qwenCfg: 2.5, hires: '1.68:0.55:26',
  hiresScale: 1.68, hiresDenoise: 0.55, hiresSteps: 26,
};

function text(value, max = 2400) {
  return String(value ?? '').trim().slice(0, max);
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 保存时的规范化：只保留合法字段与类型，去掉 undefined/null；不保留未知字段。 */
export function sanitizeDrawRecipeInput(input = {}) {
  const out = {};
  const source = isPlainObject(input) ? input : {};
  for (const [key, max] of Object.entries(STRING_FIELDS)) {
    const value = source[key];
    if (typeof value !== 'string') continue;
    const clean = value.trim().slice(0, max);
    if (clean) out[key] = clean;
  }
  if (typeof source.negative === 'string') {
    const clean = source.negative.trim().slice(0, STRING_FIELDS.negative);
    if (clean) out.negative = clean;
  }
  // quality 支持布尔与 on/off/cel/auto 字符串。
  if (typeof source.quality === 'boolean') out.quality = source.quality;
  else if (typeof source.quality === 'string') {
    const clean = source.quality.trim().slice(0, STRING_FIELDS.quality);
    if (clean) out.quality = clean;
  }
  // hires：布尔或 "scale:denoise:steps" 字符串。
  if (typeof source.hires === 'boolean') out.hires = source.hires;
  else if (typeof source.hires === 'string') {
    const clean = source.hires.trim().slice(0, 64);
    if (clean) out.hires = clean;
  }
  // upscale：布尔、数字长边或 auto 字符串。
  if (typeof source.upscale === 'boolean') out.upscale = source.upscale;
  else if (finite(source.upscale) && source.upscale >= 64 && source.upscale <= 8192) out.upscale = source.upscale;
  else if (typeof source.upscale === 'string') {
    const clean = source.upscale.trim().slice(0, 20);
    if (clean) out.upscale = clean;
  }
  for (const [key, rule] of Object.entries(NUMBER_FIELDS)) {
    const value = source[key];
    if (!finite(value) || value < rule.min || value > rule.max) continue;
    if (rule.int && !Number.isInteger(value)) continue;
    out[key] = value;
  }
  for (const key of BOOLEAN_FIELDS) {
    if (typeof source[key] === 'boolean') out[key] = source[key];
  }
  if (Array.isArray(source.loras)) {
    const loras = [];
    for (const entry of source.loras) {
      if (loras.length >= DRAW_RECIPE_LORA_LIMIT) break;
      if (typeof entry === 'string') {
        const value = entry.trim().slice(0, 240);
        if (value) loras.push(value);
      } else if (isPlainObject(entry) && typeof entry.name === 'string') {
        const copy = clone(entry);
        copy.name = copy.name.trim().slice(0, 240);
        if (!copy.name) continue;
        if (copy.weight !== undefined && !finite(copy.weight)) delete copy.weight;
        loras.push(copy);
      }
    }
    if (loras.length) out.loras = loras;
  }
  if (isPlainObject(source.spatial)) out.spatial = clone(source.spatial);
  if (isPlainObject(source.prompt_plan)) {
    const p = source.prompt_plan;
    const plan = {};
    if (finite(p.score)) plan.score = Math.max(0, Math.min(100, p.score));
    if (finite(p.tokenEstimate)) plan.tokenEstimate = Math.max(0, Math.min(10000, p.tokenEstimate));
    if (typeof p.ready === 'boolean') plan.ready = p.ready;
    if (Array.isArray(p.missing)) plan.missing = p.missing.filter(x => typeof x === 'string').map(x => x.slice(0, 80)).slice(0, 8);
    if (isPlainObject(p.dimensions)) {
      plan.dimensions = {};
      for (const [k, v] of Object.entries(p.dimensions).slice(0, 16)) {
        if (typeof v === 'boolean') plan.dimensions[k.slice(0, 40)] = v;
      }
    }
    if (Object.keys(plan).length) out.prompt_plan = plan;
  }
  return out;
}

/** 读入迁移：接受 v1/v2 或无版本行，统一标成当前版本并保留原 id/prompt/参数语义。 */
export function migrateDrawRecipe(row) {
  if (!isPlainObject(row)) return null;
  const out = clone(row);
  out.version = DRAW_RECIPE_VERSION;
  for (const key of Object.keys(out)) {
    if (out[key] === undefined || out[key] === null) delete out[key];
  }
  return out;
}

export function recipeId(name, prompt, base = '') {
  const key = [text(name, 80).toLowerCase(), text(prompt, 4000), text(base, 40)].join('\n');
  return 'dr-' + createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 12);
}

export function readDrawRecipes(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const rows = Array.isArray(raw) ? raw : raw?.recipes;
    return Array.isArray(rows) ? rows.filter(row => row && typeof row === 'object').map(migrateDrawRecipe).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function withRecipesLock(file, fn) {
  const target = path.resolve(file);
  const lock = target + '.lock';
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const started = Date.now();
  let fd = null;
  for (;;) {
    try {
      fd = fs.openSync(lock, 'wx');
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() })); } finally { fs.closeSync(fd); }
      break;
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 20000) { fs.unlinkSync(lock); continue; }
      } catch (e) { if (e && e.code === 'ENOENT') continue; }
      if (Date.now() - started > 8000) throw new Error('配方文件正被其他进程写入，等待锁超时：' + lock);
      sleepSync(5 + Math.floor(Math.random() * 10));
    }
  }
  try {
    return fn();
  } finally {
    try { fs.unlinkSync(lock); } catch { /* 已回收 */ }
  }
}

export function writeDrawRecipes(file, rows) {
  const target = path.resolve(file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = target + '.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
  const clean = (Array.isArray(rows) ? rows : []).filter(row => isPlainObject(row)).map(migrateDrawRecipe);
  try {
    fs.writeFileSync(temp, JSON.stringify({ version: DRAW_RECIPE_VERSION, recipes: clean }, null, 2) + '\n', 'utf8');
    fs.renameSync(temp, target);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch { /* 清理失败不掩盖原因 */ }
    throw error;
  }
}

export function recipeFromInput(input, name, now = Date.now()) {
  const source = isPlainObject(input) ? input : {};
  const prompt = text(source.prompt, 4000);
  const base = text(source.base, 40);
  if (!prompt) throw new Error('保存画法配方前必须有提示词。');
  const recipe = {
    id: recipeId(name, prompt, base),
    name: text(name, 80) || '未命名画法',
    version: DRAW_RECIPE_VERSION,
    createdAt: now,
    updatedAt: now,
    uses: 0,
    prompt,
  };
  Object.assign(recipe, sanitizeDrawRecipeInput(source));
  return recipe;
}

function lintLoras(loras, notes) {
  if (!Array.isArray(loras)) {
    notes.push('loras 应为数组（字符串或 {name, weight} 对象）');
    return;
  }
  if (loras.length > DRAW_RECIPE_LORA_LIMIT) {
    notes.push('loras 有 ' + loras.length + ' 条，超过 ' + DRAW_RECIPE_LORA_LIMIT + ' 条上限（保存时只保留前 ' + DRAW_RECIPE_LORA_LIMIT + ' 条）');
  }
  loras.forEach((entry, index) => {
    if (typeof entry === 'string') {
      if (!entry.trim()) notes.push('loras[' + index + '] 为空字符串');
      else if (entry.length > 240) notes.push('loras[' + index + '] 超过 240 字符（保存时会截断）');
      return;
    }
    if (!isPlainObject(entry)) {
      notes.push('loras[' + index + '] 类型不合法，应为字符串或对象');
      return;
    }
    if (typeof entry.name !== 'string' || !entry.name.trim()) notes.push('loras[' + index + '] 缺少 name');
    if (entry.weight !== undefined) {
      if (!finite(entry.weight)) notes.push('loras[' + index + '] 的 weight 不是有限数字');
      else if (entry.weight < 0 || entry.weight > 2) notes.push('loras[' + index + '] 的 weight=' + entry.weight + ' 超出常用范围 0–2');
    }
  });
}

function lintSpatial(spatial, notes) {
  if (!isPlainObject(spatial)) {
    notes.push('spatial 应为对象');
    return;
  }
  for (const key of ['left', 'right', 'left_identity', 'right_identity', 'shared_style']) {
    if (spatial[key] === undefined) continue;
    if (typeof spatial[key] !== 'string' || !spatial[key].trim()) notes.push('spatial.' + key + ' 应为非空字符串');
    else if (spatial[key].length > 300) notes.push('spatial.' + key + ' 超过 300 字符（保存时会截断）');
  }
  for (const [key, min, max] of [['split', 0.3, 0.7], ['strength', 0.1, 2], ['region_end', 0.4, 1]]) {
    if (spatial[key] === undefined) continue;
    if (!finite(spatial[key])) notes.push('spatial.' + key + ' 应为数字');
    else if (spatial[key] < min || spatial[key] > max) notes.push('spatial.' + key + '=' + spatial[key] + ' 超出范围 ' + min + '–' + max);
  }
}

function lintHires(recipe, base, notes) {
  const hires = recipe.hires;
  if (hires === undefined) return;
  if (typeof hires === 'boolean') {
    if (hires && base !== 'qwen21') notes.push('hires=true 未给出 scale:denoise:steps（定稿 ' + LOCKED_DEFAULTS.hires + '）');
    if (base === 'qwen21') notes.push('千问默认不用 hires，当前显式 hires=' + hires);
    return;
  }
  if (typeof hires !== 'string') {
    notes.push('hires 应为布尔值或 "scale:denoise:steps" 字符串');
    return;
  }
  const value = hires.trim();
  if (!value) return;
  if (base === 'qwen21') notes.push('千问默认不用 hires，当前 hires=' + value);
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?):(\d+)$/.exec(value);
  if (!match) {
    notes.push('hires=' + value + ' 格式不合法，应为 scale:denoise:steps（例如 ' + LOCKED_DEFAULTS.hires + '）');
    return;
  }
  if (base === 'qwen21') return;
  const scale = Number(match[1]);
  const denoise = Number(match[2]);
  const steps = Number(match[3]);
  if (scale !== LOCKED_DEFAULTS.hiresScale) notes.push('hires scale=' + scale + ' 偏离定稿 ' + LOCKED_DEFAULTS.hiresScale + '（缩水易出锯齿）');
  if (denoise < 0.45) notes.push('hires denoise=' + denoise + ' 低于 0.45 会判糊（定稿 ' + LOCKED_DEFAULTS.hiresDenoise + '）');
  else if (denoise !== LOCKED_DEFAULTS.hiresDenoise) notes.push('hires denoise=' + denoise + ' 偏离定稿 ' + LOCKED_DEFAULTS.hiresDenoise);
  if (steps !== LOCKED_DEFAULTS.hiresSteps) notes.push('hires steps=' + steps + ' 偏离定稿 ' + LOCKED_DEFAULTS.hiresSteps + '（缩水易出锯齿）');
}

/**
 * 配方 lint：只返回提示，不改传入对象。ok 表示没有任何提示项。
 * @returns {{ok:boolean, notes:string[]}}
 */
export function lintDrawRecipe(recipe, opts = {}) {
  const notes = [];
  if (!isPlainObject(recipe)) return { ok: false, notes: ['配方不是对象'] };
  const rec = recipe;
  for (const key of Object.keys(rec)) {
    if (!KNOWN_FIELDS.has(key)) notes.push('未知字段 ' + key + '：会忽略，不参与复用');
  }
  const base = typeof rec.base === 'string' ? rec.base : '';
  const engine = typeof rec.engine === 'string' ? rec.engine : '';
  if (rec.version !== undefined) {
    if (rec.version !== 1 && rec.version !== DRAW_RECIPE_VERSION) notes.push('version=' + rec.version + ' 不是 1 或 ' + DRAW_RECIPE_VERSION);
  }
  // prompt
  if (rec.prompt === undefined || rec.prompt === null) notes.push('缺少提示词 prompt');
  else if (typeof rec.prompt !== 'string') notes.push('prompt 应为字符串');
  else if (!rec.prompt.trim()) notes.push('缺少提示词 prompt');
  else if (rec.prompt.length > 4000) notes.push('prompt 超过 4000 字符（保存时会截断）');
  // 字符串字段
  for (const [key, max] of Object.entries(STRING_FIELDS)) {
    const value = rec[key];
    if (value === undefined) continue;
    if (value === null) { notes.push(key + ' 为空值（null），保存时会丢弃'); continue; }
    if (typeof value !== 'string') { notes.push(key + ' 应为字符串'); continue; }
    if (!value.trim()) notes.push(key + ' 为空字符串');
    else if (value.length > max) notes.push(key + ' 超过 ' + max + ' 字符（保存时会截断）');
  }
  if (rec.negative !== undefined && rec.negative !== null) {
    if (typeof rec.negative !== 'string') notes.push('negative 应为字符串');
    else if (rec.negative.length > STRING_FIELDS.negative) notes.push('negative 超过 ' + STRING_FIELDS.negative + ' 字符（保存时会截断）');
  }
  if (engine && !['hq2', 'flow'].includes(engine)) notes.push('engine=' + engine + ' 不在 hq2/flow 中');
  if (base && !['illustrious', 'qwen21'].includes(base)) notes.push('base=' + base + ' 不在 illustrious/qwen21 中');
  if (typeof rec.check_style === 'string' && rec.check_style.trim()
    && !['auto', 'standard', 'monochrome', 'soft', 'low_key'].includes(rec.check_style.trim())) {
    notes.push('check_style=' + rec.check_style + ' 不在 auto/standard/monochrome/soft/low_key 中');
  }
  if (rec.quality !== undefined && rec.quality !== null) {
    if (typeof rec.quality === 'boolean') { /* 合法 */ }
    else if (typeof rec.quality === 'string' && ['off', 'on', 'cel', 'auto'].includes(rec.quality.trim())) { /* 合法 */ }
    else notes.push('quality 应为布尔值或 off/on/cel/auto');
  }
  // 数值字段
  const numbers = {};
  for (const [key, rule] of Object.entries(NUMBER_FIELDS)) {
    const value = rec[key];
    if (value === undefined) continue;
    if (value === null) { notes.push(key + ' 为空值（null），保存时会丢弃'); continue; }
    if (!finite(value)) { notes.push(key + ' 应为有限数字'); continue; }
    if (rule.int && !Number.isInteger(value)) notes.push(key + ' 应为整数');
    if (value < rule.min || value > rule.max) { notes.push(key + '=' + value + ' 超出范围 ' + rule.min + '–' + rule.max); continue; }
    numbers[key] = value;
  }
  // 布尔字段
  for (const key of BOOLEAN_FIELDS) {
    if (rec[key] === undefined) continue;
    if (typeof rec[key] !== 'boolean') notes.push(key + ' 应为布尔值');
  }
  // size
  if (rec.size !== undefined && typeof rec.size === 'string' && rec.size.trim() && !/^\d{2,5}x\d{2,5}$/.test(rec.size.trim())) {
    notes.push('size=' + rec.size + ' 格式应为 宽x高（例如 896x1216）');
  }
  // 定稿默认偏离
  if (base === 'qwen21') {
    if (numbers.steps !== undefined && numbers.steps !== LOCKED_DEFAULTS.qwenSteps) {
      notes.push('steps=' + numbers.steps + ' 偏离千问定稿默认 ' + LOCKED_DEFAULTS.qwenSteps + ' 步');
    }
    if (numbers.cfg !== undefined && numbers.cfg !== LOCKED_DEFAULTS.qwenCfg) {
      notes.push('cfg=' + numbers.cfg + ' 偏离千问定稿默认 ' + LOCKED_DEFAULTS.qwenCfg);
    }
  } else if (numbers.steps !== undefined && numbers.steps !== LOCKED_DEFAULTS.illustriousSteps) {
    notes.push('steps=' + numbers.steps + ' 偏离光辉定稿默认 ' + LOCKED_DEFAULTS.illustriousSteps + ' 步'
      + (numbers.steps > 26 ? '（超过 26 步无增益）' : ''));
  }
  if (rec.face === true) notes.push('face=true 偏离定稿默认（默认关，实测开关无差别）');
  if (rec.upscale === true || finite(rec.upscale)) {
    const label = rec.upscale === true ? 'true' : String(rec.upscale);
    notes.push('upscale=' + label + ' 偏离定稿默认（默认不超分，超分只加尺寸易留锐化伪影）');
  } else if (typeof rec.upscale === 'string' && rec.upscale.trim() && rec.upscale.trim() !== 'auto') {
    notes.push('upscale=' + rec.upscale + ' 为字符串，当前工具只识别 true/false/数字/auto');
  } else if (rec.upscale !== undefined && rec.upscale !== false && typeof rec.upscale !== 'string') {
    notes.push('upscale 应为布尔值、数字或 auto');
  }
  lintHires(rec, base, notes);
  // loras / spatial
  if (rec.loras !== undefined) lintLoras(rec.loras, notes);
  if (rec.spatial !== undefined) lintSpatial(rec.spatial, notes);
  if (isPlainObject(rec.prompt_plan)) {
    const p = rec.prompt_plan;
    const missing = Array.isArray(p.missing) ? p.missing : [];
    if (missing.length) notes.push('配方保存时提示词体检 ' + (finite(p.score) ? p.score : '?') + ' 分，缺项：' + missing.slice(0, 4).join('、') + '（复用前可用 comfy_prompt 补全）');
    else if (finite(p.score) && p.score < 50) notes.push('配方保存时提示词完整度偏低（' + p.score + ' 分），可先用 comfy_prompt 体检补全');
  }
  return { ok: notes.length === 0, notes };
}

export function rememberDrawRecipe(file, input, name, now = Date.now()) {
  return withRecipesLock(file, () => {
    const rows = readDrawRecipes(file);
    const fresh = recipeFromInput(input, name, now);
    const index = rows.findIndex(row => row.id === fresh.id || row.name === fresh.name);
    if (index >= 0) {
      fresh.createdAt = rows[index].createdAt || now;
      fresh.uses = Number(rows[index].uses) || 0;
      rows.splice(index, 1);
    }
    rows.unshift(fresh);
    writeDrawRecipes(file, rows.slice(0, DRAW_RECIPE_LIMIT));
    return fresh;
  });
}

export function readDrawRecipe(file, id) {
  const rows = readDrawRecipes(file);
  const index = rows.findIndex(row => row.id === id);
  if (index < 0) return null;
  return clone(rows[index]);
}

export function recordDrawRecipeUse(file, id, now = Date.now()) {
  return withRecipesLock(file, () => {
    const rows = readDrawRecipes(file);
    const index = rows.findIndex(row => row.id === id);
    if (index < 0) return null;
    const recipe = clone(rows[index]);
    recipe.uses = (Number(recipe.uses) || 0) + 1;
    recipe.updatedAt = now;
    rows.splice(index, 1);
    rows.unshift(recipe);
    writeDrawRecipes(file, rows.slice(0, DRAW_RECIPE_LIMIT));
    return recipe;
  });
}

// 兼容旧的本地调用方。新流程应先 readDrawRecipe，确认出图通过后再 recordDrawRecipeUse。
export function getDrawRecipe(file, id, now = Date.now()) {
  return recordDrawRecipeUse(file, id, now);
}

export function applyDrawRecipe(input, recipe, opts = {}) {
  const out = { ...input };
  if (!out.prompt) out.prompt = recipe.prompt;
  if (input.reuse_identity) {
    if (!input.prompt?.trim() || !input.spatial?.left?.trim() || !input.spatial?.right?.trim()
      || recipe.base !== 'illustrious' || (input.base && input.base !== 'illustrious')
      || !recipe.spatial?.left_identity || !recipe.spatial?.right_identity)
      throw new Error('沿用双人身份需要含两侧身份的光辉配方，并传新 prompt 与本轮 spatial.left 和 right 动作。');
    out.spatial = { ...input.spatial };
    for (const key of ['left_identity', 'right_identity', 'shared_style']) {
      if (!out.spatial[key] && recipe.spatial[key]) out.spatial[key] = recipe.spatial[key];
    }
    // Scene-specific negatives, add-ons and sampling choices belong to the old job.
    out.base = 'illustrious';
    if (opts.lint) out.lint = lintDrawRecipe(recipe);
    return out;
  }
  for (const key of COPY_FIELDS) {
    // Regional actor and prop prompts belong to the original scene.
    if (key === 'spatial' && (out.prompt !== recipe.prompt || (out.base && out.base !== recipe.base))) continue;
    if (out[key] === undefined && recipe[key] !== undefined) out[key] = clone(recipe[key]);
  }
  if (opts.lint) out.lint = lintDrawRecipe(recipe);
  return out;
}

export function listDrawRecipes(file, opts = {}) {
  return readDrawRecipes(file).map(row => {
    const item = {
      id: text(row.id, 40), name: text(row.name, 80), base: text(row.base, 40),
      engine: text(row.engine, 20), style: text(row.check_style, 20),
      uses: Number(row.uses) || 0, updatedAt: Number(row.updatedAt) || 0,
      ...(isPlainObject(row.prompt_plan) && finite(row.prompt_plan.score)
        ? { promptScore: row.prompt_plan.score,
            promptReady: row.prompt_plan.ready === true,
            promptMissing: Array.isArray(row.prompt_plan.missing) ? row.prompt_plan.missing.slice(0, 4) : [] }
        : {}),
    };
    if (opts.lint) {
      const result = lintDrawRecipe(row);
      item.lintOk = result.ok;
      item.lintNotes = result.notes.length;
    }
    return item;
  });
}
