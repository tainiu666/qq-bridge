// 离线行为回归：从三个交付测试源码中截取真实夹具创建/清理代码块，注入临时 ROOT、
// 模拟 Client/Transport/HTTP 等依赖后运行，验证正常、关闭失败、执行失败路径：
//   1. 临时夹具建在 <ROOT>/.tmp 下的独立随机目录；
//   2. 每条路径都清理本次夹具，不污染 ROOT、不残留、不碰其他文件。
// 仅使用 Node 内置库与同目录交付文件，不依赖主仓 src、emotion-prune 或 MCP SDK。
// 运行：node --test --test-isolation=none scripts/test-four-4i.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = path.join(ROOT, 'scripts');
const DISPATCH_TMP = path.join(ROOT, '.dispatch-tmp');

function readDelivered(name) {
  return fs.readFileSync(path.join(SCRIPTS, name), 'utf8');
}
function sliceFrom(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `交付源码缺少起始标记：${startMarker}`);
  const end = endMarker === null ? source.length : source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `交付源码缺少结束标记：${endMarker}`);
  return source.slice(start, end);
}
function normalize(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}
const vmAssert = {
  ok: (value, message) => assert.ok(value, message),
  equal: (actual, expected, message) => assert.equal(actual, expected, message),
  match: (actual, pattern, message) => assert.match(actual, pattern, message),
  deepEqual: (actual, expected, message) => assert.deepEqual(normalize(actual), normalize(expected), message)
};
function makeSandbox(workDir, label) {
  const repo = path.join(workDir, `${label}-repo`);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  return { repo, tmpRoot: path.join(repo, '.tmp') };
}
function assertSandboxClean(sandbox, label) {
  const leftovers = fs.readdirSync(sandbox.repo).filter((name) => name !== 'src' && name !== '.tmp');
  assert.deepEqual(leftovers, [], `${label} 不得在 ROOT 留下临时目录：${leftovers.join(', ')}`);
  if (fs.existsSync(sandbox.tmpRoot)) {
    assert.deepEqual(fs.readdirSync(sandbox.tmpRoot), [], `${label} 运行后 .tmp 必须清空`);
  }
}
function assertFixturePath(sandbox, fixture, prefix, label) {
  assert.equal(typeof fixture, 'string', `${label} 必须创建临时夹具`);
  const resolved = path.resolve(fixture);
  assert.equal(path.dirname(resolved), path.resolve(sandbox.tmpRoot), `${label} 夹具必须位于 <ROOT>/.tmp 下：${resolved}`);
  const base = path.basename(resolved);
  assert.ok(base.startsWith(prefix) && base.length > prefix.length, `${label} 夹具名应带独立随机后缀：${base}`);
  assert.equal(fs.existsSync(resolved), false, `${label} 运行后必须删除夹具：${resolved}`);
  return resolved;
}

