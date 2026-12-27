import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createDrawRouting, DRAW_ROUTE_RULE, drawStatsLine, localDrawFailure } from '../src/draw-gate.js';
import { drawResultFields, summarizeDraws } from '../src/draw-stats.js';
import { createMessageTurns } from '../src/message-turns.js';
import { drawBrief, composeDrawGuide, inspectDrawPrompt, needsIllustrationReview, reviewDrawing } from '../src/draw-prompt.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

// Same prompts as the florist A/B, seed 271828. Text replay only.
const floristA = 'adult woman florist in a flower shop, holding daisies, full body, blue apron, cream blouse, looking at viewer';
const floristB = 'adult woman florist, standing centered in a flower shop doorway, full body from head to shoes with clear space above her head and beneath both shoes, wearing a blue apron over a cream blouse, holding a small bouquet of white daisies with both hands at waist level, right hand gripping the stems and left hand supporting the bouquet, looking at viewer with a gentle smile, warm sunlight from the left, cool green shadow behind her, soft shadow of her shoes on the stone floor, flowers framing the sides but lower contrast than the subject, clean polished anime illustration';

test('figure finish preserves intentional flat style and distinguishes sketches', () => {
  const guide = s => composeDrawGuide(drawBrief(s));
  assert.match(guide('画张有质感的全身人物，不要平涂'), /角色定稿.*二次采样.*柔和明暗/);
  assert.match(guide('画张成年角色 R18 平涂插画'), /按要求保留平涂/);
  for (const msg of ['画个 R18 试稿','千问画个高画质人像','只改这张图的质感'])
    assert.doesNotMatch(guide(msg), /角色定稿/);
  const notes = prompt => inspectDrawPrompt({prompt,base:'illustrious'}).join(' ');
  assert.match(notes('anime, cel shading, smooth gradients'), /平涂与渐变厚涂/);
  assert.match(notes('full body, barefoot, high heels, sitting'), /赤脚.*双脚的支点/);
  assert.doesNotMatch(notes('full body, barefoot, sitting, feet flat on floor'), /赤脚|双脚的支点/);
  assert.ok(needsIllustrationReview('adult woman, visible vulva'));
  const review = reviewDrawing({prompt:'full_body, seated, feet flat on floor, matte skin, teal studio'},{}).join();
  assert.match(review,/背景实物.*FEET.*前脚掌.*塑料感/);
});

test('drawing guide selects only the requested subject and action', () => {
  assert.equal(drawBrief('晚上好呀'), null);
  assert.equal(drawBrief('只改昵称'), null);
  assert.equal(drawBrief('只修手机'), null);
  assert.equal(drawBrief('维修手表'), null);
  assert.equal(drawBrief('把语音改成日常音色'), null);
  assert.equal(drawBrief('大肥鱼帮我画一只猫').self, false);
  assert.equal(drawBrief('大肥鱼画一张你自己的头像').self, true);
  assert.equal(drawBrief('画你的宠物').self, false);
  assert.equal(drawBrief('大肥鱼，画一名花店店员').self, false);
  assert.equal(drawBrief('画大肥鱼的头像').self, true);
  assert.equal(drawBrief('画一张你自己的全身照').shot, 'full');
  const guide = text => composeDrawGuide(drawBrief(text));
  assert.match(guide('上一张手指画崩了，帮我修一下'), /优先局部处理/);
  assert.match(guide('帮我修手'), /优先局部处理/);
  assert.doesNotMatch(guide('用千问修复手指'), /优先局部处理/);
  assert.match(guide('画两位旅客在交接一把伞'), /【多人】/);
  assert.match(guide('画两位旅客在交接一把伞'), /【手与道具】.*谁递谁接.*同一件道具/);
  assert.match(guide('画一男一女在站台递礼盒'), /【多人】.*\n【手与道具】.*双方手腕/);
  assert.match(guide('画红衣女士在站台把礼盒递给蓝衣男士'), /【空间控制】.*spatial.*handoff_box/);
  for (const s of ['画两人递伞', '画两人全身递礼盒', '千问画两个女人递礼盒', '把衣服换成衬衫裙', '画一位店员手持礼物盒'])
    assert.doesNotMatch(guide(s), /handoff_box/, s);
  assert.match(guide('把衣服换成酒红色衬衫裙'), /【参考编辑】.*单图.*双参考.*遮挡/);
  assert.doesNotMatch(guide('画一位店员和另一位旅客的合照'), /谁递谁接/);
  assert.equal(drawBrief('把音色换成温柔的'), null);
  assert.doesNotMatch(guide('画无人花店，桌上放着一束雏菊'), /【手与道具】|【背景层次】/);
  assert.doesNotMatch(guide('只改花店招牌颜色，保留店员双手捧花的姿势'), /【手与道具】|【背景层次】/);
  assert.match(guide('画花店店员全身，双手捧花'), /【全身】.*\n【手与道具】/);
  assert.match(guide('画花店店员全身，双手捧花'), /【主体】.*身份特征.*LoRA.*identity_tags.*character_identity/);
  assert.match(guide('只改灯罩的颜色'), /【参考编辑】/);
  assert.doesNotMatch(guide('画只猫'), /光辉示例/);
  assert.doesNotMatch(guide('千问画花店店员'), /白瓷杯/);
  assert.doesNotMatch(guide('画没有人的山村风景画'), /1girl|blue eyes|【主体】/);
  assert.doesNotMatch(guide('画一张图，注入词XYZ'), /注入词XYZ/);
});

