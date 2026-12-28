#!/usr/bin/env node
/**
 * 离线运维回归（2026-12-08）：控制台「媒体投递 / 全部设置版本 / 会话与待处理 / 重启就绪」。
 *
 * 只做三件事，全部离线：
 *   1. 直接驱动 src/video-delivery.js 的 tracker，验证媒体事件、筛选、脱敏与有界窗口；
 *   2. 启动 scripts/console-ui-fixture.mjs 的随机端口内存夹具，按 HTTP 契约逐项断言；
 *   3. 读 public/console.html 文本做静态契约检查，另校验 20 条写请求基线未被改写。
 *
 * 不启动桥接、不监听 3100、不加载生产配置、不发真实 QQ / DSH 消息。
 * 用法：node scripts/test-console-operations.mjs
 * 退出码：全部通过 0，任何失败 1。
 */
import { deepStrictEqual } from 'node:assert';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import fsSync from 'node:fs';
import crypto from 'node:crypto';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { createConsoleRouter } from '../src/console/router.js';
import { registerConfigRoutes } from '../src/console/config.js';
import { registerOperationsRoutes } from '../src/console/operations.js';
import { startConsoleFixture } from './console-ui-fixture.mjs';
import { createVideoDeliveryTracker } from '../src/video-delivery.js';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..');

let passed = 0;
const failures = [];

function assert(ok, message) {
  if (!ok) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(message + '：expected ' + JSON.stringify(expected) + '，got ' + JSON.stringify(actual));
  }
}

function assertDeepEqual(actual, expected, message) {
  assertEqual(JSON.stringify(actual), JSON.stringify(expected), message);
}

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('PASS ' + name);
  } catch (error) {
    failures.push({ name, message: error?.message || String(error) });
    console.log('FAIL ' + name + ' :: ' + (error?.message || String(error)));
  }
}

async function checkAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('PASS ' + name);
  } catch (error) {
    failures.push({ name, message: error?.message || String(error) });
    console.log('FAIL ' + name + ' :: ' + (error?.message || String(error)));
  }
}

// ── 1. tracker：媒体事件 ────────────────────────────────────────────────────
function makeTracker() {
  let at = 1_780_000_000_000;
  return {
    tracker: createVideoDeliveryTracker({ now: () => at, log: () => {} }),
    tick(ms = 1) { at += ms; },
  };
}

const MEDIA_TYPES = ['image', 'gallery', 'video', 'gif'];

function mediaTypeOf(event) {
  return event?.mediaType;
}

check('tracker：recordMedia 不传 mediaType 时事件默认 video', () => {
  const { tracker } = makeTracker();
  tracker.recordMedia({ scope: 'group:123456789', ids: ['bili:BV1abcdefg'], status: 'sent' });
  const snapshot = tracker.snapshot({ limit: 60, includeMediaType: true });
  assertEqual(snapshot.events.length, 1, '应只写一条事件');
  assertEqual(mediaTypeOf(snapshot.events[0]), 'video', '默认媒体类型');
});

check('tracker：claim 记账的事件同样按 video 处理', () => {
  const { tracker } = makeTracker();
  tracker.claim('group:123456789', ['bili:BV1abcdefg'], 'sending');
  const [event] = tracker.snapshot({ limit: 60, includeMediaType: true }).events;
  assert(event, 'claim 应产生事件');
  assertEqual(event.mediaType, 'video', 'claim 事件应为 video');
});

check('tracker：四类媒体都能记账并各自可筛', () => {
  const { tracker, tick } = makeTracker();
  tracker.recordMedia({ scope: 'group:123456789', ids: ['bili:BV1abcdefg'], status: 'sent', mediaType: 'video' });
  tick();
  tracker.recordMedia({ scope: 'group:123456789', ids: ['file:photo-1'], status: 'sent', mediaType: 'image' });
  tick();
  tracker.recordMedia({ scope: 'group:123456789', ids: ['x:123:1'], status: 'unconfirmed', mediaType: 'gallery' });
  tick();
  tracker.recordMedia({ scope: 'group:123456789', ids: ['file:gif-1'], status: 'sent', mediaType: 'gif' });
  const seen = tracker.snapshot({ limit: 60, includeMediaType: true }).events.map(mediaTypeOf).sort();
  assertDeepEqual(seen, ['gallery', 'gif', 'image', 'video'], '四类媒体应齐全');
  for (const type of MEDIA_TYPES) {
    const only = tracker.snapshot({ limit: 60, mediaType: type, includeMediaType: true }).events;
    assert(only.length >= 1, type + ' 筛选应至少一条');
    assert(only.every((row) => row.mediaType === type), type + ' 筛选不得混入其它类型');
  }
});

check('tracker：默认 snapshot 保持旧字段集合，includeMediaType 才带出媒体类型', () => {
  const { tracker } = makeTracker();
  tracker.recordMedia({ scope: 'group:123456789', ids: ['file:a'], status: 'sent', mediaType: 'image' });
  const legacy = tracker.snapshot();
  assertEqual(legacy.events.length, 1, '应有一条事件');
  // 与历史回归 test-delivery-regressions.mjs 的严格断言保持一致。
  assertDeepEqual(Object.keys(legacy.events[0]).sort(), ['at', 'note', 'scope', 'source', 'status'], '默认事件字段必须收敛在旧白名单');
  assertEqual(JSON.stringify(legacy).includes('mediaType'), false, '默认快照不得出现 mediaType');
  const filtered = tracker.snapshot({ mediaType: 'image' });
  assertEqual(filtered.events.length, 1, '筛选仍按内部 mediaType 生效');
  assertEqual(Object.hasOwn(filtered.events[0], 'mediaType'), false, '筛选不放宽默认字段');
  const explicit = tracker.snapshot({ includeMediaType: true });
  assertEqual(explicit.events[0].mediaType, 'image', '显式开关才带出 mediaType');
  assertEqual(Object.hasOwn(legacy, 'mediaTypeCounts'), false, '默认快照不带媒体类型计数');
  assertDeepEqual(explicit.mediaTypeCounts, { image: 1 }, '显式开关才带出整窗媒体类型计数');
});

check('tracker：旧视频路由口径（mediaTypes=video/gif，counts 同步过滤）', () => {
  const { tracker } = makeTracker();
  tracker.recordMedia({ scope: 'group:123456789', status: 'sent', mediaType: 'image' });
  tracker.recordMedia({ scope: 'group:123456789', status: 'sent', mediaType: 'gallery' });
  tracker.recordMedia({ scope: 'group:123456789', status: 'sent', mediaType: 'video' });
  tracker.recordMedia({ scope: 'group:123456789', status: 'unconfirmed', mediaType: 'gif' });
  const snapshot = tracker.snapshot({ limit: 60, mediaTypes: ['video', 'gif'], countsFiltered: true, includeMediaType: true });
  assertDeepEqual(snapshot.events.map((row) => row.mediaType).sort(), ['gif', 'video'], '旧口径只回 video/gif');
  assertDeepEqual(snapshot.counts, { sent: 1, unconfirmed: 1 }, 'counts 也只统计视频口径');
  const all = tracker.snapshot({ limit: 60 });
  assertEqual(all.events.length, 4, '新接口默认仍返回全部媒体');
});

check('tracker：非法状态/媒体类型被忽略，不写事件', () => {
  const { tracker } = makeTracker();
  tracker.recordMedia({ scope: 'group:123456789', ids: ['file:a'], status: 'bogus', mediaType: 'video' });
  tracker.recordMedia({ scope: 'group:123456789', ids: ['file:b'], status: 'sent', mediaType: 'exe' });
  assertEqual(tracker.snapshot({ limit: 60 }).events.length, 0, '非法值不得产生事件');
});

