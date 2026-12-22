// 离线行为回归：只使用 Node 内置库与本单源码，依赖全部注入模拟，不访问网络/浏览器/真实配置。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPage } from '../src/web-read.js';
import { registerWebRoutes } from '../src/console/web.js';

process.env.QQB_HUMAN = '0';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_BASE = path.join(ROOT, '.dispatch-tmp');
const TMP = path.join(TMP_BASE, 'test-four-3a-' + process.pid);
fs.mkdirSync(TMP, { recursive: true });

const PUBLIC_URL = 'https://example.com/article';
const okValidate = async (raw) => ({ url: new URL(String(raw).trim()), ip: '93.184.216.34', addresses: [{ address: '93.184.216.34', family: 4 }] });
const htmlDoc = (text, title = '测试页') => '<!doctype html><html><head><title>' + title + '</title></head><body><article><h1>' + title + '</h1><p>' + text + '</p></article></body></html>';

const tests = [];
const test = (name, fn) => { tests.push({ name, fn }); };

function consoleHarness(overrides = {}) {
  const calls = { findBrowser: 0, ego: [], native: [], validate: [], logs: [], readPage: [] };
  const base = {
    normalizeConvKeyInput: (v) => String(v ?? '').trim(),
    agentTokenOk: () => true,
    modeAllowed: () => true,
    cfg: {},
    resolveCookiesFileFor: async () => ({ file: '' }),
    readPage: async (url, opts) => {
      calls.readPage.push({ url, opts });
      return { ok: true, url, via: opts.backend, title: 'stub', text: 'stub', chars: 4 };
    },
    browseBackendForV2: () => 'native',
    path,
    STATE_DIR: TMP,
    log: (message) => { calls.logs.push(String(message)); },
    validateFetchUrl: async (raw) => { calls.validate.push(raw); return okValidate(raw); },
    findBrowser: () => { calls.findBrowser += 1; return 'C:/fake/chrome.exe'; },
    fs,
    defaultCookiesFileFor: () => ({ file: '' }),
    siteProfileKeyV2: () => 'test-site',
    browseWithCookies: async (browser, url, opts) => {
      calls.native.push({ browser, url, opts });
      return { ok: true, backend: 'native', wall: false, url, title: 'native标题', text: 'native 正文', apis: [], cards: [], shots: [] };
    },
    browseViaEgo: async (url, opts) => {
      calls.ego.push({ url, opts });
      return { ok: true, backend: 'ego', wall: false, url, title: 'ego标题', text: 'ego 正文', apis: [], cards: [], shots: [] };
    },
    extractItems: () => [],
    itemsFromText: () => [],
    pairPlayUrls: () => [],
    douyinPlayCache: { absorb() {}, size() { return 0; } },
  };
  const extra = typeof overrides === 'function' ? overrides(calls) : overrides;
  const routes = new Map();
  registerWebRoutes((method, route, handler) => { routes.set(method + ' ' + route, handler); }, { ...base, ...extra });
  async function post(route, body = {}) {
    const handler = routes.get('POST ' + route);
    assert.equal(typeof handler, 'function', '缺少路由 ' + route);
    let status = 200;
    let payload = null;
    await handler({
      readBody: async () => body,
      sendJson: (obj, code = 200) => { payload = obj; status = code; },
    });
    return { status, body: payload };
  }
  return { post, calls };
}

test('真实 validateFetchUrl 离线拒绝本机地址和带凭据 URL', async () => {
  let sideEffects = 0;
  const deps = {
    findBrowser: () => { sideEffects += 1; return 'C:/fake/chrome.exe'; },
    browseViaEgo: async () => { sideEffects += 1; return { ok: true, text: 'fake' }; },
    safeFetch: async () => { sideEffects += 1; return 'fake'; },
  };
  const local = await readPage('http://127.0.0.1/secret', { render: false, deps });
  assert.equal(local.ok, false);
  assert.equal(local.via, 'none');
  assert.ok(local.error.includes('URL 被拒绝'));
  const creds = await readPage('https://user:pass@example.com/private', { render: false, deps });
  assert.equal(creds.ok, false);
  assert.equal(creds.via, 'none');
  assert.ok(creds.error.includes('凭据'));
  assert.equal(sideEffects, 0);
});

