import assert from 'node:assert/strict';
import { pickReplyReview } from '../src/context-picker.js';

const NOW = 1_800_000_000_000;
const TTL_MS = 10 * 60 * 1000;

function msg(seq, isOwner, extra = {}) {
  return { seq, userId: isOwner ? 'owner' : 'member', isSelf: false, isOwner,
    plain: '合成消息', text: '合成消息', address: 'direct', recalled: false,
    inReplyToSeq: null, ...extra };
}

const BOT = { userId: 'bot', isSelf: true, isOwner: false, plain: '', text: '',
  address: 'discussion', recalled: false, inReplyToSeq: 11 };

function task(extra = {}) {
  return { targetSeq: 11, updateSeq: 12, owner: true, at: NOW - 1000,
    updatedAt: NOW - 500, blocks: 1, attempts: 0, status: 'waiting',
    due: NOW - 1, ...extra };
}

function makeState(overrides = {}) {
  return {
    recentMessages: [msg(11, true), msg(12, false), msg(13, true, { recalled: true }), BOT],
    replyTasks: [],
    ...overrides
  };
}

// 1. 正常路径：按最早 at 选择，并返回原对象。
{
  const later = task({ targetSeq: 12, updateSeq: 20, owner: false, at: NOW - 1000, due: NOW });
  const earliest = task({ targetSeq: 11, updateSeq: 21, at: NOW - 5000, due: NOW - 1 });
  const st = makeState({ replyTasks: [later, earliest] });
  assert.strictEqual(pickReplyReview(st, NOW), earliest);
}

// 2. 同一 at 按较小 targetSeq；完全并列时保持输入顺序（稳定排序）。
{
  const ownerTarget = task({ targetSeq: 11, updateSeq: 30, at: NOW - 2000 });
  const memberTarget = task({ targetSeq: 12, updateSeq: 30, owner: false, at: NOW - 2000 });
  const st = makeState({ replyTasks: [memberTarget, ownerTarget] });
  assert.strictEqual(pickReplyReview(st, NOW), ownerTarget);

  const first = task({ targetSeq: 11, updateSeq: 12, at: NOW - 1000, due: NOW });
  const second = task({ targetSeq: 11, updateSeq: 13, at: NOW - 1000, due: NOW, blocks: 2 });
  const tied = makeState({ replyTasks: [first, second] });
  assert.strictEqual(pickReplyReview(tied, NOW), first);
}

// 3. due 与 TTL 的边界。
{
  assert.ok(pickReplyReview(makeState({ replyTasks: [task({ due: NOW })] }), NOW));
  assert.equal(pickReplyReview(makeState({ replyTasks: [task({ due: NOW + 1 })] }), NOW), null);
  assert.equal(pickReplyReview(makeState({ replyTasks: [task({ at: NOW - TTL_MS, due: NOW })] }), NOW), null);
  assert.ok(pickReplyReview(makeState({ replyTasks: [task({ at: NOW - TTL_MS + 1, due: NOW })] }), NOW));
  assert.ok(pickReplyReview(makeState({ replyTasks: [task({ blocks: 99 })] }), NOW));
}

// 4. 只接受 waiting + attempts === 0。
{
  assert.equal(pickReplyReview(makeState({ replyTasks: [task({ attempts: 1 })] }), NOW), null);
  for (const status of ['sending', 'confirmed', 'unknown', 'failed', 'cancelled', 'abandoned']) {
    const st = makeState({ replyTasks: [task({ status })] });
    assert.equal(pickReplyReview(st, NOW), null, status);
  }
}

