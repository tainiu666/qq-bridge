import test from 'node:test';
import assert from 'node:assert/strict';
import { characterLookup, characterLookupNotice } from '../src/lookup.js';

const realFetch = globalThis.fetch;
const reply = (status, body) => ({ status, text: async () => body });
const searchHtml = (title) =>
  `<div class="mw-search-result-heading"><a href="/${encodeURIComponent(title)}" title="${title}"></a></div>`;
const pageHtml = (text) => `<div id="mw-content-text">${text}<div class="printfooter"></div>`;
const anilistBody = (characters) => JSON.stringify({ data: { Page: { characters } } });
const isAnilist = (url) => String(url).includes('graphql.anilist.co');

test('全部数据源失败：status=failed，MCP 标记 isError 且不冒充无结果', async (t) => {
  t.after(() => { globalThis.fetch = realFetch; });
  const calls = [];
  globalThis.fetch = async (url) => { calls.push(String(url)); throw new Error('network down'); };
  const r = await characterLookup('菲比');
  assert.equal(r.found, false);
  assert.equal(r.status, 'failed');
  assert.equal(r.failed, true);
  assert.equal(r.partial, false);
  assert.deepEqual(Object.keys(r.errors).sort(), ['anilist', 'moegirl']);
  assert.equal(calls.length, 2);
  const notice = characterLookupNotice(r);
  assert.equal(notice.isError, true);
  assert.match(notice.prefix, /不能据此判断角色不存在/);
});

test('仅 AniList 失败且萌百无结果：status=partial，不当作查无此角色', async (t) => {
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (url) => {
    if (isAnilist(url)) throw new Error('anilist 503');
    return reply(200, '<html></html>');
  };
  const r = await characterLookup('菲比');
  assert.equal(r.found, false);
  assert.equal(r.status, 'partial');
  assert.equal(r.partial, true);
  const notice = characterLookupNotice(r);
  assert.equal(notice.isError, false);
  assert.match(notice.prefix, /不代表角色不存在/);
});

test('两个数据源都正常但无结果：status=empty', async (t) => {
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (url) => isAnilist(url)
    ? reply(200, anilistBody([]))
    : reply(200, '<html></html>');
  const r = await characterLookup('菲比');
  assert.equal(r.found, false);
  assert.equal(r.status, 'empty');
  assert.equal(r.failed, false);
  assert.equal(r.partial, false);
  assert.equal(r.errors, undefined);
  assert.match(characterLookupNotice(r).prefix, /可确认不是网络故障/);
});

test('萌百命中但 AniList 失败：partial + found + 仍抓正文', async (t) => {
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (isAnilist(s)) throw new Error('anilist down');
    if (s.includes('index.php')) return reply(200, searchHtml('菲比'));
    return reply(200, pageHtml('菲比是鸣潮角色'));
  };
  const r = await characterLookup('菲比');
  assert.equal(r.found, true);
  assert.equal(r.status, 'partial');
  assert.equal(r.moegirlTop.text, '菲比是鸣潮角色');
  assert.match(characterLookupNotice(r).prefix, /结果不完整/);
});

test('AniList 命中且萌百正常空：status=found', async (t) => {
  t.after(() => { globalThis.fetch = realFetch; });
  const char = { name: { full: '菲比', native: 'フィービー', alternative: [] }, media: { nodes: [{ title: { native: '鸣潮' } }] } };
  globalThis.fetch = async (url) => isAnilist(url)
    ? reply(200, anilistBody([char]))
    : reply(200, '<html></html>');
  const r = await characterLookup('菲比');
  assert.equal(r.found, true);
  assert.equal(r.status, 'found');
  assert.equal(r.anilist[0].name, '菲比');
  assert.equal(characterLookupNotice(r).prefix, '');
});

test('withMoegirl=false 时 AniList 失败仍是 failed，不发请求给萌百', async (t) => {
  t.after(() => { globalThis.fetch = realFetch; });
  const calls = [];
  globalThis.fetch = async (url) => { calls.push(String(url)); throw new Error('offline'); };
  const r = await characterLookup('菲比', { withMoegirl: false });
  assert.equal(r.status, 'failed');
  assert.equal(calls.length, 1);
  assert.equal(r.errors.moegirl, undefined);
});