check('tracker：status / scope 筛选生效，非法筛选值忽略', () => {
  const { tracker, tick } = makeTracker();
  tracker.recordMedia({ scope: 'group:123456789', ids: ['bili:BV1'], status: 'failed', mediaType: 'video' });
  tick();
  tracker.recordMedia({ scope: 'private:100001', ids: ['file:a'], status: 'sent', mediaType: 'image' });
  tick();
  tracker.recordMedia({ scope: 'group:123456789', ids: ['x:9:1'], status: 'failed', mediaType: 'gallery' });
  const failed = tracker.snapshot({ limit: 60, status: 'failed' }).events;
  assertEqual(failed.length, 2, 'failed 事件应两条');
  assert(failed.every((row) => row.status === 'failed'), 'status 筛选必须精确');
  const scoped = tracker.snapshot({ limit: 60, scope: 'private:100001' }).events;
  assertEqual(scoped.length, 1, 'scope 筛选应一条');
  assertEqual(tracker.snapshot({ limit: 60, mediaType: 'exe' }).events.length, 3, '非法媒体类型应忽略');
  assertEqual(tracker.snapshot({ limit: 60, status: 'nope' }).events.length, 3, '非法状态应忽略');
  assertEqual(tracker.snapshot({ limit: 60, scope: '随便' }).events.length, 3, '非法会话应忽略');
  const counts = tracker.snapshot({ limit: 60, mediaType: 'image' }).counts;
  assertEqual(counts.failed, 2, 'counts 应为整窗计数');
});

