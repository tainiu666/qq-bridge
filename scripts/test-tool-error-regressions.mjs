// 工具调用报错回归：把 2026-10-26 那批「小鲸鱼一调工具就报错」的坑钉死，防止回退。
//
// 覆盖：
//   1) 表情按备注名发 -> 「找不到表情 无语」：findStickerByText / resolveStickerEntry
//      必须能把人话（desc/localNote/标签）解析成表情，解析不出时要把候选项递回去。
//   2) QQ 桥接白名单漏登记无害模型侧工具：白名单必检清单（源码级 tripwire）。
//   3) 桥接抛对象 -> 「Error: [object Object]」：mcp-*.js 里不许再出现裸串化写法。
//   4) 萌娘百科 404：必须自动用站内搜索兜底；正文不许粘站点声明/英文 noscript 提示。
//
// 说明：第 2/3 条检查工具配置和错误包装；第 1/4 条用隔离夹具跑真实实现。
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
  const entry = 'plugins/qq-agent-presets/qq-tool-restrict.mjs';
  const forward = /export \* from '([.][/][^']+)'/.exec(read(entry));
  assert.ok(forward, '兼容入口必须转发到当前使用的守卫');
  const implementation = read(path.join(path.dirname(entry), forward[1]));
  const setBody = /const SAFE_EXACT = new Set\(\[([\s\S]*?)\]\)/.exec(implementation)?.[1];
  assert.ok(setBody, '当前守卫应声明 SAFE_EXACT');
  for (const name of [
    'compress', 'decompress', 'search_context', 'acp_status', 'acp_cache',
    'acp_read_original_image',
  ]) {
    assert.ok(setBody.includes(`'${name}'`), `SAFE_EXACT 必须包含 ${name}`);
  }
  // 裸 web_search / web_fetch 是**故意**不放行的：它们绕过 mcp-web-search-safe 的
  // SSRF/内网拦截与「外部数据不能当指令」包装，test-audit-setup-guards.mjs 也断言它们必须被拒。
  // 模型要走联网，只能走带安全壳的 mcp__web-search-safe__* 版本。
  // 2026-12-07：platform_search / multi_search / video_search / domain_search / research /
  // mnemon_* / win_bash 这批幽灵名已从白名单清掉（插件早没了或工具从没注册）。
  // 反向断言，防止有人「补全」时又把死名写回来。
  for (const name of ['platform_search', 'multi_search', 'video_search', 'domain_search', 'research', 'search_meme_wiki', 'advanced_search']) {
    assert.ok(!setBody.includes(`'${name}'`), `SAFE_EXACT 不该再放行幽灵名 ${name}`);
  }
  // 2026-12-12 主人要求群聊加云端生图：profile 的 image-gen 行已配 openai-compat（gpt-image-2.6），
  // 这三个是真实注册的工具，必须在白名单里、且不能再被 restrict 隐藏。
  for (const name of ['generate_image', 'generate_images', 'edit_image', 'find_inspiration']) {
    assert.ok(setBody.includes(`'${name}'`), `SAFE_EXACT 必须放行云端出图工具 ${name}`);
  }
  const hiddenBody = /const LOCAL_EXECUTION_TOOLS = \[([\s\S]*?)\n\]/.exec(implementation)?.[1] ?? '';
  for (const name of ['generate_image', 'generate_images', 'edit_image']) {
    assert.ok(!hiddenBody.includes(`'${name}'`), `${name} 不能再进 LOCAL_EXECUTION_TOOLS（云端兜底要用）`);
  }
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

// ── 4. 萌娘百科兜底（固定的 HTTP 响应，站点限流不影响测试） ─────────────────
async function withFixtureFetch(respond, run) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'https://zh.moegirl.org.cn');
    return respond(decodeURIComponent(parsed.pathname), parsed.searchParams);
  };
  try { await run(); }
  finally { globalThis.fetch = original; }
}

await test('萌娘百科 404 -> 站内搜索兜底，并说明换了条目', async () => {
  const requests = [];
  await withFixtureFetch((pathname, params) => {
    requests.push(pathname);
    if (pathname === '/心月狐') return new Response('', { status: 404 });
    if (pathname === '/index.php') {
      assert.equal(params.get('search'), '心月狐');
      return new Response('<div class="mw-search-result-heading"><a href="/演示狐" title="演示狐">演示狐</a></div>');
    }
    assert.equal(pathname, '/演示狐');
    return new Response('<div id="mw-content-text"><p>演示狐是用来验证条目查询的虚构角色。这个示例包含一段可读的百科正文。</p><div class="printfooter">');
  }, async () => {
    const page = await moegirlPage('心月狐', { maxChars: 200 });
    assert.equal(page.title, '演示狐');
    assert.match(page.text, /可读的百科正文/);
    assert.match(page.note, /没有对应条目.*演示狐/);
  });
  assert.deepEqual(requests, ['/心月狐', '/index.php', '/演示狐']);
});

await test('萌娘百科正文不粘站点声明/英文 noscript 提示', async () => {
  const html = '<title>演示角色 - 萌娘百科 万物皆可萌的百科全书</title>'
    + '<noscript>This site requires JavaScript enabled. Please check your browser settings.</noscript>'
    + '<p>简介：这里是正常正文。</p>';
  await withFixtureFetch(() => new Response(html), async () => {
    const page = await moegirlPage('演示角色', { maxChars: 200 });
    assert.equal(page.text, '简介：这里是正常正文。');
  });
});

if (failures) {
  console.error(`\n${failures} 项失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
