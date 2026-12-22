import assert from 'node:assert/strict';
import test from 'node:test';
import { groupAddress, groupLinks } from '../src/group-context.js';

test('明确拒绝带“你”前缀仍判定 declined', () => {
  assert.equal(groupAddress('大肥鱼你别回了', '大肥鱼', false, false), 'declined');
  assert.equal(groupAddress('你别回了', '大肥鱼', true, false), 'declined');
  assert.equal(groupAddress('大肥鱼你别插嘴', '大肥鱼', true, false), 'declined');
  assert.equal(groupAddress('我没问你', '大肥鱼', true, false), 'declined');
  assert.equal(groupAddress('大肥鱼，问你呢', '大肥鱼', false, false), 'name');
});

test('引用机器人回复且原消息已撤回时不返回引用链', () => {
  const now = Date.now();
  const original = { seq: 1, messageId: '1001', userId: '789', plain: '原话', recalled: true, time: now - 3000 };
  const botReply = { messageId: '2001', isSelf: true, inReplyToSeq: 1, sender: '我', plain: '回复', time: now - 2000 };
  assert.deepEqual(groupLinks([original, botReply], { replyId: '2001', userId: '789', plain: '引用', now }), {});
  const ok = { ...original, recalled: false };
  assert.deepEqual(groupLinks([ok, botReply], { replyId: '2001', userId: '789', plain: '引用', now }),
    { replyToSeq: 1, threadSeq: 1 });
});