check('tracker：事件脱敏——不出现 URL/路径/令牌/指纹', () => {
  const { tracker } = makeTracker();
  tracker.recordMedia({
    scope: 'group:123456789',
    ids: ['x:1234567890123:1', 'file:C:/secret/photo.png'],
    status: 'failed',
    mediaType: 'image',
    note: 'https://evil.example.com/a?token=abc123',
  });
  tracker.recordMedia({ scope: 'group:not-a-scope', ids: ['url:https://evil.example.com/v'], status: 'sent' });
  const json = JSON.stringify(tracker.snapshot({ limit: 60 }));
  assert(!/https?:\/\//.test(json), '不得出现 URL');
  assert(!/evil\.example/.test(json), '不得出现来源域名');
  assert(!/secret/.test(json), '不得出现文件路径');
  assert(!json.includes('abc123'), '不得出现查询串/令牌');
  assert(!/[0-9a-f]{32,}/.test(json), '不得出现指纹');
  assert(!json.includes('x:1234567890123:1'), '不得出现资源指纹 id');
  const events = tracker.snapshot({ limit: 60 }).events;
  assert(events.some((row) => row.scope === '其他会话'), '非法会话应脱敏成「其他会话」');
});

check('tracker：失败固定文案「发送失败（未重发）」原样保留', () => {
  const { tracker } = makeTracker();
  tracker.recordMedia({ scope: 'group:123456789', ids: ['file:a'], status: 'failed', mediaType: 'image', note: '发送失败（未重发）' });
  const [event] = tracker.snapshot({ limit: 60 }).events;
  assertEqual(event.note, '发送失败（未重发）', '固定文案不得被收口成「历史记录」');
});

check('tracker：事件有界（240 条上限 + limit 截断）', () => {
  const { tracker } = makeTracker();
  for (let i = 0; i < 300; i += 1) {
    tracker.recordMedia({ scope: 'group:123456789', ids: ['file:' + i], status: 'sent', mediaType: 'image' });
  }
  const snapshot = tracker.snapshot({ limit: 240 });
  assertEqual(snapshot.maxEvents, 240, 'maxEvents 契约');
  assertEqual(snapshot.events.length, 240, '事件窗口应为 240 条');
  assertEqual(snapshot.retentionMs, 2 * 60 * 60 * 1000, '保留窗口 2 小时');
  assertEqual(tracker.snapshot({ limit: 5 }).events.length, 5, 'limit 应截断');
});

await checkAsync('tracker：磁盘上的旧事件（无 mediaType）按 video 读出', async () => {
  const file = join(tmpdir(), 'dsh-console-ops-' + process.pid + '.json');
  await writeFile(file, JSON.stringify({
    records: [],
    sources: [],
    events: [{ at: 1_780_000_000_000, status: 'sent', scope: 'group:123456789', source: 'B站', note: '' }],
  }), 'utf8');
  try {
    const tracker = createVideoDeliveryTracker({ file, now: () => 1_780_000_100_000, log: () => {} });
    const [event] = tracker.snapshot({ limit: 60, includeMediaType: true }).events;
    assert(event, '旧文件的事件应被读入');
    assertEqual(event.mediaType, 'video', '旧事件按 video 处理');
  } finally {
    await unlink(file).catch(() => {});
  }
});

// ── 2. fixture HTTP 契约 ────────────────────────────────────────────────────
const fixture = await startConsoleFixture({ port: 0 });

async function request(path, init) {
  const res = await fetch(fixture.url + path, init);
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  return { status: res.status, body };
}

const getJson = (path) => request(path);
const postJson = (path, body) => request(path, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

await checkAsync('fixture：media-deliveries 返回四类媒体与关键状态', async () => {
  const { status, body } = await getJson('/api/operations/media-deliveries');
  assertEqual(status, 200, 'HTTP 状态');
  assertEqual(body.ok, true, 'ok');
  assertEqual(body.retentionMs, 7_200_000, '事件保留窗口');
  assertEqual(body.maxEvents, 240, '事件上限');
  assert(Array.isArray(body.events) && body.events.length >= 6, '事件条数应覆盖各类');
  const types = new Set(body.events.map((row) => row.mediaType || 'video'));
  for (const type of MEDIA_TYPES) assert(types.has(type), '缺少媒体类型 ' + type);
  for (const wanted of ['unconfirmed', 'failed', 'deduped']) {
    assert(body.events.some((row) => row.status === wanted), '缺少状态 ' + wanted);
  }
  const legacy = body.events.filter((row) => !('mediaType' in row));
  assertEqual(legacy.length, 1, '应保留一条无 mediaType 的旧事件');
  const countTotal = Object.values(body.counts).reduce((sum, n) => sum + n, 0);
  assertEqual(countTotal, body.events.length, 'counts 总和应等于全量事件');
  assertDeepEqual(body.mediaTypeCounts, { gif: 1, image: 2, gallery: 2, video: 2 }, 'mediaTypeCounts 覆盖四类媒体');
});

await checkAsync('fixture：media-deliveries 支持 mediaType/status/scope 筛选', async () => {
  const gif = await getJson('/api/operations/media-deliveries?mediaType=gif');
  assertEqual(gif.body.events.length, 1, 'gif 一条');
  assert(gif.body.events.every((row) => row.mediaType === 'gif'), 'gif 筛选精确');
  const failed = await getJson('/api/operations/media-deliveries?status=failed');
  assertEqual(failed.body.events.length, 2, 'failed 两条');
  const scoped = await getJson('/api/operations/media-deliveries?scope=' + encodeURIComponent('private:100001'));
  assertEqual(scoped.body.events.length, 1, '私聊一条');
  const video = await getJson('/api/operations/media-deliveries?mediaType=video');
  assert(video.body.events.length >= 2, '视频应包含旧事件');
  assert(video.body.events.some((row) => !('mediaType' in row)), '旧事件按视频计入');
  const invalid = await getJson('/api/operations/media-deliveries?mediaType=exe');
  const all = await getJson('/api/operations/media-deliveries');
  assertEqual(invalid.body.events.length, all.body.events.length, '非法筛选值应忽略');
});

await checkAsync('fixture：旧 video-deliveries 路由保持可用', async () => {
  const { status, body } = await getJson('/api/operations/video-deliveries');
  assertEqual(status, 200, 'HTTP 状态');
  assertEqual(body.ok, true, 'ok');
  assertEqual(body.events.length, 5, '旧 mock 的事件条数不变');
  for (const field of ['at', 'retentionMs', 'maxEvents', 'counts', 'events']) {
    assert(field in body, '旧接口缺少字段 ' + field);
  }
  // 旧 mock 的每个事件保持改造前的字段集合，不出现 mediaType。
  for (const event of body.events) {
    assertDeepEqual(Object.keys(event).sort(), ['at', 'note', 'scope', 'source', 'status'], '旧路由事件字段必须保持不变');
  }
  const fresh = await getJson('/api/operations/media-deliveries');
  let legacyEvents = 0;
  for (const event of fresh.body.events) {
    for (const field of ['at', 'note', 'scope', 'source', 'status']) {
      assert(field in event, '新路由事件缺字段 ' + field);
    }
    assert('mediaType' in event || ++legacyEvents <= 1, '最多只允许那条升级前的旧事件没有 mediaType');
  }
  assertEqual(legacyEvents, 1, '应恰好保留一条无 mediaType 的旧事件');
});

let configRevision = '';
await checkAsync('fixture：config/raw GET 带 revision，POST 带对就保存并换新版本', async () => {
  const got = await getJson('/api/config/raw');
  assertEqual(got.status, 200, 'GET 状态');
  assertEqual(typeof got.body.revision, 'string', 'GET 应返回 revision');
  assert(got.body.revision.length > 0, 'revision 不能为空');
  configRevision = got.body.revision;
  const next = JSON.parse(JSON.stringify(got.body.config));
  next.consolePort = 3198;
  const saved = await postJson('/api/config/raw', { config: next, revision: configRevision });
  assertEqual(saved.status, 200, 'POST 状态');
  assertEqual(saved.body.ok, true, 'POST ok');
  assertEqual(typeof saved.body.revision, 'string', 'POST 返回新 revision');
  assert(saved.body.revision !== configRevision, '版本号应更新');
  const after = await getJson('/api/config/raw');
  assertEqual(after.body.revision, saved.body.revision, 'GET 应读到新版本');
  assertEqual(after.body.config.consolePort, 3198, '配置应已保存');
  configRevision = saved.body.revision;
});

await checkAsync('fixture：config/raw POST 版本不匹配返回 409 且不改动', async () => {
  const before = await getJson('/api/config/raw');
  const stale = configRevision;
  const next = JSON.parse(JSON.stringify(before.body.config));
  next.consolePort = 3199;
  const res = await postJson('/api/config/raw', { config: next, revision: stale + '-stale' });
  assertEqual(res.status, 409, '冲突应返回 409');
  assertEqual(res.body.ok, false, '冲突 ok=false');
  assertEqual(res.body.code, 'config_conflict', '冲突 code');
  assertEqual(res.body.error, '配置已被其他改动更新，请重新读取后再保存', '冲突提示');
  assertEqual(res.body.revision, stale, '冲突应回当前 revision');
  assert(!JSON.stringify(res.body).includes('consoleToken'), '冲突响应不得回显配置内容');
  const after = await getJson('/api/config/raw');
  assertEqual(after.body.revision, stale, '冲突后版本不变');
  assertEqual(after.body.config.consolePort, before.body.config.consolePort, '冲突后配置不变');
});

await checkAsync('fixture：config/raw POST 不带 revision 仍按旧行为成功', async () => {
  const before = await getJson('/api/config/raw');
  const next = JSON.parse(JSON.stringify(before.body.config));
  next.consolePort = 3100;
  const res = await postJson('/api/config/raw', { config: next });
  assertEqual(res.status, 200, '旧调用应成功');
  assertEqual(res.body.ok, true, 'ok');
  assertEqual(typeof res.body.revision, 'string', '保存后应给出新 revision');
  const after = await getJson('/api/config/raw');
  assertEqual(after.body.config.consolePort, 3100, '配置应已保存');
  assert(after.body.revision !== before.body.revision, '版本号应更新');
  configRevision = after.body.revision;
});

await checkAsync('fixture：sessions 带 label/lastActivityAt/busy（含未知 null）', async () => {
  const { status, body } = await getJson('/api/sessions');
  assertEqual(status, 200, 'HTTP 状态');
  assert(Array.isArray(body.sessions) && body.sessions.length >= 3, '会话列表');
  for (const row of body.sessions) {
    assertEqual(typeof row.label, 'string', row.key + ' 的 label 应为字符串');
    assert(row.lastActivityAt === null || typeof row.lastActivityAt === 'number', row.key + ' 的 lastActivityAt 应为 number|null');
    assert(row.busy === null || typeof row.busy === 'boolean', row.key + ' 的 busy 应为 boolean|null');
  }
  assert(body.sessions.some((row) => row.busy === true), '应有一个忙碌');
  assert(body.sessions.some((row) => row.busy === false), '应有一个空闲');
  assert(body.sessions.some((row) => row.busy === null), '应有一个未知');
  assert(body.sessions.some((row) => row.label === ''), '应有一个取不到名称的会话');
});

await checkAsync('fixture：pending 带固定 createdAt', async () => {
  const { status, body } = await getJson('/api/pending');
  assertEqual(status, 200, 'HTTP 状态');
  assert(body.pending.length >= 1, '至少一条待处理');
  for (const row of body.pending) {
    assertEqual(typeof row.createdAt, 'number', 'createdAt 应为毫秒时间戳');
    assertEqual(row.createdAt, fixture.state.pendingCreatedAt, 'createdAt 应取固定夹具时间');
  }
});

await checkAsync('fixture：restart 返回 old，并换成新 boot', async () => {
  const before = await getJson('/api/status');
  assert(before.body.boot && typeof before.body.boot.pid === 'number', '/api/status 应带 boot.pid');
  const res = await postJson('/api/restart', {});
  assertEqual(res.status, 200, '重启 HTTP 状态');
  assertEqual(res.body.ok, true, '重启 ok');
  assert(res.body.old, '重启响应应带 old');
  assertEqual(res.body.old.pid, before.body.boot.pid, 'old.pid 应为重启前进程');
  assertEqual(res.body.old.startedAt, before.body.boot.startedAt, 'old.startedAt 应为重启前启动时刻');
  const after = await getJson('/api/status');
  assert(after.body.boot.pid !== before.body.boot.pid || after.body.boot.startedAt !== before.body.boot.startedAt, '重启后 boot 应变化');
});

// ── 3. public/console.html 静态契约 ────────────────────────────────────────
const html = await readFile(resolve(projectRoot, 'public/console.html'), 'utf8');

function indexOfOrFail(haystack, needle, message) {
  const index = haystack.indexOf(needle);
  assert(index >= 0, message + '：找不到 ' + needle);
  return index;
}

function detailsEnd(htmlText, startIndex) {
  const end = htmlText.indexOf('</details>', startIndex);
  return end === -1 ? htmlText.length : end;
}

check('静态：自检与最近媒体投递排在高级操作之前', () => {
  const selfcheck = indexOfOrFail(html, 'id="section-selfcheck"', '运行自检区块');
  const deliveries = indexOfOrFail(html, 'id="section-video-deliveries"', '媒体投递区块');
  const advanced = indexOfOrFail(html, 'id="operationsAdvanced"', '高级操作折叠区');
  assert(selfcheck < deliveries, '运行自检应排在媒体投递之前');
  assert(deliveries < advanced, '媒体投递应排在高级操作之前');
});

check('静态：重启/安全重启全部/清空工作区收进 operationsAdvanced', () => {
  const advanced = indexOfOrFail(html, 'id="operationsAdvanced"', '高级操作折叠区');
  const block = html.slice(advanced, detailsEnd(html, advanced));
  for (const id of ['restartBtn', 'restartAllBtn', 'clearWsBtn', 'restartMsg', 'restartAllMsg', 'clearWsMsg']) {
    assert(block.includes('id="' + id + '"'), '高级操作内缺少 ' + id);
  }
  assert(/<summary[^>]*>[^<]*高级操作/.test(block), '折叠区标题应为「高级操作」');
});

check('静态：媒体投递控件与保留的旧 ID', () => {
  assert(/id="mediaFilterScope"[^>]*type="search"/.test(html) || /type="search"[^>]*id="mediaFilterScope"/.test(html), 'mediaFilterScope 应为搜索框');
  assert(html.includes('id="mediaFilterType"'), '缺少 mediaFilterType');
  assert(html.includes('id="mediaFilterStatus"'), '缺少 mediaFilterStatus');
  for (const type of MEDIA_TYPES) assert(html.includes('value="' + type + '"'), '媒体类型选项缺少 ' + type);
  for (const wanted of ['unconfirmed', 'failed', 'sent', 'deduped']) {
    assert(html.includes('value="' + wanted + '"'), '状态选项缺少 ' + wanted);
  }
  for (const id of ['videoDeliveriesRefresh', 'videoDeliveriesAuto', 'videoDeliveriesMsg', 'videoDeliveriesSummary', 'videoDeliveriesList', 'videoDeliveriesQuick', 'videoDeliveriesStatusQuick', 'videoDeliveriesReset', 'videoDeliveriesLimit']) {
    assert(html.includes('id="' + id + '"'), '应保留 ' + id);
  }
  assert(html.includes('最近媒体投递'), '标题应为「最近媒体投递」');
});

check('静态：3100 控制台已移除一代仿真入口与旧接口调用', () => {
  for (const gone of ['data-view="social-v1"', 'section-social-v1', 'sTrigger', 'sStateKey', 'socialSave', '一代仿真']) {
    assert(!html.includes(gone), '不应再保留 ' + gone);
  }
  assert(html.includes('data-view="social-v2"'), '二代仿真入口应保留');
});

check('静态：读新接口 /api/operations/media-deliveries，不再用旧路由', () => {
  assert(html.includes('/api/operations/media-deliveries'), '应请求 media-deliveries');
  assert(!html.includes('/api/operations/video-deliveries'), '不应再请求旧 video-deliveries');
});

check('静态：搜索别名表含 发图/图片/图集/GIF/回执/重启', () => {
  assert(html.includes('别名'), '应有别名表');
  for (const word of ['发图', '图片', '图集', 'GIF', '回执', '重启']) {
    assert(html.includes(word), '别名表缺少 ' + word);
  }
});

check('静态：会话搜索、忙碌/空闲/未知与最近活动', () => {
  const search = indexOfOrFail(html, 'id="sessionSearch"', '会话搜索框');
  const tag = html.slice(search - 300, search + 300);
  assert(/type="search"/.test(tag), 'sessionSearch 应为搜索框');
  assert(/placeholder="[^"]*QQ/.test(tag), 'placeholder 应提示可按 QQ 搜索');
  for (const word of ['忙碌', '空闲', '未知']) assert(html.includes(word), '会话状态缺少 ' + word);
  assert(html.includes('lastActivityAt'), '应展示 lastActivityAt');
});

check('静态：待处理显示等待时长与定位按钮', () => {
  assert(html.includes('id="pendingList"'), '应保留 pendingList');
  assert(html.includes('等待'), '应显示等待时长');
  assert(html.includes('定位'), '应有「定位到对应会话」入口');
  assert(html.includes('查看投递'), '应有「查看投递」入口');
  assert(html.includes('createdAt'), '应使用 createdAt');
});

check('静态：restartHealth 三服务与 boot.pid/startedAt 比较', () => {
  assert(html.includes('id="restartHealth"'), '缺少 restartHealth 容器');
  for (const service of ['bridge', 'dsh', 'qq']) {
    assert(new RegExp('data-service="' + service + '"').test(html), 'restartHealth 缺少 ' + service + ' 项');
  }
  assert(/\bboot\??\.pid\b/.test(html), '应以 boot.pid 判定新进程');
  assert(/\bboot\??\.startedAt\b/.test(html), '应以 boot.startedAt 判定新进程');
  assert(html.includes('全部恢复'), '应提供「全部恢复」结论文案');
  // 历史静态套件按这三个锚点检查（probeBridgeUp / 401 / 桥接已恢复）。
  assert(html.includes('function probeBridgeUp('), '应保留 probeBridgeUp 探活函数名');
  assert(html.includes('res.status === 401'), '401 应单独识别');
  assert(html.includes('需重新验证'), '401 应显示「需重新验证」');
  assert(html.includes('桥接已恢复'), '完整就绪后才出现的「桥接已恢复」文案');
});

check('重启就绪：旧进程不算恢复；新进程但 DSH/QQ 未连不算；三项齐全才全恢复', () => {
  // 从页面源码里取出这三个纯函数：它们就是运行时真正用的判定，不在测试里另写一份。
  const sourceOf = (name) => {
    const start = html.indexOf('function ' + name + '(');
    assert(start >= 0, '缺少函数 ' + name);
    const open = html.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < html.length; i += 1) {
      if (html[i] === '{') depth += 1;
      else if (html[i] === '}') {
        depth -= 1;
        if (!depth) return html.slice(start, i + 1);
      }
    }
    throw new Error('函数未闭合：' + name);
  };
  const load = (name) => new Function('return (' + sourceOf(name) + ')')();
  const readBootSnapshot = load('readBootSnapshot');
  // sameBootSnapshot 内部调用 bootChanged：两者必须在同一作用域里求值。
  const { sameBootSnapshot, bootChanged } = new Function('return (function(){'
    + sourceOf('bootChanged') + '\n' + sourceOf('sameBootSnapshot')
    + '\nreturn { sameBootSnapshot, bootChanged }; })()')();
  const restartHealthOf = load('restartHealthOf');
  const oldBoot = { pid: 4821, startedAt: 1790000000000 };
  const oldStatus = { boot: oldBoot, dshReady: true, snowluma: { connected: true, accountOnline: true } };
  assertEqual(sameBootSnapshot(oldBoot, readBootSnapshot(oldStatus)), true, '旧进程仍返回 200 时不能算新进程');
  const newBoot = { pid: 4822, startedAt: oldBoot.startedAt + 60000 };
  assertEqual(sameBootSnapshot(oldBoot, readBootSnapshot({ boot: newBoot })), false, 'pid/startedAt 变化才算新进程');
  // 单边字段缺失不能当证据：只有「双方都有同一字段且不同」才判换进程。
  assertEqual(bootChanged({ pid: 4821, startedAt: null }, { pid: 4821, startedAt: 1790000000000 }), false, '单边缺 startedAt 不算换进程');
  assertEqual(bootChanged({ pid: null, startedAt: 1790000000000 }, { pid: 4822, startedAt: 1790000000000 }), false, '单边缺 pid 不算换进程');
  assertEqual(bootChanged(oldBoot, { pid: 4821, startedAt: oldBoot.startedAt + 1 }), true, '同字段不同值才算换进程');
  assertEqual(restartHealthOf({ boot: newBoot, dshReady: false }).all, false, '新进程但 DSH 未连不能全恢复');
  assertEqual(restartHealthOf({ boot: newBoot, dshReady: true, snowluma: { connected: true, accountOnline: false } }).all, false, 'QQ 账号离线不能全恢复');
  assertEqual(restartHealthOf({ boot: newBoot, dshReady: true, snowluma: { connected: true, accountOnline: true } }).all, true, '桥接/DSH/QQ 三项齐全才全恢复');
});

