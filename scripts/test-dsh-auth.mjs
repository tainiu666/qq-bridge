// DSH 会话鉴权自检。默认使用临时密钥和本机夹具。
// 真机检查：node scripts/test-dsh-auth.mjs --live（使用 config.json 或 DSH_BASE_URL）。
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  NodeApiClient, discoverDshLaunchToken, discoverDshSessionCookie,
  readBrowserSessionSecret, mintBrowserSessionCookie, isLoopbackBase
} from '../src/dsh-client.js';

const live = process.argv.includes('--live');

function configuredBase() {
  if (process.env.DSH_BASE_URL) return process.env.DSH_BASE_URL.replace(/\/+$/, '');
  const file = fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8').replace(/^\uFEFF/, '');
  return String(JSON.parse(file)?.dsh?.baseUrl || 'http://127.0.0.1:3080').replace(/\/+$/, '');
}

async function startFixture(secret) {
  const server = http.createServer(async (req, res) => {
    try {
      const authority = req.headers.host;
      const name = 'dsh-auth-' + createHash('sha256').update(authority).digest('base64url');
      const value = String(req.headers.cookie || '').split(';').map(cookie => cookie.trim())
        .find(cookie => cookie.startsWith(name + '='))?.slice(name.length + 1);
      const [version, body, signature] = (value ?? '').split('.');
      let valid = false;
      if (version === 'v1' && body && signature) {
        const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
        const expected = createHmac('sha256', secret).update(body).digest();
        const actual = Buffer.from(signature, 'base64url');
        valid = payload.authority === authority && payload.expiresAt > Date.now()
          && actual.length === expected.length && timingSafeEqual(actual, expected);
      }
      if (!valid || req.method !== 'POST') {
        res.writeHead(401);
        res.end();
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const values = { '/api/settings/describe': { namespaces: [] }, '/api/agentPresets/list': { presets: [{ id: 'fixture' }] } };
      assert.ok(Object.hasOwn(values, req.url));
      assert.equal(message.type, 'client-request');
      assert.equal('/api/' + message.method, req.url);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'server-response', rpcId: message.rpcId, result: { ok: true, value: values[req.url] } }));
    } catch {
      res.writeHead(400);
      res.end();
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return server;
}

async function verify(base) {
  assert.ok(isLoopbackBase(base), '鉴权自检需要本机回环地址');
  assert.equal(isLoopbackBase('http://10.0.0.5:3080'), false);
  const secret = readBrowserSessionSecret();
  assert.equal(secret?.byteLength, 32, '应读到 32 字节的 browser-session 密钥');
  const [name, value] = mintBrowserSessionCookie(base, secret).split(';')[0].split('=');
  assert.ok(name.startsWith('dsh-auth-'));
  const [version, body, signature] = value.split('.');
  assert.equal(version, 'v1');
  assert.ok(signature);
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  assert.equal(payload.authority, new URL(base).host);
  assert.ok(payload.expiresAt > payload.issuedAt && payload.expiresAt - payload.issuedAt <= 30 * 86400000);

  const cookie = discoverDshSessionCookie(base);
  assert.ok(cookie, '应生成本机会话 Cookie');
  const describe = await fetch(base + '/api/settings/describe', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'test-auth', method: 'settings/describe', payload: { args: {} } }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(describe.status, 200);
  assert.equal((await describe.json()).result?.ok, true);

  const client = new NodeApiClient(base, 5000, { tokenExplicit: false });
  const presets = await client.callUnary('agentPresets/list', {});
  assert.ok(presets.result?.value?.presets?.length, '客户端应读到预设列表');
  assert.equal(client._strategy, 'minted');

  for (let i = 0; i < 3; i++) {
    client.invalidateAuth();
    const again = await client.callUnary('settings/describe', {});
    assert.equal(again.result?.ok, true);
    assert.equal(client._strategy, 'minted', '普通断线后仍应使用本机密钥');
  }
  const firstCookie = client.cookie;
  client._cookieExpiresAt = Date.now() - 1;
  await new Promise(resolve => setTimeout(resolve, 2));
  assert.equal((await client.callUnary('settings/describe', {})).result?.ok, true);
  assert.notEqual(client.cookie, firstCookie, '过期的 Cookie 应重新签发');

  const stale = discoverDshLaunchToken();
  if (stale) {
    const url = new URL(base);
    url.searchParams.set('token', stale);
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
    assert.notEqual(response.status, 303, '旧启动令牌不应换到 Cookie');
  }
  console.log('PASS DSH 会话鉴权、失效后恢复与过期重签' + (live ? '（本机 DSH）' : '（隔离夹具）'));
}

if (live) {
  await verify(configuredBase());
} else {
  const temp = fs.realpathSync(os.tmpdir());
  const fixtureHome = fs.mkdtempSync(path.join(temp, 'qq-dsh-auth-'));
  let server;
  try {
    const secret = randomBytes(32);
    fs.writeFileSync(path.join(fixtureHome, '.credentials.yaml'), JSON.stringify({
      records: { 'client-connection/browser-session': { kind: 'grant', payload: { version: 1, secret: secret.toString('base64url') } } }
    }));
    process.env.DSH_HOME = fixtureHome;
    process.env.DSH_LAUNCH_TOKEN = 'offline-fixture-old-launch-token';
    server = await startFixture(secret);
    await verify('http://127.0.0.1:' + server.address().port);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    const resolved = fs.realpathSync(fixtureHome);
    assert.equal(path.dirname(resolved), temp);
    assert.match(path.basename(resolved), /^qq-dsh-auth-/);
    fs.rmSync(resolved, { recursive: true, force: true });
  }
}
