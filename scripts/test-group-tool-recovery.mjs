// 离线回归：群聊工具令牌绑定、请求生命周期、结构化解错、有限退避与幂等保护。
// 不连接正式 QQ / DSH：在 .dispatch-tmp 搭隔离夹具（桩模块 + 假桥接 HTTP 服务）运行。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = path.join(ROOT, '.dispatch-tmp');
const FIXTURE = path.join(TMP, `group-tool-recovery-${process.pid}`);
const SELF_KEY = 'group:456';
const CONSOLE_TOKEN = 'fixture-console-token-00000000';

const server = http.createServer((req, res) => {
  if (req.headers['x-console-token'] !== CONSOLE_TOKEN) { res.writeHead(403); res.end(); return; }
  let raw = '';
  req.setEncoding('utf8');
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
    requests.push({ url: req.url, method: req.method, headers: req.headers, body });
    let out;
    try { out = respond(req, body); } catch (error) { out = { status: 500, body: { ok: false, error: String(error) } }; }
    const status = out.status ?? 200;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out.body ?? {}));
  });
});
let requests = [];
let respond = () => ({ status: 200, body: { ok: true } });
const reset = (fn, results = []) => {
  requests = [];
  const queue = [...results];
  respond = (req, body) => {
    const r = queue.shift();
    return typeof r === 'function' ? r(req, body) : (r ?? fn?.(req, body) ?? { status: 500, body: { error: 'unexpected fixture request' } });
  };
};

const stubFiles = {
  'package.json': JSON.stringify({ type: 'module' }),
  'src/sensitive.js': 'export const SENSITIVE_RE = /x/;',
  'src/qq-model-view.js': 'export function serializeModelData(value) { return JSON.stringify(value); }',
  'src/social-tool-flags.js': [
    'export const VOICE_INPUT_TOOLS = [];',
    'export const VOICE_OUTPUT_TOOLS = [];',
    'export function normalizeSocialToolFlags(v) { return v ?? {}; }',
    'export function isVoiceOutputEnabled() { return false; }',
    'export function isSocialToolEnabled() { return true; }'
  ].join('\n'),
  'src/video-clip.js': 'export const VIDEO_CLIP_LIMITS = {};',
  'src/meme-wiki.js': [
    'export async function addMemeWiki() { return {}; }',
    'export async function countMemeWiki() { return 0; }',
    'export async function ensureMemeWikiDb() { return {}; }',
    'export async function logMemeMiss() { return {}; }',
    'export async function searchMemeWiki() { return []; }'
  ].join('\n'),
  'src/mcp-qq-arguments.js': [
    'export class ArgumentNormalizationError extends Error {}',
    'export const TOOL_ARGUMENT_ALIASES = {};',
    `export function canonicalKey(value) { return String(value ?? '').trim(); }`,
    'export function normalizeToolArguments(_name, args) { return { ...(args || {}) }; }',
    'export function normalizeWakeArguments(value) { return value; }',
    'export function prepareToolInputSchema(schema) { return { shape: schema || {}, required: [] }; }'
  ].join('\n'),
  'node_modules/zod/package.json': JSON.stringify({ name: 'zod', type: 'module', main: 'index.js' }),
  'node_modules/zod/index.js': [
    'function node(type) {',
    '  const n = { _type: type };',
    '  return new Proxy(n, {',
    '    get(target, prop) {',
    '      if (prop === "shape" || prop === "_type") return target[prop];',
    '      if (prop === "then") return undefined;',
    '      return () => new Proxy(target, this);',
    '    }',
    '  });',
    '}',
    'export const z = {',
    '  string: () => node("string"), number: () => node("number"), boolean: () => node("boolean"),',
    '  union: () => node("union"), array: () => node("array"), enum: () => node("enum"),',
    '  object: (shape = {}) => { const n = node("object"); n.shape = shape; return n; },',
    '  record: () => node("record"), literal: () => node("literal")',
    '};'
  ].join('\n'),
  'node_modules/@modelcontextprotocol/sdk/package.json': JSON.stringify({ name: '@modelcontextprotocol/sdk', type: 'module' }),
  'node_modules/@modelcontextprotocol/sdk/server/mcp.js': [
    'export class McpServer {',
    '  constructor() {}',
    '  async connect() {}',
    '  registerTool(name, def, handler) {',
    '    globalThis.__DSH_TEST_TOOLS__.set(name, { description: def.description, schema: def.inputSchema, handler });',
    '    return { name };',
    '  }',
    '}'
  ].join('\n'),
  'node_modules/@modelcontextprotocol/sdk/server/stdio.js': 'export class StdioServerTransport {}',
  'runner.mjs': [
    "import readline from 'node:readline';",
    'globalThis.__DSH_TEST_TOOLS__ = new Map();',
    "await import('./src/mcp-snowluma-safe.js');",
    'const rl = readline.createInterface({ input: process.stdin });',
    'console.log(JSON.stringify({ id: 0, ok: true }));',
    'rl.on("line", async (line) => {',
    '  let msg; try { msg = JSON.parse(line); } catch { return; }',
    '  try {',
    '    const tool = globalThis.__DSH_TEST_TOOLS__.get(msg.name);',
    '    if (!tool) throw new Error("未注册工具: " + msg.name);',
    '    const result = await tool.handler(msg.args || {});',
    '    process.stdout.write(JSON.stringify({ id: msg.id, ok: true, result }) + "\\n");',
    '  } catch (error) {',
    '    process.stdout.write(JSON.stringify({ id: msg.id, ok: false, error: String(error?.stack || error) }) + "\\n");',
    '  }',
    '});'
  ].join('\n')
};

