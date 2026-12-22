import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 底层与 CLI 的区别（本回归专门覆盖前者容易漏掉的最后一道门）：
// · 底层 DispatchFiles.snapshot / review / verify 会刻意采用派工时保留的
//   support-original 冻结原件；作业目录里的 support 副本被改动只标记为
//   tampered，不进入交付 diff，也不会让 verify 失败。直接调用底层 files.apply
//   时它同样只合入 snapshot.changes，不会检查 support 副本。
// · 真正的 CLI scripts/dsh-dispatch.mjs apply 会在写主工作区前重新生成快照，
//   并调用共享的 assertApplyAcceptance；support.current !== original 时必须抛出
//   「只读依赖发生修改」，在 files.apply 之前终止。本回归启动真实 CLI 子进程，
//   用模块加载钩子把 DSH transport 换成纯本地模拟实现，不连接真实 DSH 或网络。

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRATCH_ROOT = path.join(ROOT, '.dispatch-tmp');
const FROZEN = [
  'package.json',
  'scripts/dsh-dispatch.mjs',
  'scripts/test-dsh-dispatch.mjs',
  'src/dsh-auto-route.mjs',
  'src/dsh-client.js',
  'src/dsh-dispatch-files.mjs',
  'src/dsh-dispatch.mjs',
  'src/dsh-endpoint.js',
  'src/dsh-turn-collector.js'
];
// 隔离夹具只复制运行 CLI 所需的冻结源码；不复制真实配置、状态或
// dsh-client.js / dsh-endpoint.js，避免测试意外加载真实传输层。
const FIXTURE_SOURCES = [
  'package.json',
  'scripts/dsh-dispatch.mjs',
  'src/dsh-auto-route.mjs',
  'src/dsh-dispatch-files.mjs',
  'src/dsh-dispatch.mjs'
];
const MAIN_ORIGINAL = 'export const main = 1;\n';
const MAIN_CHANGED = 'export const main = 2;\n';
const VALUE_ORIGINAL = 'export const value = 1;\n';
const VALUE_TAMPERED = 'export const value = 99;\n';
const CHECK_SOURCE = [
  "import assert from 'node:assert/strict';",
  "import { main } from './fixture-main.mjs';",
  'assert.equal(main, 2);',
  ''
].join('\n');
const SUPPORT_TEST_SOURCE = [
  "import assert from 'node:assert/strict';",
  "import { value } from './fixture-value.mjs';",
  '// verify 在冻结快照中运行：这里必须读到冻结原件 value=1，而不是作业副本 99。',
  'assert.equal(value, 1);',
  ''
].join('\n');

const MOCK_TRANSPORT = [
  "import fs from 'node:fs';",
  '',
  "const route = { provider: 'fixture', model: 'fixture-model' };",
  'const log = (method, payload) => {',
  '  const target = process.env.FIXTURE_DSH_LOG;',
  "  if (target) fs.appendFileSync(target, JSON.stringify({ method, payload }) + '\\n');",
  '};',
  '',
  'export async function probeDshBaseUrl(baseUrl) {',
  "  log('transport/probe', { baseUrl });",
  '  return true;',
  '}',
  'export async function discoverDshBaseUrl() {',
  "  throw new Error('模拟 DSH transport 不应扫描真实本机端口');",
  '}',
  'export class NodeApiClient {',
  '  constructor(baseUrl, timeoutMs, auth) {',
  "    if (auth && Object.keys(auth).length) throw new Error('模拟 transport 不接受真实鉴权凭据');",
  "    log('transport/construct', { baseUrl, timeoutMs });",
  '  }',
  '  async callUnary(method, payload, signal) {',
  '    log(method, payload);',
  '    signal?.throwIfAborted();',
  '    let value;',
  '    switch (method) {',
  "      case 'session/modelCatalog': value = { default: route }; break;",
  "      case 'agentPresets/list': value = { presets: [{ id: 'standard' }, { id: 'ptc' }, { id: 'ops-ptc' }] }; break;",
  "      case 'workspace/create': value = { created: true, workspace: { workspaceId: 'fixture-workspace', title: payload?.path, sessionIds: [] } }; break;",
  "      case 'workspace/rename': value = { workspace: { workspaceId: 'fixture-workspace', title: payload?.title } }; break;",
  "      case 'session/create': value = { sessionId: payload.sessionId, agentPreset: payload.agentPreset }; break;",
  "      case 'session/rename': value = {}; break;",
  "      case 'session/projections': value = { values: { modelSelection: { next: route } } }; break;",
  "      case 'session/prompt': value = { accepted: true }; break;",
  "      case 'session/state': value = { cursor: 2, running: false, queue: [] }; break;",
  "      case 'session/page': value = { cursor: 2, hasMore: false, records: [",
  "        { event: { seq: 1, type: 'turn/start', data: {} } },",
  "        { event: { seq: 2, type: 'turn/end', data: { reason: { kind: 'completed' } } } }",
  '      ] }; break;',
  "      default: throw new Error('模拟 DSH transport 未实现方法：' + method);",
  '    }',
  "    return { rpcId: 'fixture-rpc', result: { ok: true, value } };",
  '  }',
  '}',
  ''
].join('\n');

