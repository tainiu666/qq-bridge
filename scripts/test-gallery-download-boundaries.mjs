import assert from 'node:assert/strict';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, test } from 'node:test';

const originalLookup = dns.promises.lookup;
const originalRequest = http.request;
const originalHttpsRequest = https.request;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-gallery-boundary-'));
let responseMode = 'ok';
let requests = [];
let responseBody = Buffer.alloc(2048, 0x41);
let redirectTarget = 'http://private.example.test/secret.jpg';
let dnsFixture = null;
let customRequest = null;

dns.promises.lookup = async (host) => {
  if (dnsFixture) return dnsFixture(host);
  if (host === 'media.example.test') return [{ address: '93.184.216.34', family: 4 }];
  if (host === 'private.example.test') return [{ address: '127.0.0.1', family: 4 }];
  throw new Error(`unexpected fixture hostname ${host}`);
};
function mockHttpRequest(options, callback) {
  if (customRequest) return customRequest(options, callback);
  const requestIndex = requests.length;
  requests.push(options);
  const req = new EventEmitter();
  req.destroy = () => {};
  req.end = () => queueMicrotask(() => {
    if (responseMode === 'late-stall') {
      setTimeout(() => {
        const res = new PassThrough();
        res.statusCode = 200;
        res.headers = {};
        res.complete = false;
        callback(res);
      }, 700);
      return;
    }
    const res = new PassThrough();
    const redirecting = responseMode === 'redirect' || (responseMode === 'auth-redirect' && requestIndex === 0);
    res.statusCode = redirecting ? 302 : 200;
    res.headers = redirecting ? { location: redirectTarget } : {};
    res.complete = false;
    callback(res);
    if (responseMode === 'stall') return;
    if (responseMode === 'redirect') {
      res.complete = true;
      res.end();
      return;
    }
    res.complete = true;
    res.end(responseBody);
  });
  return req;
}
http.request = mockHttpRequest;
https.request = mockHttpRequest;

let gallery;
let safeFetchRawBuffer;
let safeFetchRawToFile;
let asmr;
try {
  gallery = await import('../src/gallery-dl.js?fixture=' + Date.now());
  ({ safeFetchRawBuffer, safeFetchRawToFile } = await import('../src/safe-fetch.js?fixture=' + Date.now()));
  asmr = await import('../src/asmr.js?fixture=' + Date.now());
} catch (error) {
  dns.promises.lookup = originalLookup;
  http.request = originalRequest;
  https.request = originalHttpsRequest;
  throw error;
}
after(() => {
  dns.promises.lookup = originalLookup;
  http.request = originalRequest;
  https.request = originalHttpsRequest;
  fs.rmSync(temp, { recursive: true, force: true });
});

test('图集下载使用共享抓取器并保留体积限制', async () => {
  responseMode = 'ok';
  requests = [];
  const result = await gallery.downloadGalleryUrls(['https://media.example.test/image.jpg'], {
    dir: temp,
    limit: 1,
    maxImageBytes: 4096,
    downloadTimeoutMs: 5000
  });
  assert.equal(result.ok, true);
  assert.equal(result.items.length, 1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].hostname, '93.184.216.34');
});

test('图集下载的重定向会重新校验目标，不能触达私网', async () => {
  responseMode = 'redirect';
  requests = [];
  const result = await gallery.downloadGalleryUrls(['https://media.example.test/image.jpg'], {
    dir: temp,
    limit: 1,
    maxImageBytes: 4096,
    downloadTimeoutMs: 5000
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /内网|本机|禁止/);
  assert.equal(requests.length, 1);
});

test('安全抓取器只放行格式受限的音频 Range 头', async () => {
  responseMode = 'ok';
  requests = [];
  const result = await safeFetchRawBuffer('https://media.example.test/audio.mp3', 4096, {
    timeoutMs: 5000,
    range: 'bytes=0-2047',
    allowHost: host => host === 'media.example.test'
  });
  assert.equal(result.buffer.length, 2048);
  assert.equal(requests[0].headers.range, 'bytes=0-2047');

  requests = [];
  await safeFetchRawBuffer('https://media.example.test/audio.mp3', 4096, {
    timeoutMs: 5000,
    range: 'bytes=0-2047,9999-10000',
    allowHost: host => host === 'media.example.test'
  });
  assert.equal(requests[0].headers.range, undefined);
});

test('流式下载对停滞正文执行空闲超时并保留已有目标文件', async () => {
  responseMode = 'stall';
  requests = [];
  const file = path.join(temp, 'stalled.mp4');
  fs.writeFileSync(file, 'previous-good-file');
  const started = Date.now();
  await assert.rejects(safeFetchRawToFile('https://media.example.test/video.mp4', file, 4096, {
    timeoutMs: 1000,
    allowHost: host => host === 'media.example.test'
  }), /空闲超时|超时|中断/);
  assert.ok(Date.now() - started < 2500, '停滞正文不应占满整个下载时限');
  assert.equal(fs.readFileSync(file, 'utf8'), 'previous-good-file');
  assert.deepEqual(fs.readdirSync(temp).filter(name => name.endsWith('.part')), []);
  responseMode = 'ok';
});

test('流式下载的总截止时间覆盖迟到的首字节和未完成正文', async () => {
  responseMode = 'late-stall';
  requests = [];
  const file = path.join(temp, 'late-stalled.mp4');
  const started = Date.now();
  await assert.rejects(safeFetchRawToFile('https://media.example.test/video.mp4', file, 4096, {
    timeoutMs: 1400,
    allowHost: host => host === 'media.example.test'
  }), /时限|超时|中断/);
  assert.ok(Date.now() - started < 2000, '响应头之前开始的总时限必须覆盖正文传输');
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readdirSync(temp).filter(name => name.endsWith('.part')), []);
  responseMode = 'ok';
});

