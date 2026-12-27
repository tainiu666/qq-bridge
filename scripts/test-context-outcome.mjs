import assert from 'node:assert/strict';
import { replyOutcome, matchReplyTasks } from '../src/context-outcome.js';

// ---------- replyOutcome ----------
assert.equal(replyOutcome([]), 'unknown');
assert.equal(replyOutcome(null), 'unknown');
assert.equal(replyOutcome(undefined), 'unknown');
assert.equal(replyOutcome('sent'), 'unknown');
assert.equal(replyOutcome([{ index: 1, status: 'sent' }]), 'confirmed');
assert.equal(replyOutcome([{ index: 1, status: 'sent' }, { index: 2, status: 'sent' }]), 'confirmed');
assert.equal(replyOutcome([{ index: 1, status: 'failed' }]), 'failed');
assert.equal(replyOutcome([{ index: 1, status: 'failed' }, { index: 2, status: 'failed' }]), 'failed');
// 部分已发且其余明确失败：按 confirmed 防重。
assert.equal(replyOutcome([{ index: 1, status: 'sent' }, { index: 2, status: 'failed' }]), 'confirmed');
assert.equal(replyOutcome([{ index: 1, status: 'failed' }, { index: 2, status: 'sent' }]), 'confirmed');
// unconfirmed / queued / 缺项 / 无效：一律 unknown。
assert.equal(replyOutcome([{ index: 1, status: 'unconfirmed' }]), 'unknown');
assert.equal(replyOutcome([{ index: 1, status: 'sent' }, { index: 2, status: 'unconfirmed' }]), 'unknown');
assert.equal(replyOutcome([{ index: 1, status: 'failed' }, { index: 2, status: 'unconfirmed' }]), 'unknown');
assert.equal(replyOutcome([{ index: 1, status: 'queued' }]), 'unknown');
assert.equal(replyOutcome([{ index: 1, status: 'sent' }, { index: 2, status: 'queued' }]), 'unknown');
assert.equal(replyOutcome([{ index: 1 }]), 'unknown');
assert.equal(replyOutcome([{ index: 1, status: 'bogus' }]), 'unknown');
assert.equal(replyOutcome([null]), 'unknown');
assert.equal(replyOutcome([{ index: 1, status: 'sent' }, { index: 3, status: 'failed' }]), 'unknown');
assert.equal(replyOutcome([{ index: 1, status: 'sent' }, { index: 1, status: 'failed' }]), 'unknown');
assert.equal(replyOutcome([{ index: 0, status: 'sent' }]), 'unknown');
assert.equal(replyOutcome([{ status: 'sent' }, { status: 'failed' }]), 'confirmed');

// ---------- matchReplyTasks ----------
const at = Date.now();
const task = (over = {}) => Object.freeze({
  targetSeq: 100, updateSeq: 110, owner: false, at, updatedAt: at,
  blocks: 1, attempts: 0, status: 'waiting', ...over,
});
const message = (over) => Object.freeze({
  seq: 0, userId: 'A', isSelf: false, isOwner: false, plain: 'x', text: 'x',
  address: null, recalled: false, inReplyToSeq: null, ...over,
});
const recent = Object.freeze([
  message({ seq: 100, userId: 'A' }),
  message({ seq: 110, userId: 'A', inReplyToSeq: 100 }),
  message({ seq: 111, userId: 'B', inReplyToSeq: 100 }),
  message({ seq: 120, userId: 'C' }),
  message({ seq: 130, userId: 'C', inReplyToSeq: 120 }),
  message({ seq: undefined, userId: 'bot', isSelf: true }), // 机器人消息可无 seq
]);

const tasks = Object.freeze([
  task({ targetSeq: 100, updateSeq: 110 }),
  task({ targetSeq: 120, updateSeq: 130 }),
  task({ targetSeq: 140, updateSeq: 150, status: 'failed' }),
]);

// 明确 audience.seq / targetSeq 命中目标。
assert.deepEqual(matchReplyTasks(tasks, { seq: 100, userId: 'A' }, recent), [100]);
assert.deepEqual(matchReplyTasks(tasks, { targetSeq: 100, userId: 'A' }, recent), [100]);
assert.deepEqual(matchReplyTasks(tasks, { seq: 100 }, recent), [100]);
// 同一人 update 命中目标。
assert.deepEqual(matchReplyTasks(tasks, { seq: 110, userId: 'A' }, recent), [100]);
assert.deepEqual(matchReplyTasks(tasks, { targetSeq: 110 }, recent), [100]);
assert.deepEqual(matchReplyTasks(tasks, { seq: 130, userId: 'C' }, recent), [120]);
// 不跨人：update 与 target 不是同一人，或 audience.userId 与消息发送者不一致。
assert.deepEqual(matchReplyTasks(tasks, { seq: 111, userId: 'B' }, recent), []);
assert.deepEqual(matchReplyTasks(tasks, { seq: 111 }, recent), []);
assert.deepEqual(matchReplyTasks(tasks, { seq: 100, userId: 'B' }, recent), []);
assert.deepEqual(matchReplyTasks(tasks, { seq: 130, userId: 'A' }, recent), []);
// 只认桥接 seq，不把 QQ messageId 当 seq。
assert.deepEqual(matchReplyTasks(tasks, { targetId: 100, quoteId: 100, userId: 'A' }, recent), []);
assert.deepEqual(matchReplyTasks(tasks, { seq: 100, targetId: 120, quoteId: 130 }, recent), [100]);
// 无引用 / 无效引用返回空。
assert.deepEqual(matchReplyTasks(tasks, null, recent), []);
assert.deepEqual(matchReplyTasks(tasks, {}, recent), []);
assert.deepEqual(matchReplyTasks(tasks, { seq: '100', targetSeq: -1 }, recent), []);
assert.deepEqual(matchReplyTasks(tasks, { seq: 999, userId: 'A' }, recent), []);
assert.deepEqual(matchReplyTasks(null, { seq: 100 }, recent), []);
// recent 缺失时无法确认 update 同人，不匹配 update；显式目标仍可匹配。
assert.deepEqual(matchReplyTasks(tasks, { seq: 110 }, undefined), []);
assert.deepEqual(matchReplyTasks(tasks, { seq: 100 }, undefined), [100]);
// 非法任务跳过；重复 targetSeq 去重；结果按 tasks 顺序。
assert.deepEqual(matchReplyTasks([
  null,
  task({ targetSeq: 0 }),
  task({ targetSeq: 100, updateSeq: 99 }),
  task({ targetSeq: 100, updateSeq: 110 }),
  task({ targetSeq: 120, updateSeq: 130 }),
], { seq: 100, targetSeq: 120 }, recent), [100, 120]);
assert.deepEqual(matchReplyTasks([task({ targetSeq: 100, updateSeq: 110 })], { seq: 110 }, recent), [100]);
// 状态不影响匹配（纯按引用关系）。
assert.deepEqual(matchReplyTasks([task({ targetSeq: 140, updateSeq: 150, status: 'cancelled' })], { seq: 140 }, recent), [140]);

console.log('context-outcome: all tests passed');
