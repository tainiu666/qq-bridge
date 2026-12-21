// 离线验收：只测纯函数 speedPlan，不联网、不碰状态；临时产物写入系统临时目录并清理。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import speedPlanDefault, { speedPlan } from '../src/draw-speed.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'speed-plan-test-'));
const log = [];
let passed = 0;

function deepFreeze(v) {
  if (v && typeof v === 'object') { for (const x of Object.values(v)) deepFreeze(x); Object.freeze(v); }
  return v;
}
function plan(input, label = '') {
  const snapshot = input === undefined ? undefined : JSON.stringify(input);
  if (input !== undefined) deepFreeze(input);
  const out = speedPlan(input);
  assert.deepEqual(Object.keys(out).sort(), ['draftSteps', 'notes', 'variants'], label + ' 返回字段固定');
  assert.ok(Array.isArray(out.notes) && out.notes.length > 0 && out.notes.every(n => typeof n === 'string' && n.length), label + ' notes 为非空字符串数组');
  assert.ok(Number.isInteger(out.variants) && out.variants >= 1 && out.variants <= 6, label + ' variants 范围 1..6');
  assert.ok(out.draftSteps === null || out.draftSteps === 12 || out.draftSteps === 20, label + ' draftSteps 仅 null/12/20');
  assert.equal(out.draftSteps === null, out.variants <= 1, label + ' 无试稿时 draftSteps=null');
  if (input !== undefined) assert.equal(JSON.stringify(input), snapshot, label + ' 不修改原输入');
  return out;
}
function test(name, fn) { fn(); passed++; log.push({ name, ok: true }); }