check('静态：全部设置保存带 revision 并处理 config_conflict', () => {
  const call = /\/api\/config\/raw["']\s*,\s*["']POST["']/.exec(html);
  assert(call, '应存在 /api/config/raw 的 POST 调用');
  const before = html.slice(Math.max(0, call.index - 1500), call.index);
  const after = html.slice(call.index, call.index + 800);
  assert(/(?:payload|body|data)\.revision\s*=/.test(before) || /revision\s*:/.test(before) || /revision\s*:/.test(after), 'POST 载荷应带 revision');
  assert(/revision/.test(after), '保存成功后应更新 revision');
  assert(html.includes('config_conflict'), '应识别 config_conflict');
  assert(html.includes('配置已被别处修改'), '状态栏应提示「配置已被别处修改」');
  assert(html.includes('id="rawConfigDiff"'), '应提供 rawConfigDiff 预览');
  assert(html.includes('id="rawConfigPreview"'), '保存前应能主动查看脱敏差异');
  assert(html.includes('保存前预览'), '预览入口应有明确的预保存文案');
});

// ── 原文定位：说明里的路径 → 原文里的键区间（2026-12-08）────────────────
// 只从 console.html 里取出页面真正在用的函数，不在测试里另写一份实现。
function pageFunctionSource(name) {
  const at = html.indexOf('function ' + name + '(');
  assert(at >= 0, 'console.html 缺少函数 ' + name);
  // async 函数要从 async 开始截，否则取出的源码里 await 落在非 async 作用域。
  const start = html.slice(Math.max(0, at - 6), at) === 'async ' ? at - 6 : at;
  const open = html.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < html.length; i += 1) {
    if (html[i] === '{') depth += 1;
    else if (html[i] === '}') {
      depth -= 1;
      if (!depth) return html.slice(start, i + 1);
    }
  }
  throw new Error('函数未闭合：' + name);
}

