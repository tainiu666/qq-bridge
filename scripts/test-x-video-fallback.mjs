import assert from 'node:assert/strict';
import test from 'node:test';
import { getXMediaViaFx } from '../src/x-video-fx.js';
import { createXFetchPipeline } from '../src/x-fetch-pipeline.js';

test('FX 404 后轮换到 VXT 防止临时抓取失败', async (t) => {
  const old = globalThis.fetch;
  t.after(() => { globalThis.fetch = old; });
  globalThis.fetch = async (url) => {
    if (String(url).includes('fxtwitter')) return { ok: false, status: 404 };
    if (String(url).includes('getxbot')) return { ok: true, json: async () => ({ code: 0, data: {} }) };
    assert.match(String(url), /api\.vxtwitter\.com/);
    return { ok: true, json: async () => ({
      text: '备用标题', author: { screen_name: '备用博主' },
      media_extended: [{ type: 'video', url: 'https://video.twimg.com/fallback.mp4', width: 1280, height: 720 }]
    }) };
  };
  const result = await getXMediaViaFx('https://x.com/demo/status/1234567890', {
    timeoutMs: 5000, getxbotTimeoutMs: 5000, vxTimeoutMs: 5000, alternateSources: true
  });
  assert.equal(result.kind, 'video');
  assert.equal(result.source, 'vxtwitter');
  assert.equal(result.videos[0].url, 'https://video.twimg.com/fallback.mp4');
  assert.equal(result.title, '备用标题');
  assert.equal(result.author, '备用博主');
});

test('VXT 真实字段 user_screen_name 作为博主', async (t) => {
  const old = globalThis.fetch;
  t.after(() => { globalThis.fetch = old; });
  globalThis.fetch = async (url) => {
    if (String(url).includes('fxtwitter')) return { ok: false, status: 404 };
    if (String(url).includes('getxbot')) return { ok: true, json: async () => ({ code: 0, data: {} }) };
    return { ok: true, json: async () => ({
      text: '真实 vx 标题', user_screen_name: 'vx_author',
      media_extended: [{ type: 'video', url: 'https://video.twimg.com/vx.mp4', width: 1280, height: 720 }]
    }) };
  };
  const result = await getXMediaViaFx('https://x.com/demo/status/1234567890', {
    timeoutMs: 5000, getxbotTimeoutMs: 5000, vxTimeoutMs: 5000, alternateSources: true
  });
  assert.equal(result.kind, 'video');
  assert.equal(result.title, '真实 vx 标题');
  assert.equal(result.author, 'vx_author');
});

test('getxbot 补视频时从 VX 补回标题与博主', async (t) => {
  const old = globalThis.fetch;
  t.after(() => { globalThis.fetch = old; });
  globalThis.fetch = async (url) => {
    if (String(url).includes('fxtwitter')) return { ok: false, status: 404 };
    if (String(url).includes('getxbot')) {
      return { ok: true, json: async () => ({ code: 0, data: { '【视频1】': [{ url: 'https://video.twimg.com/gx.mp4', size: '1280x720' }] } }) };
    }
    return { ok: true, json: async () => ({
      text: 'VX 补的标题', user_screen_name: 'vx_meta_author', media_extended: []
    }) };
  };
  const result = await getXMediaViaFx('https://x.com/demo/status/1234567890', {
    timeoutMs: 5000, getxbotTimeoutMs: 5000, vxTimeoutMs: 5000, alternateSources: true
  });
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'video');
  assert.equal(result.source, 'getxbot');
  assert.equal(result.videos[0].url, 'https://video.twimg.com/gx.mp4');
  assert.equal(result.title, 'VX 补的标题');
  assert.equal(result.author, 'vx_meta_author');
});

test('VXT 失败不会把不可见作品误判成可发送媒体', async (t) => {
  const old = globalThis.fetch;
  t.after(() => { globalThis.fetch = old; });
  globalThis.fetch = async (url) => {
    if (String(url).includes('fxtwitter')) return { ok: false, status: 404 };
    if (String(url).includes('getxbot')) return { ok: true, json: async () => ({ code: 0, data: {} }) };
    return { ok: false, status: 403 };
  };
  const result = await getXMediaViaFx('https://x.com/demo/status/1234567890', { timeoutMs: 5000, getxbotTimeoutMs: 5000 });
  assert.equal(result.ok, false);
  assert.equal(result.videos.length, 0);
  assert.match(result.error, /vxtwitter HTTP 403/);
});

function fxTweet(media) {
  return { ok: true, status: 200, json: async () => ({ tweet: { text: '标题', author: { screen_name: '作者' }, media } }) };
}

test('FX 指定视频位次：照片占位后选对第 N 个媒体', async (t) => {
  const old = globalThis.fetch;
  t.after(() => { globalThis.fetch = old; });
  globalThis.fetch = async (url) => {
    assert.match(String(url), /fxtwitter/);
    return fxTweet({ all: [
      { type: 'photo', url: 'https://pbs.twimg.com/media/a.jpg' },
      { type: 'video', url: 'https://video.twimg.com/v1.mp4', width: 1280, height: 720 },
      { type: 'gif', url: 'https://video.twimg.com/tweet_video/g2.mp4', width: 480, height: 480 },
    ] });
  };
  const second = await getXMediaViaFx('https://x.com/demo/status/1234567890/video/2', { timeoutMs: 5000 });
  assert.equal(second.kind, 'video');
  assert.equal(second.videos[0].url, 'https://video.twimg.com/v1.mp4');
  assert.equal(second.photos.length, 0);
  const third = await getXMediaViaFx('https://x.com/demo/status/1234567890/video/3', { timeoutMs: 5000 });
  assert.equal(third.videos[0].type, 'gif');
});

