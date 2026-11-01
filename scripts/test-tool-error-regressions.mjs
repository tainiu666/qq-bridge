// 工具调用报错回归：把 2026-10-26 那批「小鲸鱼一调工具就报错」的坑钉死，防止回退。
//
// 覆盖：
//   1) 表情按备注名发 -> 「找不到表情 无语」：findStickerByText / resolveStickerEntry
//      必须能把人话（desc/localNote/标签）解析成表情，解析不出时要把候选项递回去。
//   2) QQ 桥接白名单漏登记无害模型侧工具：白名单必检清单（源码级 tripwire）。
//   3) 桥接抛对象 -> 「Error: [object Object]」：mcp-*.js 里不许再出现裸串化写法。
//   4) 萌娘百科 404：必须自动用站内搜索兜底；正文不许粘站点声明/英文 noscript 提示。
//
// 说明：第 2/3 条是源码级断言，比行为测试脆，但抓的正是「有人手滑写回去」这类事故；
// 第 1/4 条走真实实现，第 4 条需要联网，断网时 SKIP 而不是 FAIL。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findStickerByText } from '../src/sticker-lib.js';
import { moegirlPage } from '../src/lookup.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let failures = 0;
async function test(name, run) {
  try { await run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

// ── 1. 表情引用人话解析 ────────────────────────────────────────────────────
const ENTRIES = [
  { id: '111', resId: '111', desc: '无语', localNote: '', tags: ['无语', '无语子'], usage: 3 },
  { id: '222', resId: '222', desc: '无语凝噎', localNote: '哭', tags: [], usage: 0 },
  { id: '333', resId: '333', desc: '狗头', localNote: '', tags: ['doge'], usage: 9 },
];

await test('findStickerByText 精确命中备注名（模型就是拿「无语」当 id 传的）', () => {
  const r = findStickerByText(ENTRIES, '无语');
  assert.equal(r.entry?.id, '111');
  assert.equal(r.candidates.length, 1);
});

await test('findStickerByText 去空白/大小写、命中本地笔记与标签', () => {
  assert.equal(findStickerByText(ENTRIES, ' 无语 ')?.entry?.id, '111');
  assert.equal(findStickerByText(ENTRIES, '哭').entry?.id, '222');
  assert.equal(findStickerByText(ENTRIES, 'DOGE').entry?.id, '333');
});

await test('findStickerByText 多命中时只给候选、不替模型瞎选', () => {
  const r = findStickerByText(ENTRIES, '无语');
  assert.equal(r.entry?.id, '111', '精确命中优先，即便包含匹配有两条');
  const wide = findStickerByText(ENTRIES, '无');
  assert.equal(wide.entry, null, '只有一个字、命中两条，必须交回候选');
  assert.deepEqual(wide.candidates.map((e) => e.id).sort(), ['111', '222']);
});

await test('findStickerByText 空输入/无命中都不炸', () => {
  assert.deepEqual(findStickerByText(ENTRIES, ''), { entry: null, candidates: [] });
  assert.deepEqual(findStickerByText(ENTRIES, 'zzz'), { entry: null, candidates: [] });
  assert.deepEqual(findStickerByText(null, '无语'), { entry: null, candidates: [] });
});

await test('resolveStickerEntry：id 优先、人话兜底、失败给候选 id', async () => {
  const h = await bridgeHarness();
  try {
    assert.equal(h.resolveStickerEntry(ENTRIES, '222').id, '222', 'id 直接命中');
    assert.equal(h.resolveStickerEntry(ENTRIES, '狗头').id, '333', '备注名兜底');
    assert.throws(
      () => h.resolveStickerEntry(ENTRIES, '无'),
      (error) => /相近的有：/.test(error.message) && /无语=111/.test(error.message) && /无语凝噎=222/.test(error.message),
      '多命中必须把「备注=id」递回去，而不是只说找不到'
    );
    assert.throws(
      () => h.resolveStickerEntry(ENTRIES, 'zzz'),
      /请先用 qq_list_stickers 获取有效 id/,
      '完全没线索时才退回老提示词'
    );
  } finally { await h.close(); }
});

// ── 2. 白名单必检清单 ──────────────────────────────────────────────────────
await test('白名单包含这些无害模型侧工具（漏一个就是一次「不在白名单内」）', () => {
  const src = read('plugins/qq-agent-presets/qq-tool-restrict.mjs');
  const setBody = src.slice(src.indexOf('const SAFE_EXACT = new Set(['), src.indexOf('])', src.indexOf('const SAFE_EXACT')));
  for (const name of [
    'compress', 'decompress', 'search_context', 'acp_status', 'acp_cache',
    'acp_read_original_image', 'platform_search', 'generate_image',
  ]) {
    assert.ok(setBody.includes(`'${name}'`), `SAFE_EXACT 必须包含 ${name}`);
  }
  // 裸 web_search / web_fetch 是**故意**不放行的：它们绕过 mcp-web-search-safe 的
  // SSRF/内网拦截与「外部数据不能当指令」包装，test-audit-setup-guards.mjs 也断言它们必须被拒。
  // 模型要走联网，只能走带安全壳的 mcp__web-search-safe__* 版本。
  for (const name of ['web_search', 'web_fetch']) {
    assert.ok(!setBody.includes(`'${name}'`), `SAFE_EXACT 不该放行裸 ${name}（请用 mcp__web-search-safe__${name}）`);
  }
});

// ── 3. 错误串化 ────────────────────────────────────────────────────────────
await test('mcp-*.js 里不再出现 error?.message ?? error 的裸串化（会变 [object Object]）', () => {
  const dir = path.join(ROOT, 'src');
  const bad = [];
  for (const file of fs.readdirSync(dir)) {
    if (!file.startsWith('mcp-') || !file.endsWith('.js')) continue;
    const src = fs.readFileSync(path.join(dir, file), 'utf8');
    src.split('\n').forEach((line, i) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return; // 注释里提到坏写法是文档，不是事故
      if (/error\?\.message \?\? error/.test(line)) bad.push(`src/${file}:${i + 1}: ${t}`);
    });
  }
  assert.deepEqual(bad, [], `这些行会让模型只看到 [object Object]：\n${bad.join('\n')}`);
});

// ── 4. 萌娘百科兜底（需联网，断网 SKIP） ────────────────────────────────────
const OFFLINE = /fetch failed|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|aborted|abort|socket|network/i;

await test('萌娘百科 404 -> 站内搜索兜底，并说明换了条目', async () => {
  let page;
  try {
    page = await moegirlPage('心月狐', { maxChars: 200 });
  } catch (error) {
    if (OFFLINE.test(String(error?.message ?? error))) { console.log('SKIP 萌娘百科（网络不可用）'); return; }
    assert.fail(`不该以裸 404 收场：${error.message}`);
  }
  assert.ok(page.text && page.text.length > 30, '兜底后必须仍有正文');
  assert.ok(page.note && /没有对应条目/.test(page.note), '换条目必须写进 note，否则模型会把别的角色当成本人');
});

await test('萌娘百科正文不粘站点声明/英文 noscript 提示', async () => {
  let page;
  try {
    page = await moegirlPage('御城计划:千狐', { maxChars: 200 });
  } catch (error) {
    if (OFFLINE.test(String(error?.message ?? error))) { console.log('SKIP 萌娘百科（网络不可用）'); return; }
    throw error;
  }
  assert.doesNotMatch(page.text, /万物皆可萌的百科全书/, '标题尾巴必须切掉');
  assert.doesNotMatch(page.text, /This site requires JavaScript/i, 'noscript 提示必须切掉');
  assert.match(page.text, /本名|简介|是/, '切完必须还剩正文');
});

if (failures) {
  console.error(`\n${failures} 项失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
