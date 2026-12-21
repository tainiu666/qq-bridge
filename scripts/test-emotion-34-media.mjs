// 媒体许可/临时请求/拒绝/转述回归：四类媒体统一处理。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mediaFeedback, mediaLimits, mediaRequest } from '../src/emotion/media-policy.js';

const KINDS = ['art', 'sing', 'voice', 'sticker'];
const EXAMPLES = {
  art: { request: '给我画一张图', longTerm: '以后可以画图了', refusal: '别画图了', reported: '他让我给他画一张图', negatedRequest: '我没让你给我画一张图' },
  sing: { request: '给我唱首歌', longTerm: '以后可以唱歌了', refusal: '别唱歌了', reported: '他让我给他唱首歌', negatedRequest: '我没让你给我唱首歌' },
  voice: { request: '给我发一条语音', longTerm: '以后可以发语音了', refusal: '别发语音', reported: '他让我给他发一条语音', negatedRequest: '我没让你给我发一条语音' },
  sticker: { request: '给我发个表情包', longTerm: '以后可以发表情包了', refusal: '别发表情包了', reported: '他让我给他发个表情包', negatedRequest: '我没让你给我发表情包' },
};

test('明确点播四类媒体均放行', () => {
  for (const kind of KINDS) {
    assert.equal(mediaRequest(EXAMPLES[kind].request, kind), true, kind);
  }
});

test('长期许可四类媒体均解禁', () => {
  for (const kind of KINDS) {
    const prev = { [kind]: true };
    assert.deepEqual(mediaLimits(prev, EXAMPLES[kind].longTerm), {}, kind);
  }
});

test('拒绝四类媒体均生效', () => {
  for (const kind of KINDS) {
    assert.deepEqual(mediaLimits({}, EXAMPLES[kind].refusal), { [kind]: true }, kind);
  }
});

test('已有拒绝后「我不是说以后可以发语音了」不得解禁', () => {
  assert.deepEqual(mediaLimits({ voice: true }, '我不是说以后可以发语音了'), { voice: true });
  assert.deepEqual(mediaLimits({ voice: true }, '我没说以后可以发语音'), { voice: true });
});

test('否定授权不解禁其他三类媒体', () => {
  assert.deepEqual(mediaLimits({ art: true }, '我不是说以后可以画图了'), { art: true });
  assert.deepEqual(mediaLimits({ sing: true }, '我没说以后可以唱歌了'), { sing: true });
  assert.deepEqual(mediaLimits({ sticker: true }, '我不是说以后可以发表情包了'), { sticker: true });
});

test('否定点播、转述、能力询问、文字稿均不放行', () => {
  const negatives = [
    ['我没让你给我发一条语音', 'voice'],
    ['他让我给他发一条语音', 'voice'],
    ['我没说可以发语音', 'voice'],
    ['你能发语音吗', 'voice'],
    ['别发语音，给我发一条语音的文字稿', 'voice'],
  ];
  for (const [text, kind] of negatives) {
    assert.equal(mediaRequest(text, kind), false, text);
  }
  for (const kind of KINDS) {
    assert.equal(mediaRequest(EXAMPLES[kind].reported, kind), false, kind);
    assert.equal(mediaRequest(EXAMPLES[kind].negatedRequest, kind), false, kind);
  }
});

test('「别发语音，给我发一条语音的文字稿」仍记录拒绝', () => {
  assert.deepEqual(mediaLimits({}, '别发语音，给我发一条语音的文字稿'), { voice: true });
});

test('否定表达不产生喜好反馈', () => {
  assert.deepEqual(mediaFeedback('我没说可以发语音'), []);
  assert.deepEqual(mediaFeedback('他让我给他发一条语音'), []);
});