function checkEmotion(source, workDir) {
  const slice = sliceFrom(source, "test('prune 默认干跑；只有显式 --apply 才在隔离 fixture 里安全写回并留备份', () => {", null);
  const setup = (label, runEmotionPrune) => {
    const sandbox = makeSandbox(workDir, label);
    const created = [];
    const removed = [];
    const fsProbe = {
      ...fs,
      mkdtempSync: (prefix, ...rest) => {
        const dir = fs.mkdtempSync(prefix, ...rest);
        created.push(dir);
        return dir;
      },
      rmSync: (target, ...rest) => {
        removed.push(target);
        return fs.rmSync(target, ...rest);
      }
    };
    let callback;
    vm.runInNewContext(slice, {
      test: (name, fn) => { callback = fn; },
      assert: vmAssert,
      fs: fsProbe,
      path,
      ROOT: sandbox.repo,
      CONV: 'group:prune-fixture',
      NOW: Date.UTC(2026, 9, 26, 12, 0, 0),
      runEmotionPrune
    }, { filename: 'test-emotion-prune.mjs#extracted' });
    assert.equal(typeof callback, 'function', `${label} 应截取到真实测试回调`);
    return { sandbox, created, removed, callback };
  };
  const mockPrune = ({ file, apply }) => {
    const original = fs.readFileSync(file, 'utf8');
    const data = JSON.parse(original);
    const dropKey = Object.keys(data.users).find((key) => key.endsWith('::111'));
    if (!dropKey) return { changed: false, wrote: false };
    if (!apply) return { changed: true, wrote: false };
    fs.writeFileSync(path.join(path.dirname(file), 'emotion.json.bak-20261026-1200'), original);
    delete data.users[dropKey];
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
    return { changed: true, wrote: true };
  };

  const normal = setup('emotion-normal', mockPrune);
  normal.callback();
  assert.equal(normal.created.length, 1, '正常路径应创建一个随机夹具');
  assertFixturePath(normal.sandbox, normal.created[0], 'emotion-prune-', 'emotion 正常路径');
  assert.ok(normal.removed.includes(normal.created[0]), 'emotion 正常路径必须调用清理');
  assertSandboxClean(normal.sandbox, 'emotion 正常路径');
  console.log('  ok emotion-prune: 正常路径夹具在 <ROOT>/.tmp/<随机目录> 创建并清理');

  const failing = setup('emotion-failure', () => { throw new Error('injected prune failure'); });
  assert.throws(() => failing.callback(), /injected prune failure/);
  assert.equal(failing.created.length, 1, '失败路径也应先创建夹具');
  assertFixturePath(failing.sandbox, failing.created[0], 'emotion-prune-', 'emotion 异常路径');
  assert.ok(failing.removed.includes(failing.created[0]), '异常路径也必须经由 finally 清理夹具');
  assertSandboxClean(failing.sandbox, 'emotion 异常路径');
  console.log('  ok emotion-prune: 执行失败路径仍由 finally 清理夹具');
}

function makeDeliveryHarness(workDir, label, { failClose = false } = {}) {
  const slice = sliceFrom(readDelivered('test-qq-delivery-receipts.mjs'), 'async function withMcp(config, run) {', 'function response(data, ok = true) {');
  const sandbox = makeSandbox(workDir, label);
  for (const file of ['mcp-snowluma-safe.js', 'mcp-qq-arguments.js', 'sensitive.js', 'qq-model-view.js', 'meme-wiki.js', 'social-tool-flags.js', 'video-clip.js', 'ffmpeg-run.js', 'resource-budget.js', 'share-card.js']) {
    fs.writeFileSync(path.join(sandbox.repo, 'src', file), '// fixture\n');
  }
  const state = { closeCalls: 0, fixture: null };
  class FixtureClient {
    async connect(transport) {
      state.fixture = transport.options.cwd;
      assert.equal(fs.existsSync(state.fixture), true, `${label} connect 时夹具必须存在`);
      assert.equal(fs.existsSync(path.join(state.fixture, 'config.json')), true, `${label} 应写入隔离 config.json`);
      assert.equal(fs.existsSync(path.join(state.fixture, 'src', 'mcp-snowluma-safe.js')), true, `${label} 应复制 src 到夹具`);
    }
    async close() {
      state.closeCalls += 1;
      assert.equal(fs.existsSync(state.fixture), true, `${label} close 前夹具仍应存在`);
      if (failClose) throw new Error('injected close failure');
    }
  }
  class FixtureTransport {
    constructor(options) { this.options = options; }
  }
  const withMcp = vm.runInNewContext(`(${slice.trim()})`, {
    fs: fsp, path, root: sandbox.repo, tmpRoot: sandbox.tmpRoot,
    Client: FixtureClient, StdioClientTransport: FixtureTransport,
    process: { execPath: process.execPath, env: {} },
    KEY: 'group:456'
  }, { filename: 'test-qq-delivery-receipts.mjs#extracted' });
  assert.equal(typeof withMcp, 'function', `${label} 应截取到真实 withMcp 函数`);
  return { sandbox, state, withMcp };
}

