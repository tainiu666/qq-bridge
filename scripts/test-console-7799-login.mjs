import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = await mkdtemp(path.join(tmpdir(), 'qq-launch-'));
process.env.CONSOLE_UI_ROOT = root;
const { server } = await import('./console-ui.mjs');
const token = randomBytes(24).toString('hex');
let calls = 0;
const bridge = createServer((req, res) => {
  assert.equal(req.url, '/api/console/desktop-login');
  assert.equal(req.headers['x-console-token'], token);
  calls++;
  res.end(JSON.stringify({ code: 'a'.repeat(64) }));
});
try {
  for (const service of [bridge, server]) {
    service.listen(0, '127.0.0.1');
    await once(service, 'listening');
  }
  const port = bridge.address().port;
  const origin = 'http://127.0.0.1:' + server.address().port;
  const config = path.join(root, 'config.json');
  await writeFile(config, JSON.stringify({ consolePort: port, consoleToken: token }));
  const post = (route, headers) => fetch(origin + '/api/' + route, {
    method: 'POST', headers: { origin, 'content-type': 'application/json', ...headers }, body: '{}'
  });
  const proof = randomBytes(32);
  const file = path.join(root, 'state', 'console-launch.sha256');
  await mkdir(path.dirname(file));
  const launch = () => post('launch', { 'x-launch-proof': proof.toString('hex') });
  await writeFile(file, createHash('sha256').update(proof).digest('hex'));
  await utimes(file, new Date(), new Date(Date.now() - 60000));
  assert.equal((await launch()).status, 401);
  await utimes(file, new Date(), new Date());
  const { session } = await (await launch()).json();
  assert.match(session, /^[a-f0-9]{64}$/);
  assert.equal((await launch()).status, 401);
  const auth = { 'x-launch-session': session };
  assert.equal((await post('full-console', {})).status, 401);
  assert.equal((await post('full-console', { ...auth, origin: 'https://example.invalid' })).status, 403);
  assert.equal((await post('action', auth)).status, 401);
  assert.deepEqual(await (await post('full-console', auth)).json(), { port, code: 'a'.repeat(64) });
  await writeFile(config, JSON.stringify({ consolePort: port, consoleToken: token + 'x' }));
  assert.equal((await post('full-console', auth)).status, 401);
  assert.equal(calls, 1);
  console.log('7799 桌面授权、过期、重放、同源、动作隔离和轮换检查通过');
} finally {
  server.close();
  bridge.close();
  await rm(root, { recursive: true, force: true });
}
