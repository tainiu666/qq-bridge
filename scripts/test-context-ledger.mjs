import assert from 'node:assert/strict';
import { normalizeReplyTasks, blockReply } from '../src/context-ledger.js';

const TTL = 10 * 60 * 1000;
const NOW = 1_700_000_000_000;
const clone = (value) => structuredClone(value);
const base = (overrides = {}) => ({
  targetSeq: 100, updateSeq: 101, owner: true, at: NOW - 1_000, updatedAt: NOW - 500,
  blocks: 1, attempts: 0, status: 'waiting', ...overrides,
});
const statuses = ['waiting', 'sending', 'confirmed', 'unknown', 'failed', 'cancelled', 'abandoned'];
const terminals = ['confirmed', 'unknown', 'failed', 'cancelled', 'abandoned'];

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

test('normalize 非数组返回空数组', () => {
  for (const bad of [undefined, null, {}, 'x', 1, true, () => {}]) {
    assert.deepEqual(normalizeReplyTasks(bad, NOW), []);
  }
});

test('normalize 合法任务白名单拷贝且不改输入', () => {
  const raw = base({ extra: 'strip-me', nested: { a: 1 } });
  const input = [raw];
  const before = clone(input);
  const out = normalizeReplyTasks(input, NOW);
  assert.deepEqual(out, [base()]);
  assert.notEqual(out, input);
  assert.notEqual(out[0], raw);
  assert.deepEqual(Object.keys(out[0]).sort(), ['targetSeq', 'updateSeq', 'owner', 'at', 'updatedAt', 'blocks', 'attempts', 'status'].sort());
  assert.deepEqual(input, before);
});

test('normalize 丢弃所有畸形字段与非法序号', () => {
  const bads = [
    null, [], 'task', 1,
    base({ targetSeq: 0 }), base({ targetSeq: -1 }), base({ targetSeq: 1.5 }), base({ targetSeq: '100' }),
    base({ targetSeq: Number.MAX_SAFE_INTEGER + 1, updateSeq: Number.MAX_SAFE_INTEGER + 2 }),
    base({ updateSeq: 100 }), base({ updateSeq: 99 }), base({ updateSeq: 0 }), base({ updateSeq: 101.5 }),
    base({ owner: 1 }), base({ owner: 'true' }), base({ owner: undefined }),
    base({ at: -1 }), base({ at: 1.5 }), base({ at: '123' }),
    base({ at: NOW + 1, updatedAt: NOW + 1 }), base({ updatedAt: NOW + 1 }),
    base({ updatedAt: NOW - 2_000 }), base({ updatedAt: -1 }),
    base({ blocks: 0 }), base({ blocks: 100 }), base({ blocks: 2.5 }), base({ blocks: '1' }),
    base({ attempts: 2 }), base({ attempts: -1 }), base({ attempts: 0.5 }), base({ attempts: '1' }), base({ attempts: true }),
    base({ status: 'done' }), base({ status: 'WAITING' }), base({ status: null }),
  ];
  assert.deepEqual(normalizeReplyTasks(bads, NOW), []);
});

test('normalize TTL 自 at 起 10 分钟，边界时刻过期', () => {
  const fresh = base({ at: NOW - TTL + 1, updatedAt: NOW - TTL + 1 });
  const edge = base({ at: NOW - TTL, updatedAt: NOW - TTL });
  const atNow = base({ at: NOW, updatedAt: NOW });
  assert.equal(normalizeReplyTasks([fresh], NOW).length, 1);
  assert.deepEqual(normalizeReplyTasks([edge], NOW), []);
  assert.equal(normalizeReplyTasks([atNow], NOW).length, 1);
});

