// 离线合成验收：node scripts/test-chat-attention.mjs（只用 node:assert/strict，不联网、不调用真实服务）。
import assert from 'node:assert/strict';
import { chatAttention } from '../src/chat-attention.js';
import { groupAddress } from '../src/group-context.js';

const NOW = 1_800_000_000_000;
const msg = (over = {}) => ({ userId: 'u1', seq: 1, time: NOW - 8_000, plain: '', ...over });
const selfMsg = (over = {}) => msg({ userId: 'bot', isSelf: true, sender: '小鲸鱼', ...over });
const call = (recent, message, reason = 'anyMessage', now = NOW) => chatAttention({ recent, message, reason, now });
let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed += 1; process.stdout.write('PASS ' + name + '\n'); }
  catch (err) { failures.push(name); process.stdout.write('FAIL ' + name + '\n  ' + String(err.message || err).split('\n').join('\n  ') + '\n'); }
}

test('非普通原因不介入，一律 normal', () => {
  const message = msg({ plain: '大肥鱼你好', address: 'other' });
  for (const reason of ['atMention', 'atMention@seq3', 'private', 'poke', 'nameMention', 'nameMention@seq9', 'videoClip', 'timeout', 'replyCheck', 'proactiveCheck', 'catchup']) {
    assert.equal(call([], message, reason), 'normal', reason);
  }
});
test('普通原因全家族生效（含 @seq 与 keyword:/speaker: 后缀）', () => {
  const message = msg({ plain: '你们聊', address: 'other' });
  for (const reason of ['anyMessage', 'anyMessage@seq12', 'probability', 'probability@seq1', 'question', 'question@seq2', 'keyword:猫', 'keyword:猫@seq4', 'speaker:张三', 'speaker:群友甲@seq7']) {
    assert.equal(call([], message, reason), 'quiet', reason);
  }
});
test('明确 @别人 / 开头交给别人 → quiet', () => {
  assert.equal(call([], msg({ plain: '@张三 你帮我看下' })), 'quiet');
  assert.equal(call([], msg({ plain: '你们俩先聊，我看看' })), 'quiet');
  assert.equal(call([], msg({ plain: '给她发一份吧' })), 'quiet');
  assert.equal(call([], msg({ plain: '帮他看一下这个报错' })), 'quiet');
});
test('groupAddress 判成 other 或 declined → quiet', () => {
  assert.equal(groupAddress('大肥鱼，先别回我', '大肥鱼', false, true), 'other');
  assert.equal(call([], { userId: 'u1', seq: 1, time: NOW, plain: '大肥鱼，先别回我', address: 'other' }), 'quiet');
  const declined = groupAddress('没问你，别插嘴', '大肥鱼', true, false);
  assert.equal(declined, 'declined');
  assert.equal(call([], { userId: 'u1', seq: 1, time: NOW, plain: '没问你，别插嘴', address: declined }), 'quiet');
});
test('明确请求不过滤：直呼名字、请字句、对她说你', () => {
  const byName = '大肥鱼，帮我画一只橘猫';
  assert.equal(groupAddress(byName, '大肥鱼', false, false), 'name');
  assert.equal(call([], msg({ plain: byName, address: 'name' })), 'normal');
  const byAsk = '请大肥鱼帮我画一只橘猫';
  assert.equal(groupAddress(byAsk, '大肥鱼', false, false), 'discussion');
  assert.equal(call([], msg({ plain: byAsk, address: 'discussion' })), 'normal');
  assert.equal(call([], msg({ plain: '帮我画一只橘猫' })), 'normal');
  assert.equal(call([], msg({ plain: '你能不能把这个改成蓝色' })), 'normal');
  assert.equal(call([], msg({ plain: '请帮我查一下明天的天气' })), 'normal');
  assert.equal(call([], msg({ plain: '你帮她画个猫吧' })), 'normal');
});
test('谈论她（discussion / 第三人称提到名字 / 她开头）→ quiet', () => {
  const a = '你们觉得大肥鱼画得怎么样';
  const addA = groupAddress(a, '大肥鱼', false, false);
  assert.equal(addA, 'discussion');
  assert.equal(call([], msg({ plain: a, address: addA })), 'quiet');
  const b = '大肥鱼刚才画的猫真好看';
  const addB = groupAddress(b, '大肥鱼', false, false);
  assert.equal(addB, 'discussion');
  assert.equal(call([], msg({ plain: b, address: addB })), 'quiet');
  assert.equal(call([], msg({ plain: '大肥鱼刚才帮我画了只猫' })), 'quiet');
  assert.equal(call([], msg({ plain: '她刚才说今天不来了' })), 'quiet');
});
test('拒绝绝不升级：declined/拒绝文本即 quiet，哪怕紧跟短追问', () => {
  const recent = [msg({ seq: 1, time: NOW - 5_000, plain: '帮我画只猫' })];
  for (const text of ['没问你，别插嘴', '不用你回复', '别回了', '闭嘴', '那这个呢，没问你']) {
    assert.equal(call(recent, msg({ seq: 2, time: NOW, plain: text })), 'quiet', text);
  }
  assert.equal(call(recent, msg({ seq: 2, time: NOW, plain: '那这个呢', address: 'declined' })), 'quiet');
});
test('引用她 / 引用别人 / quoteTargetIsSelf', () => {
  const recent = [selfMsg({ seq: 5, time: NOW - 20_000, plain: '方案在这里' }), msg({ seq: 6, userId: 'u2', time: NOW - 10_000, plain: '好的' })];
  assert.equal(call(recent, msg({ seq: 7, time: NOW, plain: '这个还有吗', replyToSeq: 5 })), 'normal');
  assert.equal(call(recent, msg({ seq: 7, time: NOW, plain: '这个还有吗', address: 'other', replyToSeq: 6 })), 'quiet');
  assert.equal(call(recent, msg({ seq: 7, time: NOW, plain: '这个还有吗', replyToSeq: 6 })), 'quiet');
  assert.equal(call(recent, msg({ seq: 7, time: NOW, plain: '这个还有吗', quoteTargetIsSelf: true })), 'normal');
});
test('同人短追问 / 省略 / 指代 → followup', () => {
  const recent = [msg({ seq: 1, time: NOW - 8_000, plain: '有人会弄这个游戏排位吗' })];
  assert.equal(call(recent, msg({ seq: 2, time: NOW, plain: '那这个呢' })), 'followup');
  assert.equal(call(recent, msg({ seq: 2, time: NOW, plain: '为啥' })), 'followup');
  assert.equal(call(recent, msg({ seq: 2, time: NOW, plain: '换成蓝色的' })), 'followup');
  assert.equal(call(recent, msg({ seq: 2, time: NOW, plain: '继续' })), 'followup');
  assert.equal(call(recent, msg({ seq: 2, time: NOW, plain: '那这个和刚才那个有啥区别吗' })), 'followup');
  assert.equal(call(recent, msg({ seq: 2, time: NOW, plain: '那这个呢' }), 'keyword:游戏'), 'followup');
  assert.equal(call(recent, msg({ seq: 2, time: NOW, plain: '那这个呢' }), 'speaker:u1@seq2'), 'followup');
});
test('recent 已包含当前消息（同 seq）也能识别 followup', () => {
  const prior = msg({ seq: 1, time: NOW - 8_000, plain: '这个怎么配' });
  const current = msg({ seq: 2, time: NOW, plain: '那这个呢' });
  assert.equal(call([prior, current], current), 'followup');
});
test('多人抢话/别人接话后不升级为 followup', () => {
  const a = msg({ seq: 1, userId: 'u1', time: NOW - 8_000, plain: '这个排位怎么打' });
  const b = msg({ seq: 2, userId: 'u2', time: NOW - 2_000, plain: '我觉得先发育' });
  const current = msg({ seq: 3, userId: 'u1', time: NOW, plain: '那这个呢' });
  assert.equal(call([a, b], current), 'normal');
  const aOther = msg({ seq: 1, userId: 'u1', time: NOW - 8_000, plain: '@张三 你来画', address: 'other' });
  assert.equal(call([aOther], msg({ seq: 2, userId: 'u1', time: NOW, plain: '那这个呢' })), 'normal');
  const aAtOther = msg({ seq: 1, userId: 'u1', time: NOW - 8_000, plain: '@张三 你来画' });
  assert.equal(call([aAtOther], msg({ seq: 2, userId: 'u1', time: NOW, plain: '那这个呢' })), 'normal');
  const aRecalled = msg({ seq: 1, userId: 'u1', time: NOW - 8_000, plain: '这个怎么配', recalled: true });
  assert.equal(call([aRecalled], msg({ seq: 2, userId: 'u1', time: NOW, plain: '那这个呢' })), 'normal');
});
test('小鲸鱼插话不阻断同人后续；窗口与显式请求边界', () => {
  const a = msg({ seq: 1, userId: 'u1', time: NOW - 9_000, plain: '这个怎么配' });
  const bot = selfMsg({ seq: 2, time: NOW - 4_000, plain: '先打开设置' });
  assert.equal(call([a, bot], msg({ seq: 3, userId: 'u1', time: NOW, plain: '那这个呢' })), 'followup');
  const edgeIn = msg({ seq: 1, time: NOW - 60_000, plain: '这个怎么配' });
  assert.equal(call([edgeIn], msg({ seq: 2, time: NOW, plain: '那这个呢' })), 'followup');
  const edgeOut = msg({ seq: 1, time: NOW - 60_001, plain: '这个怎么配' });
  assert.equal(call([edgeOut], msg({ seq: 2, time: NOW, plain: '那这个呢' })), 'normal');
  assert.equal(call([a], msg({ seq: 3, time: NOW, plain: '帮我画一只橘猫' })), 'normal');
});
test('纯附和/噪声 quiet；普通闲聊 normal；自身/撤回 quiet', () => {
  for (const text of ['哈哈哈', '6', '好的', '嗯？', '谢谢', '可以', '笑死我了']) {
    assert.equal(call([], msg({ plain: text })), 'quiet', text);
  }
  assert.equal(call([], msg({ plain: '今天下午有人去楼下打羽毛球吗' })), 'normal');
  assert.equal(call([], msg({ plain: '帮我画只猫', isSelf: true })), 'quiet');
  assert.equal(call([], msg({ plain: '帮我画只猫', recalled: true })), 'quiet');
  assert.equal(call([], null), 'quiet');
});
test('纯函数：不修改入参，重复调用结果一致', () => {
  const recent = [msg({ seq: 1, time: NOW - 8_000, plain: '这个怎么配' }), selfMsg({ seq: 2, time: NOW - 5_000, plain: '先打开设置' })];
  const message = msg({ seq: 3, time: NOW, plain: '那这个呢' });
  const snapshot = JSON.stringify({ recent, message });
  const first = call(recent, message);
  const second = call(recent, message);
  assert.equal(first, 'followup');
  assert.equal(second, first);
  assert.equal(JSON.stringify({ recent, message }), snapshot);
});

process.stdout.write('\n' + passed + ' passed, ' + failures.length + ' failed\n');
if (failures.length) process.exitCode = 1;
