import assert from 'node:assert/strict';
import { expressionHint } from '../src/chat-expression.js';

const MAX = 125;
const SUPPRESS_RE = /沉默|只读不回|不用硬接|别回|不回|潜水|收尾|收个尾|别续场|收着点|这轮少说|少说/;
const msg = (text, extra = {}) => ({ sender: '群友A', userId: 'u1', text, plain: text, tail: text, time: 1_700_000_000_000, ...extra });
const self = (text, extra = {}) => ({ sender: '我', isSelf: true, text, plain: text, tail: text, time: 1_700_000_000_000, ...extra });
const hint = (recent = [], message = null, kind = 'normal', now = 1) => expressionHint({ recent, message, kind, now });
const clauses = (s) => s.split('；').filter(Boolean).length;
let passed = 0;

function assertHint(s, label = 'hint') {
  assert.equal(typeof s, 'string', label);
  assert.ok(s.length > 0 && s.length <= MAX, `${label} 超长(${s.length}): ${s}`);
  assert.ok(s.endsWith('。'), `${label} 缺句号: ${s}`);
  assert.ok(!/[\r\n]/.test(s), `${label} 含换行`);
}
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
  } catch (error) {
    console.error(`FAIL - ${name}`);
    throw error;
  }
}

check('接口：命名导出、纯函数、<=125字且不复述原文', () => {
  assert.equal(typeof expressionHint, 'function');
  const marker = 'ZX9秘密暗号';
  const input = Object.freeze({
    recent: Object.freeze([Object.freeze(msg(`前文${marker}`))]),
    message: Object.freeze(msg(`请问${marker}这个怎么解决？`)),
    kind: 'normal',
    now: 123456,
  });
  const h = expressionHint(input);
  assertHint(h);
  assert.equal(expressionHint(input), h, '同参数应稳定');
  assert.ok(!h.includes(marker) && !h.includes('ZX9'), h);
  assert.match(h, /直接|正面|先给结论|问什么答什么/);
});

check('动态变化：对话长度、问题复杂度改变建议的句长条数', () => {
  const shortChat = hint([msg('刚吃完')], msg('今天吃了面'), 'normal', 2);
  const longChat = hint(Array.from({ length: 30 }, (_, i) => msg(`旧话${i}`)), msg('最近好忙'), 'normal', 3);
  assertHint(shortChat);
  assertHint(longChat);
  assert.notEqual(shortChat, longChat);
  assert.match(shortChat, /一两句|短一点/);
  assert.match(longChat, /记录|最近|旧话|半段/);
  const simpleQ = hint([msg('问个事')], msg('这个怎么用？'), 'normal', 4);
  const complexQ = hint(Array.from({ length: 30 }, (_, i) => msg(`旧话${i}`)), msg('为什么这个接口会报错？请分析原因，对比两种方案并说明怎么优化？'), 'normal', 5);
  assertHint(simpleQ);
  assertHint(complexQ);
  assert.notEqual(simpleQ, complexQ);
  assert.match(simpleQ, /直接|正面|先给结论|问什么答什么/);
  assert.match(complexQ, /2-3|分点|关键|答全/);
  const shapes = new Set(Array.from({ length: 12 }, (_, i) => clauses(hint([], msg('普通群聊'), 'normal', i + 1))));
  assert.ok(shapes.size > 1, '相同语境下分段数也应变化');
});

check('前几次自己回复：开头重复与连发会改变提示', () => {
  const repeated = hint([self('确实可以'), self('确实不错'), self('确实厉害')], msg('那挺好'), 'normal', 7);
  const varied = hint([self('这倒是'), self('有点意思'), self('先看看')], msg('那挺好'), 'normal', 7);
  assertHint(repeated);
  assert.match(repeated, /起手|开头/);
  assert.match(repeated, /换/);
  assert.doesNotMatch(varied, /起手|开头/);
  const burst = hint([msg('在吗'), self('在'), self('说')], msg('那我问了'), 'normal', 8);
  const noBurst = hint([msg('在吗'), self('在'), msg('那我问了')], msg('那我问了'), 'normal', 8);
  assertHint(burst);
  assert.match(burst, /连发/);
  assert.match(burst, /收着|别续场|少说/);
  assert.doesNotMatch(noBurst, /连发/);
});

