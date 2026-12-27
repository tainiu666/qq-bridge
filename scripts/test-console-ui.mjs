#!/usr/bin/env node
/** Real-browser tests against an isolated fixture. Never starts qq-bridge or sends real messages. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { startConsoleFixture } from './console-ui-fixture.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const original = args.includes('--original');
const record = args.includes('--record-baseline');
const artifacts = args.find(x => x.startsWith('--artifacts='))?.slice('--artifacts='.length);
const views = ['overview', 'sessions', 'persona', 'social-v2', 'emotion', 'slang', 'memewiki', 'member-aliases', 'lora-roles', 'usage', 'access', 'operations', 'reference', 'raw-config'];
const legacyIds = JSON.parse((await readFile(join(here, 'console-ui-legacy-ids.json'), 'utf8')).replace(/^\uFEFF/, ''));
const baselinePath = join(here, 'console-ui-contracts.json');
if (record && !original) throw new Error('--record-baseline requires --original; only the pre-redesign console can define the baseline.');

async function loadPlaywright() {
  const require = createRequire(import.meta.url);
  for (const candidate of [process.env.PLAYWRIGHT_MODULE, 'playwright'].filter(Boolean)) {
    try { return require(candidate); } catch {}
  }
  throw new Error('Playwright not found. Install with npm install --no-save playwright, or set PLAYWRIGHT_MODULE to its package directory.');
}

const { chromium } = await loadPlaywright();
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || [
  join(process.env.PROGRAMFILES || '', 'Google/Chrome/Application/chrome.exe'),
  join(process.env['PROGRAMFILES(X86)'] || '', 'Microsoft/Edge/Application/msedge.exe'),
].find(x => existsSync(x));
const testRun = randomUUID();
const fixture = await startConsoleFixture({ original, testRun });
const extraHTTPHeaders = { 'x-qqb-test-run': testRun };
// 记录我们主动注入过故障的路径：只有这些路径的 Chrome "Failed to load resource"
// 才算预期噪音；真实页面异常（以及其它路径的资源错误）仍然判失败。
const expectedFailurePaths = new Set();
fixture.state.failures = new Proxy({}, {
  set(target, key, value) {
    if (Number(value)) expectedFailurePaths.add(String(key));
    target[key] = value;
    return true;
  },
  deleteProperty(target, key) { delete target[key]; return true; },
});
const resourceErrors = [];
let browser;
const results = [];
const errors = [];
const blockedRequests = [];
async function test(name, fn) {
  const start = Date.now();
  try { await fn(); results.push({ name, ok: true, durationMs: Date.now() - start }); console.log(`PASS ${name}`); }
  catch (error) { results.push({ name, ok: false, error: error.message, durationMs: Date.now() - start }); console.error(`FAIL ${name}: ${error.message}`); }
}

async function fixtureContext(options = {}) {
  const context = await browser.newContext({ extraHTTPHeaders, viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block', ...options });
  // Even if a future console accidentally references an external endpoint, tests cannot reach it.
  await context.route('**/*', async route => {
    const requested = new URL(route.request().url());
    if (requested.origin === fixture.url) return route.continue();
    blockedRequests.push(route.request().url());
    return route.abort('blockedbyclient');
  });
  return context;
}

