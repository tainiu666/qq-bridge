import assert from 'node:assert/strict';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const originalLookup = dns.promises.lookup;
let holdSlowDns = false;
let slowDnsLookups = 0;
dns.promises.lookup = async (host) => {
  if (host === 'slow.example.test' && holdSlowDns) {
    slowDnsLookups += 1;
    return new Promise(() => {});
  }
  if (host === 'v.douyin.com' || host === 'www.douyin.com' || host === 'v.douyin.com.evil.test'
    || host.endsWith('.douyinvod.com')) {
    return [{ address: '93.184.216.34', family: 4 }];
  }
  if (host === 'private.example.test') return [{ address: '127.0.0.1', family: 4 }];
  throw new Error(`unexpected fixture hostname ${host}`);
};
let douyin;
let fetchModule;
try {
  douyin = await import('../src/douyin.js?fixture=' + Date.now());
  fetchModule = await import('../src/safe-fetch.js');
} finally {
  dns.promises.lookup = originalLookup;
}

test('抖音短链解析检查初始地址和每个重定向主机', async (t) => {
  const requests = [];
  const mock = (options, callback) => {
    requests.push(options);
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => queueMicrotask(() => {
      const res = new PassThrough();
      res.statusCode = 302;
      res.headers = { location: 'http://private.example.test/' };
      callback(res);
      res.destroy();
    });
    return req;
  };
  t.mock.method(http, 'request', mock);
  t.mock.method(https, 'request', mock);
  assert.equal(await douyin.resolveDouyinUrl('https://v.douyin.com/abc/'), '');
  assert.equal(requests.length, 1, 'redirect target must be rejected before a second request');
  assert.equal(await douyin.resolveDouyinUrl('https://v.douyin.com.evil.test/abc/'), '');
  assert.equal(requests.length, 1, 'a lookalike domain must be rejected before network access');
});

test('抖音直链下载使用安全传输并保留 UA/Referer', async (t) => {
  const calls = [];
  const mp4 = Buffer.alloc(16);
  mp4.write('ftyp', 4, 'latin1');
  const mock = (options, callback) => {
    calls.push(options);
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => queueMicrotask(() => {
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = {};
      res.complete = false;
      callback(res);
      if (!res.destroyed) {
        res.complete = true;
        res.end(mp4);
      }
    });
    return req;
  };
  t.mock.method(http, 'request', mock);
  t.mock.method(https, 'request', mock);
  const result = await douyin.fetchPlayUrl('https://media.douyinvod.com/video.mp4');
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.referer, 'https://www.douyin.com/');
  assert.match(calls[0].headers['user-agent'], /Chrome/);
  assert.deepEqual(calls[0].port, 443);
});

test('抖音媒体直链重定向不得离开允许媒体域', async (t) => {
  const calls = [];
  const mock = (options, callback) => {
    calls.push(options);
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => queueMicrotask(() => {
      const res = new PassThrough();
      res.statusCode = 302;
      res.headers = { location: 'http://private.example.test/' };
      res.complete = false;
      callback(res);
      res.destroy();
    });
    return req;
  };
  t.mock.method(http, 'request', mock);
  t.mock.method(https, 'request', mock);
  const result = await douyin.fetchPlayUrl('https://media.douyinvod.com/video.mp4');
  assert.equal(result.ok, false);
  assert.match(result.error, /主机不在允许列表/);
  assert.equal(calls.length, 1);
});

test('共享安全抓取器每一跳重新应用主机白名单', async (t) => {
  const requests = [];
  const mock = (options, callback) => {
    requests.push(options);
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => queueMicrotask(() => {
      const res = new PassThrough();
      res.statusCode = 302;
      res.headers = { location: 'http://private.example.test/' };
      res.complete = false;
      callback(res);
      if (!res.destroyed) {
        res.complete = true;
        res.end();
      }
    });
    return req;
  };
  t.mock.method(http, 'request', mock);
  t.mock.method(https, 'request', mock);
  await assert.rejects(fetchModule.safeFetchRawBuffer('https://media.douyinvod.com/video.mp4', 1024, {
    allowPorts: [80, 443],
    allowHost: (host) => /(^|\.)(douyinvod\.com|douyinpic\.com|douyinstatic\.com|byteicdn\.com|bytecdntp\.com|bytedance\.com)$/i.test(host),
  }), /主机不在允许列表/);
  assert.equal(requests.length, 1);
});

test('共享安全抓取器把调用方 deadline 传到单连接请求', async (t) => {
  let timeoutOption = 0;
  const mock = (options, callback) => {
    timeoutOption = options.timeout;
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => queueMicrotask(() => {
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = {};
      res.complete = false;
      callback(res);
      if (!res.destroyed) {
        res.complete = true;
        res.end(Buffer.from('fixture'));
      }
    });
    return req;
  };
  t.mock.method(http, 'request', mock);
  t.mock.method(https, 'request', mock);
  const result = await fetchModule.safeFetchRawBuffer('https://media.douyinvod.com/video.mp4', 1024, {
    timeoutMs: 1400,
    allowPorts: [80, 443],
    allowHost: (host) => host === 'media.douyinvod.com',
  });
  assert.equal(result.buffer.toString(), 'fixture');
  assert.ok(timeoutOption > 0 && timeoutOption <= 1400, `timeout was ${timeoutOption}`);
});

test('DNS 校验受调用方总时限约束', async (t) => {
  holdSlowDns = true;
  slowDnsLookups = 0;
  const started = Date.now();
  try {
    await assert.rejects(fetchModule.safeFetch('https://slow.example.test/', 128, { timeoutMs: 1000 }), /超时|时限/);
    assert.ok(Date.now() - started < 1800, 'DNS lookup must not outlive the configured deadline');
    assert.equal(slowDnsLookups, 1, 'the slow DNS fixture must be reached');
  } finally { holdSlowDns = false; }
});

test('抖音详情按 aweme_id 提取标题和博主，跳过推荐作品', () => {
  const body = JSON.stringify({ aweme_detail: {
    aweme_id: '1234567890123456789', desc: '目标作品标题',
    author: { nickname: '目标博主', unique_id: 'target_user' }
  }, recommend: [{ aweme_id: '9876543210987654321', desc: '推荐标题', author: { nickname: '推荐博主' } }] });
  assert.deepEqual(douyin.extractDouyinMeta([{ body }], '1234567890123456789'), {
    title: '目标作品标题', author: '目标博主'
  });
});

test('抖音直链缓存保留标题和博主', () => {
  const file = path.join(os.tmpdir(), 'qqb-douyin-meta-' + Date.now() + '.json');
  const cache = douyin.makePlayCache(file);
  cache.put('1234567890123456789', ['https://media.douyinvod.com/a.mp4'], { title: '缓存标题', author: '缓存博主' });
  assert.deepEqual(cache.getMeta('1234567890123456789'), { title: '缓存标题', author: '缓存博主' });
  try { fs.unlinkSync(file); } catch {}
});