function writeFixture(port) {
  fs.rmSync(FIXTURE, { recursive: true, force: true });
  for (const [rel, content] of Object.entries(stubFiles)) {
    const target = path.join(FIXTURE, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  fs.mkdirSync(path.join(FIXTURE, 'src'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), path.join(FIXTURE, 'src', 'mcp-snowluma-safe.js'));
  fs.writeFileSync(path.join(FIXTURE, 'config.json'), JSON.stringify({ consolePort: port, consoleToken: CONSOLE_TOKEN }));
}

function startChild(selfKey = SELF_KEY) {
  const child = spawn(process.execPath, [path.join(FIXTURE, 'runner.mjs')], {
    cwd: FIXTURE,
    env: { ...process.env, QQ_BRIDGE_SELF_KEY: selfKey, QQ_BRIDGE_SELF_KEY_TEST: '' },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const pending = new Map();
  let nextId = 1;
  child.once('exit', (code, signal) => {
    for (const entry of pending.values()) entry.reject(new Error(`MCP 夹具退出 code=${code} signal=${signal}: ${stderr}`));
    pending.clear();
  });
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok) entry.resolve(msg.result); else entry.reject(new Error(msg.error + '\n' + stderr));
  });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MCP 夹具启动超时: ' + stderr)), 8000);
    pending.set(0, {
      resolve() { clearTimeout(timer); resolve(); },
      reject(error) { clearTimeout(timer); reject(error); }
    });
  });
  const call = (name, args = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ id, name, args }) + '\n');
  });
  const close = async () => {
    try { child.stdin.end(); } catch {}
    await new Promise((resolve) => { child.once('exit', resolve); setTimeout(() => { try { child.kill(); } catch {} resolve(); }, 1500).unref?.(); });
  };
  return { ready, call, close };
}

const parsePayload = (result) => {
  assert.equal(result?.content?.[0]?.type, 'text', '工具结果必须是文本');
  const text = result.content[0].text;
  const idx = text.indexOf('{');
  assert.ok(idx >= 0, '应为 JSON: ' + text);
  return JSON.parse(text.slice(idx));
};

let failures = 0;
let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
writeFixture(port);
const child = startChild();

