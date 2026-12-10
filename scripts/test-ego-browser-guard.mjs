import assert from 'node:assert/strict';
import dns from 'node:dns';
import { test } from 'node:test';

const originalLookup = dns.promises.lookup;
dns.promises.lookup = async (host) => {
  if (host === 'public.example.test') return [{ address: '93.184.216.34', family: 4 }];
  if (host === 'private.example.test') return [{ address: '127.0.0.1', family: 4 }];
  throw new Error(`unexpected fixture hostname ${host}`);
};
let ego;
try { ego = await import('../src/ego-browse.js?fixture=' + Date.now()); }
finally { dns.promises.lookup = originalLookup; }

test('Ego CDP 页面请求事件逐条检查并拦截私网导航', async () => {
  const calls = [];
  const page = { cdp: async (...args) => calls.push(args) };
  const outcome = await ego.handleEgoRequestEvent(page, {
    method: 'Fetch.requestPaused',
    params: { requestId: 'nav-1', resourceType: 'Document', request: { url: 'http://private.example.test/' } },
  });
  assert.equal(outcome, 'blocked-navigation');
  assert.equal(calls[0][0], 'Fetch.failRequest');
  assert.deepEqual(calls[0][1], { requestId: 'nav-1', errorReason: 'BlockedByClient' });
});

test('Ego CDP 请求允许公网并继续，非网络事件忽略', async () => {
  const calls = [];
  const page = { cdp: async (...args) => calls.push(args) };
  assert.equal(await ego.handleEgoRequestEvent(page, { method: 'Page.loadEventFired' }), 'ignored');
  assert.equal(await ego.handleEgoRequestEvent(page, {
    method: 'Fetch.requestPaused',
    params: { requestId: 'subresource-1', resourceType: 'Image', request: { url: 'https://public.example.test/image.jpg' } },
  }), 'continued');
  assert.deepEqual(calls, [['Fetch.continueRequest', { requestId: 'subresource-1' }]]);
});

test('Ego 顶层导航拒绝 data URL，但继续允许安全检查通过的子资源', async () => {
  const calls = [];
  const page = { cdp: async (...args) => calls.push(args) };
  const outcome = await ego.handleEgoRequestEvent(page, {
    method: 'Fetch.requestPaused',
    params: { requestId: 'nav-data', resourceType: 'Document', request: { url: 'data:text/html,fixture' } },
  }, async () => {});
  assert.equal(outcome, 'blocked-navigation');
  assert.equal(calls[0][0], 'Fetch.failRequest');

  calls.length = 0;
  assert.equal(await ego.handleEgoRequestEvent(page, {
    method: 'Fetch.requestPaused',
    params: { requestId: 'subresource-data', resourceType: 'Image', request: { url: 'data:image/png;base64,AA==' } },
  }, async () => {}), 'continued');
});

test('Ego 初始 about:blank 文档允许通过，避免误报导航阻断', async () => {
  const calls = [];
  const page = { cdp: async (...args) => calls.push(args) };
  assert.equal(await ego.handleEgoRequestEvent(page, {
    method: 'Fetch.requestPaused',
    params: { requestId: 'initial-blank', resourceType: 'Document', request: { url: 'about:blank' } },
  }, async () => {}), 'continued');
  assert.equal(calls[0][0], 'Fetch.continueRequest');
});
