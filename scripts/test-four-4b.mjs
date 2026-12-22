// 黑话抽取/研究运行时离线行为回归：仅 node 内置库、冻结源码和模拟 deps；不联网、不发消息。
import assert from 'node:assert/strict';
import { createSlangRuntime } from '../src/slang-runtime.js';

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

function makeDeps(overrides = {}) {
  const calls = {
    log: [], ensure: [], prompt: [], wait: [], invalidate: 0, save: 0,
    upsert: [], shouldQueue: [], dedupe: [], queue: [], buildExtractionPrompt: [],
    buildResearchPrompt: [], canonicalV2Key: [], promptPayloads: []
  };
  const state = {
    cfg: { slang: { enabled: true, extractMinMessages: 2, inferenceThresholds: [2, 4, 8], autoResearch: true } },
    dshReady: true,
    slangWindows: new Map(),
    slangEntries: [],
    slangResearchingIds: new Set(),
    SLANG_STATUS: { CANDIDATE: 'candidate', CONFIRMED: 'confirmed', REJECTED: 'rejected' },
    log: (...args) => { calls.log.push(args); },
    api: {
      sessions: {
        prompt: async (payload) => {
          calls.prompt.push(payload);
          return { result: { ok: true } };
        }
      }
    },
    ensureSlangLearnerSession: async (scope) => { calls.ensure.push(scope); return `sess-${scope}`; },
    waitLearnerTurn: async (sessionId) => { calls.wait.push(sessionId); return 'model-output'; },
    invalidateSlangLearnerSession: () => { calls.invalidate += 1; },
    buildExtractionPrompt: (messages) => { calls.buildExtractionPrompt.push(messages); return 'EXTRACT_PROMPT'; },
    parseExtractionJson: () => [],
    dedupeSlangCandidates: (items, messages, opts) => { calls.dedupe.push({ items, messages, opts }); return items; },
    upsertSlangEntry: (entries, content, meta) => {
      calls.upsert.push({ entries, content, meta });
      let entry = entries.find((e) => e.content === content);
      const previousCount = entry?.count ?? 0;
      const created = !entry;
      if (!entry) {
        entry = { id: `id-${content}`, content, count: 0, status: 'candidate', source: 'ai', scope: meta.scope, evidence: [] };
        entries.push(entry);
      }
      entry.count += 1;
      entry.evidence = [...(entry.evidence ?? []), ...meta.evidence];
      entry.scope = meta.scope;
      return { entry, previousCount, created };
    },
    shouldQueueSlangResearch: (entry, previousCount, thresholds) => {
      calls.shouldQueue.push({ entry, previousCount, thresholds });
      return false;
    },
    normalizeSlangScope: (scope) => scope || 'global',
    normalizeSlangContentKey: (content) => String(content ?? '').trim().toLowerCase(),
    buildResearchPrompt: (targets) => { calls.buildResearchPrompt.push(targets); return 'RESEARCH_PROMPT'; },
    parseResearchJson: () => [],
    canonicalV2Key: (key) => { calls.canonicalV2Key.push(key); return key; },
    saveSlangStore: () => { calls.save += 1; },
    queueSlangTask: (fn) => { calls.queue.push(fn); }
  };
  Object.assign(state, overrides);
  const deps = {};
  for (const key of Object.keys(state)) {
    Object.defineProperty(deps, key, { enumerable: true, get: () => state[key], set: (value) => { state[key] = value; } });
  }
  return { deps, state, calls };
}

function seedWindow(state, key, count = 2) {
  const messages = [];
  for (let i = 0; i < count; i += 1) messages.push({ sender: `u${i}`, text: `msg${i}`, time: i });
  state.slangWindows.set(key, messages);
  return messages;
}

test('createSlangRuntime 导出两个函数', async () => {
  const { deps } = makeDeps();
  const rt = createSlangRuntime(deps);
  assert.equal(typeof rt.runSlangExtraction, 'function');
  assert.equal(typeof rt.runSlangResearch, 'function');
  assert.deepEqual(Object.keys(rt).sort(), ['runSlangExtraction', 'runSlangResearch']);
});

