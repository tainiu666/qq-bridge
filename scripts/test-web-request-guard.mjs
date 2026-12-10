import assert from 'node:assert/strict';
import dns from 'node:dns';
import { test } from 'node:test';

const originalLookup = dns.promises.lookup;
dns.promises.lookup = async (host) => {
  if (host === 'public.example.test') return [{ address: '93.184.216.34', family: 4 }];
  if (host === 'private.example.test') return [{ address: '127.0.0.1', family: 4 }];
  throw new Error('unexpected fixture hostname ' + host);
};
let guard;
try { guard = await import('../src/web-request-guard.js?fixture=' + Date.now()); }
finally { dns.promises.lookup = originalLookup; }

test('browser request guard accepts public web URLs and local browser-internal URLs', async () => {
  assert.equal((await guard.validateBrowserRequest('https://public.example.test/page')).hostname, 'public.example.test');
  assert.equal((await guard.validateBrowserRequest('data:text/plain,fixture')).protocol, 'data:');
  await assert.rejects(guard.validateBrowserNavigation('data:text/html,fixture'), /HTTP\(S\)/);
  assert.equal((await guard.validateBrowserNavigation('https://public.example.test/page')).hostname, 'public.example.test');
});

test('browser request guard blocks private redirects, credentials, and unusual ports', async () => {
  await assert.rejects(guard.validateBrowserRequest('http://private.example.test/'), /内网|本机|禁止/);
  await assert.rejects(guard.validateBrowserRequest('https://user:pass@public.example.test/'), /凭据/);
  await assert.rejects(guard.validateBrowserRequest('https://public.example.test:9200/'), /端口/);
});
