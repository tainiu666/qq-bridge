import test from 'node:test';
import assert from 'node:assert/strict';
import { mediaFeedback, mediaLimits, mediaRequest } from '../src/emotion/media-policy.js';

test('mediaFeedback 识别四类喜欢', () => {
  assert.deepEqual(mediaFeedback('你画得真好看'), [{ id: 'art_like', w: 1 }]);
  assert.deepEqual(mediaFeedback('唱歌太好听了'), [{ id: 'sing_like', w: 1 }]);
  assert.deepEqual(mediaFeedback('你声音真好听'), [{ id: 'voice_like', w: 1 }]);
  assert.deepEqual(mediaFeedback('表情包好可爱'), [{ id: 'sticker_like', w: 1 }]);
  assert.deepEqual(mediaFeedback('多发点图'), [{ id: 'art_like', w: 1 }]);
});

test('mediaFeedback 识别四类不喜欢', () => {
  assert.deepEqual(mediaFeedback('画得不好看'), [{ id: 'art_dislike', w: 1 }]);
  assert.deepEqual(mediaFeedback('我不喜欢听你唱歌'), [{ id: 'sing_dislike', w: 1 }]);
  assert.deepEqual(mediaFeedback('别再发语音了'), [{ id: 'voice_dislike', w: 1 }]);
  assert.deepEqual(mediaFeedback('我讨厌表情包'), [{ id: 'sticker_dislike', w: 1 }]);
  assert.deepEqual(mediaFeedback('别再发语音和表情包了'), [
    { id: 'voice_dislike', w: 1 },
    { id: 'sticker_dislike', w: 1 },
  ]);
});

test('mediaFeedback 不误判误报与否定式', () => {
  assert.deepEqual(mediaFeedback('图书馆真安静'), []);
  assert.deepEqual(mediaFeedback('我爱看动画片'), []);
  assert.deepEqual(mediaFeedback('他说画得不好看'), []);
  assert.deepEqual(mediaFeedback('转述一下：她说她不喜欢语音'), []);
  assert.deepEqual(mediaFeedback('我不是不喜欢语音'), []);
  assert.deepEqual(mediaFeedback('我没说画得不好看'), []);
  assert.deepEqual(mediaFeedback('我没有说语音不好听'), []);
  assert.deepEqual(mediaFeedback('我不觉得语音难听'), []);
  assert.deepEqual(mediaFeedback('如果画得不好看就别画了'), []);
});

test('mediaFeedback 去重并保留两类信号', () => {
  assert.deepEqual(mediaFeedback('好喜欢语音，语音真好听'), [{ id: 'voice_like', w: 1 }]);
  assert.deepEqual(mediaFeedback('你语音真好听，但别再发语音了'), [
    { id: 'voice_like', w: 1 },
    { id: 'voice_dislike', w: 1 },
  ]);
});

test('mediaLimits 识别明确拒绝', () => {
  assert.deepEqual(mediaLimits({}, '以后不要给我发语音'), { voice: true });
  assert.deepEqual(mediaLimits({}, '别再发图了'), { art: true });
  assert.deepEqual(mediaLimits({}, '别再给我发图'), { art: true });
  assert.deepEqual(mediaLimits({}, '别唱'), { sing: true });
  assert.deepEqual(mediaLimits({}, '别再发语音和表情包了'), { voice: true, sticker: true });
  assert.deepEqual(mediaLimits({}, '我讨厌语音'), { voice: true });
  assert.deepEqual(mediaLimits({}, '我不喜欢语音'), { voice: true });
  assert.deepEqual(mediaLimits({}, '以后不能发语音'), { voice: true });
  assert.deepEqual(mediaLimits({}, '他说以后不要给我发语音'), {});
});

test('mediaLimits 合并、不修改入参、只保留禁止项', () => {
  assert.deepEqual(mediaLimits({ voice: true }, '别再发图了'), { voice: true, art: true });
  const prev = { voice: true };
  const out = mediaLimits(prev, '别再发图了');
  assert.deepEqual(prev, { voice: true });
  assert.notEqual(out, prev);
  assert.deepEqual(mediaLimits({ voice: false, art: true }, ''), { art: true });
  assert.deepEqual(mediaLimits(undefined, '别唱'), { sing: true });
});

