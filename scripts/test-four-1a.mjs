// 离线回归：POST /api/images/save-message 同毫秒保存两次有效图片
// 运行：node scripts/test-four-1a.mjs（仅用 node 内置库 + 本地 mock 依赖，不触网、不读写真实配置）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerImageMessageRoutes } from '../src/console/image-messages.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpRoot = path.join(root, '.dispatch-tmp');
fs.mkdirSync(tmpRoot, { recursive: true });
const workDir = fs.mkdtempSync(path.join(tmpRoot, 'test-four-1a-'));

// 合成有效 PNG：原图与归一化结果刻意不同，用于断言保存的是原图字节
const rawPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const normalizedPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
assert.deepEqual([...rawPng.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'rawPng 应为有效 PNG');
assert.deepEqual([...normalizedPng.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'normalizedPng 应为有效 PNG');
assert.notDeepEqual(rawPng, normalizedPng, '原图与归一化数据需不同');

const routes = new Map();
const on = (method, route, handler) => { routes.set(`${method} ${route}`, handler); };
let rawCalls = 0;
let normalizedCalls = 0;
const deps = {
  agentTokenOk: (key, token) => token === 'test-token',
  v2SessionAllowed: () => true,
  v2ToolEnabled: () => true,
  path,
  ROOT: path.join(workDir, 'root'),
  fs,
  mimeFromBuffer: () => 'image/png',
  normalizeConvKeyInput: (v) => String(v ?? '').trim(),
  modeAllowed: () => true,
  cfg: {},
  currentMode: 'reserved2',
  findMessageMedia: () => [{ kind: 'image', file: 'mock.png' }],
  findMessageMediaLive: async () => [],
  fetchMediaData: async () => {
    normalizedCalls += 1;
    return [{ kind: 'image', mimeType: 'image/png', data: normalizedPng.toString('base64') }];
  },
  messageWasRecalled: () => false,
  log: () => {},
  isAgentCall: () => false,
  socialV2: {},
  fetchOneBotImage: async () => {
    rawCalls += 1;
    return { buffer: rawPng, mimeType: 'image/png' };
  },
  os: { tmpdir: () => workDir },
};
registerImageMessageRoutes(on, deps);
const handler = routes.get('POST /api/images/save-message');
assert.equal(typeof handler, 'function', '应注册 POST /api/images/save-message');

function saveImage(key, messageId) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = { headers: { 'x-agent-token': 'test-token' } };
    const readBody = async () => ({ key, messageId });
    const sendJson = (payload, status = 200) => {
      if (settled) return;
      settled = true;
      resolve({ status, payload });
    };
    Promise.resolve()
      .then(() => handler({ req, url: new URL('http://127.0.0.1/api/images/save-message'), readBody, sendJson }))
      .then(() => { if (!settled) reject(new Error('handler 未调用 sendJson')); }, reject);
  });
}

const realNow = Date.now;
const fixedNow = 1700000000000;
let passed = false;
try {
  Date.now = () => fixedNow;
  const first = await saveImage('group:10001', 'msg-1');
  const second = await saveImage('group:10001', 'msg-1');
  Date.now = realNow;

  const label = (r) => `status=${r.status} payload=${JSON.stringify(r.payload)}`;
  assert.equal(first.status, 200, `第一次保存应成功: ${label(first)}`);
  assert.equal(second.status, 200, `第二次保存应成功: ${label(second)}`);
  assert.equal(first.payload.ok, true, '第一次 payload.ok 应为 true');
  assert.equal(second.payload.ok, true, '第二次 payload.ok 应为 true');
  assert.equal(first.payload.mimeType, 'image/png');
  assert.equal(second.payload.mimeType, 'image/png');
  assert.equal(first.payload.bytes, rawPng.length, 'bytes 应为原图大小');
  assert.equal(second.payload.bytes, rawPng.length, 'bytes 应为原图大小');
  assert.notEqual(first.payload.path, second.payload.path, '同毫秒两次保存必须落不同路径');

  const dir = path.join(workDir, 'qq-ref-images');
  const pattern = new RegExp(`^ref-${fixedNow}-[0-9a-f]{8}\\.png$`);
  for (const [name, res] of [['first', first], ['second', second]]) {
    const p = res.payload.path;
    assert.equal(path.dirname(p), dir, `${name} 应保存到临时子目录`);
    assert.match(path.basename(p), pattern, `${name} 文件名应含同毫秒时间戳与随机后缀`);
    assert.equal(fs.existsSync(p), true, `${name} 文件应存在`);
    const saved = fs.readFileSync(p);
    assert.deepEqual(saved, rawPng, `${name} 应保存原图字节而非归一化数据`);
    assert.notDeepEqual(saved, normalizedPng);
  }
  assert.equal(fs.readdirSync(dir).filter((n) => /^ref-/.test(n)).length, 2, '两次保存应各留一份文件');
  assert.equal(rawCalls, 2, '两次都应走 fetchOneBotImage 取原图');
  assert.equal(normalizedCalls, 0, '原图可用时不应退回归一化数据');
  passed = true;
  console.log('PASS test-four-1a: 同毫秒两次保存均 200，路径不同，内容为原图');
} finally {
  Date.now = realNow;
  fs.rmSync(workDir, { recursive: true, force: true });
}
if (!passed) process.exitCode = 1;
