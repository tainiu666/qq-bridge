import assert from 'node:assert/strict';
import { initiativeFactor } from '../src/chat-initiative.js';

const NOW = 1_700_000_000_000;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const inbound = (agoMs, text = '今天天气不错') => ({ isSelf: false, time: NOW - agoMs, text, plain: text });
const self = (agoMs, text = '有人吗') => ({ isSelf: true, time: NOW - agoMs, text, plain: text });
const factor = (recent, extra = {}) => initiativeFactor(recent, { now: NOW, kind: 'proactive', ...extra });

// 1. 空历史/非数组：普通情况返回 1
assert.equal(initiativeFactor([]), 1);
assert.equal(initiativeFactor(undefined), 1);
assert.equal(initiativeFactor(null, { now: NOW }), 1);
assert.equal(factor([]), 1);

// 2. 冷清群聊（只有很久以前的发言）不收紧
assert.equal(factor([inbound(2 * HOUR), inbound(3 * HOUR)]), 1);
assert.equal(factor([inbound(30 * MIN)]), 1);

// 3. 热度：最近 10 分钟他人发言多则收紧，且消息数越多乘数不增
const hot4 = factor([inbound(1 * MIN), inbound(2 * MIN), inbound(3 * MIN), inbound(4 * MIN)]);
const hot8 = factor(Array.from({ length: 8 }, (_, i) => inbound((i + 1) * 30 * 1000)));
assert.ok(hot4 < 1, `hot4=${hot4}`);
assert.ok(hot8 < hot4, `hot8=${hot8} hot4=${hot4}`);
assert.equal(hot4, 0.75);
assert.equal(hot8, 0.5);
// 窗口外消息不计热度
assert.equal(factor([inbound(11 * MIN), inbound(12 * MIN), inbound(13 * MIN), inbound(14 * MIN)]), 1);

// 4. 连续主动未获回应：1/2/3 条逐级收紧
const u1 = factor([inbound(40 * MIN), self(30 * MIN)]);
const u2 = factor([self(35 * MIN), self(30 * MIN)]);
const u3 = factor([self(40 * MIN), self(35 * MIN), self(30 * MIN)]);
assert.equal(u1, 0.6);
assert.equal(u2, 0.35);
assert.equal(u3, 0.15);
assert.ok(u3 < u2 && u2 < u1 && u1 < 1);
// 超过观察窗口的旧主动消息不背锅
assert.equal(factor([self(4 * HOUR)]), 1);
// 撤回的自己消息不计数
assert.equal(factor([{ ...self(30 * MIN), recalled: true }]), 1);

// 5. 自然再互动恢复：别人回复后未回应链清零
const revived = factor([self(30 * MIN), inbound(5 * MIN, '刚看到，哈哈哈')]);
assert.equal(revived, 1);
assert.ok(revived > u1);

// 6. 明确冷淡/勿扰反馈：强收紧
for (const phrase of ['别烦我', '闭嘴', '勿扰', '在忙，别发了', '先别说话', 'stop talking']) {
  const f = factor([inbound(3 * MIN, phrase)]);
  assert.ok(f <= 0.1, `phrase=${phrase} f=${f}`);
}
// 撤回的冷淡反馈不算数
assert.equal(factor([{ ...inbound(3 * MIN, '别烦我'), recalled: true }]), 1);
// 普通聊天里夹带「别」不误伤
assert.equal(factor([inbound(3 * MIN, '别人都在吗')]), 1);

// 7. 冷淡后再互动逐渐恢复（单调递增，3 条后恢复 1）
const d0 = factor([inbound(10 * MIN, '别烦我')]);
const d1 = factor([inbound(10 * MIN, '别烦我'), inbound(6 * MIN, '在吗'), inbound(5 * MIN, '问你个事')]);
const d3 = factor([inbound(20 * MIN, '别烦我'), inbound(8 * MIN, 'aaa'), inbound(7 * MIN, 'bbb'), inbound(6 * MIN, 'ccc')]);
assert.ok(d0 < d1 && d1 < d3, `d0=${d0} d1=${d1} d3=${d3}`);
assert.ok(d1 < 1);
assert.equal(d3, 1);

// 8. 时间也会自然恢复
const oldDnd = factor([inbound(5 * HOUR, '别烦我')]);
assert.equal(oldDnd, 1);

// 9. 只收紧不增发 + 组合抵消更严格
const combo = factor([
  inbound(6 * MIN), inbound(5 * MIN), inbound(4 * MIN), inbound(3 * MIN),
  self(2 * MIN), self(1 * MIN),
]);
assert.ok(combo >= 0 && combo <= 1);
assert.equal(combo, 0.75 * 0.35); // 热度 × 连续未回应
const comboDnd = factor([self(35 * MIN), self(30 * MIN), inbound(3 * MIN, '别烦我')]);
assert.ok(comboDnd >= 0 && comboDnd <= 1);
assert.ok(comboDnd <= 0.1, `comboDnd=${comboDnd}`);
assert.ok(comboDnd < u2);
assert.equal(typeof factor([], { kind: 'idle' }), 'number');

// 10. 非法 time / 大量随机合成数据：始终落在 [0,1]
let seed = 12345;
const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
for (let n = 0; n < 500; n++) {
  const len = Math.floor(rnd() * 20);
  const arr = Array.from({ length: len }, () => {
    const isSelf = rnd() < 0.4;
    return {
      isSelf,
      time: rnd() < 0.05 ? 0 : NOW - Math.floor(rnd() * 6 * HOUR),
      text: rnd() < 0.15 ? '别烦我' : '随便聊聊',
      recalled: rnd() < 0.05,
    };
  });
  const f = initiativeFactor(arr, { now: NOW });
  assert.ok(Number.isFinite(f) && f >= 0 && f <= 1, `n=${n} f=${f}`);
}

console.log('test-chat-initiative: 全部通过');