// 5. 六类进行中的调度状态都让路；空集合不算进行中。
{
  const blocked = [
    ['pendingWakeTimer', { pendingWakeTimer: {} }],
    ['dispatchingWakes', { dispatchingWakes: new Set(['lane']) }],
    ['pendingWakeReasons', { pendingWakeReasons: [{ reason: 'reply' }] }],
    ['rateLimitRetries', { rateLimitRetries: new Map([['lane', {}]]) }],
    ['restartWakes', { restartWakes: [{ seq: 11 }] }],
    ['catchupNeeded', { catchupNeeded: true }],
    ['rateLimitRetries 普通对象', { rateLimitRetries: { lane: true } }]
  ];
  for (const [name, gate] of blocked) {
    const st = makeState({ ...gate, replyTasks: [task()] });
    assert.equal(pickReplyReview(st, NOW), null, name);
  }
  const clear = makeState({
    pendingWakeTimer: null, dispatchingWakes: new Set(), pendingWakeReasons: [],
    rateLimitRetries: new Map(), restartWakes: [], catchupNeeded: false,
    replyTasks: [task()]
  });
  assert.ok(pickReplyReview(clear, NOW));
}

// 6. 目标不存在、已撤回或 isOwner 不一致都拒绝；object 形状只读匹配。
{
  assert.equal(pickReplyReview(makeState({ replyTasks: [task({ targetSeq: 99, updateSeq: 100 })] }), NOW), null);
  assert.equal(pickReplyReview(makeState({ replyTasks: [task({ targetSeq: 13, updateSeq: 14 })] }), NOW), null);
  assert.equal(pickReplyReview(makeState({ replyTasks: [task({ targetSeq: 12, updateSeq: 13, owner: true })] }), NOW), null);
  assert.ok(pickReplyReview(makeState({ replyTasks: [task({ targetSeq: 12, updateSeq: 13, owner: false })] }), NOW));
  const noOwnerFlag = msg(14, undefined);
  const st = makeState({ recentMessages: [noOwnerFlag], replyTasks: [task({ targetSeq: 14, updateSeq: 15, owner: false })] });
  assert.equal(pickReplyReview(st, NOW), null);
  const fallback = makeState({ recentMessages: undefined, messages: [BOT, msg(11, true)], replyTasks: [task()] });
  assert.ok(pickReplyReview(fallback, NOW));
}

// 7. 任务字段约束：任一项不合法都不能成为候选。
{
  const invalid = [
    ['targetSeq 非正', { targetSeq: 0 }],
    ['updateSeq 不大于 targetSeq', { updateSeq: 11 }],
    ['updateSeq 非安全整数', { updateSeq: Number.MAX_SAFE_INTEGER + 1 }],
    ['owner 非布尔', { owner: 'true' }],
    ['at 非毫秒整数', { at: NOW - 1000.5 }],
    ['updatedAt 负数', { updatedAt: -1 }],
    ['blocks 过小', { blocks: 0 }],
    ['blocks 过大', { blocks: 100 }],
    ['attempts 越界', { attempts: 2 }],
    ['status 越界', { status: 'done' }],
    ['due 缺失', { due: undefined }],
    ['due 非数字', { due: String(NOW) }],
    ['due NaN', { due: Number.NaN }]
  ];
  for (const [name, extra] of invalid) {
    const st = makeState({ replyTasks: [task(extra)] });
    assert.equal(pickReplyReview(st, NOW), null, name);
  }
}

// 8. 非法入参、默认 now 与不修改状态。
{
  assert.equal(pickReplyReview(null, NOW), null);
  assert.equal(pickReplyReview({}, NOW), null);
  assert.equal(pickReplyReview({ replyTasks: 'bad' }, NOW), null);
  assert.equal(pickReplyReview(makeState({ replyTasks: [task()] }), Number.NaN), null);
  const realNow = Date.now();
  const liveTask = task({ at: realNow - 1000, updatedAt: realNow - 500, due: realNow - 1 });
  assert.strictEqual(pickReplyReview(makeState({ replyTasks: [liveTask] })), liveTask);
  const candidate = task();
  const st = makeState({ replyTasks: [candidate] });
  const before = structuredClone(st);
  assert.strictEqual(pickReplyReview(st, NOW), candidate);
  assert.deepStrictEqual(st, before);
}

console.log('context-picker: synthetic normal and boundary tests passed');
