// 离线行为回归：truncateText / truncateTextTail 头部与尾部统一按码点计数，
// 覆盖 emoji、中文、英文及混合边界；仅用 Node 内置库与冻结源码，
// 可独立运行：node scripts/test-four-2d.mjs
import assert from 'node:assert/strict';
import { truncateText, truncateTextTail, mdToPlain, splitForQQ } from '../src/md-to-plain.js';

const codes = (s) => Array.from(s);

// 结果中不允许出现任何未配对的代理码元。
function assertWellFormed(s, label) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, `孤立高代理 ${label} @${i}`);
      i++;
    } else {
      assert.ok(!(c >= 0xdc00 && c <= 0xdfff), `孤立低代理 ${label} @${i}`);
    }
  }
}

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

test('ASCII 基础与既有参数语义', () => {
  assert.equal(truncateText('abcdef', 3), 'abc');
  assert.equal(truncateText('abcdef', 6), 'abcdef');
  assert.equal(truncateText('abcdef', 99), 'abcdef');
  assert.equal(truncateText('abcdef', 0), '');
  assert.equal(truncateText('abcdef', -2), '');
  assert.equal(truncateText('abcdef', NaN), '');
  assert.equal(truncateText('abcdef', Infinity), '');
  assert.equal(truncateText('abcdef', 2.9), 'ab');
  assert.equal(truncateText('abcdef', '4'), 'abcd');
  assert.equal(truncateText(null, 5), '');
  assert.equal(truncateText(undefined, 5), '');
  assert.equal(truncateTextTail('abcdef', 3), 'def');
  assert.equal(truncateTextTail('abcdef', 6), 'abcdef');
  assert.equal(truncateTextTail('abcdef', 99), 'abcdef');
  assert.equal(truncateTextTail('abcdef', 0), '');
  assert.equal(truncateTextTail('abcdef', -1), '');
  assert.equal(truncateTextTail('abcdef', NaN), '');
  assert.equal(truncateTextTail('abcdef', Infinity), '');
  assert.equal(truncateTextTail('abcdef', 2.9), 'ef');
  assert.equal(truncateTextTail('abcdef', '3'), 'def');
  assert.equal(truncateTextTail(null, 5), '');
  assert.equal(truncateTextTail(undefined, 5), '');
});

test('emoji 头尾按码点计数：emoji 与中文、英文一样算 1 个字符', () => {
  assert.equal(truncateText('😀abc', 1), '😀');
  assert.equal(truncateText('😀abc', 2), '😀a');
  assert.equal(truncateText('a😀b', 2), 'a😀');
  assert.equal(truncateText('a😀b', 1), 'a');
  assert.equal(truncateText('🚀中', 1), '🚀');
  assert.equal(truncateTextTail('abc😀', 1), '😀');
  assert.equal(truncateTextTail('abc😀', 2), 'c😀');
  assert.equal(truncateTextTail('a😀b', 2), '😀b');
  assert.equal(truncateTextTail('a😀b', 1), 'b');
  assert.equal(truncateTextTail('😀😀😀', 2), '😀😀');
  assert.equal(truncateTextTail('中🚀', 1), '🚀');
  // 👨‍👩‍👧‍👦 共 7 个码点（4 个 emoji + 3 个 ZWJ）：按码点切，7 正好整个保留
  assert.equal(truncateText('👨‍👩‍👧‍👦x', 7), '👨‍👩‍👧‍👦');
  assert.equal(truncateTextTail('x👨‍👩‍👧‍👦', 7), '👨‍👩‍👧‍👦');
});

const MIXED = '中A😀b文😀😀c英文🚀Z';

test('中英文与 emoji 混合串：任意 max 下头尾都等于码点切片', () => {
  const cps = codes(MIXED);
  for (let max = 0; max <= cps.length + 2; max++) {
    const head = truncateText(MIXED, max);
    const tail = truncateTextTail(MIXED, max);
    assert.equal(head, cps.slice(0, max).join(''), `head max=${max}`);
    assert.equal(tail, cps.slice(Math.max(0, cps.length - max)).join(''), `tail max=${max}`);
    assert.ok(codes(head).length <= max, `head 码点数 max=${max}`);
    assert.ok(codes(tail).length <= max, `tail 码点数 max=${max}`);
    assertWellFormed(head, `head max=${max}`);
    assertWellFormed(tail, `tail max=${max}`);
  }
});

test('头尾互为镜像：tail(s,max) 等于 reverse(head(reverse(s),max))', () => {
  const reversed = codes(MIXED).reverse().join('');
  for (let max = 0; max <= codes(MIXED).length + 1; max++) {
    const mirror = codes(truncateText(reversed, max)).reverse().join('');
    assert.equal(truncateTextTail(MIXED, max), mirror, `max=${max}`);
  }
});

test('中英文边界截断不吞字也不多留', () => {
  const s = '中文abc英文';
  assert.equal(truncateText(s, 3), '中文a');
  assert.equal(truncateText(s, 5), '中文abc');
  assert.equal(truncateText(s, 6), '中文abc英');
  assert.equal(truncateTextTail(s, 3), 'c英文');
  assert.equal(truncateTextTail(s, 5), 'abc英文');
  assert.equal(truncateTextTail(s, 6), '文abc英文');
  const m = '中A😀B文';
  assert.equal(truncateText(m, 2), '中A');
  assert.equal(truncateText(m, 3), '中A😀');
  assert.equal(truncateText(m, 4), '中A😀B');
  assert.equal(truncateTextTail(m, 2), 'B文');
  assert.equal(truncateTextTail(m, 3), '😀B文');
  assert.equal(truncateTextTail(m, 4), 'A😀B文');
});

test('畸形代理输入不崩溃，且按码点处理并保持进度', () => {
  const s = 'a\uD83D\uDE00\uD83Db\uDE00';
  const cps = codes(s);
  for (let max = 0; max <= cps.length + 2; max++) {
    assert.equal(truncateText(s, max), cps.slice(0, max).join(''), `head max=${max}`);
    assert.equal(truncateTextTail(s, max), cps.slice(Math.max(0, cps.length - max)).join(''), `tail max=${max}`);
  }
});

test('同文件既有导出保持可用（mdToPlain / splitForQQ）', () => {
  assert.equal(mdToPlain('**你好** 😀'), '你好 😀');
  assert.equal(mdToPlain(null), '');
  const text = '中文😀ab\n第二行😀';
  const parts = splitForQQ(text, 3);
  assert.equal(parts.join(''), text);
  for (const p of parts) assertWellFormed(p, 'splitForQQ part');
});

let failed = 0;
for (const { name, fn } of cases) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL - ${name}`);
    console.error(err && err.stack ? err.stack : err);
  }
}
if (failed > 0) {
  console.error(`${failed}/${cases.length} failed`);
  process.exit(1);
}
console.log(`all ${cases.length} tests passed`);