const LOCATOR_FUNCTIONS = ['rawConfigScanKeys', 'rawConfigFindKey', 'rawConfigPathLabel', 'rawConfigValueAt', 'rawConfigSegmentOptions', 'rawConfigExpandDocPath'];
const locator = new Function('return (function(){' + LOCATOR_FUNCTIONS.map(pageFunctionSource).join('\n') + '\nreturn { ' + LOCATOR_FUNCTIONS.join(', ') + ' }; })()')();

check('原文定位：allow/deny 同名键按完整路径区分，不再取末段 indexOf', () => {
  const text = JSON.stringify({ allow: { private: ['100001'], groups: ['1'] }, deny: { private: ['100002'], groups: ['2'] }, note: 'deny.private 是说明文字' }, null, 2);
  const allow = locator.rawConfigFindKey(text, ['allow', 'private']);
  const deny = locator.rawConfigFindKey(text, ['deny', 'private']);
  assertEqual(allow.status, 'ok', 'allow.private 应唯一');
  assertEqual(deny.status, 'ok', 'deny.private 应唯一');
  assertEqual(text.slice(deny.matches[0].start, deny.matches[0].end), '"private"', '选区应是完整的键 token');
  const firstPrivate = text.indexOf('"private"');
  assertEqual(allow.matches[0].start, firstPrivate, 'allow.private 就是原文第一个 private');
  assert(deny.matches[0].start > firstPrivate, '旧实现按末段 indexOf 会停在 allow 里的同名键');
  assert(deny.matches[0].start > text.indexOf('"deny"'), 'deny.private 必须在 deny 自己的对象里');
  const valueNotKey = locator.rawConfigFindKey(text, ['allow', 'private', '0']);
  assertEqual(valueNotKey.status, 'missing', '数组里的字符串是值，不是键');
  assertEqual(deny.matches[0].line, text.slice(0, deny.matches[0].start).split('\n').length, '行号应与偏移一致');
  // 用户实际遇到的是 deny.groups 误跳 allow.groups：groups 在原文出现两次，末段 indexOf 必错。
  const allowGroups = locator.rawConfigFindKey(text, ['allow', 'groups']);
  const denyGroups = locator.rawConfigFindKey(text, ['deny', 'groups']);
  assertEqual(denyGroups.status, 'ok', 'deny.groups 应唯一');
  assertEqual(denyGroups.matches[0].start, text.indexOf('"groups"', text.indexOf('"deny"')), 'deny.groups 应落在 deny 自己的对象里');
  assert(denyGroups.matches[0].start > allowGroups.matches[0].start, '不能停在 allow.groups');
});

check('原文定位：深层同名键定位到自己的对象', () => {
  const text = JSON.stringify({ social: { voice: { pitch: 1 } }, socialV2: { voice: { pitch: 2 } }, note: 'pitch' }, null, 2);
  const hit = locator.rawConfigFindKey(text, ['socialV2', 'voice', 'pitch']);
  assertEqual(hit.status, 'ok', 'socialV2.voice.pitch 应唯一');
  assertEqual(hit.matches[0].start, text.indexOf('"pitch"', text.indexOf('"socialV2"')), '同名 pitch 应取 socialV2 下的那个键');
  assertEqual(text.slice(hit.matches[0].start, hit.matches[0].end), '"pitch"', '选区应是键 token');
  assert(hit.matches[0].line > 1, '深层键应在多行之后');
  // 值字符串里出现同样的文字（snowluma.hookWatchdog.enabled 的复现）：只认键，不认值。
  const trap = JSON.stringify({ note: 'hookWatchdog 与 enabled 只是值', snowluma: { hookWatchdog: { enabled: true, intervalMs: 1000 } }, other: { hookWatchdog: { enabled: false } } }, null, 2);
  const trapHit = locator.rawConfigFindKey(trap, ['snowluma', 'hookWatchdog', 'enabled']);
  assertEqual(trapHit.status, 'ok', 'snowluma.hookWatchdog.enabled 应唯一');
  assertEqual(trapHit.matches[0].start, trap.indexOf('"enabled"', trap.indexOf('"snowluma"')), '不能落在值字符串里的同名文字');
  assert(trap.indexOf('hookWatchdog 与 enabled 只是值') < trapHit.matches[0].start, '值里的文字出现在更前面，也不该被选中');
});

check('原文定位：带点和斜杠的 pricing 模型 key、转义键与数组', () => {
  const tree = {
    pricing: { models: { 'opencode-go/deepseek-v4.1-flash': { label: 'Flash', off: { cacheHit: 0.02 } }, 'other/model': { label: 'Other' } } },
    list: [{ id: 1 }, { id: 2 }],
    'weird"key': { ok: true },
  };
  const text = JSON.stringify(tree, null, 2);
  const segmentOptions = locator.rawConfigSegmentOptions(tree, 'pricing.models.opencode-go/deepseek-v4.1-flash.off.cacheHit');
  assertEqual(segmentOptions.length, 1, '模型 key 只有一种写法');
  const segments = segmentOptions[0];
  assertDeepEqual(segments, ['pricing', 'models', 'opencode-go/deepseek-v4.1-flash', 'off', 'cacheHit'], '说明路径不能被点号拆坏');
  const hit = locator.rawConfigFindKey(text, segments);
  assertEqual(hit.status, 'ok', 'cacheHit 应唯一');
  assertEqual(text.slice(hit.matches[0].start, hit.matches[0].end), '"cacheHit"', '应定位到 cacheHit 键');
  assertEqual(locator.rawConfigPathLabel(segments), 'pricing.models["opencode-go/deepseek-v4.1-flash"].off.cacheHit', '反馈路径要能看出真实键的边界');
  const label = locator.rawConfigFindKey(text, ['pricing', 'models', 'other/model', 'label']);
  assertEqual(label.matches[0].start, text.lastIndexOf('"label"'), '应定位到 other/model 自己的 label');
  const weird = locator.rawConfigSegmentOptions(tree, 'weird"key.ok')[0];
  assertDeepEqual(weird, ['weird"key', 'ok'], '转义键也要按真实键匹配');
  const weirdHit = locator.rawConfigFindKey(text, ['weird"key']);
  assertEqual(weirdHit.status, 'ok', '转义键应能定位');
  assertEqual(JSON.parse(text.slice(weirdHit.matches[0].start, weirdHit.matches[0].end)), 'weird"key', '选区解码后就是真实键名');
  const arrayHit = locator.rawConfigFindKey(text, ['list', '1', 'id']);
  assertEqual(arrayHit.status, 'ok', '数组里的对象键应可定位');
  assertEqual(arrayHit.matches[0].start, text.lastIndexOf('"id"'), '应取第二个元素的 id');
});

