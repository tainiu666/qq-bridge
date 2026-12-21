import assert from 'node:assert/strict';
import { server, PAGE_HTML } from './console-ui.mjs';

assert.match(PAGE_HTML, /x-console-token/, '7799 页面动作请求必须带 x-console-token');
assert.match(PAGE_HTML, /actionRequest\(action\)/, '7799 页面必须走带令牌重试的 actionRequest');
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const base = 'http://127.0.0.1:' + port;
try {
  // 错误令牌/无令牌都必须被拦下，且请求不能走到真正执行 stop/start/restart 的分支
  for (const action of ['start','stop','restart','restartFull','dshPause','dshStart','dshRestart','dshResume']) for (const headers of [
    { 'content-type': 'application/json' },
    { 'content-type': 'application/json', 'x-console-token': 'wrong-token' },
  ]) {
    const r = await fetch(base + '/api/action', { method: 'POST', headers: { ...headers, origin: base }, body: JSON.stringify({ action }) });
    const body = await r.json();
    assert.ok([401, 503].includes(r.status), '动作接口必须要求有效控制台令牌，实际 ' + r.status);
    assert.equal(body.ok, false);
    assert.match(body.error, /令牌/);
  }
  // 读接口仍按原契约工作（Host/Origin 校验后返回状态；不触发任何写动作）
  const badOrigin = await fetch(base + '/api/action', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.example' }, body: JSON.stringify({ action: 'stop' }) });
  assert.equal(badOrigin.status, 403);
  console.log('✓ 7799 /api/action 令牌闸门通过');
} finally {
  await new Promise((resolve) => server.close(resolve));
}
