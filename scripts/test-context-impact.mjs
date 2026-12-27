import assert from 'node:assert/strict';
import { contextImpact } from '../src/context-impact.js';

// 合成消息字段与统一任务协议保持一致；target 是任务锚点消息，m 是待判定的更新。
const target = {
  seq: 100, userId: 'u1', isSelf: false, isOwner: true,
  plain: '画一只蓝猫', text: '画一只蓝猫', address: 'self', recalled: false, inReplyToSeq: null,
};
const base = {
  seq: 101, userId: 'u1', isSelf: false, isOwner: true,
  plain: '', text: '', address: 'name', recalled: false, inReplyToSeq: 100,
};
const msg = (plain, extra = {}) => ({ ...base, plain, text: plain, ...extra });

let passed = 0;
const test = (name, fn) => { fn(); passed += 1; console.log(`ok - ${name}`); };

test('无关回复和错误引用忽略', () => {
  assert.equal(contextImpact(target, msg('改成红色', { inReplyToSeq: 7 })), 'ignore');
  assert.equal(contextImpact(target, msg('今天下雨了', { inReplyToSeq: null, address: null })), 'ignore');
});

test('旁路讨论、召回、自身和机器人消息忽略', () => {
  assert.equal(contextImpact(target, msg('改成红色', { address: 'discussion' })), 'ignore');
  assert.equal(contextImpact(target, msg('改成红色', { recalled: true })), 'ignore');
  assert.equal(contextImpact(target, msg('改成红色', { isSelf: true })), 'ignore');
  const bot = { userId: 'bot', isSelf: true, isOwner: false, plain: '好的', text: '好的',
    address: 'name', recalled: false, inReplyToSeq: 100 };
  assert.equal(contextImpact(target, bot), 'ignore');
});

test('确认、语气词和不改义闲聊降级为 minor', () => {
  for (const s of ['好的！', '收到啦', '嗯嗯', '可以', '明白了，谢谢', 'ok']) {
    assert.equal(contextImpact(target, msg(s)), 'minor', s);
  }
  for (const s of ['哈哈哈', '笑死我了', '666', '嗯~', '辛苦了', '今天天气不错']) {
    assert.equal(contextImpact(target, msg(s)), 'minor', s);
  }
  for (const s of ['猫猫好可爱', '画得不错', '太牛了', '看起来不错', '你画得真好看']) {
    assert.equal(contextImpact(target, msg(s)), 'minor', s);
  }
});

test('纠正、参数、指令、部分确认和否定保持 review', () => {
  for (const s of [
    '不对，应该改成红色', '尺寸改成 1024', '请加上边框', '不要红色，换成蓝色',
    '可以，改成蓝色', '别改红色', '不行，改成蓝色', '不要取消',
    '猫猫好可爱，再画一只', '画得不错，改成红色',
  ]) {
    assert.equal(contextImpact(target, msg(s)), 'review', s);
  }
});

test('媒体、转发和外部纠正标记不能降级', () => {
  assert.equal(contextImpact(target, msg('哈哈哈', { hasMedia: true })), 'review');
  assert.equal(contextImpact(target, msg('好的', { hasForward: true })), 'review');
  assert.equal(contextImpact(target, msg('哈哈哈', { correction: true })), 'review');
});

test('明确同人取消或拒绝返回 cancel', () => {
  for (const s of ['算了，不画了', '取消吧', '不用了，谢谢', '别画了', '停一下', '不同意', '不要改了', '好的，取消吧']) {
    assert.equal(contextImpact(target, msg(s)), 'cancel', s);
  }
  assert.equal(contextImpact(target, msg('别插嘴', { address: 'declined' })), 'cancel');
});

test('否定取消不放松，取消仅限同人', () => {
  for (const s of ['不可以取消', '不要取消', '取消不了']) {
    assert.equal(contextImpact(target, msg(s)), 'review', s);
  }
  assert.equal(contextImpact(target, msg('取消了算了？')), 'review');
  const other = msg('取消吧', { userId: 'u2', isOwner: false });
  assert.equal(contextImpact(target, other), 'review');
  const unlinked = msg('取消吧', { inReplyToSeq: null, address: null });
  assert.equal(contextImpact(target, unlinked), 'cancel');
  const stranger = msg('取消吧', { userId: 'u2', isOwner: false, inReplyToSeq: null, address: null });
  assert.equal(contextImpact(target, stranger), 'ignore');
});

test('无链接的补充和 previous 线索仍走基线', () => {
  const follow = msg('改成蓝色', { inReplyToSeq: null, address: null });
  assert.equal(contextImpact(target, follow, { seq: 99, userId: 'u2', plain: '画猫' }), 'review');
  const besides = msg('另外补充一下，猫要坐着', { inReplyToSeq: null, address: null });
  assert.equal(contextImpact(target, besides, { seq: 99, userId: 'u2', plain: '画猫' }), 'review');
});

test('纯函数不修改消息、目标和 previous', () => {
  const t = structuredClone(target);
  const m = msg('好的！');
  const p = { seq: 99, userId: 'u2', plain: '画猫' };
  const snapshot = structuredClone([t, m, p]);
  assert.equal(contextImpact(t, m, p), 'minor');
  assert.deepEqual([t, m, p], snapshot);
});

console.log(`${passed} tests passed`);