test('normalize 按 targetSeq 去重且终态优先', () => {
  for (const status of terminals) {
    const term = base({ targetSeq: 7, updateSeq: 20, status, updatedAt: NOW - 900 });
    const active = base({ targetSeq: 7, updateSeq: 21, status: 'waiting', updatedAt: NOW - 100 });
    for (const pair of [[active, term], [term, active]]) {
      const out = normalizeReplyTasks(pair, NOW);
      assert.equal(out.length, 1);
      assert.equal(out[0].status, status);
      assert.equal(out[0].updateSeq, 20);
    }
  }
  const olderTerm = base({ targetSeq: 8, updateSeq: 20, status: 'failed', updatedAt: NOW - 900 });
  const newerTerm = base({ targetSeq: 8, updateSeq: 21, status: 'confirmed', updatedAt: NOW - 800 });
  assert.equal(normalizeReplyTasks([olderTerm, newerTerm], NOW)[0].status, 'confirmed');
  const w1 = base({ targetSeq: 9, updateSeq: 10, status: 'waiting', updatedAt: NOW - 900 });
  const w2 = base({ targetSeq: 9, updateSeq: 11, status: 'waiting', updatedAt: NOW - 800 });
  assert.equal(normalizeReplyTasks([w1, w2], NOW)[0].updateSeq, 11);
  const sameSeqOld = base({ targetSeq: 9, updateSeq: 11, status: 'waiting', updatedAt: NOW - 900 });
  assert.equal(normalizeReplyTasks([sameSeqOld, w2], NOW)[0].updatedAt, NOW - 800);
});

test('normalize 仅保留最新 32 条', () => {
  const many = Array.from({ length: 40 }, (_, i) => base({
    targetSeq: 1000 + i, updateSeq: 2000 + i, at: NOW - 10_000 + i, updatedAt: NOW - 10_000 + i,
  }));
  const out = normalizeReplyTasks(many, NOW);
  assert.equal(out.length, 32);
  assert.deepEqual(out.map((t) => t.targetSeq), many.slice(8).reverse().map((t) => t.targetSeq));
});

test('blockReply 新目标新增 waiting，返回值与新对象均独立', () => {
  const added = blockReply([], { targetSeq: 10, updateSeq: 11, owner: true }, NOW);
  assert.deepEqual(added, [{
    targetSeq: 10, updateSeq: 11, owner: true, at: NOW, updatedAt: NOW,
    blocks: 1, attempts: 0, status: 'waiting',
  }]);
  const empty = [];
  const out = blockReply(empty, { targetSeq: 1, updateSeq: 2, owner: false }, NOW);
  assert.equal(empty.length, 0);
  assert.notEqual(out, empty);
  assert.equal(out[0].owner, false);
  assert.equal(blockReply(null, { targetSeq: 1, updateSeq: 2, owner: false }, NOW).length, 1);
});

test('blockReply 重复同一 update 不涨 blocks、不改时间', () => {
  const once = blockReply([], { targetSeq: 10, updateSeq: 11, owner: true }, NOW);
  const before = clone(once);
  const twice = blockReply(once, { targetSeq: 10, updateSeq: 11, owner: true }, NOW + 1_000);
  assert.deepEqual(twice, once);
  assert.deepEqual(once, before);
  assert.notEqual(twice, once);
  assert.notEqual(twice[0], once[0]);
});

test('blockReply 同目标新 update 递增 blocks，只更新最近序号与 updatedAt', () => {
  const input = [base({ targetSeq: 10, updateSeq: 11, owner: false, at: NOW - 1_000, updatedAt: NOW - 500, attempts: 1 })];
  const before = clone(input);
  const out = blockReply(input, { targetSeq: 10, updateSeq: 12, owner: true }, NOW);
  assert.deepEqual(out, [{
    targetSeq: 10, updateSeq: 12, owner: false, at: NOW - 1_000, updatedAt: NOW,
    blocks: 2, attempts: 1, status: 'waiting',
  }]);
  assert.deepEqual(input, before);
  assert.notEqual(out, input);
  assert.notEqual(out[0], input[0]);
});

test('blockReply 旧 update 不生效，blocks 封顶 99', () => {
  const cur = [base({ targetSeq: 10, updateSeq: 12, blocks: 3, updatedAt: NOW - 100 })];
  const older = blockReply(cur, { targetSeq: 10, updateSeq: 11, owner: true }, NOW);
  assert.equal(older[0].updateSeq, 12);
  assert.equal(older[0].blocks, 3);
  assert.equal(older[0].updatedAt, NOW - 100);
  const capped = blockReply([base({ targetSeq: 20, updateSeq: 21, blocks: 99, updatedAt: NOW - 100 })],
    { targetSeq: 20, updateSeq: 22, owner: true }, NOW);
  assert.equal(capped[0].blocks, 99);
  assert.equal(capped[0].updateSeq, 22);
  assert.equal(capped[0].updatedAt, NOW);
});

