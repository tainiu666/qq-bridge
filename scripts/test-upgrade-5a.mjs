// 离线行为回归：config-store 同步接口兼容 + 异步按文件合并写入/flush/统计。
// 只使用合成数据与临时目录，不读真实配置，不联网。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { registerWebRoutes } from '../src/console/web.js';
import {
  readJsonSafe, renameWithRetry, atomicWriteJson, atomicWriteTextSynced, atomicWriteText,
  createAsyncConfigWriter, atomicWriteJsonAsync, atomicWriteTextAsync, flushAsyncWrites,
  getAsyncWriteStats, resetAsyncWriteStats,
} from '../src/config-store.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP_ROOT = path.join(path.resolve(HERE, '..'), '.tmp');

function makeTemp() {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(TMP_ROOT, 'upgrade-5a-'));
}
const tmpNames = (dir) => fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));

test('浏览结果走异步原子存储，第二次直接读取已落盘缓存', async t => {
  const dir = makeTemp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let browse, calls = 0;
  const url = 'https://example.invalid/search/demo';
  registerWebRoutes((method, route, handler) => {
    if (route === '/api/web/browse') browse = handler;
  }, {
    fs, path, STATE_DIR: dir, cfg: {}, log() {}, validateFetchUrl: async () => {},
    findBrowser: () => 'fake', defaultCookiesFileFor: () => null,
    siteProfileKeyV2: () => 'demo', browseBackendForV2: () => 'native',
    browseWithCookies: async () => { calls++; return { ok: true, url, title: '演示' }; },
    extractItems: () => [{ site: '抖音搜索', title: '示例' }], itemsFromText: () => []
  });
  const request = async () => {
    let data;
    await browse({ readBody: async () => ({ url }), sendJson: result => { data = result; } });
    return data;
  };
  const before = getAsyncWriteStats().succeeded;
  const first = await request();
  assert.equal(first.cached, false);
  assert.equal(getAsyncWriteStats().succeeded - before, 2);
  const again = await request();
  assert.equal(again.cached, true);
  assert.deepEqual(again.items, first.items);
  assert.equal(calls, 1);
});

