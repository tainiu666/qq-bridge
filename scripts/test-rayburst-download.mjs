import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { downloadRayburstFile, fetchRayburstBuffer, shouldUseRayburst, readRayburstSecret } from '../src/rayburst-download.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-rayburst-test-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('Rayburst 仅在达到阈值时启用', () => {
  assert.equal(shouldUseRayburst(4 * 1024 * 1024 - 1), false);
  assert.equal(shouldUseRayburst(4 * 1024 * 1024), true);
  assert.equal(shouldUseRayburst(8 * 1024 * 1024, { enabled: false }), false);
  assert.equal(shouldUseRayburst(8 * 1024 * 1024, { minBytes: 16 * 1024 * 1024 }), false);
});

test('读 Rayburst 配置里的 rpc-secret', () => {
  const cfg = path.join(root, 'system.json');
  fs.writeFileSync(cfg, JSON.stringify({ 'rpc-secret': 'test-secret' }));
  assert.equal(readRayburstSecret(cfg), 'test-secret');
});

test('Rayburst 下载提交选项并核对长度', async () => {
  const out = path.join(root, 'video.mp4');
  const calls = [];
  const payload = Buffer.from('hello rayburst');
  const rpc = async (method, params) => {
    calls.push({ method, params });
    if (method === 'aria2.addUri') {
      const opts = params[1];
      fs.writeFileSync(path.join(opts.dir, opts.out), payload);
      return 'gid-1';
    }
    if (method === 'aria2.tellStatus') return { status: 'complete' };
    return 'OK';
  };
  const result = await downloadRayburstFile('https://example.test/v.mp4', out, {
    totalBytes: payload.length, referer: 'https://x.com/', userAgent: 'FixtureUA', split: 8, maxConnections: 12, rpc, timeoutMs: 2000
  });
  assert.equal(result.ok, true);
  assert.equal(result.bytes, payload.length);
  assert.deepEqual(fs.readFileSync(out), payload);
  const opts = calls[0].params[1];
  assert.equal(opts.split, '8');
  assert.equal(opts['max-connection-per-server'], '12');
  assert.equal(opts.referer, 'https://x.com/');
  assert.equal(opts['user-agent'], 'FixtureUA');
});

test('Rayburst 失败会清理残留文件', async () => {
  const out = path.join(root, 'fail.mp4');
  const calls = [];
  const rpc = async (method, params) => {
    calls.push(method);
    if (method === 'aria2.addUri') {
      const opts = params[1];
      fs.writeFileSync(path.join(opts.dir, opts.out), Buffer.from('partial'));
      return 'gid-fail';
    }
    if (method === 'aria2.tellStatus') return { status: 'error', errorMessage: 'HTTP 403' };
    return 'OK';
  };
  await assert.rejects(() => downloadRayburstFile('https://example.test/v.mp4', out, { totalBytes: 100, rpc, timeoutMs: 2000 }), /Rayburst 下载失败/);
  assert.equal(fs.existsSync(out), false);
  assert.equal(calls.includes('aria2.forceRemove'), true);
});

test('Rayburst 内存模式读取后删除临时文件', async () => {
  const dir = path.join(root, 'tmp');
  fs.mkdirSync(dir);
  const rpc = async (method, params) => {
    if (method === 'aria2.addUri') {
      const opts = params[1];
      fs.writeFileSync(path.join(opts.dir, opts.out), Buffer.from('abcdef'));
      return 'gid-buf';
    }
    if (method === 'aria2.tellStatus') return { status: 'complete' };
    return 'OK';
  };
  const got = await fetchRayburstBuffer('https://example.test/v.mp4', 6, { dir, rpc, timeoutMs: 2000 });
  assert.equal(got.buffer.toString(), 'abcdef');
  assert.equal(got.source, 'rayburst');
  assert.deepEqual(fs.readdirSync(dir), []);
});
