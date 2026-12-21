// 离线验收 buildBrief：临时目录合成数据，不碰真实状态，不联网。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBrief } from '../src/draw-brief.js';
import { recommendTuning } from '../src/draw-tuning.js';
import { recordFeedback, recommendRecipes } from '../src/draw-feedback.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpBase = path.join(ROOT, '.dispatch-tmp');
fs.mkdirSync(tmpBase, { recursive: true });
const tmp = fs.mkdtempSync(path.join(tmpBase, 'speed-brief-'));
const feedbackFile = path.join(tmp, 'feedback.json');
let passed = 0;
const test = (name, fn) => { fn(); passed += 1; console.log('ok ' + passed + ' - ' + name); };

const rows = [
  { name: 'sucrose_v1', label: 'Sucrose', aliases: ['砂糖', 'sucrose'], triggers: ['sucrose', 'green hair'], identity_tags: ['green hair', 'animal ears', 'alchemist'], recommended_weight: 0.75, base: 'sdxl' },
  { name: 'mika_sd15', label: 'Mika', aliases: ['米卡'], triggers: ['mika'], identity_tags: ['pink hair'], recommended_weight: 0.8, base: 'sd15' },
  { name: 'mika_sdxl', label: 'Mika', aliases: [], triggers: ['mika'], identity_tags: ['pink hair'], recommended_weight: 0.85, base: 'sdxl' },
  { name: 'twin_a', label: 'Twin', aliases: ['双子'], triggers: ['twin'], identity_tags: ['red dress'], recommended_weight: 1, base: 'sdxl' },
  { name: 'twin_b', label: 'Twin', aliases: ['双子'], triggers: ['twin'], identity_tags: ['blue dress'], recommended_weight: 1, base: 'sdxl' },
  { name: 'alpha', label: 'Alpha', aliases: [], triggers: ['alpha'], identity_tags: [], recommended_weight: 0.7, base: 'sdxl' },
  { name: 'beta', label: 'Beta', aliases: [], triggers: ['beta'], identity_tags: [], recommended_weight: 0.7, base: 'sdxl' },
  { name: 'gamma', label: 'Gamma', aliases: [], triggers: ['gamma'], identity_tags: [], recommended_weight: 0.7, base: 'sdxl' },
  { name: 'delta', label: 'Delta', aliases: [], triggers: ['delta'], identity_tags: [], recommended_weight: 0.7, base: 'sdxl' },
];
const brief = over => buildBrief({ prompt: '', brief: '', base: 'sdxl', style: 'anime', ckpt: 'animagine', rows, history: [], recipes: [], character: '', ...over });

