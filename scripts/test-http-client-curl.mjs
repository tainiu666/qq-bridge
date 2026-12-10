import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import childProcess from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { after, test } from 'node:test';

const originalSpawn = childProcess.spawn;
const originalLookup = dns.promises.lookup;
const calls = [];
const plans = [];

dns.promises.lookup = async (host) => {
  if (['cn.bing.com', 'x.com', 'twitter.com'].includes(host)) {
    return [{ address: '93.184.216.34', family: 4 }];
  }
  if (host === '127.0.0.1') return [{ address: '127.0.0.1', family: 4 }];
  throw new Error(`unexpected fixture hostname ${host}`);
};

childProcess.spawn = (command, args, options) => {
  assert.equal(command, 'curl');
  const call = { args, options, killed: false };
  calls.push(call);
  const plan = plans.shift() || { status: 200, delayMs: 0, body: 'fixture' };
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {
    call.killed = true;
    queueMicrotask(() => child.emit('close', -9));
    return true;
  };
  const headerPath = args[args.indexOf('-D') + 1];
  const bodyPath = args[args.indexOf('-o') + 1];
  setTimeout(() => {
    if (call.killed) return;
    const headers = plan.location
      ? `HTTP/1.1 302 Found\r\nLocation: ${plan.location}\r\n\r\n`
      : 'HTTP/1.1 200 OK\r\n\r\n';
    fs.writeFileSync(headerPath, headers);
    fs.writeFileSync(bodyPath, plan.body || '');
    child.stdout.emit('data', Buffer.from(String(plan.status ?? (plan.location ? 302 : 200))));
    child.emit('close', 0);
  }, plan.delayMs);
  return child;
};
syncBuiltinESMExports();

let httpClient;
try {
  httpClient = await import('../src/http-client.js?fixture=curl-' + Date.now());
} catch (error) {
  childProcess.spawn = originalSpawn;
  dns.promises.lookup = originalLookup;
  syncBuiltinESMExports();
  throw error;
}
after(() => {
  childProcess.spawn = originalSpawn;
  dns.promises.lookup = originalLookup;
  syncBuiltinESMExports();
});

test('curl 兜底遇到私网重定向时在第二次连接前拦截', async () => {
  calls.length = 0;
  plans.push({ status: 302, location: 'http://127.0.0.1/private' });
  const result = await httpClient.curlFetch('https://cn.bing.com/images/search');
  assert.equal(result.ok, false);
  assert.match(result.error, /不在允许列表/);
  assert.equal(calls.length, 1);
});

test('curl 兜底跟随跨域重定向时移除 Cookie、自定义鉴权头与不安全头', async () => {
  calls.length = 0;
  plans.push(
    { status: 302, location: 'https://twitter.com/result' },
    { status: 200, body: 'ok' }
  );
  const result = await httpClient.curlFetch('https://x.com/result', {
    cookie: 'session=secret',
    headers: {
      authorization: 'Bearer secret',
      cookie: 'other=secret',
      host: 'attacker.example',
      'x-private-key': 'secret',
      accept: 'text/html'
    }
  });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].args.includes('cookie: session=secret'));
  assert.ok(!calls[0].args.some(value => /^(authorization|cookie|host): other=secret$/i.test(value)));
  assert.ok(!calls[1].args.some(value => /^(authorization|cookie|host|x-private-key):/i.test(value)));
  assert.ok(calls[1].args.includes('accept: text/html'));
});

test('curl 重定向链共用总超时预算', async () => {
  calls.length = 0;
  plans.push(
    { status: 302, location: 'https://twitter.com/slow', delayMs: 650 },
    { status: 200, body: 'late', delayMs: 800 }
  );
  const started = Date.now();
  const result = await httpClient.curlFetch('https://x.com/start', { timeoutMs: 1000 });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].killed, true);
  assert.ok(Date.now() - started < 1500, '每跳不能重新获得完整的超时预算');
});
