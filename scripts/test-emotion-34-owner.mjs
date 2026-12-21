// 回归：管理员「哄她」指令识别（ownerIntervention / detectSoothe）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectSoothe, ownerIntervention } from '../src/attitude.js';

test('含糊/否认/换话题的指令不算赦免', () => {
  for (const text of [
    '不是让你原谅111',
    '不是叫你原谅111',
    '不是让你原谅他',
    '算了，帮我画画',
    '算了，我去睡了',
    '原谅',
    '放过',
    '别原谅111',
    '不许原谅111',
    '不用原谅他',
  ]) {
    assert.equal(ownerIntervention(text), undefined, text);
  }
});

test('明确安抚指令仍生效（全局哄，不带目标）', () => {
  for (const text of [
    '抱抱', '抱一下', '亲亲', '亲一口', '摸摸头', '别气了', '消消气', '别生气',
    '不要生气', '别哭', '乖，别气了', '翻篇吧', '算了',
  ]) {
    assert.deepEqual(ownerIntervention(text), { target: '' }, text);
  }
});

test('点名原谅：长编号/普通编号/名字都保留', () => {
  assert.deepEqual(ownerIntervention('原谅123456789012345'), { target: '123456789012345' });
  assert.deepEqual(ownerIntervention('原谅333'), { target: '333' });
  assert.deepEqual(ownerIntervention('原谅 333 吧'), { target: '333' });
  assert.deepEqual(ownerIntervention('放过12345'), { target: '12345' });
  assert.deepEqual(ownerIntervention('算了，原谅他'), { target: '他' });
  assert.deepEqual(ownerIntervention('别气了，原谅333'), { target: '333' });
});

test('斜杠指令与空文本不触发', () => {
  assert.equal(ownerIntervention(''), undefined);
  assert.equal(ownerIntervention('   '), undefined);
  assert.equal(ownerIntervention('/原谅333'), undefined);
  assert.equal(ownerIntervention('  /抱抱'), undefined);
});

test('detectSoothe 兼容：仍能识别正向安抚与点名原谅', () => {
  assert.equal(detectSoothe('抱抱').soothe, true);
  assert.equal(detectSoothe('别气了').soothe, true);
  assert.equal(detectSoothe('原谅333').soothe, true);
  assert.equal(detectSoothe('原谅333').target, '333');
  assert.equal(detectSoothe('原谅123456789012345').target, '123456789012345');
  assert.equal(detectSoothe('别原谅111').soothe, false);
  assert.equal(detectSoothe('原谅个屁').soothe, false);
});