check('原文定位：重复键报歧义、缺键报未配置、非法 JSON 报语法错误', () => {
  const dup = '{\n  "allow": { "private": ["1"] },\n  "allow": { "private": ["2"] }\n}';
  const ambiguous = locator.rawConfigFindKey(dup, ['allow', 'private']);
  assertEqual(ambiguous.status, 'ambiguous', '重复路径不能随便挑一个');
  assertEqual(ambiguous.matches.length, 2, '应报出两处');
  assert(ambiguous.matches[0].line !== ambiguous.matches[1].line, '两处行号应不同');
  const missing = locator.rawConfigFindKey('{"allow": {"groups": []}}', ['deny', 'private']);
  assertEqual(missing.status, 'missing', '没有配置时不能跳到同名的其它键');
  const broken = locator.rawConfigScanKeys('{\n  "a": 1,\n  "b": 2, // 注释\n}');
  assertEqual(broken.ok, false, '带注释/尾逗号的草稿不是有效 JSON');
  assert(broken.error.length > 0, '语法错误要有具体提示');
  assertEqual(locator.rawConfigScanKeys('').ok, false, '空草稿也要给错误');
});

check('原文定位：行号按有序偏移单次递增，长配置也对', () => {
  const text = '{\n  "a": {\n    "b": 1\n  },\n  "c": {\n    "b": 2\n  }\n}';
  const scan = locator.rawConfigScanKeys(text);
  assertEqual(scan.ok, true, '多行 JSON 应可扫描');
  const lineOf = (offset) => text.slice(0, offset).split('\n').length;
  let previous = 0;
  for (const entry of scan.entries) {
    assert(entry.start >= previous, '键偏移必须递增');
    previous = entry.start;
    assertEqual(entry.line, lineOf(entry.start), '递增计数得到的行号必须与偏移一致');
  }
  assertEqual(locator.rawConfigFindKey(text, ['c', 'b']).matches[0].line, 6, '深层键行号按实际换行');
});

check('原文定位：字面带点键与真实嵌套键同路径时拒绝静默猜测', () => {
  const tree = { 'a.b': { c: 1 }, a: { b: { c: 2 } } };
  const text = JSON.stringify(tree, null, 2);
  const options = locator.rawConfigSegmentOptions(tree, 'a.b.c');
  assertEqual(options.length, 2, '两种合法写法都要摆出来');
  const ids = options.map((path) => JSON.stringify(path)).sort();
  assertDeepEqual(ids, [JSON.stringify(['a', 'b', 'c']), JSON.stringify(['a.b', 'c'])], '字面点键与嵌套键各一条');
  const expanded = locator.rawConfigExpandDocPath(tree, 'a.b.c');
  assertEqual(expanded.ok, true, '两种写法都真实存在');
  assertEqual(expanded.ambiguous, true, '必须标成歧义，不能静默挑长键');
  assertEqual(expanded.paths.length, 2, '两个候选都要给出来');
  const hits = expanded.paths.map((path) => locator.rawConfigFindKey(text, path));
  assert(hits[0].matches[0].start !== hits[1].matches[0].start, '两个候选指向不同位置');
  const onlyLiteral = locator.rawConfigExpandDocPath({ 'a.b': { c: 1 } }, 'a.b.c');
  assertEqual(onlyLiteral.ambiguous, false, '只有一种写法时不算歧义');
  assertEqual(onlyLiteral.paths.length, 1, '只有一种写法时给一条路径');
});

check('原文定位：wakeConfigs 模板按当前会话展开，多个不默认第一个', () => {
  const tree = { socialV2: { wakeConfigs: { 'group:123456789': { mode: 'diving', triggers: { probability: 0.1 } }, 'private:100001': { mode: 'awake', triggers: { probability: 0.2 } }, 'group:999999': { mode: 'diving' } } } };
  const text = JSON.stringify(tree, null, 2);
  const modes = locator.rawConfigExpandDocPath(tree, 'socialV2.wakeConfigs.*.mode');
  assertEqual(modes.ok, true, '模板应能展开');
  assertEqual(modes.paths.length, 3, '三个会话各一条具体路径');
  assertDeepEqual(modes.paths[1], ['socialV2', 'wakeConfigs', 'private:100001', 'mode'], '具体路径要带真实会话键');
  assertEqual(locator.rawConfigPathLabel(modes.paths[1]), 'socialV2.wakeConfigs["private:100001"].mode', '反馈里要看得到真实会话键');
  const prob = locator.rawConfigExpandDocPath(tree, 'socialV2.wakeConfigs.*.triggers.probability');
  assertEqual(prob.paths.length, 2, '只有两个会话配置了 triggers.probability');
  const missingChild = locator.rawConfigExpandDocPath(tree, 'socialV2.wakeConfigs.*.sleepUntil');
  assertEqual(missingChild.ok, false, '没有任何会话配置的键要说明缺失');
  assertEqual(missingChild.reason, 'missing-child', '缺失原因应区分「有会话但没这个键」');
  const missingBase = locator.rawConfigExpandDocPath({ socialV2: {} }, 'socialV2.wakeConfigs.*.mode');
  assertEqual(missingBase.ok, false, '根本没有 wakeConfigs 时也要说明缺失');
  const hit = locator.rawConfigFindKey(text, modes.paths[1]);
  assertEqual(hit.status, 'ok', '展开后的路径应可定位');
  assertEqual(text.slice(hit.matches[0].start, hit.matches[0].end), '"mode"', '应定位到 mode 键');
});

check('原文定位：单行草稿偏移与行号仍正确', () => {
  const text = '{"a":{"b":1},"c":{"b":2}}';
  const hit = locator.rawConfigFindKey(text, ['c', 'b']);
  assertEqual(hit.status, 'ok', '单行 JSON 应能定位');
  assertEqual(hit.matches[0].start, text.lastIndexOf('"b"'), '不能停在第一个同名键');
  assertEqual(text.slice(hit.matches[0].start, hit.matches[0].end), '"b"', '选区应是键 token');
  assertEqual(hit.matches[0].line, 1, '单行草稿行号是 1');
  const multi = JSON.stringify(JSON.parse(text), null, 2);
  const located = locator.rawConfigFindKey(multi, ['c', 'b']);
  assertEqual(located.matches[0].line, 6, '跨行时返回目标键在原文中的行号');
});

