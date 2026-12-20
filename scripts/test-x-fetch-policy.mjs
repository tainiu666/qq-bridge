#!/usr/bin/env node
// X 抓取护栏离线回归：匿名默认、缓存/去重、请求间隔、429 退避与恢复。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isXAccountHost, xAccountFetchEnabled, xPipelineOptions } from '../src/x-policy.js';
import { createXFetchPipeline } from '../src/x-fetch-pipeline.js';

assert.equal(isXAccountHost('https://x.com/a/status/1234567890'), true);
assert.equal(isXAccountHost('https://www.twitter.com/a/status/1234567890'), true);
assert.equal(isXAccountHost('https://video.twimg.com/tweet_video/a.mp4'), false);
assert.equal(isXAccountHost('https://example.com/x.com'), false);
assert.equal(xAccountFetchEnabled({}, {}), false, '默认匿名');
assert.equal(xAccountFetchEnabled({ socialV2: { x: { useAccount: true } } }, {}), true, '显式配置才开账号模式');
assert.equal(xAccountFetchEnabled({ socialV2: { x: { useAccount: true } } }, { QQB_X_USE_ACCOUNT: '0' }), false, '环境变量可强制匿名');
assert.equal(xAccountFetchEnabled({}, { QQB_X_USE_ACCOUNT: '1' }), true, '环境变量可显式开账号模式');
const mapped = xPipelineOptions({ socialV2: { x: { minIntervalMs: 2000, cacheTtlMs: 60000 } } });
assert.equal(mapped.minGapMs, 2000);
assert.equal(mapped.cacheTtlMs, 60000);
assert.equal(mapped.failureCacheTtlMs, 45000);

{
  let clock = 1_000_000;
  const sleeps = [];
  const pipeline = createXFetchPipeline({
    getOptions: () => ({ minGapMs: 1000, maxGapJitterMs: 0, cacheTtlMs: 5000, failureCacheTtlMs: 1000, backoffMs: 2000, maxBackoffMs: 8000 }),
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); },
    random: () => 0,
  });
  let calls = 0;
  const resolver = async () => { calls += 1; return { ok: true, kind: 'video', id: '123', videos: [{ url: 'https://video.twimg.com/x.mp4' }], photos: [] }; };
  const url = 'https://x.com/demo/status/1234567890';
  const [first, second] = await Promise.all([pipeline.probeMedia(url, {}, resolver), pipeline.probeMedia(url, {}, resolver)]);
  assert.equal(calls, 1, '同帖并发只探测一次');
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  const cachedHit = await pipeline.probeMedia(url, {}, resolver);
  assert.equal(calls, 1, '缓存命中不再探测');
  assert.equal(cachedHit.cached, true);
  clock += 5001;
  await pipeline.probeMedia(url, {}, resolver);
  assert.equal(calls, 2, '缓存过期后重新探测');

  clock += 10_000;
  await Promise.all([
    pipeline.probeMedia('https://x.com/demo/status/1111111111', {}, resolver),
    pipeline.probeMedia('https://x.com/demo/status/2222222222', {}, resolver),
  ]);
  assert.ok(sleeps.includes(1000), '不同推文按最小间隔排队：' + JSON.stringify(sleeps));

  let videoCalls = 0;
  const videoResolver = async () => { videoCalls += 1; return { ok: true, url: 'https://video.twimg.com/v.mp4', video: { url: 'https://video.twimg.com/v.mp4', type: 'gif' } }; };
  await pipeline.probeVideo(url + '/video/1', {}, videoResolver);
  await pipeline.probeVideo(url + '/video/2', {}, videoResolver);
  assert.equal(videoCalls, 2, '不同 /video/N 位次分别缓存');
  await pipeline.probeVideo(url + '/video/1', {}, videoResolver);
  assert.equal(videoCalls, 2, '同位次复用缓存');
}

{
  let clock = 2_000_000;
  const pipeline = createXFetchPipeline({
    getOptions: () => ({ minGapMs: 0, maxGapJitterMs: 0, cacheTtlMs: 5000, failureCacheTtlMs: 1000, backoffMs: 2000, maxBackoffMs: 8000 }),
    now: () => clock,
    sleep: async () => {},
    random: () => 0,
  });
  let limitedCalls = 0;
  const limited = async () => { limitedCalls += 1; return { ok: false, kind: 'unavailable', id: '333', videos: [], photos: [], title: '', author: '', error: 'fx HTTP 429' }; };
  const u1 = 'https://x.com/demo/status/3333333333';
  const u2 = 'https://x.com/demo/status/4444444444';
  const first = await pipeline.probeMedia(u1, {}, limited);
  assert.equal(first.ok, false);
  const blocked = await pipeline.probeMedia(u2, {}, limited);
  assert.equal(limitedCalls, 1, '429 后全局冷却，不继续打接口');
  assert.match(String(blocked.error), /冷却中/);
  clock += 3001;
  const good = await pipeline.probeMedia(u2, {}, async () => ({ ok: true, kind: 'video', id: '444', videos: [{ url: 'https://video.twimg.com/ok.mp4' }], photos: [] }));
  assert.equal(good.ok, true, '退避结束后恢复探测');
  assert.equal(pipeline.stats().consecutiveFailures, 0, '成功后失败计数清零');
}

const bridge = await readFile(new URL('../src/bridge.js', import.meta.url), 'utf8');
assert.match(bridge, /isXAccountHost\(rawUrl\) && !xAccountFetchEnabled\(cfg\)/, 'bridge 必须对 X 跳过 cookie 导出');
assert.match(bridge, /xProbeMedia/, 'bridge 必须接入 X 探测管线');
assert.match(bridge, /xTweetMediaSafe/, 'bridge 必须默认禁用登录态 ego 回落');
console.log('PASS X 抓取策略与探测管线离线回归');