test('流式下载遇到网络中断会切换到下一个已校验地址', async () => {
  responseMode = 'ok';
  dnsFixture = async host => {
    if (host === 'media.example.test') return [
      { address: '93.184.216.34', family: 4 },
      { address: '93.184.216.35', family: 4 }
    ];
    throw new Error(`unexpected fixture hostname ${host}`);
  };
  requests = [];
  customRequest = (options, callback) => {
    const index = requests.push(options) - 1;
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => queueMicrotask(() => {
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = {};
      res.complete = false;
      callback(res);
      if (index === 0) {
        const error = new Error('fixture connection reset');
        error.code = 'ECONNRESET';
        res.destroy(error);
        return;
      }
      res.complete = true;
      res.end(responseBody);
    });
    return req;
  };
  const file = path.join(temp, 'retry-stream.mp4');
  try {
    const result = await safeFetchRawToFile('https://media.example.test/video.mp4', file, 4096, {
      timeoutMs: 5000,
      allowHost: host => host === 'media.example.test'
    });
    assert.equal(result.bytes, responseBody.length);
    assert.equal(fs.statSync(file).size, responseBody.length);
    assert.deepEqual(requests.map(request => request.hostname), ['93.184.216.34', '93.184.216.35']);
    assert.deepEqual(fs.readdirSync(temp).filter(name => name.endsWith('.part')), []);
  } finally {
    dnsFixture = null;
    customRequest = null;
    http.request = mockHttpRequest;
    https.request = mockHttpRequest;
  }
});

test('流式测试使用的假传输钩子会在每个请求后自动恢复', async () => {
  assert.equal(customRequest, null);
  assert.equal(http.request, mockHttpRequest);
  assert.equal(https.request, mockHttpRequest);
});

test('安全抓取器将大响应流式写盘并在超限时清理临时文件', async () => {
  responseMode = 'ok';
  requests = [];
  const file = path.join(temp, 'streamed.mp4');
  const result = await safeFetchRawToFile('https://media.example.test/video.mp4', file, 4096, {
    timeoutMs: 5000,
    allowHost: host => host === 'media.example.test'
  });
  assert.equal(result.bytes, 2048);
  assert.equal(fs.statSync(file).size, 2048);

  await assert.rejects(safeFetchRawToFile('https://media.example.test/video.mp4', file, 1024, {
    timeoutMs: 5000,
    allowHost: host => host === 'media.example.test'
  }), /大小限制/);
  assert.equal(fs.existsSync(file), true);
  assert.deepEqual(fs.readdirSync(temp).filter(name => name.endsWith('.part')), []);
});

test('带鉴权的安全请求遇到跨域重定向时不向新主机转发凭据', async () => {
  responseMode = 'auth-redirect';
  redirectTarget = 'https://cdn.example.test/private.png';
  dnsFixture = async (host) => {
    if (host === 'media.example.test' || host === 'cdn.example.test') return [{ address: '93.184.216.34', family: 4 }];
    throw new Error(`unexpected fixture hostname ${host}`);
  };
  requests = [];
  try {
    const result = await safeFetchRawBuffer('https://media.example.test/private.png', 4096, {
      timeoutMs: 5000,
      headers: { cookie: 'session=secret', authorization: 'Bearer secret', 'x-twitter-active-user': 'yes', accept: 'image/*' }
    });
    assert.equal(result.buffer.length, 2048);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].headers.cookie, 'session=secret');
    assert.equal(requests[0].headers.authorization, 'Bearer secret');
    assert.equal(requests[1].headers.cookie, undefined);
    assert.equal(requests[1].headers.authorization, undefined);
    assert.equal(requests[1].headers['x-twitter-active-user'], undefined);
    assert.equal(requests[1].headers.accept, 'image/*');
  } finally {
    responseMode = 'ok';
    redirectTarget = 'http://private.example.test/secret.jpg';
    dnsFixture = null;
  }
});

test('ASMR 音频头部下载拒绝私网目标与越界体积', async () => {
  requests = [];
  await assert.rejects(asmr.fetchAudioHead(temp, {
    url: 'http://private.example.test/audio.mp3',
    maxBytes: 1024,
  }), /内网|本机|禁止/);
  await assert.rejects(asmr.fetchAudioHead(temp, {
    url: 'https://media.example.test/audio.mp3',
    maxBytes: 40 * 1024 * 1024 + 1,
  }), /1 到 40 MiB/);
  assert.equal(requests.length, 0);
});
