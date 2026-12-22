// 离线行为回归：src/session-runtime.js 的 ensureSession。
// 仅使用 Node 内置库与本地模拟依赖；不访问真实配置、服务、外网，不发消息。
// 运行：node scripts/test-four-4c.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSessionRuntime } from '../src/session-runtime.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JOB_ROOT = path.resolve(HERE, '..');
const TMP_ROOT = path.join(JOB_ROOT, '.dispatch-tmp');

const KEY = 'group:123456';
const SLOT = KEY;
const BOUND_ID = 'qqb-p-10001';
const NEW_ID = 'qqb-g-123456';
// 与冻结的 bridge.js 中 BOUND_SESSION_ID_RE 保持一致。
const BOUND_SESSION_ID_RE = /^qqb-[gp]-\d+(?:-[a-f0-9]{32})?$/;

function createHarness(overrides = {}) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(TMP_ROOT, 'test-four-4c-'));
  const h = {
    tempDir,
    stateDir: path.join(tempDir, 'state'),
    state: overrides.state ?? { sessions: {}, sessionPolicies: {} },
    sessionEpoch: overrides.sessionEpoch ?? 0,
    mode: overrides.mode ?? 'chat',
    dshPresetIds: overrides.dshPresetIds ?? ['qq-chat', 'qq-chat-v2'],
    reverse: new Map(),
    cfg: {
      ownerQQ: '10001',
      agentPreset: 'qq-chat',
      socialV2: { agentPreset: 'qq-chat-v2' },
      workspaceTitle: 'QQ桥接',
      ...(overrides.cfg || {}),
    },
    calls: {
      log: [],
      retireSession: [],
      retireSessionOne: [],
      ensureChatModel: [],
      saveState: 0,
      follow: [],
      workspaceCreate: [],
      workspaceRename: [],
      sessionsCreate: [],
      archiveSession: [],
      sessionCreationEnsure: [],
      encodeSelfKey: [],
      withTimeout: [],
    },
    cleanup() {
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };

  h.isSessionAllowedInCurrentMode = (key) =>
    overrides.isSessionAllowedInCurrentMode ? overrides.isSessionAllowedInCurrentMode(key, h) : true;

  h.modePreset = overrides.modePreset ?? ((key, mode, cfg) => {
    if (mode === 'closed-agent') return 'closed-agent-full';
    if (mode === 'reserved2') return 'qq-chat-v2';
    return 'qq-chat';
  });

  h.sessionPolicy = (slot) => JSON.stringify([
    h.mode,
    h.modePreset(slot, h.mode, h.cfg) ?? '',
    h.mode === 'closed-agent' ? h.cfg.ownerQQ : null,
    'rev-four-4c',
  ]);

  h.isCurrentSession = (slot, sessionId) =>
    h.isSessionAllowedInCurrentMode(slot)
    && h.state.sessions[slot] === sessionId
    && h.state.sessionPolicies[slot] === h.sessionPolicy(slot);

  const removeMapping = (slot, expected) => {
    const current = h.state.sessions[slot];
    if (expected !== undefined && current !== expected) {
      h.calls.log.push(`跳过退役 ${slot}：映射已换代（期望 ${expected}，实际 ${current ?? '空'}）`);
      return false;
    }
    delete h.state.sessions[slot];
    delete h.state.sessionPolicies[slot];
    if (current) h.reverse.delete(current);
    return true;
  };

  h.retireSessionOne = (slot, expected, opts = {}) => {
    h.calls.retireSessionOne.push({ slot, expected, opts: { ...opts } });
    return removeMapping(slot, expected);
  };
  h.retireSession = (slot, expected) => {
    h.calls.retireSession.push({ slot, expected });
    removeMapping(slot, expected);
  };
  h.ensureChatModel = async (sessionId) => {
    h.calls.ensureChatModel.push(sessionId);
    return overrides.ensureChatModel ? await overrides.ensureChatModel(sessionId, h) : 'ok';
  };
  h.log = (message) => { h.calls.log.push(String(message)); };
  h.saveState = () => { h.calls.saveState += 1; };
  h.encodeSelfKey = (key) => {
    h.calls.encodeSelfKey.push(key);
    return overrides.encodeSelfKey ? overrides.encodeSelfKey(key, h) : NEW_ID;
  };
  h.unwrap = (value) => value;
  h.withTimeout = async (promise, ms, label) => {
    h.calls.withTimeout.push({ ms, label });
    return await promise;
  };
  h.api = {
    workspace: {
      create: async (arg) => {
        h.calls.workspaceCreate.push(arg);
        return overrides.workspaceCreate
          ? await overrides.workspaceCreate(arg, h)
          : { created: true, workspace: { workspaceId: 'ws-42' } };
      },
      rename: async (arg) => {
        h.calls.workspaceRename.push(arg);
        return overrides.workspaceRename ? await overrides.workspaceRename(arg, h) : undefined;
      },
      archiveSession: async (arg) => {
        h.calls.archiveSession.push(arg);
        return overrides.archiveSession ? await overrides.archiveSession(arg, h) : undefined;
      },
    },
    sessions: {
      create: async (params) => {
        h.calls.sessionsCreate.push({ ...params });
        return overrides.sessionsCreate ? await overrides.sessionsCreate(params, h) : { sessionId: NEW_ID };
      },
    },
    events: {
      follow: (sessionId) => { h.calls.follow.push(sessionId); },
    },
  };

  const sessionCreation = {
    async ensure(opts) {
      h.calls.sessionCreationEnsure.push(opts);
      if (overrides.sessionCreation && typeof overrides.sessionCreation.ensure === 'function') {
        return await overrides.sessionCreation.ensure(opts);
      }
      if (!opts.isAllowed()) throw opts.allowedError();
      if (!opts.isCurrent()) throw opts.staleError();
      const existing = opts.existing();
      if (existing) return existing;
      const sessionId = await opts.create();
      if (!opts.isCurrent()) {
        await opts.discard(sessionId);
        throw opts.discardError();
      }
      return await opts.commit(sessionId);
    },
  };

  h.runtime = createSessionRuntime({
    getState: () => h.state,
    getSessionEpoch: () => h.sessionEpoch,
    getCurrentMode: () => h.mode,
    getDshPresetIds: () => h.dshPresetIds,
    slotKeyForScope: overrides.slotKeyForScope ?? ((key) => key),
    sessionPolicy: h.sessionPolicy,
    isSessionAllowedInCurrentMode: h.isSessionAllowedInCurrentMode,
    modePreset: h.modePreset,
    isCurrentSession: h.isCurrentSession,
    ensureChatModel: h.ensureChatModel,
    retireSession: h.retireSession,
    retireSessionOne: h.retireSessionOne,
    sessionCreation,
    unwrap: h.unwrap,
    encodeSelfKey: h.encodeSelfKey,
    withTimeout: h.withTimeout,
    saveState: h.saveState,
    log: h.log,
    BOUND_SESSION_ID_RE: overrides.BOUND_SESSION_ID_RE ?? BOUND_SESSION_ID_RE,
    cfg: h.cfg,
    api: h.api,
    reverse: h.reverse,
    STATE_DIR: h.stateDir,
    DSH_CONTROL_TIMEOUT_MS: 1234,
  });

  return h;
}