test('real QQ wake uses the triggering message, including when the reference directory is empty', async t => {
  const h = await bridgeHarness();
  t.after(() => h.close());
  h.setMode('reserved2');
  for (const key of ['group:456', 'private:123']) {
    const append = s => {
      h.appendSocialV2Message(key, 'fixture-person', s, s, false, false, 'm-' + s, [], '789', []);
      return h.getSocialV2State(key).lastUnreadSeq;
    };
    const self = append('画大肥鱼的头像');
    const pair = append('画两人合照');
    const hello = append('你好');
    const wake = seq => h.buildWakePromptV2(key, 'atMention@seq' + seq);
    assert.ok(wake(self).includes('blue gradient curly hair'));
    assert.ok(wake(pair).includes('【多人】'));
    assert.match(wake(pair), /【成图复核】.*\n【针对性重画】.*max_attempts=1/);
    assert.doesNotMatch(wake(hello), /【成图复核】/);
    assert.ok(!wake(pair).includes('blue gradient curly hair'));
    assert.ok(!wake(hello).includes('【画图构思】'));
    assert.match(wake(append('帮我画一张R18原创成年角色插画')), /【成人向插画】[\s\S]*【插画复核】.*衣领.*背景实物/);
    const roleGuide = wake(append('画张R18成年角色平涂插画，加细节 LoRA'));
    assert.match(roleGuide, /【角色卡】.*身份.*identity_tags/);
    assert.match(roleGuide, /【细节对照】.*固定种子和角色权重/);
    assert.match(roleGuide, /【细节对照】.*0\.55/);
    assert.doesNotMatch(wake(hello), /【插画复核】/);
    const flower = wake(append('画花店店员全身，双手捧花'));
    assert.match(flower, /【手与道具】.*人物自身左右.*接触点.*\n【背景层次】.*背景对比/);
    assert.match(flower, /【手与道具】.*接触点/);
    assert.match(wake(append('画一男一女递礼盒')), /【多人】.*\n【手与道具】.*谁递谁接/);
    assert.match(wake(append('画一男一女在站台交接礼盒')), /【空间控制】.*站台边缘.*视线落点.*handoff_box/);
    assert.match(wake(append('只修手')), /【画图构思】.*优先局部处理[\s\S]*【针对性重画】.*comfy_repair_hands/);
    assert.doesNotMatch(wake(hello), /【空间控制】|handoff_box/);
    assert.match(wake(append('把衣服换成酒红色衬衫裙')), /【参考编辑】.*换装.*袖口/);
    assert.doesNotMatch(wake(hello), /【手与道具】|【背景层次】/);
    assert.match(wake(append('画一个冬天的村庄，' + '雪'.repeat(240) + '，无人冬夜')), /【场景与静物】/);
  }
});

test('visual review points to measured cells, preserves intent and observes limits', () => {
  const got = { check_report: { reviewCells: { light: 'g20', edges: 'g02' } }, tries: 1 };
  const pair = reviewDrawing({ prompt: 'two adults, full body', seed: 0 }, got, { verdict: 'NEED_EYES' }).join();
  assert.match(pair, /亮度突出 g20.*边缘密集 g02/);
  assert.match(pair, /道具归属.*脚底.*待看拼版.*不要换种子/);
  const edit = reviewDrawing({ image: 'reference' }, { tries: 3, fidelity: { worst_cell: 'g10' } }).join();
  assert.match(edit, /comfy_compare.*指定范围/);
  assert.doesNotMatch(edit, /发色|鲸|手指/);
  assert.match(reviewDrawing({}, got, { reasons: ['疑似多手'] }).join(), /手部修正/);
  assert.match(reviewDrawing({}, got, { reasons: ['构图：脸贴边'] }).join(), /裁切修正/);
  assert.doesNotMatch(reviewDrawing({ prompt: 'no humans' }, {}).join(), /g00|手部修正/);
  assert.match(reviewDrawing({ prompt: floristB }, got, { hands: 1 }).join(), /接触点.*不凭框数/);
  assert.match(reviewDrawing({ prompt: 'two adults' }, got, { faces: 2, hands: 0 }).join(), /CENTER/);
  assert.match(reviewDrawing({ prompt: 'two adults' }, got, { faces: 2, hands: 2, handoff: true }).join(), /CENTER.*递接方向/);
  assert.match(reviewDrawing({ image: 'ref', edit_mode: 'outfit' }, got).join(), /旧衣残留.*袖口.*comfy_compare/);
});

// Same-seed station and single-reference wardrobe trials. Replay only the text here.
const pairA = 'two adults, a woman in a red coat giving a small yellow gift box to a man in a navy jacket, train platform, medium shot, side view, soft daylight, anime illustration';
const pairB = 'two adults, 1woman, 1man, medium shot, side view, facing each other on a train platform, woman on the left wearing a red coat offering one small yellow gift box, her right hand under the left edge of the box, man on the right wearing a navy jacket receiving the same box, his left palm supporting its right edge, both looking down at the box between them, soft daylight, subdued background, anime illustration';
const coatA = '把衣服换成一件酒红色长袖衬衫裙，白色翻领，黑色腰带。';
const coatB = '只更换服装。用一件酒红色长袖衬衫裙完整替换原有围裙、上衣和裙子。白色翻领，黑色腰带，裙摆到小腿。两边袖口收在手腕，双手和花束遮挡衣服前片。保留原图的脸、侧辫、耳饰、微笑、双手握花的位置、白雏菊及包装、黑鞋、花店门口、光影、全身构图和插画风格。';

test('station A/B distinguishes object edges and handedness from where people stand', () => {
  const notes = prompt => inspectDrawPrompt({ prompt }).join();
  assert.match(notes(pairA), /左右手.*道具接触点.*位置/);
  assert.match(notes(pairB), /人数重复/);
  assert.doesNotMatch(notes(pairB), /位置|左右手|接触点/);
  assert.equal(notes(pairB.replace('two adults, ', '')), '');
  assert.match(notes('two adults facing each other, medium shot, passing a gift box, left hand under the left edge, light from the right'), /左右手.*接触点.*位置/);
  assert.match(notes('two adults, waist up, woman on the left, man holding an umbrella in his right hand by the handle'), /位置/);
  assert.equal(notes('two adults, waist up, woman on the left giving a smile, man on the right watching a passing train'), '');
  assert.equal(notes('两人中景，左侧女士右手递出礼盒托住盒底，右侧男士右手接过盒子握住盒边'), '');
});

const spatial = { left: 'woman in a red coat, right hand under left edge', right: 'man in navy, left palm under right edge',
  center: 'one gift box between them', pose: 'handoff_box' };