test('抽取守卫：禁用、未就绪、消息不足时不触碰会话与 API，动态状态经 deps 读取', async () => {
  const { deps, state, calls } = makeDeps();
  const rt = createSlangRuntime(deps);
  const key = 'guard-key';
  seedWindow(state, key, 3);

  state.cfg = { slang: { enabled: false, extractMinMessages: 1 } };
  await rt.runSlangExtraction(key);
  assert.equal(calls.ensure.length, 0, '禁用时不应建会话');

  state.cfg = { slang: { enabled: true, extractMinMessages: 1 } };
  state.dshReady = false;
  await rt.runSlangExtraction(key);
  assert.equal(calls.ensure.length, 0, '未就绪时不应建会话');

  state.dshReady = true;
  state.cfg.slang.extractMinMessages = 4;
  await rt.runSlangExtraction(key);
  assert.equal(calls.ensure.length, 0, '消息不足时不应建会话');
  assert.equal(calls.prompt.length, 0);
  assert.equal(calls.save, 0);
  assert.equal(state.slangWindows.get(key).length, 3);
});

test('抽取：学习会话创建失败只记录日志，不发送提示也不推进窗口', async () => {
  const { deps, state, calls } = makeDeps();
  const rt = createSlangRuntime(deps);
  const key = 'ensure-fail';
  seedWindow(state, key, 2);
  state.ensureSlangLearnerSession = async () => { throw new Error('no preset'); };

  await rt.runSlangExtraction(key);
  assert.equal(calls.prompt.length, 0);
  assert.equal(calls.wait.length, 0);
  assert.equal(calls.invalidate, 0);
  assert.equal(calls.save, 0);
  assert.equal(state.slangWindows.get(key).length, 2);
  assert.ok(calls.log.some((args) => String(args[0]).includes('黑话学习会话创建失败')));
});

test('抽取：提示被拒时仅 session/not-found 触发失效，窗口保持不变', async () => {
  {
    const { deps, state, calls } = makeDeps();
    const rt = createSlangRuntime(deps);
    const key = 'reject-nf';
    seedWindow(state, key, 2);
    state.api = {
      sessions: {
        prompt: async (payload) => {
          calls.prompt.push(payload);
          return { result: { ok: false, error: { code: 'session/not-found', message: 'gone' } } };
        }
      }
    };
    await rt.runSlangExtraction(key);
    assert.equal(calls.prompt.length, 1);
    assert.equal(calls.wait.length, 0);
    assert.equal(calls.invalidate, 1);
    assert.equal(calls.save, 0);
    assert.equal(calls.upsert.length, 0);
    assert.equal(state.slangWindows.get(key).length, 2);
    assert.ok(calls.log.some((args) => String(args[0]).includes('黑话提取被拒')));
    assert.ok(calls.log.some((args) => String(args[0]).includes('黑话学习会话已失效')));
  }
  {
    const { deps, state, calls } = makeDeps();
    const rt = createSlangRuntime(deps);
    const key = 'reject-busy';
    seedWindow(state, key, 2);
    state.api = {
      sessions: {
        prompt: async (payload) => {
          calls.prompt.push(payload);
          return { result: { ok: false, error: { code: 'queue/busy', message: 'busy' } } };
        }
      }
    };
    await rt.runSlangExtraction(key);
    assert.equal(calls.prompt.length, 1);
    assert.equal(calls.invalidate, 0);
    assert.equal(calls.save, 0);
    assert.equal(state.slangWindows.get(key).length, 2);
    assert.ok(calls.log.some((args) => String(args[0]).includes('黑话提取被拒')));
    assert.ok(!calls.log.some((args) => String(args[0]).includes('黑话学习会话已失效')));
  }
});

