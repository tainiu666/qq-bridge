import assert from 'node:assert/strict';
import { createChatLatency, CHAT_LATENCY_STAGES } from '../src/chat-latency.js';

function withClock(options = {}) {
  const state = { at: 0 };
  const latency = createChatLatency({ ...options, now: () => state.at });
  return { state, latency };
}

// 1. 正常链路：各阶段耗时、总时长、p50/p90/样本量，group 与 private 分开
{
  const clock = { at: 0 };
  const lat = createChatLatency({ now: () => clock.at, ttlMs: 60_000 });
  const send = (key, seq, base, values) => {
    const stages = ['incoming', 'wake', 'dispatched', 'submit', 'confirmed'];
    stages.forEach((stage, i) => { clock.at = base + values[i]; lat.mark(key, seq, stage); });
  };
  send('group:100', 1, 1000, [0, 100, 300, 500, 1000]);
  send('group:100', 2, 3000, [0, 50, 150, 200, 600]);
  send('private:9', 9, 5000, [0, 0, 200, 300, 600]);
  const s = lat.summary();
  assert.deepEqual(s.group.stages.incoming, { p50: 0, p90: 0, samples: 2 });
  assert.deepEqual(s.group.stages.wake, { p50: 50, p90: 100, samples: 2 });
  assert.deepEqual(s.group.stages.dispatched, { p50: 100, p90: 200, samples: 2 });
  assert.deepEqual(s.group.stages.submit, { p50: 50, p90: 200, samples: 2 });
  assert.deepEqual(s.group.stages.confirmed, { p50: 400, p90: 500, samples: 2 });
  assert.deepEqual(s.group.total, { p50: 600, p90: 1000, samples: 2 });
  assert.deepEqual(s.private.stages.wake, { p50: 0, p90: 0, samples: 1 });
  assert.deepEqual(s.private.stages.dispatched, { p50: 200, p90: 200, samples: 1 });
  assert.deepEqual(s.private.stages.submit, { p50: 100, p90: 100, samples: 1 });
  assert.deepEqual(s.private.stages.confirmed, { p50: 300, p90: 300, samples: 1 });
  assert.deepEqual(s.private.total, { p50: 600, p90: 600, samples: 1 });
}

// 2. 缺阶段不捏造：没有上一阶段就没有该阶段耗时，没有 confirmed 就没有总时长
{
  const clock = { at: 0 };
  const lat = createChatLatency({ now: () => clock.at, ttlMs: 60_000 });
  clock.at = 0; lat.mark('group:1', 1, 'incoming');
  clock.at = 10; lat.mark('group:1', 1, 'submit');
  clock.at = 20; lat.mark('group:1', 1, 'confirmed');
  clock.at = 100; lat.mark('group:1', 2, 'incoming');
  clock.at = 110; lat.mark('group:1', 2, 'wake');
  clock.at = 130; lat.mark('group:1', 2, 'confirmed');
  clock.at = 200; lat.mark('group:1', 3, 'wake');
  clock.at = 210; lat.mark('group:1', 3, 'confirmed');
  const s = lat.summary();
  assert.deepEqual(s.group.stages.incoming, { p50: 0, p90: 0, samples: 2 });
  assert.deepEqual(s.group.stages.wake, { p50: 10, p90: 10, samples: 1 });
  assert.deepEqual(s.group.stages.dispatched, { p50: null, p90: null, samples: 0 });
  assert.deepEqual(s.group.stages.submit, { p50: null, p90: null, samples: 0 });
  // seq2 缺 submit，confirmed 无相邻上一阶段，不记 confirmed 耗时
  assert.deepEqual(s.group.stages.confirmed, { p50: 10, p90: 10, samples: 1 });
  assert.deepEqual(s.group.total, { p50: 20, p90: 30, samples: 2 });
  assert.deepEqual(s.private.total, { p50: null, p90: null, samples: 0 });
  assert.equal(s.private.stages.incoming.samples, 0);
}

// 3. 重复与乱序容忍；首个 confirmed 后冻结该条
{
  const clock = { at: 0 };
  const lat = createChatLatency({ now: () => clock.at, ttlMs: 60_000 });
  clock.at = 1300; assert.equal(lat.mark('group:2', 1, 'submit'), true);
  clock.at = 1100; assert.equal(lat.mark('group:2', 1, 'wake'), true);
  clock.at = 1000; assert.equal(lat.mark('group:2', 1, 'incoming'), true);
  clock.at = 1200; assert.equal(lat.mark('group:2', 1, 'dispatched'), true);
  clock.at = 1500; assert.equal(lat.mark('group:2', 1, 'confirmed'), true);
  clock.at = 9999; assert.equal(lat.mark('group:2', 1, 'wake'), false);
  clock.at = 9999; assert.equal(lat.mark('group:2', 1, 'confirmed'), false);
  clock.at = 9999; assert.equal(lat.mark('group:2', 1, 'submit'), false);
  const s = lat.summary();
  assert.deepEqual(s.group.stages.wake, { p50: 100, p90: 100, samples: 1 });
  assert.deepEqual(s.group.stages.dispatched, { p50: 100, p90: 100, samples: 1 });
  assert.deepEqual(s.group.stages.submit, { p50: 100, p90: 100, samples: 1 });
  assert.deepEqual(s.group.stages.confirmed, { p50: 200, p90: 200, samples: 1 });
  assert.deepEqual(s.group.total, { p50: 500, p90: 500, samples: 1 });
  // 负数耗时（乱序时间戳）夹到 0
  clock.at = 100; lat.mark('private:1', 1, 'incoming');
  clock.at = 50; lat.mark('private:1', 1, 'wake');
  clock.at = 80; lat.mark('private:1', 1, 'confirmed');
  const s2 = lat.summary();
  assert.equal(s2.private.stages.wake.p50, 0);
  assert.equal(s2.private.total.p50, 0);
  assert.equal(s2.private.total.p90, 0);
}