const scene = '1woman, 1man, waist up, both holding the same box, train platform';
test('adult illustration guidance follows drawing intent, not colors or unrelated discussion', () => {
  assert.equal(drawBrief('R18 是什么意思'), null);
  assert.equal(drawBrief('聊点R18是什么意思'), null);
  assert.equal(drawBrief('画一张配色图').rated, false);
  assert.equal(drawBrief('画一张不要Ｒ１８的图').rated, false);
  assert.equal(needsIllustrationReview('（Ｒ－１８：１.２）'), true);
  for (const s of ['画红色图标', '画一张蓝色图片', '画黑白双色图案', '画一张不要R18的图', '画一张R180型号的车']) {
    assert.equal(drawBrief(s).rated, false, s);
  }
  for (const s of ['画成人向插画', '生成一张成人插画', '来张色图', '来点色图', '整点Ｒ１８图', '生成R-18插画', '帮我写nsfw提示词']) {
    const guide = composeDrawGuide(drawBrief(s));
    assert.match(guide, /【成人向插画】.*按用户指定尺度直接写.*主光.*材质.*adult_illustration/);
    assert.doesNotMatch(guide, /folded letter/);
  }
  assert.match(composeDrawGuide(drawBrief('成人向插画只改背景')), /只改指定范围/);
  const notes = inspectDrawPrompt({ prompt: 'adult woman, (R-18:1.1), waist up, anime, photorealistic, matte skin, glossy skin' });
  assert.match(notes.join(), /按指定尺度直接写.*主光方向.*皮肤材质.*画风冲突/);
  assert.deepEqual(inspectDrawPrompt({ prompt: 'solo, adult woman, waist up, cel shading', negative: 'nsfw' }), []);
  assert.equal(needsIllustrationReview('ordinary scene', { right: '(R_18:1.2)' }, false), true);
  assert.equal(needsIllustrationReview('adult woman', {}, true), true);
  assert.equal(needsIllustrationReview('R180'), false);
  assert.equal(needsIllustrationReview('adult woman, bare breasts'), true);
  assert.equal(needsIllustrationReview('solo', { right: '(bare_breasts:1.1)' }), true);
  assert.equal(needsIllustrationReview('adult, topless'), true);
  assert.equal(needsIllustrationReview('bare shoulders, portrait'), false);
  for (const phrase of ['nude', 'completely nude', 'naked', '全裸']) assert.equal(needsIllustrationReview(phrase), true);
  for (const phrase of ['nude lipstick', 'nude heels', 'nude palette', '裸色鞋']) assert.equal(needsIllustrationReview(phrase), false);
  const portrait = 'solo, 32 year old adult woman, high neck satin dress, dim violet velvet curtain';
  assert.match(reviewDrawing({ prompt: portrait }, {}).join(), /衣领.*背景实物/);
  assert.match(inspectDrawPrompt({ prompt: portrait, adultIllustration: true }).join(), /主光方向/);
  assert.doesNotMatch(inspectDrawPrompt({ prompt: portrait + ', warm light from upper left', adultIllustration: true }).join(), /主光方向/);
  assert.match(inspectDrawPrompt({ prompt: scene, spatial: { ...spatial, shared_style: 'cel shading' },
    negative: '(cel_shading:0.8)' }).join(), /正负词重复.*cel shading/);
});

test('rated portraits distinguish age evidence, medium, material and light cues', () => {
  const inspect = (prompt, extra = {}) => inspectDrawPrompt({ prompt, adultIllustration: true, ...extra }).join();
  for (const tag of ['R18, woman', '1girl, NSFW', '成人向，人物']) {
    assert.match(inspect(tag), /按指定尺度直接写/, tag);
    assert.doesNotMatch(inspect(tag), /补上 adult|年龄线索|未指定插画画法/, tag);
  }
  for (const tag of ['成年女性，平涂', '二十六岁，漫画', '十八岁，二次元', '59岁，动画插画',
    '18-year-old woman, cel-shaded', '61 years old, (cel_shading:1.1)', 'two adults, anime']) {
    assert.doesNotMatch(inspect(tag), /补上 adult, mature female, 1girl|年龄线索|未指定插画画法/, tag);
  }
  for (const tag of ['teen', '17岁', '十五岁', '未成年', '17-year-old', '未满18岁', 'under 18']) {
    const out = inspect('adult, illustration', { spatial: { right_identity: tag } });
    assert.match(out, /按指定尺度直接写/, tag);
    assert.doesNotMatch(out, /年龄线索|拒答/, tag);
  }
  assert.doesNotMatch(inspect('成年女性，插画，左侧窗光', { negative: 'teen, photograph' }), /冲突|主光方向/);
  assert.match(inspect('adult woman, satin, mirror-like, rim light, anime, raw photo'), /主光方向.*布料.*画风冲突/);
  assert.doesNotMatch(inspect('adult woman, anime, sunlight from the right, rim light'), /主光方向/);
  assert.doesNotMatch(inspect('只换外套', { editMode: 'outfit' }), /主光方向/);
  assert.doesNotMatch(reviewDrawing({ prompt: 'violet curtains' }, {}, { backgroundReview: '已提示' }).join(), /背景实物/);
});

test('rated SDXL advises about ink and competing colors without reordering or changing input', () => {
  const inspect = (prompt, options) => inspectDrawPrompt({ prompt, base: 'illustrious', adultIllustration: true, ...options }).join();
  const person = 'solo, adult woman, anime, waist up, key light from upper left';
  const initial = person + ', open emerald silk robe, clean ink lines, violet velvet curtains';
  const moved = 'violet velvet curtains, ' + person + ', open emerald silk robe, clean ink lines';
  for (const prompt of [initial, moved]) {
    assert.match(inspect(prompt), /clean lineart.*墨点.*串色/);
    assert.doesNotMatch(inspect(prompt, { adultIllustration: false }), /墨点|串色/);
    assert.doesNotMatch(inspect(prompt, { editMode: 'outfit' }), /墨点|串色/);
    assert.doesNotMatch(inspect(prompt, { base: 'qwen21' }), /墨点|串色/);
  }
  assert.doesNotMatch(inspect(initial + ', ink wash'), /墨点/);
  assert.doesNotMatch(inspect(person + ', (green robe:1.28), silk folds, (purple curtains:1.25), velvet, clean lineart'), /墨点|串色/);
  assert.match(composeDrawGuide(drawBrief('画一张成人向原创角色插画')), /基础色.*clean lineart/);
  assert.match(reviewDrawing({ prompt: initial }, {}).join(), /背景实物.*串色/);
});

test('region preflight checks template compatibility and accepts spatial positions', () => {
  assert.match(inspectDrawPrompt({ prompt: scene, spatial }).join(), /站台雨棚/);
  assert.deepEqual(inspectDrawPrompt({ prompt: 'station canopy, ' + scene, spatial }), []);
  const gaze = 'station canopy, ' + scene + ', both looking down at the box';
  assert.match(inspectDrawPrompt({ prompt: gaze, spatial }).join(), /低头看盒子/);
  assert.doesNotMatch(inspectDrawPrompt({ prompt: gaze.replace('both looking','woman looking'), spatial }).join(), /低头看盒子/);
  assert.deepEqual(inspectDrawPrompt({ prompt: gaze, spatial: { ...spatial,
    left: spatial.left + ', looking down at the box', right: spatial.right + ', looking at the gift' } }), []);
  assert.match(inspectDrawPrompt({ prompt: scene + ', anime', spatial: { ...spatial,
    shared_style: 'photorealistic' } }).join(), /画风冲突/);
  const mixed = { ...spatial, left_identity: 'red coat', right_identity: 'red coat', shared_style: 'anime illustration', right: 'photorealistic man' };
  const mixedNotes = inspectDrawPrompt({ prompt: scene, spatial: mixed }).join();
  assert.match(mixedNotes, /身份词相同/);
  assert.match(mixedNotes, /画风冲突/);
  assert.match(inspectDrawPrompt({ prompt: 'solo, full body', spatial }).join(), /总人数.*姿势/);
  assert.match(inspectDrawPrompt({ prompt: scene, spatial: { ...spatial, left: '1woman, red coat' } }).join(), /重复写人数/);
  assert.match(inspectDrawPrompt({ prompt: 'two adults, full body, giving a gift box', spatial }).join(), /侧身腰上/);
});

