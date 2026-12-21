// 离线回归：detectSoothe 的原返回结构与语境判定（不访问外部或正式状态）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectSoothe } from '../src/attitude.js';

const shape = (r) => {
  assert.deepEqual(Object.keys(r).sort(), ['soothe', 'target', 'words']);
  assert.equal(typeof r.soothe, 'boolean');
  assert.ok(Array.isArray(r.words));
  assert.equal(typeof r.target, 'string');
};

function expectSoothe(text, expected, extra = {}) {
  const r = detectSoothe(text);
  shape(r);
  assert.equal(r.soothe, expected, text + ' => ' + JSON.stringify(r));
  if (extra.word) assert.ok(r.words.includes(extra.word), text + ' words=' + JSON.stringify(r.words));
  if (extra.notWord) assert.ok(!r.words.includes(extra.notWord), text + ' words=' + JSON.stringify(r.words));
  if (extra.target !== undefined) assert.equal(r.target, extra.target, text + ' target=' + r.target);
  return r;
}

test('空输入与返回结构', () => {
  expectSoothe('', false, { target: '' });
  expectSoothe('   ', false, { target: '' });
  expectSoothe(null, false, { target: '' });
  const r = detectSoothe('今天天气不错');
  shape(r);
  assert.deepEqual(r, { soothe: false, words: [], target: '' });
});

test('明确原谅/安抚/抱抱/单独算了仍生效', () => {
  expectSoothe('原谅111', true, { word: '原谅', target: '111' });
  expectSoothe('原谅 111 吧', true, { word: '原谅', target: '111' });
  expectSoothe('原谅王五', true, { word: '原谅', target: '王五' });
  expectSoothe('原谅他了', true, { word: '原谅', target: '他' });
  expectSoothe('放过111', true, { word: '放过', target: '111' });
  expectSoothe('放过他', true, { word: '放过他', target: '他' });
  expectSoothe('抱抱', true, { word: '抱抱' });
  expectSoothe('抱抱你', true, { word: '抱抱你' });
  expectSoothe('亲亲', true, { word: '亲亲' });
  expectSoothe('摸摸头', true, { word: '摸摸头' });
  expectSoothe('算了', true, { word: '算了', target: '' });
  expectSoothe('算了吧', true, { word: '算了' });
  expectSoothe('算了！', true, { word: '算了' });
  expectSoothe('算了。', true, { word: '算了' });
  expectSoothe('算了算了', true, { word: '算了' });
});

test('安抚正向原意：不要生气等不被否定词误杀', () => {
  expectSoothe('别生气了', true, { word: '别生气' });
  expectSoothe('不要生气', true, { word: '不要生气' });
  expectSoothe('不要生气了', true, { word: '不要生气' });
  expectSoothe('不许生气', true, { word: '不许生气' });
  expectSoothe('不生气不生气', true, { word: '不生气' });
  expectSoothe('消消气', true, { word: '消消气' });
  expectSoothe('消气', true, { word: '消气' });
  expectSoothe('别气了好吗', true, { word: '别气' });
  expectSoothe('别生气了好吗？', true, { word: '别生气' });
  expectSoothe('不要难过', true, { word: '不要难过' });
  expectSoothe('别哭了', true, { word: '别哭' });
  expectSoothe('翻篇吧', true, { word: '翻篇' });
});

test('拒绝否定式原谅：不要/不许/别/不会/不想等', () => {
  for (const text of [
    '不要原谅111', '不许原谅111', '别原谅111', '我不会原谅111', '不想原谅111',
    '不原谅111', '不能原谅111', '拒绝原谅111', '绝不原谅111', '我没打算原谅111',
    '我不是说原谅111', '别跟我说原谅111', '原谅111个屁'
  ]) expectSoothe(text, false, { target: '' });
  expectSoothe('别抱抱', false);
  expectSoothe('不要亲亲', false);
  expectSoothe('不许摸摸头', false);
  expectSoothe('别气我', false);
  expectSoothe('不要气我', false);
});

test('拒绝疑问式哄人', () => {
  for (const text of [
    '原谅111？', '原谅111?', '原谅111吗', '原谅111吗？', '你原谅111吗',
    '能原谅111吗？', '可以原谅111吗', '原谅111好不好', '原谅111行吗',
    '要不要原谅111', '是不是原谅111', '抱抱？', '抱抱好不好', '算了？'
  ]) expectSoothe(text, false, { target: '' });
});

test('拒绝转述与引号里的哄人', () => {
  for (const text of [
    '他说原谅111', '他说，原谅111', '她说：“原谅111”', '“原谅111”',
    '「抱抱」', '转述：原谅111', '听说原谅111', '据说他原谅111',
    '朋友说原谅111', '他刚才说：别生气了', '你刚才说抱抱', '原话是“算了”'
  ]) expectSoothe(text, false, { target: '' });
});

test('拒绝任务取消式的算了，保留单独算了', () => {
  for (const text of [
    '算了不画了', '今天就算了', '算了，不画了', '算了别弄了',
    '算了，别弄了', '算了吧不画了', '那就算了', '算了，今天不画了',
    '算了，不做了', '算了，先不搞了'
  ]) expectSoothe(text, false, { target: '' });
  expectSoothe('算了', true, { word: '算了' });
  expectSoothe('好，算了', true, { word: '算了' });
});

test('混合语境：只保留有效的正向词与目标', () => {
  const a = expectSoothe('我不会原谅111，但抱抱你', true, { notWord: '原谅', target: '' });
  assert.ok(a.words.includes('抱抱'));
  const b = expectSoothe('不要原谅111，别生气了', true, { notWord: '原谅', target: '' });
  assert.ok(b.words.includes('别生气'));
  expectSoothe('别气了，原谅111', true, { word: '别气', target: '111' });
  expectSoothe('不要生气，原谅111吧', true, { word: '不要生气', target: '111' });
  const c = expectSoothe('算了，抱抱', true, { word: '抱抱' });
  assert.ok(c.words.includes('算了'));
  const d = expectSoothe('算了，别气了', true, { word: '别气', notWord: '算了' });
  assert.equal(d.target, '');
});