async function checkDelivery(workDir) {
  const normal = makeDeliveryHarness(workDir, 'delivery-normal-1');
  const result = await normal.withMcp({ fixture: true }, async () => {
    assert.equal(fs.existsSync(normal.state.fixture), true, 'run 回调执行时夹具必须存在');
    return 'run-ok';
  });
  assert.equal(result, 'run-ok', 'withMcp 应返回 run 回调结果');
  assert.equal(normal.state.closeCalls, 1, '正常路径必须关闭 client');
  const normalFixture = assertFixturePath(normal.sandbox, normal.state.fixture, 'delivery-mcp-', 'delivery 正常路径');
  assertSandboxClean(normal.sandbox, 'delivery 正常路径');
  console.log('  ok delivery-receipts: 正常路径夹具在 <ROOT>/.tmp/<随机目录> 创建并清理');

  const normal2 = makeDeliveryHarness(workDir, 'delivery-normal-2');
  assert.equal(await normal2.withMcp({}, async () => 'ok-2'), 'ok-2');
  const normalFixture2 = assertFixturePath(normal2.sandbox, normal2.state.fixture, 'delivery-mcp-', 'delivery 正常路径2');
  assertSandboxClean(normal2.sandbox, 'delivery 正常路径2');
  assert.notEqual(path.basename(normalFixture), path.basename(normalFixture2), '两次创建的临时目录名必须互相独立');

  const closeFail = makeDeliveryHarness(workDir, 'delivery-close-fail', { failClose: true });
  assert.equal(await closeFail.withMcp({}, async () => 'still-ok'), 'still-ok', '关闭失败不得阻断结果返回');
  assert.equal(closeFail.state.closeCalls, 1, '关闭失败路径也必须尝试关闭');
  assertFixturePath(closeFail.sandbox, closeFail.state.fixture, 'delivery-mcp-', 'delivery 关闭失败路径');
  assertSandboxClean(closeFail.sandbox, 'delivery 关闭失败路径');
  console.log('  ok delivery-receipts: Client.close 失败时仍清理夹具');

  const runFail = makeDeliveryHarness(workDir, 'delivery-run-fail');
  await assert.rejects(() => runFail.withMcp({}, async () => { throw new Error('injected run failure'); }), /injected run failure/);
  assert.equal(runFail.state.closeCalls, 1, '执行失败路径也必须尝试关闭');
  assertFixturePath(runFail.sandbox, runFail.state.fixture, 'delivery-mcp-', 'delivery 执行失败路径');
  assertSandboxClean(runFail.sandbox, 'delivery 执行失败路径');
  console.log('  ok delivery-receipts: run 抛错时仍清理夹具');
}