test('抽取成功：写入候选、保留晚到消息、按阈值排队并执行研究回调', async () => {
  const { deps, state, calls } = makeDeps();
  const rt = createSlangRuntime(deps);
  const key = 'group:123';
  const original = [{ sender: 'u1', text: 'old1', time: 1 }, { sender: 'u2', text: 'old2', time: 2 }];
  const late = { sender: 'u3', text: 'late', time: 3 };
  state.slangWindows.set(key, [...original]);
  state.cfg.slang.inferenceThresholds = [3, 6];
  const items = [
    { content: '黑话A', evidence: [{ key, text: 'old1', sender: 'u1', time: 1 }] },
    { content: '黑话B', evidence: [{ key, text: 'old2', sender: 'u2', time: 2 }] },
    { content: '黑话C', evidence: [] }
  ];
  let injected = false;
  state.waitLearnerTurn = async (sessionId) => {
    calls.wait.push(sessionId);
    if (!injected) {
      injected = true;
      state.slangWindows.set(key, [...state.slangWindows.get(key), late]);
    }
    return 'extract-output';
  };
  state.parseExtractionJson = (output) => { calls.parseExtractionOutput = output; return items; };
  state.dedupeSlangCandidates = (rawItems, messages, opts) => {
    calls.dedupe.push({ rawItems, messages, opts });
    return rawItems;
  };
  state.shouldQueueSlangResearch = (entry, previousCount, thresholds) => {
    calls.shouldQueue.push({ entry, previousCount, thresholds });
    return entry.content === '黑话A';
  };
  state.parseResearchJson = () => [];

  await rt.runSlangExtraction(key);
  assert.deepEqual(calls.ensure, [key]);
  assert.equal(calls.buildExtractionPrompt.length, 1);
  assert.deepEqual(calls.buildExtractionPrompt[0], original);
  assert.equal(calls.prompt.length, 1);
  assert.deepEqual(calls.prompt[0], {
    sessionId: `sess-${key}`,
    mode: 'queue',
    content: [{ type: 'text', text: 'EXTRACT_PROMPT' }]
  });
  assert.deepEqual(calls.wait, [`sess-${key}`]);
  assert.equal(calls.parseExtractionOutput, 'extract-output');
  assert.equal(calls.dedupe.length, 1);
  assert.equal(calls.dedupe[0].rawItems, items);
  assert.deepEqual(calls.dedupe[0].messages, original);
  assert.deepEqual(calls.dedupe[0].opts, { key });
  assert.equal(calls.upsert.length, 2);
  assert.equal(calls.upsert[0].content, '黑话A');
  assert.deepEqual(calls.upsert[0].meta, {
    evidence: items[0].evidence,
    countByEvidence: true,
    source: 'ai',
    scope: key
  });
  assert.equal(calls.upsert[1].content, '黑话B');
  assert.equal(state.slangEntries.length, 2);
  assert.equal(state.slangEntries[0].content, '黑话A');
  assert.equal(state.slangEntries[0].count, 1);
  assert.equal(state.slangEntries[0].scope, key);
  assert.equal(state.slangEntries[0].evidence.length, 1);
  assert.deepEqual(calls.canonicalV2Key, [key, key]);
  assert.equal(calls.shouldQueue.length, 2);
  assert.deepEqual(calls.shouldQueue.map((x) => x.entry.content), ['黑话A', '黑话B']);
  assert.ok(calls.shouldQueue.every((x) => x.previousCount === 0 && x.thresholds.length === 2 && x.thresholds[0] === 3 && x.thresholds[1] === 6));
  assert.deepEqual(state.slangWindows.get(key), [late]);
  assert.equal(calls.save, 1);
  assert.equal(calls.queue.length, 1);
  assert.ok(calls.log.some((args) => args[0] === `黑话提取：${key} 新增 2 条，更新 0 条`));

  await calls.queue[0]();
  assert.deepEqual(calls.ensure, [key, key]);
  assert.equal(calls.prompt.length, 2);
  assert.deepEqual(calls.prompt[1], {
    sessionId: `sess-${key}`,
    mode: 'queue',
    content: [{ type: 'text', text: 'RESEARCH_PROMPT' }]
  });
  assert.deepEqual(calls.wait, [`sess-${key}`, `sess-${key}`]);
  assert.equal(calls.buildResearchPrompt.length, 1);
  assert.equal(calls.buildResearchPrompt[0][0], state.slangEntries[0]);
  assert.equal(calls.save, 2);
  assert.equal(state.slangResearchingIds.size, 0);
  assert.deepEqual(state.slangWindows.get(key), [late]);
  assert.ok(calls.log.some((args) => args[0] === '黑话研究：已更新 0/0 条候选解释'));
});

