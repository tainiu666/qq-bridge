import assert from 'node:assert/strict';
import { createStickerRuntime } from '../src/sticker-runtime.js';
import { createSlangRuntime } from '../src/slang-runtime.js';
import { findSticker, findStickerByText, mergeStickerLibrary, normalizeStickerEntry, stickerForScope } from '../src/sticker-lib.js';
import { dedupeSlangCandidates, normalizeSlangContentKey, normalizeSlangEntry, normalizeSlangScope, shouldQueueSlangResearch, upsertSlangEntry, SLANG_STATUS } from '../src/slang-learner.js';

let failures = 0;
let tests = 0;
async function test(name, run) {
  tests++;
  try { await run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

function makeStickerRuntime(opts = {}) {
  const state = { entries: opts.entries ?? [], syncedAt: 0, wsCalls: 0, httpCalls: 0, resolveKeys: [] };
  const deps = {
    cfg: { socialV2: { sticker: { enabled: true, syncTtlMs: 60000, maxListCount: 100 } } },
    log: () => {},
    onebotHttpAction: opts.httpAction ?? (async () => ({ status: 'ok', retcode: 0, data: [] })),
    mergeStickerLibrary,
    saveStickerStoreSafe: async () => {},
    getStickerEntries: () => state.entries,
    setStickerEntries: (entries) => { state.entries = entries; },
    getStickerSyncedAt: () => state.syncedAt,
    setStickerSyncedAt: (at) => { state.syncedAt = at; },
    bot: { request: async (action, params) => {
      state.wsCalls++;
      return opts.wsRequest ? opts.wsRequest(action, params) : { status: 'ok', retcode: 0, data: [] };
    } },
    resolveStickerEntry: (entries, ref, key = '') => {
      state.resolveKeys.push(key);
      const byId = findSticker(entries, ref);
      if (byId) return byId;
      const byText = findStickerByText(entries, ref, key);
      if (byText.entry) return byText.entry;
      throw new Error(`找不到表情 ${ref}`);
    },
    sendAddressOfKey: () => ['group', '200'],
    safeFetchBuffer: async () => ({ buffer: Buffer.from('img') }),
    MAX_MEDIA_BYTES: 1024 * 1024,
    MEDIA_FETCH_ALLOW_PORTS: [80, 443],
    sleep: async () => {},
    randInt: (a) => a,
    markStickerUsed: (entries, id) => ({ entries, entry: entries.find((e) => e.id === id) }),
    stickerForScope,
    mediaBlocked: () => false,
    deliveryError: (d) => new Error('deliver failed: ' + JSON.stringify(d)),
    messageTransport: { postOneBot: async () => ({ status: 'sent', messageId: 'm-1' }) },
  };
  return { runtime: createStickerRuntime(deps), state };
}

function makeSlangRuntime({ entries, items = [], results = [] }) {
  const windows = new Map();
  const logs = [];
  const deps = {
    cfg: { slang: { enabled: true, extractMinMessages: 1, autoResearch: false, inferenceThresholds: [2, 4, 8] } },
    dshReady: true,
    log: (...args) => logs.push(args.join(' ')),
    slangWindows: windows,
    slangEntries: entries,
    slangResearchingIds: new Set(),
    ensureSlangLearnerSession: async () => 'sid-1',
    invalidateSlangLearnerSession: () => {},
    api: { sessions: { prompt: async () => ({ result: { ok: true } }) } },
    waitLearnerTurn: async () => '',
    buildExtractionPrompt: () => 'extract',
    buildResearchPrompt: () => 'research',
    parseExtractionJson: () => items,
    parseResearchJson: () => results,
    saveSlangStore: async () => {},
    queueSlangTask: () => {},
    dedupeSlangCandidates,
    upsertSlangEntry,
    shouldQueueSlangResearch,
    canonicalV2Key: (k) => k,
    normalizeSlangContentKey,
    normalizeSlangScope,
    SLANG_STATUS,
  };
  return { runtime: createSlangRuntime(deps), windows, logs };
}

await test('强刷并发去重：同刻两次 force 同步只打一次网关', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let calls = 0;
  const fixture = { status: 'ok', retcode: 0, data: [{ emoji_id: 's1', resId: 's1', url: 'https://public.invalid/s1', md5: 'AA', desc: 'S1' }] };
  const { runtime } = makeStickerRuntime({ wsRequest: async () => { calls++; await gate; return fixture; } });
  const p1 = runtime.syncStickerLibrary(true);
  const p2 = runtime.syncStickerLibrary(true);
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(calls, 1);
  assert.strictEqual(r1, r2);
  assert.equal(r1.via, 'ws');
  assert.equal(runtime.lastStickerSyncFailure(), null);
});

await test('失败区分：WS/HTTP 原因分别保留，失败后可在途锁已释放', async () => {
  let httpCalls = 0;
  const { runtime, state } = makeStickerRuntime({
    wsRequest: async () => { throw new Error('WS closed'); },
    httpAction: async () => { httpCalls++; throw new Error('ECONNREFUSED'); },
  });
  assert.equal(await runtime.syncStickerLibrary(true), null);
  const f = runtime.lastStickerSyncFailure();
  assert.equal(f.stage, 'http');
  assert.match(f.wsError, /WS closed/);
  assert.match(f.error, /ECONNREFUSED/);
  assert.equal(httpCalls, 1);
  await runtime.syncStickerLibrary(true);
  assert.equal(state.wsCalls, 2, '第二次强刷必须重新发起，不能被失败的在途 Promise 卡住');
});

await test('WS 成功但 data 非数组：标 data 阶段且不清本地库', async () => {
  const entries = [normalizeStickerEntry({ id: 'keep', url: 'https://public.invalid/keep', desc: '保留' })];
  const { runtime, state } = makeStickerRuntime({ entries, wsRequest: async () => ({ status: 'ok', retcode: 0, data: { bad: true } }) });
  assert.equal(await runtime.syncStickerLibrary(true), null);
  assert.equal(runtime.lastStickerSyncFailure().stage, 'data');
  assert.equal(state.entries.length, 1);
  assert.equal(state.entries[0].id, 'keep');
});

await test('备注作用域：别群私有备注不能匹配、不能作为发送 ref', async () => {
  const secret = normalizeStickerEntry({ id: 's1', resId: 's1', url: 'https://public.invalid/s1', desc: '通用', localNote: 'A群暗号', tags: ['A私'], noteScope: 'group:100' });
  const { runtime, state } = makeStickerRuntime({
    entries: [secret],
    wsRequest: async () => ({ status: 'ok', retcode: 0, data: [{ emoji_id: 's1', resId: 's1', url: 'https://public.invalid/s1', desc: '通用' }] }),
  });
  assert.equal(findStickerByText([secret], 'A群暗号', 'group:200').entry, null);
  assert.equal(findStickerByText([secret], 'A群暗号', 'group:100').entry.id, 's1');
  assert.equal(findStickerByText([secret], '通用', 'group:200').entry.id, 's1');
  await assert.rejects(() => runtime.sendStickerV2Now('group:200', 'A群暗号', {}, () => {}), /找不到表情/);
  const sent = await runtime.sendStickerV2Now('group:100', 'A群暗号', {}, () => {});
  assert.equal(sent.messageId, 'm-1');
  assert.equal(state.resolveKeys.at(-1), 'group:100');
});

await test('slang 提取：被拒条目计入跳过，不算更新', async () => {
  const entries = [normalizeSlangEntry({ content: '坏词', status: SLANG_STATUS.REJECTED, source: 'ai', scope: 'group:1', count: 1 })];
  const { runtime, windows, logs } = makeSlangRuntime({ entries, items: [{ content: '坏词', source_id: '1' }] });
  windows.set('group:1', [{ sender: 'u1', text: '坏词' }]);
  await runtime.runSlangExtraction('group:1');
  assert.ok(logs.some((l) => l.includes('新增 0 条，更新 0 条，跳过 1 条')), '日志应使用实际计数：' + logs.join(' | '));
  assert.equal(windows.get('group:1').length, 0);
});

await test('slang 研究：日志与 lastInferenceCount 只统计实际写入', async () => {
  const a = normalizeSlangEntry({ content: '词A', status: SLANG_STATUS.CANDIDATE, source: 'ai', scope: 'group:1', count: 2 });
  const b = normalizeSlangEntry({ content: '词B', status: SLANG_STATUS.CANDIDATE, source: 'ai', scope: 'group:1', count: 2 });
  const c = normalizeSlangEntry({ content: '词C', status: SLANG_STATUS.CANDIDATE, source: 'manual', scope: 'group:1', count: 2, meaning: '人工' });
  const results = [
    { content: '词A', meaning: '义A', confirmed: true },
    { content: '词B', meaning: '义B', confirmed: false },
    { content: '词C', meaning: 'AI覆盖', confirmed: true },
  ];
  const { runtime, logs } = makeSlangRuntime({ entries: [a, b, c], results });
  await runtime.runSlangResearch([a, b, c]);
  assert.ok(logs.some((l) => l.includes('已更新 1/3 条候选解释')), '日志：' + logs.join(' | '));
  assert.equal(a.meaning, '义A');
  assert.equal(a.lastInferenceCount, 2);
  assert.equal(b.meaning, '');
  assert.equal(b.lastInferenceCount, 0);
  assert.equal(c.meaning, '人工');
  assert.equal(c.lastInferenceCount, 0);
});

console.log(`\n${failures ? 'FAILED' : 'ALL PASS'}  tests=${tests} failures=${failures}`);
if (failures) process.exit(1);