check('熟人只看明确关系信号，聊天长也不自动装熟', () => {
  const owner = hint([], msg('今天累不累', { isOwner: true }), 'normal', 9);
  const relation = hint([], msg('吃了吗', { relation: '熟人' }), 'normal', 9);
  const stranger = hint([], msg('吃了吗', { relation: '陌生人' }), 'normal', 9);
  const longNoSignal = hint(Array.from({ length: 30 }, (_, i) => msg(`旧话${i}`)), msg('吃了吗'), 'normal', 9);
  for (const h of [owner, relation, stranger, longNoSignal]) assertHint(h);
  assert.match(owner, /熟人|自己人|关系|亲近/);
  assert.match(relation, /熟人|自己人|关系|亲近/);
  assert.doesNotMatch(stranger, /熟人|自己人|亲近/);
  assert.doesNotMatch(longNoSignal, /熟人|自己人|亲近/);
});

check('区分接梗、沉默、收尾，且能由消息推断', () => {
  const joke = hint([], msg('哈哈哈这也太离谱了'), 'joke', 10);
  const closing = hint([], msg('我先睡了晚安'), 'closing', 10);
  const silent = hint([], msg('嗯'), 'silent', 10);
  for (const h of [joke, closing, silent]) assertHint(h);
  assert.match(joke, /梗|笑点|玩笑/);
  assert.match(closing, /收尾|收个尾/);
  assert.match(silent, /沉默|只读不回|不用硬接/);
  assert.doesNotMatch(joke, /收尾|沉默|只读不回|不用硬接/);
  assert.doesNotMatch(closing, /接梗|梗|笑点/);
  assert.doesNotMatch(silent, /接梗|梗|收尾/);
  assert.equal(new Set([joke, closing, silent]).size, 3);
  assert.match(hint([], msg('晚安'), '', 11), /收尾|收个尾/);
  assert.match(hint([], msg('哈哈哈'), '', 11), /梗|笑点|玩笑/);
  assert.match(hint([], msg('嗯嗯'), '', 11), /沉默|只读不回|不用硬接/);
});

check('直接问题优先：沉默/收尾/接梗和连发语境都不能压掉回答', () => {
  const question = msg('帮我看下这个报错怎么修？');
  for (const kind of ['silent', 'closing', 'joke']) {
    const h = hint([self('刚发过'), self('又来')], question, kind, 12);
    assertHint(h);
    assert.match(h, /直接答|正面|先给结论|先给答案|问什么答什么/);
    assert.doesNotMatch(h, SUPPRESS_RE);
    assert.doesNotMatch(h, /接梗|笑点/);
    assert.match(h, /连发/);
  }
  const complexQ = msg('为什么这个接口会报错？请分析原因，对比两种方案并说明怎么优化？');
  const complexHint = hint([self('确实可以'), self('确实不错'), self('确实厉害')], complexQ, 'silent', 13);
  assertHint(complexHint);
  assert.match(complexHint, /直接答|正面|先给结论|先给答案|问什么答什么/);
  assert.match(complexHint, /2-3|分点|关键|答全/);
  assert.doesNotMatch(complexHint, SUPPRESS_RE);
});

check('避免套路与坏输入：换 now 有多样表达，异常输入不抛错且守住上限', () => {
  const variants = new Set(Array.from({ length: 16 }, (_, i) => hint([msg('刚才聊到哪了')], msg('然后呢'), 'normal', i + 1)));
  assert.ok(variants.size > 1, '固定语境换 now 应出现不同表达');
  assert.equal(hint([], msg('嗯'), 'silent', NaN), hint([], msg('嗯'), 'silent', NaN));
  const circular = msg('普通消息');
  circular.self = circular;
  const inputs = [
    undefined,
    null,
    {},
    { recent: null, message: null, kind: null, now: NaN },
    { recent: [null, 1, 'x', msg(''), self('')], message: 42, kind: { type: 'joke' }, now: Infinity },
    { recent: Array.from({ length: 80 }, (_, i) => (i % 3 === 0 ? self(`确实${i}`) : msg(`很长${i}`))), message: msg(`${'为'.repeat(5000)}？`), kind: 'silent', now: -1 },
    { recent: [circular], message: circular, kind: 'normal', now: 1 },
  ];
  for (const input of inputs) assertHint(expressionHint(input));
});

console.log(`全部通过：${passed} 组离线合成测试`);
