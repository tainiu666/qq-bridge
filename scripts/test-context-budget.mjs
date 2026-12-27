import assert from 'node:assert/strict';
import { reviewBudget, reviewHint, TTL_MS, BASE_DELAY_MS, MAX_DELAY_MS } from '../src/context-budget.js';

const at = 1_700_000_000_000;
const task = (over = {}) => ({
  targetSeq: 10, updateSeq: 11, owner: true, at, updatedAt: at,
  blocks: 1, attempts: 0, status: 'waiting', ...over,
});

// 正常：首次拦截延迟 5 秒
assert.deepEqual(reviewBudget(task(), at), { due: at + 5000, exhausted: false, final: false });
assert.equal(BASE_DELAY_MS, 5000);
// 正常：连续拦截按 blocks 延长，最多 30 秒
assert.equal(reviewBudget(task({ blocks: 2 }), at).due, at + 10_000);
assert.equal(reviewBudget(task({ blocks: 6 }), at).due, at + MAX_DELAY_MS);
assert.equal(reviewBudget(task({ blocks: 99 }), at).due, at + MAX_DELAY_MS);
// 边界：blocks>=3 为 final，仍可提醒一次
assert.deepEqual(reviewBudget(task({ blocks: 3 }), at), { due: at + 15_000, exhausted: false, final: true });
assert.equal(reviewBudget(task({ blocks: 1 }), at).final, false);
// 边界：updatedAt 优先作为计时锚点
assert.equal(reviewBudget(task({ updatedAt: at + 1000 }), at).due, at + 6000);
// 边界：TTL 10 分钟，恰好在到期时刻视为过期
assert.equal(TTL_MS, 600_000);
assert.equal(reviewBudget(task(), at + TTL_MS - 1).exhausted, false);
assert.equal(reviewBudget(task(), at + TTL_MS).exhausted, true);
// 边界：attempts>=1 不再自动提醒
assert.equal(reviewBudget(task({ attempts: 1 }), at).exhausted, true);
// 边界：非 waiting 状态不再自动提醒
for (const status of ['sending', 'confirmed', 'unknown', 'failed', 'cancelled', 'abandoned']) {
  assert.equal(reviewBudget(task({ status }), at).exhausted, true, status);
}
// 边界：已耗尽时 final 为 false
assert.equal(reviewBudget(task({ blocks: 5, attempts: 1 }), at).final, false);
// 边界：blocks 越界时钳制到 1..99
assert.equal(reviewBudget(task({ blocks: 0 }), at).due, at + 5000);
assert.equal(reviewBudget(task({ blocks: -3 }), at).due, at + 5000);
// 边界：非法/缺省输入不抛错
assert.equal(reviewBudget({}, at).exhausted, true);
assert.equal(typeof reviewBudget(task(), at).due, 'number');

// reviewHint：纯文本中文提醒，引用序号，不含原文
const hint = reviewHint(task());
assert.equal(typeof hint, 'string');
assert.match(hint, /targetSeq=10/);
assert.match(hint, /updateSeq=11/);
assert.match(hint, /核对/);
assert.match(hint, /保留/);
assert.match(hint, /不要机械重发/);
assert.match(hint, /放弃/);
assert.doesNotMatch(hint, /循环/);
// final 时提示禁止循环
assert.match(reviewHint(task({ blocks: 3 })), /禁止循环/);
// 不插入任何原文：即使任务对象夹带原文也不出现在提示中
const leaky = reviewHint(task({ text: 'SECRET_ORIGINAL', plain: 'SECRET_ORIGINAL' }));
assert.doesNotMatch(leaky, /SECRET_ORIGINAL/);
assert.doesNotMatch(leaky, /SECRET_ORIGINAL|plain/);
// 非法序号不原样拼接
const bad = reviewHint(task({ targetSeq: -1, updateSeq: 0 }));
assert.doesNotMatch(bad, /-1/);
assert.match(bad, /\?/);

console.log('context-budget tests passed');
