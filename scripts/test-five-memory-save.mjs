// 离线回归：记忆写入口落盘失败时必须区分「内存已生效」与「已持久化」；
// group-state.saveSocialV2State 必须返回明确布尔值。纯合成数据。
import assert from 'node:assert/strict';
import { registerMemoryRoutes } from '../src/console/memory.js';
import * as groupMemoryPolicy from '../src/group-memory.js';
import { createGroupState } from '../src/group-state.js';

function makeRoutes(saveState) {
  const routes = new Map();
  const calls = [];
  const state = {
    memory: {
      owner: { activeTopics: [], pendingThoughts: [], memberImpressions: {} },
      guest: { activeTopics: [], pendingThoughts: [], memberImpressions: {} }
    }
  };
  const deps = {
    agentTokenOk: () => true,
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => true,
    getSocialV2State: () => state,
    peekSocialV2State: () => state,
    memoryScopeFor: () => 'guest',
    appendMemoryV2: (st, category, content, extra, scope) =>
      groupMemoryPolicy.appendMemory(st, category, content, extra, scope),
    saveSocialV2State: () => { calls.push('save'); return saveState.result; },
    formatMemoryV2: (st, scope) =>
      groupMemoryPolicy.formatMemoryBucketText(groupMemoryPolicy.ensureMemoryBucket(st, scope), { now: Date.now() }),
    redactKnownTokensOnly: (v) => String(v ?? ''),
    groupMemoryPolicy,
    memoryBucketSnapshot: (st, scope) => groupMemoryPolicy.memoryBucketSnapshot(st, scope),
    formatMemoryBucketV2: () => '',
    memoryBucketOf: (st, scope) => groupMemoryPolicy.ensureMemoryBucket(st, scope)
  };
  registerMemoryRoutes((method, path, handler) => routes.set(`${method} ${path}`, handler), deps);
  const post = async (path, body) => {
    let sent = null;
    await routes.get(`POST ${path}`)({
      req: { headers: {} },
      url: new URL('http://localhost' + path),
      readBody: async () => body,
      sendJson: (payload, status) => { sent = { payload, status }; }
    });
    return sent;
  };
  return { post, state, calls };
}

const assertSaveFailure = (r, label) => {
  assert.equal(r.status, 500, label + ' 应回 500');
  assert.equal(r.payload.ok, false, label + ' ok 应为 false');
  assert.equal(r.payload.persisted, false, label + ' 应标明 persisted=false');
  assert.equal(r.payload.inMemory, true, label + ' 应标明内存已生效');
  assert.match(r.payload.error, /内存/, label + ' 错误应说明内存已生效');
};

async function testMemoryRoutes() {
  const saveState = { result: true };
  const { post, state, calls } = makeRoutes(saveState);
  const key = 'group:1001';

  // 正常成功路径不回归
  let r = await post('/api/socialV2/memory-append', { key, category: 'activeTopic', content: 'A' });
  assert.equal(r.payload.ok, true);
  assert.equal(r.status, undefined);
  r = await post('/api/socialV2/memory-update', { key, category: 'activeTopic', oldContent: 'A', newContent: 'B' });
  assert.equal(r.payload.ok, true);
  assert.equal(state.memory.guest.activeTopics[0].text, 'B');

  // append 落盘失败：内存已写入但接口必须报错
  saveState.result = false;
  r = await post('/api/socialV2/memory-append', { key, category: 'activeTopic', content: 'C' });
  assertSaveFailure(r, 'append');
  assert.equal(state.memory.guest.activeTopics.length, 2);

  // update 落盘失败：内存已改但接口必须报错
  r = await post('/api/socialV2/memory-update', { key, category: 'activeTopic', oldContent: 'C', newContent: 'D' });
  assertSaveFailure(r, 'update');
  assert.equal(state.memory.guest.activeTopics[1].text, 'D');

  // remove 落盘失败：内存已删但接口必须报错
  r = await post('/api/socialV2/memory-remove', { key, category: 'activeTopic', content: 'D' });
  assertSaveFailure(r, 'remove');
  assert.equal(state.memory.guest.activeTopics.length, 1);

  // clear scope=all 落盘失败：两槽都在内存清空但接口必须报错
  state.memory.owner.activeTopics.push({ text: 'O', lastMentionAt: 1, participants: [], pendingQuestion: '' });
  state.memory.guest.activeTopics.push({ text: 'G', lastMentionAt: 1, participants: [], pendingQuestion: '' });
  r = await post('/api/socialV2/memory-clear', { key, scope: 'all', category: 'activeTopic' });
  assertSaveFailure(r, 'clear-all');
  assert.equal(state.memory.owner.activeTopics.length, 0);
  assert.equal(state.memory.guest.activeTopics.length, 0);

  // 单槽 clear 落盘失败
  state.memory.guest.activeTopics.push({ text: 'H', lastMentionAt: 1, participants: [], pendingQuestion: '' });
  r = await post('/api/socialV2/memory-clear', { key, category: 'activeTopic' });
  assertSaveFailure(r, 'clear-one');
  assert.equal(state.memory.guest.activeTopics.length, 0);

  // 恢复落盘后 ok:true
  saveState.result = true;
  r = await post('/api/socialV2/memory-append', { key, category: 'activeTopic', content: 'resume' });
  assert.equal(r.payload.ok, true);
  assert.equal(r.status, undefined);
  assert.ok(calls.length >= 7);
}