async function makeModelViewHarness(workDir, label, { failClose = false, failListTools = false } = {}) {
  const slice = sliceFrom(readDelivered('test-qq-model-view.mjs'), "test('MCP validates/forwards read watermarks and wait purposes against an isolated local API',", null);
  const sandbox = makeSandbox(workDir, label);
  fs.writeFileSync(path.join(sandbox.repo, 'src', 'mcp-snowluma-safe.js'), '// fixture\n');
  const shortMessage = {
    seq: 21, messageId: '-2026', sender: '小明', userId: '10001',
    text: '刚刚那个梗笑死我了', plain: '刚刚那个梗笑死我了', tail: '刚刚那个梗笑死我了',
    quoteTargetIsSelf: false, isOwner: false, ownerLabel: '', isSelf: false,
    media: [], hasMedia: false, forwardIds: [], hasForward: false, time: 1789680000000
  };
  const state = { closeCalls: 0, fixture: null, apiClosed: false, connectionsClosed: false, serverHandler: null };
  class ViewTransport {
    constructor(options) { this.options = options; }
  }
  class ViewClient {
    async connect(transport) {
      state.fixture = transport.options.cwd;
      assert.equal(fs.existsSync(state.fixture), true, `${label} connect 时夹具必须存在`);
      assert.equal(fs.existsSync(path.join(state.fixture, 'config.json')), true, `${label} 应写入隔离 config.json`);
      assert.equal(fs.existsSync(path.join(state.fixture, 'src', 'mcp-snowluma-safe.js')), true, `${label} 应复制 src 到夹具`);
      assert.equal(path.resolve(transport.options.args[0]), path.resolve(state.fixture, 'src', 'mcp-snowluma-safe.js'));
    }
    async listTools() {
      if (failListTools) throw new Error('injected listTools failure');
      const throughSeq = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
      return { tools: [
        { name: 'qq_mark_read', inputSchema: { properties: { throughSeq }, required: [] } },
        { name: 'qq_set_wake_config', inputSchema: { properties: { throughSeq }, required: [] } },
        { name: 'qq_wait_for_messages', inputSchema: { properties: { purpose: { enum: ['messages', 'reply'] } }, required: [] } }
      ] };
    }
    async close() {
      state.closeCalls += 1;
      assert.equal(fs.existsSync(state.fixture), true, `${label} close 前夹具仍应存在`);
      if (failClose) throw new Error('injected close failure');
    }
    async callTool({ name, arguments: args = {} }) {
      const token = args.token;
      const isIndex = (value) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
      const invalid = (message) => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error: message }) }] });
      const valid = (payload) => ({ isError: false, content: [{ type: 'text', text: JSON.stringify(payload) }] });
      const issue = async (url, body) => {
        const raw = body == null ? '' : JSON.stringify(body);
        const req = { url, headers: { 'x-agent-token': token }, async *[Symbol.asyncIterator]() { if (raw) yield raw; } };
        await state.serverHandler(req, { writeHead() {}, end() {} });
      };
      if (name === 'qq_get_unread_messages') {
        if ('afterSeq' in args && !isIndex(args.afterSeq)) return invalid('afterSeq 必须是 0..MAX_SAFE_INTEGER 整数');
        const query = new URLSearchParams({ key: String(args.key) });
        if ('afterSeq' in args) query.set('afterSeq', String(args.afterSeq));
        if ('limit' in args) query.set('limit', String(args.limit));
        await issue(`/api/socialV2/unread?${query}`, null);
        const message = { seq: 21, messageId: '-2026', sender: '小明', userId: '10001', text: shortMessage.text, time: shortMessage.time };
        return valid({ readThroughSeq: 21, messages: [message] });
      }
      if (name === 'qq_wait_for_messages') {
        if ('purpose' in args && !['messages', 'reply'].includes(args.purpose)) return invalid('purpose 必须是 messages 或 reply');
        const body = { key: args.key };
        for (const field of ['purpose', 'timeoutMs', 'minNewMessages', 'quietMs']) {
          if (field in args && args[field] !== undefined) body[field] = args[field];
        }
        await issue('/api/socialV2/wait', body);
        return valid({ ok: true });
      }
      if (name === 'qq_mark_read') {
        if (!isIndex(args.throughSeq)) return invalid('throughSeq 必须是 0..MAX_SAFE_INTEGER 整数');
        await issue('/api/socialV2/mark-read', { key: args.key, throughSeq: args.throughSeq });
        return valid({ ok: true });
      }
      if (name === 'qq_set_wake_config') {
        if ('throughSeq' in args && !isIndex(args.throughSeq)) return invalid('throughSeq 必须是 0..MAX_SAFE_INTEGER 整数');
        const body = { key: args.key, config: args.config };
        if ('throughSeq' in args) body.throughSeq = args.throughSeq;
        await issue('/api/socialV2/wake-config', body);
        return valid({ ok: true });
      }
      throw new Error(`unexpected tool ${name}`);
    }
  }
  const httpMock = {
    createServer(handler) {
      state.serverHandler = handler;
      return {
        once() {},
        listen(port, host, callback) { callback(); },
        address() { return { port: 43123 }; },
        closeAllConnections() { state.connectionsClosed = true; },
        close(callback) { state.apiClosed = true; if (typeof callback === 'function') callback(); }
      };
    }
  };
  let callback;
  vm.runInNewContext(slice, {
    test: (name, options, fn) => { callback = typeof options === 'function' ? options : fn; },
    assert: vmAssert,
    fs: fsp,
    http: httpMock,
    path,
    ROOT: sandbox.repo,
    shortMessage,
    Client: ViewClient,
    StdioClientTransport: ViewTransport,
    mcpFixtureSkip: '',
    process: { execPath: process.execPath },
    URL
  }, { filename: 'test-qq-model-view.mjs#extracted' });
  assert.equal(typeof callback, 'function', `${label} 应截取到真实 MCP 测试回调`);
  let error = null;
  try { await callback(); } catch (caught) { error = caught; }
  return { sandbox, state, error };
}