function seedSession(h, sessionId, { policy, slot = SLOT } = {}) {
  h.state.sessions[slot] = sessionId;
  h.state.sessionPolicies[slot] = policy ?? h.sessionPolicy(slot);
  h.reverse.set(sessionId, slot);
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

async function withHarness(overrides, fn) {
  const h = createHarness(overrides);
  try {
    await fn(h);
  } finally {
    h.cleanup();
  }
}

async function rejectsWith(promise, message) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.message, message);
    return true;
  });
}

test('模块导出形状：createSessionRuntime(deps) -> { ensureSession }', async () => {
  await withHarness({}, async (h) => {
    assert.equal(typeof createSessionRuntime, 'function');
    assert.deepEqual(Object.keys(h.runtime), ['ensureSession']);
    assert.equal(typeof h.runtime.ensureSession, 'function');
  });
});

test('当前模式不允许会话：直接抛出 allowed 错误且不进入 creation', async () => {
  await withHarness({ isSessionAllowedInCurrentMode: () => false }, async (h) => {
    await rejectsWith(h.runtime.ensureSession(KEY), `当前模式不允许会话 ${KEY}`);
    assert.equal(h.calls.sessionCreationEnsure.length, 0);
    assert.equal(h.calls.ensureChatModel.length, 0);
  });
});