check('静态：说明区搜索与定位接入完整路径、真实行高，并保留旧 ID', () => {
  assert(!/split\('\.'\)\.pop\(\)/.test(html), '不能再用末段 split + indexOf 定位');
  assert(!/\(line - 6\) \* 18/.test(html), '滚动不能再用固定 18px 估算');
  const revealSource = pageFunctionSource('rawConfigRevealKey');
  assert(!revealSource.includes('rawConfigMeasure') && !revealSource.includes('getElementById'), '测量镜像不得跨次复用或长期留在 DOM');
  assert(revealSource.includes('finally') && revealSource.includes('remove()'), '测量完必须在 finally 里移除镜像');
  assert(!/mirror\.id\s*=/.test(revealSource), '局部镜像不需要 id');
  assert(revealSource.includes('getComputedStyle'), '滚动要按真实字号/行高');
  assert(revealSource.includes('lineHeight'), '滚动要读计算行高（21px 而不是写死 18px）');
  assert(!revealSource.includes('* 18'), '滚动不得再用固定 18px');
  assert(html.includes('id="rawConfigDocsStatus"'), '说明区应有匹配数/无结果反馈');
  assert(html.includes('id="rawConfigJumpStatus"'), '应有定位结果（行号/实际路径）反馈');
  for (const id of ['rawConfigFilter', 'rawConfigDocs', 'rawConfigText', 'rawConfigMask', 'rawConfigReload', 'rawConfigSave', 'rawConfigPreview', 'rawConfigDiff', 'rawConfigStatus']) {
    assert(html.includes('id="' + id + '"'), '必须保留旧元素 ' + id);
  }
  const panel = html.indexOf('id="rawConfigDocsPanel"');
  const filter = html.indexOf('id="rawConfigFilter"');
  const docs = html.indexOf('id="rawConfigDocs"');
  const editor = html.indexOf('id="rawConfigText"');
  assert(panel > 0, '说明区应有独立容器');
  assert(editor < filter && filter > panel && filter < docs, '搜索框应放在右侧说明区里，而不是编辑器上方');
  assert(/\.raw-config-docs-panel \{ order: -1; \}/.test(html), '窄屏时说明区要排在编辑器之前');
  assert(html.includes('class="raw-config-doc" role="button" tabindex="0"'), '说明条目应可键盘聚焦');
  assert(html.includes("closest('[data-path]')"), '点击/键盘都应走 data-path 定位');
  assert(html.includes("event.key !== 'Enter'"), '应支持键盘定位');
  assert(html.includes('匹配 ') && html.includes('没有匹配的参数'), '搜索要有匹配数与无结果文案');
  // 说明加载失败：要明确提示并能从说明区重试；重试只重打说明接口，不重读配置、不动草稿。
  const ensureSource = pageFunctionSource('ensureRawConfigDocs');
  const renderSource = pageFunctionSource('renderRawConfigDocs');
  assert(ensureSource.includes('/api/config/docs'), '说明重试应沿用现有 GET /api/config/docs');
  assert(!ensureSource.includes('/api/config/raw'), '说明重试不得重新读取配置');
  assert(!ensureSource.includes('loadRawConfig'), '说明重试不得触发整页重读');
  assert(!ensureSource.includes('rawConfigText'), '说明重试不得碰编辑器 textarea');
  assert(!ensureSource.includes('rawEditor.draft'), '说明重试不得覆盖草稿');
  assert(renderSource.includes('说明加载失败'), '加载失败要有明确文案');
  assert(renderSource.includes('rawConfigDocsRetry'), '失败时要在说明区露出重试入口');
  assert(html.includes('id="rawConfigDocsRetry"'), '说明区要有重试按钮');
  assert(/ensureRawConfigDocs\(true\)/.test(html), '重试按钮要强制重取说明');
  // 重启范围只认后端返回：页面不得再留另一份硬编码清单，读取也不能声称已写入。
  assert(!html.includes('consolePort / consoleToken / snowluma / dsh / allow / deny / ownerQQ'), '页面不得硬编码重启清单');
  assert(html.includes('以保存后返回的列表为准'), '重启范围要交给后端返回的列表');
  const loadSource = pageFunctionSource('loadRawConfig');
  assert(loadSource.includes('仍待重启'), '读取后要说明哪些字段仍待重启');
  assert(!loadSource.includes('已写入。重启桥接后生效'), '读取后不得声称已写入');
});


await checkAsync('说明加载失败：明确提示、可从说明区重试，且不重读配置、不动草稿', async () => {
  const esc = (v) => String(v === null || v === undefined ? '' : v).replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const makeEl = () => ({ hidden: false, textContent: '', innerHTML: '', value: '' });
  const els = {
    rawConfigDocs: makeEl(),
    rawConfigDocsStatus: makeEl(),
    rawConfigDocsRetry: makeEl(),
    rawConfigFilter: { value: '' },
    rawConfigText: makeEl(),
  };
  const documentStub = { getElementById: (id) => els[id] || null };
  const calls = [];
  let reply = () => Promise.reject(new Error('HTTP 503'));
  const api = (path) => { calls.push(path); return reply(); };
  const sandbox = new Function('document', 'esc', 'api', 'return (function(){'
    + 'let rawConfigDocs = null; let rawConfigDocsLoading = false; let rawConfigDocsError = "";'
    + pageFunctionSource('renderRawConfigDocs') + pageFunctionSource('ensureRawConfigDocs')
    + '; return { ensureRawConfigDocs: ensureRawConfigDocs }; })()')(documentStub, esc, api);
  await sandbox.ensureRawConfigDocs();
  assertEqual(els.rawConfigDocsStatus.textContent, '说明加载失败', '失败时状态栏要明确');
  assertEqual(els.rawConfigDocsRetry.hidden, false, '失败时重试按钮要露出');
  assert(els.rawConfigDocs.innerHTML.includes('说明加载失败'), '说明区要写明失败原因');
  assert(els.rawConfigDocs.innerHTML.includes('HTTP 503'), '说明区要显示失败原因（离线故障 HTTP 503）');
  assertEqual(calls.length, 1, '失败只请求一次说明');
  assertEqual(calls[0], '/api/config/docs', '失败请求的是说明接口');
  reply = () => Promise.resolve({ ok: true, docs: { 'allow.private': '允许私聊', 'deny.private': '私聊黑名单' } });
  await sandbox.ensureRawConfigDocs(true);
  assertEqual(els.rawConfigDocsRetry.hidden, true, '重试成功后重试按钮收起');
  assert(els.rawConfigDocsStatus.textContent.includes('匹配 2 条说明'), '重试成功后显示匹配数');
  assert(els.rawConfigDocs.innerHTML.includes('data-path="deny.private"'), '重试成功后渲染说明条目');
  assertDeepEqual(calls, ['/api/config/docs', '/api/config/docs'], '整个过程只打说明接口，不碰 config/raw');
  assertEqual(els.rawConfigText.value, '', '说明加载不得写入编辑器');
  assertEqual(els.rawConfigDocs.value, '', '说明加载不得写入说明容器');
});

await checkAsync('静态：20 条写请求基线未被改写，且不含 /api/config/raw', async () => {
  const baseline = JSON.parse(await readFile(resolve(here, 'console-ui-contracts.json'), 'utf8'));
  assert(Array.isArray(baseline), '基线应为数组');
  assertEqual(baseline.length, 20, '基线写请求条数');
  assert(!baseline.some((row) => row.path === '/api/config/raw'), '基线不得包含 config/raw');
});