// 4. TTL 有界：超时条目从 summary 消失
{
  const clock = { at: 0 };
  const lat = createChatLatency({ now: () => clock.at, ttlMs: 100 });
  clock.at = 0; lat.mark('group:x', 1, 'incoming');
  clock.at = 10; lat.mark('group:x', 1, 'confirmed');
  clock.at = 110; assert.equal(lat.summary().group.total.samples, 1);
  clock.at = 111; assert.equal(lat.summary().group.total.samples, 0);
  clock.at = 111; assert.equal(lat.summary().group.stages.incoming.samples, 0);
  // mark 时也会清理过期条目
  clock.at = 1000; lat.mark('private:x', 1, 'incoming');
  clock.at = 1001; lat.mark('private:x', 1, 'confirmed');
  clock.at = 2000; lat.mark('group:x', 2, 'incoming');
  assert.equal(lat.summary().private.total.samples, 0);
}

// 5. 容量有界：超过 maxEntries 淘汰最旧条目
{
  const clock = { at: 0 };
  const lat = createChatLatency({ now: () => clock.at, ttlMs: 60_000, maxEntries: 2 });
  for (const [i, base] of [[1, 0], [2, 100], [3, 200]]) {
    clock.at = base; lat.mark('group:a', i, 'incoming');
    clock.at = base + 10 * i; lat.mark('group:a', i, 'wake');
    clock.at = base + 20 * i; lat.mark('group:a', i, 'confirmed');
  }
  const s = lat.summary();
  assert.deepEqual(s.group.total, { p50: 40, p90: 60, samples: 2 });
  assert.deepEqual(s.group.stages.wake, { p50: 20, p90: 30, samples: 2 });
}

// 6. summary 只含固定键，不泄漏标识/序号/正文；非法输入忽略
{
  const clock = { at: 0 };
  const lat = createChatLatency({ now: () => clock.at, ttlMs: 60_000 });
  clock.at = 1; lat.mark('group:秘密用户ABC', 'SEQ_SECRET_999', 'incoming');
  clock.at = 2; lat.mark('group:秘密用户ABC', 'SEQ_SECRET_999', 'wake');
  clock.at = 3; lat.mark('group:秘密用户ABC', 'SEQ_SECRET_999', 'confirmed');
  clock.at = 4; lat.mark('private:alice', 0, 'incoming');
  clock.at = 5; lat.mark('private:alice', 0, 'confirmed');
  assert.equal(lat.mark('weird:TOPSECRET', 1, 'incoming'), false);
  assert.equal(lat.mark('group:1', 1, 'bogusSECRET'), false);
  assert.equal(lat.mark(null, 1, 'incoming'), false);
  assert.equal(lat.mark('group:1', {}, 'incoming'), false);
  assert.equal(lat.mark('group:1', '', 'incoming'), false);
  const s = lat.summary();
  assert.equal(s.group.total.samples, 1);
  assert.equal(s.private.total.samples, 1);
  assert.deepEqual(Object.keys(s), ['group', 'private']);
  for (const kind of ['group', 'private']) {
    assert.deepEqual(Object.keys(s[kind]), ['stages', 'total']);
    assert.deepEqual(Object.keys(s[kind].stages), CHAT_LATENCY_STAGES);
    for (const metric of [...Object.values(s[kind].stages), s[kind].total]) {
      assert.deepEqual(Object.keys(metric), ['p50', 'p90', 'samples']);
    }
  }
  const text = JSON.stringify(s);
  for (const secret of ['秘密用户ABC', 'SEQ_SECRET_999', 'alice', 'TOPSECRET', 'bogusSECRET', 'group:', 'private:']) {
    assert.equal(text.includes(secret), false);
  }
}

// 7. 默认 now 可用；十样本 p50/p90 取最近秩
{
  const lat = createChatLatency();
  assert.equal(typeof lat.mark, 'function');
  assert.equal(typeof lat.summary, 'function');
  lat.mark('private:default', 1, 'incoming');
  lat.mark('private:default', 1, 'confirmed');
  assert.equal(lat.summary().private.total.samples, 1);
  const clock = { at: 0 };
  const p = createChatLatency({ now: () => clock.at, ttlMs: 60_000 });
  for (let i = 1; i <= 10; i++) {
    clock.at = i * 1000; p.mark('group:p', i, 'incoming');
    clock.at = i * 1000 + i * 10; p.mark('group:p', i, 'wake');
  }
  const w = p.summary().group.stages.wake;
  assert.deepEqual(w, { p50: 50, p90: 90, samples: 10 });
}

console.log('chat-latency tests: all passed');
