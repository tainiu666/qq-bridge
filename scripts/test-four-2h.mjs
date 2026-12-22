// 离线行为回归：roles/limit 与 slang/config 的 configStore 注入路径及无注入旧路径。
// 仅使用 Node 内置库、本仓库源码与模拟依赖；不访问真实配置、不联网、不写盘。
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { registerRolesRoutes } from '../src/console/roles.js';
import { registerSlangRoutes } from '../src/console/slang.js';
import { registerConfigRoutes } from '../src/console/config.js';

const ROOT = path.join(os.tmpdir(), 'four-2h-offline-root');
const CONFIG_FILE = path.join(ROOT, 'config.json');
const clone = (value) => structuredClone(value);

function createRouter() {
  const routes = [];
  const on = (method, pattern, handler) => routes.push({ method, pattern, handler });
  const call = async (method, url, body) => {
    const pathname = url.split('?')[0];
    for (const route of routes) {
      if (route.method !== method) continue;
      let match = null;
      if (typeof route.pattern === 'string') {
        if (route.pattern !== pathname) continue;
      } else {
        match = route.pattern.exec(pathname);
        if (!match) continue;
      }
      let response = null;
      const sendJson = (payload, status = 200) => { response = { payload, status }; };
      await route.handler({
        req: { headers: {} },
        url: new URL(url, 'http://offline.invalid'),
        readBody: async () => body,
        sendJson,
        match
      });
      if (!response) throw new Error('路由未调用 sendJson: ' + method + ' ' + pathname);
      return response;
    }
    throw new Error('未匹配路由: ' + method + ' ' + pathname);
  };
  return { on, call };
}

function baseConfig() {
  return {
    dsh: { baseUrl: 'http://dsh.local', authToken: 'synthetic-token' },
    allow: { groups: ['10001'] },
    socialV2: { enabled: true },
    role: { name: 'preset-role', maxInjectChars: 4000, extra: 'keep-role' },
    slang: { enabled: true, injectMax: 8, learnerPreset: 'p-old', workspaceTitle: '旧标题', extra: 'keep-slang' },
    custom: { nested: { a: 1 } },
    consolePort: 7799
  };
}

function createConfigStore(initial) {
  const state = {
    disk: clone(initial),
    calls: [],
    backups: [],
    writes: [],
    revision: 1,
    fail: null
  };
  return {
    state,
    failNext(op) { state.fail = op; },
    read() {
      state.calls.push('read');
      if (state.fail === 'read') { state.fail = null; throw new Error('read failed'); }
      return clone(state.disk);
    },
    backup() {
      state.calls.push('backup');
      if (state.fail === 'backup') { state.fail = null; throw new Error('backup failed'); }
      state.backups.push(clone(state.disk));
    },
    write(next) {
      state.calls.push('write');
      if (state.fail === 'write') { state.fail = null; throw new Error('write failed'); }
      state.disk = clone(next);
      state.writes.push(clone(next));
      state.revision += 1;
    },
    snapshot() {
      state.calls.push('snapshot');
      return { config: clone(state.disk), revision: 'r' + state.revision };
    }
  };
}

function makeRolesDeps({ configStore, legacy } = {}) {
  const cfg = {
    role: { maxInjectChars: 4000, name: 'preset-role' },
    slang: { enabled: true, injectMax: 8 },
    other: 'unchanged'
  };
  const logs = [];
  const deps = {
    readRoleState: () => ({ role: null, mode: 'active' }),
    sanitizeRoleName: (value) => String(value),
    fs: { existsSync: () => false },
    path,
    ROOT,
    writeRoleState: () => {},
    log: (message) => logs.push(message),
    roleSummaries: () => [],
    ROLE_NAME_MAX: 40,
    ROLE_CONTENT_MAX_BYTES: 100000,
    validateRoleName: (value) => String(value),
    roleFilePath: (name) => path.join(ROOT, 'roles', name + '.md'),
    readRoleContent: () => '',
    roleWarnings: () => [],
    roleCharStats: () => ({}),
    roleSectionReport: () => ({}),
    applyRoleInjectLimit: (value) => {
      const n = Math.round(Number(value));
      if (!Number.isFinite(n) || n < 0) throw new Error('invalid maxInjectChars');
      return n;
    },
    readConfigObject: (file) => {
      if (!legacy) throw new Error('注入路径不应调用 readConfigObject');
      legacy.reads.push(file);
      if (legacy.failRead) throw new Error('legacy read failed');
      return clone(legacy.file);
    },
    atomicWriteJson: (file, data) => {
      if (!legacy) throw new Error('注入路径不应调用 atomicWriteJson');
      if (legacy.failWrite) throw new Error('legacy write failed');
      legacy.writes.push({ file, data: clone(data) });
    },
    cfg,
    validateRoleContent: (value) => String(value),
    writeRoleContent: () => {},
    roleInjectMaxChars: 4000
  };
  if (configStore) deps.configStore = configStore;
  deps.__cfg = cfg;
  deps.__logs = logs;
  return deps;
}