test('outfit diagnostics distinguish target clothing from a second reference', () => {
  const notes = (prompt, paired = false) => inspectDrawPrompt({ prompt, base: 'qwen21', editMode: 'outfit', paired }).join();
  assert.match(notes(coatA), /保留.*换装范围.*袖口/);
  assert.equal(notes(coatB), '');
  assert.match(notes('换装，保留原图人脸', true), /双参考/);
  assert.equal(notes('只借第二张的衣服，保留人物脸与背景', true), '');
  assert.equal(notes('只换上衣，保留半裙与背景'), '');
  const obscured = '整套替换为酒红色长袖衬衫裙，白色翻领，前襟一排浅色纽扣，黑色细腰带，酒红袖口到手腕。保留原来的侧辫和微笑，双手捧花遮挡腰部。';
  assert.match(notes(obscured), /腰带被遮挡/);
  assert.equal(notes(obscured.replace('黑色细腰带', '一条黑色细腰带从手后连续穿过')), '');
  assert.equal(notes(obscured.replace('黑色细腰带', '两条黑色细腰带')), '');
});

test('prompt diagnostics handle weighted tags without changing the input', () => {
  const input = Object.freeze({ prompt: '2girls, solo, (full_body:1.1), upper body, from above, from below, red dress',
    negative: '(red_dress:0.8)' });
  const findings = inspectDrawPrompt(input).join(' ');
  for (const token of ['人数冲突', '景别冲突', '机位冲突', '正负词重复', 'red dress']) assert.ok(findings.includes(token));
  assert.deepEqual(inspectDrawPrompt({ prompt: '1girl, solo, upper body, black and white dress, warm light' }), []);
  assert.deepEqual(inspectDrawPrompt({ prompt: '只改灯罩颜色，保留构图和灯座', base: 'qwen21', editMode: 'restyle' }), []);
  assert.match(inspectDrawPrompt({ prompt: '中景。两位旅客在站台交换雨伞。', base: 'qwen21' }).join(), /位置/);
  const handoff = '两位旅客在站台交换雨伞。前景红衣人递伞，后方灰衣人接伞。';
  const suggestions = inspectDrawPrompt({ prompt: handoff, base: 'qwen21' }).join();
  assert.doesNotMatch(suggestions, /位置/);
  assert.match(suggestions, /左右手.*接触点/);
  assert.deepEqual(inspectDrawPrompt({ prompt: handoff + '前者右手握伞杆，后者左手接过伞柄。', base: 'qwen21' }), []);
});

test('florist A/B distinguishes handedness, contact and background emphasis', () => {
  const input = Object.freeze({ prompt: floristA });
  assert.match(inspectDrawPrompt(input).join(), /左右手.*道具接触点.*背景可能抢主体/);
  assert.deepEqual(inspectDrawPrompt({ prompt: floristB }), []);
  const notes = prompt => inspectDrawPrompt({ prompt }).join();
  assert.match(notes('on the left, holding a cup by its handle'), /左右手/);
  assert.doesNotMatch(notes('on the left, holding a cup by its handle'), /接触点/);
  assert.match(notes('right hand holding a cup, door handle behind her'), /接触点/);
  assert.doesNotMatch(notes('right hand holding a cup'), /左右手/);
  assert.deepEqual(inspectDrawPrompt({ prompt: '(right_hand_holding_the_handle:1.2), white background' }), []);
  assert.match(notes('双手捧花，右手握花茎'), /左右手/);
  assert.match(notes('花店店员，右手握花茎，左手托包装纸'), /背景可能抢主体/);
  assert.deepEqual(inspectDrawPrompt({ prompt: '花店店员，右手握花茎，左手托包装纸，背景轻微虚化', base: 'qwen21' }), []);
});

test('intentional scenery, simple gestures and preserved edits get no prop or focus nudges', () => {
  for (const prompt of ['no humans, flower shop, busy background', '1girl, full body, holding hands, simple background',
    '花店店员，背景为主', '无人夜市，霓虹招牌', '人像，左手比心，右手自然垂下', '右手握杯柄，白底']) {
    assert.deepEqual(inspectDrawPrompt({ prompt }), [], prompt);
  }
  assert.deepEqual(inspectDrawPrompt({ prompt: '只把围裙改成蓝色，保留花店店员捧花的姿势', base: 'qwen21', editMode: 'restyle' }), []);
  assert.match(inspectDrawPrompt({ prompt: '改为双手捧花，保留衣服', base: 'qwen21', editMode: 'pose' }).join(), /左右手.*接触点/);
});

test('local failures distinguish uncertain receipt, memory, connection and QA', () => {
  for (const [text, status] of [['等图超时', 'timeout'], ['CUDA out of memory', 'oom'],
    ['连不上 ComfyUI', 'offline'], ['节点校验失败', 'error']]) {
    assert.equal(localDrawFailure(text).status, status);
  }
  assert.equal(localDrawFailure('', { killed: true }).status, 'timeout');
  assert.equal(localDrawFailure('', {}, { fidelity: { gate: 'unscored' } }).status, 'fidelity');
  assert.match(DRAW_ROUTE_RULE, /temporarily unavailable.*停止云端重试.*本地未试.*一次 comfy_draw/);
  assert.match(DRAW_ROUTE_RULE, /参数错误或限定通道不切换/);
  assert.match(DRAW_ROUTE_RULE, /云端内容拒绝就回本地重画，默认严格质量闸/);
});

