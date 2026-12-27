import assert from 'node:assert/strict';
import { planWakeRecovery } from '../src/wake-recovery.js';

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
let passed = 0;

function test(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

function msg(seq, extra = {}) {
  return { seq, isSelf: false, isOwner: false, time: NOW - 1000, text: `m${seq}`, plain: `m${seq}`, ...extra };
}

function wake(reason, seq, { owner = false, due = NOW - 1 } = {}) {
  return { reason, seq, owner, due };
}

function state(parts = {}) {
  return {
    unread: [],
    pendingCatchup: [],
    recentMessages: [],
    restartWakes: [],
    ...parts
  };
}

test('到期项里定向优先，即使普通项 seq 更大、due 更晚', () => {
  const st = state({
    unread: [msg(1), msg(2), msg(3)],
    restartWakes: [
      wake('anyMessage', 3, { due: NOW - 10 }),
      wake('nameMention', 1, { due: NOW - 5 }),
      wake('bootstrap', 2, { due: NOW - 1 })
    ]
  });
  const out = planWakeRecovery(st, NOW);
  assert.equal(out.next.reason, 'nameMention');
  assert.equal(out.next.seq, 1);
  assert.deepEqual(out.keep.map((w) => w.seq), [3, 1, 2]);
});

test('定向项之间选最新 seq，普通项之间也选最新 seq', () => {
  const st = state({
    unread: [msg(11), msg(12), msg(13), msg(14)],
    restartWakes: [
      wake('atMention', 11, { due: NOW - 10 }),
      wake('private', 12, { due: NOW - 20 }),
      wake('anyMessage', 14, { due: NOW - 30 }),
      wake('question', 13, { due: NOW - 40 })
    ]
  });
  assert.equal(planWakeRecovery(st, NOW).next.seq, 12);
  const plain = planWakeRecovery(state({
    unread: [msg(21), msg(22)],
    restartWakes: [
      wake('anyMessage', 21, { due: NOW - 10 }),
      wake('question', 22, { due: NOW - 20 })
    ]
  }), NOW);
  assert.equal(plain.next.seq, 22);
});

test('未到期不提前，keep 含 next 与等待项，其他有效项保留到实际交付', () => {
  const st = state({
    unread: [msg(31), msg(32), msg(33)],
    restartWakes: [
      wake('anyMessage', 31, { due: NOW + 1000 }),
      wake('atMention', 32, { due: NOW }),
      wake('nameMention', 33, { due: NOW + 2000 }),
      wake('poke', 31, { due: NOW - 1 })
    ]
  });
  const out = planWakeRecovery(st, NOW);
  assert.equal(out.next.seq, 32);
  assert.deepEqual(out.keep.map((w) => w.seq), [31, 32, 33]);
  assert.equal(out.keep.includes(out.next), true);
});

test('没有到期项时 next 为 null，future 有效项留在 keep', () => {
  const st = state({
    unread: [msg(41)],
    restartWakes: [wake('anyMessage', 41, { due: NOW + 1 })]
  });
  const out = planWakeRecovery(st, NOW);
  assert.equal(out.next, null);
  assert.deepEqual(out.keep.map((w) => w.seq), [41]);
});

test('按 seq 精确去重，定向原因覆盖泛化原因', () => {
  const st = state({
    unread: [msg(51)],
    restartWakes: [
      wake('anyMessage', 51, { due: NOW - 1 }),
      wake('atMention', 51, { owner: true, due: NOW - 100 })
    ]
  });
  const out = planWakeRecovery(st, NOW);
  assert.equal(out.keep.length, 1);
  assert.equal(out.next.reason, 'atMention');
});

test('过期按真实消息时间算：超过 1 小时丢弃，恰好 1 小时保留', () => {
  const expired = state({
    unread: [msg(61, { time: NOW - HOUR - 1 })],
    restartWakes: [wake('anyMessage', 61)]
  });
  assert.deepEqual(planWakeRecovery(expired, NOW), { keep: [], next: null });
  const boundary = state({
    unread: [msg(62, { time: NOW - HOUR })],
    restartWakes: [wake('anyMessage', 62)]
  });
  assert.equal(planWakeRecovery(boundary, NOW).next.seq, 62);
});

test('真实消息 isOwner 核身份，队列 owner=true 不能提权', () => {
  const spoof = planWakeRecovery(state({
    unread: [msg(71, { isOwner: false })],
    restartWakes: [wake('atMention', 71, { owner: true })]
  }), NOW);
  assert.equal(spoof.next.owner, false);
  assert.equal(spoof.keep[0].owner, false);
  const realOwner = planWakeRecovery(state({
    unread: [msg(72, { isOwner: true })],
    restartWakes: [wake('atMention', 72, { owner: false })]
  }), NOW);
  assert.equal(realOwner.next.owner, true);
});

test('unread 与 pendingCatchup 任一处有消息都算存在，只在 recent 不算', () => {
  const pending = planWakeRecovery(state({
    pendingCatchup: [msg(81)],
    restartWakes: [wake('anyMessage', 81)]
  }), NOW);
  assert.equal(pending.next.seq, 81);
  const onlyRecent = planWakeRecovery(state({
    recentMessages: [msg(82)],
    restartWakes: [wake('anyMessage', 82)]
  }), NOW);
  assert.deepEqual(onlyRecent, { keep: [], next: null });
});

test('过滤不存在、撤回、拒绝、已读、modelSeenSeqs、已答、已投递、自己', () => {
  const cases = [
    ['missing', state({ restartWakes: [wake('anyMessage', 101)] })],
    ['recalled', state({ unread: [msg(102, { recalled: true })], restartWakes: [wake('anyMessage', 102)] })],
    ['rejected', state({ unread: [msg(103, { rejected: true })], restartWakes: [wake('anyMessage', 103)] })],
    ['declined', state({ unread: [msg(104, { address: 'declined' })], restartWakes: [wake('anyMessage', 104)] })],
    ['readThrough', state({ unread: [msg(201)], lastReadThroughSeq: 201, restartWakes: [wake('anyMessage', 201)] })],
    ['delivered', state({ unread: [msg(301)], maxDeliveredSeq: 301, restartWakes: [wake('anyMessage', 301)] })],
    ['seenSet', state({ unread: [msg(401)], modelSeenSeqs: new Set([401]), restartWakes: [wake('anyMessage', 401)] })],
    ['seenArray', state({ unread: [msg(402)], modelSeenSeqs: [402], restartWakes: [wake('anyMessage', 402)] })],
    ['answered', state({ unread: [msg(501)], recentMessages: [msg(999, { isSelf: true, inReplyToSeq: 501 })], restartWakes: [wake('anyMessage', 501)] })],
    ['self', state({ unread: [msg(601, { isSelf: true })], restartWakes: [wake('anyMessage', 601)] })]
  ];
  for (const [name, st] of cases) {
    assert.deepEqual(planWakeRecovery(st, NOW), { keep: [], next: null }, name);
  }
});

test('非法字段全部丢弃', () => {
  const bad = [
    null,
    'bad',
    [],
    { reason: 'unknown', seq: 701, owner: false, due: NOW - 1 },
    { reason: 'atMention@seq702', seq: 702, owner: false, due: NOW - 1 },
    { reason: 'keyword:foo', seq: 703, owner: false, due: NOW - 1 },
    { reason: 'anyMessage', seq: 0, owner: false, due: NOW - 1 },
    { reason: 'anyMessage', seq: -1, owner: false, due: NOW - 1 },
    { reason: 'anyMessage', seq: 1.5, owner: false, due: NOW - 1 },
    { reason: 'anyMessage', seq: Number.MAX_SAFE_INTEGER + 1, owner: false, due: NOW - 1 },
    { reason: 'anyMessage', seq: '704', owner: false, due: NOW - 1 },
    { reason: 'anyMessage', seq: 705, owner: 1, due: NOW - 1 },
    { reason: 'anyMessage', seq: 706, owner: 'true', due: NOW - 1 },
    { reason: 'anyMessage', seq: 707, owner: false, due: 'now' },
    { reason: 'anyMessage', seq: 708, owner: false, due: Number.NaN },
    { reason: 'anyMessage', seq: 709, owner: false, due: Number.POSITIVE_INFINITY },
    { reason: 'anyMessage', seq: 710, owner: false, due: -1 }
  ];
  const unread = [];
  for (let seq = 701; seq <= 710; seq += 1) unread.push(msg(seq));
  assert.deepEqual(planWakeRecovery(state({ unread, restartWakes: bad }), NOW), { keep: [], next: null });
});

test('消息缺少合法 time 时丢弃', () => {
  for (const time of [undefined, null, Number.NaN, 'soon']) {
    const st = state({ unread: [msg(801, { time })], restartWakes: [wake('anyMessage', 801)] });
    assert.deepEqual(planWakeRecovery(st, NOW), { keep: [], next: null }, String(time));
  }
});

test('纯函数无副作用，输出事件是新对象且不修改输入', () => {
  const unread = [msg(901, { isOwner: true }), msg(902)];
  const pendingCatchup = [msg(903)];
  const restartWakes = [
    wake('anyMessage', 902, { owner: true, due: NOW - 1 }),
    wake('atMention', 901, { owner: false, due: NOW + 5000 }),
    wake('private', 903, { owner: true, due: NOW + 1000 })
  ];
  const recentMessages = [msg(999, { isSelf: true, inReplyToSeq: 0 })];
  const st = state({ unread, pendingCatchup, recentMessages, restartWakes, modelSeenSeqs: new Set(), maxDeliveredSeq: 0, lastReadThroughSeq: 0 });
  const before = JSON.stringify({
    unread, pendingCatchup, recentMessages, restartWakes,
    modelSeenSeqs: [...st.modelSeenSeqs], maxDeliveredSeq: st.maxDeliveredSeq, lastReadThroughSeq: st.lastReadThroughSeq
  });
  const out = planWakeRecovery(st, NOW);
  const after = JSON.stringify({
    unread, pendingCatchup, recentMessages, restartWakes,
    modelSeenSeqs: [...st.modelSeenSeqs], maxDeliveredSeq: st.maxDeliveredSeq, lastReadThroughSeq: st.lastReadThroughSeq
  });
  assert.equal(after, before);
  assert.equal(out.next.seq, 902);
  assert.equal(out.next.owner, false);
  assert.equal(out.next, out.keep.find((w) => w.seq === 902));
  assert.notEqual(out.next, restartWakes[0]);
  out.next.owner = true;
  assert.equal(restartWakes[0].owner, true);
  assert.equal(JSON.stringify(restartWakes[0]).includes('"seq":902,"owner":true,"due":'), true);
});

test('空状态或非法 now 也能安全返回', () => {
  assert.deepEqual(planWakeRecovery(undefined, NOW), { keep: [], next: null });
  assert.deepEqual(planWakeRecovery({ restartWakes: null }, NOW), { keep: [], next: null });
  const out = planWakeRecovery(state({ unread: [msg(1001, { time: Date.now() })], restartWakes: [wake('anyMessage', 1001, { due: 1 })] }), Number.NaN);
  assert.equal(out.next.seq, 1001);
});

console.log(`wake-recovery tests passed: ${passed}`);
