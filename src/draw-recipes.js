import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const DRAW_RECIPE_VERSION = 1;
export const DRAW_RECIPE_LIMIT = 32;

const COPY_FIELDS = [
  'engine', 'base', 'negative', 'loras', 'size', 'width', 'height', 'steps', 'cfg',
  'sampler', 'scheduler', 'hires', 'upscale', 'upscale_model', 'face', 'face_denoise',
  'hand', 'hand_denoise', 'quality', 'check_style', 'no_makeup', 'no_extra_ears', 'spatial', 'character_identity',
];

function text(value, max = 2400) {
  return String(value ?? '').trim().slice(0, max);
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

export function recipeId(name, prompt, base = '') {
  const key = [text(name, 80).toLowerCase(), text(prompt, 4000), text(base, 40)].join('\n');
  return 'dr-' + createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 12);
}

export function readDrawRecipes(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const rows = Array.isArray(raw) ? raw : raw?.recipes;
    return Array.isArray(rows) ? rows.filter(row => row && typeof row === 'object') : [];
  } catch {
    return [];
  }
}

export function writeDrawRecipes(file, rows) {
  const target = path.resolve(file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = target + '.tmp';
  fs.writeFileSync(temp, JSON.stringify({ version: DRAW_RECIPE_VERSION, recipes: rows }, null, 2) + '\n', 'utf8');
  fs.renameSync(temp, target);
}

export function recipeFromInput(input, name, now = Date.now()) {
  const prompt = text(input.prompt, 4000);
  const base = text(input.base, 40);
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
  for (const key of COPY_FIELDS) {
    if (input[key] !== undefined && input[key] !== null) recipe[key] = clone(input[key]);
  }
  if (Array.isArray(recipe.loras)) recipe.loras = recipe.loras.slice(0, 16);
  return recipe;
}

export function rememberDrawRecipe(file, input, name, now = Date.now()) {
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
}

export function readDrawRecipe(file, id) {
  const rows = readDrawRecipes(file);
  const index = rows.findIndex(row => row.id === id);
  if (index < 0) return null;
  return clone(rows[index]);
}

export function recordDrawRecipeUse(file, id, now = Date.now()) {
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
}

// 兼容旧的本地调用方。新流程应先 readDrawRecipe，确认出图通过后再 recordDrawRecipeUse。
export function getDrawRecipe(file, id, now = Date.now()) {
  return recordDrawRecipeUse(file, id, now);
}

export function applyDrawRecipe(input, recipe) {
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
    return out;
  }
  for (const key of COPY_FIELDS) {
    // Regional actor and prop prompts belong to the original scene.
    if (key === 'spatial' && (out.prompt !== recipe.prompt || (out.base && out.base !== recipe.base))) continue;
    if (out[key] === undefined && recipe[key] !== undefined) out[key] = clone(recipe[key]);
  }
  return out;
}

export function listDrawRecipes(file) {
  return readDrawRecipes(file).map(row => ({
    id: text(row.id, 40), name: text(row.name, 80), base: text(row.base, 40),
    engine: text(row.engine, 20), style: text(row.check_style, 20),
    uses: Number(row.uses) || 0, updatedAt: Number(row.updatedAt) || 0,
  }));
}
