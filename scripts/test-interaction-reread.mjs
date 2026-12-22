import assert from 'node:assert/strict';
import { createGroupDelivery } from '../src/group-delivery.js';

const AUDIENCE = { seq: 10, userId: 'u1' };

function makeState(overrides = {}) {
  const target = { seq: 10, userId: 'u1', plain: '原问题', text: '原问题' };
  const update = { seq: 11, userId: 'u1', plain: '更正一下', text: '更正一下', replyToSeq: 10 };
  return {
    lastReadThroughSeq: 0,
    lastUnreadSeq: 11,
    unread: [target, update],
    recentMessages: [target, update],
    modelSeenSeqs: new Set(),
    ...overrides
  };
}

function makeDelivery(state, options = {}) {
  const enabledTools = new Set(options.tools ?? ['getUnread', 'getRecent']);
  const calls = { send: [], guard: 0 };
  const delivery = createGroupDelivery({
    getMode: () => options.mode ?? 'reserved2',
    getSocialV2State: () => state,
    v2ToolEnabled: name => enabledTools.has(name),
    canonicalV2Key: key => key,
    incomingRef: (key, id) => `${key}:${id}`,
    recalledMessageRefs: new Set(),
    resolveReplyAudienceV2: () => AUDIENCE,
    captureSendGuard: () => () => { calls.guard += 1; },
    messageSendQueue: { enqueue: (_key, fn) => fn() },
    sendAddressOfKey: () => ['group', '123'],
    onebotSend: async (...args) => {
      calls.send.push(args);
      if (options.onSend) return options.onSend(...args);
      return { message_id: 900 + calls.send.length };
    },
    qqNoteRiskReply: () => {},
    log: () => {},
    sleep: async () => {}
  });
  return { ...delivery, calls };
}

function assertGuidance(message) {
  assert.match(message, /整批未发/);
  assert.match(message, /补读/);
  assert.match(message, /改写后再发送一次/);
  assert.match(message, /拒绝、撤回、已答、回执未知/);
  assert.match(message, /禁止补发/);
  assert.match(message, /不要原样重试/);
}

async function main() {
  // 1. groupReplyUpdateV2 单独使用时也返回完整兼容字段和结构化回执。
  {
    const state = makeState();
    const { groupReplyUpdateV2 } = makeDelivery(state);
    const error = groupReplyUpdateV2('group:123', AUDIENCE);
    assert.ok(error instanceof Error);
    assert.equal(error.code, 'qq_context_changed');
    assert.equal(error.updateSeq, 11);
    assert.deepEqual(error.reread, {
      tool: 'qq_get_unread_messages', args: { afterSeq: 10, limit: 30 }, targetSeq: 10, autoReplay: false
    });
    assert.match(error.message, /seq=11/);
  }

  // 2. sendMessagesV2 整批未发送：不发任何一条、回执完整、不自动重放；补读后再改写只发一次。
  {
    const state = makeState();
    const delivery = makeDelivery(state);
    await assert.rejects(
      delivery.sendMessagesV2('group:123', ['原样回复一', '原样回复二'], [0], null, null, AUDIENCE),
      error => {
        assert.equal(error.code, 'qq_context_changed');
        assert.equal(error.updateSeq, 11);
        assert.equal(error.reread.autoReplay, false);
        assert.equal(error.results, undefined); // 未提交，不可按已发批次结算额度。
        assertGuidance(error.message);
        return true;
      }
    );
    assert.equal(delivery.calls.send.length, 0);

    // 模型补读命中更新后，改写并主动发送一次。
    state.modelSeenSeqs.add(11);
    const result = await delivery.sendMessagesV2(
      'group:123', ['改写后的回答'], [0], null, null, AUDIENCE
    );
    assert.equal(result.sent.length, 1);
    assert.equal(result.results[0].status, 'sent');
    assert.equal(delivery.calls.send.length, 1);
    assert.equal(delivery.calls.send[0][2], '改写后的回答');
  }

  // 3. 禁用 getUnread 时回退到 recent 命令，仍给出结构化补读参数。
  {
    const state = makeState();
    const { groupReplyUpdateV2 } = makeDelivery(state, { tools: ['getRecent'] });
    const error = groupReplyUpdateV2('group:123', AUDIENCE);
    assert.equal(error.code, 'qq_context_changed');
    assert.equal(error.reread.tool, 'qq_get_recent_messages');
    assert.deepEqual(error.reread.args, { limit: 30 });
  }

  // 4. 拒绝更新：仍然不自动发；提示明确拒绝时禁止补发。
  {
    const state = makeState();
    state.unread[1].address = 'declined';
    const delivery = makeDelivery(state);
    await assert.rejects(
      delivery.sendMessagesV2('group:123', ['不该发送'], [0], null, null, AUDIENCE),
      error => {
        assert.equal(error.code, 'qq_context_changed');
        assert.match(error.message, /拒绝/);
        assert.match(error.message, /禁止补发/);
        assert.equal(error.reread.autoReplay, false);
        return true;
      }
    );
    assert.equal(delivery.calls.send.length, 0);
  }

  // 5. 原消息已撤回：走原有 qq_target_recalled 接口，不发送。
  {
    const state = makeState();
    state.unread[0].recalled = true;
    const delivery = makeDelivery(state);
    await assert.rejects(
      delivery.sendMessagesV2('group:123', ['撤回后的回复'], [0], null, null, AUDIENCE),
      error => {
        assert.equal(error.code, 'qq_target_recalled');
        assert.match(error.message, /原消息已撤回/);
        return true;
      }
    );
    assert.equal(delivery.calls.send.length, 0);
  }

  // 6. 回执未知：原有失败回执保留，不自动补发。
  {
    const state = makeState({ unread: [], recentMessages: [] });
    const delivery = makeDelivery(state, { onSend: async () => ({ sendStatus: 'unconfirmed' }) });
    await assert.rejects(
      delivery.sendMessagesV2('group:123', ['只发一次'], [0], null, null, AUDIENCE),
      error => {
        assert.equal(error.message, 'QQ 回执未确认');
        assert.deepEqual(error.sent, []);
        assert.deepEqual(error.results, [{ index: 1, status: 'unconfirmed' }]);
        return true;
      }
    );
    assert.equal(delivery.calls.send.length, 1);
  }

  console.log('test-interaction-reread: 6 cases passed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
