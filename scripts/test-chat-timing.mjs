// chat-timing 离线合成验收：node:assert/strict，不联网、不调用真实服务、不写状态。
import assert from 'node:assert/strict';
import { chatBatchMs } from '../src/chat-timing.js';

const NOW = 1_800_000_000_000;
const BASE = 5000;
const msg = (over = {}) => ({ sender: 'u1', text: '在吗', time: NOW, seq: 10, ...over });
const groupCase = (over = {}) => ({ key: 'group:10001', reason: 'anyMessage', message: msg(), baseMs: BASE, recent: [], now: NOW, ...over });
const privCase = (over = {}) => ({ key: 'private:20002', reason: 'private', message: msg(), baseMs: BASE, recent: [], now: NOW, ...over });
const directedCase = (over = {}) => ({ key: 'group:10001', reason: 'atMention@seq10', message: msg(), baseMs: BASE, recent: [], now: NOW, ...over });

let count = 0;
const test = (name, fn) => { fn(); count++; };
const intIn = (v, lo, hi, label = '') => {
  assert.ok(Number.isInteger(v), `${label} 应为整数，实际 ${v}`);
  assert.ok(v >= lo && v <= hi, `${label} 应在 [${lo}, ${hi}]，实际 ${v}`);
};

test('群普通消息保持 baseMs 原值', () => {
  for (const reason of ['anyMessage', 'anyMessage@seq10', 'keyword:小鲸鱼', 'speaker:张三', 'question', 'probability']) {
    assert.equal(chatBatchMs(groupCase({ reason })), BASE, reason);
  }
  assert.equal(chatBatchMs(groupCase({ baseMs: 4321.5 })), 4321.5);
});

test('非聊天原因保持原值', () => {
  for (const reason of ['timeout', 'replyCheck', 'proactiveCheck', 'bootstrap', 'admin', 'catchup', 'voicelab', undefined, null, '']) {
    assert.equal(chatBatchMs(privCase({ reason })), BASE, String(reason));
    assert.equal(chatBatchMs(groupCase({ reason })), BASE, String(reason));
  }
});

test('缺消息或空文本保持原值', () => {
  for (const bad of [undefined, null, 'abc', 42]) {
    assert.equal(chatBatchMs(privCase({ message: bad })), BASE);
    assert.equal(chatBatchMs(directedCase({ message: bad })), BASE);
  }
  assert.equal(chatBatchMs(privCase({ message: { sender: 'u1' } })), BASE);
  assert.equal(chatBatchMs(privCase({ message: msg({ text: '   ' }) })), BASE);
  assert.equal(chatBatchMs(), undefined);
});

test('完整私聊落在 0.65~1.4s 且不超过 baseMs', () => {
  intIn(chatBatchMs(privCase()), 650, 1400, '短私聊');
  assert.equal(chatBatchMs(privCase({ message: msg({ text: '好' }) })), 710);
  assert.equal(chatBatchMs(privCase({ message: msg({ text: '这是一条足够长的完整私聊消息，用来验证上限封顶' }) })), 1400);
  intIn(chatBatchMs(privCase({ baseMs: 800 })), 0, 800, '小 base 私聊');
  assert.equal(chatBatchMs(privCase({ baseMs: 300 })), 300);
  intIn(chatBatchMs(privCase({ baseMs: 10000 })), 650, 1400, '大 base 私聊');
});

test('完整群定向落在 0.6~1.2s 且不超过 baseMs', () => {
  for (const reason of ['atMention', 'atMention@seq10', 'nameMention', 'poke', 'videoClip']) {
    intIn(chatBatchMs(directedCase({ reason })), 600, 1200, reason);
  }
  assert.equal(chatBatchMs(directedCase({ message: msg({ text: '好' }) })), 640);
  assert.equal(chatBatchMs(directedCase({ message: msg({ text: '这是一条足够长的群定向完整消息，用来验证上限封顶' }) })), 1200);
  intIn(chatBatchMs(directedCase({ baseMs: 700 })), 0, 700, '小 base 定向');
  assert.equal(chatBatchMs(directedCase({ baseMs: 300 })), 300);
});

