import assert from 'node:assert/strict';
import fs from 'node:fs';
import { applyVoiceProfile } from '../src/voice-synthesis.js';

const profs = {
  daily: { temperature: 0.92, top_k: 12, top_p: 0.9, repetition_penalty: 1.2, speed_factor: 1, text_split_method: 'cut5' },
  sweet: { voice: 'cute77-sweet', temperature: 1.12, top_k: 22, top_p: 0.92, repetition_penalty: 1.12, speed_factor: 0.9, text_split_method: 'cut2' },
  spicy: { voice: 'cute77-soft', temperature: 1.22, top_k: 26, top_p: 0.94, repetition_penalty: 1.08, speed_factor: 0.97, text_split_method: 'cut0' },
  explain: { voice: 'cute77-explain', temperature: 0.88, top_k: 10, top_p: 0.88, repetition_penalty: 1.25, speed_factor: 1.05, text_split_method: 'cut5' },
};
const freshPlan = () => ({ synth: { speed_factor: 0.85, temperature: 0.7, top_k: 30, top_p: 0.8, repetition_penalty: 1.3, text_split_method: 'cut0' }, meta: { mood: '', intent: 'neutral' } });

// 1) 中性短句走 daily
let plan = freshPlan();
let applied = applyVoiceProfile(plan, profs, {}, '今天天气不错');
assert.equal(applied.name, 'daily');
assert.equal(plan.meta.profile, 'daily');
assert.equal(plan.synth.temperature, 0.92);
assert.equal(plan.synth.top_k, 12);
assert.equal(plan.synth.text_split_method, 'cut5');
assert.equal(applied.voice, '');

// 2) [voice:sweet:...] 强制档位优先于情绪与长度判断
plan = freshPlan();
applied = applyVoiceProfile(plan, profs, { profileOverride: 'sweet' }, '今天天气不错，我们一起出去走走吧，顺便买点水果回来吃，好不好呀，爸爸你说呢');
assert.equal(applied.name, 'sweet');
assert.equal(plan.synth.temperature, 1.12);
assert.equal(plan.synth.speed_factor, 0.9);
assert.equal(plan.synth.text_split_method, 'cut2');
assert.equal(applied.voice, 'cute77-sweet');

// 3) 自动判断：affection → sweet，lust → spicy，长文本 → explain
plan = freshPlan(); plan.meta.mood = 'love affection';
assert.equal(applyVoiceProfile(plan, profs, {}, '嗯嗯').name, 'sweet');
plan = freshPlan(); plan.meta.mood = 'lust';
assert.equal(applyVoiceProfile(plan, profs, {}, '嗯嗯').name, 'spicy');
plan = freshPlan();
assert.equal(applyVoiceProfile(plan, profs, {}, '啊嗯呀嘛啦哟呜啊').name, 'spicy');
plan = freshPlan();
assert.equal(applyVoiceProfile(plan, profs, {}, '一'.repeat(60)).name, 'explain');

// 4) 未知/非白名单强制档位回落到自动判断，不会越界取表
plan = freshPlan(); plan.meta.mood = 'lust';
applied = applyVoiceProfile(plan, profs, { profileOverride: 'constructor' }, '嗯嗯');
assert.equal(applied.name, 'spicy');

// 5) 缺表、缺档位、数组、非法值都不污染原 plan
plan = freshPlan();
const before = JSON.stringify(plan);
assert.equal(applyVoiceProfile(plan, null, {}, '你好'), null);
assert.equal(applyVoiceProfile(plan, {}, {}, '你好'), null);
assert.equal(applyVoiceProfile(plan, [], {}, '你好'), null);
assert.equal(JSON.stringify(plan), before);
const bad = { daily: { temperature: 'oops', top_k: -3, top_p: Infinity, speed_factor: 0, repetition_penalty: 1.1, text_split_method: 'cut9', voice: 123 } };
plan = freshPlan();
applied = applyVoiceProfile(plan, bad, {}, '你好');
assert.equal(applied.name, 'daily');
assert.equal(plan.synth.temperature, 0.7);
assert.equal(plan.synth.top_k, 30);
assert.equal(plan.synth.top_p, 0.8);
assert.equal(plan.synth.speed_factor, 0.85);
assert.equal(plan.synth.text_split_method, 'cut0');
assert.equal(plan.synth.repetition_penalty, 1.1);
assert.equal(applied.voice, '');

// 6) 接线守卫：bridge 必须把 socialV2.voice.tts.profiles 透出给 voiceCfg()
const bridge = fs.readFileSync(new URL('../src/bridge.js', import.meta.url), 'utf8');
assert.match(bridge, /function voiceCfg\(\)[\s\S]*?profiles:\s*\(v\.tts\?\.profiles/, 'voiceCfg 必须从 socialV2.voice.tts.profiles 读取档位表');
const synth = fs.readFileSync(new URL('../src/voice-synthesis.js', import.meta.url), 'utf8');
assert.match(synth, /applyVoiceProfile\(plan, profs, opts, plain\)/, '合成链路必须调用 applyVoiceProfile');
console.log('✓ 语音档位 6 组断言通过');