const PRELOAD = [
  "import { registerHooks } from 'node:module';",
  "import path from 'node:path';",
  "import { fileURLToPath, pathToFileURL } from 'node:url';",
  '',
  'const dir = path.dirname(fileURLToPath(import.meta.url));',
  "const mock = pathToFileURL(path.join(dir, 'mock-dsh-transport.mjs')).href;",
  'registerHooks({',
  '  resolve(specifier, context, nextResolve) {',
  "    const parent = String(context.parentURL ?? '');",
  "    if ((specifier === './dsh-endpoint.js' || specifier === './dsh-client.js')",
  "      && parent.endsWith('/src/dsh-dispatch.mjs')) {",
  '      return { url: mock, shortCircuit: true };',
  '    }',
  '    return nextResolve(specifier, context);',
  '  }',
  '});',
  ''
].join('\n');

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function childEnv(testDir, base, logFile) {
  const env = {
    ...process.env,
    DSH_BASE_URL: base,
    DSH_HOME: path.join(testDir, 'dsh-home'),
    FIXTURE_DSH_LOG: logFile,
    TMP: path.join(testDir, 'tmp'),
    TEMP: path.join(testDir, 'tmp'),
    TMPDIR: path.join(testDir, 'tmp')
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  for (const key of Object.keys(env)) {
    if (key.startsWith('DSH_') && key !== 'DSH_BASE_URL' && key !== 'DSH_HOME') delete env[key];
  }
  return env;
}

function runCli(fixture, preload, env, args) {
  const result = spawnSync(process.execPath, ['--import', preload, 'scripts/dsh-dispatch.mjs', ...args], {
    cwd: fixture,
    env,
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, 'CLI 被信号中止：' + (result.signal || ''));
  assert.equal(typeof result.status, 'number', 'CLI 未给出退出码：' + result.stderr);
  return result;
}

function jsonEvents(stdout) {
  return stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith('{')).map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      assert.fail('CLI stdout 的 JSON 行无法解析：' + line);
    }
  });
}

function runCliOk(fixture, preload, env, args) {
  const result = runCli(fixture, preload, env, args);
  assert.equal(result.status, 0, 'CLI 失败：' + result.stderr + '\n' + result.stdout);
  return jsonEvents(result.stdout);
}

function readCalls(logFile) {
  if (!fs.existsSync(logFile)) return [];
  return fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
}