test('抽取：解析无候选时推进窗口但不保存、不排队', async () => {
  const { deps, state, calls } = makeDeps();
  const rt = createSlangRuntime(deps);
  const key = 'no-items';
  const m1 = { sender: 'u1', text: 'a', time: 1 };
  const m2 = { sender: 'u2', text: 'b', time: 2 };
  const late = { sender: 'u3', text: 'late', time: 3 };
  state.slangWindows.set(key, [m1, m2]);
  state.waitLearnerTurn = async (sessionId) => {
    calls.wait.push(sessionId);
    state.slangWindows.set(key, [...state.slangWindows.get(key), late]);
    return 'output';
  };
  state.parseExtractionJson = () => [];
  await rt.runSlangExtraction(key);
  assert.deepEqual(state.slangWindows.get(key), [late]);
  assert.equal(calls.save, 0);
  assert.equal(calls.dedupe.length, 0);
  assert.equal(calls.upsert.length, 0);
  assert.equal(calls.queue.length, 0);
  assert.ok(calls.log.some((args) => args[0] === `黑话提取：${key} 未发现候选`));
});

test('抽取：autoResearch=false 时不排队，非法阈值回退为 [2,4,8]', async () => {
  const { deps, state, calls } = makeDeps();
  const rt = createSlangRuntime(deps);
  const key = 'auto-off';
  seedWindow(state, key, 2);
  state.cfg.slang.autoResearch = false;
  state.cfg.slang.inferenceThresholds = 'bad';
  state.parseExtractionJson = () => [
    { content: '黑话X', evidence: [{ key, text: 'msg0', sender: 'u0', time: 0 }] }
  ];
  state.shouldQueueSlangResearch = (entry, previousCount, thresholds) => {
    calls.shouldQueue.push({ entry, previousCount, thresholds });
    return true;
  };
  await rt.runSlangExtraction(key);
  assert.equal(calls.shouldQueue.length, 1);
  assert.deepEqual(calls.shouldQueue[0].thresholds, [2, 4, 8]);
  assert.equal(calls.queue.length, 0);
  assert.equal(calls.save, 1);
  assert.equal(state.slangEntries.length, 1);
  assert.equal(state.slangEntries[0].content, '黑话X');
  assert.ok(calls.log.some((args) => args[0] === `黑话提取：${key} 新增 1 条，更新 0 条`));
});

test('抽取：blocked 错误推进窗口并保存且不失效会话', async () => {
  const { deps, state, calls } = makeDeps();
  const rt = createSlangRuntime(deps);
  const key = 'blocked';
  const m1 = { sender: 'u1', text: 'a', time: 1 };
  const m2 = { sender: 'u2', text: 'b', time: 2 };
  const late = { sender: 'u3', text: 'late', time: 3 };
  state.slangWindows.set(key, [m1, m2]);
  state.waitLearnerTurn = async (sessionId) => {
    calls.wait.push(sessionId);
    state.slangWindows.set(key, [...state.slangWindows.get(key), late]);
    throw new Error('未正常完成：blocked');
  };
  await rt.runSlangExtraction(key);
  assert.deepEqual(state.slangWindows.get(key), [late]);
  assert.equal(calls.save, 1);
  assert.equal(calls.invalidate, 0);
  assert.equal(calls.upsert.length, 0);
  assert.equal(calls.queue.length, 0);
  assert.equal(calls.prompt.length, 1);
  assert.ok(calls.log.some((args) => args[0] === `黑话提取跳过 (${key}): 本批内容被安全策略拦截，已丢弃该批，会话保留`));
});

test('抽取：会话类错误触发失效，不推进窗口也不保存', async () => {
  const { deps, state, calls } = makeDeps();
  const rt = createSlangRuntime(deps);
  const key = 'session-error';
  seedWindow(state, key, 2);
  state.waitLearnerTurn = async (sessionId) => {
    calls.wait.push(sessionId);
    throw new Error('session not found');
  };
  await rt.runSlangExtraction(key);
  assert.equal(calls.invalidate, 1);
  assert.equal(calls.save, 0);
  assert.equal(calls.upsert.length, 0);
  assert.equal(state.slangWindows.get(key).length, 2);
  assert.ok(calls.log.some((args) => String(args[0]).includes('黑话提取失败')));

  state.api = { sessions: { prompt: async () => { throw new Error('session 404'); } } };
  await rt.runSlangExtraction(key);
  assert.equal(calls.wait.length, 1, 'prompt 抛错时不应进入等待');
  assert.equal(calls.invalidate, 2);
  assert.equal(calls.save, 0);
  assert.equal(state.slangWindows.get(key).length, 2);
});

