// 离线回归：HTML 文本去重工具与 CDP 探测工具。
// 跑法：node scripts/test-html-text.mjs（不访问外网，仅本地 loopback）。
import assert from 'node:assert/strict';
import http from 'node:http';
import { decodeEntities, stripTags } from '../src/html-text.js';
import { httpJson, waitDevtoolsTarget, waitDevtoolsUrl } from '../src/devtools-probe.js';

let pass = 0;
let failures = 0;
async function test(name, run) {
  try { await run(); pass++; console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

await test('stripTags 去除 script/style 块与注释、标签', async () => {
  const html = '<div>头部<script>alert(1)</script><style>.a{color:red}</style><!-- 注释 -->正文<b>加粗</b></div>';
  assert.equal(stripTags(html), '头部 正文 加粗');
});

await test('stripTags 解码数字与命名实体', async () => {
  assert.equal(stripTags('A &amp; B &lt; C &gt; D &quot;E&quot; F&apos;G&#39;H'), 'A & B < C > D "E" F\'G\'H');
  assert.equal(stripTags('&#x4E2D;&#25991;&nbsp;空格'), '中文 空格');
  assert.equal(stripTags('&unknown; &amp 保留'), '&unknown; &amp 保留');
});

await test('stripTags 压缩空白并 trim，未知实体不吞掉', async () => {
  assert.equal(stripTags('  a\n\t  b   c  '), 'a b c');
  assert.equal(stripTags('a&nbsp;&nbsp;b'), 'a b');
  assert.equal(stripTags('&lt;script&gt;alert(1)&lt;/script&gt;'), '<script>alert(1)</script>');
});

await test('decodeEntities 纯解码、保留非法码点实体', async () => {
  assert.equal(decodeEntities('x &amp; y'), 'x & y');
  assert.equal(decodeEntities('&#0; &#xD800; &#x110000;'), '&#0; &#xD800; &#x110000;');
  assert.equal(decodeEntities('😀 &#128512;'), '😀 😀');
});

await test('stripTags 处理空值与非字符串输入', async () => {
  assert.equal(stripTags(null), '');
  assert.equal(stripTags(undefined), '');
  assert.equal(decodeEntities(undefined), '');
  assert.equal(stripTags(123), '123');
});

await test('httpJson 解析本地 JSON 响应', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/1' }]));
    } else if (req.url === '/text') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('not json');
    } else {
      res.writeHead(500);
      res.end('{}');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const data = await httpJson(`http://127.0.0.1:${port}/json`, 1000);
    assert.deepEqual(data, [{ type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/1' }]);
    assert.equal(await httpJson(`http://127.0.0.1:${port}/text`, 1000), null);
    assert.deepEqual(await httpJson(`http://127.0.0.1:${port}/status`, 1000), {}, '非 2xx 但合法 JSON 保持原有解析语义');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await test('httpJson 连接失败/超时返回 null', async () => {
  assert.equal(await httpJson('http://127.0.0.1:1/json', 300), null);
  const server = http.createServer(() => { /* 故意不响应 */ });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const start = Date.now();
    assert.equal(await httpJson(`http://127.0.0.1:${port}/slow`, 150), null);
    assert.ok(Date.now() - start < 2000, 'timeout 应尽快返回 null');
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

await test('waitDevtoolsTarget 轮询到 page 目标并支持空值参数', async () => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (hits < 2) res.end(JSON.stringify([]));
    else res.end(JSON.stringify([{ type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/2' }]));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const target = await waitDevtoolsTarget(port, Date.now() + 2000, { intervalMs: 20, probeTimeoutMs: 300, emptyValue: '' });
    assert.equal(target.webSocketDebuggerUrl, 'ws://127.0.0.1/devtools/page/2');
    const url = await waitDevtoolsUrl(port, Date.now() + 2000);
    assert.equal(url, target.webSocketDebuggerUrl);
    assert.equal(new URL(url).protocol, 'ws:');
    assert.ok(hits >= 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await test('waitDevtoolsTarget 超时返回调用点指定的空值', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([{ type: 'other', webSocketDebuggerUrl: 'ws://x' }]));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    assert.equal(await waitDevtoolsTarget(port, Date.now() + 120, { intervalMs: 20, probeTimeoutMs: 200, emptyValue: null }), null);
    assert.equal(await waitDevtoolsTarget(port, Date.now() + 120, { intervalMs: 20, probeTimeoutMs: 200, emptyValue: '' }), '');
    assert.equal(await waitDevtoolsUrl(port, Date.now() + 120, { intervalMs: 20 }), '');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

console.log(`\n${pass} passed, ${failures} failed`);
process.exitCode = failures ? 1 : 0;