test('未说完保留聚合（baseMs），并按私聊/群定向上限封顶', () => {
  for (const text of ['然后', '我跟你说，', '等一下...', '我觉得', '因为', '就是']) {
    assert.equal(chatBatchMs(privCase({ message: msg({ text }) })), BASE, text);
  }
  intIn(chatBatchMs(privCase({ baseMs: 10000 })), 650, 1400, '完整私聊不被聚合');
  assert.equal(chatBatchMs(privCase({ baseMs: 10000, message: msg({ text: '然后' }) })), 5000, '私聊 5s 上限');
  assert.equal(chatBatchMs(directedCase({ baseMs: 10000, message: msg({ text: '然后' }) })), 2000, '群定向 2s 上限');
  assert.equal(chatBatchMs(directedCase({ baseMs: 1500, message: msg({ text: '然后' }) })), 1500);
  assert.equal(chatBatchMs(directedCase({ baseMs: 300, message: msg({ text: '然后' }) })), 300);
  for (const text of ['你好', '我喜欢你', '今天天气不错']) {
    intIn(chatBatchMs(privCase({ message: msg({ text }) })), 650, 1400, text);
  }
});

test('连发保留聚合；别人/自己/过期/本条自身不算连发', () => {
  const prev = (over = {}) => ({ sender: 'u1', isSelf: false, time: NOW - 1000, seq: 9, text: '前面那条', ...over });
  assert.equal(chatBatchMs(privCase({ recent: [prev()] })), BASE);
  assert.equal(chatBatchMs(directedCase({ recent: [prev()] })), 2000, '群定向连发保留聚合');
  assert.equal(chatBatchMs(privCase({ baseMs: 10000, recent: [prev()] })), 5000);
  assert.equal(chatBatchMs(directedCase({ baseMs: 10000, recent: [prev()] })), 2000);
  intIn(chatBatchMs(privCase({ recent: [prev({ sender: 'u2' })] })), 650, 1400, '别人不算');
  intIn(chatBatchMs(privCase({ recent: [prev({ isSelf: true, sender: 'u1' })] })), 650, 1400, '自己不算');
  intIn(chatBatchMs(privCase({ recent: [prev({ recalled: true })] })), 650, 1400, '撤回不算');
  intIn(chatBatchMs(privCase({ recent: [prev({ time: NOW - 5000 })] })), 650, 1400, '超窗不算');
  intIn(chatBatchMs(privCase({ recent: [prev({ time: NOW - 3001 })] })), 650, 1400, '边界外不算');
  assert.equal(chatBatchMs(privCase({ recent: [prev({ time: NOW - 3000 })] })), BASE, '3 秒边界内算连发');
  const self = msg();
  intIn(chatBatchMs(privCase({ recent: [self] })), 650, 1400, '本条对象不算');
  intIn(chatBatchMs(privCase({ recent: [prev({ seq: 10 })] })), 650, 1400, '同 seq 不算');
  intIn(chatBatchMs(privCase({ recent: null })), 650, 1400, 'recent 非数组');
  // 无 message.time 时用 now 兜底判断连发
  const noTime = msg({ time: undefined });
  assert.equal(chatBatchMs(privCase({ message: noTime, now: NOW, recent: [prev()] })), BASE);
});

test('私聊也可由 key 识别（reason 为 anyMessage 时仍走私聊计时）', () => {
  for (const key of ['private:1', 'private_1', 'c2c:1', 'dm/1', 'friend-1']) {
    intIn(chatBatchMs(groupCase({ key, reason: 'anyMessage' })), 650, 1400, key);
  }
  assert.equal(chatBatchMs(groupCase({ key: 'group:1', reason: 'anyMessage' })), BASE);
});

test('入参不被修改（冻结入参可调用）', () => {
  const recent = Object.freeze([Object.freeze({ sender: 'u1', isSelf: false, time: NOW - 1000, seq: 9 })]);
  const message = Object.freeze(msg({ text: '然后' }));
  const args = Object.freeze({ key: 'group:1', reason: 'poke', message, baseMs: BASE, recent, now: NOW });
  assert.equal(chatBatchMs(args), 2000);
  assert.equal(recent.length, 1);
});

console.log(`chat-timing 离线用例全部通过：${count} 组`);
