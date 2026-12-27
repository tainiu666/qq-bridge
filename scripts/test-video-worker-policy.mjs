import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { createVideoWorkers } from '../src/media/video-workers.js';
import { douyinAwemeId, douyinPostKind, isDouyinUrl } from '../src/douyin.js';
import { videoSourceId } from '../src/video-delivery.js';
import { xStatusId, xVideoNumber } from '../src/x-video-fx.js';
import { ytdlpPlatform } from '../src/ytdlp-video.js';
import { reportVideoJobFailure } from '../src/video-link-batch.js';

// 运行实际的多平台下载任务。所有 I/O 都由本例提供，回退次序按调用记录判断。
async function run(url, overrides = {}) {
  const events = [];
  const failures = [];
  const { runDyxDownload } = createVideoWorkers({
    path, STATE_DIR: 'fixture', ROOT: 'fixture', process: { env: {} }, cfg: {},
    fs: { mkdirSync() {} }, log() {}, cleanupBiliCache() {},
    videoSourceId, videoPlatformName: ytdlpPlatform, ytdlpPlatform,
    isDouyinUrl, douyinAwemeId, douyinPostKind, xStatusId, xVideoNumber,
    isXStatusLinkV2: link => Boolean(xStatusId(link)),
    BILI_LIMITS: { maxBytes: 1024 * 1024, maxDurationSec: 60 },
    defaultCookiesFileFor: () => '', resolveCookiesFileFor: async () => ({}),
    biliPythonPath: () => 'fixture', findBrowser: () => '', browseBackendForV2: () => '',
    downloads: { detach() { events.push('detach'); } },
    savePendingVideoV2() { events.push('save'); },
    videoDelivery: { release() { events.push('release'); } },
    async reportVideoJobFailure({ error }) { failures.push(error); },
    async sendToQQ() { events.push('notice'); },
    async handoffMediaToAgentV2() { events.push('handoff'); },
    async sendXPhotosV2() { events.push('photos'); return { sent: 0, failed: [] }; },
    async downloadWithYtDlp() { events.push('yt-dlp'); return { ok: false }; },
    async fetchVideoViaEgo() { events.push('ego'); return { ok: false }; },
    async fetchVideoViaDyx() { events.push('dyx'); return { ok: false, error: 'fixture' }; },
    ...overrides,
  });
  await runDyxDownload({
    key: 'group:1', item: { url, delivery: {} }, source: videoSourceId(url),
    claimResolved: () => true, fail() { events.push('fail'); }, forgetRecent() {},
  });
  return { events, failures };
}

test('多平台视频先尝试 yt-dlp，两个备选来源都失败才释放投递记录', async () => {
  const { events, failures } = await run('https://www.tiktok.com/@fixture/video/1234567890123456789');
  assert.deepEqual(events, ['yt-dlp', 'ego', 'dyx', 'fail', 'release']);
  assert.deepEqual(failures, ['fixture']);
});

test('X 探测超时并冷却，第三方失败后恢复的四图只交付一次', async () => {
  let probes = 0;
  const delivered = [];
  const photos = [1, 2, 3, 4].map(n => ({ url: 'https://pbs.twimg.com/media/' + n + '.jpg' }));
  const { events, failures } = await run('https://x.com/demo/status/1234567890123456789', {
    async getXMediaViaFx() {
      if (++probes < 3) return { ok: false, kind: 'unavailable', error: probes === 1 ? 'aborted' : '冷却中' };
      return { ok: true, kind: 'photos', photos };
    },
    async sendXPhotosV2(key, batch) {
      delivered.push(...batch);
      return { sent: 4, albumSent: 4, total: 4 };
    },
    appendActivity() {}, biliNoteIntroV2() {}, async sendXAlbumNoteV2() {},
  });
  assert.deepEqual(events, ['yt-dlp', 'ego', 'dyx', 'detach', 'save']);
  assert.deepEqual(failures, []);
  assert.deepEqual(delivered, photos);
  assert.equal(probes, 3);
});

test('微博下载失败只记录一次，交接一次', async () => {
  const logs = [];
  const { events } = await run('https://weibo.com/1234567890/12345', {
    reportVideoJobFailure, log: line => logs.push(line),
    fetchVideoViaDyx: async () => ({ ok: false, error: 'HTTP 404' }),
  });
  assert.equal(logs.filter(line => line.includes('stage=parse result=fail HTTP 404')).length, 1);
  assert.equal(events.filter(ev => ev === 'handoff').length, 1);
});

test('微博下载失败交接异常时不重复交接', async () => {
  let attempts = 0;
  const { events } = await run('https://weibo.com/1234567890/12345', {
    reportVideoJobFailure,
    async handoffMediaToAgentV2() { attempts++; throw new Error('fixture handoff failed'); },
  });
  assert.equal(attempts, 1);
  assert.equal(events.filter(ev => ev === 'fail').length, 1);
});

test('抖音失败通知回执中断时不重复发送通知', async () => {
  const logs = [];
  let notices = 0;
  const { events } = await run('https://www.douyin.com/video/1234567890123456789', {
    reportVideoJobFailure, log: line => logs.push(line),
    downloadDouyinVideo: async () => ({ ok: false }),
    async sendToQQ() { notices++; throw new Error('fixture receipt lost'); },
  });
  assert.equal(notices, 1);
  assert.deepEqual(events, ['fail', 'release']);
  assert.ok(logs.some(line => line.includes('失败反馈异常') && line.includes('fixture receipt lost')));
});

for (const kind of ['note', 'slides', 'video']) {
  test('抖音短链解析到 ' + kind + ' 后使用该作品的完整地址', async () => {
    const finalUrl = 'https://www.douyin.com/' + kind + '/1234567890123456789';
    const calls = [];
    const { events, failures } = await run('https://v.douyin.com/fixture/', {
      resolveDouyinUrl: async () => finalUrl,
      async downloadDouyinImages(url) { calls.push(['images', url]); return { ok: true, images: [] }; },
      async downloadDouyinVideo(url) { calls.push(['video', url]); throw new Error('fixture'); },
    });
    if (kind === 'video') {
      assert.deepEqual(calls, [['video', finalUrl]]);
      assert.deepEqual(failures, ['抖音接口出错，未取得指定作品']);
      assert.deepEqual(events, ['fail', 'release']);
    } else {
      assert.deepEqual(calls, [['images', finalUrl]]);
      assert.deepEqual(failures, []);
      assert.deepEqual(events, ['detach', 'save', 'notice']);
    }
  });
}

for (const kind of ['photos', 'mixed']) {
  test('X ' + kind + ' 关闭自动发图时跳过图片，混合帖继续处理视频', async () => {
    const videos = [];
    const { events, failures } = await run('https://x.com/fixture/status/1234567890123456789', {
      cfg: { socialV2: { biliVideo: { autoXAlbumImages: false } } },
      getXMediaViaFx: async () => ({ kind, photos: [{}], videos: kind === 'mixed' ? [{ type: 'video' }] : [] }),
      async fetchXVideoBuffer(video) { videos.push(video.type); return { ok: false }; },
      downloadWithYtDlp: async () => ({ ok: false, stage: 'limit', error: 'fixture' }),
    });
    assert.deepEqual(failures, []);
    assert.deepEqual(videos, kind === 'mixed' ? ['video'] : []);
    assert.deepEqual(events, kind === 'mixed' ? ['notice'] : ['detach', 'save', 'handoff']);
  });
}