async function testSaveSocialV2StateBoolean() {
  let failWrite = false;
  const writes = [];
  const logs = [];
  const gs = createGroupState({
    cfg: { socialV2: { paused: false } },
    fs: {},
    SOCIAL_V2_FILE: 'virtual-social-v2.json',
    atomicWriteTextSynced: (_f, text) => { if (failWrite) throw new Error('disk full'); writes.push(text); },
    rememberAgentToken: () => {},
    log: (...a) => logs.push(a.join(' ')),
    canonicalV2Key: (k) => (/^group:\d+$/.test(String(k ?? '')) ? String(k) : null),
    baseKeyOfConv: (k) => k,
    configWakeConfigForV2: () => ({ triggers: {} }),
    setupSleepTimerV2: () => {},
    clearTimeout: () => {}
  });
  const st = {
    wakeConfig: { triggers: {} },
    recentMessages: [], unread: [], pendingCatchup: [], catchupNeeded: false,
    lastWakeReason: '', lastAiReplyAt: 0, lastActionAt: 0, agentToken: 'agent', bootstrapSent: false,
    wakeTimes: [], sendTimes: [], stickerCollectTimes: [], lastIncomingAt: 0,
    preSleepWaitSatisfiedAt: 0, preSleepWaitObservedAt: 0, preSleepWaitAccumMs: 0,
    lastUnreadSeq: 0, lastReadThroughSeq: 0, modelSeenSeqs: [], catchupLastAckSeq: 0, catchupStallCount: 0,
    memory: {
      owner: { activeTopics: [], pendingThoughts: [], memberImpressions: {} },
      guest: { activeTopics: [], pendingThoughts: [], memberImpressions: {} }
    }
  };
  gs.socialV2.conversations.set('group:1001', st);

  assert.equal(gs.saveSocialV2State(), true);
  assert.equal(writes.length, 1);
  assert.equal(gs.saveSocialV2State(), true, '内容未变仍应视为已持久化');
  assert.equal(writes.length, 1);

  st.memory.guest.activeTopics.push({ text: 'x', lastMentionAt: 1, participants: [], pendingQuestion: '' });
  failWrite = true;
  assert.equal(gs.saveSocialV2State(), false, '落盘失败必须返回 false');
  assert.equal(logs.length, 1);
  assert.equal(writes.length, 1);

  failWrite = false;
  assert.equal(gs.saveSocialV2State(), true, '失败后不得认领快照，重试应成功');
  assert.equal(writes.length, 2);
}

await testMemoryRoutes();
await testSaveSocialV2StateBoolean();
process.stdout.write('ok: memory save failure regressions passed\n');
