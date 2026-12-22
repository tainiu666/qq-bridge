// 离线验收：captureWakeCheckpoint 纯函数快照（不连 QQ、不读真实配置、不碰定时器）。
import assert from 'node:assert/strict';
import { captureWakeCheckpoint } from '../src/wake-checkpoint.js';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

function stableSnapshot(value) {
  return JSON.stringify(value, (k, v) => {
    if (v instanceof Map) return { __map: Array.from(v.entries()) };
    if (v instanceof Set) return { __set: Array.from(v.values()) };
    return v;
  });
}

function baseState(overrides = {}) {
  return {
    modelSeenSeqs: new Set(),
    lastReadThroughSeq: 0,
    unread: [],
    pendingCatchup: [],
    restartWakes: [],
    pendingWakeTimer: null,
    pendingWakeReason: null,
    pendingWakeTrigger: null,
    pendingWakeDueAt: 0,
    pendingWakeReasons: [],
    rateLimitRetries: new Map(),
    ...overrides
  };
}

check('空状态与非法输入返回空数组', () => {
  assert.deepEqual(captureWakeCheckpoint(null), []);
  assert.deepEqual(captureWakeCheckpoint(undefined), []);
  assert.deepEqual(captureWakeCheckpoint({}), []);
  assert.deepEqual(captureWakeCheckpoint(baseState()), []);
});

check('普通未读不会凭空变成唤醒', () => {
  const st = baseState({ unread: [{ seq: 1 }, { seq: 2 }, { seq: 3 }] });
  assert.deepEqual(captureWakeCheckpoint(st), []);
});

check('汇总四类来源并只输出约定字段', () => {
  const st = baseState({
    modelSeenSeqs: new Set([5]),
    lastReadThroughSeq: 2,
    unread: [
      { seq: 3, text: 'hi' },
      { seq: 4, text: 'recalled', recalled: true },
      { seq: 5, text: 'seen' },
      { seq: 6, text: 'self', isSelf: true },
      { seq: 7, text: 'rejected', rejected: true },
      { seq: 8, text: 'handled', handled: true },
      { seq: 1, text: 'acked' },
      { seq: '9', text: 'bad seq' }
    ],
    pendingCatchup: [
      { seq: 10, text: 'catchup' },
      { seq: 3, text: 'dup' }
    ],
    restartWakes: [
      { reason: 'atMention@seq3', seq: 3, owner: true, due: 1700000005000 },
      { reason: 'anyMessage', seq: 4, owner: false, due: 1700000001000 },
      { reason: 'private', seq: 99, owner: true, due: 1700000001000 },
      { reason: 'keyword:小鲸鱼', seq: 10, owner: false, due: 1700000002000 },
      { reason: 'timeout', seq: 0, owner: false, due: 1700000001000 },
      { reason: 'bootstrap', seq: 0, owner: false, due: 0 },
      { reason: 'atMention', seq: 3, owner: false, due: 0 }
    ],
    pendingWakeTimer: { fake: true },
    pendingWakeReason: 'speaker:小明@seq10',
    pendingWakeTrigger: { seq: 10, owner: true },
    pendingWakeDueAt: 1700000003000,
    pendingWakeReasons: [
      { reason: 'question:xxx', seq: 3, owner: false },
      { reason: 'catchup', seq: 10, owner: false },
      { reason: 'probability', seq: 10, owner: false, due: 123 }
    ],
    rateLimitRetries: new Map([
      ['directed:owner', { reason: 'atMention@seq10', seq: 10, due: 1700000004000, timer: {} }],
      ['ordinary:guest', { reason: 'anyMessage', seq: 3, due: 1700000006000, timer: {} }],
      ['ordinary:owner', { reason: 'timeout', seq: 0, due: 1, timer: {} }]
    ])
  });
  const before = stableSnapshot(st);
  const out = captureWakeCheckpoint(st, 1700000000000);
  assert.equal(stableSnapshot(st), before, '不得修改入参');
  assert.deepEqual(out, [
    { reason: 'atMention', seq: 10, owner: true, due: 1700000004000 },
    { reason: 'atMention', seq: 3, owner: true, due: 1700000005000 }
  ]);
  for (const item of out) {
    assert.deepEqual(Object.keys(item).sort(), ['due', 'owner', 'reason', 'seq']);
    assert.equal(typeof item.reason, 'string');
    assert.equal(typeof item.owner, 'boolean');
    assert.ok(Number.isSafeInteger(item.seq) && item.seq >= 0);
    assert.ok(typeof item.due === 'number' && Number.isFinite(item.due) && item.due >= 0);
  }
});

