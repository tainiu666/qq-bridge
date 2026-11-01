// 合并转发自动展开的端到端自检（走真实 bridge.js，fixture 网关）：
// 1. 入站预取后 forwardHintsForWake 能拿到正文 + 图片
// 2. 未预取的 id 会在唤醒时现拉
// 3. 拉取失败不抛、不影响唤醒
// 4. 没有转发时返回空
import test from 'node:test';
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const node = (name, text, images = []) => ({
  sender: { nickname: name, user_id: 1000 + name.length },
  time: 1700000000,
  message: [
    ...(text ? [{ type: 'text', data: { text } }] : []),
    ...images.map((url) => ({ type: 'image', data: { url } }))
  ]
});

const fixtures = {
  forward: {
    fidA: [
      node('张三', '今晚打本吗', ['https://public.invalid/a1.jpg', 'https://public.invalid/a2.jpg']),
      node('李四', '来', ['https://public.invalid/a3.jpg', 'https://public.invalid/a4.jpg'])
    ],
    fidB: [node('王五', '看这个攻略')]
  }
};

const waitFor = async (fn, { tries = 60, delay = 20 } = {}) => {
  for (let i = 0; i < tries; i += 1) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, delay));
  }
  return false;
};

test('预取后唤醒能直接读到正文与图片', async () => {
  const bridge = await bridgeHarness({ fixtures });
  try {
    bridge.prefetchForward(['fidA']);
    const ready = await waitFor(() => bridge.forwardHints.get('fidA') && !bridge.forwardHints.get('fidA').pending);
    assert.ok(ready, '预取应完成');
    const { texts, media } = await bridge.forwardHintsForWake({ unread: [{ forwardIds: ['fidA'] }], recentMessages: [] });
    assert.equal(texts.length, 1);
    assert.match(texts[0], /群友转发的聊天记录/);
    assert.match(texts[0], /张三：今晚打本吗/);
    assert.match(texts[0], /李四：来/);
    // 默认 forwardMaxImages=3：四张图只附三张
    assert.equal(media.length, 3);
    assert.ok(media.every((m) => m.kind === 'image'));
  } finally {
    await bridge.close();
  }
});

test('没预取过的 id 在唤醒时现拉', async () => {
  const bridge = await bridgeHarness({ fixtures });
  try {
    const { texts } = await bridge.forwardHintsForWake({ unread: [], recentMessages: [{ forwardIds: ['fidB'] }] });
    assert.equal(texts.length, 1);
    assert.match(texts[0], /王五：看这个攻略/);
  } finally {
    await bridge.close();
  }
});

test('转发拉不到时不抛异常，唤醒照常', async () => {
  const bridge = await bridgeHarness({ fixtures });
  try {
    const { texts, media } = await bridge.forwardHintsForWake({ unread: [{ forwardIds: ['missing-id'] }], recentMessages: [] });
    // 注意：bridge 跑在 vm 里，数组是另一个 realm 的，deepEqual 会因原型不同而失败，只断言长度。
    assert.equal(texts.length, 0);
    assert.equal(media.length, 0);
  } finally {
    await bridge.close();
  }
});

test('同一条转发只拉一次（第二次命中缓存）', async () => {
  const bridge = await bridgeHarness({ fixtures });
  try {
    await bridge.forwardHintsForWake({ unread: [{ forwardIds: ['fidB'] }], recentMessages: [] });
    await bridge.forwardHintsForWake({ unread: [{ forwardIds: ['fidB'] }], recentMessages: [] });
    const calls = (bridge.calls.raw ?? []).filter((c) => c.action === 'get_forward_msg');
    assert.equal(calls.length, 1);
  } finally {
    await bridge.close();
  }
});

test('没有转发时返回空', async () => {
  const bridge = await bridgeHarness({ fixtures });
  try {
    const { texts, media } = await bridge.forwardHintsForWake({ unread: [{ text: '普通消息' }], recentMessages: [] });
    assert.equal(texts.length, 0);
    assert.equal(media.length, 0);
  } finally {
    await bridge.close();
  }
});
