import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { directPrompt } from '../src/draw-director.js';
import { inspectDrawPrompt } from '../src/draw-prompt.js';

const cases = [];
const test = (name, fn) => cases.push([name, fn]);
const hasHan = s => /[\u3400-\u9fff]/.test(s);

test('返回结构与中文数组', () => {
  const r = directPrompt({ prompt: '女孩站在雨夜街头', base: 'qwen21', enhance: true });
  assert.deepEqual(Object.keys(r).sort(), ['checklist', 'negative', 'notes', 'prompt']);
  assert.ok(Array.isArray(r.notes) && Array.isArray(r.checklist));
  for (const s of [...r.notes, ...r.checklist]) {
    assert.equal(typeof s, 'string');
    assert.ok(s.trim().length > 0 && hasHan(s));
  }
  assert.ok(r.checklist.some(c => c.includes('雨夜')));
});

test('不增强原样仅建议', () => {
  const input = { prompt: '女孩站在雨夜街头', negative: '模糊', brief: '高头饰，留白，浅景深', base: 'qwen21' };
  const before = JSON.stringify(input);
  const r = directPrompt(input);
  assert.equal(r.prompt, input.prompt);
  assert.equal(r.negative, input.negative);
  assert.equal(JSON.stringify(input), before);
  assert.ok(r.notes.some(n => n.includes('未开启增强')));
  assert.ok(r.notes.some(n => n.includes('建议补充')));
  assert.ok(r.checklist.some(c => c.includes('留白')));
  assert.ok(r.checklist.some(c => c.includes('景深')));
});

test('locked/edit 即使 enhance 也不改原文', () => {
  for (const [key, value, label] of [['locked', true, '已锁定'], ['edit', true, '局部编辑'], ['edit', 'outfit', '局部编辑']]) {
    const r = directPrompt({
      prompt: '(deepseekchan:1.2), 1girl', negative: 'lowres', base: 'illustrious',
      brief: 'holding folding fan, sunglasses perched on head', enhance: true, [key]: value,
    });
    assert.equal(r.prompt, '(deepseekchan:1.2), 1girl');
    assert.equal(r.negative, 'lowres');
    assert.ok(r.notes.some(n => n.includes(label)));
    assert.ok(r.notes.some(n => n.includes('建议')));
  }
});

test('千问：按中文场景意图编写并补中文短句', () => {
  const r = directPrompt({
    prompt: '', base: 'qwen21', enhance: true,
    brief: '请画一个女孩在雨夜街头撑着折扇，高头饰，留白，绸缎服装，光源',
  });
  assert.ok(!r.prompt.startsWith('请画'));
  assert.ok(r.prompt.startsWith('女孩在雨夜街头撑着折扇'));
  assert.ok(r.prompt.includes('头顶多留空间，高头饰完整入镜'));
  assert.ok(r.prompt.includes('左右手分工清楚，手指贴合道具表面'));
  assert.ok(r.prompt.includes('展开的折扇，扇面与扇骨清晰，握住扇柄'));
  assert.ok(r.prompt.includes('绸缎褶皱处有柔和反光'));
  assert.ok(r.prompt.includes('主光从左上方照入，暗部有柔和反光'));
  assert.ok(r.prompt.includes('雨夜背景低对比，灯光柔和，不抢主体'));
  assert.ok(r.negative.includes('长杆') && r.negative.includes('棍棒') && r.negative.includes('扇面缺失'));
  assert.ok(!/extra headroom|open folding fan|low-contrast|key light/i.test(r.prompt));
  assert.ok(r.notes.some(n => n.includes('已按场景意图编写提示词')));
});

test('光辉：英文补句、权重与角色词保留、perched 改 resting', () => {
  const input = {
    prompt: '1girl, (deepseekchan:1.2), sunglasses (perched:1.3) on her head, holding folding fan, night rain street, smile',
    negative: 'lowres, watermark', base: 'illustrious', enhance: true,
  };
  const r = directPrompt(input);
  assert.ok(r.prompt.startsWith('1girl, (deepseekchan:1.2), sunglasses (resting:1.3) on her head'));
  assert.ok(!/\bperched\b/i.test(r.prompt));
  assert.ok(r.prompt.includes('clear left and right hand placement, fingers resting on the prop'));
  assert.ok(r.prompt.includes('open folding fan with visible fan-shaped leaf and ribs'));
  assert.ok(r.prompt.includes('low-contrast rainy night background, soft lights, subject stands out'));
  assert.ok(!/sunglasses resting on top of the head/i.test(r.prompt));
  assert.ok(!/主光|浅景深/.test(r.prompt));
  assert.ok(r.negative.startsWith('lowres, watermark'));
  for (const t of ['bird', 'stick', 'pole', 'rod', 'missing fan leaf']) assert.ok(r.negative.includes(t), t);
  assert.ok(r.notes.some(n => n.includes('perched') && n.includes('resting')));
  const again = directPrompt({ ...input, prompt: r.prompt, negative: r.negative });
  assert.equal(again.prompt, r.prompt);
  assert.equal(again.negative, r.negative);
  assert.ok(!again.notes.some(n => n.startsWith('已')));
});

