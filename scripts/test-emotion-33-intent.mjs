// 夜煞 · classifyAttack 独立回归（离线、纯函数、无外部状态）
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyAttack } from '../src/emotion/intent.js';

const ALLOWED = new Set(['self', 'object', 'third', 'direct', 'unknown']);
function expect(label, pairs) {
  test(label, () => {
    for (const [text, want] of pairs) {
      const got = classifyAttack(text);
      assert.equal(got, want, JSON.stringify(text) + ' => ' + got + ' (want ' + want + ')');
      assert.ok(ALLOWED.has(got), '返回值必须在枚举内: ' + got);
    }
  });
}

expect('自责归 self', [
  ['我真是个废物', 'self'],
  ['我讨厌自己', 'self'],
  ['我太蠢了', 'self'],
  ['我就是个垃圾', 'self'],
  ['我恨我自己', 'self'],
  ['我觉得自己是个废物', 'self'],
  ['我自己真没用', 'self'],
  ['自己真是个笨蛋', 'self'],
  ['我他妈就是个废物', 'self'],
]);

expect('骂事物/作品归 object', [
  ['我讨厌下雨', 'object'],
  ['我讨厌语音', 'object'],
  ['垃圾天气', 'object'],
  ['垃圾语音', 'object'],
  ['你这个功能太垃圾了', 'object'],
  ['你的代码写得跟垃圾一样', 'object'],
  ['代码写得跟垃圾一样', 'object'],
  ['别给我发这种垃圾图', 'object'],
  ['这个功能太垃圾了', 'object'],
  ['这天气真烂', 'object'],
  ['垃圾图', 'object'],
  ['这张图真丑', 'object'],
]);

expect('说第三人归 third', [
  ['我说的是别人傻逼', 'third'],
  ['别人都是垃圾', 'third'],
  ['他真蠢', 'third'],
  ['她就是个废物', 'third'],
  ['我讨厌他', 'third'],
  ['他们都是傻逼', 'third'],
  ['那家伙真是垃圾', 'third'],
  ['人家可是废物', 'third'],
  ['你骂他废物', 'third'],
  ['他让我恶心', 'third'],
]);

expect('冲着对方归 direct，且不得误免', [
  ['你真蠢', 'direct'],
  ['我讨厌你', 'direct'],
  ['你就是垃圾', 'direct'],
  ['你这废物', 'direct'],
  ['你真是个废物', 'direct'],
  ['你们这些垃圾', 'direct'],
  ['你个傻逼', 'direct'],
  ['你太笨了', 'direct'],
  ['你真没用', 'direct'],
  ['你让我恶心', 'direct'],
  ['你真恶心', 'direct'],
  ['我恨死你了', 'direct'],
]);

expect('无攻击/被否定/无对象归 unknown', [
  ['', 'unknown'],
  ['   ', 'unknown'],
  [null, 'unknown'],
  [undefined, 'unknown'],
  ['今天天气不错', 'unknown'],
  ['麻烦帮我看看', 'unknown'],
  ['差一点就成功了', 'unknown'],
  ['水滚烫的', 'unknown'],
  ['我不讨厌你', 'unknown'],
  ['你不是废物', 'unknown'],
  ['你不蠢', 'unknown'],
  ['你烦不烦', 'unknown'],
  ['垃圾', 'unknown'],
  ['你真蠢吗', 'direct'],
]);

test('纯函数：重复调用结果稳定，非法输入不抛错', () => {
  const samples = ['我真是个废物', '我讨厌下雨', '别人都是垃圾', '你真蠢', '垃圾'];
  for (const s of samples) {
    const a = classifyAttack(s);
    const b = classifyAttack(s);
    assert.equal(a, b, '同一输入两次结果应一致: ' + s);
  }
  for (const bad of [null, undefined, 0, 123, {}, [], true]) {
    assert.equal(classifyAttack(bad), 'unknown');
  }
});