try {
  test('精确命中 label（大小写/空白归一），带触发词、外观、建议权重与调参', () => {
    const r = brief({ character: '  SUCROSE ' });
    assert.equal(r.cards.length, 1);
    const c = r.cards[0];
    assert.equal(c.name, 'sucrose_v1');
    assert.equal(c.label, 'Sucrose');
    assert.deepEqual(c.triggers, ['sucrose', 'green hair']);
    assert.deepEqual(c.appearance, ['green hair', 'animal ears', 'alchemist']);
    assert.equal(c.recommended_weight, 0.75);
    assert.equal(c.tuning.weight, 0.75);
    assert.equal(c.tuning.samples, 0);
    assert.ok(Array.isArray(c.tuning.reasons) && c.tuning.reasons.length > 0);
  });
  test('别名精确命中（中文别名）', () => {
    const r = brief({ character: '砂糖' });
    assert.equal(r.cards.length, 1);
    assert.equal(r.cards[0].label, 'Sucrose');
  });
  test('不精确的子串不乱配', () => {
    const r = brief({ character: 'sucr' });
    assert.equal(r.cards.length, 0);
    assert.ok(r.notes.some(n => n.includes('未找到精确匹配')));
  });
  test('同名歧义不强选', () => {
    const r = brief({ character: 'twin' });
    assert.equal(r.cards.length, 0);
    assert.ok(r.notes.some(n => n.includes('歧义')));
  });
  test('底模收窄同名后唯一命中；底模不符不选', () => {
    assert.equal(brief({ character: 'mika', base: 'sd15' }).cards[0].name, 'mika_sd15');
    assert.equal(brief({ character: 'mika', base: 'sdxl' }).cards[0].name, 'mika_sdxl');
    const bad = brief({ character: 'mika', base: 'flux' });
    assert.equal(bad.cards.length, 0);
    assert.ok(bad.notes.some(n => n.includes('底模')));
  });
  test('最多 3 张卡并给截断提示，重复角色去重', () => {
    const r = brief({ character: 'alpha,beta,gamma,delta,alpha' });
    assert.deepEqual(r.cards.map(c => c.name), ['alpha', 'beta', 'gamma']);
    assert.ok(r.notes.some(n => n.includes('最多 3 张')));
  });
  test('配方摘要只留前 3 条且跳过非法项', () => {
    const src = [{ recipe: 'A', score: 0.9, samples: 3 }, null, { recipe: 'B', score: 0.8 }, { score: 1 }, { recipe: 'C' }, { recipe: 'D' }];
    const r = brief({ recipes: src });
    assert.deepEqual(r.recipes.map(x => x.recipe), ['A', 'B', 'C']);
    assert.equal(r.recipes[0].score, 0.9);
    assert.equal(r.recipes[2].score, null);
  });
  test('不回显原始 prompt 与路径（含自动探测）', () => {
    const r = brief({ character: '', prompt: 'draw SUCROSE at /home/secret/path PROMPT_SECRET_XYZ' });
    assert.equal(r.cards.length, 1);
    const dump = JSON.stringify(r);
    assert.ok(!dump.includes('PROMPT_SECRET_XYZ'));
    assert.ok(!dump.includes('/home/secret'));
    assert.ok(!dump.includes('draw '));
  });
  test('自动探测命中多张卡时歧义不强选', () => {
    const r = brief({ character: '', prompt: 'sucrose and twin together, PROMPT_SECRET_ABC' });
    assert.equal(r.cards.length, 0);
    assert.ok(r.notes.some(n => n.includes('歧义')));
    assert.ok(!JSON.stringify(r).includes('PROMPT_SECRET_ABC'));
  });
  test('调参建议与 recommendTuning 一致', () => {
    const history = [
      { base: 'sdxl', ckpt: 'animagine', lora: 'sucrose_v1', style: 'anime', weight: 0.8, verdict: 'FAIL', score: 20, liked: false },
      { base: 'sdxl', ckpt: 'animagine', lora: 'sucrose_v1', style: 'anime', weight: 0.8, verdict: 'FAIL', score: 25, liked: false },
      { base: 'sdxl', ckpt: 'animagine', lora: 'sucrose_v1', style: 'anime', weight: 0.6, verdict: 'PASS', score: 92, liked: true },
      { base: 'sdxl', ckpt: 'animagine', lora: 'sucrose_v1', style: 'anime', weight: 0.6, verdict: 'PASS', score: 88, liked: true },
      { base: 'sdxl', ckpt: 'animagine', lora: 'sucrose_v1', style: 'anime', weight: 0.6, verdict: 'PASS', score: 95, liked: true },
    ];
    const expect = recommendTuning({ base: 'sdxl', ckpt: 'animagine', style: 'anime', lora: 'sucrose_v1', history, defaultWeight: 0.75 });
    assert.notEqual(expect.weight, 0.75);
    const r = brief({ character: 'sucrose', history });
    assert.equal(r.cards[0].tuning.weight, expect.weight);
    assert.equal(r.cards[0].tuning.samples, expect.samples);
    assert.equal(r.cards[0].tuning.confidence, expect.confidence);
    assert.deepEqual(r.cards[0].tuning.reasons, expect.reasons.slice(0, 3).map(s => s.replace(/\s+/g, ' ').trim().slice(0, 120)));
  });
  test('配方推荐真实接入 recommendRecipes 临时文件并按序截取', () => {
    for (let i = 0; i < 3; i += 1) recordFeedback({ recipe: 'Night Portrait', prompt: 'night portrait of a girl', style: 'anime', verdict: 'PASS', score: 95, liked: true }, feedbackFile);
    recordFeedback({ recipe: 'Sunset Beach', prompt: 'sunset beach', style: 'realistic', verdict: 'PASS', score: 90 }, feedbackFile);
    recordFeedback({ recipe: 'Old Clutter', prompt: 'clutter', style: 'anime', verdict: 'FAIL', score: 10 }, feedbackFile);
    const rec = recommendRecipes({ style: 'anime', prompt: 'night portrait', limit: 5 }, feedbackFile);
    assert.ok(rec.length >= 2);
    const r = brief({ recipes: rec });
    assert.ok(r.recipes.length <= 3 && r.recipes.length >= 2);
    assert.deepEqual(r.recipes.map(x => x.recipe), rec.slice(0, 3).map(x => x.recipe));
    assert.ok(!JSON.stringify(r).includes('prompt'));
  });
  test('返回结构与空输入稳健', () => {
    const r = buildBrief();
    assert.deepEqual(Object.keys(r).sort(), ['cards', 'notes', 'recipes']);
    assert.deepEqual(r.cards, []);
    assert.deepEqual(r.recipes, []);
    assert.ok(r.notes.length > 0);
    const weird = buildBrief({ rows: 'x', recipes: 'y', character: 123, history: 'z' });
    assert.deepEqual(weird.cards, []);
    assert.deepEqual(weird.recipes, []);
  });
  console.log('PASS ' + passed + ' tests');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
