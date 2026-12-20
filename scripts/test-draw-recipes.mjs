import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DRAW_RECIPE_VERSION, applyDrawRecipe, getDrawRecipe, listDrawRecipes, lintDrawRecipe,
  migrateDrawRecipe, readDrawRecipe, readDrawRecipes, recordDrawRecipeUse,
  rememberDrawRecipe, recipeFromInput, recipeId, sanitizeDrawRecipeInput,
} from '../src/draw-recipes.js';

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-draw-recipe-'));
  return { dir, file: path.join(dir, 'recipes.json') };
}

test('recipes keep only reusable drawing inputs and round-trip atomically', () => {
  const { dir, file } = tempFile();
  try {
    const input = {
      prompt: '花店门口，成年女性双手捧着雏菊，全身构图',
      base: 'illustrious', engine: 'hq2', check_style: 'standard',
      loras: [{ name: 'flower.safetensors', weight: 0.8 }], character_identity: true,
      size: '896x1216', steps: 20, hires: '1.68:0.55:26', seed: 123,
      tag: 'private-file-name', image: 'E:/private/source.png',
    };
    const row = rememberDrawRecipe(file, input, '花店角色立绘', 1000);
    assert.equal(row.id, recipeId('花店角色立绘', input.prompt, 'illustrious'));
    assert.equal(row.seed, undefined);
    assert.equal(row.character_identity, true);
    assert.equal(applyDrawRecipe({character_identity:false}, row).character_identity, false);
    assert.equal(row.image, undefined);
    assert.equal(readDrawRecipes(file).length, 1);
    assert.deepEqual(listDrawRecipes(file)[0], {
      id: row.id, name: '花店角色立绘', base: 'illustrious', engine: 'hq2',
      style: 'standard', uses: 0, updatedAt: 1000,
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('recipe reuse supplies defaults while explicit values win', () => {
  const { dir, file } = tempFile();
  try {
    const row = rememberDrawRecipe(file, {
      prompt: 'blue-haired character, full body', base: 'illustrious', engine: 'hq2',
      loras: ['character.safetensors:0.8'], size: '896x1216', steps: 20,
    }, 'blue character', 1000);
    const before = readDrawRecipe(file, row.id);
    assert.equal(before.uses, 0);
    assert.equal(readDrawRecipe(file, 'dr-missing'), null);
    const used = recordDrawRecipeUse(file, row.id, 2000);
    assert.equal(used.uses, 1);
    const applied = applyDrawRecipe({ recipe_id: row.id, prompt: 'blue-haired character, sitting', base: 'qwen21' }, used);
    assert.equal(applied.prompt, 'blue-haired character, sitting');
    assert.equal(applied.base, 'qwen21');
    assert.equal(applied.engine, 'hq2');
    assert.deepEqual(applied.loras, ['character.safetensors:0.8']);
    assert.equal(getDrawRecipe(file, 'dr-missing'), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('spatial prompts follow the original scene and never leak to a replacement prompt', () => {
  const spatial = { left: 'red', right: 'blue', pose: 'handoff_box' };
  const recipe = { prompt: 'giving a gift box', base: 'illustrious', spatial };
  assert.deepEqual(applyDrawRecipe({}, recipe).spatial, spatial);
  assert.equal(applyDrawRecipe({ prompt: 'a lighthouse' }, recipe).spatial, undefined);
  assert.equal(applyDrawRecipe({ base: 'qwen21' }, recipe).spatial, undefined);
  const replacement = { left: 'rain', right: 'sun' };
  assert.deepEqual(applyDrawRecipe({ prompt: 'two travelers', spatial: replacement }, recipe).spatial, replacement);
});

test('identity reuse is opt-in, carries style, and leaves old scene, pose and timing behind', () => {
  const spatial = { left: 'give', right: 'receive', center: 'gift', pose: 'handoff_box',
    left_identity: 'brown bob', right_identity: 'short black hair', shared_style: 'cel shading', region_end: .65 };
  const recipe = { prompt: 'station', base: 'illustrious', spatial, negative: 'beach', loras: ['station:1'] };
  const input = { prompt: 'beach', reuse_identity: true, spatial: { left: 'reading', right: 'walking' } };
  const result = applyDrawRecipe(input, recipe);
  assert.deepEqual(result.spatial, { ...input.spatial, left_identity: spatial.left_identity,
    right_identity: spatial.right_identity, shared_style: 'cel shading' });
  assert.equal(input.spatial.shared_style, undefined);
  assert.equal(result.negative, undefined);
  assert.equal(result.loras, undefined);
  assert.throws(() => applyDrawRecipe({ ...input, spatial: { left: 'reading' } }, recipe), /新 prompt/);
  assert.equal(applyDrawRecipe({ ...input, spatial: { ...input.spatial, shared_style: 'ink' } }, recipe).spatial.shared_style, 'ink');
  assert.throws(() => applyDrawRecipe({ ...input, prompt: '' }, recipe), /新 prompt/);
  assert.throws(() => applyDrawRecipe({ ...input, base: 'qwen21' }, recipe), /光辉/);
});

test('re-saving a name updates the recipe and keeps newest first', () => {
  const { dir, file } = tempFile();
  try {
    rememberDrawRecipe(file, { prompt: 'old', base: 'illustrious' }, 'same', 1000);
    const row = rememberDrawRecipe(file, { prompt: 'new', base: 'qwen21' }, 'same', 2000);
    assert.equal(readDrawRecipes(file).length, 1);
    assert.equal(readDrawRecipes(file)[0].prompt, 'new');
    assert.equal(row.createdAt, 1000);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('v1 与无版本配方可读并迁移到 v2，旧参数语义不丢', () => {
  const { dir, file } = tempFile();
  try {
    fs.writeFileSync(file, JSON.stringify({ version: 1, recipes: [
      { id: 'dr-old', name: '旧配方', prompt: 'old prompt', base: 'illustrious', engine: 'hq2',
        steps: 36, upscale: true, face: true, hires: '1.5:0.4:18', loras: ['a.safetensors:0.8'] },
    ] }));
    const rows = readDrawRecipes(file);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, 'dr-old');
    assert.equal(rows[0].version, DRAW_RECIPE_VERSION);
    assert.equal(rows[0].steps, 36);
    assert.equal(rows[0].upscale, true);
    assert.equal(rows[0].face, true);
    assert.equal(rows[0].hires, '1.5:0.4:18');
    assert.equal(readDrawRecipe(file, 'dr-old').prompt, 'old prompt');
    assert.equal(migrateDrawRecipe({ id: 'dr-v1', version: 1, prompt: 'p' }).version, DRAW_RECIPE_VERSION);

    fs.writeFileSync(file, JSON.stringify({ recipes: [{ id: 'dr-bare', prompt: 'bare', base: 'qwen21' }] }));
    assert.equal(readDrawRecipes(file)[0].id, 'dr-bare');
    assert.equal(readDrawRecipes(file)[0].version, DRAW_RECIPE_VERSION);
    fs.writeFileSync(file, JSON.stringify([{ id: 'dr-array', prompt: 'arr', base: 'illustrious' }]));
    assert.equal(readDrawRecipes(file)[0].id, 'dr-array');

    const saved = rememberDrawRecipe(file, { prompt: 'new prompt', base: 'illustrious', engine: 'hq2' }, '新配方', 3000);
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(disk.version, DRAW_RECIPE_VERSION);
    assert.ok(disk.recipes.every(row => row.version === DRAW_RECIPE_VERSION));
    assert.ok(disk.recipes.some(row => row.id === saved.id));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('lint 提醒过时定稿默认与非法字段，且不篡改原对象', () => {
  const recipe = {
    id: 'dr-x', name: '旧配方', prompt: 'p', base: 'illustrious', engine: 'hq2',
    steps: 36, upscale: true, face: true, hires: '1.5:0.4:18',
    loras: Array.from({ length: 17 }, (_, i) => 'l' + i + ':0.8'), mystery: 1,
  };
  const snapshot = JSON.stringify(recipe);
  const result = lintDrawRecipe(recipe);
  assert.equal(result.ok, false);
  assert.equal(JSON.stringify(recipe), snapshot);
  const notes = result.notes.join('\n');
  assert.match(notes, /未知字段 mystery/);
  assert.match(notes, /steps=36.*26/);
  assert.match(notes, /upscale=true 偏离定稿默认/);
  assert.match(notes, /face=true 偏离定稿默认/);
  assert.match(notes, /hires scale=1\.5/);
  assert.match(notes, /hires denoise=0\.4 低于 0\.45/);
  assert.match(notes, /loras 有 17 条.*16/);

  const good = lintDrawRecipe({
    prompt: 'p', base: 'illustrious', engine: 'hq2', size: '896x1216', steps: 20,
    hires: '1.68:0.55:26', upscale: false, face: false, loras: ['a.safetensors:0.8'],
  });
  assert.equal(good.ok, true, good.notes.join('；'));
  const qwen = lintDrawRecipe({ prompt: 'p', base: 'qwen21', steps: 26, cfg: 2.5 });
  assert.equal(qwen.ok, true, qwen.notes.join('；'));
  const qwenBad = lintDrawRecipe({ prompt: 'p', base: 'qwen21', steps: 36, cfg: 5, hires: '1.68:0.55:26', upscale: true });
  const qwenNotes = qwenBad.notes.join('\n');
  assert.equal(qwenBad.ok, false);
  assert.match(qwenNotes, /steps=36 偏离千问定稿默认 26/);
  assert.match(qwenNotes, /cfg=5 偏离千问定稿默认 2\.5/);
  assert.match(qwenNotes, /千问默认不用 hires/);
  const badTypes = lintDrawRecipe({ prompt: 'p', base: 'illustrious', steps: '20', loras: 'bad', spatial: { split: 0.9 } });
  assert.match(badTypes.notes.join('\n'), /steps 应为有限数字/);
  assert.match(badTypes.notes.join('\n'), /loras 应为数组/);
  assert.match(badTypes.notes.join('\n'), /spatial\.split=0\.9 超出范围 0\.3–0\.7/);
});

test('保存时 sanitize 只保留合法字段与类型，loras 截到上限', () => {
  const clean = sanitizeDrawRecipeInput({
    prompt: 'ignored', base: '  illustrious  ', engine: 'hq2', steps: '36', cfg: 2.5,
    loras: Array.from({ length: 20 }, (_, i) => i === 1 ? '' : (i === 2 ? { weight: 0.5 } : 'l' + i + '.safetensors:0.8')),
    spatial: { left: 'a', right: 'b' }, face: 'yes', upscale: true, unknown: 'x',
    width: 1024, height: 1e9, negative: null, character_identity: false,
    quality: 'cel', hires: '1.68:0.55:26', face_denoise: 0.4, sampler: ' euler_ancestral ',
  });
  assert.equal(clean.prompt, undefined);
  assert.equal(clean.base, 'illustrious');
  assert.equal(clean.steps, undefined);
  assert.equal(clean.cfg, 2.5);
  assert.equal(clean.face, undefined);
  assert.equal(clean.unknown, undefined);
  assert.equal(clean.width, 1024);
  assert.equal(clean.height, undefined);
  assert.equal(clean.negative, undefined);
  assert.equal(clean.character_identity, false);
  assert.equal(clean.upscale, true);
  assert.equal(clean.quality, 'cel');
  assert.equal(clean.hires, '1.68:0.55:26');
  assert.equal(clean.face_denoise, 0.4);
  assert.equal(clean.sampler, 'euler_ancestral');
  assert.equal(clean.loras.length, 16);
  assert.ok(clean.loras.every(entry => typeof entry === 'string'));
  assert.deepEqual(clean.spatial, { left: 'a', right: 'b' });
});

test('列表默认字段不变，显式 opts.lint 才附带 lint 摘要', () => {
  const { dir, file } = tempFile();
  try {
    const row = rememberDrawRecipe(file, { prompt: 'p', base: 'illustrious', engine: 'hq2', steps: 36 }, '旧步数', 1000);
    const plain = listDrawRecipes(file)[0];
    assert.deepEqual(Object.keys(plain).sort(), ['base', 'engine', 'id', 'name', 'style', 'updatedAt', 'uses']);
    const lit = listDrawRecipes(file, { lint: true })[0];
    assert.equal(lit.id, row.id);
    assert.equal(lit.lintOk, false);
    assert.ok(lit.lintNotes > 0);
    assert.equal(applyDrawRecipe({}, row).lint, undefined);
    assert.equal(applyDrawRecipe({}, row, { lint: true }).lint.ok, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