test('研究守卫：空入参、禁用、未就绪时不建会话也不排队', async () => {
  const { deps, state, calls } = makeDeps();
  const rt = createSlangRuntime(deps);
  const entry = { id: 'a', content: 'A', scope: 's1', status: 'candidate' };
  await rt.runSlangResearch([]);
  await rt.runSlangResearch(null);
  await rt.runSlangResearch(undefined);
  state.cfg = { slang: { enabled: false } };
  await rt.runSlangResearch([entry]);
  state.cfg = { slang: { enabled: true } };
  state.dshReady = false;
  await rt.runSlangResearch([entry]);
  assert.equal(calls.ensure.length, 0);
  assert.equal(calls.prompt.length, 0);
  assert.equal(calls.save, 0);
  assert.equal(state.slangResearchingIds.size, 0);
});

test('研究：多 scope 先分批再逐批递归研究，null 候选被忽略', async () => {
  const { deps, state, calls } = makeDeps();
  const rt = createSlangRuntime(deps);
  const a1 = { id: 'a1', content: 'A1', scope: 'scopeA', status: 'candidate' };
  const b1 = { id: 'b1', content: 'B1', scope: 'scopeB', status: 'candidate' };
  const a2 = { id: 'a2', content: 'A2', scope: 'scopeA', status: 'candidate' };
  state.parseResearchJson = () => [];
  await rt.runSlangResearch([a1, null, b1, a2]);
  assert.deepEqual(calls.ensure, ['scopeA', 'scopeB']);
  assert.equal(calls.prompt.length, 2);
  assert.deepEqual(calls.prompt.map((p) => p.sessionId), ['sess-scopeA', 'sess-scopeB']);
  assert.ok(calls.prompt.every((p) => p.mode === 'queue' && p.content.length === 1 && p.content[0].type === 'text' && p.content[0].text === 'RESEARCH_PROMPT'));
  assert.deepEqual(calls.wait, ['sess-scopeA', 'sess-scopeB']);
  assert.equal(calls.buildResearchPrompt.length, 2);
  assert.deepEqual(calls.buildResearchPrompt[0], [a1, a2]);
  assert.deepEqual(calls.buildResearchPrompt[1], [b1]);
  assert.equal(calls.save, 2);
  assert.equal(state.slangResearchingIds.size, 0);
  assert.ok(calls.log.some((args) => args[0] === '黑话研究：已更新 0/0 条候选解释'));
});

test('研究：跳过已在研究集合中的候选，结束后只清理本轮添加的 id', async () => {
  const { deps, state, calls } = makeDeps();
  const rt = createSlangRuntime(deps);
  const a = { id: 'a', content: 'A', scope: 'scopeS', status: 'candidate' };
  const b = { id: 'b', content: 'B', scope: 'scopeS', status: 'candidate' };
  state.slangResearchingIds.add('a');
  state.parseResearchJson = () => [];
  await rt.runSlangResearch([a, b]);
  assert.deepEqual(calls.ensure, ['scopeS']);
  assert.equal(calls.buildResearchPrompt.length, 1);
  assert.deepEqual(calls.buildResearchPrompt[0], [b]);
  assert.equal(calls.prompt.length, 1);
  assert.equal(calls.wait.length, 1);
  assert.equal(calls.save, 1);
  assert.equal(state.slangResearchingIds.size, 1);
  assert.ok(state.slangResearchingIds.has('a'));
  assert.ok(!state.slangResearchingIds.has('b'));
  await rt.runSlangResearch([a]);
  assert.equal(calls.ensure.length, 1);
  assert.equal(calls.prompt.length, 1);
  assert.equal(calls.save, 1);
  assert.equal(state.slangResearchingIds.size, 1);
});

test('研究：会话创建失败清理本轮 id 并记录日志', async () => {
  const { deps, state, calls } = makeDeps();
  const rt = createSlangRuntime(deps);
  const a = { id: 'a', content: 'A', scope: 's', status: 'candidate' };
  state.ensureSlangLearnerSession = async (scope) => { calls.ensure.push(scope); throw new Error('boom'); };
  await rt.runSlangResearch([a]);
  assert.equal(calls.ensure.length, 1);
  assert.deepEqual(calls.ensure, ['s']);
  assert.equal(calls.prompt.length, 0);
  assert.equal(calls.wait.length, 0);
  assert.equal(calls.save, 0);
  assert.equal(state.slangResearchingIds.size, 0);
  assert.ok(calls.log.some((args) => args[0] === '黑话研究会话创建失败:'));
});