test('ego 成功时在查找 Chrome 之前返回正文', async () => {
  let findCalls = 0;
  let egoCalls = 0;
  const res = await readPage(PUBLIC_URL, {
    backend: 'ego',
    profileDir: path.join(TMP, 'profile-ego-ok'),
    deps: {
      validateFetchUrl: okValidate,
      findBrowser: () => { findCalls += 1; return 'C:/fake/chrome.exe'; },
      browseViaEgo: async (url, opts) => { egoCalls += 1; assert.equal(url, PUBLIC_URL); assert.ok(opts.timeoutMs >= 15000); return { ok: true, wall: false, title: 'ego标题', text: 'ego 正文内容' }; },
      safeFetch: async () => { throw new Error('不应走 HTTP'); },
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.via, 'ego');
  assert.equal(res.title, 'ego标题');
  assert.equal(res.text, 'ego 正文内容');
  assert.equal(findCalls, 0);
  assert.equal(egoCalls, 1);
});

test('ego 登录墙/验证页不当正文并回落 native', async () => {
  let findCalls = 0;
  let renderCalls = 0;
  let httpCalls = 0;
  const res = await readPage(PUBLIC_URL, {
    backend: 'ego',
    profileDir: path.join(TMP, 'profile-wall-fallback'),
    deps: {
      validateFetchUrl: okValidate,
      browseViaEgo: async () => ({ ok: true, wall: true, title: '验证', text: '百度安全验证，请先登录' }),
      findBrowser: () => { findCalls += 1; return 'C:/fake/chrome.exe'; },
      renderWithCookies: async (browser, url) => { renderCalls += 1; assert.equal(browser, 'C:/fake/chrome.exe'); assert.equal(url, PUBLIC_URL); return { ok: true, html: htmlDoc('真正的页面正文', '真标题') }; },
      safeFetch: async () => { httpCalls += 1; throw new Error('不应走 HTTP'); },
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.via, 'browser');
  assert.ok(res.text.includes('真正的页面正文'));
  assert.ok(!res.text.includes('百度安全验证'));
  assert.ok(res.note.includes('ego 命中登录墙'));
  assert.equal(findCalls, 1);
  assert.equal(renderCalls, 1);
  assert.equal(httpCalls, 0);
});

test('ego 撞墙且无原生浏览器时清晰降级到 HTTP', async () => {
  let findCalls = 0;
  let httpCalls = 0;
  const res = await readPage(PUBLIC_URL, {
    backend: 'ego',
    profileDir: path.join(TMP, 'profile-wall-no-native'),
    deps: {
      validateFetchUrl: okValidate,
      browseViaEgo: async () => ({ ok: true, wall: true, text: '请先登录后查看' }),
      findBrowser: () => { findCalls += 1; return null; },
      renderWithCookies: async () => { throw new Error('没有浏览器不应渲染'); },
      safeFetch: async () => { httpCalls += 1; return htmlDoc('HTTP 兜底正文', 'HTTP 标题'); },
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.via, 'http');
  assert.ok(res.text.includes('HTTP 兜底正文'));
  assert.ok(!res.text.includes('请先登录后查看'));
  assert.ok(res.note.includes('登录墙'));
  assert.ok(res.note.includes('没有可用的 Edge/Chrome'));
  assert.equal(findCalls, 1);
  assert.equal(httpCalls, 1);
});

test('HTTP 兜底命中验证页时不返回正文', async () => {
  const res = await readPage(PUBLIC_URL, {
    render: false,
    deps: {
      validateFetchUrl: okValidate,
      safeFetch: async () => '<html><body>百度安全验证 请完成下方验证</body></html>',
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.via, 'http');
  assert.equal(res.text, undefined);
  assert.ok(res.error.includes('验证页'));
  assert.ok(res.note.includes('验证页'));
});

test('native 缺失时记录清晰降级并走 HTTP', async () => {
  const res = await readPage(PUBLIC_URL, {
    backend: 'native',
    profileDir: path.join(TMP, 'profile-native-missing'),
    deps: {
      validateFetchUrl: okValidate,
      findBrowser: () => null,
      safeFetch: async () => htmlDoc('无浏览器 HTTP 正文', '无浏览器'),
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.via, 'http');
  assert.ok(res.text.includes('无浏览器 HTTP 正文'));
  assert.ok(res.note.includes('没有可用的 Edge/Chrome，退回纯 HTTP'));
});

test('native 连续两次命中验证页后回落 HTTP 正文', async () => {
  let renderCalls = 0;
  const res = await readPage(PUBLIC_URL, {
    backend: 'native',
    profileDir: path.join(TMP, 'profile-browser-challenge'),
    deps: {
      validateFetchUrl: okValidate,
      findBrowser: () => 'C:/fake/chrome.exe',
      renderWithCookies: async () => { renderCalls += 1; return { ok: true, html: '<html><body>Just a moment... Checking your browser</body></html>' }; },
      safeFetch: async () => htmlDoc('挑战后 HTTP 正文', '挑战后'),
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.via, 'http');
  assert.ok(res.text.includes('挑战后 HTTP 正文'));
  assert.ok(res.note.includes('第2次命中验证页'));
  assert.equal(renderCalls, 2);
});

test('/api/web/browse 保留 URL 校验且拒绝非 HTTP(S)', async () => {
  const h = consoleHarness((calls) => ({
    validateFetchUrl: async (raw) => { calls.validate.push(raw); throw new Error('禁止访问内网/本机地址'); },
  }));
  const rejected = await h.post('/api/web/browse', { url: 'http://127.0.0.1/secret' });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.ok, false);
  assert.ok(rejected.body.error.includes('不刷内网/本机地址'));
  const badProto = await h.post('/api/web/browse', { url: 'ftp://example.com/file' });
  assert.equal(badProto.status, 400);
  assert.ok(badProto.body.error.includes('HTTP 或 HTTPS'));
  assert.equal(h.calls.validate.length, 1);
  assert.equal(h.calls.findBrowser, 0);
  assert.equal(h.calls.ego.length, 0);
  assert.equal(h.calls.native.length, 0);
});

test('/api/web/browse 的 ego 成功不查找本机 Chrome', async () => {
  const h = consoleHarness((calls) => ({
    browseBackendForV2: () => 'ego',
    findBrowser: () => { calls.findBrowser += 1; return null; },
  }));
  const res = await h.post('/api/web/browse', { url: 'https://example.com/topic' });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.via, 'ego');
  assert.ok(res.body.text.includes('ego 正文'));
  assert.equal(h.calls.findBrowser, 0);
  assert.equal(h.calls.ego.length, 1);
  assert.equal(h.calls.native.length, 0);
});

test('/api/web/browse 的 ego 撞墙且无 Chrome 时清晰报错且不吐墙文本', async () => {
  const h = consoleHarness((calls) => ({
    browseBackendForV2: () => 'ego',
    findBrowser: () => { calls.findBrowser += 1; return null; },
    browseViaEgo: async (url, opts) => {
      calls.ego.push({ url, opts });
      return { ok: true, backend: 'ego', wall: true, url, title: '登录', text: '请先登录 百度安全验证', apis: [], cards: [], shots: [] };
    },
  }));
  const res = await h.post('/api/web/browse', { url: 'https://example.com/private' });
  assert.equal(res.status, 502);
  assert.equal(res.body.ok, false);
  assert.ok(res.body.error.includes('登录墙'));
  assert.ok(res.body.error.includes('Chrome/Edge'));
  assert.equal(res.body.text, undefined);
  assert.ok(!JSON.stringify(res.body).includes('请先登录'));
  assert.equal(h.calls.findBrowser, 1);
  assert.equal(h.calls.ego.length, 1);
  assert.equal(h.calls.native.length, 0);
});

test('/api/web/browse 的 ego 撞墙且回落到 native', async () => {
  const h = consoleHarness((calls) => ({
    browseBackendForV2: () => 'ego',
    findBrowser: () => { calls.findBrowser += 1; return 'C:/fake/chrome.exe'; },
    browseViaEgo: async (url, opts) => {
      calls.ego.push({ url, opts });
      return { ok: true, backend: 'ego', wall: true, url, title: '登录', text: '请先登录', apis: [], cards: [], shots: [] };
    },
    browseWithCookies: async (browser, url, opts) => {
      calls.native.push({ browser, url, opts });
      return { ok: true, backend: 'native', wall: false, url, title: 'native标题', text: 'native 正文', apis: [], cards: [], shots: [] };
    },
  }));
  const res = await h.post('/api/web/browse', { url: 'https://example.com/private' });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.ok(res.body.text.includes('native 正文'));
  assert.equal(res.body.via, 'headless');
  assert.equal(h.calls.findBrowser, 1);
  assert.equal(h.calls.ego.length, 1);
  assert.equal(h.calls.native.length, 1);
  assert.equal(h.calls.native[0].browser, 'C:/fake/chrome.exe');
});

test('/api/web/browse 的 native 缺失时清晰降级', async () => {
  const h = consoleHarness((calls) => ({
    browseBackendForV2: () => 'native',
    findBrowser: () => { calls.findBrowser += 1; return null; },
  }));
  const res = await h.post('/api/web/browse', { url: 'https://example.com/native' });
  assert.equal(res.status, 502);
  assert.equal(res.body.ok, false);
  assert.ok(res.body.error.includes('native'));
  assert.ok(res.body.error.includes('Chrome/Edge'));
  assert.equal(h.calls.findBrowser, 1);
  assert.equal(h.calls.ego.length, 0);
  assert.equal(h.calls.native.length, 0);
});

test('/api/web/browse 的 native wall 不当正文', async () => {
  const h = consoleHarness((calls) => ({
    browseBackendForV2: () => 'native',
    browseWithCookies: async (browser, url, opts) => {
      calls.native.push({ browser, url, opts });
      return { ok: true, backend: 'native', wall: true, url, title: '验证', text: '请先登录查看', apis: [], cards: [], shots: [] };
    },
  }));
  const res = await h.post('/api/web/browse', { url: 'https://example.com/native' });
  assert.equal(res.status, 502);
  assert.equal(res.body.ok, false);
  assert.ok(res.body.error.includes('登录墙'));
  assert.equal(res.body.text, undefined);
  assert.ok(!JSON.stringify(res.body).includes('请先登录查看'));
  assert.equal(h.calls.native.length, 1);
});

test('/api/web/browse 缓存命中不要求本机 Chrome', async () => {
  const target = 'https://www.douyin.com/search/cache-only';
  const scrolls = 7;
  const cacheKey = crypto.createHash('sha1').update(target + '|' + scrolls).digest('hex').slice(0, 16);
  fs.mkdirSync(path.join(TMP, 'wb-cache'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'wb-cache', cacheKey + '.json'), JSON.stringify({
    at: Date.now(),
    url: target,
    title: '缓存页',
    items: [{ site: '抖音搜索', title: '缓存条目', href: 'https://www.douyin.com/video/1' }],
  }));
  const h = consoleHarness((calls) => ({
    browseBackendForV2: () => 'native',
    findBrowser: () => { calls.findBrowser += 1; return null; },
  }));
  const res = await h.post('/api/web/browse', { url: target, scrolls });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.cached, true);
  assert.equal(h.calls.findBrowser, 0);
  assert.equal(h.calls.ego.length, 0);
  assert.equal(h.calls.native.length, 0);
});

test('/api/web/read 透传 readPage 失败结果', async () => {
  const h = consoleHarness((calls) => ({
    readPage: async (url, opts) => {
      calls.readPage.push({ url, opts });
      return { ok: false, via: 'none', error: 'URL 被拒绝：仅允许 http/https', note: '测试' };
    },
  }));
  const res = await h.post('/api/web/read', { url: 'http://127.0.0.1/x', maxChars: 1234, render: false });
  assert.equal(res.status, 502);
  assert.equal(res.body.ok, false);
  assert.ok(res.body.error.includes('URL 被拒绝'));
  assert.equal(h.calls.readPage.length, 1);
  assert.equal(h.calls.readPage[0].opts.maxChars, 1234);
  assert.equal(h.calls.readPage[0].opts.render, false);
});

let failed = 0;
try {
  for (const item of tests) {
    try {
      await item.fn();
      console.log('PASS ' + item.name);
    } catch (error) {
      failed += 1;
      console.error('FAIL ' + item.name);
      console.error(error?.stack || error);
    }
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
if (failed > 0) {
  console.error('test-four-3a: ' + failed + ' failed, ' + (tests.length - failed) + ' passed');
  process.exitCode = 1;
} else {
  console.log('test-four-3a: ' + tests.length + ' passed');
}