test('权重与角色词原样保留', () => {
  const prompt = 'deepseekchan, (masterpiece:1.2), [[blue gradient hair]], (holding folding fan:1.1), night rain';
  const r = directPrompt({ prompt, negative: '(lowres:1.3)', base: 'illustrious', brief: '', enhance: true });
  assert.ok(r.prompt.startsWith(prompt));
  assert.ok(r.negative.startsWith('(lowres:1.3)'));
  assert.ok(r.prompt.includes('(masterpiece:1.2)') && r.prompt.includes('[[blue gradient hair]]'));
});

test('选择性：静物不塞人物/手/扇/鸟', () => {
  const r = directPrompt({
    prompt: 'no humans, coastal lighthouse, wide shot', negative: '', base: 'illustrious',
    brief: 'god rays, shallow depth of field', enhance: true,
  });
  assert.ok(r.prompt.includes('visible light shafts through thin mist'));
  assert.ok(r.prompt.includes('shallow depth of field, sharp subject'));
  assert.ok(!/bird|folding fan|fingers|rainy night|key light|sunglasses/i.test(r.prompt));
  assert.equal(r.negative, '');
  const empty = directPrompt({ prompt: '', brief: 'night rain, empty street, no people, shallow depth of field', base: 'illustrious', enhance: true });
  assert.ok(empty.prompt.includes('shallow depth of field'));
  assert.ok(!/subject stands out|low-contrast rainy night/i.test(empty.prompt));
});

test('折扇合拢时不强加展开约束', () => {
  const r = directPrompt({ prompt: '1girl, closed folding fan in right hand', negative: '', base: 'illustrious', brief: '', enhance: true });
  assert.ok(!/open folding fan/i.test(r.prompt));
  assert.ok(!/stick|pole|rod/i.test(r.negative));
});

test('墨镜中文 perched 只补负向鸟', () => {
  const r = directPrompt({ prompt: '墨镜架在头顶的女孩', negative: '', base: 'qwen21', brief: '墨镜 perched 在头顶', enhance: true });
  assert.equal(r.prompt, '墨镜架在头顶的女孩');
  assert.ok(r.negative.includes('鸟'));
  assert.ok(r.checklist.some(c => c.includes('墨镜')));
  assert.ok(!/resting/.test(r.prompt));
});

test('全身高头饰留白与左右手接触点', () => {
  const full = directPrompt({ prompt: '全身，高头饰女孩站在车站', negative: '', base: 'qwen21', enhance: true });
  assert.ok(full.prompt.includes('头顶与脚下留边，高头饰完整入镜'));
  const side = directPrompt({ prompt: '女孩右手拿着花束', negative: '', base: 'qwen21', enhance: true });
  assert.ok(side.prompt.includes('手指与掌心贴合道具，接触点明确'));
  const open = directPrompt({ prompt: '女孩手持雨伞', negative: '', base: 'qwen21', enhance: true });
  assert.ok(open.prompt.includes('左右手分工清楚，手指贴合道具表面'));
});

test('base/style 推断语言', () => {
  const q = directPrompt({ prompt: '雨夜撑伞的女孩', brief: '要景深', style: '千问', enhance: true });
  assert.ok(q.prompt.includes('浅景深，主体清晰'));
  assert.ok(q.prompt.includes('雨夜背景低对比'));
  assert.ok(!/shallow depth of field|low-contrast/.test(q.prompt));
  const l = directPrompt({ prompt: '1girl, umbrella, rainy night', brief: 'shallow depth of field', style: '光辉', enhance: true });
  assert.ok(l.prompt.includes('shallow depth of field, sharp subject'));
  assert.ok(l.prompt.includes('low-contrast rainy night background'));
  assert.ok(!/浅景深|雨夜背景/.test(l.prompt));
});

test('空输入与冻结自检兼容', () => {
  const e = directPrompt({});
  assert.equal(e.prompt, '');
  assert.equal(e.negative, '');
  assert.ok(e.notes.some(n => n.includes('为空')));
  assert.ok(Array.isArray(e.checklist) && e.checklist.length === 1);
  const q = directPrompt({ prompt: '女孩站在雨夜街头', base: 'qwen21', enhance: true });
  assert.ok(Array.isArray(inspectDrawPrompt({ prompt: q.prompt, negative: q.negative, base: 'qwen21', editMode: '' })));
});

test('临时目录快照读写后清理', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'art-director-'));
  try {
    const out = directPrompt({ prompt: '', brief: '雨夜撑伞的女孩，浅景深', base: 'qwen21', enhance: true });
    const file = path.join(tmp, 'out.json');
    fs.writeFileSync(file, JSON.stringify(out));
    const back = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(back.prompt, out.prompt);
    assert.ok(Array.isArray(back.notes));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('保留用户明确要求的鸟，黑手套需要核对底色', () => {
  const r = directPrompt({ prompt: 'woman, sunglasses on her head, a bird perched on her shoulder, black gloves',
    base: 'illustrious', enhance: true });
  assert.ok(!r.negative.includes('bird'));
  assert.ok(r.prompt.includes('bird perched'));
  assert.ok(r.checklist.some(x => x.includes('底色')));
  assert.ok(directPrompt({prompt:'folding fan is open'}).checklist.some(x=>x.includes('折扇')));
});

let failed = 0;
for (const [name, fn] of cases) {
  try {
    fn();
    process.stdout.write('ok - ' + name + '\n');
  } catch (err) {
    failed += 1;
    process.stdout.write('fail - ' + name + '\n  ' + (err && err.message ? err.message : err) + '\n');
  }
}
process.stdout.write((cases.length - failed) + '/' + cases.length + ' passed\n');
process.exitCode = failed ? 1 : 0;