try {
  await test('token 绑定：旧 token 调用改用本会话可信令牌，不再 403', async () => {
    reset((req) => ({ status: 200, body: { ok: true, messages: [] } }));
    const first = await child.call('qq_get_unread_messages', { key: SELF_KEY, token: 'T2' });
    assert.equal(first.isError, undefined);
    assert.equal(requests[0].headers['x-agent-token'], 'T2');
    reset((req) => ({ status: 200, body: { ok: true, messages: [] } }));
    const stale = await child.call('qq_get_unread_messages', { key: SELF_KEY, token: 'T1' });
    assert.equal(stale.isError, undefined, JSON.stringify(stale));
    assert.equal(requests[0].headers['x-agent-token'], 'T2', '应使用绑定的可信令牌而不是模型带来的旧令牌');
  });

  await test('令牌轮换：绑定令牌失效时用本次新 token 回退一次并改绑', async () => {
    reset((req) => req.headers['x-agent-token'] === 'T3'
      ? { status: 200, body: { ok: true, messages: [] } }
      : { status: 403, body: { ok: false, error: 'agent token 无效' } });
    const rotated = await child.call('qq_get_unread_messages', { key: SELF_KEY, token: 'T3' });
    assert.equal(rotated.isError, undefined, JSON.stringify(rotated));
    assert.deepEqual(requests.map((r) => r.headers['x-agent-token']), ['T2', 'T3']);
    reset((req) => ({ status: 200, body: { ok: true, messages: [] } }));
    const after = await child.call('qq_get_unread_messages', { key: SELF_KEY, token: 'T1' });
    assert.equal(after.isError, undefined);
    assert.equal(requests[0].headers['x-agent-token'], 'T3', '改绑后旧 token 应被新可信令牌替换');
  });

  await test('跨会话 key 仍被 SELF_KEY 闸门拒绝且不发请求', async () => {
    reset(() => ({ status: 200, body: { ok: true } }));
    const result = await child.call('qq_get_unread_messages', { key: 'group:999', token: 'T3' });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /该会话不可用/);
    assert.equal(requests.length, 0);
  });

  await test('qq_context_changed：整批未发、结构化、不诱导盲目重试', async () => {
    reset((req) => ({ status: 409, body: { ok: false, code: 'qq_context_changed', sent: 0, readThroughSeq: 7, error: '上下文已变化，整批未发送' } }));
    const result = await child.call('qq_send_message', { key: SELF_KEY, token: 'T3', messages: ['旧回复'] });
    assert.notEqual(result.isError, true, '流程控制回执不应标 isError（否则 DSH 标红）');
    const payload = parsePayload(result);
    assert.equal(payload.code, 'qq_context_changed');
    assert.equal(payload.sent, 0);
    assert.equal(payload.retryable, false);
    assert.equal(payload.nextAction.tool, 'qq_get_unread_messages');
    assert.match(payload.error, /qq_get_unread_messages/);
    assert.equal(requests.length, 1, '发送类失败不得自动重试');
  });

  await test('qq_target_recalled / qq_reply_closed 返回停止型结构化结果', async () => {
    for (const code of ['qq_target_recalled', 'qq_reply_closed']) {
      reset((req) => ({ status: 409, body: { ok: false, code, sent: 0, error: code === 'qq_target_recalled' ? '目标消息已撤回' : '回复窗口已关闭' } }));
      const result = await child.call('qq_send_burst', { groupId: 456, token: 'T3', messages: ['不该重发'] });
      assert.notEqual(result.isError, true, '流程控制回执不应标 isError（否则 DSH 标红）');
      const payload = parsePayload(result);
      assert.equal(payload.code, code);
      assert.equal(payload.retryable, false);
      assert.equal(payload.nextAction.type, 'stop');
      assert.match(payload.error, /不要重发/);
      assert.equal(requests.length, 1);
    }
  });

  await test('needWait：给出 qq_wait_for_messages 与建议时长，不立即重试', async () => {
    reset((req) => ({ status: 409, body: { ok: false, needWait: true, suggested: { timeoutMs: 180000 }, error: '还需要等待一轮' } }));
    const result = await child.call('qq_mark_read', { key: SELF_KEY, token: 'T3', throughSeq: 7 });
    assert.notEqual(result.isError, true, 'needWait 是流程控制回执，不应标 isError（否则 DSH 标红）');
    const payload = parsePayload(result);
    assert.equal(payload.code, 'needWait');
    assert.equal(payload.retryable, false);
    assert.equal(payload.nextAction.tool, 'qq_wait_for_messages');
    assert.equal(payload.nextAction.args.timeoutMs, 180000);
    assert.match(payload.error, /qq_wait_for_messages\(purpose="messages", timeoutMs=180000\)/);
    assert.equal(requests.length, 1);
  });

  await test('session/not-found：停止型结构化结果，不重试', async () => {
    reset((req) => ({ status: 404, body: { ok: false, code: 'session/not-found', error: 'session/not-found: 会话不存在' } }));
    const result = await child.call('qq_mark_read', { key: SELF_KEY, token: 'T3', throughSeq: 7 });
    assert.equal(result.isError, true);
    const payload = parsePayload(result);
    assert.equal(payload.code, 'session/not-found');
    assert.equal(payload.retryable, false);
    assert.equal(payload.nextAction.type, 'stop');
    assert.match(payload.error, /不要重试/);
    assert.equal(requests.length, 1);
  });

  await test('有限退避：幂等 GET 在瞬时 503 后重试，并复用同一幂等键', async () => {
    reset(null, [
      { status: 503, body: { ok: false, error: '暂时不可用' } },
      { status: 503, body: { ok: false, error: '暂时不可用' } },
      { status: 200, body: { ok: true, messages: [] } }
    ]);
    const result = await child.call('qq_get_unread_messages', { key: SELF_KEY, token: 'T3' });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.equal(requests.length, 3);
    const keys = new Set(requests.map((r) => r.headers['x-idempotency-key']));
    assert.equal(keys.size, 1, '同一次请求的重试必须复用同一幂等键');
    assert.ok([...keys][0], '必须带幂等键');
  });

  await test('幂等保护：发送类 503 不自动重试，返回先核对再补发', async () => {
    reset((req) => ({ status: 503, body: { ok: false, error: '网关异常' } }));
    const result = await child.call('qq_send_message', { key: SELF_KEY, token: 'T3', messages: ['只发一次'] });
    assert.equal(result.isError, true);
    const payload = parsePayload(result);
    assert.equal(payload.code, 'qq_delivery_unknown');
    assert.equal(payload.retryable, false);
    assert.equal(payload.nextAction.type, 'verify_before_retry');
    assert.equal(requests.length, 1, '发送类请求绝不能自动重发');
  });

  await test('写入使用本次令牌，补读遵循回执，发送不重放', async () => {
    for (const [tool, args] of [['qq_get_recent_messages', {limit:30}], ['qq_get_unread_messages', {afterSeq:12,limit:30}]]) {
      reset(() => ({status:409, body:{ok:false, code:'qq_context_changed', sent:0, readThroughSeq:1, reread:{tool,args}}}));
      const result = await child.call('qq_send_message', {key:SELF_KEY, token:'NEW', messages:['test']});
      assert.equal(requests.length, 1);
      assert.equal(requests[0].headers['x-agent-token'] ?? requests[0].body.token, 'NEW');
      const payload = parsePayload(result);
      assert.equal(payload.nextAction.tool, tool);
      assert.deepEqual(payload.nextAction.args, args);
      if (tool === 'qq_get_recent_messages') assert.doesNotMatch(payload.error, /qq_get_unread_messages/);
    }
  });

  await test('图集网关异常只核对不重发', async () => {
    reset(() => ({status:503, body:{ok:false}}));
    const result = await child.call('qq_gallery_fetch', {key:SELF_KEY,token:'T3',url:'https://example.invalid/media',send:true});
    assert.equal(requests.length, 1);
    assert.equal(parsePayload(result).code, 'qq_delivery_unknown');
  });

  await test('空输入不复用缓存，非会话令牌错误不触发轮换', async () => {
    reset(() => ({ status: 403, body: { ok: false, error: 'console token invalid' } }));
    await child.call('qq_get_unread_messages', { key: SELF_KEY, token: '' });
    assert.equal(requests[0].headers['x-agent-token'] || '', '');
    await child.call('qq_get_unread_messages', { key: SELF_KEY, token: 'OTHER' });
    assert.equal(requests.length, 2);
    assert.equal(requests[1].headers['x-agent-token'], 'T3');
  });

  await test('无 SELF_KEY 时独立调用不共享令牌', async () => {
    const plain = startChild('');
    try {
      await plain.ready;
      reset(() => ({ status: 200, body: { ok: true, messages: [] } }));
      for (const token of ['A', 'B']) await plain.call('qq_get_unread_messages', { key: SELF_KEY, token });
      assert.deepEqual(requests.map(r => r.headers['x-agent-token']), ['A', 'B']);
    } finally { await plain.close(); }
  });

  await test('令牌彻底失效：结构化提示刷新令牌，不死循环', async () => {
    reset((req) => ({ status: 403, body: { ok: false, error: 'agent token 无效' } }));
    const result = await child.call('qq_get_unread_messages', { key: SELF_KEY, token: 'T3' });
    assert.equal(result.isError, true);
    const payload = parsePayload(result);
    assert.equal(payload.code, 'agent_token_invalid');
    assert.equal(payload.retryable, false);
    assert.equal(requests.length, 1, '提供值等于绑定值时不重复回退');
  });
} finally {
  await child.close();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(FIXTURE, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