try {
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  if (!original) await test('3100 登录、失效重试、刷新免输与仅本页登录', async () => {
    const login = await fixtureContext();
    try {
      const tab = await login.newPage();
      tab.setDefaultTimeout(5000);
      const html = await readFile(join(here, '../public/console-login.html'), 'utf8');
      let token = randomUUID();
      const requests = [];
      await tab.route(fixture.url + '/', route => {
        if (route.request().headers()['x-console-token'] === token) return route.fallback();
        return route.fulfill({ status: 401, contentType: 'text/html; charset=utf-8', body: html });
      });
      tab.on('request', req => requests.push(req.url()));
      const enter = async value => {
        await tab.fill('#token', value);
        await tab.press('#token', 'Enter');
      };
      const ready = async () => {
        await tab.waitForSelector('#themeToggle');
        await tab.waitForFunction(t => window.__qqConsoleToken === t || localStorage.consoleToken === t, token);
      };
      await tab.goto(fixture.url);
      await enter(randomUUID());
      await tab.waitForSelector('#message.error');
      assert.equal(await tab.evaluate(() => localStorage.getItem('consoleToken')), null);
      await enter(token);
      await ready();
      assert.equal(await tab.evaluate(() => localStorage.consoleToken), token);
      await tab.reload();
      await ready();
      token = randomUUID();
      await tab.reload();
      await tab.waitForSelector('#message.error');
      await tab.uncheck('#remember');
      await enter(token);
      await ready();
      assert.equal(await tab.evaluate(() => localStorage.getItem('consoleToken')), null);
      await tab.reload();
      await tab.waitForSelector('#token');
      assert.ok(requests.every(url => !new URL(url).searchParams.has('token')));
    } finally { await login.close(); }
  });
  const context = await fixtureContext();
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() !== 'error') return;
    const text = message.text();
    if (/Failed to load resource/i.test(text)) {
      let path = '';
      try { path = new URL(message.location()?.url || '').pathname; } catch { path = ''; }
      resourceErrors.push({ text, path });
      return;
    }
    errors.push(text);
  });
  page.on('dialog', dialog => dialog.accept());
  await page.goto(fixture.url);
  await page.waitForFunction(() => document.getElementById('v2AgentPreset')?.value === 'qq-chat-v2' && document.getElementById('wlGroups')?.value.includes('123456789'));

  async function navigate(view) {
    if (original) return;
    if (await page.locator(`[data-page="${view}"]:visible`).count()) return;
    const nav = page.locator(`[data-view="${view}"]`).first();
    if (!await nav.isVisible()) {
      const toggle = page.locator('#navToggle, [data-nav-toggle], [aria-controls="sidebar"], button[aria-label*="导航"]').first();
      if (await toggle.count()) await toggle.click();
    }
    await nav.click();
  }
  async function reveal(selector) {
    const target = page.locator(selector).first();
    const view = await target.evaluate(el => el.closest('[data-page]')?.dataset.page);
    if (view) await navigate(view);
    for (const details of await target.locator('xpath=ancestor::details').all()) {
      if (await details.getAttribute('open') === null) await details.locator(':scope > summary').click();
    }
    return target;
  }
  async function fill(id, value) { await (await reveal(`#${id}`)).fill(String(value)); }
  async function check(id, checked) { await (await reveal(`#${id}`)).setChecked(checked); }
  async function clickWrite(selector, path, method = 'POST') {
    const target = await reveal(selector);
    const [response] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === path && r.request().method() === method),
      target.click(),
    ]);
    assert.equal(response.status(), 200, `${method} ${path} should succeed`);
    assert.equal((await response.json()).ok, true);
    return fixture.requests.at(-1)?.body;
  }

  await test('All 191 legacy IDs remain present and every DOM ID is unique', async () => {
    const ids = await page.locator('[id]').evaluateAll(nodes => nodes.map(x => x.id));
    assert.equal(legacyIds.length, 191);
    assert.deepEqual(legacyIds.filter(x => !ids.includes(x)), []);
    assert.equal(new Set(ids).size, ids.length, 'Duplicate DOM IDs detected');
  });

  if (!original) await test('All navigation destinations work and preserve unsaved form values across polling', async () => {
    for (const view of views) {
      await navigate(view);
      const visiblePages = await page.locator('[data-page]').evaluateAll(nodes => nodes.filter(x => x.getClientRects().length && getComputedStyle(x).visibility !== 'hidden').map(x => x.dataset.page));
      assert(visiblePages.length > 0, `${view} has no visible content`);
      assert(visiblePages.every(x => x === view), `${view} exposes another page: ${visiblePages.join(', ')}`);
    }
    const drafts = { wlGroups: '100001, 100002', roleInput: '未保存的角色', v2AgentPreset: 'draft-preset', slangMeaning: '未保存的含义', tsMsg: '未发送的测试消息' };
    for (const [id, value] of Object.entries(drafts)) await fill(id, value);
    await navigate('overview');
    await page.waitForTimeout(3300); // Exercise the real 3-second status polling interval.
    for (const [id, value] of Object.entries(drafts)) assert.equal(await (await reveal(`#${id}`)).inputValue(), value, `${id} lost its draft`);
    // Restore fixture defaults so the independent payload baseline remains deterministic.
    await page.reload();
    await page.waitForFunction(() => document.getElementById('v2AgentPreset')?.value === 'qq-chat-v2');
  });

  await test('Mode and preset contracts', async () => {
    for (const mode of ['chat', 'reserved2', 'closed-agent']) {
      assert.deepEqual(await clickWrite(`#modeRow [data-mode="${mode}"]`, '/api/mode'), { mode, closedAgentPreset: '' });
    }
    const select = await reveal('#closedPreset');
    await Promise.all([page.waitForResponse(r => r.url().endsWith('/api/mode') && r.request().method() === 'POST'), select.selectOption('qq-chat-v2')]);
    assert.deepEqual(fixture.requests.at(-1).body, { mode: 'closed-agent', closedAgentPreset: 'qq-chat-v2' });
  });

  await test('Role creation, selection, clearing and silent-mode contracts', async () => {
    await fill('newRoleName', '契约测试角色');
    await fill('newRoleContent', '温柔、有耐心，回答简洁。');
    assert.deepEqual(await clickWrite('#roleCreate', '/api/roles/create'), { name: '契约测试角色', content: '温柔、有耐心，回答简洁。' });
    await fill('roleInput', '契约测试角色');
    assert.deepEqual(await clickWrite('#roleSet', '/api/role'), { role: '契约测试角色' });
    assert.deepEqual(await clickWrite('#roleClear', '/api/role'), { role: null });
    assert.deepEqual(await clickWrite('#silentOn', '/api/role-mode'), { mode: 'silent' });
    assert.deepEqual(await clickWrite('#silentOff', '/api/role-mode'), { mode: 'active' });
  });

  await test('Whitelist numeric parsing and security contracts', async () => {
    if (!original) {
      const writesBefore = fixture.requests.length;
      await fill('wlGroups', '123456789、号码有误');
      await (await reveal('#wlSave')).click();
      assert.equal(fixture.requests.length, writesBefore, 'Invalid paste must not submit any change');
    }
    for (const [id, value] of Object.entries({ wlGroups: original ? '123456789，100003' : '123456789、100003', wlPrivate: '100001 100002', dnGroups: '800001,800002', dnPrivate: '900001', ownerQQ: '100001' })) await fill(id, value);
    assert.deepEqual(await clickWrite('#wlSave', '/api/whitelist'), { allow: { private: [100001, 100002], groups: [123456789, 100003] }, deny: { private: [900001], groups: [800001, 800002] }, ownerQQ: '100001' });
    await check('secInterceptNotify', false);
    assert.deepEqual(await clickWrite('#secSave', '/api/security'), { interceptNotify: false });
  });

  await test('Second-generation changed fields, units, zero values and tool switches', async () => {
    await fill('v2AgentPreset', 'contract-v2');
    await fill('v2RecSleepMin', 7);
    await fill('v2SleepMinMs', 42);
    await fill('v2PreSleepWaitMin', 0);
    await fill('v2RecProb', 0);
    await fill('v2RecKeywords', '鲸鱼，DeepSeek, 测试');
    await fill('v2AutoReplyCheckSec', 17);
    await fill('v2WaitDefaultQuietMs', 0);
    await fill('v2MaxSendMin', 0);
    await check('v2ProvideRecommendations', false);
    const firstTool = page.locator('[data-v2-tool]').first();
    await reveal('[data-v2-tool]');
    await firstTool.setChecked(false);
    const body = await clickWrite('#v2ConfigSaveTop', '/api/socialV2/config');
    assert.equal(body.wake.recommendedSleepMinMs, 420000);
    assert.equal(body.wake.sleepMinMs, 42000);
    assert.equal(body.wake.preSleepWaitMs, 0);
    assert.equal(body.wake.recommendedProbability, 0);
    assert.deepEqual(body.wake.recommendedKeywords, ['鲸鱼', 'DeepSeek', '测试']);
    assert.equal(body.autoReplyCheckMs, 17000);
    assert.equal(body.wait.defaultQuietMs, 0);
    assert.equal(body.send.maxSendPerMinute, 0);
    assert.equal(body.provideRecommendations, false);
    assert.equal(body.tools[await firstTool.getAttribute('data-v2-tool')], false);
    await page.waitForFunction(() => document.getElementById('v2AgentPreset').value === 'contract-v2');
    if (!original) await fill('v2MaxMsgChars', 359);
    assert.deepEqual(await clickWrite('#v2ConfigSave', '/api/socialV2/config'), original ? body : { send: { maxMessageChars: 359 } });
    assert.deepEqual(await clickWrite('#v2PauseBtn', '/api/socialV2/activity'), { paused: true });
    assert.deepEqual(await clickWrite('#v2ResumeBtn', '/api/socialV2/activity'), { paused: false });
  });

  await test('Slang add, search, confirm modal, tab switching and parameter contracts', async () => {
    for (const [id, value] of Object.entries({ slangContent: '测试词条', slangMeaning: '很棒', slangUsage: '赞美', slangExample: '这个效果很棒。' })) await fill(id, value);
    assert.deepEqual(await clickWrite('#slangAdd', '/api/slang'), { content: '测试词条', meaning: '很棒', usage: '赞美', example: '这个效果很棒。' });
    await (await reveal('.slang-tab[data-slang-tab="confirmed"]')).click();
    await fill('slangSearchConfirmed', '测试词条');
    assert.equal(await page.locator('#slangConfirmedList tbody tr').count(), 2, 'Filtered table should contain header and one entry');
    await (await reveal('.slang-tab[data-slang-tab="candidate"]')).click();
    await page.locator('[data-slang-confirm="demo-candidate"]').click();
    await fill('slangModalMeaning', '感到安慰');
    await fill('slangModalUsage', '轻松聊天');
    await fill('slangModalExample', '有被治愈到。');
    await fill('slangModalRisk', '无');
    await fill('slangModalSources', 'https://example.invalid/offline-source');
    assert.deepEqual(await clickWrite('#slangModalDirectConfirm', '/api/slang/demo-candidate/confirm'), { meaning: '感到安慰', usage: '轻松聊天', example: '有被治愈到。', risk: '无', sources: ['https://example.invalid/offline-source'] });
    await fill('slangExtractMin', 14);
    await fill('slangThresholds', '3，6 12');
    const config = await clickWrite('#slangConfigSave', '/api/slang/config');
    assert.equal(config.extractMinMessages, 14);
    assert.deepEqual(config.inferenceThresholds, [3, 6, 12]);
  });

  await test('Test message and AI notification reach only the mock endpoints', async () => {
    await (await reveal('#tsKind')).selectOption('group');
    await fill('tsId', '123456789');
    await fill('tsMsg', '离线测试，不会发往 QQ。');
    assert.deepEqual(await clickWrite('#tsSend', '/api/test-send'), { kind: 'group', id: '123456789', message: '离线测试，不会发往 QQ。' });
    await (await reveal('#aiNotifyKind')).selectOption('private');
    await fill('aiNotifyId', '100001');
    await fill('aiNotifyMessage', '离线提醒，不会发往 DSH。');
    assert.deepEqual(await clickWrite('#aiNotifySend', '/api/console/notify-ai'), { key: 'private:100001', message: '离线提醒，不会发往 DSH。' });
  });

  if (record) {
    assert(results.every(x => x.ok), 'Cannot record a baseline from a failed suite');
    await writeFile(baselinePath, JSON.stringify(fixture.requests, null, 2) + '\n');
    console.log(`Recorded original API contracts: ${baselinePath}`);
  } else await test('API contracts match the baseline with field-level V2 updates', async () => {
    const expected = JSON.parse(await readFile(baselinePath, 'utf8'));
    if (!original) {
      const [top, bottom] = expected.filter(req => req.path === '/api/socialV2/config');
      top.body = { agentPreset: 'contract-v2', provideRecommendations: false, autoReplyCheckMs: 17000,
        tools: { getPrompt: false }, wake: { recommendedSleepMinMs: 420000, sleepMinMs: 42000, preSleepWaitMs: 0,
          recommendedProbability: 0, recommendedKeywords: ['鲸鱼', 'DeepSeek', '测试'] },
        wait: { defaultQuietMs: 0 }, send: { maxSendPerMinute: 0 } };
      bottom.body = { send: { maxMessageChars: 359 } };
    }
    assert.deepEqual(fixture.requests, expected);
  });

  if (!original) await test('Saving another setting preserves a 90-second pre-sleep wait', async () => {
    fixture.state.v2.wake = { ...fixture.state.v2.wake, preSleepWaitMs: 90000 };
    await page.reload();
    await page.waitForFunction(() => document.getElementById('v2PreSleepWaitMin').value === '1.5');
    await fill('v2RecProb', '0.2');
    const config = await clickWrite('#v2ConfigSaveTop', '/api/socialV2/config');
    assert.equal(Object.hasOwn(config.wake, 'preSleepWaitMs'), false);
    assert.equal(fixture.state.v2.wake.preSleepWaitMs, 90000);
    assert.equal(config.wake.recommendedProbability, 0.2);
  });

  if (!original) await test('01 / 08 首次读取失败禁用保存，重试保留草稿与零值', async () => {
    const route = '/api/socialV2/config';
    const writes = () => fixture.requests.filter(request => request.path === route).length;
    const before = writes();
    fixture.state.v2.wake.sleepMinMs = 0;
    fixture.state.v2.tools.sendVoice = false;
    fixture.state.v2.tools.generateImage = false;
    fixture.state.failures[route] = 503;
    try {
      await page.reload();
      await navigate('social-v2');
      await page.locator('#v2ConfigRetry').waitFor({ state: 'visible' });
      assert.match(await page.textContent('#v2ConfigTopMsg'), /读取二代配置失败/);
      for (const selector of ['#v2ConfigSave', '#v2ConfigSaveTop']) assert.equal(await page.locator(selector).isDisabled(), true);
      await page.evaluate(() => window.saveV2Config());
      assert.equal(writes(), before);
      delete fixture.state.failures[route];
      await page.locator('#v2ConfigRetry').click();
      await page.waitForFunction(() => !document.getElementById('v2ConfigSave').disabled);
      assert.equal(await page.inputValue('#v2SleepMinMs'), '0');
      for (const name of ['v2BurstMin', 'v2GapBaseMs', 'v2GapPerCharMs']) await fill(name, 0);
      fixture.state.failures[route] = 503;
      await page.evaluate(() => window.loadV2Config());
      assert.equal(await page.inputValue('#v2GapBaseMs'), '0');
      delete fixture.state.failures[route];
      await page.locator('#v2ConfigRetry').click();
      const body = await clickWrite('#v2ConfigSaveTop', route);
      assert.deepEqual(body, { send: { burstIntervalMinMs: 0, gapBaseMs: 0, gapPerCharMs: 0 } });
      assert.equal(fixture.state.v2.tools.sendVoice, false);
      assert.equal(fixture.state.v2.tools.generateImage, false);
      assert.equal(fixture.state.v2.wake.sleepMinMs, 0);
    } finally { delete fixture.state.failures[route]; }
  });

  if (!original) await test('02 / 09 状态未知、临时暂停重试、重置失败保留列表', async () => {
    const activity = '/api/socialV2/activity';
    const reset = '/api/socialV2/reset';
    try {
      fixture.state.failures[activity] = 503;
      await page.evaluate(() => window.refreshV2Activity());
      assert.match(await page.textContent('#v2ActivityStatus'), /状态未知/);
      delete fixture.state.failures[activity];
      fixture.state.payloadOverrides[activity] = { ok: false, persisted: false, paused: true };
      await (await reveal('#v2PauseBtn')).click();
      await page.locator('#v2ActivityRetry').waitFor({ state: 'visible' });
      assert.match(await page.textContent('#v2ActivityStatus'), /已暂停.*未持久化/);
      delete fixture.state.payloadOverrides[activity];
      assert.deepEqual(await clickWrite('#v2ActivityRetry', activity), { paused: true });
      await page.locator('#v2ActivityRetry').waitFor({ state: 'hidden' });
      assert.equal(await page.textContent('#v2ActivityStatus'), '已暂停');
      await clickWrite('#v2ResumeBtn', activity);
      fixture.state.failures[reset] = 503;
      await page.evaluate(() => { document.getElementById('v2AllStatesOutput').textContent = '3 个会话'; });
      await (await reveal('#v2ResetBtn')).click();
      await page.waitForFunction(() => document.getElementById('v2ConfigTopMsg').textContent.includes('503'));
      assert.equal(await page.textContent('#v2AllStatesOutput'), '3 个会话');
    } finally {
      delete fixture.state.failures[activity];
      delete fixture.state.failures[reset];
      delete fixture.state.payloadOverrides[activity];
    }
  });

  if (!original) await test('20 / 21 编辑梗别名只覆盖一项，删除第 51 条自动返回第一页', async () => {
    fixture.state.memes = Array.from({ length: 51 }, (_, index) => ({ title: `梗${index}`, aliases: '旧别名', summary: '完整摘要', tags: '标签' }));
    await navigate('memewiki');
    await page.locator('[data-mw-edit]').first().click();
    assert.equal(await page.inputValue('#mwSummary'), '完整摘要');
    await fill('mwAliases', '新别名');
    const edit = await clickWrite('#mwAdd', '/api/memewiki');
    assert.deepEqual(edit, { title: '梗0', aliases: '新别名', overwrite: true, action: 'update' });
    await page.waitForFunction(() => document.getElementById('mwRows').textContent.includes('新别名'));
    await page.locator('#mwNext').click();
    await page.locator('[data-mw-del="梗50"]').click();
    await page.waitForFunction(() => document.getElementById('mwPage').textContent === '第 1 / 1 页');
    assert.equal(await page.locator('[data-mw-edit]').count(), 50);
    assert.equal(await page.locator('#mwNext').isDisabled(), true);
    assert.equal(await page.locator('#mwPrev').isDisabled(), true);
    assert.match(await page.textContent('#mwRows'), /新别名/);
  });

  if (!original) await test('Renaming a locked nickname submits one rename and keeps its lock', async () => {
    await navigate('member-aliases');
    const row = page.locator('#maBody tr[data-idx]').first();
    await row.locator('[data-f="name"]').fill('改名后的群友');
    const count = fixture.requests.length;
    assert.deepEqual(await clickWrite('#maBody [data-act="save"]', '/api/socialV2/alias'), {
      action: 'rename', previousName: '演示群友', name: '改名后的群友', alias: '小鲸', note: '演示备注', group: '123456789',
    });
    assert.equal(fixture.requests.length, count + 1);
    await page.waitForFunction(() => document.querySelector('#maBody [data-f="name"]')?.value === '改名后的群友'
      && document.getElementById('maMsg').textContent.includes('已保存'));
    assert.equal(await row.locator('.ma-lock').textContent(), '锁定');
  });

  if (!original) await test('Nickname import, scoped member matches and filtered drafts survive normal use', async () => {
    const firstGroup = '123456789', secondGroup = '987654321';
    fixture.state.memberGroups['group:' + firstGroup] = [
      ...Array.from({ length: 149 }, (_, i) => ({ userId: String(11000 + i), nickname: `成员${i}` })),
      { userId: '11222', nickname: '核对用群友' }
    ];
    fixture.state.memberGroups['group:' + secondGroup] = [
      { userId: '22001', nickname: '核对用群友' }, { userId: '22002', card: '核对用群友' }
    ];
    const aliases = [
      { name: '核对用群友', alias: '甲', group: firstGroup, locked: true, at: 2 },
      { name: '核对用群友', alias: '乙', group: secondGroup, locked: false, at: 1 }
    ];
    await navigate('member-aliases');
    await page.locator('#maImportFile').setInputFiles({
      name: 'aliases.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ aliases }))
    });
    await page.waitForFunction(() => document.querySelector('#maMsg').textContent.includes('成功 2 条'));
    assert.deepEqual(fixture.requests.at(-1)?.body, { action: 'import', aliases });
    const a = page.locator('#maBody tr').filter({ hasText: '群 ' + firstGroup }).filter({ has: page.locator('[data-f="name"][value="核对用群友"]') });
    const b = page.locator('#maBody tr').filter({ hasText: '群 ' + secondGroup });
    await fill('maGroupId', firstGroup);
    await page.locator('#maFetchMembers').click();
    await page.waitForFunction(() => document.querySelector('#maMsg').textContent.includes('150 位'));
    assert.equal(await a.locator('.ma-qq').textContent(), '11222');
    assert.equal(await b.locator('.ma-qq').textContent(), '—');
    await a.locator('[data-f="alias"]').fill('未保存称呼');
    await fill('maSearch', '找不到的名字');
    assert.equal(await a.count(), 0);
    await fill('maSearch', '核对用群友');
    assert.equal(await a.locator('[data-f="alias"]').inputValue(), '未保存称呼');
    await fill('maGroupId', secondGroup);
    await page.locator('#maFetchMembers').click();
    await page.waitForFunction(() => document.querySelector('#maMsg').textContent.includes('2 位'));
    assert.equal(await b.locator('.ma-badge').textContent(), '重名 ×2');
    assert.equal(await b.locator('.ma-qq').textContent(), '—');
    assert.equal(await a.locator('[data-f="alias"]').inputValue(), '未保存称呼');
  });

  if (!original) await test('LoRA calls can be copied in table view and rejected writes report failure', async () => {
    const usage = 'comfy_draw({"base":"illustrious","prompt":"样本"})';
    fixture.state.loras = [{ file: 'sample.safetensors', cn: '角色·样本', baseKind: 'illustrious', trigger: 'sample', usage }];
    await navigate('lora-roles');
    await page.locator('#loraRolesCards [data-lora-file]').waitFor();
    await page.locator('#loraRolesView').click();
    const copy = page.locator('#loraRolesBody [data-lora-file]');
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('blocked'); } } });
      document.execCommand = () => false;
    });
    try {
      await copy.click();
      await page.waitForFunction(() => document.body.innerText.includes('复制失败'));
      await page.evaluate(() => {
        navigator.clipboard.writeText = async (text) => { window.qaCopied = text; };
      });
      await copy.click();
      assert.equal(await page.evaluate(() => window.qaCopied), usage);
    } finally {
      await page.evaluate(() => {
        delete navigator.clipboard;
        delete document.execCommand;
        delete window.qaCopied;
      });
    }
  });

  if (!original) await test('LoRA 角色卡编辑、筛选、复制与恢复内置', async () => {
    const previous = fixture.state.loras;
    try {
      fixture.state.loras = [
        { file: 'sunna.safetensors', cn: '角色·千夏', baseKind: 'illustrious', trigger: 'sunna', usage: 'comfy_draw({"loras":"sunna"})', identityTags: ['green hair', 'green eyes', 'long wavy hair'], outfitTags: ['white shirt'], notes: '用户参考图', hasCard: true, cardIssues: [], baseIdentityTags: ['green hair', 'green eyes', 'long wavy hair'], baseOutfitTags: ['white shirt'], baseNotes: '用户参考图', baseCardIssues: [], baseTrigger: 'sunna' },
        { file: 'legacy.safetensors', cn: '角色·旧卡', baseKind: 'illustrious', trigger: 'legacy', usage: 'comfy_draw({"loras":"legacy"})', identityTags: ['red hair'], outfitTags: [], notes: '', hasCard: true, cardIssues: ['缺瞳色'] },
        { file: 'nocards.safetensors', cn: '角色·无卡', baseKind: 'illustrious', trigger: '', usage: '', identityTags: [], outfitTags: [], notes: '', hasCard: false, cardIssues: [] },
        { file: 'style.safetensors', cn: '画风·水彩', baseKind: 'illustrious', trigger: '', usage: '', identityTags: [], outfitTags: [], notes: '', hasCard: false, cardIssues: [] },
      ];
      await navigate('lora-roles');
      await Promise.all([
        page.waitForResponse(r => new URL(r.url()).pathname === '/api/loras/list'),
        page.locator('#loraRolesRefresh').click(),
      ]);
      await page.locator('#loraRolesSeg [data-cat="all"]').click();
      if (!(await page.locator('#loraRolesCards').isVisible())) await page.locator('#loraRolesView').click();
      await page.locator('#loraRolesCards').waitFor({ state: 'visible' });
      const cards = page.locator('#loraRolesCards .lr-card');
      await cards.first().waitFor();
      await page.waitForFunction(() => document.querySelectorAll('#loraRolesCards .lr-card').length === 4);
      assert.equal(await cards.count(), 4);
      await page.locator('#loraRolesSearch').fill('green eyes');
      await page.waitForFunction(() => document.querySelectorAll('#loraRolesCards .lr-card').length === 1);
      assert.match(await page.locator('#loraRolesCards').innerText(), /千夏/);
      await page.locator('#loraRolesSearch').fill('');
      await page.locator('#loraCardFilter').selectOption('missing');
      await page.waitForFunction(() => document.querySelectorAll('#loraRolesCards .lr-card').length === 1);
      assert.match(await page.locator('#loraRolesCards').innerText(), /无卡/);
      await page.locator('#loraCardFilter').selectOption('issue');
      await page.waitForFunction(() => document.querySelectorAll('#loraRolesCards .lr-card').length === 1);
      assert.match(await page.locator('#loraRolesCards').innerText(), /旧卡/);
      await page.locator('#loraRolesCards').innerText().then((t) => assert.match(t, /缺瞳色/));
      await page.locator('#loraCardFilter').selectOption('all');
      await page.waitForFunction(() => document.querySelectorAll('#loraRolesCards .lr-card').length === 4);
      await page.locator('#loraRolesCards .lr-card', { hasText: '千夏' }).locator('[data-card-edit]').click();
      await page.locator('#loraCardModal:not([hidden])').waitFor();
      assert.equal(await page.locator('#loraCardTrigger').inputValue(), 'sunna');
      assert.match(await page.locator('#loraCardIdentity').inputValue(), /green eyes/);
      await page.locator('#loraCardTrigger').fill('sunnaX');
      await page.locator('#loraCardIdentity').fill('blue hair, blue eyes');
      await page.locator('#loraCardOutfit').fill('black dress');
      await page.locator('#loraCardNotes').fill('改后备注');
      const [saveRes] = await Promise.all([
        page.waitForResponse(r => new URL(r.url()).pathname === '/api/loras/card' && r.request().method() === 'POST'),
        page.locator('#loraCardSave').click(),
      ]);
      assert.equal(saveRes.status(), 200);
      assert.deepEqual(fixture.requests.at(-1)?.body, { file: 'sunna.safetensors', identity: 'blue hair, blue eyes', outfit: 'black dress', notes: '改后备注', trigger: 'sunnaX' });
      await page.waitForFunction(() => {
        const t = document.querySelector('#loraRolesCards')?.innerText || '';
        return t.includes('blue hair') && t.includes('sunnaX');
      });
      assert.equal(await page.locator('#loraCardModal').isHidden(), true);
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { window.qaCopied = text; } } });
      });
      await page.locator('#loraRolesCards .lr-card', { hasText: '千夏' }).locator('[title="复制角色卡外观词"]').click();
      assert.equal(await page.evaluate(() => window.qaCopied), 'blue hair, blue eyes');
      await page.locator('#loraRolesCards .lr-card', { hasText: '千夏' }).locator('[data-card-edit]').click();
      await page.locator('#loraCardModal:not([hidden])').waitFor();
      const [resetRes] = await Promise.all([
        page.waitForResponse(r => new URL(r.url()).pathname === '/api/loras/card' && r.request().method() === 'POST'),
        page.locator('#loraCardReset').click(),
      ]);
      assert.equal(resetRes.status(), 200);
      assert.deepEqual(fixture.requests.at(-1)?.body, { file: 'sunna.safetensors', reset: true });
      await page.waitForFunction(() => {
        const t = document.querySelector('#loraRolesCards')?.innerText || '';
        return t.includes('green hair') && t.includes('sunna') && !t.includes('blue hair');
      });
      assert.equal(await page.locator('#loraCardModal').isHidden(), true);
    } finally {
      fixture.state.loras = previous;
      await page.evaluate(() => { try { delete navigator.clipboard; } catch {} try { delete window.qaCopied; } catch {} });
    }
  });
  if (!original) await test('Raw configuration: masked by default but editable, keeps unfinished drafts, and shows the restart notice', async () => {
    const realToken = fixture.state.rawConfig.consoleToken;
    await navigate('raw-config');
    await page.waitForFunction(() => document.getElementById('rawConfigText').value.length > 10);
    // 新的默认安全行为：默认脱敏，但不再只读。
    assert.equal(await page.locator('#rawConfigMask').isChecked(), true, '默认应勾选脱敏');
    assert.equal(await page.locator('#rawConfigText').getAttribute('readonly'), null, '默认脱敏不应把编辑锁死');
    const masked = await page.locator('#rawConfigText').inputValue();
    assert.equal(masked.includes(realToken), false, '脱敏视图不得出现真实令牌');
    assert.ok(masked.includes('（已脱敏）'), '脱敏视图应有占位符');

    // 未写完的草稿：勾回脱敏不能把可能含真实令牌的原文伪装成「已遮盖」
    await page.locator('#rawConfigMask').click();
    await page.waitForFunction(() => document.getElementById('rawConfigMask').checked === false);
    assert.ok((await page.locator('#rawConfigText').inputValue()).includes(realToken), '解锁后应能看到真实令牌');
    const partial = '{"consoleToken":"' + realToken + '",';
    await page.locator('#rawConfigText').fill(partial);
    assert.match(await page.locator('#rawConfigStatus').textContent(), /未保存/);
    await page.locator('#rawConfigMask').click();
    await page.waitForFunction(() => document.getElementById('rawConfigMask').checked === false);
    assert.equal(await page.locator('#rawConfigText').inputValue(), partial, '无效草稿不得被替换成假遮盖');
    assert.match(await page.locator('#rawConfigStatus').textContent(), /仍未隐藏/);

    // 改回合法 JSON，重新遮盖后直接保存：占位符必须还原成真实令牌
    const config = JSON.parse(JSON.stringify(fixture.state.rawConfig));
    config.consolePort = 3198;
    await page.locator('#rawConfigText').fill(JSON.stringify(config, null, 2));
    await page.locator('#rawConfigMask').click();
    await page.waitForFunction(() => document.getElementById('rawConfigMask').checked === true);
    assert.equal((await page.locator('#rawConfigText').inputValue()).includes(realToken), false, '重新遮盖后不得回显真实令牌');
    await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === '/api/config/raw' && r.request().method() === 'POST'),
      page.locator('#rawConfigSave').click(),
    ]);
    assert.equal(fixture.state.rawConfig.consolePort, 3198, '草稿里的普通改动应落盘');
    assert.equal(fixture.state.rawConfig.consoleToken, realToken, '占位符必须还原成真实令牌');
    await page.waitForFunction(() => /重启桥接后生效/.test(document.getElementById('rawConfigStatus').textContent));
    assert.match(await page.locator('#rawConfigStatus').textContent(), /consolePort/);

    // 重新读取后仍提示需要重启，说明栏仍在
    await page.locator('#rawConfigReload').click();
    await page.waitForFunction(() => /重启桥接后生效|已读取/.test(document.getElementById('rawConfigStatus').textContent));
    assert.match(await page.locator('#rawConfigDocs').textContent(), /consolePort/);

    // 复原夹具状态，避免影响后续用例
    config.consolePort = 3100;
    fixture.state.rawConfig = config;
  });

  // state/ 的 ACL 收紧需要管理员权限，未提权时桥接会明确报告 hardened:false。
  // 控制台必须把这件事**显式**呈现（含可复制的提权命令），而不是让用户以为已经安全；
  // 用户按提示处理后点「重新检测」应当转为成功态。
  if (!original) await test('Unhardened state directory surfaces a warning with the exact command', async () => {
    await navigate('access');
    await page.waitForFunction(() => document.getElementById('stateDirWarn')?.style.display !== 'none');
    const shown = await page.evaluate(() => ({
      path: document.getElementById('stateDirPath').textContent,
      cmd: document.getElementById('stateDirCmd').textContent,
    }));
    assert.match(shown.path, /state/, '应当显示 state 目录路径');
    assert.match(shown.cmd, /icacls/, '应当给出可复制的提权命令');
    // 只验证按钮确实发起「重新检测」请求，**不**写进/触发 baseline 的写载荷契约
    // （baseline 记录的是改版前控制台的表单写载荷，这条不算表单写）。
    await page.waitForFunction(() => document.getElementById('stateDirReharden') !== null);
    const [request] = await Promise.all([
      page.waitForRequest(r => new URL(r.url()).pathname === '/api/security' && r.method() === 'POST'),
      page.click('#stateDirReharden'),
    ]);
    assert.deepEqual(JSON.parse(request.postData() || '{}'), { rehardenStateDir: true });
    await page.waitForFunction(() => document.getElementById('stateDirWarn')?.style.display === 'none');
  });

  if (!original) await test('Per-session drafts survive a switch and a late load', async () => {
    await reveal('#v2SessionSelect');
    const select = page.locator('#v2SessionSelect');
    const groupA = 'group:123456789';
    const groupB = 'group:100003';
    await select.selectOption(groupA);
    const field = await reveal('#v2InitPromptText');
    await field.fill('A 群的草稿');
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    const routePattern = '**/initial-prompt?key=' + encodeURIComponent(groupB);
    await page.route(routePattern, async route => {
      await hold;
      await route.fulfill({ json: { ok: true, writable: true, exists: true, text: 'B 群原文' } });
    });
    try {
      const loading = page.waitForRequest(routePattern);
      await select.selectOption(groupB);
      await loading;
      assert.equal(await page.locator('#v2InitPromptSave').isDisabled(), true);
      await select.selectOption(groupA);
      await page.waitForFunction(() => document.getElementById('v2InitPromptText').value === 'A 群的草稿');
      const finished = page.waitForResponse(routePattern);
      release();
      await finished;
      assert.deepEqual(await clickWrite('#v2InitPromptSave', '/api/socialV2/initial-prompt'), { key: groupA, text: 'A 群的草稿' });
    } finally {
      release();
      await page.unroute(routePattern);
    }
  });

  if (!original) await test('Slang selection distinguishes displayed and matching entries', async () => {
    const rows = Array.from({ length: 55 }, (_, i) => ({ id: 'selection-' + i, status: 'candidate', content: '词条' + i }));
    await page.route('**/api/slang', route => route.fulfill({ json: { entries: rows } }));
    try {
      await navigate('slang');
      await (await reveal('.slang-tab[data-slang-tab="candidate"]')).click();
      await page.evaluate(() => refreshSlang());
      await page.selectOption('#slangLimitCand', '50');
      await page.check('#slangCandidateSelectAll');
      assert.match(await page.textContent('#slangCandidateSelection'), /已选 50 条，其中未显示 0 条/);
      await page.click('[data-slang-select-matches="candidate"]');
      assert.match(await page.textContent('#slangCandidateSelection'), /已选 55 条，其中未显示 5 条/);
      await fill('slangSearchCand', '词条54');
      assert.match(await page.textContent('#slangCandidateSelection'), /已选 0 条/);
    } finally {
      await page.unroute('**/api/slang');
      await page.evaluate(() => refreshSlang());
    }
  });

  if (!original) await test('情绪中心独立导航、画像、记忆与试算', async () => {
    const pattern = '**/api/socialV2/emotion-v3*';
    let reads=0;
    const actions = [];
    let fail = false;
    await page.route(pattern, async route => {
      const req = route.request();
      if (req.method() === 'POST') {
        actions.push(req.postDataJSON());
        if (actions.at(-1).action==='previewUndo') return route.fulfill({json:{ok:true,stamp:'demo',changes:[{userId:'553001',before:[0,0],after:[0,0],details:['语音：解除限制'],reopened:['语音']}]}});
        return route.fulfill({json:{ok:true,legacy:'夸奖',current:'无',confidence:.88,reason:'否定',delta:0}});
      }
      if (fail) return route.fulfill({status:503,json:{ok:false,error:'读取失败'}});
      const result = await route.fetch();
      const json = await result.json();
      reads++;
      if (req.url().includes('987654321')) {
        json.key = json.groups[1];
        json.members = [];
        json.events = [];
      }
      if (json.members?.[1]) json.members[1].isOwner=true;
      if (json.events.length>1) json.events.push({...json.events[1],id:32,seq:32,canPreview:true,replayable:false,affinityChange:-11,trace:{affinityNotes:['今日关系额度已达上限']}});
      if (actions.some(a => a.action==='undo')) json.events = [];
      return route.fulfill({json});
    });
    const tab = pane => page.click('[data-pane="'+pane+'"]');
    const waitStatus = text => page.waitForFunction(t=>document.getElementById('ecStatus').textContent.includes(t),text);
    try {
      await navigate('social-v2');
      assert.equal(await page.locator('#emotionV3Panel,#emotionReplayPanel,#relationListPanel,#section-mood-list').count(),0);
      await navigate('emotion');
      await tab('mood');
      await page.waitForSelector('#ecTrend circle');
      const initialReads=reads;
      await page.waitForTimeout(11000);
      assert.ok(reads>initialReads,'可见的情绪中心应自动刷新');
      await page.waitForFunction(()=>!document.getElementById('ecRefresh').disabled);
      await page.click('#emotionCenter [data-panel=mood] summary');
      await page.fill('#ecMoodFields [data-field="joy"]','0.35');
      await page.click('#emotionCenter [data-panel=mood] summary');
      const dirtyReads=reads;
      await page.waitForTimeout(11000);
      assert.equal(reads,dirtyReads,'脏表单禁止自动刷新');
      assert.equal(await page.inputValue('#ecMoodFields [data-field="joy"]'),'0.35');
      await page.evaluate(()=>document.getElementById('ecMoodForm').reset());
      await page.selectOption('#ecRange','30d');
      await page.waitForSelector('#ecTrend [data-range="30d"] .ec-trend-dot');
      assert.equal(await page.locator('#ecTrend [data-range="30d"] .ec-trend-dot').count(),2);
      assert.match(await page.textContent('#ecHealth'),/可回放条数/);
      await page.selectOption('#ecRank','trust');
      assert.ok(await page.locator('#ecRanking button').count()>=2);
      assert.equal(await page.locator('#ecMood progress').count(),8);
      assert.match(await page.textContent('#ecMood'),/开心50%/);
      await tab('relations');
      await page.waitForSelector('#ecRadar svg');
      assert.equal(await page.locator('#ecRadar text').count(),8);
      assert.match(await page.textContent('#ecBehavior'),/收到感谢/);
      assert.match(await page.textContent('#ecLayers'),/稳定互动/);
      await page.selectOption('#ecMetric','trust');
      assert.match(await page.textContent('#ecCurve'),/信任/);
      assert.match(await page.textContent('#ecFacts'),/2.5 \/ 4.*12 次/);
      assert.match(await page.locator('#ecMember option').first().textContent(),/蓝湾/);
      await page.selectOption('#ecOrder','grudge');
      assert.match(await page.locator('#ecMember option').first().textContent(),/白港/);
      await page.fill('#ecQuery','553002');
      assert.match(await page.textContent('#ecName'),/关系已锁定/);
      assert.equal(await page.locator('#ecDimensions input:disabled').count(),8);
      assert.equal(await page.locator('#ecMemberForm button:disabled').count(),3);
      assert.equal(await page.locator('[data-action=remove]').isDisabled(),true);
      assert.equal(await page.locator('#ecMember option').count(),1);
      await tab('memory');
      assert.match(await page.textContent('#ecConflicts'),/<b>冲突<\/b>/);
      assert.equal(await page.locator('#ecConflicts b').count(),0);
      await tab('simulate');
      await page.fill('#ecText','我不喜欢你');
      await page.click('#ecSimForm button');
      await page.waitForFunction(()=>document.querySelector('#ecResult').textContent.includes('否定'));
      assert.equal(actions[0].userId,'553002');
      await tab('events');
      assert.match(await page.textContent('#ecEvents'),/情绪决策链/);
      assert.match(await page.textContent('#ecEvents'),/已确认/);
      assert.match(await page.textContent('#ecEvents'),/语音 · #12[\s\S]*主人 · 平静/);
      assert.match(await page.textContent('#ecEvents'),/阿明 · QQ 553001[\s\S]*被道谢/);
      await page.click('#ecFilters [data-filter=reply]');
      assert.equal(await page.locator('#ecEvents .er-card:visible').count(),1);
      await page.click('#ecFilters [data-filter=all]');
      await page.click('#ecFilters [data-filter=limits]');
      assert.equal(await page.locator('#ecEvents .er-in:visible').count(),1);
      await page.click('#ecFilters [data-filter=review]');
      await page.click('[data-preview="32"]');
      await page.waitForSelector('#ecUndoChanges .ec-danger');
      assert.match(await page.textContent('#ecUndoNotice'),/解除部分拒绝/);
      await page.click('#ecCancelUndo');
      await page.click('#ecFilters [data-filter=all]');
      await page.fill('#ecFindEvent','#32');
      assert.equal(await page.locator('#ecEvents .er-in:visible').count(),1);
      assert.equal(await page.locator('#ecEvents .er-out:visible').count(),0);
      await page.fill('#ecFindEvent','不存在的事件');
      assert.ok(await page.isVisible('#ecNoMatch'));
      await page.fill('#ecFindEvent','');
      const replay = '**/api/socialV2/emotion-replay*';
      let trial;
      await page.route(replay,route=>{
        trial = new URL(route.request().url()).searchParams;
        const entry = weight => ({events:[{label:'被道谢',weight,fatigue:1}],before:{},after:{}});
        return route.fulfill({json:{ok:true,recorded:entry(.72),replayed:entry(.36)}});
      });
      await page.fill('#ecGain','0.5');
      await page.selectOption('#ecWindow','recent-eight');
      await page.click('[data-trial]');
      await page.waitForFunction(()=>document.querySelector('#ecComparison').textContent.includes('0.36'));
      assert.ok(await page.isVisible('.er-in #ecComparison'));
      assert.equal(trial.get('gain'),'0.5');
      assert.equal(trial.get('window'),'recent-eight');
      assert.equal(trial.get('key'),'group:123456789');
      await page.unroute(replay);
      await page.click('[data-undo]');
      await waitStatus('已撤销');
      assert.equal(actions.at(-1).action,'undo');
      await page.selectOption('#ecGroup','group:987654321');
      await page.waitForFunction(()=>document.querySelector('#ecCount').textContent.includes('未找到'));
      assert.equal(await page.locator('#ecMember option').count(),0);
      assert.equal(await page.inputValue('#ecText'),'');
      assert.match(await page.textContent('#ecEvents'),/还没有回放记录/);
      fail = true;
      expectedFailurePaths.add('/api/socialV2/emotion-v3');
      await page.click('#ecRefresh');
      await waitStatus('上次读数');
    } finally { await page.unroute(pattern); }
  });

  if (!original) await test('情绪中心按修改字段保存，关系、心情、引擎设置互不覆盖', async () => {
    const writes = [];
    const path = '**/api/socialV2/{emotion-v3*,relation,mood}';
    await page.route(path,route=>{
      if (route.request().method()!=='POST') return route.continue();
      writes.push(route.request().postDataJSON());
      return route.fulfill({json:{ok:true}});
    });
    const submit = async (selector,notice) => {
      await page.click(selector);
      await page.waitForFunction(text=>document.querySelector('#ecStatus').textContent.includes(text),notice);
    };
    try {
      await navigate('overview');
      await navigate('emotion');
      await page.click('[data-pane="relations"]');
      await page.waitForSelector('#ecRadar svg');
      const field = '#ecDimensions [data-field="bond.trust"]';
      await page.fill(field,'77');
      await navigate('overview');
      await navigate('emotion');
      assert.equal(await page.inputValue(field),'77');
      await submit('#ecMemberForm button[type=submit]','已更新关系');
      assert.deepEqual(writes[0].bond,{trust:77});
      assert.ok(!('affinity' in writes[0]));
      await submit('[data-action=forgive]','成员记录已更新');
      assert.equal(writes[1].action,'forgive');
      await page.click('[data-pane=mood]');
      await page.click('#emotionCenter [data-panel=mood] summary');
      await page.fill('#ecMoodFields [data-field=joy]','0.4');
      await submit('#ecMoodForm button[type=submit]','已更新心情');
      assert.deepEqual(writes[2].mood,{joy:0.4});
      await page.click('[data-pane=settings]');
      await page.selectOption('#ecPreset','warm');
      assert.match(await page.textContent('#ecDiff'),/共情/);
      await page.selectOption('#ecPreset','default');
      await page.selectOption('#ecEngine','shadow');
      await submit('#ecSettingsForm button','全局参数已生效');
      assert.deepEqual(writes[3],{action:'settings',patch:{mode:'shadow'}});
      await page.click('[data-pane=mood]');
    } finally { await page.unroute(path); }
  });

  if (!original) await test('Token usage panel renders totals, per-conversation and per-turn cost', async () => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await navigate('usage');
    await page.waitForFunction(() => document.getElementById('metricUsageTokens')?.textContent !== '—');

    // 四个总览指标
    assert.match((await page.textContent('#metricUsageCost')).trim(), /^¥\d/, '总花费应渲染成货币金额');
    assert.match((await page.textContent('#metricUsageTokens')).trim(), /\d/, '累计 token 应有数值');
    assert.match((await page.textContent('#metricUsageHitRate')).trim(), /%$/, '缓存命中率应为百分比');
    assert.match((await page.textContent('#metricUsagePerTurn')).trim(), /^¥\d/, '平均每轮应为货币金额');

    // 按会话（群 / 私聊 / 内部）明细
    const conversations = await page.textContent('#usageConversations');
    assert.match(conversations, /group:123456789/, '按会话表应列出群会话');
    assert.match(conversations, /private:100001/, '按会话表应列出私聊会话');
    assert.match(conversations, /internal:黑话学习/, '按会话表应列出内部（黑话学习）用量');
    assert.match(conversations, /¥/, '按会话表应显示花费列');
    assert.match(conversations, /未命中输入/, '按会话表应拆分缓存命中 / 未命中');

    // 下钻逐轮：点会话行 → 加载该会话的逐轮花费
    await page.click('#usageConversations [data-usage-key="group:123456789"]');
    await page.waitForFunction(() => /#\d+/.test(document.getElementById('usageTurns')?.textContent || ''));
    const turns = await page.textContent('#usageTurns');
    assert.match(turns, /#42/, '逐轮明细应显示轮次编号');
    assert.match(turns, /步数/, '逐轮明细应显示步数');
    assert.match(turns, /空闲|高峰|跨时段/, '逐轮明细应标注峰谷时段');
    assert.match(turns, /¥/, '逐轮明细应显示每轮花费');

    // 会话下拉与逐轮表同步
    assert.equal(await page.inputValue('#usageKeySelect'), 'group:123456789', '下拉框应跟随选中的会话');

    // 实时流水与价目表
    assert.match(await page.textContent('#usageRecent'), /group:123456789|private:100001/, '最近流水应列出采样');
    assert.match(await page.textContent('#usagePrices'), /deepseek-flash/, '价目表应列出模型单价');
  });

  if (!original) await test('Token usage trend chart renders bars, tiers and range/metric switching', async () => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await navigate('usage');
    await page.waitForFunction(() => document.querySelectorAll('#usageChart svg rect.usage-bar-off, #usageChart svg rect.usage-bar-peak').length > 0);

    // 柱：空闲与高峰两类都要画出来（fixture 按真实峰谷规则生成）
    const bars = await page.evaluate(() => ({
      off: document.querySelectorAll('#usageChart svg rect.usage-bar-off').length,
      peak: document.querySelectorAll('#usageChart svg rect.usage-bar-peak').length,
      mixed: document.querySelectorAll('#usageChart svg rect.usage-bar-mixed').length,
      grid: document.querySelectorAll('#usageChart svg line.usage-grid').length,
      axis: document.querySelectorAll('#usageChart svg text.usage-axis').length,
    }));
    assert(bars.off > 0 && bars.peak > 0, `走势图应画出空闲与高峰两类柱（${JSON.stringify(bars)}）`);
    assert.equal(bars.grid, 3, '应有 3 条横向网格线');
    assert(bars.axis >= 4, '应有纵轴刻度与横轴时间标签');

    // 悬停提示：每个柱都要带 <title>，能读出该格的花费与时段
    const titles = await page.$$eval('#usageChart svg title', (nodes) => nodes.map((n) => n.textContent));
    assert(titles.length > 0, '每个格子都应带悬停提示');
    assert(titles.some((t) => /花费：¥/.test(t)), '提示里应包含该格花费');
    assert(titles.some((t) => /时段：高峰/.test(t)), '提示里应标注高峰时段');

    // 汇总行与"图外还有多少"的说明
    assert.match(await page.textContent('#usageChartTotal'), /^¥\d/, '应显示窗口内合计花费');
    assert.match(await page.textContent('#usageChartHint'), /每格 \d+ 分钟/, '应说明每格代表多长时间');
    assert.match(await page.textContent('#usageChartNote'), /不在上图里/, '应说明时间轴之外还有多少花费（避免图合计 ≠ 总花费引起误解）');
    assert.match(await page.textContent('#usageChartNote'), /跨峰谷/);
    assert.doesNotMatch(await page.textContent('#usagePrices'), /价目表里没有/);

    // 切范围：重新请求并按生产同一套桶宽阶梯换粒度
    // （24h→30min / 3d→2h / 7d→6h / 30d→24h，桶数始终 ≤ 48）
    await page.click('#usageChartControls [data-usage-hours="168"]');
    await page.waitForFunction(() => /每格 \d+ 分钟/.test(document.getElementById('usageChartHint')?.textContent || '')
      && document.querySelector('#usageChartControls [data-usage-hours="168"]')?.classList.contains('active'));
    assert.match(await page.textContent('#usageChartHint'), /每格 360 分钟/, '切到 7 天后桶宽变成 6 小时');

    // 粗桶会把高峰窗口整个包在中间 → 必须标『跨时段』（细桶边界对齐则不会，这也是真账本的行为）
    await page.click('#usageChartControls [data-usage-hours="720"]');
    await page.waitForFunction(() => /每格 \d+ 分钟/.test(document.getElementById('usageChartHint')?.textContent || '')
      && document.querySelector('#usageChartControls [data-usage-hours="720"]')?.classList.contains('active'));
    assert.match(await page.textContent('#usageChartHint'), /每格 1440 分钟/, '切到 30 天后桶宽变成 24 小时');
    const coarse = await page.evaluate(() => ({
      mixed: document.querySelectorAll('#usageChart svg rect.usage-bar-mixed').length,
      buckets: document.querySelectorAll('#usageChart svg rect.usage-hit').length,
    }));
    assert(coarse.mixed > 0, `跨时段的粗桶应标为「跨时段」（${JSON.stringify(coarse)}）`);
    assert(coarse.buckets <= 48, `30 天视图的桶数仍受上限约束（实得 ${coarse.buckets}）`);

    // 切纵轴：不重新请求，直接重画成 token
    await page.click('#usageChartControls [data-usage-metric="tokens"]');
    assert.match(await page.textContent('#usageChartTotal'), /token/, '切到 token 后合计显示 token 数');
    assert.equal(await page.getAttribute('#usageChartControls [data-usage-metric="tokens"]', 'class'), 'tag active', 'token 按钮应处于选中态');
    await page.click('#usageChartControls [data-usage-metric="cost"]');
    assert.match(await page.textContent('#usageChartTotal'), /^¥\d/, '切回花费');

    // 回到 24 小时，避免影响后续断言
    await page.click('#usageChartControls [data-usage-hours="24"]');
    await page.waitForFunction(() => document.querySelector('#usageChartControls [data-usage-hours="24"]')?.classList.contains('active'));
  });

  if (!original) await test('Mobile and tablet layouts have no document-level horizontal overflow', async () => {
    for (const width of [390, 768]) {
      await page.setViewportSize({ width, height: 844 });
      for (const view of views) {
        await navigate(view);
        const dimensions = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth }));
        assert(dimensions.document <= dimensions.viewport + 1, `${width}px / ${view}: ${JSON.stringify(dimensions)}`);
        if (artifacts && width === 390 && ['overview', 'social-v2', 'emotion', 'slang'].includes(view)) {
          await mkdir(resolve(artifacts), { recursive: true });
          await page.screenshot({ path: resolve(artifacts, `mobile-${view}.png`), fullPage: true, animations: 'disabled' });
        }
      }
    }
  });

  if (!original) await test('Dark mode toggles, persists across reload and stays overflow-free', async () => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    const snapshot = () => page.evaluate(() => ({
      theme: document.documentElement.dataset.theme,
      stored: localStorage.getItem('qq-console-theme'),
      bodyBg: getComputedStyle(document.body).backgroundColor,
      text: getComputedStyle(document.body).color,
      scheme: getComputedStyle(document.documentElement).colorScheme,
      toggle: document.getElementById('themeToggle').getAttribute('aria-pressed'),
    }));
    const light = await snapshot();
    assert.equal(light.theme, 'light', '测试环境系统偏好为浅色，默认应为浅色');
    await page.locator('#themeToggle').click();
    const dark = await snapshot();
    assert.equal(dark.theme, 'dark');
    assert.equal(dark.stored, 'dark', '主题选择需要写入 localStorage');
    assert.equal(dark.toggle, 'true', 'aria-pressed 需要反映当前主题');
    assert.equal(dark.scheme, 'dark', 'color-scheme 需同步，滚动条与表单控件才会跟随');
    assert.notEqual(dark.bodyBg, light.bodyBg, 'body 背景色必须真的改变');
    assert.notEqual(dark.text, light.text, '正文颜色必须真的改变');
    const ratio = await page.evaluate(() => {
      const parse = value => value.match(/\d+(?:\.\d+)?/g).slice(0, 3).map(Number);
      const luminance = rgb => { const [r, g, b] = rgb.map(v => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
      const background = luminance(parse(getComputedStyle(document.body).backgroundColor));
      const heading = luminance(parse(getComputedStyle(document.querySelector('h1')).color));
      return (Math.max(background, heading) + 0.05) / (Math.min(background, heading) + 0.05);
    });
    assert(ratio >= 7, `深色下标题与背景对比度不足：${ratio.toFixed(2)}`);
    await page.reload();
    await page.waitForFunction(() => document.getElementById('statusText')?.textContent !== '正在连接…');
    assert.equal((await snapshot()).theme, 'dark', '刷新后应保持深色');
    for (const width of [390, 768]) {
      await page.setViewportSize({ width, height: 844 });
      const dimensions = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, document: document.documentElement.scrollWidth }));
      assert(dimensions.document <= dimensions.viewport + 1, `深色 ${width}px 出现横向溢出：${JSON.stringify(dimensions)}`);
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.locator('#themeToggle').click();
    assert.equal((await snapshot()).theme, 'light', '应能切回浅色');
  });

  if (!original) await test('Console follows the system preference when no theme was chosen', async () => {
    const systemDark = await fixtureContext({ colorScheme: 'dark' });
    const systemPage = await systemDark.newPage();
    systemPage.on('pageerror', error => errors.push(error.message));
    await systemPage.goto(fixture.url);
    await systemPage.waitForFunction(() => document.getElementById('statusText')?.textContent !== '正在连接…');
    assert.equal(await systemPage.evaluate(() => document.documentElement.dataset.theme), 'dark', '系统偏好深色时应默认深色');
    await systemDark.close();
  });

  if (!original) await test('Reduced-motion preference disables decorative motion', async () => {
    const calm = await fixtureContext({ reducedMotion: 'reduce' });
    const calmPage = await calm.newPage();
    calmPage.on('pageerror', error => errors.push(error.message));
    await calmPage.goto(fixture.url);
    await calmPage.waitForFunction(() => document.getElementById('statusText')?.textContent !== '正在连接…');
    const motion = await calmPage.evaluate(() => ({
      decor: getComputedStyle(document.querySelector('.bg-decor'), '::before').animationName,
      page: getComputedStyle(document.querySelector('[data-page="overview"]')).animationName,
      transition: getComputedStyle(document.querySelector('button')).transitionDuration,
    }));
    assert.equal(motion.decor, 'none', '背景动效应在 reduced-motion 下关闭');
    assert.equal(motion.page, 'none', '页面切换动画应在 reduced-motion 下关闭');
    assert.equal(motion.transition, '0s', '过渡应在 reduced-motion 下关闭');
    await calm.close();
  });

  if (!original) await test('人格管理：新建 → 载入编辑 → 保存修改 → 重命名 → 删除', async () => {
    await navigate('persona');
    const created = '回归人格A';
    const renamed = '回归人格B';
    const namesInList = () => page.locator('#roleList .persona-item strong').allTextContents();
    await page.locator('#newRoleName').fill(created);
    await page.locator('#newRoleContent').fill('# 回归人格A\n\n- 性格：用于回归测试');
    const [createRes] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/api/roles/create' && r.request().method() === 'POST'),
      page.locator('#roleCreate').click(),
    ]);
    assert.equal(createRes.status(), 200);
    await page.waitForFunction((n) => [...document.querySelectorAll('#roleList .persona-item strong')].some((el) => el.textContent === n), created);
    // 点列表载入编辑：内容回填 + 按钮切到「保存修改」
    await page.locator('#roleList .persona-item').filter({ hasText: created }).first().click();
    await page.waitForFunction((n) => document.getElementById('newRoleName').value === n, created);
    assert.match(await page.locator('#newRoleContent').inputValue(), /用于回归测试/);
    assert.equal((await page.locator('#roleCreate').textContent()).trim(), '保存修改');
    // 保存修改
    await page.locator('#newRoleContent').fill('# 回归人格A\n\n- 性格：已修改');
    const [updateRes] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/api/roles/update' && r.request().method() === 'POST'),
      page.locator('#roleCreate').click(),
    ]);
    assert.equal(updateRes.status(), 200);
    await page.locator('#newRoleName').fill(renamed);
    await page.locator('#newRoleContent').fill('');
    const beforeRename = fixture.requests.length;
    await page.locator('#roleCreate').click();
    assert.equal(fixture.requests.length, beforeRename);
    assert.match(await page.locator('#roleCreateMsg').textContent(), /不能为空/);
    await page.locator('#newRoleContent').fill('新正文');
    await page.locator('#roleCreate').click();
    await page.waitForFunction((n) => [...document.querySelectorAll('#roleList .persona-item strong')].some((el) => el.textContent === n), renamed);
    assert.match(await page.locator('#roleCreateMsg').textContent(), new RegExp(`已保存「${renamed}」`));
    assert.ok((await namesInList()).includes(renamed), '重命名后列表应出现新名字');
    assert.ok(!(await namesInList()).includes(created), '重命名后旧名字应消失');
    assert.equal(fixture.state.roleContents[renamed], '新正文');
    // 删除（会弹确认框，测试环境自动接受）
    const [deleteRes] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/api/roles/delete' && r.request().method() === 'POST'),
      page.locator('#roleDelete').click(),
    ]);
    assert.equal(deleteRes.status(), 200);
    await page.waitForFunction((n) => ![...document.querySelectorAll('#roleList .persona-item strong')].some((el) => el.textContent === n), renamed);
    assert.match(await page.locator('#roleCreateMsg').textContent(), /已删除/);
  });

  if (!original) await test('仿真提示词默认可查看、解锁后可编辑、保存后提示需重启 DSH', async () => {
    await navigate('persona');
    await page.waitForFunction(() => document.getElementById('simPromptText').value.length > 0);
    assert.equal(await page.locator('#simPromptText').getAttribute('readonly'), '', '默认应为只读');
    assert.equal(await page.locator('#simPromptSave').isDisabled(), true, '只读时不应能保存');
    assert.match(await page.locator('#layer-note, .layer-note').first().textContent(), /仿真提示词/, '页面应说明两层提示词的边界');
    await page.locator('#simPromptEdit').click();
    assert.equal(await page.locator('#simPromptText').getAttribute('readonly'), null, '解锁后应可编辑');
    assert.equal(await page.locator('#simPromptSave').isDisabled(), false);
    const edited = (await page.locator('#simPromptText').inputValue()) + '\n\n【回归追加】一句测试规则。';
    await page.locator('#simPromptText').fill(edited);
    const [saved] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/api/preset/sim-prompt' && r.request().method() === 'POST'),
      page.locator('#simPromptSave').click(),
    ]);
    assert.equal(saved.status(), 200);
    assert.equal((await saved.json()).ok, true);
    assert.match(await page.locator('#simPromptMsg').textContent(), /重启 DSH/, '保存后必须提示重启 DSH');
    assert.equal(await page.locator('#simPromptText').getAttribute('readonly'), '', '保存后应回到只读');
  });

  if (!original) await test('仿真提示词仅列出仍可编辑的二代公共预设', async () => {
    await navigate('persona');
    await page.waitForFunction(() => document.getElementById('simPromptText').value.length > 0);
    assert.match(await page.locator('#simPromptStatus').textContent(), /二代仿真|qq-chat-v2/);
    assert.deepEqual(await page.locator('#simPromptPreset option').evaluateAll(options => options.map(option => option.value)), ['qq-chat-v2']);
  });

  if (!original) await test('人格注入上限可调，且随模式筛选后统计', async () => {
    await navigate('persona');
    await page.waitForFunction(() => document.querySelectorAll('#roleList .persona-item').length > 0);
    const before = await page.locator('#roleInjectMax').inputValue();
    assert.equal(Number(before), 8000, '默认上限应为 8000');
    await page.locator('#roleInjectMax').fill('8000');
    const [saved] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/api/roles/limit' && r.request().method() === 'POST'),
      page.locator('#roleInjectMaxSave').click(),
    ]);
    assert.equal(saved.status(), 200);
    assert.equal((await saved.json()).maxInjectChars, 8000);
    assert.match(await page.locator('#roleInjectMaxMsg').textContent(), /8000/);
    // 改回默认
    await page.locator('#roleInjectMax').fill('6000');
    await page.locator('#roleInjectMaxSave').click();
    await page.waitForFunction(() => document.getElementById('roleInjectMaxMsg').textContent.includes('6000'));
  });

  if (!original) await test('模型目录失败后可刷新，切换后保留成功提示', async () => {
    await navigate('overview');
    fixture.state.failures['/api/dsh/model'] = 503;
    try {
      await page.click('#dshModelRefresh');
      await page.waitForFunction(() => document.querySelector('#dshModelNote').textContent.includes('503'));
      assert.ok(await page.isDisabled('#dshModelSave'));
    } finally {
      delete fixture.state.failures['/api/dsh/model'];
    }
    await page.click('#dshModelRefresh');
    for (const model of ['route/next', 'deepseek-flash']) {
      await page.selectOption('#dshModelSelect', 'deepseek-official|||' + model);
      await page.click('#dshModelSave');
      await page.waitForFunction(id => document.querySelector('#dshModelText').textContent === id, model);
      assert.match(await page.textContent('#dshModelMsg'), /已切到/);
    }
  });

  if (!original) await test('思考强度：档位来自 DSH、默认 max、可切换且只作用于 QQ 会话', async () => {
    await navigate('overview');
    await page.waitForFunction(() => document.getElementById('dshEffortSelect').options.length > 0);
    const options = await page.locator('#dshEffortSelect option').evaluateAll((nodes) => nodes.map((n) => n.value));
    assert.deepEqual(options, ['low', 'high', 'max'], `档位应来自 DSH 公布的能力，实际 ${options.join(',')}`);
    assert.equal(await page.locator('#dshEffortSelect').inputValue(), 'max', '默认应为 max');
    assert.match(await page.locator('#dshEffortSideEffect').textContent(), /只作用于 QQ/, '必须说明只改 QQ 会话、不动 DSH 全局默认');
    await page.locator('#dshEffortSelect').selectOption('high');
    const [saved] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/api/dsh/effort' && r.request().method() === 'POST'),
      page.locator('#dshEffortSave').click(),
    ]);
    assert.equal(saved.status(), 200);
    assert.equal((await saved.json()).reasoningEffort, 'high');
    // 响应先于 DOM 更新返回，直接读会偶发竞态；等提示真正落地再断言。
    await page.waitForFunction(() => /high/.test(document.getElementById('dshEffortMsg').textContent));
    assert.match(await page.locator('#dshEffortMsg').textContent(), /high/);
    // 改回默认，避免影响后续断言
    await page.locator('#dshEffortSelect').selectOption('max');
    await page.locator('#dshEffortSave').click();
    await page.waitForFunction(() => document.getElementById('dshEffortSelect').value === 'max');
  });

  // ── 2026-12-06：取数故障、脱敏保存、手机外号、自检与投递面板 ─────────────
  if (!original) await test('状态 503：保留最后成功数据、标记过期、可重试并在恢复后清除', async () => {
    await navigate('overview');
    await page.waitForFunction(() => /状态同步于/.test(document.getElementById('lastUpdated').textContent));
    const route = '/api/status';
    const arrived = Promise.withResolvers();
    const release = Promise.withResolvers();
    const snapshot = () => page.evaluate(() => ({
      at: consoleRead.status.at,
      updated: document.getElementById('lastUpdated').textContent,
      mode: document.getElementById('metricMode').textContent,
      dsh: document.getElementById('metricDsh').textContent,
    }));
    let timeout;
    try {
      // 走页面的后台标签页分支暂停自动轮询，避免它抢在点击重试之前恢复状态。
      await page.evaluate(async () => {
        Object.defineProperty(document, 'hidden', { value: true, configurable: true });
        await consoleRead.status.inflight;
      });
      fixture.state.gates[route] = ({ status }) => {
        delete fixture.state.gates[route];
        arrived.resolve(status);
        return release.promise;
      };
      timeout = setTimeout(() => arrived.reject(new Error('等待状态请求到达夹具超时')), 8000);
      const first = page.evaluate(() => refresh());
      assert.equal(await Promise.race([arrived.promise, first]), 200);
      clearTimeout(timeout);
      const reads = fixture.state.readCounts[route];
      fixture.state.failures[route] = 503;
      const shared = await page.evaluate(() => {
        const pending = consoleRead.status.inflight;
        void refresh();
        return !!pending && pending === consoleRead.status.inflight;
      });
      assert.ok(shared, '并发刷新应共用在途请求');
      release.resolve();
      assert.equal((await first).ok, true);
      await page.waitForFunction(() => !consoleRead.status.inflight);
      assert.equal(fixture.state.readCounts[route], reads);
      const lastGood = await snapshot();
      const failed = await page.evaluate(async () => (await refresh()).ok);
      assert.equal(failed, false);
      assert.match(await page.textContent('#statusText'), /状态已过期 · 上次/);
      assert.deepEqual(await snapshot(), lastGood, '503 时保留上次成功时间、模式和 DSH 结论');
      const alert = page.locator('#connectionAlert');
      assert.ok(await alert.isVisible());
      assert.match(await alert.textContent(), /HTTP 503.*最后成功数据/);
      const retry = alert.locator('button.retry');
      assert.ok(await retry.isEnabled());
      delete fixture.state.failures[route];
      await retry.click();
      await alert.waitFor({ state: 'hidden' });
      assert.match(await page.textContent('#statusText'), /DSH 已连接/);
    } finally {
      clearTimeout(timeout);
      delete fixture.state.gates[route];
      delete fixture.state.failures[route];
      release.resolve();
      await page.evaluate(() => { delete document.hidden; });
    }
  });

  if (!original) await test('会话 503：不清空既有表格，过期标记带最后成功时间', async () => {
    await navigate('sessions');
    await page.waitForFunction(() => document.querySelectorAll('#sessionList [data-reset-key]').length > 0);
    const rowsBefore = await page.locator('#sessionList [data-reset-key]').count();
    fixture.state.failures['/api/sessions'] = 503;
    await page.waitForFunction(() => {
      const el = document.getElementById('sessionListState');
      return el && !el.hidden && /更新失败/.test(el.textContent);
    }, null, { timeout: 15000 });
    assert.equal(await page.locator('#sessionList [data-reset-key]').count(), rowsBefore, '失败时不得清空最后成功数据');
    assert.match(await page.locator('#sessionListState').textContent(), /最后成功数据/);
    delete fixture.state.failures['/api/sessions'];
    await page.waitForFunction(() => document.getElementById('sessionListState').hidden === true, null, { timeout: 15000 });
  });

  if (!original) await test('会话空列表如实显示，随后 503 不得伪装成「没有会话」', async () => {
    await navigate('sessions');
    const originalSessions = fixture.state.sessions.slice();
    fixture.state.sessions = [];
    await page.waitForFunction(() => /还没有会话/.test(document.getElementById('sessionList').textContent), null, { timeout: 15000 });
    fixture.state.failures['/api/sessions'] = 503;
    await page.waitForFunction(() => /更新失败/.test(document.getElementById('sessionListState').textContent), null, { timeout: 15000 });
    assert.match(await page.locator('#sessionList').textContent(), /还没有会话/, '应保留上次真实的空态，而不是换成失败空壳');
    delete fixture.state.failures['/api/sessions'];
    fixture.state.sessions = originalSessions;
    await page.waitForFunction((count) => document.querySelectorAll('#sessionList [data-reset-key]').length === count, originalSessions.length, { timeout: 15000 });
  });

  if (!original) await test('首次读取就失败：显示未知而不是 0 或空', async () => {
    fixture.state.failures['/api/status'] = 503;
    fixture.state.failures['/api/sessions'] = 503;
    fixture.state.failures['/api/pending'] = 503;
    await page.reload();
    await page.waitForFunction(() => /无法连接/.test(document.getElementById('statusText').textContent), null, { timeout: 15000 });
    assert.equal(await page.locator('#metricDsh').textContent(), '未知');
    assert.equal(await page.locator('#metricSessions').textContent(), '—', '从未成功过时不得臆造 0');
    assert.equal(await page.locator('#metricPending').textContent(), '—');
    assert.match(await page.locator('#sessionList').textContent(), /读取失败/);
    assert.match(await page.locator('#pendingList').textContent(), /读取失败/);
    await navigate('sessions');
    assert.match(await page.locator('#sessionListState').textContent(), /首次读取失败/);
    delete fixture.state.failures['/api/status'];
    delete fixture.state.failures['/api/sessions'];
    delete fixture.state.failures['/api/pending'];
    await page.reload();
    await page.waitForFunction(() => /DSH 已连接/.test(document.getElementById('statusText').textContent), null, { timeout: 15000 });
    await page.waitForFunction(() => document.querySelectorAll('#sessionList [data-reset-key]').length > 0, null, { timeout: 15000 });
  });

  if (!original) await test('会话数据变化时保住仍在按钮的焦点与滚动位置', async () => {
    await navigate('sessions');
    await page.waitForFunction(() => document.querySelectorAll('#sessionList [data-reset-key]').length > 1);
    const target = page.locator('#sessionList [data-reset-key]').nth(1);
    const key = await target.getAttribute('data-reset-key');
    await target.focus();
    await page.evaluate(() => window.scrollTo(0, 120));
    const before = await page.evaluate(() => window.scrollY);
    fixture.state.sessions = fixture.state.sessions.map((row, index) => (index === 0 ? { ...row, role: '焦点校验角色' } : row));
    await page.waitForFunction(() => /焦点校验角色/.test(document.getElementById('sessionList').textContent), null, { timeout: 15000 });
    const activeKey = await page.evaluate(() => document.activeElement?.dataset?.resetKey || '');
    assert.equal(activeKey, key, '重画后焦点应回到同一个按钮');
    const after = await page.evaluate(() => window.scrollY);
    assert.ok(Math.abs(after - before) <= 2, '滚动位置不应跳动（' + before + ' → ' + after + '）');
  });

  if (!original) await test('侧栏「全部页面」能直达每个页面并标出当前项', async () => {
    const links = page.locator('#navAllList a');
    assert.equal(await links.count(), views.length, '全部页面应覆盖每个视图');
    await page.locator('#navAll').evaluate((el) => { el.open = true; });
    const target = page.locator('#navAllList a[data-nav-all="usage"]');
    await target.click();
    await page.waitForFunction(() => !document.getElementById('section-usage').hidden);
    assert.equal(await target.getAttribute('aria-current'), 'page', '当前项应可见地标出');
    await navigate('overview');
  });

  if (!original) await test('全部设置默认脱敏，保存时按同路径还原真实令牌，草稿提示保留', async () => {
    await navigate('raw-config');
    await page.waitForFunction(() => document.getElementById('rawConfigText').value.length > 10);
    assert.equal(await page.locator('#rawConfigMask').isChecked(), true, '默认应勾选脱敏');
    const masked = await page.locator('#rawConfigText').inputValue();
    assert.ok(masked.includes('（已脱敏）'), '脱敏视图应出现占位符');
    const realToken = fixture.state.rawConfig.consoleToken;
    assert.ok(realToken, '夹具应带一个令牌');
    assert.equal(masked.includes(realToken), false, '脱敏视图不得包含真实令牌');
    const draft = JSON.parse(masked);
    draft.socialV2 = { ...(draft.socialV2 || {}), keepDraftProbe: 'kept' };
    await page.locator('#rawConfigText').fill(JSON.stringify(draft, null, 2));
    assert.match(await page.locator('#rawConfigStatus').textContent(), /未保存/);
    await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === '/api/config/raw' && r.request().method() === 'POST'),
      page.locator('#rawConfigSave').click(),
    ]);
    const posted = fixture.state.rawConfig;
    assert.equal(posted.consoleToken, realToken, '保存时必须还原真实令牌，不能把占位符落盘');
    assert.equal(posted.socialV2.keepDraftProbe, 'kept', '普通字段修改应保留');
    assert.equal(await page.locator('#rawConfigMask').isChecked(), true, '保存后应继续脱敏');
    const after = await page.locator('#rawConfigText').inputValue();
    assert.equal(after.includes(realToken), false, '保存后视图仍不得出现真实令牌');
    // 占位符被搬到非敏感位置时必须拦下，且不发保存请求
    const moved = JSON.parse(after);
    moved.socialV2.misplaced = '（已脱敏）';
    await page.locator('#rawConfigText').fill(JSON.stringify(moved, null, 2));
    const postCount = fixture.requests.filter((r) => r.path === '/api/config/raw' && r.method === 'POST').length;
    await page.locator('#rawConfigSave').click();
    await page.waitForFunction(() => /不能移动或新增/.test(document.getElementById('rawConfigStatus').textContent), null, { timeout: 8000 });
    assert.equal(fixture.requests.filter((r) => r.path === '/api/config/raw' && r.method === 'POST').length, postCount, '占位符位置不对时不得发保存请求');
  });

  if (!original) await test('全部设置：参数说明按完整路径定位（同名/深层/模板/键盘/反馈），草稿不丢', async () => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await navigate('raw-config');
    await page.waitForFunction(() => document.getElementById('rawConfigText').value.length > 10);
    await page.waitForFunction(() => document.querySelectorAll('#rawConfigDocs [data-path]').length > 0);
    const savedDraft = await page.locator('#rawConfigText').inputValue();
    const draft = {
      allow: { groups: ['1'], private: ['100001'] },
      deny: { groups: [], private: [] },
      pricing: { models: { 'opencode-go/deepseek-v4.1-flash': { label: 'Flash', off: { cacheHit: 0.02 } } } },
      socialV2: { wakeConfigs: { 'group:123456789': { mode: 'diving', triggers: { probability: 0.1 } }, 'private:100001': { mode: 'awake', triggers: { probability: 0.2 } } } },
    };
    const text = JSON.stringify(draft, null, 2);
    const caret = () => page.evaluate(() => {
      const ta = document.getElementById('rawConfigText');
      return { value: ta.value, start: ta.selectionStart, end: ta.selectionEnd, focused: document.activeElement === ta, scrollTop: ta.scrollTop, note: document.getElementById('rawConfigJumpStatus').textContent };
    });
    await page.locator('#rawConfigText').fill(text);
    assert.ok((await page.locator('#rawConfigStatus').textContent()).includes('未保存'), '合成草稿应处于未保存状态');

    // 1) allow/deny 同名：必须落到 deny 自己的 private，而不是原文第一个（old leaf indexOf 会错）
    await page.locator('#rawConfigFilter').fill('deny.private');
    await page.waitForFunction(() => document.querySelectorAll('#rawConfigDocs [data-path="deny.private"]').length === 1);
    assert.ok((await page.locator('#rawConfigDocsStatus').textContent()).includes('匹配 '), '搜索应显示匹配数');
    await page.locator('#rawConfigDocs [data-path="deny.private"]').click();
    const denyCaret = await caret();
    assert.equal(denyCaret.start, text.indexOf('"private"', text.indexOf('"deny"')), 'deny.private 应定位到 deny 里的键');
    assert.ok(denyCaret.start > text.indexOf('"private"'), '不能停在 allow 里的同名键');
    assert.equal(denyCaret.value, text, '定位不得改动草稿');
    assert.equal(denyCaret.value.slice(denyCaret.start, denyCaret.end), '"private"', '选区应覆盖键 token');
    assert.ok(denyCaret.focused, '定位后焦点应回到编辑器');
    assert.ok(denyCaret.note.includes('deny.private'), '反馈应带实际路径');
    assert.ok(denyCaret.note.includes('行'), '反馈应带行号');

    // 2) 深层同名 + 带点和斜杠的模型 key：定位到模型自己的 label，并按真实行高滚动
    await page.locator('#rawConfigFilter').fill('opencode-go');
    await page.locator('#rawConfigDocs [data-path="pricing.models.opencode-go/deepseek-v4.1-flash.label"]').click();
    const priceCaret = await caret();
    assert.equal(priceCaret.start, text.indexOf('"label"', text.indexOf('opencode-go')), '应定位到这个模型自己的 label');
    assert.ok(priceCaret.note.includes('["opencode-go/deepseek-v4.1-flash"]'), '反馈应标出带点和斜杠的真实键边界');
    assert.ok(priceCaret.scrollTop > 0, '深键应滚动到可见位置（真实行高不是固定 18px）');
    assert.equal(priceCaret.value, text, '滚动定位同样不得改动草稿');

    // 3) 键盘：Enter 与点击等价
    await page.locator('#rawConfigFilter').fill('deny.private');
    const denyRow = page.locator('#rawConfigDocs [data-path="deny.private"]');
    await denyRow.focus();
    await page.keyboard.press('Enter');
    const keyCaret = await caret();
    assert.equal(keyCaret.start, text.indexOf('"private"', text.indexOf('"deny"')), '键盘定位结果应与点击一致');
    assert.ok(keyCaret.note.includes('deny.private'), '键盘定位也要有路径反馈');

    // 4) 模板：wakeConfigs.*.mode 必须展开成当前会话键；多个时让用户选，不能默认第一个
    await page.locator('#rawConfigFilter').fill('wakeConfigs.*.mode');
    const beforeTemplate = (await caret()).start;
    await page.locator('#rawConfigDocs [data-path="socialV2.wakeConfigs.*.mode"]').click();
    const choices = page.locator('.raw-config-doc-choices .raw-config-doc-child');
    assert.equal(await choices.count(), 2, '两个会话应各出一条真实路径');
    assert.ok((await page.locator('#rawConfigJumpStatus').textContent()).includes('2 个具体会话键'), '多个会话时要提示选择');
    assert.equal((await caret()).start, beforeTemplate, '模板不能自己跳到第一个');
    await choices.nth(1).click();
    const choiceCaret = await caret();
    assert.equal(choiceCaret.value.slice(choiceCaret.start, choiceCaret.end), '"mode"', '选中具体会话后应定位到它的 mode');
    assert.ok(choiceCaret.note.includes('private:100001'), '反馈里要出现真实会话键');
    assert.equal(choiceCaret.value, text, '展开选择同样不得改动草稿');

    // 5) 缺键：明确「未配置」，不跳到同名的其它键
    await page.locator('#rawConfigFilter').fill('sleepUntil');
    const beforeMissing = (await caret()).start;
    await page.locator('#rawConfigDocs [data-path="socialV2.wakeConfigs.*.sleepUntil"]').click();
    assert.ok((await page.locator('#rawConfigJumpStatus').textContent()).includes('未配置'), '缺键应提示未配置');
    assert.equal((await caret()).start, beforeMissing, '缺键不能跳到同名的其它键');

    // 6) 无结果与非法 JSON：都要有明确反馈，且草稿保持原样
    await page.locator('#rawConfigFilter').fill('zzz-no-such-param');
    assert.ok((await page.locator('#rawConfigDocsStatus').textContent()).includes('没有匹配的参数'), '搜索无结果要有反馈');
    assert.ok((await page.locator('#rawConfigDocs').textContent()).includes('没有匹配的参数'), '说明区也要显示无结果');
    await page.locator('#rawConfigFilter').fill('allow.private');
    await page.locator('#rawConfigText').fill('{ "allow": }');
    await page.locator('#rawConfigDocs [data-path="allow.private"]').click();
    assert.ok((await page.locator('#rawConfigJumpStatus').textContent()).includes('有效 JSON'), '非法 JSON 要给语法提示');
    assert.equal(await page.locator('#rawConfigText').inputValue(), '{ "allow": }', '无效草稿必须原样保留');

    // 7) 窄屏：搜索和说明排在编辑器之前
    await page.locator('#rawConfigText').fill(text);
    await page.setViewportSize({ width: 390, height: 844 });
    const ordered = await page.evaluate(() => {
      const docs = document.getElementById('rawConfigDocsPanel').getBoundingClientRect();
      const editor = document.getElementById('rawConfigText').getBoundingClientRect();
      return docs.height > 0 && editor.height > 0 && docs.top < editor.top;
    });
    assert.ok(ordered, '窄屏时搜索与说明应排在编辑器之前');
    await page.setViewportSize({ width: 1440, height: 1000 });

    // 还原：清空过滤并恢复原草稿，避免影响后面的用例
    await page.locator('#rawConfigFilter').fill('');
    await page.locator('#rawConfigText').fill(savedDraft);
    assert.equal(await page.locator('#rawConfigText').inputValue(), savedDraft, '测试结束应还原草稿');
  });

  if (!original) await test('全部设置：说明加载失败明确提示，可从说明区重试且不重读配置/不动草稿', async () => {
    fixture.state.failures['/api/config/docs'] = 503;
    try {
      await page.reload();
      await navigate('raw-config');
      await page.waitForFunction(() => document.getElementById('rawConfigText').value.length > 10);
      const readStatus = await page.locator('#rawConfigStatus').textContent();
      assert.match(readStatus, /已读取/, '打开页面应说「已读取」');
      assert.doesNotMatch(readStatus, /已写入/, '读取不得声称已写入');
      if (fixture.state.rawConfig.consolePort !== 3100) assert.match(readStatus, /仍待重启/, '有待重启字段时要说明');
      await page.waitForFunction(() => document.getElementById('rawConfigDocsStatus').textContent.includes('说明加载失败'), null, { timeout: 8000 });
      const draftBefore = await page.locator('#rawConfigText').inputValue();
      const rawGetsBefore = fixture.state.readCounts['/api/config/raw'];
      const docsGetsBefore = fixture.state.readCounts['/api/config/docs'];
      assert.ok((await page.locator('#rawConfigDocs').textContent()).includes('说明加载失败'), '说明区要写明失败原因');
      assert.equal(await page.locator('#rawConfigDocsRetry').isVisible(), true, '失败后要能从说明区重试');
      delete fixture.state.failures['/api/config/docs'];
      await page.locator('#rawConfigDocsRetry').click();
      await page.waitForFunction(() => document.querySelectorAll('#rawConfigDocs [data-path]').length > 0, null, { timeout: 8000 });
      assert.equal(await page.locator('#rawConfigDocsRetry').isVisible(), false, '重试成功后重试入口应收起');
      assert.ok((await page.locator('#rawConfigDocsStatus').textContent()).includes('匹配'), '重试成功后应显示匹配数');
      assert.equal(await page.locator('#rawConfigText').inputValue(), draftBefore, '重试不得覆盖草稿');
      assert.equal(fixture.state.readCounts['/api/config/raw'], rawGetsBefore, '重试不得重新读取配置');
      assert.equal(fixture.state.readCounts['/api/config/docs'], docsGetsBefore + 1, '重试应重新请求说明接口');
    } finally {
      delete fixture.state.failures['/api/config/docs'];
    }
  });

  if (!original) await test('手机 390px：外号按条堆叠，名字/外号/备注与保存都可见可编辑', async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await navigate('member-aliases');
    await page.waitForFunction(() => document.querySelectorAll('#maBody tr[data-idx]').length > 0);
    const row = page.locator('#maBody tr[data-idx]').first();
    assert.equal(await row.evaluate((el) => getComputedStyle(el).display), 'block', '窄屏应逐条堆叠');
    assert.equal(await row.locator('input[data-f]').count(), 3, '同一条只有一套可编辑输入');
    for (const name of ['name', 'alias', 'note']) {
      assert.ok(await row.locator('input[data-f="' + name + '"]').isVisible(), name + ' 输入应可见');
    }
    assert.ok(await row.locator('[data-act="save"]').isVisible(), '保存按钮应可见');
    assert.equal(await row.locator('td[data-label="外号"]').count(), 1, '外号单元格应带手机端标签');
    await page.setViewportSize({ width: 1440, height: 1000 });
    await navigate('overview');
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#maBody tr[data-idx]')).display === 'table-row', null, { timeout: 8000 });
  });

  if (!original) await test('运行自检：按真实报告展示逐项状态、原因、建议与未启用项，失败保留上次结果', async () => {
    await navigate('operations');
    await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === '/api/selfcheck'),
      page.locator('#selfcheckRun').click(),
    ]);
    await page.waitForFunction(() => document.querySelectorAll('#selfcheckList .check-row').length === 4);
    const text = await page.locator('#selfcheckList').textContent();
    assert.match(text, /语音克隆端口/);
    assert.match(text, /原因：/);
    assert.match(text, /建议：/);
    assert.match(text, /未启用/, 'standby 项应显示为未启用');
    assert.match(await page.locator('#selfcheckSummary').textContent(), /检查时间/);
    const sources = await page.locator('#imageSourceHealth').textContent();
    assert.match(sources, /X 公开帖子索引.*限流.*冷却 23 秒/);
    assert.match(sources, /命中 3\/5.*跳过 2.*1\.52 秒/);
    const draws = await page.locator('#drawHealth').textContent();
    assert.match(draws, /本地 ComfyUI.*成功 3\/4.*75%.*平均 70\.0 秒.*P95 112\.0 秒.*待复核 1.*低饱和 1/);
    assert.match(draws, /云端.*暂无记录/);
    fixture.state.failures['/api/selfcheck'] = 503;
    await page.locator('#selfcheckRun').click();
    await page.waitForFunction(() => /本次自检失败/.test(document.getElementById('selfcheckMsg').textContent), null, { timeout: 10000 });
    assert.equal(await page.locator('#selfcheckList .check-row').count(), 4, '失败时保留上次结果');
    delete fixture.state.failures['/api/selfcheck'];
  });

  if (!original) await test('最近媒体投递：四类媒体、筛选、未确认先核对，不泄漏 URL 与指纹', async () => {
    await navigate('operations');
    // 进入运维页本身就会拉一次新接口；刷新按钮再点一次，不依赖「点击必发请求」的时序。
    await page.waitForFunction(() => document.querySelectorAll('#videoDeliveriesList tbody tr').length === 7);
    await page.locator('#videoDeliveriesRefresh').click();
    await page.waitForFunction(() => document.querySelectorAll('#videoDeliveriesList tbody tr').length === 7);
    const text = await page.locator('#videoDeliveriesList').textContent();
    for (const label of ['已发送', '去重命中', '未确认', '明确失败', '已排队', '图片', '图集', 'GIF', '视频']) {
      assert.ok(text.includes(label), label + ' 应显示');
    }
    assert.ok(text.includes('先核对'), '未确认记录应提示先核对');
    assert.match(text, /group:123456789/);
    assert.match(text, /B站/);
    assert.equal(/https?:\/\//.test(text), false, '面板不得出现来源 URL');
    assert.equal(/[0-9a-f]{32,}/.test(text), false, '面板不得出现指纹');
    assert.match(await page.locator('#videoDeliveriesSummary').textContent(), /事件保留 120 分钟/);
    await page.selectOption('#mediaFilterType', 'gif');
    await page.waitForFunction(() => document.querySelectorAll('#videoDeliveriesList tbody tr').length === 1);
    assert.match(await page.locator('#videoDeliveriesList').textContent(), /GIF/);
    await page.selectOption('#mediaFilterType', '');
    await page.selectOption('#mediaFilterStatus', 'unconfirmed');
    await page.waitForFunction(() => document.querySelectorAll('#videoDeliveriesList tbody tr').length === 1);
    assert.match(await page.locator('#videoDeliveriesSummary').textContent(), /筛出 1 \/ 7/);
    await page.selectOption('#mediaFilterStatus', '');
    await page.waitForFunction(() => document.querySelectorAll('#videoDeliveriesList tbody tr').length === 7);
  });

  if (!original) await test('最近媒体投递：快捷芯片、会话点击筛选与清空', async () => {
    await navigate('operations');
    await page.waitForFunction(() => document.querySelectorAll('#videoDeliveriesList tbody tr').length === 7);
    const gifChip = page.locator('#videoDeliveriesQuick button[data-delivery-type="gif"]');
    assert.equal(await gifChip.getAttribute('aria-pressed'), 'false');
    await gifChip.click();
    await page.waitForFunction(() => document.querySelectorAll('#videoDeliveriesList tbody tr').length === 1);
    assert.equal(await page.locator('#mediaFilterType').inputValue(), 'gif');
    assert.equal(await page.locator('#videoDeliveriesQuick button[data-delivery-type="gif"]').getAttribute('aria-pressed'), 'true');
    await page.locator('#videoDeliveriesReset').click();
    await page.waitForFunction(() => document.querySelectorAll('#videoDeliveriesList tbody tr').length === 7);
    await page.locator('#videoDeliveriesList [data-filter-scope="group:123456789"]').first().click();
    await page.waitForFunction(() => document.querySelectorAll('#videoDeliveriesList tbody tr').length === 4);
    assert.equal(await page.locator('#mediaFilterScope').inputValue(), 'group:123456789');
    assert.match(await page.locator('#videoDeliveriesSummary').textContent(), /筛出 4 \/ 7/);
    await page.locator('#videoDeliveriesReset').click();
    await page.waitForFunction(() => document.querySelectorAll('#videoDeliveriesList tbody tr').length === 7);
    assert.equal(await page.locator('#mediaFilterScope').inputValue(), '');
  });

  if (!original) await test('慢响应但成功：4 秒的 /api/status 不被 3 秒轮询判成永久过期', async () => {
    await navigate('overview');
    await page.waitForFunction(() => /状态同步于/.test(document.getElementById('lastUpdated').textContent));
    const before = await page.locator('#lastUpdated').textContent();
    const previousRole = fixture.state.role;
    fixture.state.delays['/api/status'] = 4000;
    fixture.state.role = '慢响应角色';
    try {
      await page.waitForFunction(() => /慢响应角色/.test(document.getElementById('roleText').textContent), null, { timeout: 25000 });
      assert.notEqual(await page.locator('#lastUpdated').textContent(), before, '慢响应成功后总览时间必须随之更新');
      assert.match(await page.locator('#statusText').textContent(), /DSH 已连接/);
    } finally {
      delete fixture.state.delays['/api/status'];
      fixture.state.role = previousRole;
    }
    await page.waitForFunction((role) => document.getElementById('roleText').textContent === role, previousRole || '无', { timeout: 20000 });
  });

  if (!original) await test('慢响应的会话：计数与列表共用同一次结果，旧返回不覆盖新数据', async () => {
    await navigate('sessions');
    await page.waitForFunction(() => document.querySelectorAll('#sessionList [data-reset-key]').length > 0);
    fixture.state.delays['/api/sessions'] = 4000;
    fixture.state.sessions = fixture.state.sessions.map((row, index) => (index === 0 ? { ...row, role: '慢会话角色' } : row));
    await page.waitForFunction(() => /慢会话角色/.test(document.getElementById('sessionList').textContent), null, { timeout: 25000 });
    assert.equal(Number(await page.locator('#metricSessions').textContent()), fixture.state.sessions.length, '计数与列表必须来自同一份数据');
    assert.equal(await page.locator('#sessionListState').isHidden(), true, '慢但成功时不应显示过期标记');
    delete fixture.state.delays['/api/sessions'];
  });

  if (!original) await test('脱敏边界：真实值替换后重新遮盖仍保留新值，占位符任何模式都不落盘', async () => {
    const originalRaw = JSON.parse(JSON.stringify(fixture.state.rawConfig));
    fixture.state.rawConfig.apiTokens = ['token-a-1111', 'token-b-2222'];
    await navigate('raw-config');
    await page.reload();
    await page.waitForFunction(() => document.getElementById('rawConfigText').value.length > 10);
    assert.equal(await page.locator('#rawConfigMask').isChecked(), true, '默认脱敏');

    // 1) 数组里多个敏感项：删掉一项后无法确定映射，必须拦下且不发保存请求
    const masked = JSON.parse(await page.locator('#rawConfigText').inputValue());
    assert.equal(masked.apiTokens.length, 2);
    assert.ok(masked.apiTokens.every((value) => value === '（已脱敏）'), '令牌数组应整体遮盖');
    const ambiguous = { ...masked, apiTokens: [masked.apiTokens[0]] };
    await page.locator('#rawConfigText').fill(JSON.stringify(ambiguous, null, 2));
    const postsBefore = fixture.requests.filter((r) => r.path === '/api/config/raw' && r.method === 'POST').length;
    await page.locator('#rawConfigSave').click();
    await page.waitForFunction(() => /无法确定哪一项对应哪一项/.test(document.getElementById('rawConfigStatus').textContent), null, { timeout: 8000 });
    assert.equal(fixture.requests.filter((r) => r.path === '/api/config/raw' && r.method === 'POST').length, postsBefore, '无法确定映射时不得发保存请求');

    // 2) 无效 JSON 勾回脱敏：复原勾选并明确仍未隐藏，绝不能把原文标成已遮盖
    await page.locator('#rawConfigMask').click();
    await page.waitForFunction(() => document.getElementById('rawConfigMask').checked === false);
    const visibleToken = fixture.state.rawConfig.consoleToken;
    assert.ok((await page.locator('#rawConfigText').inputValue()).includes(visibleToken), '解锁后应能看到真实令牌');
    const broken = '{ "consoleToken": "token-a-1111", ';
    await page.locator('#rawConfigText').fill(broken);
    await page.locator('#rawConfigMask').click();
    await page.waitForFunction(() => document.getElementById('rawConfigMask').checked === false);
    assert.equal(await page.locator('#rawConfigText').inputValue(), broken, '无效 JSON 时不得把原文替换成「已遮盖」的假象');
    assert.match(await page.locator('#rawConfigStatus').textContent(), /仍未隐藏/);

    // 3) 解锁换令牌 → 重新遮盖 → 改普通字段 → 保存必须沿用新令牌
    await page.reload();
    await page.waitForFunction(() => document.getElementById('rawConfigText').value.length > 10);
    await page.locator('#rawConfigMask').click();
    await page.waitForFunction(() => document.getElementById('rawConfigMask').checked === false);
    const realToken = fixture.state.rawConfig.consoleToken;
    const unmasked = JSON.parse(await page.locator('#rawConfigText').inputValue());
    assert.equal(unmasked.consoleToken, realToken, '解锁后应看到真实令牌');
    const newToken = 'demo-replaced-token-20261206';
    unmasked.consoleToken = newToken;
    await page.locator('#rawConfigText').fill(JSON.stringify(unmasked, null, 2));
    await page.locator('#rawConfigMask').click();
    await page.waitForFunction(() => document.getElementById('rawConfigMask').checked === true);
    const remasked = await page.locator('#rawConfigText').inputValue();
    assert.equal(remasked.includes(newToken), false, '重新遮盖后不得回显新令牌');
    const draft = JSON.parse(remasked);
    draft.socialV2 = { ...(draft.socialV2 || {}), afterMaskProbe: 'kept' };
    await page.locator('#rawConfigText').fill(JSON.stringify(draft, null, 2));
    await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === '/api/config/raw' && r.request().method() === 'POST'),
      page.locator('#rawConfigSave').click(),
    ]);
    assert.equal(fixture.state.rawConfig.consoleToken, newToken, '重新遮盖后保存必须沿用刚替换的新令牌');
    assert.equal(fixture.state.rawConfig.socialV2.afterMaskProbe, 'kept');
    assert.equal(JSON.stringify(fixture.state.rawConfig).includes('（已脱敏）'), false, '占位符绝不能落盘');
    fixture.state.rawConfig = originalRaw;
  });

  if (artifacts) {
    await mkdir(resolve(artifacts), { recursive: true });
    await page.setViewportSize({ width: 1440, height: 1000 });
    for (const view of original ? ['overview'] : ['overview', 'persona', 'social-v2', 'emotion', 'slang', 'access']) {
      await navigate(view);
      await page.screenshot({ path: resolve(artifacts, `${original ? 'original' : 'desktop'}-${view}.png`), fullPage: true, animations: 'disabled' });
    }
    if (!original) {
      await page.locator('#themeToggle').click();
      for (const view of ['overview', 'social-v2']) {
        await navigate(view);
        await page.screenshot({ path: resolve(artifacts, `dark-${view}.png`), fullPage: true, animations: 'disabled' });
      }
      await page.setViewportSize({ width: 390, height: 844 });
      await navigate('overview');
      await page.screenshot({ path: resolve(artifacts, 'dark-mobile-overview.png'), fullPage: true, animations: 'disabled' });
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.locator('#themeToggle').click();
    }
  }
  if (!original) await test('直接打开外号、LoRA 和用量页面时各加载一次', async () => {
    const direct = await context.newPage();
    direct.setDefaultTimeout(8000);
    direct.on('pageerror', error => errors.push(error.message));
    const paths = [];
    direct.on('request', req => paths.push(new URL(req.url()).pathname));
    try {
      await direct.goto(fixture.url + '/#member-aliases');
      await direct.locator('#maBody tr[data-idx]').first().waitFor();
      await direct.goto('about:blank');
      await direct.goto(fixture.url + '/#lora-roles');
      await direct.locator('#loraRolesCards [data-lora-file]').first().waitFor();
      await direct.goto('about:blank');
      await direct.goto(fixture.url + '/#usage');
      await direct.locator('#usageMsg.ok').waitFor();
      for (const path of ['/api/socialV2/alias', '/api/loras/list', '/api/tokens/summary', '/api/tokens/series', '/api/tokens/recent']) {
        assert.equal(paths.filter(p => p === path).length, 1, path);
      }
    } finally {
      await direct.close();
    }
  });
  if (!original) await test('搜索发图时改用图片筛选，自动刷新只在第 5 秒触发', async () => {
    const isolated = await fixtureContext();
    try {
      const probe = await isolated.newPage();
      probe.setDefaultTimeout(8000);
      probe.on('pageerror', error => errors.push(error.message));
      const start = new Date('2026-01-01T00:00:00Z');
      await probe.clock.install({ time: start });
      await probe.clock.pauseAt(new Date(start.getTime() + 60000));
      const queries = [];
      probe.on('request', req => {
        const url = new URL(req.url());
        if (url.pathname === '/api/operations/media-deliveries') queries.push(url.search);
      });
      await probe.goto(fixture.url + '/#operations');
      await probe.locator('#videoDeliveriesMsg.ok').waitFor();
      await probe.selectOption('#mediaFilterType', 'gif');
      await probe.clock.runFor(1);
      await probe.locator('#videoDeliveriesList tbody tr').filter({ hasText: 'GIF' }).first().waitFor();
      await probe.fill('#consoleSearch', '发图');
      await probe.locator('#searchResults button').filter({ hasText: '图片发送记录' }).click();
      await probe.locator('#videoDeliveriesList .media-type').filter({ hasText: '图片' }).nth(1).waitFor();
      assert.deepEqual(queries, ['', '?mediaType=gif', '?mediaType=image']);

      const imageUrl = fixture.url + '/api/operations/media-deliveries?mediaType=image';
      await Promise.all([probe.waitForResponse(imageUrl), probe.check('#videoDeliveriesAuto')]);
      await probe.waitForLoadState('networkidle');
      const count = queries.length;
      await Promise.all([probe.waitForResponse(fixture.url + '/api/status'), probe.clock.runFor(3000)]);
      assert.equal(queries.length, count, '第 3 秒只应刷新总览');
      await Promise.all([probe.waitForResponse(imageUrl), probe.clock.runFor(2000)]);
      assert.equal(queries.length, count + 1);
    } finally {
      await isolated.close();
    }
  });
  if (!original) await test('待处理快捷操作带入会话标识，黑话滑块同步更新说明', async () => {
    await navigate('sessions');
    const pending = page.locator('#pendingList [data-goto-session]').first();
    await pending.waitFor();
    const key = await pending.getAttribute('data-goto-session');
    assert.ok(key);
    await pending.click();
    assert.equal(await page.locator('#sessionSearch').inputValue(), key);
    await page.locator('#pendingList [data-view-delivery]').first().click();
    assert.equal(new URL(page.url()).hash, '#operations');
    assert.equal(await page.locator('#mediaFilterScope').inputValue(), key);
    const slider = await reveal('#v2SlangLevel');
    await slider.press('Home');
    assert.match(await page.locator('#v2SlangLevelVal').innerText(), /^0 \/ 100/);
    await slider.press('End');
    assert.match(await page.locator('#v2SlangLevelVal').innerText(), /^100 \/ 100/);
  });
  await test('No JavaScript errors, unknown API routes or external requests', async () => {
    assert.deepEqual(errors, []);
    // 故意注入 503 时 Chrome 会打 Failed to load resource；只放行这些已知路径。
    const unexpectedResources = resourceErrors.filter((entry) => !expectedFailurePaths.has(entry.path));
    assert.deepEqual(unexpectedResources, [], '出现了非模拟故障期间的资源错误：' + JSON.stringify(unexpectedResources));
    assert.deepEqual(fixture.unknownRequests, []);
    assert.deepEqual(blockedRequests, []);
  });
} finally {
  if (browser) await browser.close();
  await fixture.close();
  if (artifacts) {
    await mkdir(resolve(artifacts), { recursive: true });
    await writeFile(resolve(artifacts, 'test-results.json'), JSON.stringify({ original, results, requests: fixture.requests, errors, blockedRequests }, null, 2) + '\n');
  }
}
const failed = results.filter(x => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed; ${fixture.requests.length} isolated mock writes.`);
if (failed.length) process.exitCode = 1;