function inside(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

test('CLI apply 严格阻止只读副本被改动，原件保持不变', () => {
  fs.mkdirSync(SCRATCH_ROOT, { recursive: true });
  const frozenBefore = new Map(FROZEN.map((name) => [name, sha256(path.join(ROOT, name))]));
  const testDir = fs.mkdtempSync(path.join(SCRATCH_ROOT, 'four-4f-'));
  try {
    const fixture = path.join(testDir, 'fixture');
    fs.mkdirSync(fixture, { recursive: true });
    for (const name of FIXTURE_SOURCES) {
      const target = path.join(fixture, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(ROOT, name), target);
    }
    fs.writeFileSync(path.join(fixture, 'fixture-main.mjs'), MAIN_ORIGINAL);
    fs.writeFileSync(path.join(fixture, 'fixture-check.mjs'), CHECK_SOURCE);
    fs.writeFileSync(path.join(fixture, 'fixture-value.mjs'), VALUE_ORIGINAL);
    fs.writeFileSync(path.join(fixture, 'fixture-support-test.mjs'), SUPPORT_TEST_SOURCE);
    fs.writeFileSync(path.join(testDir, 'mock-dsh-transport.mjs'), MOCK_TRANSPORT);
    fs.writeFileSync(path.join(testDir, 'preload.mjs'), PRELOAD);
    fs.mkdirSync(path.join(testDir, 'tmp'), { recursive: true });
    fs.mkdirSync(path.join(testDir, 'dsh-home'), { recursive: true });

    const base = 'http://127.0.0.1:9';
    const logFile = path.join(testDir, 'dsh-calls.jsonl');
    const preload = pathToFileURL(path.join(testDir, 'preload.mjs')).href;
    const env = childEnv(testDir, base, logFile);

    const started = runCliOk(fixture, preload, env, [
      'start', '--title', '只读副本回归', '--task', '模拟离线派工',
      '--base', base,
      '--file', 'fixture-main.mjs', '--file', 'fixture-check.mjs',
      '--support', 'fixture-value.mjs', '--support', 'fixture-support-test.mjs',
      '--provider', 'fixture', '--model', 'fixture-model'
    ]);
    const created = started.find((entry) => entry.type === 'created');
    const dispatched = started.find((entry) => entry.type === 'dispatched');
    assert.ok(created, 'start 未返回 created 事件');
    assert.ok(dispatched, 'start 未返回 dispatched 事件');
    assert.equal(dispatched.preset, 'ops-ptc');

    const jobId = created.jobId;
    const jobFile = path.join(fixture, 'state', 'dsh-dispatch', jobId, 'job.json');
    const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
    assert.equal(job.sessionReady, true);
    assert.equal(job.messages.every((message) => message.accepted), true);
    assert.ok(inside(testDir, job.workspaceRoot), '共享工作区应位于本次临时目录内：' + job.workspaceRoot);
    const workspace = job.workspace;
    assert.ok(inside(testDir, workspace), '任务工作区应位于本次临时目录内：' + workspace);
    assert.equal(fs.readFileSync(path.join(workspace, 'fixture-main.mjs'), 'utf8'), MAIN_ORIGINAL);
    assert.equal(fs.readFileSync(path.join(workspace, 'fixture-value.mjs'), 'utf8'), VALUE_ORIGINAL);

    const supportOriginal = path.join(fixture, 'state', 'dsh-dispatch', jobId, 'support-original', 'fixture-value.mjs');
    assert.equal(fs.readFileSync(supportOriginal, 'utf8'), VALUE_ORIGINAL);

    const startMethods = readCalls(logFile).map((entry) => entry.method);
    for (const method of [
      'transport/probe', 'session/modelCatalog', 'agentPresets/list', 'workspace/create',
      'workspace/rename', 'session/create', 'session/rename', 'session/projections', 'session/prompt'
    ]) {
      assert.ok(startMethods.includes(method), 'start 未经过模拟 DSH transport：' + method);
    }

    // 模拟 worker：改交付文件，同时改动只读依赖的作业副本。
    fs.writeFileSync(path.join(workspace, 'fixture-main.mjs'), MAIN_CHANGED);
    fs.writeFileSync(path.join(workspace, 'fixture-value.mjs'), VALUE_TAMPERED);

    const reviewed = runCliOk(fixture, preload, env, ['review', jobId, '--base', base]);
    const review = reviewed.find((entry) => entry.type === 'review');
    assert.ok(review, 'review 未返回 review 事件');
    assert.equal(typeof review.digest, 'string');
    assert.deepEqual(review.changes.map((entry) => entry.name), ['fixture-main.mjs']);
    assert.equal(review.support.find((entry) => entry.name === 'fixture-value.mjs')?.tampered, true);
    assert.equal(review.support.find((entry) => entry.name === 'fixture-support-test.mjs')?.tampered, false);
    const patch = fs.readFileSync(review.patch, 'utf8');
    assert.match(patch, /\+export const main = 2;/);
    assert.doesNotMatch(patch, /fixture-value|fixture-support-test|value = 99/);

    // verify 仍按底层语义使用冻结原件：support-test 在冻结快照里读到 value=1。
    // 因而 verify 成功不代表被改动的只读副本获得了合入许可；许可必须由 CLI apply 门禁拒绝。
    const verified = runCliOk(fixture, preload, env, [
      'verify', jobId, '--digest', review.digest, '--base', base,
      '--test', 'fixture-check.mjs', '--test', 'fixture-support-test.mjs'
    ]).find((entry) => entry.type === 'verified');
    assert.ok(verified, 'verify 未返回 verified 事件');
    assert.equal(verified.digest, review.digest);
    assert.deepEqual(verified.tests, ['fixture-check.mjs', 'fixture-support-test.mjs']);
    assert.equal(fs.readFileSync(supportOriginal, 'utf8'), VALUE_ORIGINAL);

    const beforeApply = {
      main: fs.readFileSync(path.join(fixture, 'fixture-main.mjs'), 'utf8'),
      value: fs.readFileSync(path.join(fixture, 'fixture-value.mjs'), 'utf8'),
      check: fs.readFileSync(path.join(fixture, 'fixture-check.mjs'), 'utf8'),
      supportTest: fs.readFileSync(path.join(fixture, 'fixture-support-test.mjs'), 'utf8'),
      supportOriginal: fs.readFileSync(supportOriginal, 'utf8')
    };
    const blocked = runCli(fixture, preload, env, ['apply', jobId, '--digest', review.digest, '--base', base]);
    assert.notEqual(blocked.status, 0, '只读副本被改动时 CLI apply 必须失败');
    assert.match(blocked.stderr, /只读依赖发生修改：fixture-value\.mjs/);

    // 严格阻止：主仓库原件、冻结原件、任务记录都没有任何合入副作用。
    assert.equal(fs.readFileSync(path.join(fixture, 'fixture-main.mjs'), 'utf8'), beforeApply.main);
    assert.equal(fs.readFileSync(path.join(fixture, 'fixture-value.mjs'), 'utf8'), beforeApply.value);
    assert.equal(fs.readFileSync(path.join(fixture, 'fixture-check.mjs'), 'utf8'), beforeApply.check);
    assert.equal(fs.readFileSync(path.join(fixture, 'fixture-support-test.mjs'), 'utf8'), beforeApply.supportTest);
    assert.equal(fs.readFileSync(supportOriginal, 'utf8'), beforeApply.supportOriginal);
    assert.equal(beforeApply.main, MAIN_ORIGINAL);
    assert.equal(beforeApply.value, VALUE_ORIGINAL);
    const afterJob = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
    assert.equal(afterJob.applied, undefined);
    assert.equal(afterJob.applying, undefined);
    assert.equal(afterJob.verified.digest, review.digest);
    assert.equal(fs.readFileSync(path.join(workspace, 'fixture-main.mjs'), 'utf8'), MAIN_CHANGED);
    assert.equal(fs.readFileSync(path.join(workspace, 'fixture-value.mjs'), 'utf8'), VALUE_TAMPERED);

    const allMethods = readCalls(logFile).map((entry) => entry.method);
    assert.ok(allMethods.includes('session/state'));
    assert.ok(allMethods.includes('session/page'));

    for (const name of FROZEN) {
      assert.equal(sha256(path.join(ROOT, name)), frozenBefore.get(name), '测试不应修改冻结文件：' + name);
    }
  } finally {
    if (fs.existsSync(testDir) && path.dirname(testDir) === SCRATCH_ROOT && path.basename(testDir).startsWith('four-4f-')) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  }
});
