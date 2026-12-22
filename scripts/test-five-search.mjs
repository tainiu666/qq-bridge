import test from 'node:test';
import assert from 'node:assert/strict';
import { autoSearchFallback } from '../src/web-search.js';

const ok = (provider, results) => async () => ({ query: 'q', provider, results });
const empty = (provider) => async () => ({ query: 'q', provider, results: [] });
const fail = (message, code) => async () => {
  throw Object.assign(new Error(message), code ? { code } : {});
};

test('DeepSeek 返回 0 条时回退搜狗+百度', async () => {
  const out = await autoSearchFallback(
    empty('deepseek'),
    ok('cn', [{ title: '中文结果' }]),
    fail('不应调用 Bing')
  );
  assert.equal(out.provider, 'cn');
  assert.equal(out.results.length, 1);
  assert.equal(out.fallbackFrom, 'deepseek');
  assert.match(out.note, /DeepSeek 搜索无结果/);
});

test('DeepSeek 无结果且中文引擎抛错时回退 Bing', async () => {
  const out = await autoSearchFallback(
    empty('deepseek'),
    fail('中文挂了'),
    ok('bing', [{ title: 'Bing 结果' }])
  );
  assert.equal(out.provider, 'bing');
  assert.match(out.note, /已回退 Bing/);
});

test('中文引擎返回空数组也继续回退 Bing', async () => {
  const out = await autoSearchFallback(
    fail('x', 'NO_KEY'),
    empty('cn'),
    ok('bing', [{ title: 'Bing 结果' }])
  );
  assert.equal(out.provider, 'bing');
  assert.match(out.note, /未配置 DeepSeek 搜索凭据/);
});

test('三家全失败时错误信息带齐三段原因', async () => {
  await assert.rejects(
    autoSearchFallback(fail('ds down'), fail('cn down'), fail('bing down')),
    /DeepSeek 搜索不可用：ds down；中文引擎失败：cn down；Bing 兜底也失败：bing down/
  );
});