async function checkModelView(workDir) {
  const normal = await makeModelViewHarness(workDir, 'model-view-normal');
  assert.equal(normal.error, null, `正常路径不应报错：${normal.error?.stack ?? ''}`);
  assert.equal(normal.state.closeCalls, 1, '正常路径必须关闭 client');
  assert.equal(normal.state.apiClosed, true, '正常路径必须关闭隔离 API');
  assert.equal(normal.state.connectionsClosed, true, '正常路径必须断开隔离 API 连接');
  const normalFixture = assertFixturePath(normal.sandbox, normal.state.fixture, 'model-view-test-', 'model-view 正常路径');
  assertSandboxClean(normal.sandbox, 'model-view 正常路径');
  console.log('  ok qq-model-view: 正常路径夹具在 <ROOT>/.tmp/<随机目录> 创建并清理');

  const closeFail = await makeModelViewHarness(workDir, 'model-view-close-fail', { failClose: true });
  assert.equal(closeFail.error, null, `关闭失败必须被清理逻辑吞掉：${closeFail.error?.stack ?? ''}`);
  assert.equal(closeFail.state.closeCalls, 1, '关闭失败路径也必须尝试关闭 client');
  assert.equal(closeFail.state.apiClosed, true, '关闭失败路径仍必须关闭隔离 API');
  const closeFailFixture = assertFixturePath(closeFail.sandbox, closeFail.state.fixture, 'model-view-test-', 'model-view 关闭失败路径');
  assertSandboxClean(closeFail.sandbox, 'model-view 关闭失败路径');
  assert.notEqual(path.basename(normalFixture), path.basename(closeFailFixture), '两次创建的临时目录名必须互相独立');
  console.log('  ok qq-model-view: Client.close 失败时仍清理夹具');

  const listFail = await makeModelViewHarness(workDir, 'model-view-listtools-fail', { failListTools: true });
  assert.ok(listFail.error, 'listTools 注入失败应向外抛出');
  assert.match(String(listFail.error.message), /injected listTools failure/);
  assert.equal(listFail.state.closeCalls, 1, '执行失败路径也必须尝试关闭 client');
  assert.equal(listFail.state.apiClosed, true, '执行失败路径仍必须关闭隔离 API');
  assertFixturePath(listFail.sandbox, listFail.state.fixture, 'model-view-test-', 'model-view 执行失败路径');
  assertSandboxClean(listFail.sandbox, 'model-view 执行失败路径');
  console.log('  ok qq-model-view: 执行失败路径仍清理夹具');
}

test('临时夹具位于 <ROOT>/.tmp 独立随机目录，正常/关闭失败/执行失败路径都清理', async () => {
  const hadDispatchTmp = fs.existsSync(DISPATCH_TMP);
  fs.mkdirSync(DISPATCH_TMP, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(DISPATCH_TMP, 'four-4i-'));
  try {
    checkEmotion(readDelivered('test-emotion-prune.mjs'), workDir);
    await checkDelivery(workDir);
    await checkModelView(workDir);
    console.log('PASS test-four-4i: 三个交付测试源码的真实夹具代码均在 <ROOT>/.tmp/<随机目录> 创建并清理');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    if (!hadDispatchTmp) {
      try { fs.rmdirSync(DISPATCH_TMP); } catch {}
    }
  }
});