try {
  test('默认不传 mode 尊重旧行为：不启用试稿', () => {
    const r = plan({ prompt: '1girl, full body, holding sword, complex background' }, 'default');
    assert.equal(r.variants, 1);
    assert.equal(r.draftSteps, null);
  });
  test('默认无 mode 时显式 draft_variants 仍生效（旧行为）', () => {
    const r = plan({ prompt: '1girl, full body, holding sword', draft_variants: 3 }, 'old-explicit');
    assert.equal(r.variants, 3);
    assert.equal(r.draftSteps, 12, '无显式 mode 不因复杂内容加步');
  });
  test('三档：direct 直接高清 / balanced 2稿 / studio 3稿', () => {
    assert.deepEqual(plan({ prompt: '1girl, simple background', speed_mode: 'direct' }, 'direct'), { variants: 1, draftSteps: null, notes: plan({ prompt: '1girl, simple background', speed_mode: 'direct' }).notes });
    const b = plan({ prompt: '1girl, simple background', speed_mode: 'balanced' }, 'balanced');
    assert.equal(b.variants, 2); assert.equal(b.draftSteps, 12);
    const s = plan({ prompt: '1girl, simple background', speed_mode: 'studio' }, 'studio');
    assert.equal(s.variants, 3); assert.equal(s.draftSteps, 12);
  });
  test('显式 draft_variants 优先于 speed_mode', () => {
    assert.equal(plan({ speed_mode: 'balanced', draft_variants: 5 }, 'priority-5').variants, 5);
    assert.equal(plan({ speed_mode: 'studio', draft_variants: 2 }, 'priority-2').variants, 2);
    const off = plan({ speed_mode: 'studio', draft_variants: 1 }, 'priority-1');
    assert.equal(off.variants, 1); assert.equal(off.draftSteps, null);
    assert.equal(plan({ speed_mode: 'studio', draft_variants: 9 }, 'cap').variants, 6);
    assert.equal(plan({ speed_mode: 'balanced', draft_variants: 'abc' }, 'bad-explicit').variants, 2);
  });
  test('flow/千问禁用试稿（含显式 draft_variants）', () => {
    for (const [label, input] of [
      ['engine-flow', { engine: 'flow', speed_mode: 'studio' }],
      ['engine-comfy_flow', { engine: 'comfy_flow', speed_mode: 'balanced', draft_variants: 4 }],
      ['base-qwen', { base: 'qwen21', speed_mode: 'studio' }],
      ['image-default-qwen', { image: 'x.png', speed_mode: 'balanced' }],
      ['image-illustrious-flow', { image: 'x.png', base: 'illustrious', denoise: 0.55, speed_mode: 'studio' }],
      ['editMode', { editMode: 'restyle', speed_mode: 'studio' }],
      ['controlnet', { controlnet: 'canny', speed_mode: 'balanced', draft_variants: 3 }],
      ['spatial', { spatial: { pose: 'handoff_box' }, speed_mode: 'studio' }],
    ]) {
      const r = plan(input, label);
      assert.equal(r.variants, 1, label + ' 禁用试稿');
      assert.equal(r.draftSteps, null, label);
    }
    assert.equal(plan({ base: 'illustrious', speed_mode: 'studio' }, 'sdxl-text2img').variants, 3);
    assert.equal(plan({ engine: 'hq2', speed_mode: 'balanced' }, 'hq2').variants, 2);
  });
  test('显式 mode + 多候选 + 复杂内容 → 20 步；四类触发词逐一验证', () => {
    const cases = [
      ['手持道具', '1girl, holding umbrella, park'],
      ['复杂构图', '1girl, complex composition, intricate background'],
      ['多角色', '2girls, standing, street'],
      ['全身', '1girl, full body, white dress'],
      ['多角色-1girl1boy', '1girl, 1boy, classroom'],
      ['framing-full_body', '1girl, standing', { framing: 'full_body' }],
      ['中文-全身/手持', '少女全身像，手持折扇'],
      ['中文-双人', '双人合影，复杂背景'],
    ];
    for (const [label, prompt, extra] of cases) {
      const r = plan({ prompt, speed_mode: 'balanced', ...(extra || {}) }, label);
      assert.equal(r.draftSteps, 20, label + ' 应为 20 步');
      assert.equal(r.variants, 2, label);
      assert.ok(r.notes.some(n => n.includes('20 步')), label + ' 说明原因');
    }
  });
  test('复杂内容但不满足「显式 mode + 多候选」时仍用 12 步', () => {
    assert.equal(plan({ prompt: '1girl, full body, holding sword' }, 'no-mode').draftSteps, null);
    assert.equal(plan({ prompt: '1girl, full body, holding sword', draft_variants: 3 }, 'no-mode-explicit').draftSteps, 12);
    assert.equal(plan({ prompt: '1girl, full body, holding sword', speed_mode: 'direct' }, 'direct-complex').draftSteps, null);
  });
  test('显式 draft_steps 仅接受 12/20 并覆盖自适应', () => {
    assert.equal(plan({ prompt: '1girl, simple', speed_mode: 'balanced', draft_steps: 20 }, 'steps-20').draftSteps, 20);
    assert.equal(plan({ prompt: '1girl, full body, holding sword', speed_mode: 'studio', draft_steps: 12 }, 'steps-12').draftSteps, 12);
    const bad16 = plan({ prompt: '1girl, simple', speed_mode: 'balanced', draft_steps: 16 }, 'steps-16');
    assert.equal(bad16.draftSteps, 12);
    assert.ok(bad16.notes.some(n => n.includes('非法')));
    const bad8 = plan({ prompt: '1girl, full body, holding sword', speed_mode: 'studio', draft_steps: 8 }, 'steps-8');
    assert.equal(bad8.draftSteps, 20, '非法低步数被忽略，绝不降低');
    assert.equal(plan({ prompt: '1girl, simple', speed_mode: 'direct', draft_steps: 20 }, 'steps-direct').draftSteps, null);
    assert.equal(plan({ speed_mode: 'balanced', draft_variants: '3', draft_steps: '20' }, 'string-nums').draftSteps, 20);
  });
  test('别名、大小写与异常输入容错', () => {
    assert.equal(plan({ speedMode: 'BALANCED', prompt: '1girl' }, 'camel-mode').variants, 2);
    assert.equal(plan({ speedMode: 'studio', draftVariants: 4, prompt: '1girl' }, 'camel-variants').variants, 4);
    assert.equal(plan({ speed_mode: 'balanced', draftSteps: 20, prompt: '1girl' }, 'camel-steps').draftSteps, 20);
    assert.equal(plan({ speed_mode: 'turbo' }, 'bad-mode').variants, 1);
    assert.equal(plan({}, 'empty').variants, 1);
    assert.equal(plan(undefined, 'undefined').variants, 1);
    assert.equal(plan(null, 'null').variants, 1);
    assert.equal(speedPlanDefault, speedPlan, '默认导出与具名导出一致');
    assert.equal(plan({ prompt: '1girl', speed_mode: 'studio' }, 'fresh-a').notes === plan({ prompt: '1girl', speed_mode: 'studio' }, 'fresh-b').notes, false, 'notes 每次新数组');
  });
  test('严禁降低定稿参数：定稿字段不进入返回、原输入冻结不变、检查保持开启', () => {
    const input = { prompt: '1girl, full body, holding staff, complex background', loras: ['x:0.8'], size: '896x1216', steps: 20, hires: '1.68:0.55:26', upscale: false, face: false, check: true, seed: 12345, speed_mode: 'studio' };
    const r = plan(input, 'final-guard');
    assert.equal(r.variants, 3); assert.equal(r.draftSteps, 20);
    for (const k of ['steps', 'hires', 'size', 'check', 'seed', 'upscale', 'face']) assert.equal(Object.hasOwn(r, k), false, '返回不含定稿字段 ' + k);
    assert.equal(input.steps, 20); assert.equal(input.hires, '1.68:0.55:26'); assert.equal(input.size, '896x1216'); assert.equal(input.check, true);
    assert.ok(r.draftSteps <= input.steps, '试稿步数不高于定稿步数');
    assert.ok(r.notes.some(n => n.includes('定稿参数') && n.includes('检查')), '明确说明定稿与检查不变');
  });

  fs.writeFileSync(path.join(tmp, 'speed-plan-results.json'), JSON.stringify({ passed, results: log }, null, 2));
  const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'speed-plan-results.json'), 'utf8'));
  assert.equal(saved.passed, passed);
  assert.equal(saved.results.every(r => r.ok), true);
  console.log('speedPlan offline tests passed: ' + passed + ' groups; temp dir used & cleaned: ' + path.basename(tmp));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
