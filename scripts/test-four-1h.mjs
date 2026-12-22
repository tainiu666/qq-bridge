// 离线回归：必应图片搜索备用 JSON 解析（普通 JSON 与 JSON 转义路径）。
// 运行：node scripts/test-four-1h.mjs
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const imageViewUrl = pathToFileURL(path.resolve(scriptDir, '../src/image-view.js')).href;

const state = { calls: [], handler: null };
globalThis.__fourOneHourOffline = state;

const safeFetchStub = [
  "const state = globalThis.__fourOneHourOffline;",
  "export async function safeFetch(url, maxBytes, options) {",
  "  state.calls.push({ url, maxBytes, options });",
  "  return await state.handler(url, options);",
  "}",
  "export async function safeFetchBuffer() { throw new Error('离线回归不应调用 safeFetchBuffer'); }"
].join('\n');

const mediaStub = [
  "export const MEDIA_DEFAULTS = Object.freeze({ maxModelBytes: 1048576, maxLongEdge: 1280 });",
  "export function normalizeImageForModel() { throw new Error('离线回归不应调用图片归一化'); }",
  "export function sniffImage() { return null; }"
].join('\n');

const toDataUrl = (source) => 'data:text/javascript;charset=utf-8,' + encodeURIComponent(source);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.split('?')[0] === imageViewUrl) {
      if (specifier === './safe-fetch.js') return { url: toDataUrl(safeFetchStub), shortCircuit: true };
      if (specifier === './media-normalize.js') return { url: toDataUrl(mediaStub), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  }
});

const { imageSearch } = await import(imageViewUrl);

const bingUrl = 'https://cn.bing.com/images/search?';
const so360Url = 'https://image.so.com/j?';

const searchBing = async (html, opts = {}) => {
  state.calls = [];
  state.handler = async (url) => {
    if (url.startsWith(bingUrl)) return { statusCode: 200, body: html, url };
    throw new Error('离线回归出现未预期 URL：' + url);
  };
  const result = await imageSearch('离线测试', { engine: 'bing', limit: 5, ...opts });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.engine, 'bing');
  return result;
};

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('备用解析：普通 JSON 中的 murl/turl', async () => {
  const html = '<script>window.__bing = {"items":[{"murl":"https://img.example.test/cat.jpg?w=800&h=600","turl":"https://th.example.test/cat-thumb.jpg"},{"murl":"https://img.example.test/dog.png","turl":"https://th.example.test/dog-thumb.png"}]};</script>';
  const result = await searchBing(html);
  assert.deepEqual(result.results.map((r) => r.imageUrl), [
    'https://img.example.test/cat.jpg?w=800&h=600',
    'https://img.example.test/dog.png'
  ]);
  assert.deepEqual(result.results.map((r) => r.thumbUrl), [
    'https://th.example.test/cat-thumb.jpg',
    'https://th.example.test/dog-thumb.png'
  ]);
  assert.equal(result.results[0].site, 'img.example.test');
});

test('备用解析：JSON 转义路径还原为可用直链', async () => {
  const html = '<script>var data = {"murl":"https:\\/\\/img.example.test\\/pics\\/cat.jpg?x=1\\u0026y=2","turl":"https:\\/\\/th.example.test\\/pics\\/cat-t.jpg"};</script>';
  const result = await searchBing(html);
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].imageUrl, 'https://img.example.test/pics/cat.jpg?x=1&y=2');
  assert.equal(result.results[0].thumbUrl, 'https://th.example.test/pics/cat-t.jpg');
  assert.equal(result.results[0].site, 'img.example.test');
});

test('原有 HTML 实体解析保持兼容', async () => {
  const html = '<a m="{&quot;murl&quot;:&quot;https://img.example.test/entity.jpg&quot;,&quot;turl&quot;:&quot;https://th.example.test/entity-t.jpg&quot;}"></a>';
  const result = await searchBing(html);
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].imageUrl, 'https://img.example.test/entity.jpg');
  assert.equal(result.results[0].thumbUrl, 'https://th.example.test/entity-t.jpg');
});

test('auto：360 无结果时回退到必应备用解析', async () => {
  const html = '<script>var data = {"murl":"https://img.example.test/fallback.jpg","turl":"https://th.example.test/fallback-t.jpg"};</script>';
  state.calls = [];
  state.handler = async (url) => {
    if (url.startsWith(so360Url)) return { statusCode: 200, body: '{"list":[]}', url };
    if (url.startsWith(bingUrl)) return { statusCode: 200, body: html, url };
    throw new Error('离线回归出现未预期 URL：' + url);
  };
  const result = await imageSearch('离线测试', { limit: 3 });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.engine, 'bing');
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].imageUrl, 'https://img.example.test/fallback.jpg');
  assert.ok(state.calls.some((call) => call.url.startsWith(so360Url)));
  assert.ok(state.calls.some((call) => call.url.startsWith(bingUrl)));
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    process.stdout.write('ok - ' + name + '\n');
  } catch (error) {
    failed += 1;
    process.stderr.write('not ok - ' + name + '\n' + (error?.stack || String(error)) + '\n');
  }
}
if (failed) {
  process.exitCode = 1;
} else {
  process.stdout.write('\n' + tests.length + ' 项离线回归全部通过\n');
}
