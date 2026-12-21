import test from 'node:test';
import assert from 'node:assert/strict';
import { jointListen } from '../src/joint-listen.js';

const row = (text, original, reference, tuned) => ({ text, original, reference, tuned });
const render = (rows, title = '批次') => jointListen([{ title, rows }]);

test('渲染离线中文 HTML，三轨并排并保留 ../ 相对路径', () => {
  const html = render([row('第一句 <测试>', '批次/原版.wav', '../批次/0.wav', '批次/调参.wav')], '标题 <b>&');
  assert.match(html, /^<!doctype html>/i);
  assert.match(html, /<html lang="zh-CN">/);
  assert.match(html, /<meta charset="utf-8">/);
  for (const label of ['原版', '重选参考', '联合调参']) assert.equal(html.split(`<figcaption>${label}</figcaption>`).length - 1, 1);
  assert.equal((html.match(/<audio controls preload="metadata"/g) || []).length, 3);
  assert.ok(html.includes('src="%E6%89%B9%E6%AC%A1/%E5%8E%9F%E7%89%88.wav"'));
  assert.ok(html.includes('src="../%E6%89%B9%E6%AC%A1/0.wav"'));
  assert.ok(html.includes('src="%E6%89%B9%E6%AC%A1/%E8%B0%83%E5%8F%82.wav"'));
  assert.ok(html.includes('第一句 &lt;测试&gt;'));
  assert.ok(html.includes('标题 &lt;b&gt;&amp;'));
  assert.ok(!html.includes('<b>'));
  assert.ok(!/https?:\/\//.test(html));
});

test('拒绝危险路径', () => {
  const bad = [
    '', '   ', '/etc/0.wav', '//host/0.wav', 'C:/x/0.wav', 'c:\\x\\0.wav', '\\\\host\\share\\0.wav',
    'http://evil/0.wav', 'file:///0.wav', 'javascript:alert(1).wav', 'data:audio/wav;base64,AA',
    'foo:bar.wav', 'a/./0.wav', 'a//0.wav', 'a/0.mp3', 'a/0.wav?x=1', 'a/0.wav#x',
    'a/0.wav\n', 'a/0.wav\u0000', '%2e%2e/0.wav', '%2f/0.wav', '.wav', '../', '../批次/'
  ];
  for (const path of bad) {
    assert.throws(() => render([row('句子', path, 'a.wav', 'b.wav')]), Error, `应拒绝: ${JSON.stringify(path)}`);
    assert.throws(() => render([row('句子', 'a.wav', path, 'b.wav')]), Error, `应拒绝: ${JSON.stringify(path)}`);
    assert.throws(() => render([row('句子', 'a.wav', 'b.wav', path)]), Error, `应拒绝: ${JSON.stringify(path)}`);
  }
});

test('允许父级相对路径并转义文件名和属性', () => {
  const html = render([row('', '../../a b/1.wav', '../批次/0(1).wav', '批次/a&b\'c"d.wav')]);
  assert.ok(html.includes('src="../../a%20b/1.wav"'));
  assert.ok(html.includes('src="../%E6%89%B9%E6%AC%A1/0(1).wav"'));
  assert.ok(html.includes('src="%E6%89%B9%E6%AC%A1/a%26b&#39;c%22d.wav"'));
  assert.ok(!html.includes('c"d.wav'));
});

test('转义标题和台词中的 HTML，不注入标签', () => {
  const html = render([row('<img src=x onerror=alert(1)> & "引号" \'单引号\'', 'a.wav', 'b.wav', 'c.wav')], '<script>alert(1)</script>');
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<img'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;引号&quot; &#39;单引号&#39;'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
});

test('纯函数且不修改入参，空输入可用', () => {
  const groups = [{ title: '组', rows: [row('句', '../批次/0.wav', 'b.wav', 'c.wav')] }];
  const before = JSON.parse(JSON.stringify(groups));
  assert.equal(jointListen(groups), jointListen(groups));
  assert.deepEqual(groups, before);
  assert.ok(jointListen([]).includes('暂无试听内容'));
  assert.ok(jointListen([{ title: '空组', rows: [] }]).includes('<h2>空组</h2>'));
});

test('校验输入结构', () => {
  assert.throws(() => jointListen(), TypeError);
  assert.throws(() => jointListen({}), TypeError);
  assert.throws(() => jointListen([null]), TypeError);
  assert.throws(() => jointListen([{ title: 'x' }]), TypeError);
  assert.throws(() => jointListen([{ title: 'x', rows: [null] }]), TypeError);
  assert.throws(() => jointListen([{ title: 'x', rows: [{ text: 1, original: 'a.wav', reference: 'b.wav', tuned: 'c.wav' }] }]), TypeError);
});