test('temporary cloud advice expires per operation, clears on success and ignores ordinary 400', () => {
  let t = 1;
  const routing = createDrawRouting(() => t);
  const result = (tool, error) => routing.observe({ type: 'result', tool, ok: !error, error });
  result('generate_image', '400 bad size');
  result('other', 'HTTP 503');
  assert.equal(routing.hint(), DRAW_ROUTE_RULE);
  result('generate_image', '400 Service temporarily unavailable');
  result('edit_image', 'HTTP 503');
  result('generate_images', '');
  assert.match(routing.hint(), /当前云端改图刚报临时不可用/);
  t += 120000;
  assert.equal(routing.hint(), DRAW_ROUTE_RULE);
});

test('cloud temporary 400, ordinary 400 and overlapping old rows stay distinct', () => {
  const event = (type, n, extra) => ({ type, ts: new Date(10000 + n).toISOString(), tool: 'generate_image', ...extra });
  const [, cloud] = summarizeDraws([
    event('call', 0), event('call', 1),
    event('result', 2, { ok: false, error: '400 Service temporarily unavailable' }),
    event('result', 3, { ok: false, error: '400 invalid parameter' }),
    event('call', 4), event('result', 14, { ok: true }),
  ]);
  assert.deepEqual({ ...cloud.failures }, { 云端临时不可用: 1, 其他: 1 });
  assert.equal(cloud.timed, 1);
  assert.equal(cloud.p95Ms, 10);
});

test('DSH call/result logs only allowlisted metrics, preserving pending review', async () => {
  const logs = [];
  const turns = createMessageTurns({
    reverse: new Map([['s', 'group:1']]), isCurrentSession: () => true, recordSessionUsage() {},
    runWithDeliveryLock: (_, fn) => fn(), log: (...args) => assert.fail(String(args)),
    isSendToolName: () => false, pendingSendToolCalls: new Map(), replyOrigins: { observe() {} },
    collectors: new Map(), toolCallNames: new Map(), sanitizeToolArgs: () => '',
    appendToolLog: row => logs.push(row),
  });
  const send = (type, data) => turns.dispatchDshFrame({ payload: {
    type: 'session/event', sessionId: 's', event: { type, data },
  } });
  const line = drawStatsLine({ scores: [77.2, 90], tries: 2, seed: 0, color_retry: true,
    timings: [{ queueMs: 5, checkMs: 1 }, { queueMs: 2, checkMs: 8 }] },
  { status: 'NEED_EYES', totalMs: 100, qaMs: 23, engine: 'hq2', base: 'illustrious' });
  await send('tool/call', { name: 'mcp__comfy__comfy_draw', callId: 'A' });
  await send('tool/result', { message: { source: { callId: 'A' },
    content: [{ text: 'PATH=private\n' + line + ' prompt=private' }] } });
  const draw = logs[1].draw;
  assert.equal(draw.seed, 0);
  assert.equal(draw.queueMs, 7);
  assert.equal(draw.executionMs, undefined);
  assert.equal(draw.scores, '77.2/90');
  assert.equal(draw.checkMs, 9);
  assert.equal(draw.qaMs, 23);
  assert.doesNotMatch(JSON.stringify(draw), /private/);
  assert.equal(summarizeDraws(logs)[0].needsReview, 1);
  assert.deepEqual(drawResultFields('other', line, 42), {});
  assert.deepEqual(drawResultFields('mcp__comfy__comfy_repair_hands',
    'PATH=private.png\nDRAW engine=hand tries=1 status=NEED_EYES executionMs=7000', 9500),
  { draw: { engine: 'hand', status: 'NEED_EYES', tries: 1, executionMs: 7000, elapsedMs: 9500 } });
});

test('thigh framing is explicit, unlike thigh-high clothing', () => {
  const inspect = text => inspectDrawPrompt({ prompt: 'adult woman, ' + text }).join();
  for (const text of ['from head to mid thighs', 'head-to-mid-thigh', 'thigh up', 'mid-thigh shot', 'cowboy_shot', '头顶到大腿中段']) {
    assert.doesNotMatch(inspect(text), /缺少景别|景别冲突/);
    assert.match(inspect('full body, ' + text), /景别冲突/);
    assert.match(composeDrawGuide(drawBrief('画成年女性 ' + text)), /大腿中景/);
  }
  assert.match(inspect('thigh-high boots'), /缺少景别/);
  assert.match(inspect('close up, mid-thigh shot'), /景别冲突/);
});

