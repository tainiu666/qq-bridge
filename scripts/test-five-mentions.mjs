import assert from 'node:assert/strict';
import { inferLikelyAddressee } from '../src/group-context.js';

const now = 1_800_000_000_000;

function scenario({ prevPlain, targetName = '小鱼', targetId = '20002', prevExtra = {} }) {
  const prev = { seq: 1, userId: '10001', sender: '甲', plain: prevPlain, address: 'other', time: now - 30_000, ...prevExtra };
  const reply = { seq: 2, userId: targetId, sender: targetName, plain: '在', time: now - 20_000 };
  const current = { seq: 3, userId: '10001', sender: '甲', plain: '你用的6.3持续模式吗', time: now - 10_000 };
  return inferLikelyAddressee([prev, reply], current, { now, maxGapMs: 30 * 60 * 1000 });
}

// 1. 昵称是别人昵称的前缀：@小鱼儿 不得命中 小鱼
assert.equal(scenario({ prevPlain: '@小鱼儿 在吗' }), null);
// 2. QQ 号是别人号码的前缀：@200021 不得命中 20002
assert.equal(scenario({ prevPlain: '@200021 在吗' }), null);
// 3. 完整昵称 + 结尾/空白/中英文标点仍命中
for (const plain of ['@小鱼 在吗', '@小鱼', '@小鱼，在吗', '@小鱼, 在吗', '@小鱼：在吗', '@小鱼（笑）', '问@小鱼 在吗', '先@小鱼儿 @小鱼 在吗']) {
  const hit = scenario({ prevPlain: plain });
  assert.ok(hit, `应命中：${plain}`);
  assert.equal(hit.userId, '20002');
}
// 4. 完整 QQ 号 + 中文标点命中
assert.equal(scenario({ prevPlain: '@20002，在吗' })?.userId, '20002');
// 5. 结构化字段优先：文本像前缀，但结构化 id 命中目标
assert.equal(scenario({ prevPlain: '@200021 在吗', prevExtra: { mentionedUserIds: ['20002'] } })?.userId, '20002');
// 6. 结构化字段明确未提到目标时，不回退文本猜测
assert.equal(scenario({ prevPlain: '@小鱼 在吗', prevExtra: { atIds: ['200021'] } }), null);
// 7. 纯引用路径不受影响
{
  const orig = { seq: 1, userId: '20002', sender: '小鱼', plain: '原话', time: now - 60_000 };
  const prev = { seq: 3, userId: '10001', sender: '甲', plain: '在吗', replyToSeq: 1, time: now - 30_000 };
  const reply = { seq: 4, userId: '20002', sender: '小鱼', plain: '在', time: now - 20_000 };
  const current = { seq: 5, userId: '10001', sender: '甲', plain: '你用的6.3持续模式吗', time: now - 10_000 };
  assert.equal(inferLikelyAddressee([orig, prev, reply], current, { now })?.userId, '20002');
}
