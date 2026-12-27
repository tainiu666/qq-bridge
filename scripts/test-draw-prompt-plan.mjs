// Offline pure-function tests for draw-prompt-plan (local/cloud prompt planner).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planDrawPrompt, promptFeatureSummary, promptRewriteAdvice, listPromptTemplates } from '../src/draw-prompt-plan.js';
import { recordPromptStats, recommendPromptHints } from '../src/draw-prompt-stats.js';

// Local Illustrious: dedupe tags, prepend character triggers/identity, merge avoid into negative.
{
  const plan = planDrawPrompt({
    brief: '女孩在花店捧花',
    prompt: '1girl, 1girl, holding bouquet, flower shop, soft light from left, best quality',
    negative: 'lowres',
    target: 'illustrious',
    character: {
      name: 'hero.safetensors', label: '测试角色', cn: '角色·测试角色',
      triggers: ['hero trigger'], identity: ['green hair', 'green eyes'],
      avoid: ['extra ears'], recommended_weight: 0.8,
    },
  });
  assert.equal(plan.target, 'illustrious');
  assert.equal(plan.format, 'danbooru-tags');
  assert.equal((plan.prompt.match(/1girl/g) || []).length, 1, 'duplicate tags removed');
  assert.match(plan.prompt, /^green hair, green eyes, hero trigger,/);
  assert.match(plan.negative, /extra ears/);
  assert.ok(plan.score >= 50 && plan.score <= 100);
  assert.equal(typeof plan.dimensions, 'object');
  assert.equal(plan.dimensions.subject, true);
  assert.ok(plan.notes.some(x => /已补角色触发词/.test(x)));
  assert.ok(plan.notes.some(x => /回避项/.test(x)));
}

// Qwen: Chinese natural prompt stays Chinese, English-only draft gets a language hint.
{
  const plan = planDrawPrompt({
    brief: '写实女性站在雨夜窗边，侧光照亮脸颊',
    prompt: '写实女性站在雨夜窗边',
    target: 'qwen21', style: 'real',
  });
  assert.equal(plan.target, 'qwen21');
  assert.equal(plan.format, 'zh-natural');
  assert.match(plan.prompt, /写实女性/);
  assert.ok(/主光|反光|光线/.test(plan.prompt));
  const en = planDrawPrompt({ prompt: '1girl, standing, sunlight', target: 'qwen21' });
  assert.ok(en.notes.some(x => /千问以中文/.test(x)));
}

// Cloud: strip LoRA prefix, local params, weights and quality-word pile; never leak local syntax.
{
  const plan = planDrawPrompt({
    brief: '画一个女孩在雨夜街头撑伞，电影感',
    prompt: 'lora:foo.safetensors:0.8, masterpiece, best quality, 1girl, standing, holding umbrella, rain, night street, (red coat:1.2), steps=20, hires=1.68:0.55:26, denoise: 0.5',
    negative: 'watermark, text',
    target: 'cloud',
  });
  assert.equal(plan.target, 'cloud');
  assert.equal(plan.format, 'natural-language');
  assert.doesNotMatch(plan.prompt, /\.safetensors|lora:|steps=|hires=|denoise:|masterpiece|best quality|:1\.2/);
  assert.match(plan.prompt, /红色外套/);
  assert.match(plan.prompt, /雨夜|夜晚|雨/);
  assert.equal(plan.negative, '');
  assert.ok(plan.notes.some(x => /没有 negative 参数/.test(x)));
  assert.ok(plan.notes.some(x => /质量词/.test(x)));
  assert.ok(plan.notes.some(x => /标签堆|自然语言/.test(x)));
  assert.ok(plan.checklist.length > 0);
  assert.match(plan.template, /自然语言/);
  assert.equal(plan.ready, true);
}

// Cloud with character card: adds visible anchors, not LoRA trigger names.
{
  const plan = planDrawPrompt({
    brief: '雨夜街头的女孩',
    target: 'cloud',
    character: {
      name: 'hero.safetensors', label: '测试角色',
      triggers: ['secret_trigger_token'], identity: ['white hair', 'red eyes'], avoid: [],
    },
  });
  assert.match(plan.prompt, /角色可见特征：white hair、red eyes/);
  assert.doesNotMatch(plan.prompt, /secret_trigger_token/);
  assert.ok(plan.character);
  assert.equal(plan.character.label, '测试角色');
}