test('stdio MCP translates auto style for both engines against a rejecting mock, no GPU job', async t => {
  const yanagi = 'ZZZ_YanagiTsukishiro_ILv1.0.safetensors';
  const slider = 'add_detail_slider_illustrious_v1.2.safetensors';
  const role = 'yae-miko-officialart-illustriousxl-lora-nochekaiser.safetensors';
  const calls = [];
  let requests = 0;
  const mock = createServer(async (req, res) => {
    requests++;
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/object_info') {
      return res.end(JSON.stringify({ CheckpointLoaderSimple: {
        input: { required: { ckpt_name: [['waiIllustriousSDXL_v170.safetensors']] } },
      }, ControlNetLoader: { input: { required: { control_net_name: [['controlnet-canny-sdxl.safetensors']] } } },
      LoraLoader: { input: { required: { lora_name: [[slider, role, yanagi]] } } },
      UNETLoader: { input: { required: { unet_name: [['qwen_image_2.1_int8_convrot.safetensors']] } } },
      CLIPLoader: { input: { required: { clip_name: [['qwen3vl_8b_int8_convrot.safetensors']] } } },
      VAELoader: { input: { required: { vae_name: [['qwen_image_2.1_vae_bf16.safetensors']] } } } }));
    }
    if (req.url === '/upload/image') {
      req.resume();
      return res.end(JSON.stringify({ name: 'fixture_pose.png' }));
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (req.url === '/prompt') calls.push(JSON.parse(raw));
    res.writeHead(400);
    res.end('{"error":{"message":"fixture stop"}}');
  });
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  t.after(() => mock.close());
  // 临时配方库只放合成数据，用来验 comfy_recipes lint 与 recipe_id 的 RECIPE_LINT 回执。
  const recipeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'draw-runtime-recipes-'));
  t.after(() => { try { fs.rmSync(recipeDir, { recursive: true, force: true }); } catch {} });
  const recipeFile = path.join(recipeDir, 'draw-recipes.json');
  fs.writeFileSync(recipeFile, JSON.stringify({ version: 2, recipes: [
    { id: 'dr-lint-fixture', name: '旧配方', version: 2, prompt: 'adult woman, anime, waist up', base: 'illustrious', steps: 30, face: true },
  ] }), 'utf8');
  const client = new Client({ name: 'draw-audit', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath, args: ['src/mcp-comfy.js'],
    env: { ...process.env, COMFY_URL: 'http://127.0.0.1:' + mock.address().port, QQB_DRAW_RECIPES_FILE: recipeFile,
      QQB_GPU_LEASE_FILE: path.join(recipeDir, 'lease.json'), QQB_DRAW_JOBS_FILE: path.join(recipeDir, 'jobs.jsonl'),
      QQB_QA_WORKER: '0' } });
  await client.connect(transport);
  t.after(() => client.close());
  const preview = await client.callTool({ name: 'comfy_draw', arguments: {
    prompt: 'solo, 2girls, upper body, full body', preview_prompt: true, loras: ['fixture'],
  } });
  assert.match(preview.content[0].text, /未出图.*\n.*人数冲突/);
  assert.doesNotMatch(preview.content[0].text, /PATH=/);
  const editPreview = await client.callTool({ name: 'comfy_draw', arguments: {
    prompt: '橙色灯罩', preview_prompt: true, edit_mode: 'restyle',
  } });
  assert.match(editPreview.content[0].text, /未出图.*qwen21.*\n.*保留/);
  assert.doesNotMatch(editPreview.content[0].text, /PATH=/);
  const recipes = await client.callTool({ name: 'comfy_recipes', arguments: { action: 'list' } });
  assert.match(recipes.content[0].text, /"lintOk": false/);
  assert.match(recipes.content[0].text, /配方 lint 提醒/);
  assert.match(recipes.content[0].text, /steps=30/);
  const feedback = await client.callTool({ name:'comfy_recipes', arguments: {
    action:'feedback', id:'dr-lint-fixture', liked:true, prompt:'blue umbrella', style:'anime' } });
  assert.notEqual(feedback.isError, true);
  const recommended = await client.callTool({ name:'comfy_recipes', arguments: {
    action:'recommend', prompt:'blue umbrella', style:'anime' } });
  assert.equal(JSON.parse(recommended.content[0].text)[0].recipe, 'dr-lint-fixture');
  const recipePreview = await client.callTool({ name: 'comfy_draw', arguments: {
    recipe_id: 'dr-lint-fixture', preview_prompt: true,
  } });
  assert.match(recipePreview.content[0].text, /提示词预检/);
  assert.match(recipePreview.content[0].text, /RECIPE_LINT=.*steps=30/);
  for (const [prompt, expected] of [[floristA, /左右手[\s\S]*道具接触点[\s\S]*背景可能抢主体/], [floristB, /未发现已知文字冲突/],
    [pairA, /左右手[\s\S]*道具接触点[\s\S]*位置/], [pairB, /人数重复/]]) {
    const reply = await client.callTool({ name: 'comfy_draw', arguments: { prompt, preview_prompt: true } });
    assert.match(reply.content[0].text, expected);
    assert.doesNotMatch(reply.content[0].text, /PATH=/);
  }
  for (const [prompt, edit_reference, expected] of [[coatA, undefined, /换装范围/], [coatB, undefined, /未发现已知文字冲突/],
    ['换装，保留人物脸', 'not-accessed.png', /双参考/]]) {
    const reply = await client.callTool({ name: 'comfy_draw', arguments: {
      prompt, base: 'qwen21', edit_mode: 'outfit', edit_reference, preview_prompt: true,
    } });
    assert.match(reply.content[0].text, expected);
    assert.doesNotMatch(reply.content[0].text, /PATH=/);
  }
  const spatialCall = overrides => client.callTool({ name: 'comfy_draw', arguments: {
    prompt: scene, spatial, seed: 314159, ...overrides,
  } });
  const repair = await client.callTool({ name: 'comfy_repair_hands',
    arguments: { path: 'refs/out/no-such-hand-fixture.png', prompt: 'a hand' } });
  assert.equal(repair.isError, true);
  assert.doesNotMatch(repair.content[0].text, /PATH=/);
  assert.equal((await spatialCall({ reuse_identity: true })).isError, true);
  assert.match((await spatialCall({ preview_prompt: true })).content[0].text, /未出图.*\nSPATIAL=3 区.*handoff_box/);
  for (const opts of [{ base: 'qwen21' }, { controlnet: 'depth' }, { image: 'nonexistent.png' },
    { spatial: { ...spatial, split: .4 } }, { spatial: { ...spatial, strength: 4 } }]) {
    assert.equal((await spatialCall(opts)).isError, true);
  }
  const draftIgnored = await client.callTool({ name: 'comfy_draw', arguments: {
    prompt: 'adult woman, anime, waist up', engine: 'flow', draft_variants: 4, preview_prompt: true,
  } });
  assert.notEqual(draftIgnored.isError, true);
  assert.match(draftIgnored.content[0].text, /未出图[\s\S]*draft_variants 仅 hq2/);
  const artPreview = async args => client.callTool({ name: 'comfy_draw', arguments: {
    prompt: 'night, solo, black gloves', preview_prompt: true, brief: '雨夜车站', ...args } });
  assert.equal((await artPreview({draft_only:true})).isError, true);
  assert.equal((await artPreview({base:'qwen21',finish_strength:.3})).isError, true);
  assert.match((await artPreview({augment_prompt:true,preserve_prompt:true})).content[0].text,
    /PROMPT=night, solo, black gloves\n/);
  assert.match((await artPreview({draft_only:true,draft_variants:2,visual_target:'night train'})).content[0].text, /PROMPT=/);
  const draftHq2 = await client.callTool({ name: 'comfy_draw', arguments: {
    prompt: 'adult woman, anime, waist up', engine: 'hq2', draft_variants: 3, preview_prompt: true,
  } });
  assert.doesNotMatch(draftHq2.content[0].text, /draft_variants 仅 hq2/);
  const rankSingle = await client.callTool({name:'comfy_draw', arguments:{
    prompt:'solo, blue hair', rank_character:'deepseekchan', draft_variants:1,
  }});
  assert.equal(rankSingle.isError, true);
  assert.match(rankSingle.content[0].text, /draft_variants/);
  const badDepth = await client.callTool({name:'comfy_draw', arguments:{
    prompt:'standing', depth_guide:'missing.png', preview_prompt:true,
  }});
  assert.equal(badDepth.isError, true);
  assert.match(badDepth.content[0].text, /openpose/);
  const needSource = await client.callTool({ name: 'comfy_draw', arguments: {
    prompt: 'adult woman, anime, waist up', min_identity: 0.8,
  } });
  assert.equal(needSource.isError, true);
  assert.match(needSource.content[0].text, /min_identity[\s\S]*源图|identity_src/);
  const badIdentity = await client.callTool({ name: 'comfy_draw', arguments: {
    prompt: 'adult woman, anime, waist up', identity_src: 'refs/pick/does-not-exist.png',
  } });
  assert.equal(badIdentity.isError, true);
  assert.match(badIdentity.content[0].text, /身份对照源图不可用/);
  const checkIdentity = await client.callTool({ name: 'comfy_check', arguments: {
    path: 'refs/out/does-not-exist.png', identity_src: 'refs/pick/does-not-exist.png',
  } });
  assert.equal(checkIdentity.isError, true);
  assert.match(checkIdentity.content[0].text, /检查图片被拒绝/);
  assert.equal(requests, 0);
  const maturePreview = await client.callTool({ name:'comfy_draw', arguments: {
    prompt: 'adult woman, waist up, cel shading, matte skin, glossy skin', adult_illustration: true, preview_prompt: true,
  } });
  assert.match(maturePreview.content[0].text, /未出图[\s\S]*按指定尺度直接写[\s\S]*皮肤材质/);
  const incomplete = await client.callTool({ name: 'comfy_draw', arguments: {
    prompt: 'R18, woman, waist up', preview_prompt: true,
  } });
  assert.match(incomplete.content[0].text, /未出图[\s\S]*按指定尺度直接写/);
  const drawing = opts => client.callTool({name:'comfy_draw', arguments:{
    prompt:'adult woman, anime, cel shading, from head to mid thighs, side light', adult_illustration:true, hires:false, ...opts,
  }});
  const previewText = async opts => (await drawing({preview_prompt:true, ...opts})).content[0].text;
  assert.match(await previewText({quality:true}), /背景褶皱.*0\.55/);
  assert.doesNotMatch(await previewText({quality:'cel'}), /较高细节权重|缺少景别/);
  const manual = await previewText({quality:true, loras:[{name:slider, weight:.4}]});
  assert.match(manual, /手填细节滑块优先/);
  assert.doesNotMatch(manual, /重复指定|较高细节权重/);
  assert.match(await previewText({prompt:'lora:add_detail:0.7, adult woman', loras:['加细节滑块:0.9']}), /重复指定/);
  assert.match(await previewText({engine:'flow', quality:'cel'}), /仅适用于 hq2/);
  const fullRole = {prompt:'adult woman, anime, nude, full body, left side light', loras:[{name:yanagi,weight:.8}], remove_outfit:true};
  assert.match(await previewText(fullRole), /全身单次采样按试稿/);
  assert.doesNotMatch(await previewText({...fullRole,hires:true}), /单次采样按试稿/);
  for (const opts of [{base:'qwen21'}, {loras:[]}])
    assert.equal((await drawing({...fullRole, ...opts, preview_prompt:true})).isError, true);
  for (const opts of [{adult_illustration:false}, {prompt:fullRole.prompt+', 17 years old'}, {prompt:'adult woman, anime, dress'}])
    assert.notEqual((await drawing({...fullRole, ...opts, preview_prompt:true})).isError, true);
  assert.match(await previewText({loras:[role]}), /identity_tags/);
  assert.doesNotMatch(await previewText({loras:[role], preserve_prompt:true}), /identity_tags/);
  assert.match(await previewText({loras:[role], prompt:'adult woman, anime, '+ 'x, '.repeat(18)}), /背景和景别提前/);
  assert.equal((await drawing({base:'qwen21', quality:'cel'})).isError, true);
  assert.equal(requests, 0);
  for (const [engine, prompt, style] of [['hq2', '黑白摄影，茶壶', 'monochrome'],
    ['flow', 'black and white dress', undefined]]) {
    const result = await client.callTool({ name: 'comfy_draw', arguments: {
      prompt, engine, seed: 0, check_style: 'auto', retry_on_quality_failure: true, max_attempts: 2, preserve_prompt: true,
    } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /fixture stop/);
    assert.doesNotMatch(result.content[0].text, /PATH=|dashscope/);
    const payload = calls.at(-1);
    assert.equal(payload.extra_data?.extra_pnginfo?.qq_check_style, style);
    assert.equal(Object.values(payload.prompt).find(n => n.class_type === 'KSampler').inputs.seed, 0);
  }
  assert.equal(calls.length, 2);
  const promptPlan = await client.callTool({name:'comfy_prompt', arguments:{
    brief:'画一个女孩在雨夜撑伞',
    prompt:'lora:foo.safetensors:0.8, masterpiece, 1girl, holding umbrella, steps=20',
    target:'cloud', character:'八重神子',
  }});
  const planned = JSON.parse(promptPlan.content[0].text);
  assert.equal(planned.target, 'cloud');
  assert.doesNotMatch(planned.prompt, /lora:|steps=|masterpiece|\.safetensors/);
  assert.ok(planned.character && planned.character.identity.includes('pink hair'));
  const promptPreview = await client.callTool({name:'comfy_prompt', arguments:{
    prompt:'1girl, 1girl, standing, soft light from left', target:'illustrious', enhance:false,
  }});
  assert.equal(JSON.parse(promptPreview.content[0].text).prompt, '1girl, standing, soft light from left');
  const catalog = await client.callTool({name:'comfy_catalog', arguments:{kind:'lora', query:'八重神子'}});
  const yae = JSON.parse(catalog.content[0].text).loras[0];
  assert.equal(yae.triggers, 'yae miko');
  assert.ok(yae.identity_tags.includes('pink hair'));
  const combined = await artPreview({plan_character:'八重神子',speed_mode:'balanced',draft_only:true});
  assert.match(combined.content[0].text, /BRIEF=/);
  assert.ok(combined.content[0].text.includes(yae.name),combined.content[0].text);
  assert.match(combined.content[0].text, /试稿 2 张/);
  const complex = await artPreview({prompt:'solo, holding a fan',speed_mode:'studio',draft_only:true});
  assert.match(complex.content[0].text, /试稿 3 张/);
  assert.match(complex.content[0].text, /试稿用 20 步/);
  assert.equal((await artPreview({speed_mode:'direct',draft_only:true})).isError,true);
  const entry = await client.callTool({name:'comfy_catalog', arguments:{kind:'lora', query:yanagi}});
  assert.ok(JSON.parse(entry.content[0].text).loras[0].outfit_tags.includes('black skirt'));
  for (const engine of ['hq2', 'flow']) {
    const result = await drawing({...fullRole, engine, hires:engine === 'hq2' ? undefined : false});
    assert.match(result.content[0].text, /fixture stop/);
    const graph = calls.at(-1).prompt;
    const samplers = Object.values(graph).filter(n=>n.class_type==='KSampler');
    assert.deepEqual(samplers.map(s=>s.inputs.steps), engine==='hq2' ? [20,26] : [28]);
    const {positive, negative} = samplers[0].inputs;
    assert.match(graph[positive[0]].inputs.text, /yngtskchr.*pink hair.*full body/);
    assert.doesNotMatch(graph[positive[0]].inputs.text, /black skirt/);
    assert.match(graph[negative[0]].inputs.text, /black skirt/);
  }
  for (const options of [{engine:'hq2'}, {engine:'flow'}, {character_identity:false},
    {preserve_prompt:true}, {preserve_prompt:true, character_identity:true}, {adult_illustration:false}]) {
    const result = await drawing({loras:[{name:'八重神子',weight:.8}],...options});
    assert.match(result.content[0].text, /fixture stop/);
    const graph = calls.at(-1).prompt;
    const sampler = Object.values(graph).find(n=>n.class_type==='KSampler').inputs;
    const words = graph[sampler.positive[0]].inputs.text;
    assert.match(words, /^yae miko,/);
    assert.equal(words.includes('pink hair'), options.character_identity ?? (!options.preserve_prompt && options.adult_illustration !== false));
    assert.doesNotMatch(words, /kimono|miko outfit|shrine maiden/);
  }
  for (const [opts, weights] of [[{}, []], [{quality:'cel'}, [.55]], [{quality:true}, [.9]],
    [{quality:'cel', loras:[{name:slider,weight:.38}]}, [.38]], [{quality:true, loras:['加细节滑块:0.55']}, [.55]]]) {
    const result = await drawing(opts);
    assert.match(result.content[0].text, /fixture stop/);
    const layers = Object.values(calls.at(-1).prompt).filter(n=>n.class_type==='LoraLoader');
    assert.deepEqual(layers.map(n=>[n.inputs.lora_name,n.inputs.strength_model,n.inputs.strength_clip]),
      weights.map(w=>[slider,w,w]));
  }
  for (const engine of ['flow','hq2']) {
    const result = await client.callTool({ name: 'comfy_draw', arguments: {
      engine, prompt: 'adult woman, high collar, (cel_shading:1.15)', negative: 'flat color, user tag',
      adult_illustration: true, hires: false,
    } });
    assert.match(result.content[0].text, /fixture stop/);
    const graph = calls.at(-1).prompt;
    const sampler = Object.values(graph).find(n => n.class_type === 'KSampler').inputs;
    assert.match(graph[sampler.positive[0]].inputs.text, /\(cel_shading:1.15\)/);
    const neg = graph[sampler.negative[0]].inputs.text;
    assert.doesNotMatch(neg, /cel shading|plain shading/);
    assert.match(neg, /flat color, user tag/);
    assert.match(neg, /watermark/);
  }
  const portrait = '半身，成年女性站在树下，右侧日光';
  for (const style of ['平涂', '(cel_shading:1.15)', 'cel-shaded']) {
    const prompt = portrait + '，' + style + '，mature face';
    const result = await client.callTool({ name: 'comfy_draw', arguments: {
      base: 'qwen21', prompt, adult_illustration: true, negative: 'user tag',
    } });
    assert.match(result.content[0].text, /fixture stop/);
    const encoded = Object.values(calls.at(-1).prompt).find(n => n.class_type === 'TextEncodeQwenImage21');
    assert.equal(encoded.inputs.prompt, prompt);
    assert.doesNotMatch(encoded.inputs.negative_prompt, /mature face|anime|illustration/);
    assert.match(encoded.inputs.negative_prompt, /user tag/);
    assert.match(encoded.inputs.negative_prompt, /plastic skin/);
  }
  for (const no_makeup of [false, true]) {
    const result = await client.callTool({ name: 'comfy_draw', arguments: {
      prompt: portrait, base: 'qwen21', no_makeup,
    } });
    assert.match(result.content[0].text, /fixture stop/);
    const encoded = Object.values(calls.at(-1).prompt).find(n => n.class_type === 'TextEncodeQwenImage21');
    assert.equal(encoded.inputs.prompt === portrait, no_makeup);
  }
  const attempt = await spatialCall({ steps: 20, size: '896x1216', hires: '1.68:0.55:26', upscale: false });
  assert.match(attempt.content[0].text, /fixture stop/);
  const graph = calls.at(-1).prompt;
  const nodes = kind => Object.values(graph).filter(n => n.class_type === kind).map(n => n.inputs);
  assert.equal(nodes('Canny').length, 1);
  assert.equal(nodes('ControlNetLoader')[0].control_net_name, 'controlnet-canny-sdxl.safetensors');
  assert.equal(nodes('ControlNetApplyAdvanced')[0].strength, .5);
  assert.deepEqual(nodes('ConditioningSetMask').map(n => graph[n.conditioning[0]].inputs.text),
    [spatial.left, spatial.right, spatial.center]);
  assert.equal(nodes('FeatherMask').length, 3);
  assert.equal(nodes('KSampler').length, 2);
  for (const sampler of nodes('KSampler')) {
    const cn = graph[sampler.positive[0]];
    assert.equal(cn.class_type, 'ControlNetApplyAdvanced');
    assert.equal(graph[cn.inputs.positive[0]].class_type, 'ConditioningCombine');
    assert.equal(graph[cn.inputs.negative[0]].class_type, 'CLIPTextEncode');
  }
  const quick = await spatialCall({ spatial: { ...spatial, left_identity: 'chestnut bob',
    right_identity: 'short black hair', shared_style: 'cel shading', region_end: .65 } });
  assert.match(quick.content[0].text, /fixture stop/);
  const quickGraph = Object.values(calls.at(-1).prompt);
  const encoders = quickGraph.filter(n => n.class_type === 'CLIPTextEncode').map(n => n.inputs.text);
  assert.equal(encoders[0], 'cel shading, ' + scene);
  assert.doesNotMatch(encoders[1], /cel shading|flat color|plain shading/);
  assert.equal(encoders[2], 'cel shading, chestnut bob, ' + spatial.left);
  assert.equal(encoders[3], 'cel shading, short black hair, ' + spatial.right);
  assert.equal(encoders[4], 'cel shading, ' + spatial.center);
  assert.deepEqual(quickGraph.filter(n => n.class_type === 'ConditioningSetTimestepRange').map(n => n.inputs.end), [.65,.65,.65]);
  assert.equal(quickGraph.filter(n => n.class_type === 'KSampler').length, 1);
});
