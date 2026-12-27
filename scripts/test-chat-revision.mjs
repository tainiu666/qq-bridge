import assert from 'node:assert/strict';
import { revisionPlan } from '../src/chat-revision.js';

const NOW = 1_700_000_000_000;
const target = (extra = {}) => ({ seq: 10, userId: 'u1', address: 'self', plain: '帮我画只猫', time: NOW - 5000, ...extra });
const call = (recent, opts) => revisionPlan(recent, { targetSeq: 10, updateSeq: 20, now: NOW, ...opts });
const eq = (actual, action, focusSeqs) => assert.deepEqual(actual, { action, focusSeqs });

// 1. 正常：无更新 → drop；目标不存在或正文为空 → 只能补读（无原文不放行）
eq(call([target()]), 'drop', []);
eq(revisionPlan([], { targetSeq: 10, updateSeq: 12 }), 'reread', [10, 12]);
eq(call([{ ...target(), plain: '   ', text: '' }]), 'reread', [10, 20]);

// 2. 撤回、非回答对象、已答、拒绝叫停 → drop
eq(call([target({ recalled: true })]), 'drop', []);
eq(call([target({ address: 'other' })]), 'drop', []);
eq(call([target({ isSelf: true })]), 'drop', []);
eq(call([target(), { seq: 12, userId: 'me', isSelf: true, replyToSeq: 10, plain: '画好了' }]), 'drop', []);
eq(call([target(), { seq: 11, userId: 'u1', plain: '算了，不用回了' }]), 'drop', []);
eq(call([target(), { seq: 11, userId: 'u2', address: 'declined', plain: '不用理他' }]), 'drop', []);

// 3. 同人修正 / 追加 → revise，最小补读只回看该几条
eq(call([target(), { seq: 11, userId: 'u1', plain: '不对，改成蓝色' }]), 'revise', [11]);
eq(call([target(), { seq: 11, userId: 'u1', plain: '还有，要加上尾巴' }]), 'revise', [11]);
eq(call([target(), { seq: 11, userId: 'u1', plain: '用16:9' }]), 'revise', [11]);
eq(call([target(), { seq: 12, userId: 'u1', plain: '不对，改成蓝色' }, { seq: 11, userId: 'u2', plain: '今天天气真好呀' }]), 'revise', [12]);
// 同人修正后又有他人的相关补充 → 先整体补读
eq(call([target(), { seq: 11, userId: 'u1', plain: '不对，改成蓝色' }, { seq: 12, userId: 'u2', plain: '我觉得还要加铃铛', replyToSeq: 10 }]), 'reread', [11, 12]);

// 4. 他人补充：有引用/@ 指向本条或本次回复 → reread
eq(call([target(), { seq: 11, userId: 'u2', plain: '猫应该更胖一点', replyToSeq: 10 }]), 'reread', [11]);
eq(call([target(), { seq: 11, userId: 'u2', address: 'self', plain: '加点文字' }]), 'reread', [11]);
eq(call([target(), { seq: 11, userId: 'u2', quoteTargetIsSelf: true, plain: '背景换成绿色' }]), 'reread', [11]);
eq(call([target(), { seq: 11, userId: 'u2', threadSeq: 10, plain: '尾巴再长一点' }]), 'reread', [11]);

// 5. 他人补充但没引用没 @、内容像纠正/补充 → clarify，先问清再动
eq(call([target(), { seq: 11, userId: 'u2', plain: '纠正一下，不是猫是狗' }]), 'clarify', [11]);
eq(call([target(), { seq: 11, userId: 'u2', plain: '补充一下，要红色背景' }]), 'clarify', [11]);
// 同一批里既有明确修正又有归属不明补充 → reread 全部焦点
eq(call([target(), { seq: 11, userId: 'u1', plain: '不对，改成蓝色' }, { seq: 12, userId: 'u2', plain: '补充一下，要红色背景' }]), 'reread', [11, 12]);

// 6. 话题变化 → reread，从切换点起全部带上
eq(call([target(), { seq: 11, userId: 'u1', plain: '换个话题，晚饭吃什么' }]), 'reread', [11]);
eq(call([target(), { seq: 11, userId: 'u1', plain: '换个话题，晚饭吃什么' }, { seq: 13, userId: 'u2', plain: '火锅吧' }, { seq: 12, userId: 'u3', plain: '我随便' }]), 'reread', [11, 12, 13]);

// 7. 反例：寒暄、闲聊、已撤回更新、超出 updateSeq 的更新都不触发动作
eq(call([target(), { seq: 11, userId: 'u1', plain: '哈哈哈' }]), 'drop', []);
eq(call([target(), { seq: 11, userId: 'u2', plain: '今天天气真好呀' }]), 'drop', []);
eq(call([target(), { seq: 11, userId: 'u1', plain: '不对，改成蓝色', recalled: true }]), 'drop', []);
eq(call([target(), { seq: 12, userId: 'u1', plain: '不对，改成蓝色' }], { updateSeq: 11 }), 'drop', []);
eq(call([target(), { seq: 12, userId: 'me', isSelf: true, replyToSeq: 10, plain: '画好了' }], { updateSeq: 11 }), 'drop', []);
// 已答但自己那条是普通聊天、并非回复本条 → 仍要看更新
eq(call([target(), { seq: 11, userId: 'me', isSelf: true, plain: '我在' }, { seq: 12, userId: 'u1', plain: '不对，改成蓝色' }]), 'revise', [12]);

// 8. 健壮性：乱序、脏数据、空参数、纯函数不改输入
const messy = [{ seq: 12, userId: 'u1', plain: '不对，改成绿色' }, null, { seq: 'x' }, target(), { seq: 11, userId: 'u2', plain: '随便聊聊' }];
const snapshot = JSON.stringify(messy);
eq(call(messy), 'revise', [12]);
assert.equal(JSON.stringify(messy), snapshot);
eq(revisionPlan([target()]), 'reread', []); // 缺 targetSeq 等同无原文
eq(revisionPlan(null, { targetSeq: 10 }), 'reread', [10]);
eq(call([target(), { seq: 11, userId: 'u2', plain: '不对', replyToSeq: 10 }]), 'reread', [11]);

console.log('chat-revision: all assertions passed');