test('研究：提示被拒时清理 id，仅 not-found 触发失效', async () => {
  {
    const { deps, state, calls } = makeDeps();
    const rt = createSlangRuntime(deps);
    state.api = {
      sessions: {
        prompt: async (payload) => {
          calls.prompt.push(payload);
          return { result: { ok: false, error: { code: 'session/not-found', message: 'gone' } } };
        }
      }
    };
    await rt.runSlangResearch([{ id: 'e', content: 'A', scope: 's' }]);
    assert.equal(calls.prompt.length, 1);
    assert.equal(calls.wait.length, 0);
    assert.equal(calls.invalidate, 1);
    assert.equal(calls.save, 0);
    assert.equal(state.slangResearchingIds.size, 0);
    assert.ok(calls.log.some((args) => String(args[0]).includes('黑话研究被拒')));
    assert.ok(calls.log.some((args) => String(args[0]).includes('黑话学习会话已失效')));
  }
  {
    const { deps, state, calls } = makeDeps();
    const rt = createSlangRuntime(deps);
    state.api = {
      sessions: {
        prompt: async (payload) => {
          calls.prompt.push(payload);
          return { result: { ok: false, error: { code: 'queue/busy', message: 'busy' } } };
        }
      }
    };
    await rt.runSlangResearch([{ id: 'e2', content: 'B', scope: 's' }]);
    assert.equal(calls.prompt.length, 1);
    assert.equal(calls.invalidate, 0);
    assert.equal(calls.save, 0);
    assert.equal(state.slangResearchingIds.size, 0);
    assert.ok(calls.log.some((args) => String(args[0]).includes('黑话研究被拒')));
  }
});