// enhance=false must not append extra cues.
{
  const base = '1girl, holding umbrella, simple background';
  const plan = planDrawPrompt({ prompt: base, target: 'illustrious', enhance: false });
  assert.equal(plan.prompt, base);
}

// Token budget + weight syntax + prompt readiness.
{
  const longPrompt = Array.from({ length: 90 }, (_, i) => 'detail tag ' + i).join(', ');
  const plan = planDrawPrompt({ prompt: longPrompt, target: 'illustrious', enhance: false });
  assert.ok(plan.tokenEstimate > 75);
  assert.ok(plan.notes.some(x => /75 token/.test(x)));
  const weighted = planDrawPrompt({ prompt: '1girl, (red dress:1.8), (blue eyes:0), (bad syntax', target: 'illustrious', enhance: false });
  assert.ok(weighted.notes.some(x => /权重过高/.test(x)));
  assert.ok(weighted.notes.some(x => /权重 0/.test(x)));
  assert.ok(weighted.notes.some(x => /括号不配对/.test(x)));
}

// Tag dictionary hints (fixture mirrors anime-zh.json fields) + template + aspect.
{
  const items = [
    { '模式': 'hair', '名称': '双马尾', '标签': 'twintails' },
    { '模式': 'outfit', '名称': '泡泡袖', '标签': 'puffy sleeves' },
  ];
  const plan = planDrawPrompt({ brief: '双马尾女孩穿泡泡袖', prompt: '1girl, smile', target: 'illustrious', tagItems: items, template: 'portrait', aspect: 'portrait' });
  assert.ok(plan.tagHints.toEnglish.some(x => x.zh === '双马尾' && x.tag === 'twintails'));
  assert.match(plan.prompt, /twintails/);
  assert.ok(plan.templateUsed && plan.templateUsed.key === 'portrait');
  assert.match(plan.prompt, /vertical composition/);
  const qwen = planDrawPrompt({ prompt: 'twintails, puffy sleeves, 女孩站在窗边', target: 'qwen21', tagItems: items, enhance: false });
  assert.ok(qwen.tagHints.toChinese.some(x => x.zh === '双马尾'));
  assert.ok(qwen.notes.some(x => /改写为中文/.test(x)));
}

// Cloud naturalize can be disabled and then becomes blocking.
{
  const plan = planDrawPrompt({ prompt: '1girl, standing, holding umbrella, rain, night street, red coat, medium shot', target: 'cloud', naturalize: false });
  assert.ok(plan.blocking.some(x => /标签堆/.test(x)));
  assert.equal(plan.ready, false);
}

// Prompt feature summary / rewrite advice / stats recommendations.
{
  const feature = promptFeatureSummary('1girl, standing, holding umbrella, soft light from left, rain, street', { target: 'illustrious', style: 'standard' });
  assert.equal(feature.target, 'illustrious');
  assert.ok(feature.score > 0);
  assert.ok(Array.isArray(feature.dimensions));
  assert.ok(Array.isArray(feature.missingKeys));
  const advice = promptRewriteAdvice({ prompt: '1girl, smile', target: 'illustrious', qa: { reasons: ['低饱和'], warns: [] }, got: { issues: [] } });
  assert.ok(advice.some(x => /配色偏灰/.test(x)));
  assert.ok(advice.length >= 1);
  assert.ok(listPromptTemplates().some(x => x.key === 'handoff'));
}

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'draw-prompt-stats-'));
  const file = path.join(dir, 'stats.json');
  try {
    for (let i = 0; i < 4; i++) {
      recordPromptStats(file, { ts: 1000 + i, target: 'illustrious', verdict: 'PASS', score: 95,
        promptScore: 80, tokenEstimate: 30, dimensions: ['subject', 'action', 'lighting', 'material_detail'], missingKeys: [] });
    }
    for (let i = 0; i < 4; i++) {
      recordPromptStats(file, { ts: 2000 + i, target: 'illustrious', verdict: 'FAIL', score: 60,
        promptScore: 40, tokenEstimate: 20, dimensions: ['subject'], missingKeys: ['lighting', 'material_detail'] });
    }
    const rec = recommendPromptHints(file, { target: 'illustrious' });
    assert.equal(rec.samples, 8);
    assert.ok(rec.hints.some(h => h.dimension === 'lighting'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

console.log('draw-prompt-plan 离线回归：全部通过');
