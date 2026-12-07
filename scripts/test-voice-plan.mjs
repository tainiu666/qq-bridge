import assert from 'node:assert/strict';
import { resolveVoicePlan, intentFromText } from '../src/voice-plan.js';

const base = resolveVoicePlan({ text: '今天天气不错' });
assert.equal(base.meta.intent, 'neutral');
assert.equal(base.synth.text_split_method, 'cut0');
assert.ok(base.synth.speed_factor > 0.9 && base.synth.speed_factor < 1.1);

const soft = resolveVoicePlan({ text: '爸爸～抱抱人家嘛' });
assert.equal(soft.meta.intent, 'soft');
assert.ok(soft.synth.speed_factor < base.synth.speed_factor);
assert.ok(soft.synth.temperature > base.synth.temperature);

// style 是底色：中性文本必须原样等于 style 参数
const style = { speed: 0.881, temperature: 1.021, topK: 14, rep: 1.2, split: 'cut1' };
const neutralStyled = resolveVoicePlan({ text: '今天天气不错', styleParams: style });
assert.equal(neutralStyled.synth.speed_factor, 0.881);
assert.equal(neutralStyled.synth.temperature, 1.021);
assert.equal(neutralStyled.synth.top_k, 14);
assert.equal(neutralStyled.synth.text_split_method, 'cut1');

// intent 必须在 style 之上产生偏移，而不是被 style 吃掉
const softStyled = resolveVoicePlan({ text: '爸爸～抱抱人家嘛', styleParams: style });
assert.ok(softStyled.synth.speed_factor < neutralStyled.synth.speed_factor, '撒娇应比中性慢');
assert.ok(softStyled.synth.temperature > neutralStyled.synth.temperature, '撒娇应比中性更散');
const sleepyStyled = resolveVoicePlan({ text: '好困啊……晚安了', styleParams: style });
assert.ok(sleepyStyled.synth.temperature < neutralStyled.synth.temperature, '困倦应比中性更收');
assert.notEqual(sleepyStyled.synth.top_k, softStyled.synth.top_k);

const mood = resolveVoicePlan({ text: '今天天气不错', moodBias: { mode: 'horny', band: 'high', speed: 0.05, temperature: 0.09, topK: 2, rep: -0.02 } });
assert.equal(mood.meta.mood.mode, 'horny');
assert.ok(mood.synth.speed_factor > base.synth.speed_factor);
assert.ok(mood.synth.temperature > base.synth.temperature);

const a = resolveVoicePlan({ text: '同一句话', variation: 7 });
const b = resolveVoicePlan({ text: '同一句话', variation: 7 });
assert.deepEqual(a.synth, b.synth); // 固定 variation 必须可复现

assert.equal(intentFromText('哈哈太好笑了').name, 'happy');
assert.equal(intentFromText('哼，讨厌').name, 'angry');
assert.equal(intentFromText('好困，晚安').name, 'sleepy');
console.log('VOICE_PLAN_TESTS_OK');
