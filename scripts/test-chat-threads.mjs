// 离线合成用例：node scripts/test-chat-threads.mjs
import assert from 'node:assert/strict';
import { chatThread } from '../src/chat-threads.js';

const T = Date.now() - 1000;
const EMPTY = { anchorSeq: 0, relatedSeqs: [], switched: false };
const scene = (rows, startTime = T) => rows.map(([seq, userId, plain, extra], i) => ({
  seq, userId: String(userId), sender: 'U' + userId, plain, text: plain,
  time: startTime + i * 1000, ...(extra || {}),
}));
const shapeOk = (r) => {
  assert.deepEqual(Object.keys(r).sort(), ['anchorSeq', 'relatedSeqs', 'switched']);
  assert.equal(typeof r.anchorSeq, 'number');
  assert.equal(typeof r.switched, 'boolean');
  assert.ok(Array.isArray(r.relatedSeqs));
  for (const s of r.relatedSeqs) assert.equal(typeof s, 'number');
};

// 1) 并行话题：以 seq 发言人为核心，不串到别人的话题；同人省略追问被接上。
{
  const recent = scene([
    [1, 'a', '帮我画一只猫'],
    [2, 'b', '今晚吃什么'],
    [3, 'a', '要橘色的'],
    [4, 'b', '火锅吧'],
    [5, 'b', '要辣的', { replyToSeq: 2 }],
    [6, 'a', '那换成狗'],
    [7, 'c', '我也画一只狗'],
  ]);
  const r = chatThread(recent, 3);
  shapeOk(r);
  assert.equal(r.anchorSeq, 3);
  assert.deepEqual(r.relatedSeqs, [1, 3, 6]);
  assert.equal(r.switched, false);
  const r6 = chatThread(recent, 6);
  assert.deepEqual(r6.relatedSeqs, [1, 3, 6]);
  const rb = chatThread(recent, 4);
  assert.deepEqual(rb.relatedSeqs, [2, 4, 5]);
  assert.equal(rb.switched, false);
  // 反例：同词但无关的旁人发言不并入
  assert.ok(!r.relatedSeqs.includes(7));
  assert.ok(!r.relatedSeqs.includes(2));
  assert.ok(!rb.relatedSeqs.includes(1));
}

// 2) 引用链跨发言人；旁人的无关消息不因相邻被拉进来。
{
  const recent = scene([
    [1, 'a', '这个模型怎么部署'],
    [2, 'b', '用docker就行'],
    [3, 'a', '具体命令呢', { replyToSeq: 2 }],
    [4, 'c', '无关的闲聊'],
  ]);
  const r = chatThread(recent, 3);
  assert.deepEqual(r.relatedSeqs, [1, 2, 3]);
  assert.equal(r.switched, false);
  assert.ok(!r.relatedSeqs.includes(4));
}

// 3) 同人指代追问；时间间隔过大则截断。
{
  const recent = scene([
    [1, 'a', '帮我看看这张图为什么报错'],
    [2, 'a', '它是不是配置写错了'],
    [3, 'a', '改大一点'],
  ]);
  const r = chatThread(recent, 2);
  assert.deepEqual(r.relatedSeqs, [1, 2, 3]);
  assert.equal(r.switched, false);
  const T0 = T - 3 * 3600 * 1000;
  const spaced = [
    { seq: 1, userId: 'a', plain: '帮我画一只猫', time: T0 },
    { seq: 2, userId: 'a', plain: '要橘色的', time: T0 + 31 * 60 * 1000 },
  ];
  const rg = chatThread(spaced, 2, { now: T0 + 32 * 60 * 1000 });
  assert.deepEqual(rg.relatedSeqs, [2]);
}

// 4) 话题切换截断：前后都截在换题处，并置 switched。
{
  const recent = scene([
    [1, 'a', '帮我画一只猫'],
    [2, 'a', '再画一只狗'],
    [3, 'a', '换个话题，聊聊今晚吃什么'],
    [4, 'a', '吃火锅吧'],
  ]);
  const old = chatThread(recent, 1);
  assert.deepEqual(old.relatedSeqs, [1, 2]);
  assert.equal(old.switched, true);
  const fresh = chatThread(recent, 4);
  assert.deepEqual(fresh.relatedSeqs, [3, 4]);
  assert.equal(fresh.switched, true);
}

// 5) 排除撤回/拒绝：不进入链，也不能通过引用被拉回；撤回目标返回空。
{
  const recent = scene([
    [1, 'a', '帮我画一只猫'],
    [2, 'a', '要红色的', { recalled: true }],
    [3, 'a', '改成蓝色', { replyToSeq: 1 }],
    [4, 'a', '不用回我', { address: 'declined' }],
    [5, 'b', '什么蓝色', { replyToSeq: 2 }],
  ]);
  const r = chatThread(recent, 3);
  assert.deepEqual(r.relatedSeqs, [1, 3]);
  assert.equal(r.switched, false);
  assert.ok(!r.relatedSeqs.includes(2));
  assert.ok(!r.relatedSeqs.includes(4));
  assert.deepEqual(chatThread(recent, 2), EMPTY);
  assert.deepEqual(chatThread(recent, 4), EMPTY);
  const r5 = chatThread(recent, 5);
  assert.deepEqual(r5.relatedSeqs, [5]);
  assert.ok(!r5.relatedSeqs.includes(2));
}

// 6) 限近期范围：过旧消息不参与；非法输入与越界 seq 返回空结果。
{
  const now = T + 10_000;
  const recent = [
    { seq: 1, userId: 'a', plain: '帮我画一只猫', time: now - 3 * 3600 * 1000 },
    { seq: 2, userId: 'a', plain: '要橘色的', time: now - 1000 },
  ];
  const r = chatThread(recent, 2, { now });
  assert.deepEqual(r.relatedSeqs, [2]);
  assert.equal(r.anchorSeq, 2);
  assert.deepEqual(chatThread(recent, 99, { now }), EMPTY);
  assert.deepEqual(chatThread([], 1), EMPTY);
  assert.deepEqual(chatThread(null, 1), EMPTY);
  assert.deepEqual(chatThread(recent, '2', { now }), EMPTY);
  assert.deepEqual(chatThread(recent, 2.5, { now }), EMPTY);
}

console.log('chat-threads: all tests passed');