test('旧非绑定会话（带 scope）：按 slot 退役并重建，preset/encodeSelfKey 使用原始 key', async () => {
  await withHarness({ slotKeyForScope: (key) => key.replace(/#guest$/, '') }, async (h) => {
    seedSession(h, 'session-legacy-1');
    const out = await h.runtime.ensureSession(`${KEY}#guest`, 'guest');
    assert.equal(out, NEW_ID);
    assert.deepEqual(h.calls.retireSession, [{ slot: SLOT, expected: 'session-legacy-1' }]);
    assert.ok(h.calls.log.some((line) => line.includes('id 不是执行期绑定形态（session-legacy-1）')));
    assert.equal(h.calls.encodeSelfKey[0], `${KEY}#guest`);
    assert.equal(h.calls.sessionCreationEnsure[0].slot, SLOT);
    assert.equal(h.calls.sessionCreationEnsure[0].epoch, 0);
    assert.equal(h.calls.sessionCreationEnsure[0].policy, h.sessionPolicy(SLOT));
    assert.equal(h.state.sessions[SLOT], NEW_ID);
    assert.equal(h.state.sessionPolicies[SLOT], h.sessionPolicy(SLOT));
    assert.equal(h.reverse.get(NEW_ID), SLOT);
    assert.equal(h.reverse.has('session-legacy-1'), false);
    assert.deepEqual(h.calls.follow, [NEW_ID]);
    assert.equal(h.calls.saveState, 1);
  });
});

test('旧会话仍有效：ensureChatModel 后直接复用，不新建不落盘', async () => {
  await withHarness({}, async (h) => {
    seedSession(h, BOUND_ID);
    const out = await h.runtime.ensureSession(KEY);
    assert.equal(out, BOUND_ID);
    assert.deepEqual(h.calls.ensureChatModel, [BOUND_ID]);
    assert.equal(h.calls.sessionCreationEnsure.length, 0);
    assert.equal(h.calls.sessionsCreate.length, 0);
    assert.equal(h.calls.saveState, 0);
    assert.equal(h.state.sessions[SLOT], BOUND_ID);
  });
});

test('旧映射策略不匹配：先退役旧会话再重建', async () => {
  await withHarness({}, async (h) => {
    seedSession(h, BOUND_ID, { policy: 'stale-policy' });
    const out = await h.runtime.ensureSession(KEY);
    assert.equal(out, NEW_ID);
    assert.deepEqual(h.calls.retireSession, [{ slot: SLOT, expected: BOUND_ID }]);
    assert.deepEqual(h.calls.ensureChatModel, [NEW_ID]);
    assert.equal(h.state.sessions[SLOT], NEW_ID);
    assert.equal(h.reverse.has(BOUND_ID), false);
  });
});

test('旧会话日志损坏：保留旧日志自愈并重建', async () => {
  await withHarness({ ensureChatModel: () => 'corrupt' }, async (h) => {
    seedSession(h, BOUND_ID);
    const out = await h.runtime.ensureSession(KEY);
    assert.equal(out, NEW_ID);
    assert.deepEqual(h.calls.ensureChatModel, [BOUND_ID, NEW_ID]);
    assert.deepEqual(h.calls.retireSessionOne, [{
      slot: SLOT,
      expected: BOUND_ID,
      opts: { preserveConversation: true, keepStoredLog: true },
    }]);
    assert.equal(h.calls.retireSession.length, 0);
    assert.ok(h.calls.log.includes('[自愈] 当前会话日志损坏，保留旧日志并重新建立会话'));
    assert.equal(h.state.sessions[SLOT], NEW_ID);
    assert.equal(h.reverse.has(BOUND_ID), false);
  });
});

test('旧会话 DSH 侧不存在：退役映射并在本次调用中重建', async () => {
  await withHarness({ ensureChatModel: () => 'not-found' }, async (h) => {
    seedSession(h, BOUND_ID);
    const out = await h.runtime.ensureSession(KEY);
    assert.equal(out, NEW_ID);
    assert.deepEqual(h.calls.retireSession, [{ slot: SLOT, expected: BOUND_ID }]);
    assert.deepEqual(h.calls.ensureChatModel, [BOUND_ID, NEW_ID]);
    assert.ok(h.calls.log.some((line) => line.includes('在 DSH 侧已不存在，退役本地映射并在本次调用中重建')));
    assert.equal(h.state.sessions[SLOT], NEW_ID);
    assert.equal(h.reverse.has(BOUND_ID), false);
  });
});

test('corrupt 且 ensureChatModel 期间代际变化：拒绝恢复旧会话', async () => {
  await withHarness({
    ensureChatModel: (sessionId, h) => {
      h.sessionEpoch += 1;
      return 'corrupt';
    },
  }, async (h) => {
    seedSession(h, BOUND_ID);
    await rejectsWith(h.runtime.ensureSession(KEY), '会话已更换，停止恢复旧会话');
    assert.equal(h.calls.retireSessionOne.length, 0);
    assert.equal(h.calls.retireSession.length, 0);
    assert.equal(h.calls.sessionCreationEnsure.length, 0);
    assert.equal(h.state.sessions[SLOT], BOUND_ID);
  });
});

test('正常复用旧会话但 ensureChatModel 期间代际变化：抛出已重置', async () => {
  await withHarness({
    ensureChatModel: (sessionId, h) => {
      h.sessionEpoch += 1;
      return 'ok';
    },
  }, async (h) => {
    seedSession(h, BOUND_ID);
    await rejectsWith(h.runtime.ensureSession(KEY), '会话创建期间已重置或权限已变化');
    assert.equal(h.calls.sessionCreationEnsure.length, 0);
    assert.equal(h.calls.sessionsCreate.length, 0);
  });
});

test('正常复用旧会话但 ensureChatModel 期间模式变化：抛出已重置', async () => {
  await withHarness({
    ensureChatModel: (sessionId, h) => {
      h.mode = 'reserved';
      return 'ok';
    },
  }, async (h) => {
    seedSession(h, BOUND_ID);
    await rejectsWith(h.runtime.ensureSession(KEY), '会话创建期间已重置或权限已变化');
    assert.equal(h.calls.sessionCreationEnsure.length, 0);
  });
});

test('正常复用旧会话但 ensureChatModel 期间 state 被整体替换：按新 state 判定', async () => {
  await withHarness({
    ensureChatModel: (sessionId, h) => {
      h.state = { sessions: {}, sessionPolicies: {} };
      return 'ok';
    },
  }, async (h) => {
    seedSession(h, BOUND_ID);
    await rejectsWith(h.runtime.ensureSession(KEY), '会话创建期间已重置或权限已变化');
    assert.equal(h.calls.sessionCreationEnsure.length, 0);
  });
});

test('chat 模式缺少可用 preset：fail-closed 并带当前 preset 清单', async () => {
  await withHarness({ modePreset: () => undefined, dshPresetIds: ['p-one', 'p-two'] }, async (h) => {
    await rejectsWith(
      h.runtime.ensureSession(KEY),
      '拒绝为 group:123456 创建会话：模式 chat 需要 preset "qq-chat"，但它不在 DSH 可用清单中（p-one, p-two）。回退到 DSH 默认 preset 会把本地工具暴露给 QQ 群；请先运行 node scripts/setup-dsh.mjs 并重启 DSH。',
    );
    assert.equal(h.calls.workspaceCreate.length, 0);
    assert.equal(h.calls.sessionsCreate.length, 0);
    assert.equal(h.calls.follow.length, 0);
    assert.deepEqual(h.state.sessions, {});
  });
});

test('reserved2 模式缺少 preset：报错使用 socialV2.agentPreset 与实时 dshPresetIds', async () => {
  await withHarness({ mode: 'reserved2', modePreset: () => undefined, dshPresetIds: ['p-x'] }, async (h) => {
    h.dshPresetIds = ['live-preset'];
    await rejectsWith(
      h.runtime.ensureSession(KEY),
      '拒绝为 group:123456 创建会话：模式 reserved2 需要 preset "qq-chat-v2"，但它不在 DSH 可用清单中（live-preset）。回退到 DSH 默认 preset 会把本地工具暴露给 QQ 群；请先运行 node scripts/setup-dsh.mjs 并重启 DSH。',
    );
    assert.equal(h.calls.workspaceCreate.length, 0);
  });
});

test('chat 模式新建会话：workspace→rename→sessions.create→follow→commit', async () => {
  await withHarness({}, async (h) => {
    const out = await h.runtime.ensureSession(KEY);
    assert.equal(out, NEW_ID);
    assert.deepEqual(h.calls.workspaceCreate, [{ path: path.join(h.stateDir, 'agents') }]);
    assert.equal(fs.existsSync(path.join(h.stateDir, 'agents')), true);
    assert.deepEqual(h.calls.workspaceRename, [{ workspaceId: 'ws-42', title: 'QQ桥接' }]);
    assert.deepEqual(h.calls.sessionsCreate, [{ workspaceId: 'ws-42', agentPreset: 'qq-chat', sessionId: NEW_ID }]);
    assert.deepEqual(h.calls.encodeSelfKey, [KEY]);
    assert.deepEqual(h.calls.follow, [NEW_ID]);
    assert.deepEqual(h.calls.ensureChatModel, [NEW_ID]);
    assert.equal(h.calls.saveState, 1);
    assert.equal(h.state.sessions[SLOT], NEW_ID);
    assert.equal(h.state.sessionPolicies[SLOT], h.sessionPolicy(SLOT));
    assert.equal(h.reverse.get(NEW_ID), SLOT);
    assert.ok(h.calls.log.includes('会话 group:123456 已挂载 preset qq-chat'));
    assert.ok(h.calls.log.includes(`新会话 group:123456 -> ${NEW_ID}（模式 chat，preset: qq-chat）`));
  });
});

test('cfg.sessionCwd 优先且 workspace 非新建时不 rename', async () => {
  await withHarness({
    workspaceCreate: () => ({ created: false, workspace: { workspaceId: 'ws-7' } }),
  }, async (h) => {
    const customCwd = path.join(h.tempDir, 'custom-cwd');
    h.cfg.sessionCwd = customCwd;
    const out = await h.runtime.ensureSession(KEY);
    assert.equal(out, NEW_ID);
    assert.deepEqual(h.calls.workspaceCreate, [{ path: customCwd }]);
    assert.equal(fs.existsSync(customCwd), true);
    assert.equal(h.calls.workspaceRename.length, 0);
    assert.deepEqual(h.calls.sessionsCreate, [{ workspaceId: 'ws-7', agentPreset: 'qq-chat', sessionId: NEW_ID }]);
  });
});

test('encodeSelfKey 返回空时不带 sessionId，env 未带 preset 时照常传递', async () => {
  await withHarness({ encodeSelfKey: () => '' }, async (h) => {
    const out = await h.runtime.ensureSession(KEY);
    assert.equal(out, NEW_ID);
    assert.deepEqual(h.calls.sessionsCreate, [{ workspaceId: 'ws-42', agentPreset: 'qq-chat' }]);
  });
});

test('closed-agent 首次挂载 preset 失败：二次尝试不带 preset 并记录降级日志', async () => {
  await withHarness({
    mode: 'closed-agent',
    sessionsCreate: (params) => {
      if (params.agentPreset) throw new Error('preset mount failed');
      return { sessionId: NEW_ID };
    },
  }, async (h) => {
    const out = await h.runtime.ensureSession(KEY);
    assert.equal(out, NEW_ID);
    assert.equal(h.calls.sessionsCreate.length, 2);
    assert.deepEqual(h.calls.sessionsCreate[0], { workspaceId: 'ws-42', agentPreset: 'closed-agent-full', sessionId: NEW_ID });
    assert.deepEqual(h.calls.sessionsCreate[1], { workspaceId: 'ws-42', sessionId: NEW_ID });
    assert.ok(h.calls.log.some((line) => line.includes('未能挂载 preset closed-agent-full（preset mount failed），已降级为无 preset 会话')));
    assert.ok(h.calls.log.includes(`新会话 group:123456 -> ${NEW_ID}（模式 closed-agent，preset: closed-agent-full）`));
    assert.equal(h.state.sessions[SLOT], NEW_ID);
  });
});

test('closed-agent 无 preset 时允许降级建会话，不触发 fail-closed', async () => {
  await withHarness({ mode: 'closed-agent', modePreset: () => undefined, cfg: { agentPreset: '' } }, async (h) => {
    const out = await h.runtime.ensureSession(KEY);
    assert.equal(out, NEW_ID);
    assert.deepEqual(h.calls.sessionsCreate, [{ workspaceId: 'ws-42', sessionId: NEW_ID }]);
    assert.equal(h.calls.log.some((line) => line.includes('未能挂载 preset') || line.includes('拒绝为')), false);
    assert.ok(h.calls.log.includes(`新会话 group:123456 -> ${NEW_ID}（模式 closed-agent，preset: 默认）`));
  });
});

test('chat 模式创建全部失败：抛出无法创建会话且不 follow', async () => {
  await withHarness({
    workspaceCreate: () => { throw new Error('workspace down'); },
  }, async (h) => {
    await rejectsWith(
      h.runtime.ensureSession(KEY),
      '无法为 group:123456 创建 DSH 会话（模式 chat，preset qq-chat）：workspace down。已拒绝退化为 DSH 默认 preset 会话——那会把本地工具暴露给 QQ 群。',
    );
    assert.equal(h.calls.sessionCreationEnsure.length, 1);
    assert.equal(h.calls.sessionsCreate.length, 0);
    assert.equal(h.calls.follow.length, 0);
    assert.equal(h.calls.saveState, 0);
    assert.equal(h.calls.ensureChatModel.length, 0);
    assert.deepEqual(h.state.sessions, {});
    assert.equal(h.reverse.size, 0);
  });
});

test('commit 期间代际变化：回滚映射并抛出已重置', async () => {
  await withHarness({
    ensureChatModel: (sessionId, h) => {
      h.sessionEpoch = 1;
      return 'ok';
    },
  }, async (h) => {
    await rejectsWith(h.runtime.ensureSession(KEY), '会话创建期间已重置或权限已变化');
    assert.deepEqual(h.calls.ensureChatModel, [NEW_ID]);
    assert.equal(h.calls.saveState, 1);
    assert.equal(h.calls.retireSession.length, 1);
    assert.equal(h.calls.retireSession[0].slot, SLOT);
    assert.equal(h.calls.retireSession[0].expected, undefined);
    assert.equal(h.state.sessions[SLOT], undefined);
    assert.equal(h.state.sessionPolicies[SLOT], undefined);
    assert.equal(h.reverse.has(NEW_ID), false);
    assert.deepEqual(h.calls.follow, [NEW_ID]);
  });
});

test('commit 期间模式变化：策略不一致回滚并抛出已重置', async () => {
  await withHarness({
    ensureChatModel: (sessionId, h) => {
      h.mode = 'reserved2';
      return 'ok';
    },
  }, async (h) => {
    await rejectsWith(h.runtime.ensureSession(KEY), '会话创建期间已重置或权限已变化');
    assert.equal(h.calls.retireSession.length, 1);
    assert.equal(h.state.sessions[SLOT], undefined);
    assert.equal(h.reverse.has(NEW_ID), false);
  });
});

test('commit 期间映射已被别的会话替换：不误退新映射但仍抛出已重置', async () => {
  await withHarness({
    ensureChatModel: (sessionId, h) => {
      h.state.sessions[SLOT] = 'qqb-p-99999';
      return 'ok';
    },
  }, async (h) => {
    await rejectsWith(h.runtime.ensureSession(KEY), '会话创建期间已重置或权限已变化');
    assert.equal(h.calls.retireSession.length, 0);
    assert.equal(h.state.sessions[SLOT], 'qqb-p-99999');
  });
});

test('discard：映射仍指向新会话则 retire，否则带超时归档并吞掉归档错误', async () => {
  await withHarness({ sessionCreation: { ensure: async (opts) => 'captured' } }, async (h) => {
    const out = await h.runtime.ensureSession(KEY);
    assert.equal(out, 'captured');
    const opts = h.calls.sessionCreationEnsure[0];
    h.state.sessions[SLOT] = 'sid-a';
    h.state.sessionPolicies[SLOT] = opts.policy;
    h.reverse.set('sid-a', SLOT);
    await opts.discard('sid-a');
    assert.equal(h.calls.retireSession.length, 1);
    assert.equal(h.calls.retireSession[0].slot, SLOT);
    assert.equal(h.calls.archiveSession.length, 0);
    assert.equal(h.state.sessions[SLOT], undefined);
    assert.equal(h.reverse.has('sid-a'), false);

    await opts.discard('sid-b');
    assert.equal(h.calls.retireSession.length, 1);
    assert.deepEqual(h.calls.archiveSession, [{ sessionId: 'sid-b' }]);
    assert.deepEqual(h.calls.withTimeout, [{ ms: 1234, label: 'archiveSession' }]);
  });

  await withHarness({
    sessionCreation: { ensure: async (opts) => 'captured' },
    archiveSession: () => { throw new Error('archive boom'); },
  }, async (h) => {
    await h.runtime.ensureSession(KEY);
    const opts = h.calls.sessionCreationEnsure[0];
    await opts.discard('sid-c');
    assert.equal(h.calls.archiveSession.length, 1);
    assert.equal(h.calls.withTimeout.length, 1);
  });
});

test('sessionCreation 回调：动态读取 deps 状态并返回约定错误与 onDiscard 日志', async () => {
  let captured;
  const gate = { allowed: true };
  await withHarness({
    slotKeyForScope: (key) => `slot:${key}`,
    isSessionAllowedInCurrentMode: () => gate.allowed,
    sessionCreation: { ensure: async (opts) => { captured = opts; return 'ok'; } },
  }, async (h) => {
    const out = await h.runtime.ensureSession(KEY);
    assert.equal(out, 'ok');
    const slot = `slot:${KEY}`;
    assert.equal(captured.slot, slot);
    assert.equal(captured.epoch, 0);
    assert.equal(captured.policy, h.sessionPolicy(slot));
    assert.equal(typeof captured.create, 'function');
    assert.equal(typeof captured.commit, 'function');
    assert.equal(typeof captured.discard, 'function');
    assert.equal(typeof captured.onDiscard, 'function');
    assert.equal(captured.isAllowed(), true);
    assert.equal(captured.isCurrent(), true);
    assert.equal(captured.existing(), null);

    h.sessionEpoch = 3;
    assert.equal(captured.isCurrent(), false);
    h.sessionEpoch = 0;
    assert.equal(captured.isCurrent(), true);

    gate.allowed = false;
    assert.equal(captured.isAllowed(), false);
    // 原逻辑 isCurrent 只看代际与策略，不包含白名单。
    assert.equal(captured.isCurrent(), true);
    gate.allowed = true;

    h.mode = 'reserved';
    assert.equal(captured.isCurrent(), false);
    h.mode = 'chat';
    assert.equal(captured.isCurrent(), true);

    h.state.sessions[slot] = BOUND_ID;
    h.state.sessionPolicies[slot] = h.sessionPolicy(slot);
    assert.equal(captured.existing(), BOUND_ID);
    h.state = { sessions: { [slot]: BOUND_ID }, sessionPolicies: { [slot]: h.sessionPolicy(slot) } };
    assert.equal(captured.existing(), BOUND_ID);
    h.state = { sessions: {}, sessionPolicies: {} };
    assert.equal(captured.existing(), null);

    assert.equal(captured.allowedError().message, `当前模式不允许会话 ${KEY}`);
    assert.equal(captured.staleError().message, '会话创建期间已重置或权限已变化');
    assert.equal(captured.discardError().message, '会话创建期间已重置，丢弃新会话');
    captured.onDiscard('sid-z');
    assert.ok(h.calls.log.includes(`会话创建期间发生 reset，丢弃 ${KEY} 的新会话（sid-z）`));
  });
});

test('同一 runtime 连续调用：第二次直接复用首次新建的会话', async () => {
  await withHarness({}, async (h) => {
    const first = await h.runtime.ensureSession(KEY);
    const second = await h.runtime.ensureSession(KEY);
    assert.equal(first, NEW_ID);
    assert.equal(second, NEW_ID);
    assert.equal(h.calls.sessionsCreate.length, 1);
    assert.equal(h.calls.workspaceCreate.length, 1);
    assert.equal(h.calls.saveState, 1);
    assert.deepEqual(h.calls.follow, [NEW_ID]);
    assert.deepEqual(h.calls.ensureChatModel, [NEW_ID, NEW_ID]);
  });
});

let passed = 0;
const failures = [];
for (const { name, fn } of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.error(`FAIL ${name}`);
    console.error(error?.stack ?? String(error));
  }
}
if (failures.length) {
  console.error(`${passed}/${tests.length} passed, ${failures.length} failed`);
  process.exitCode = 1;
} else {
  console.log(`${passed}/${tests.length} passed`);
}
