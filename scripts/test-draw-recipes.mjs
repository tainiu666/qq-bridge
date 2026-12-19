import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  applyDrawRecipe, getDrawRecipe, listDrawRecipes, readDrawRecipe, readDrawRecipes,
  recordDrawRecipeUse,
  rememberDrawRecipe, recipeFromInput, recipeId,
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