test('blockReply 不复活终态与 sending，也不增加 blocks', () => {
  for (const status of [...terminals, 'sending']) {
    const input = [base({ targetSeq: 10, updateSeq: 11, status, blocks: 4, attempts: 1, at: NOW - 1_000, updatedAt: NOW - 900 })];
    const before = clone(input);
    const out = blockReply(input, { targetSeq: 10, updateSeq: 12, owner: true }, NOW);
    assert.deepEqual(out, before);
    assert.equal(out.length, 1);
    assert.equal(out[0].status, status);
    assert.equal(out[0].updateSeq, 11);
    assert.equal(out[0].blocks, 4);
    assert.equal(out[0].attempts, 1);
    assert.equal(out[0].at, NOW - 1_000);
    assert.deepEqual(input, before);
  }
});

test('blockReply 非法参数不改任务', () => {
  const input = [base({ targetSeq: 10, updateSeq: 11, at: NOW - 1_000, updatedAt: NOW - 500 })];
  const before = clone(input);
  const bads = [
    {}, { targetSeq: 10, updateSeq: 10, owner: true }, { targetSeq: 10, updateSeq: 9, owner: true },
    { targetSeq: 0, updateSeq: 11, owner: true }, { targetSeq: 10, updateSeq: 11, owner: 1 },
    { targetSeq: 10, updateSeq: 11.5, owner: true }, { targetSeq: '10', updateSeq: 11, owner: true },
    null, undefined,
  ];
  for (const params of bads) {
    const out = blockReply(input, params, NOW);
    assert.deepEqual(out, input);
    assert.notEqual(out, input);
    assert.deepEqual(input, before);
  }
});

test('blockReply 丢弃过期任务后按新目标新增，并维持 32 条上限', () => {
  const expired = [base({ targetSeq: 10, updateSeq: 11, at: NOW - TTL, updatedAt: NOW - TTL })];
  const fresh = blockReply(expired, { targetSeq: 10, updateSeq: 12, owner: true }, NOW);
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].at, NOW);
  assert.equal(fresh[0].blocks, 1);
  assert.equal(fresh[0].status, 'waiting');
  const many = Array.from({ length: 32 }, (_, i) => base({
    targetSeq: 100 + i, updateSeq: 200 + i, at: NOW - 50_000 + i, updatedAt: NOW - 50_000 + i,
  }));
  const out = blockReply(many, { targetSeq: 999, updateSeq: 1000, owner: true }, NOW);
  assert.equal(out.length, 32);
  assert.equal(out[0].targetSeq, 999);
  assert.equal(out.some((t) => t.targetSeq === 100), false);
  assert.equal(out.some((t) => t.targetSeq === 131), true);
});

test('合成消息驱动新增（机器人消息可无 seq）', () => {
  const messages = [
    { seq: 501, userId: 'u-1', isSelf: false, isOwner: true, plain: 'ping', text: 'ping', address: 'C2C', recalled: false, inReplyToSeq: null },
    { userId: 'bot-1', isSelf: true, isOwner: false, plain: 'pong', text: 'pong', address: 'C2C', recalled: false, inReplyToSeq: 501 },
    { seq: 502, userId: 'u-1', isSelf: false, isOwner: true, plain: 'again', text: 'again', address: 'C2C', recalled: false, inReplyToSeq: null },
  ];
  assert.equal('seq' in messages[1], false);
  const out = blockReply([], { targetSeq: messages[0].seq, updateSeq: messages[2].seq, owner: messages[0].isOwner }, NOW);
  assert.deepEqual(out, [{
    targetSeq: 501, updateSeq: 502, owner: true, at: NOW, updatedAt: NOW,
    blocks: 1, attempts: 0, status: 'waiting',
  }]);
});

assert.equal(statuses.every((s) => typeof s === 'string'), true);
console.log(`全部通过: ${passed} 项`);