function makeSlangDeps({ configStore, legacy } = {}) {
  const cfg = {
    slang: { enabled: true, injectMax: 8, learnerPreset: 'p-old', workspaceTitle: '旧标题' },
    role: { maxInjectChars: 4000 }
  };
  const logs = [];
  let invalidations = 0;
  const deps = {
    cfg,
    normalizeSlangScope: (scope) => scope ?? 'global',
    createSlangEntry: () => { throw new Error('unused'); },
    SLANG_STATUS: { CANDIDATE: 'candidate', CONFIRMED: 'confirmed', REJECTED: 'rejected' },
    saveSlangStore: () => { throw new Error('unused saveSlangStore'); },
    log: (message) => logs.push(message),
    slangWindows: new Map(),
    slangExtractionCooldowns: new Map(),
    slangSubmitTimes: new Map(),
    slangResearchingIds: new Set(),
    queueSlangTask: () => {},
    runSlangExtraction: () => {},
    runSlangResearch: () => {},
    path,
    ROOT,
    readConfigObject: (file) => {
      if (!legacy) throw new Error('注入路径不应调用 readConfigObject');
      legacy.reads.push(file);
      if (legacy.failRead) throw new Error('legacy read failed');
      return clone(legacy.file);
    },
    atomicWriteJson: (file, data) => {
      if (!legacy) throw new Error('注入路径不应调用 atomicWriteJson');
      if (legacy.failWrite) throw new Error('legacy write failed');
      legacy.writes.push({ file, data: clone(data) });
    },
    invalidateSlangLearnerSession: () => { invalidations += 1; },
    agentTokenOk: () => false,
    v2SessionAllowed: () => false,
    v2ToolEnabled: () => false,
    confirmedSlangListV2: () => [],
    buildSlangContext: () => '',
    redactKnownTokensOnly: (value) => value,
    allowSlangSubmit: () => false,
    canonicalV2Key: (key) => key,
    publicSlangEntry: (entry) => entry,
    mergeEvidence: () => [],
    appendActivity: () => {},
    slangEntries: [],
    slangStoreWritable: true
  };
  if (configStore) deps.configStore = configStore;
  deps.__cfg = cfg;
  deps.__logs = logs;
  deps.__invalidations = () => invalidations;
  return deps;
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
const OTHER_KEYS = ['dsh', 'allow', 'socialV2', 'slang', 'custom', 'consolePort'];

test('roles/limit 注入路径：read→backup→write 并保留其他字段', async () => {
  const initial = baseConfig();
  const store = createConfigStore(initial);
  const deps = makeRolesDeps({ configStore: store });
  const router = createRouter();
  registerRolesRoutes(router.on, deps);
  const res = await router.call('POST', '/api/roles/limit', { maxInjectChars: 6000 });
  assert.equal(res.status, 200);
  assert.deepEqual(res.payload, { ok: true, maxInjectChars: 6000, limits: { injectMaxChars: 6000 } });
  assert.deepEqual(store.state.calls, ['read', 'backup', 'write']);
  assert.deepEqual(store.state.backups, [initial]);
  const written = store.state.writes[0];
  assert.deepEqual(written.role, { ...initial.role, maxInjectChars: 6000 });
  for (const key of ['dsh', 'allow', 'socialV2', 'slang', 'custom', 'consolePort']) {
    assert.deepEqual(written[key], initial[key], '字段被保留: ' + key);
  }
  assert.deepEqual(store.state.disk, written);
  assert.deepEqual(deps.__cfg.role, { maxInjectChars: 6000, name: 'preset-role' });
  assert.deepEqual(deps.__cfg.slang, { enabled: true, injectMax: 8 });
  assert.equal(deps.__cfg.other, 'unchanged');
  assert.equal(deps.roleInjectMaxChars, 6000);
  assert.equal(deps.__logs.length, 1);
  assert.match(deps.__logs[0], /6000/);
});

test('roles/limit 注入路径 write 失败：500、内存与磁盘不变、已先备份', async () => {
  const initial = baseConfig();
  const store = createConfigStore(initial);
  const deps = makeRolesDeps({ configStore: store });
  const before = clone(deps.__cfg);
  store.failNext('write');
  const router = createRouter();
  registerRolesRoutes(router.on, deps);
  const res = await router.call('POST', '/api/roles/limit', { maxInjectChars: 6000 });
  assert.equal(res.status, 500);
  assert.equal(res.payload.ok, false);
  assert.match(res.payload.error, /写入失败/);
  assert.deepEqual(store.state.calls, ['read', 'backup', 'write']);
  assert.equal(store.state.backups.length, 1);
  assert.equal(store.state.writes.length, 0);
  assert.deepEqual(store.state.disk, initial);
  assert.deepEqual(deps.__cfg, before);
  assert.equal(deps.roleInjectMaxChars, 4000);
  assert.equal(deps.__logs.length, 0);
});

test('roles/limit 注入路径 backup 失败：不调用 write、内存不变', async () => {
  const initial = baseConfig();
  const store = createConfigStore(initial);
  const deps = makeRolesDeps({ configStore: store });
  const before = clone(deps.__cfg);
  store.failNext('backup');
  const router = createRouter();
  registerRolesRoutes(router.on, deps);
  const res = await router.call('POST', '/api/roles/limit', { maxInjectChars: 6000 });
  assert.equal(res.status, 500);
  assert.equal(res.payload.ok, false);
  assert.deepEqual(store.state.calls, ['read', 'backup']);
  assert.equal(store.state.writes.length, 0);
  assert.deepEqual(store.state.disk, initial);
  assert.deepEqual(deps.__cfg, before);
  assert.equal(deps.roleInjectMaxChars, 4000);
  assert.equal(deps.__logs.length, 0);
});

test('roles/limit 注入路径 read 失败：不 backup/write、内存不变', async () => {
  const initial = baseConfig();
  const store = createConfigStore(initial);
  const deps = makeRolesDeps({ configStore: store });
  const before = clone(deps.__cfg);
  store.failNext('read');
  const router = createRouter();
  registerRolesRoutes(router.on, deps);
  const res = await router.call('POST', '/api/roles/limit', { maxInjectChars: 6000 });
  assert.equal(res.status, 500);
  assert.equal(res.payload.ok, false);
  assert.deepEqual(store.state.calls, ['read']);
  assert.equal(store.state.backups.length, 0);
  assert.equal(store.state.writes.length, 0);
  assert.deepEqual(store.state.disk, initial);
  assert.deepEqual(deps.__cfg, before);
  assert.equal(deps.roleInjectMaxChars, 4000);
  assert.equal(deps.__logs.length, 0);
});

test('roles/limit 无注入旧路径：readConfigObject/atomicWriteJson 行为保持', async () => {
  const legacy = { reads: [], writes: [], file: baseConfig() };
  const deps = makeRolesDeps({ legacy });
  const router = createRouter();
  registerRolesRoutes(router.on, deps);
  const res = await router.call('POST', '/api/roles/limit', { maxInjectChars: 9000 });
  assert.equal(res.status, 200);
  assert.equal(res.payload.ok, true);
  assert.deepEqual(legacy.reads, [CONFIG_FILE]);
  assert.equal(legacy.writes.length, 1);
  assert.equal(legacy.writes[0].file, CONFIG_FILE);
  const written = legacy.writes[0].data;
  assert.deepEqual(written.role, { ...legacy.file.role, maxInjectChars: 9000 });
  for (const key of ['dsh', 'allow', 'socialV2', 'slang', 'custom', 'consolePort']) {
    assert.deepEqual(written[key], legacy.file[key], '字段被保留: ' + key);
  }
  assert.deepEqual(deps.__cfg.role, { maxInjectChars: 9000, name: 'preset-role' });
  assert.equal(deps.roleInjectMaxChars, 9000);
  assert.equal(deps.__logs.length, 1);
});

test('roles/limit 旧路径写失败不污染内存', async () => {
  const legacy = { reads: [], writes: [], file: baseConfig(), failWrite: true };
  const deps = makeRolesDeps({ legacy });
  const before = clone(deps.__cfg);
  const router = createRouter();
  registerRolesRoutes(router.on, deps);
  const res = await router.call('POST', '/api/roles/limit', { maxInjectChars: 9000 });
  assert.equal(res.status, 500);
  assert.equal(res.payload.ok, false);
  assert.match(res.payload.error, /写入失败/);
  assert.deepEqual(legacy.reads, [CONFIG_FILE]);
  assert.equal(legacy.writes.length, 0);
  assert.deepEqual(deps.__cfg, before);
  assert.equal(deps.roleInjectMaxChars, 4000);
  assert.equal(deps.__logs.length, 0);
});

const EXPECTED_MERGED_SLANG = {
  enabled: false,
  injectMax: 30,
  learnerPreset: 'p-new',
  workspaceTitle: 'QQ 黑话学习',
  extra: 'keep-slang',
  extractMinMessages: 1,
  extractCooldownMs: 0,
  autoResearch: false,
  inferenceThresholds: [1, 2, 4, 8]
};

test('slang/config 注入路径：read→backup→write、规范化并保留其他字段', async () => {
  const initial = baseConfig();
  const store = createConfigStore(initial);
  const deps = makeSlangDeps({ configStore: store });
  const router = createRouter();
  registerSlangRoutes(router.on, deps);
  const res = await router.call('POST', '/api/slang/config', {
    enabled: false,
    extractMinMessages: '0',
    extractCooldownMs: '-5',
    injectMax: 99,
    autoResearch: 'true',
    learnerPreset: '  p-new  ',
    workspaceTitle: '   ',
    inferenceThresholds: '8, 2, 2, 4 abc'
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.payload, { ok: true, config: EXPECTED_MERGED_SLANG });
  assert.deepEqual(store.state.calls, ['read', 'backup', 'write']);
  assert.deepEqual(store.state.backups, [initial]);
  const written = store.state.writes[0];
  assert.deepEqual(written.slang, EXPECTED_MERGED_SLANG);
  for (const key of ['dsh', 'allow', 'socialV2', 'role', 'custom', 'consolePort']) {
    assert.deepEqual(written[key], initial[key], '字段被保留: ' + key);
  }
  assert.deepEqual(store.state.disk, written);
  assert.deepEqual(deps.__cfg.slang, EXPECTED_MERGED_SLANG);
  assert.deepEqual(deps.__cfg.role, { maxInjectChars: 4000 });
  assert.equal(deps.__invalidations(), 1);
  assert.equal(deps.__logs.length, 2);
  assert.match(deps.__logs[0], /preset 已变更/);
});

test('slang/config 注入路径 write 失败：500、不污染 cfg.slang、不重置会话', async () => {
  const initial = baseConfig();
  const store = createConfigStore(initial);
  const deps = makeSlangDeps({ configStore: store });
  const before = clone(deps.__cfg);
  store.failNext('write');
  const router = createRouter();
  registerSlangRoutes(router.on, deps);
  const res = await router.call('POST', '/api/slang/config', { injectMax: 12, learnerPreset: 'p-new' });
  assert.equal(res.status, 500);
  assert.equal(res.payload.ok, false);
  assert.match(res.payload.error, /写入失败/);
  assert.deepEqual(store.state.calls, ['read', 'backup', 'write']);
  assert.equal(store.state.writes.length, 0);
  assert.deepEqual(store.state.disk, initial);
  assert.deepEqual(deps.__cfg, before);
  assert.equal(deps.__invalidations(), 0);
  assert.equal(deps.__logs.length, 0);
});

test('slang/config 注入路径 backup 失败：不调用 write、内存不变', async () => {
  const initial = baseConfig();
  const store = createConfigStore(initial);
  const deps = makeSlangDeps({ configStore: store });
  const before = clone(deps.__cfg);
  store.failNext('backup');
  const router = createRouter();
  registerSlangRoutes(router.on, deps);
  const res = await router.call('POST', '/api/slang/config', { injectMax: 12 });
  assert.equal(res.status, 500);
  assert.equal(res.payload.ok, false);
  assert.deepEqual(store.state.calls, ['read', 'backup']);
  assert.equal(store.state.writes.length, 0);
  assert.deepEqual(store.state.disk, initial);
  assert.deepEqual(deps.__cfg, before);
  assert.equal(deps.__invalidations(), 0);
  assert.equal(deps.__logs.length, 0);
});

test('slang/config 注入路径 read 失败：500 且无副作用', async () => {
  const initial = baseConfig();
  const store = createConfigStore(initial);
  const deps = makeSlangDeps({ configStore: store });
  const before = clone(deps.__cfg);
  store.failNext('read');
  const router = createRouter();
  registerSlangRoutes(router.on, deps);
  const res = await router.call('POST', '/api/slang/config', { injectMax: 12 });
  assert.equal(res.status, 500);
  assert.equal(res.payload.ok, false);
  assert.deepEqual(store.state.calls, ['read']);
  assert.equal(store.state.backups.length, 0);
  assert.equal(store.state.writes.length, 0);
  assert.deepEqual(store.state.disk, initial);
  assert.deepEqual(deps.__cfg, before);
  assert.equal(deps.__invalidations(), 0);
  assert.equal(deps.__logs.length, 0);
});

test('slang/config 注入路径仅 workspaceTitle 变更也触发会话重置', async () => {
  const store = createConfigStore(baseConfig());
  const deps = makeSlangDeps({ configStore: store });
  const router = createRouter();
  registerSlangRoutes(router.on, deps);
  const res = await router.call('POST', '/api/slang/config', { workspaceTitle: '新标题' });
  assert.equal(res.status, 200);
  assert.equal(res.payload.ok, true);
  assert.equal(res.payload.config.workspaceTitle, '新标题');
  assert.equal(res.payload.config.learnerPreset, 'p-old');
  assert.equal(res.payload.config.extra, 'keep-slang');
  assert.equal(deps.__invalidations(), 1);
  assert.equal(deps.__logs.length, 2);
  assert.match(deps.__logs[0], /工作区名已变更/);
  assert.equal(store.state.writes[0].slang.workspaceTitle, '新标题');
  for (const key of ['dsh', 'allow', 'socialV2', 'role', 'custom', 'consolePort']) {
    assert.deepEqual(store.state.writes[0][key], baseConfig()[key], '字段被保留: ' + key);
  }
});

test('slang/config 注入路径 preset 与标题未变时不重置会话', async () => {
  const store = createConfigStore(baseConfig());
  const deps = makeSlangDeps({ configStore: store });
  const router = createRouter();
  registerSlangRoutes(router.on, deps);
  const res = await router.call('POST', '/api/slang/config', { injectMax: 10 });
  assert.equal(res.status, 200);
  assert.equal(res.payload.config.injectMax, 10);
  assert.equal(res.payload.config.learnerPreset, 'p-old');
  assert.equal(res.payload.config.workspaceTitle, '旧标题');
  assert.equal(deps.__invalidations(), 0);
  assert.equal(deps.__logs.length, 1);
});

test('slang/config 无注入旧路径：readConfigObject/atomicWriteJson 行为保持', async () => {
  const legacy = { reads: [], writes: [], file: baseConfig() };
  const deps = makeSlangDeps({ legacy });
  const router = createRouter();
  registerSlangRoutes(router.on, deps);
  const res = await router.call('POST', '/api/slang/config', { injectMax: 5 });
  assert.equal(res.status, 200);
  assert.equal(res.payload.ok, true);
  assert.deepEqual(legacy.reads, [CONFIG_FILE]);
  assert.equal(legacy.writes.length, 1);
  assert.equal(legacy.writes[0].file, CONFIG_FILE);
  const written = legacy.writes[0].data;
  assert.equal(written.slang.injectMax, 5);
  assert.equal(written.slang.extra, 'keep-slang');
  assert.equal(written.slang.learnerPreset, 'p-old');
  for (const key of ['dsh', 'allow', 'socialV2', 'role', 'custom', 'consolePort']) {
    assert.deepEqual(written[key], legacy.file[key], '字段被保留: ' + key);
  }
  assert.equal(deps.__cfg.slang.injectMax, 5);
  assert.equal(deps.__cfg.slang.extra, 'keep-slang');
  assert.equal(deps.__invalidations(), 0);
});

test('slang/config 旧路径写失败不污染内存', async () => {
  const legacy = { reads: [], writes: [], file: baseConfig(), failWrite: true };
  const deps = makeSlangDeps({ legacy });
  const before = clone(deps.__cfg);
  const router = createRouter();
  registerSlangRoutes(router.on, deps);
  const res = await router.call('POST', '/api/slang/config', { injectMax: 5, learnerPreset: 'p-new' });
  assert.equal(res.status, 500);
  assert.equal(res.payload.ok, false);
  assert.match(res.payload.error, /写入失败/);
  assert.deepEqual(legacy.reads, [CONFIG_FILE]);
  assert.equal(legacy.writes.length, 0);
  assert.deepEqual(deps.__cfg, before);
  assert.equal(deps.__invalidations(), 0);
  assert.equal(deps.__logs.length, 0);
});

test('冻结 config.js 与同一 configStore 协同：写入可读、乐观锁与字段保留', async () => {
  const initial = baseConfig();
  const store = createConfigStore(initial);
  const rolesDeps = makeRolesDeps({ configStore: store });
  const slangDeps = makeSlangDeps({ configStore: store });
  const cfg = {
    dsh: { baseUrl: 'http://dsh.local', authToken: 'synthetic-token' },
    consolePort: 7799,
    role: { name: 'preset-role', maxInjectChars: 4000, extra: 'keep-role' },
    slang: { enabled: true, injectMax: 8, learnerPreset: 'p-old', workspaceTitle: '旧标题' },
    allow: { groups: ['10001'] },
    socialV2: { enabled: true },
    custom: { nested: { a: 1 } }
  };
  let roleLimitSync = 0;
  const configDeps = {
    CONFIG_DOCS: {},
    configStore: store,
    cfg,
    isDeepStrictEqual,
    loadConfig: (next) => clone(next),
    refreshAllDefaultWakeConfigsV2: () => {},
    reconcileSessionPolicies: () => {},
    setSocialPaused: () => {},
    log: () => {},
    updateRoleLimit: (value) => { roleLimitSync = value; }
  };
  const router = createRouter();
  registerConfigRoutes(router.on, configDeps);
  registerRolesRoutes(router.on, rolesDeps);
  registerSlangRoutes(router.on, slangDeps);

  const roleRes = await router.call('POST', '/api/roles/limit', { maxInjectChars: 6000 });
  assert.equal(roleRes.status, 200);
  const slangRes = await router.call('POST', '/api/slang/config', { injectMax: 12 });
  assert.equal(slangRes.status, 200);

  const raw1 = await router.call('GET', '/api/config/raw', undefined);
  assert.equal(raw1.status, 200);
  assert.equal(raw1.payload.ok, true);
  assert.deepEqual(raw1.payload.needRestart, []);
  const config1 = raw1.payload.config;
  assert.equal(config1.role.maxInjectChars, 6000);
  assert.equal(config1.role.name, 'preset-role');
  assert.equal(config1.role.extra, 'keep-role');
  assert.equal(config1.slang.injectMax, 12);
  assert.equal(config1.slang.learnerPreset, 'p-old');
  assert.equal(config1.slang.extra, 'keep-slang');
  assert.deepEqual(config1.custom, { nested: { a: 1 } });
  assert.deepEqual(config1.dsh, initial.dsh);

  const staleRes = await router.call('POST', '/api/config/raw', {
    revision: 'r-stale',
    config: { ...clone(config1), custom: { nested: { a: 2 } } }
  });
  assert.equal(staleRes.status, 409);
  assert.equal(staleRes.payload.code, 'config_conflict');
  assert.deepEqual(store.state.disk.custom, { nested: { a: 1 } });

  const nextConfig = clone(config1);
  nextConfig.custom = { nested: { a: 2 } };
  nextConfig.role.maxInjectChars = 7000;
  nextConfig.slang.injectMax = 15;
  const saveRes = await router.call('POST', '/api/config/raw', {
    revision: raw1.payload.revision,
    config: nextConfig
  });
  assert.equal(saveRes.status, 200);
  assert.equal(saveRes.payload.ok, true);
  assert.equal(store.state.disk.custom.nested.a, 2);
  assert.equal(store.state.disk.role.maxInjectChars, 7000);
  assert.equal(store.state.disk.role.extra, 'keep-role');
  assert.equal(store.state.disk.slang.injectMax, 15);
  assert.equal(store.state.disk.slang.extra, 'keep-slang');
  assert.equal(cfg.role.maxInjectChars, 7000);
  assert.equal(cfg.slang.injectMax, 15);
  assert.equal(roleLimitSync, 7000);

  const raw2 = await router.call('GET', '/api/config/raw', undefined);
  assert.equal(raw2.payload.config.custom.nested.a, 2);
  assert.equal(raw2.payload.config.role.maxInjectChars, 7000);
  assert.equal(raw2.payload.config.slang.injectMax, 15);
  assert.notEqual(raw2.payload.revision, raw1.payload.revision);
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    process.stdout.write('PASS ' + name + '\n');
  } catch (error) {
    failed += 1;
    process.stdout.write('FAIL ' + name + '\n');
    process.stdout.write(String(error && error.stack ? error.stack : error) + '\n');
  }
}
process.stdout.write('\n' + (tests.length - failed) + '/' + tests.length + ' passed\n');
if (failed) process.exitCode = 1;