test('FX 指定位次没有视频时不回落到其他位次或其他源', async (t) => {
  const old = globalThis.fetch;
  t.after(() => { globalThis.fetch = old; });
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return fxTweet({ all: [
      { type: 'video', url: 'https://video.twimg.com/v1.mp4', width: 1280, height: 720 },
      { type: 'photo', url: 'https://pbs.twimg.com/media/a.jpg' },
    ] });
  };
  const result = await getXMediaViaFx('https://x.com/demo/status/1234567890/video/2', { timeoutMs: 5000 });
  assert.equal(calls, 1);
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'none');
  assert.equal(result.videos.length, 0);
  assert.match(result.error, /媒体位置没有视频/);
});

test('FX 指定位次失效（429/404）不拿 getxbot 顶替', async (t) => {
  const old = globalThis.fetch;
  t.after(() => { globalThis.fetch = old; });
  globalThis.fetch = async (url) => {
    if (String(url).includes('fxtwitter')) return { ok: false, status: 429 };
    assert.fail('指定位次不应调用 ' + url);
  };
  const result = await getXMediaViaFx('https://x.com/demo/status/1234567890/video/1', { timeoutMs: 5000 });
  assert.equal(result.ok, false);
  assert.equal(result.videos.length, 0);
  assert.match(result.error, /fx HTTP 429/);
});

test('404 两次刷新失败后，短缓存期内不再请求', async () => {
  const pipeline = createXFetchPipeline({now:()=>1,getOptions:()=>({minGapMs:0,maxGapJitterMs:0})});
  let calls = 0;
  for (let i=0;i<4;i++) await pipeline.probeMedia('https://x.com/demo/status/1234567890', {refresh404:true}, async () => {
    calls++;
    return {ok:false,kind:'unavailable',error:'vxtwitter HTTP 404'};
  });
  assert.equal(calls,3);
});

test('管线：429 退避期间不等待、不刷新、不解除冷却', async () => {
  let now = 0;
  const sleepLog = [];
  const pipeline = createXFetchPipeline({
    now: () => now,
    sleep: async (ms) => { sleepLog.push(ms); now += ms; },
    random: () => 0,
    getOptions: () => ({ minGapMs: 0, maxGapJitterMs: 0, failureCacheTtlMs: 45000, cacheTtlMs: 600000, backoffMs: 30000 }),
  });
  let calls = 0;
  const resolver = async () => {
    calls += 1;
    return { ok: false, kind: 'unavailable', error: 'fx HTTP 429 Too Many Requests', videos: [], photos: [] };
  };
  const link = 'https://x.com/demo/status/1234567890';
  const first = await pipeline.probeMedia(link, {}, resolver);
  assert.match(first.error, /429/);
  const stats = pipeline.stats();
  assert.ok(stats.cooldownUntil > 0);
  now += 1000;
  const second = await pipeline.probeMedia(link, { refresh404: true, waitTransient: true }, resolver);
  assert.equal(second.ok, false);
  assert.equal(calls, 1);
  assert.equal(sleepLog.length, 0);
  // 冷却结束后才允许重新请求，且请求成功不会提前解除新出现的 429
  now = stats.cooldownUntil + 1;
  const third = await pipeline.probeMedia(link, { refresh404: true }, resolver);
  assert.equal(calls, 2);
  assert.match(third.error, /429/);
});

test('管线：瞬时失败 waitTransient 等缓存过期后只重试一次，期间遇 429 立即停', async () => {
  let now = 0;
  const pipeline = createXFetchPipeline({
    now: () => now,
    sleep: async (ms) => { now += ms; },
    random: () => 0,
    getOptions: () => ({ minGapMs: 0, maxGapJitterMs: 0, failureCacheTtlMs: 45000, cacheTtlMs: 600000, backoffMs: 30000 }),
  });
  let calls = 0;
  const resolver = async () => {
    calls += 1;
    if (calls === 1) return { ok: false, kind: 'unavailable', error: '请求超时', videos: [], photos: [] };
    return { ok: true, kind: 'video', videos: [{ url: 'https://video.twimg.com/v.mp4' }], photos: [] };
  };
  const link = 'https://x.com/demo/status/9876543210';
  const first = await pipeline.probeMedia(link, {}, resolver);
  assert.equal(first.ok, false);
  const second = await pipeline.probeMedia(link, { waitTransient: true }, resolver);
  assert.equal(second.ok, true);
  assert.equal(calls, 2);
  // 命中缓存后不再额外等待
  const third = await pipeline.probeMedia(link, { waitTransient: true }, resolver);
  assert.equal(third.ok, true);
  assert.equal(calls, 2);
});

test('管线：同位次与不同位次缓存键隔离', async () => {
  let now = 0;
  const pipeline = createXFetchPipeline({
    now: () => now,
    sleep: async (ms) => { now += ms; },
    random: () => 0,
    getOptions: () => ({ minGapMs: 0, maxGapJitterMs: 0 }),
  });
  const seen = [];
  const resolver = async (input) => {
    seen.push(String(input));
    return { ok: true, kind: 'video', videos: [{ url: 'https://video.twimg.com/' + seen.length + '.mp4' }], photos: [] };
  };
  const a = await pipeline.probeVideo('https://x.com/demo/status/1234567890/video/1', {}, resolver);
  const b = await pipeline.probeVideo('https://x.com/demo/status/1234567890/video/2', {}, resolver);
  const c = await pipeline.probeVideo('https://x.com/demo/status/1234567890/video/1', {}, resolver);
  assert.equal(seen.length, 2);
  assert.notEqual(a.videos[0].url, b.videos[0].url);
  assert.equal(c.videos[0].url, a.videos[0].url);
  assert.equal(c.cached, true);
});