check('无效时间和非法原因被丢弃', () => {
  const st = baseState({
    unread: [{ seq: 11 }, { seq: 12 }],
    restartWakes: [
      { reason: 'atMention', seq: 11, owner: true, due: Number.NaN },
      { reason: 'anyMessage', seq: 12, owner: false, due: -5 },
      { reason: 'replyCheck', seq: 0, owner: false, due: 1000 },
      { reason: 'admin', seq: 0, owner: false, due: 1000 },
      { reason: 'unknownReason', seq: 11, owner: true, due: 1000 },
      { reason: 42, seq: 11, owner: true, due: 1000 },
      null
    ]
  });
  assert.deepEqual(captureWakeCheckpoint(st), []);
});

check('keyword / speaker 只留类型，@seq 后缀去除', () => {
  const st = baseState({
    unread: [{ seq: 21 }, { seq: 22 }, { seq: 23 }],
    restartWakes: [
      { reason: 'keyword:小鲸鱼@seq21', seq: 21, owner: false, due: 100 },
      { reason: 'speaker:群友A@seq22', seq: 22, owner: false, due: 200 },
      { reason: ' videoClip@seq23 ', seq: 23, owner: false, due: 300 }
    ]
  });
  const out = captureWakeCheckpoint(st);
  assert.deepEqual(out.map((x) => x.reason), ['keyword', 'speaker', 'videoClip']);
});

check('同 seq 去重：定向优先于普通，有效到期优先于无效到期', () => {
  const st = baseState({
    unread: [{ seq: 31 }, { seq: 32 }],
    restartWakes: [
      { reason: 'anyMessage', seq: 31, owner: false, due: 500 },
      { reason: 'atMention', seq: 31, owner: true, due: 800 },
      { reason: 'question', seq: 32, owner: false, due: 0 },
      { reason: 'anyMessage', seq: 32, owner: false, due: 700 }
    ]
  });
  assert.deepEqual(captureWakeCheckpoint(st), [
    { reason: 'anyMessage', seq: 32, owner: false, due: 700 },
    { reason: 'atMention', seq: 31, owner: true, due: 800 }
  ]);
});

check('rateLimitRetries 按 lane 判断 owner', () => {
  const st = baseState({
    unread: [{ seq: 41 }, { seq: 42 }],
    rateLimitRetries: new Map([
      ['directed:owner', { reason: 'atMention', seq: 41, due: 1000 }],
      ['directed:guest', { reason: 'nameMention', seq: 42, due: 2000 }]
    ])
  });
  assert.deepEqual(captureWakeCheckpoint(st), [
    { reason: 'atMention', seq: 41, owner: true, due: 1000 },
    { reason: 'nameMention', seq: 42, owner: false, due: 2000 }
  ]);
});

check('没有实际 pendingWakeTimer 时不采集残留的 pendingWakeReason', () => {
  const st = baseState({
    unread: [{ seq: 51 }],
    pendingWakeTimer: null,
    pendingWakeReason: 'atMention',
    pendingWakeTrigger: { seq: 51, owner: true },
    pendingWakeDueAt: 1000
  });
  assert.deepEqual(captureWakeCheckpoint(st), []);
});

check('最多 20 条', () => {
  const unread = [];
  const restartWakes = [];
  for (let seq = 1; seq <= 25; seq += 1) {
    unread.push({ seq });
    restartWakes.push({ reason: 'atMention', seq, owner: false, due: 1000 + seq });
  }
  const out = captureWakeCheckpoint(baseState({ unread, restartWakes }));
  assert.equal(out.length, 20);
  assert.equal(out[0].seq, 1);
  assert.equal(out[19].seq, 20);
});

check('pendingCatchup 中真实存在且未处理的消息可作为唤醒依据', () => {
  const st = baseState({
    pendingCatchup: [{ seq: 61 }],
    pendingWakeTimer: { fake: true },
    pendingWakeReason: 'private@seq61',
    pendingWakeTrigger: { seq: 61, owner: true },
    pendingWakeDueAt: 9000
  });
  assert.deepEqual(captureWakeCheckpoint(st), [
    { reason: 'private', seq: 61, owner: true, due: 9000 }
  ]);
});

console.log(`\n${passed} tests passed`);
