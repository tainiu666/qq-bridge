import test from 'node:test';
import assert from 'node:assert/strict';
import { formatForwardResponse, collectNestedForwardIds } from '../src/forward.js';
import { registerGroupForwardRoutes } from '../src/console/group-forward.js';

const node = (text, forwardId) => ({
  sender: { nickname: 'N', user_id: 10001 },
  message: [
    ...(text ? [{ type: 'text', data: { text } }] : []),
    ...(forwardId ? [{ type: 'forward', data: { id: forwardId } }] : [])
  ]
});

test('原始节点中的嵌套 id 不受 maxMessages 截断影响', () => {
  const raw = [node('a'), node('b'), node('c'), node('d', 'deep')];
  assert.deepEqual(collectNestedForwardIds({ messages: raw }), ['deep']);
  const fmt = formatForwardResponse({ messages: raw }, { maxMessages: 2 });
  assert.equal(fmt.messages.length, 2);
  assert.deepEqual(fmt.nestedForwardIds, ['deep']);
});

test('嵌套预览第 4 条的转发 id 仍返回且后续可读', async () => {
  const routes = {};
  const on = (method, path, handler) => { routes[`${method} ${path}`] = handler; };
  const seenForwardIds = new Map();
  const outer = Array.from({ length: 50 }, (_, i) => node(`m${i}`));
  outer[0] = node('first', 'inner51');
  outer.push(node('last', 'tail'));
  const inner = [node('a'), node('b'), node('c'), node('d', 'deep4')];
  const bot = {
    raw: async (method, { id }) => {
      if (method !== 'get_forward_msg') throw new Error('bad method');
      if (id === 'outer') return { messages: outer };
      if (id === 'inner51') return { messages: inner };
      if (id === 'deep4') return { messages: [node('deep body')] };
      throw new Error('unexpected forward id ' + id);
    }
  };
  registerGroupForwardRoutes(on, {
    authorizeGroup: () => true, normalizeConvKeyInput: (s) => s, agentTokenOk: () => true,
    modeAllowed: () => true, cfg: {}, v2ToolEnabled: () => true,
    getSocialV2State: () => ({ recentMessages: [{ forwardIds: ['outer'] }], unread: [] }),
    seenForwardIds, bot, formatForwardResponse, log: () => {},
    rememberForwardMedia: () => {}, MAX_MEDIA_COUNT: 5, forwardMediaRefs: new Map(),
    canonicalV2Key: (k) => k, forwardMediaKey: () => null, fetchMediaData: async () => [],
    currentMode: 'reserved2'
  });
  const call = async (id) => {
    let response;
    await routes['GET /api/socialV2/forward-message']({
      req: { headers: { 'x-agent-token': 'test-token' } },
      url: new URL(`http://test/api/socialV2/forward-message?key=group:1&id=${id}`),
      sendJson: (body) => { response = body; }
    });
    return response;
  };
  const first = await call('outer');
  assert.equal(first.ok, true);
  assert.ok(first.nestedForwardIds.includes('inner51'));
  assert.equal(first.messages.length, 50);
  assert.equal(first.nestedPreviews.length, 1);
  assert.ok(seenForwardIds.get('group:1').has('tail'));
  assert.ok(first.nestedPreviews[0].nestedForwardIds.includes('deep4'));
  assert.ok(seenForwardIds.get('group:1').has('inner51'));
  assert.ok(seenForwardIds.get('group:1').has('deep4'));

  const second = await call('deep4');
  assert.equal(second.ok, true);
  assert.match(second.messages[0].text, /deep body/);
});