test('mediaLimits 单次点播与好评不解除', () => {
  assert.deepEqual(mediaLimits({ voice: true }, '给我发个语音'), { voice: true });
  assert.deepEqual(mediaLimits({ voice: true, sticker: true }, '语音真好听，表情包好可爱'), {
    voice: true,
    sticker: true,
  });
  assert.deepEqual(mediaLimits({ sticker: true }, '我喜欢表情包'), { sticker: true });
});

test('mediaLimits 明确长期重新允许才解除', () => {
  assert.deepEqual(mediaLimits({ voice: true }, '以后可以给我发语音了'), {});
  assert.deepEqual(mediaLimits({ voice: true, sticker: true }, '以后可以发语音和表情包了'), {});
  assert.deepEqual(mediaLimits({ voice: true, art: true }, '以后又可以发图了'), { voice: true });
  assert.deepEqual(mediaLimits({ sing: true }, '以后能唱歌了'), {});
  assert.deepEqual(mediaLimits({ voice: true }, '以后不用禁语音了'), {});
  assert.deepEqual(mediaLimits({ voice: true }, '别再发语音了，以后可以发语音了'), {});
});

test('mediaRequest 识别单次点播', () => {
  assert.equal(mediaRequest('给我发个语音', 'voice'), true);
  assert.equal(mediaRequest('来段语音', 'voice'), true);
  assert.equal(mediaRequest('发个表情包吧', 'sticker'), true);
  assert.equal(mediaRequest('来张表情包', 'sticker'), true);
  assert.equal(mediaRequest('唱首歌', 'sing'), true);
  assert.equal(mediaRequest('能给我唱首歌吗', 'sing'), true);
  assert.equal(mediaRequest('我想听你唱歌', 'sing'), true);
  assert.equal(mediaRequest('给我画张图', 'art'), true);
  assert.equal(mediaRequest('给我画一张', 'art'), true);
  assert.equal(mediaRequest('发张图给我', 'art'), true);
  // 承接机器人上一句 offer 的短答也算单次点播（“要看吗”→“发出来”）
  assert.equal(mediaRequest('发出来', 'art'), true);
  assert.equal(mediaRequest('发出来吧', 'art'), true);
  assert.equal(mediaRequest('发过来', 'art'), true);
  assert.equal(mediaRequest('唱一个', 'sing'), true);
  assert.equal(mediaRequest('别再发出来了', 'art'), false);
  assert.equal(mediaRequest('给我发个语音', 'art'), false);
  assert.equal(mediaRequest('给我发个语音', 'nope'), false);
});

test('mediaRequest 排除拒绝、转述、假设、过去与好评', () => {
  assert.equal(mediaRequest('别再发图了', 'art'), false);
  assert.equal(mediaRequest('别唱了', 'sing'), false);
  assert.equal(mediaRequest('我讨厌语音', 'voice'), false);
  assert.equal(mediaRequest('图书馆里看书', 'art'), false);
  assert.equal(mediaRequest('我爱看动画片', 'art'), false);
  assert.equal(mediaRequest('他说给我发个语音', 'voice'), false);
  assert.equal(mediaRequest('如果给我发个语音就好了', 'voice'), false);
  assert.equal(mediaRequest('我不是要你发语音', 'voice'), false);
  assert.equal(mediaRequest('你发语音了吗', 'voice'), false);
  assert.equal(mediaRequest('你发语音了', 'voice'), false);
  assert.equal(mediaRequest('你声音真好听', 'voice'), false);
  assert.equal(mediaRequest('你唱歌真好听', 'sing'), false);
  assert.equal(mediaRequest('你画的图真好看', 'art'), false);
  assert.equal(mediaRequest('以后可以发语音了', 'voice'), false);
  assert.equal(mediaRequest('你在唱歌吗', 'sing'), false);
});

test('输入截断与空值安全', () => {
  assert.deepEqual(mediaFeedback(''), []);
  assert.deepEqual(mediaFeedback(null), []);
  assert.deepEqual(mediaLimits({}, null), {});
  assert.equal(mediaRequest('', 'voice'), false);
  assert.equal(mediaRequest(null, 'voice'), false);
  assert.equal(mediaRequest('x'.repeat(1000) + '给我发个语音', 'voice'), false);
});