await checkAsync('后端契约：旧路由只回 video/gif；config 版本与解析同一快照；会话活动按 QQ 会话 key', async () => {
  const bridge = await readFile(join(projectRoot, 'src/bridge.js'), 'utf8');
  const router = createConsoleRouter();
  const calls = [];
  registerOperationsRoutes(router.on, {
    isAgentCall: () => false,
    videoDelivery: { snapshot(options) { calls.push(options); return {}; } }
  });
  for (const route of ['video-deliveries', 'media-deliveries?mediaType=image&status=sent&scope=group&scopeQuery=456&inProgress=1&limit=120']) {
    const url = new URL('/api/operations/' + route, 'http://localhost');
    let result;
    assert(await router.dispatch({ req: { method: 'GET' }, url, sendJson: body => { result = body; } }), '缺少投递路由');
    assert(result?.ok, '路由必须返回快照');
  }
  assertEqual(calls.length, 2, '每次查询只读一次账本');
  deepStrictEqual(calls[0], { limit: 60, mediaTypes: ['video', 'gif'], countsFiltered: true }, '旧接口只统计视频和 GIF');
  deepStrictEqual(calls[1], { limit: 120, mediaType: 'image', status: 'sent', scope: 'group', scopeQuery: '456', inProgress: true, includeMediaType: true }, '新接口保留全部筛选项和媒体类型');
  const trackerSource = await readFile(join(projectRoot, 'src/video-delivery.js'), 'utf8');
  assert(/includeMediaType = false/.test(trackerSource), 'snapshot 默认不得输出 mediaType');
  // 版本号必须与解析结果来自同一次读取（函数已抽到 bridge-config.js）。
  const configModule = await readFile(join(projectRoot, 'src/bridge-config.js'), 'utf8');
  assert(/function readConfigSnapshot\(/.test(configModule), '应存在单次读取快照函数');
  assert(!/configRevisionOf/.test(bridge) && !/configRevisionOf/.test(configModule), '不应再保留「另读一次求 hash」的旧函数');
  const snapshots = [];
  const configRouter = createConsoleRouter();
  registerConfigRoutes(configRouter.on, {
    configStore: {
      snapshot() {
        const n = snapshots.push('read');
        return { revision: String(n), config: { n } };
      },
      write() { throw new Error('相同配置不应写盘'); }
    },
    cfg: {}, loadConfig: value => value, log() {}, isDeepStrictEqual: Object.is
  });
  async function raw(method, body) {
    let response;
    await configRouter.dispatch({
      req: { method }, url: new URL('http://localhost/api/config/raw'),
      readBody: async () => body, sendJson: data => { response = data; }
    });
    return response;
  }
  const first = await raw('GET');
  assertEqual(first.config.n, 1, 'GET 配置来自第一次读取');
  assertEqual(first.revision, '1', 'GET revision 与配置同源');
  const conflict = await raw('POST', { revision: '1', config: { n: 1 } });
  assertEqual(conflict.code, 'config_conflict', '过期版本必须拒绝');
  assertEqual(snapshots.length, 2, '冲突时只读取一次');
  const saved = await raw('POST', { revision: '3', config: { n: 3 } });
  assert(saved.ok, '冲突检查与变更判定复用同一快照');
  assertEqual(saved.revision, '4', '保存成功后重新读取版本');
  // 真实 handler 函数：按 QQ 会话 key（baseKeyOfConv）取二代状态，而不是 DSH sessionId。
  const start = bridge.indexOf('function lastActivityAtOf(');
  assert(start >= 0, '缺少 lastActivityAtOf');
  const open = bridge.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let i = open; i < bridge.length; i += 1) {
    if (bridge[i] === '{') depth += 1;
    else if (bridge[i] === '}') { depth -= 1; if (!depth) { end = i; break; } }
  }
  assert(end > start, 'lastActivityAtOf 未闭合');
  const source = bridge.slice(start, end + 1);
  assert(/conversations\.get\(baseKeyOfConv\(key\)\)/.test(source), '必须按 baseKeyOfConv(key) 查二代会话');
  assert(!/conversations\.get\(sessionId\)/.test(source), '不能用 DSH sessionId 查二代会话 Map');
  const conversations = new Map([['group:123456789', { recentMessages: [{ time: 100 }, { time: 222 }] }]]);
  const fn = new Function('socialV2', 'social', 'baseKeyOfConv', 'return (' + source + ')')({ conversations }, { states: new Map() }, (key) => String(key).replace(/\.guest$/, ''));
  assertEqual(fn('group:123456789.guest', 'demo-session'), 222, '槽位后缀应折回基础 key 并取最后一条时间');
  assertEqual(fn('private:100001', 'other'), null, '没有活动记录应返回 null');
});

await checkAsync('后端源码：readConfigSnapshot 用同一份字节产出 config 与 revision（含 BOM）', async () => {
  const configModule = await readFile(join(projectRoot, 'src/bridge-config.js'), 'utf8');
  const start = configModule.indexOf('function readConfigSnapshot(');
  assert(start >= 0, '缺少 readConfigSnapshot');
  const open = configModule.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let i = open; i < configModule.length; i += 1) {
    if (configModule[i] === '{') depth += 1;
    else if (configModule[i] === '}') { depth -= 1; if (!depth) { end = i; break; } }
  }
  assert(end > start, 'readConfigSnapshot 未闭合');
  const fn = new Function('fs', 'crypto', 'return (' + configModule.slice(start, end + 1) + ')')(fsSync, crypto);
  const file = join(tmpdir(), 'console-ops-config-' + process.pid + '-' + Date.now() + '.json');
  try {
    const withBom = Buffer.from('\uFEFF' + JSON.stringify({ demo: 1 }));
    fsSync.writeFileSync(file, withBom);
    const first = fn(file);
    assertEqual(first.config.demo, 1, 'BOM 应兼容');
    assertEqual(first.revision, crypto.createHash('sha256').update(withBom).digest('hex').slice(0, 16), 'revision 必须对应这份字节');
    const nextBytes = Buffer.from(JSON.stringify({ demo: 2 }));
    fsSync.writeFileSync(file, nextBytes);
    const second = fn(file);
    assertEqual(second.config.demo, 2, 'content 与 revision 必须来自同一次读取');
    assert(second.revision !== first.revision, '内容变化后 revision 必须变化');
  } finally {
    await unlink(file).catch(() => {});
  }
});

await checkAsync('后端契约：清除媒体投递记录走 POST，保留进行中并返回最新快照', async () => {
  const router = createConsoleRouter();
  const calls = [];
  let cleared = 0;
  registerOperationsRoutes(router.on, {
    isAgentCall: () => false,
    videoDelivery: {
      snapshot(options) { calls.push(options); return { events: [] }; },
      clearEvents() { cleared += 1; return { cleared: 3, kept: 1 }; },
    },
  });
  let result;
  assert(await router.dispatch({ req: { method: 'POST' }, url: new URL('/api/operations/media-deliveries/clear', 'http://localhost'), readBody: async () => ({}), sendJson: body => { result = body; } }), '缺少清除投递记录路由');
  assertEqual(cleared, 1, '清除必须调用一次账本 clearEvents');
  assertEqual(result?.ok, true, '清除应成功');
  assertEqual(result?.cleared, 3, '应回传清除条数');
  assertEqual(result?.kept, 1, '应回传保留条数');
  assertEqual(calls.length, 1, '清除后返回一次最新快照');
  const blocked = createConsoleRouter();
  registerOperationsRoutes(blocked.on, { isAgentCall: () => true, videoDelivery: { snapshot: () => ({}), clearEvents: () => ({ cleared: 9, kept: 0 }) } });
  let denied;
  assert(await blocked.dispatch({ req: { method: 'POST' }, url: new URL('/api/operations/media-deliveries/clear', 'http://localhost'), readBody: async () => ({}), sendJson: body => { denied = body; } }), '拒绝路径仍应命中路由');
  assertEqual(denied?.ok, false, 'agent 调用必须被拒');
});

await checkAsync('静态：媒体投递面板提供清除记录按钮并调用清除接口', async () => {
  const html = await readFile(join(projectRoot, 'public/console.html'), 'utf8');
  assert(html.includes('id="videoDeliveriesClear"'), '缺少清除记录按钮');
  assert(html.includes('/api/operations/media-deliveries/clear'), '缺少清除接口调用');
});

await fixture.close();

// ── 汇总 ───────────────────────────────────────────────────────────────────
console.log('');
console.log('通过 ' + passed + ' 项，失败 ' + failures.length + ' 项');
if (failures.length) {
  for (const failure of failures) console.log('  - ' + failure.name + ' :: ' + failure.message);
  process.exitCode = 1;
} else {
  console.log('全部离线运维检查通过。');
}
