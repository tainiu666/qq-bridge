import test from 'node:test';
import assert from 'node:assert/strict';
import { autoSearchFallback, deepseekSearch } from '../src/web-search.js';

const ok = (provider, results) => async () => ({ query: 'q', provider, results });
const empty = (provider) => async () => ({ query: 'q', provider, results: [] });
const fail = (message) => async () => { throw new Error(message); };

test('预算用尽后不再调用中文与 Bing', async () => {
  let cn = 0, bing = 0;
  await assert.rejects(
    autoSearchFallback(
      () => new Promise(() => {}),
      async () => { cn++; return ok('cn', [{}])(); },
      async () => { bing++; return ok('bing', [{}])(); },
      { budgetMs: 40 }
    ),
    /总预算 40ms 已用尽/
  );
  assert.equal(cn, 0);
  assert.equal(bing, 0);
});

test('共享剩余预算：DeepSeek 失败后中文超时，Bing 不执行', async () => {
  const calls = [];
  await assert.rejects(
    autoSearchFallback(
      async () => { calls.push('ds'); throw new Error('ds down'); },
      (remainingMs) => { calls.push('cn'); assert.ok(remainingMs > 0 && remainingMs <= 120); return new Promise(() => {}); },
      async () => { calls.push('bing'); return ok('bing', [{}])(); },
      { budgetMs: 120 }
    ),
    /中文引擎失败.*总预算 120ms 已用尽/
  );
  assert.deepEqual(calls, ['ds', 'cn']);
});

test('预算充足时保留 ds→cn→bing 顺序与原结果', async () => {
  const calls = [];
  const out = await autoSearchFallback(
    async (remainingMs) => { calls.push('ds'); assert.ok(remainingMs > 0 && remainingMs <= 1000); throw new Error('ds down'); },
    async () => { calls.push('cn'); return empty('cn')(); },
    async () => { calls.push('bing'); return ok('bing', [{ title: 'B' }])(); },
    { budgetMs: 1000 }
  );
  assert.equal(out.provider, 'bing');
  assert.match(out.note, /中文引擎也失败，已回退 Bing/);
  assert.deepEqual(calls, ['ds', 'cn', 'bing']);
});

test('不传预算时旧行为与三段错误信息不变', async () => {
  await assert.rejects(
    autoSearchFallback(fail('ds down'), fail('cn down'), fail('bing down')),
    /DeepSeek 搜索不可用：ds down；中文引擎失败：cn down；Bing 兜底也失败：bing down/
  );
  const out = await autoSearchFallback(empty('deepseek'), ok('cn', [{ title: 'x' }]), fail('never'));
  assert.equal(out.fallbackFrom, 'deepseek');
});

test('fallback stages share an absolute deadline including redirects', async () => {
  const { safeFetch } = await import('../src/safe-fetch.js');
  await assert.rejects(deepseekSearch('fixture', {
    apiKey: 'fixture', baseURL: 'https://offline.invalid', deadlineMs: Date.now() - 1
  }), /搜索总时限/);
  const deadlines = [];
  const attempt = async (_, deadline) => { deadlines.push(deadline); return { results: [] }; };
  await autoSearchFallback(attempt, attempt, attempt, { budgetMs: 1000 });
  assert.equal(deadlines.length, 3);
  assert.ok(Number.isFinite(deadlines[0]));
  assert.equal(new Set(deadlines).size, 1);
  await assert.rejects(safeFetch('invalid', 100, { deadlineMs: Date.now() - 1 }), /总时限/);
});