test('同步兼容：BOM/容错/required、JSON 与文本精确格式、rename', () => {
  const dir = makeTemp();
  try {
    const missing = path.join(dir, 'missing.json');
    assert.deepEqual(readJsonSafe(missing, { fallback: 1 }), { fallback: 1 });
    assert.deepEqual(readJsonSafe(missing, null), null);
    assert.throws(() => readJsonSafe(missing, null, true), /配置文件读取\/解析失败/);

    const jsonFile = path.join(dir, 'nested', 'cfg.json');
    const obj = { z: 1, a: [1, { text: '你好\r\n' }], b: null };
    atomicWriteJson(jsonFile, obj);
    assert.equal(fs.readFileSync(jsonFile, 'utf8'), JSON.stringify(obj, null, 2) + '\n');
    assert.deepEqual(tmpNames(path.dirname(jsonFile)), []);
    atomicWriteJson(jsonFile, { ok: true });
    assert.equal(fs.readFileSync(jsonFile, 'utf8'), JSON.stringify({ ok: true }, null, 2) + '\n');
    if (process.platform !== 'win32') assert.equal(fs.statSync(jsonFile).mode & 0o777, 0o600);

    const bomFile = path.join(dir, 'bom.json');
    fs.writeFileSync(bomFile, '\uFEFF' + JSON.stringify({ a: 1 }), 'utf8');
    assert.deepEqual(readJsonSafe(bomFile, null), { a: 1 });
    fs.writeFileSync(bomFile, '{bad', 'utf8');
    assert.deepEqual(readJsonSafe(bomFile, { fb: true }), { fb: true });
    assert.throws(() => readJsonSafe(bomFile, null, true), /配置文件读取\/解析失败/);

    const textFile = path.join(dir, 'texts', 'a.txt');
    const raw = 'line1\r\nline2\n尾';
    atomicWriteTextSynced(textFile, raw);
    assert.equal(fs.readFileSync(textFile, 'utf8'), raw);
    atomicWriteText(textFile, '');
    assert.equal(fs.readFileSync(textFile, 'utf8'), '');
    atomicWriteText(textFile, raw);
    assert.equal(fs.readFileSync(textFile, 'utf8'), raw);
    assert.deepEqual(tmpNames(path.dirname(textFile)), []);
    if (process.platform !== 'win32') assert.equal(fs.statSync(textFile).mode & 0o777, 0o600);

    const from = path.join(dir, 'from.txt');
    const to = path.join(dir, 'to.txt');
    fs.writeFileSync(from, 'moved', 'utf8');
    renameWithRetry(from, to);
    assert.equal(fs.readFileSync(to, 'utf8'), 'moved');
    assert.equal(fs.existsSync(from), false);
    assert.throws(() => renameWithRetry(path.join(dir, 'missing'), to, 2), /ENOENT/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('同步写失败清理临时文件，移除阻塞后可恢复', () => {
  const dir = makeTemp();
  try {
    const target = path.join(dir, 'blocked', 'data.json');
    fs.mkdirSync(target, { recursive: true });
    assert.throws(() => atomicWriteJson(target, { a: 1 }));
    assert.deepEqual(tmpNames(path.dirname(target)), []);
    assert.throws(() => atomicWriteTextSynced(target, 'x'));
    assert.deepEqual(tmpNames(path.dirname(target)), []);
    fs.rmSync(target, { recursive: true, force: true });
    atomicWriteJson(target, { a: 1 });
    assert.deepEqual(readJsonSafe(target, null), { a: 1 });
    atomicWriteText(target, 'ok');
    assert.equal(fs.readFileSync(target, 'utf8'), 'ok');
    assert.deepEqual(tmpNames(path.dirname(target)), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('异步并发：同文件最后一次入队胜出、跨文件有序、无临时残留', async () => {
  const dir = makeTemp();
  try {
    const writer = createAsyncConfigWriter();
    const file = path.join(dir, 'state', 'a.json');
    const pending = [];
    for (let i = 0; i < 30; i += 1) {
      pending.push(writer.writeJson(file, { seq: i, pad: 'x'.repeat(64), note: '晚安' }));
    }
    await Promise.all(pending);
    await writer.flush(file);
    assert.deepEqual(readJsonSafe(file, null), { seq: 29, pad: 'x'.repeat(64), note: '晚安' });
    assert.deepEqual(tmpNames(path.dirname(file)), []);
    let stats = writer.getStats();
    assert.equal(stats.activeFiles, 0);
    assert.equal(stats.failed, 0);
    assert.equal(stats.started, stats.succeeded);
    assert.ok(stats.started < 30, '同文件并发请求应被合并');
    assert.ok(stats.coalesced > 0);

    const fa = path.join(dir, 'a.txt');
    const fb = path.join(dir, 'b.txt');
    const mixed = [];
    for (let i = 0; i < 10; i += 1) {
      mixed.push(writer.writeText(fa, 'A' + i));
      mixed.push(writer.writeText(fb, 'B' + i));
    }
    await Promise.all(mixed);
    await writer.flush();
    assert.equal(fs.readFileSync(fa, 'utf8'), 'A9');
    assert.equal(fs.readFileSync(fb, 'utf8'), 'B9');
    assert.equal(writer.getStats().activeFiles, 0);

    resetAsyncWriteStats();
    await atomicWriteJsonAsync(file, { ok: 1 });
    await atomicWriteTextAsync(path.join(dir, 't.txt'), '文本\n');
    await flushAsyncWrites();
    assert.deepEqual(readJsonSafe(file, null), { ok: 1 });
    assert.equal(fs.readFileSync(path.join(dir, 't.txt'), 'utf8'), '文本\n');
    stats = getAsyncWriteStats();
    assert.equal(stats.failed, 0);
    assert.equal(stats.succeeded, 2);
    assert.equal(stats.activeFiles, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('异步合并：在途旧内容不覆盖新内容，其他文件不被阻塞', async () => {
  const dir = makeTemp();
  try {
    let releaseFirst;
    const calls = [];
    const writer = createAsyncConfigWriter({
      writeText: async (file, text) => {
        calls.push({ name: path.basename(file), text });
        if (calls.length === 1) await new Promise((resolve) => { releaseFirst = resolve; });
      },
    });
    const file = path.join(dir, 'same.txt');
    const p1 = writer.writeText(file, 'v1');
    const p2 = writer.writeText(file, 'v2');
    const p3 = writer.writeText(file, 'v3');
    assert.equal(typeof releaseFirst, 'function');

    const other = path.join(dir, 'other.txt');
    await writer.writeText(other, 'other');
    await writer.flush(other);
    assert.equal(calls.filter((c) => c.name === 'other.txt').length, 1);

    releaseFirst();
    await Promise.all([p1, p2, p3]);
    await writer.flush(file);
    assert.deepEqual(calls.filter((c) => c.name === 'same.txt').map((c) => c.text), ['v1', 'v3']);
    const stats = writer.getStats();
    assert.equal(stats.failed, 0);
    assert.equal(stats.coalesced, 1);
    assert.equal(stats.succeeded, 3);
    assert.equal(stats.activeFiles, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('异步失败恢复：失败 reject 对应等待者，后续最新内容仍落盘', async () => {
  const dir = makeTemp();
  try {
    let failFirst;
    const calls = [];
    const writer = createAsyncConfigWriter({
      writeText: async (file, text) => {
        calls.push(text);
        if (calls.length === 1) {
          await new Promise((_, reject) => { failFirst = () => reject(new Error('synthetic disk failure')); });
        } else {
          fs.writeFileSync(file, text, 'utf8');
        }
      },
    });
    const file = path.join(dir, 'recover.txt');
    const p1 = writer.writeText(file, 'bad');
    const p2 = writer.writeText(file, 'good-1');
    const p3 = writer.writeText(file, 'good-2');
    failFirst();
    await assert.rejects(p1, /synthetic disk failure/);
    await Promise.all([p2, p3]);
    await writer.flush(file);
    assert.equal(fs.readFileSync(file, 'utf8'), 'good-2');
    assert.deepEqual(calls, ['bad', 'good-2']);
    let stats = writer.getStats();
    assert.equal(stats.failed, 1);
    assert.equal(stats.succeeded, 1);
    assert.equal(stats.coalesced, 1);
    assert.equal(stats.activeFiles, 0);

    await writer.writeText(file, 'after');
    assert.equal(fs.readFileSync(file, 'utf8'), 'after');
    stats = writer.getStats();
    assert.equal(stats.succeeded, 2);
    assert.equal(stats.failed, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('异步真实写失败清理并恢复（目标被目录占位）', async () => {
  const dir = makeTemp();
  try {
    const writer = createAsyncConfigWriter();
    const parent = path.join(dir, 'blocked');
    fs.mkdirSync(parent, { recursive: true });
    const target = path.join(parent, 'cfg.json');
    fs.mkdirSync(target, { recursive: true });
    await assert.rejects(writer.writeJson(target, { a: 1 }));
    await writer.flush(target);
    assert.deepEqual(tmpNames(parent), []);
    assert.equal(writer.getStats().failed, 1);
    assert.equal(writer.getStats().activeFiles, 0);
    fs.rmSync(target, { recursive: true, force: true });
    await writer.writeJson(target, { a: 2 });
    await writer.flush();
    assert.deepEqual(readJsonSafe(target, null), { a: 2 });
    assert.deepEqual(tmpNames(parent), []);
    assert.equal(writer.getStats().failed, 1);
    assert.equal(writer.getStats().succeeded, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('统计：有限聚合键、只有数值、无敏感信息、可重置', async () => {
  const dir = makeTemp();
  try {
    const writer = createAsyncConfigWriter();
    const file = path.join(dir, 'secret-token-should-not-leak.json');
    await writer.writeJson(file, { secret: 'TOP-SECRET-CONTENT' });
    await writer.flush();
    const stats = writer.getStats();
    assert.deepEqual(Object.keys(stats).sort(), [
      'activeFiles', 'coalesced', 'failed', 'lastDurationMs', 'maxDurationMs',
      'started', 'succeeded', 'totalDurationMs',
    ].sort());
    for (const value of Object.values(stats)) assert.equal(typeof value, 'number');
    assert.equal(Number.isFinite(stats.totalDurationMs), true);
    assert.ok(stats.totalDurationMs >= 0);
    assert.ok(stats.maxDurationMs >= stats.lastDurationMs);
    assert.ok(stats.totalDurationMs >= stats.maxDurationMs);
    const serialized = JSON.stringify(stats);
    assert.equal(serialized.includes('secret'), false);
    assert.equal(serialized.includes(dir), false);
    assert.equal(serialized.includes('TOP-SECRET'), false);
    writer.resetStats();
    assert.deepEqual(writer.getStats(), {
      started: 0, succeeded: 0, failed: 0, coalesced: 0, activeFiles: 0,
      totalDurationMs: 0, maxDurationMs: 0, lastDurationMs: 0,
    });
    resetAsyncWriteStats();
    assert.deepEqual(getAsyncWriteStats(), {
      started: 0, succeeded: 0, failed: 0, coalesced: 0, activeFiles: 0,
      totalDurationMs: 0, maxDurationMs: 0, lastDurationMs: 0,
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