test('研究成功：按内容与 scope 匹配、去重、保护人工/已处理条目、仅写入确认结果并合并来源', async () => {
  const { deps, state, calls } = makeDeps();
  const rt = createSlangRuntime(deps);
  const e1 = { id: 'e1', content: '黑话一', scope: 'scopeA', source: 'ai', status: 'candidate', count: 3, meaning: '', usage: '', example: '', risk: '', sources: ['old1', 'old2'], updatedAt: '' };
  const e2 = { id: 'e2', content: '黑话二', scope: 'scopeA', source: 'manual', status: 'candidate', count: 2, meaning: '人工解释', updatedAt: '' };
  const e3 = { id: 'e3', content: '黑话三', scope: 'scopeA', source: 'ai', status: 'confirmed', count: 2, meaning: '已确认', updatedAt: '' };
  const e4 = { id: 'e4', content: '黑话四', scope: 'scopeA', source: 'ai', status: 'candidate', count: 1, meaning: '', updatedAt: '' };
  const e5 = { id: 'e5', content: '黑话五', scope: 'scopeA', source: 'ai', status: 'candidate', count: 1, meaning: '', updatedAt: '', sources: ['keep'] };
  const e6OtherScope = { id: 'e6', content: '黑话六', scope: 'scopeB', source: 'ai', status: 'candidate', count: 4, meaning: 'scopeB 原有', updatedAt: '' };
  const e6Target = { id: 'e6', content: '黑话六', scope: 'scopeA', source: 'ai', status: 'candidate', count: 4, meaning: 'target only', updatedAt: '' };
  state.slangEntries = [e1, e2, e3, e4, e5, e6OtherScope];
  const results = [
    { content: ' 黑话一 ', confirmed: true, meaning: 'M1', usage: 'U1', example: 'E1', risk: 'R1', sources: [' s3 ', 'old2', '', null, 's4', 's5', 's6', 's7', 's8', 's9', 's10', 's11'] },
    { content: '黑话一', confirmed: true, meaning: 'DUP', usage: 'DUP' },
    { content: '', confirmed: true, meaning: 'NO' },
    { content: '不存在', confirmed: true, meaning: 'X' },
    { content: '黑话二', confirmed: true, meaning: '覆盖人工' },
    { content: '黑话三', confirmed: true, meaning: '覆盖已确认' },
    { content: '黑话四', confirmed: false, meaning: '未确认解释', usage: '未确认用法', example: '未确认例子', risk: '未确认风险', sources: ['should-not-add'] },
    { content: '黑话五', confirmed: true, sources: [' s5 ', 'keep', ''] },
    { content: '黑话六', confirmed: true, meaning: '错 scope' }
  ];
  state.parseResearchJson = (output) => { calls.researchOutput = output; return results; };

  const targets = [e1, e2, e3, e4, e5, e6Target];
  await rt.runSlangResearch(targets);
  assert.deepEqual(calls.ensure, ['scopeA']);
  assert.equal(calls.buildResearchPrompt.length, 1);
  assert.deepEqual(calls.buildResearchPrompt[0], targets);
  assert.equal(calls.prompt.length, 1);
  assert.deepEqual(calls.prompt[0], {
    sessionId: 'sess-scopeA',
    mode: 'queue',
    content: [{ type: 'text', text: 'RESEARCH_PROMPT' }]
  });
  assert.deepEqual(calls.wait, ['sess-scopeA']);
  assert.equal(calls.researchOutput, 'model-output');
  assert.equal(e1.meaning, 'M1');
  assert.equal(e1.usage, 'U1');
  assert.equal(e1.example, 'E1');
  assert.equal(e1.risk, 'R1');
  assert.deepEqual(e1.sources, ['old2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 's10', 's11']);
  assert.equal(e1.lastInferenceCount, 3);
  assert.ok(!Number.isNaN(Date.parse(e1.updatedAt)) && e1.updatedAt.endsWith('Z'));
  assert.equal(e2.meaning, '人工解释');
  assert.equal(e2.updatedAt, '');
  assert.equal(e3.meaning, '已确认');
  assert.equal(e3.updatedAt, '');
  assert.equal(e4.meaning, '');
  assert.equal(e4.usage, undefined);
  assert.equal(e4.sources, undefined);
  assert.equal(e4.lastInferenceCount, undefined);
  assert.equal(e4.updatedAt, '');
  assert.deepEqual(e5.sources, ['keep', 's5']);
  assert.equal(e5.meaning, '');
  assert.equal(e5.lastInferenceCount, 1);
  assert.ok(!Number.isNaN(Date.parse(e5.updatedAt)) && e5.updatedAt.endsWith('Z'));
  assert.equal(e6Target.meaning, 'target only');
  assert.equal(e6Target.updatedAt, '');
  assert.equal(e6OtherScope.meaning, 'scopeB 原有');
  assert.equal(calls.save, 1);
  assert.equal(state.slangResearchingIds.size, 0);
  assert.ok(calls.log.some((args) => args[0] === '黑话研究：黑话二 已被人工处理，保留原条目'));
  assert.ok(calls.log.some((args) => args[0] === '黑话研究：黑话三 已被人工处理，保留原条目'));
  assert.ok(calls.log.some((args) => args[0] === '黑话研究：黑话四 未确认，保留候选待后续研究'));
  assert.ok(calls.log.some((args) => args[0] === '黑话研究：已更新 2/9 条候选解释'));
});

test('研究：等待或模型错误时清理 id，仅会话类错误触发失效', async () => {
  {
    const { deps, state, calls } = makeDeps();
    const rt = createSlangRuntime(deps);
    state.waitLearnerTurn = async (sessionId) => { calls.wait.push(sessionId); throw new Error('会话已关闭'); };
    await rt.runSlangResearch([{ id: 'e', content: 'A', scope: 's', status: 'candidate' }]);
    assert.equal(calls.prompt.length, 1);
    assert.equal(calls.wait.length, 1);
    assert.equal(calls.invalidate, 1);
    assert.equal(calls.save, 0);
    assert.equal(state.slangResearchingIds.size, 0);
    assert.ok(calls.log.some((args) => args[0] === '黑话研究失败:'));
  }
  {
    const { deps, state, calls } = makeDeps();
    const rt = createSlangRuntime(deps);
    state.waitLearnerTurn = async (sessionId) => { calls.wait.push(sessionId); throw new Error('model crashed'); };
    await rt.runSlangResearch([{ id: 'e2', content: 'B', scope: 's', status: 'candidate' }]);
    assert.equal(calls.prompt.length, 1);
    assert.equal(calls.invalidate, 0);
    assert.equal(calls.save, 0);
    assert.equal(state.slangResearchingIds.size, 0);
    assert.ok(calls.log.some((args) => args[0] === '黑话研究失败:'));
  }
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`not ok - ${name}`);
    console.error(error?.stack ?? error);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
if (failed) process.exitCode = 1;
