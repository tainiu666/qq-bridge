// 离线行为回归：video-workers 的 dyx 非B分支不探测音轨（允许合法静音），B 站严格音轨要求保留。
// 运行：node scripts/test-four-3c.mjs   （仅用内置库与模拟依赖，不访问外网/服务/真实配置）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVideoWorkers } from '../src/media/video-workers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const jobRoot = path.resolve(here, '..');
const tmpRoot = path.join(jobRoot, '.dispatch-tmp');
fs.mkdirSync(tmpRoot, { recursive: true });
const work = fs.mkdtempSync(path.join(tmpRoot, 'test-four-3c-'));

const results = [];
let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    results.push('ok   - ' + name);
  } catch (e) {
    failed++;
    results.push('FAIL - ' + name + ' :: ' + String(e && e.stack ? e.stack : e).split('\n').slice(0, 4).join(' | '));
  }
}

function makeEnv(opts = {}) {
  const state = {
    ready: [],
    fail: 0,
    sentToQQ: [],
    logs: [],
    calls: {
      downloadBiliVideo: [],
      downloadWithYtDlp: [],
      fetchVideoViaEgo: [],
      fetchVideoViaDyx: [],
      probeVideoAudio: [],
      probeVideoMetaV2: [],
      reportVideoJobFailure: [],
      ytdlpPlatform: [],
    },
  };
  const deps = {
    path,
    STATE_DIR: path.join(work, opts.subdir || ('state-' + Math.random().toString(36).slice(2))),
    biliPythonPath: () => 'python',
    process,
    cfg: { socialV2: {} },
    ROOT: work,
    defaultCookiesFileFor: () => '',
    log: (m) => state.logs.push(String(m)),
    downloadBiliVideo: async (url, o) => {
      state.calls.downloadBiliVideo.push({ url, o });
      return opts.downloadBiliVideo ? opts.downloadBiliVideo(url, o) : { ok: false, stage: 'download', error: 'mock direct fail' };
    },
    BILI_LIMITS: { maxBytes: 64 * 1024 * 1024, maxDurationSec: 3600 },
    downloadWithYtDlp: async (url, o) => {
      state.calls.downloadWithYtDlp.push({ url, o });
      return opts.downloadWithYtDlp ? opts.downloadWithYtDlp(url, o) : { ok: false, stage: 'download', error: 'mock yt fail' };
    },
    fetchVideoViaEgo: async (url, o) => {
      state.calls.fetchVideoViaEgo.push({ url, o });
      return opts.fetchVideoViaEgo ? opts.fetchVideoViaEgo(url, o) : { ok: false, error: 'mock ego fail' };
    },
    fs,
    probeVideoMetaV2: async (file) => {
      state.calls.probeVideoMetaV2.push(file);
      if (typeof opts.probeVideoMetaV2 === 'function') return opts.probeVideoMetaV2(file);
      return opts.probeVideoMetaV2 || { duration: 5 };
    },
    probeVideoAudio: async (file, ffmpegPath) => {
      state.calls.probeVideoAudio.push({ file, ffmpegPath });
      if (typeof opts.probeVideoAudio === 'function') return opts.probeVideoAudio(file, ffmpegPath);
      return false;
    },
    sendToQQ: async (key, msg, o) => { state.sentToQQ.push({ key, msg, o }); },
    videoSourceId: (u) => (u ? 'src:' + String(u) : ''),
    autoVideoAllowed: () => true,
    rememberVideoFileSource: async () => {},
    appendActivity: () => {},
    sendReadyVideo: async (...args) => { state.ready.push(args); },
    cleanupBiliCache: () => {},
    videoPlatformName: (u) => (opts.videoPlatformName ? opts.videoPlatformName(u) : 'generic'),
    isXStatusLinkV2: () => false,
    xVideoNumber: () => 0,
    isDouyinUrl: () => false,
    douyinAwemeId: () => null,
    resolveDouyinUrl: async (u) => u,
    douyinPostKind: () => null,
    downloads: { detach: () => {} },
    savePendingVideoV2: () => {},
    downloadDouyinImages: async () => ({ ok: false }),
    findBrowser: () => null,
    safeFetchBuffer: async () => null,
    MAX_MEDIA_BYTES: 1024,
    MEDIA_FETCH_ALLOW_PORTS: [],
    acceptImageBuffer: () => true,
    sendImageToQQ: async () => ({}),
    looksLikeUnknownSendError: () => false,
    recordMediaSafe: () => {},
    confirmedMessageId: () => null,
    downloadDouyinVideo: async () => ({ ok: false }),
    browseBackendForV2: () => 'ego',
    douyinPlayCache: {},
    getXMediaViaFx: async () => ({ ok: false, kind: 'unavailable' }),
    handoffMediaToAgentV2: async () => {},
    xStatusId: () => 'x-status',
    sendXPhotosV2: async () => ({ sent: 0, total: 0, tried: 0, failed: [], albumUnconfirmed: 0 }),
    biliNoteIntroV2: () => {},
    sendXAlbumNoteV2: async () => {},
    fetchXVideoBuffer: async () => ({ ok: false }),
    ytdlpPlatform: (u) => {
      state.calls.ytdlpPlatform.push(u);
      return opts.ytdlpPlatform ? opts.ytdlpPlatform(u, state.calls.ytdlpPlatform.length) : null;
    },
    resolveCookiesFileFor: async () => ({ file: '' }),
    downloadXDirectBuffer: async () => ({ ok: false }),
    fetchVideoViaDyx: async (url, o) => {
      state.calls.fetchVideoViaDyx.push({ url, o });
      return opts.fetchVideoViaDyx ? opts.fetchVideoViaDyx(url, o) : { ok: false, error: 'mock dyx fail' };
    },
    videoDelivery: { release: () => {} },
    reportVideoJobFailure: async (arg) => { state.calls.reportVideoJobFailure.push(arg); },
    formatBiliDurV2: (s) => Math.round(s) + 's',
    gifDeliveryPolicy: () => ({}),
  };
  const workers = createVideoWorkers(deps);
  function args(url, itemExtra = {}, extra = {}) {
    return {
      key: 'test-key',
      item: { url, asGif: false, delivery: { id: 'd1' }, ...itemExtra },
      turn: null,
      source: 'src:source',
      claimResolved: () => true,
      fail: () => { state.fail++; },
      deferIfPaused: () => false,
      forgetRecent: () => {},
      ...extra,
    };
  }
  return { state, workers, args };
}

function writeFake(file, size) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(size, 7));
  return file;
}

try {
  await test('dyx 非B平台（YouTube）yt-dlp 静音成品直接进发送队列，不调用音轨探测', async () => {
    const url = 'https://www.youtube.com/watch?v=silent1';
    let ytFile = null;
    const { state, workers, args } = makeEnv({
      subdir: 't1',
      ytdlpPlatform: () => 'youtube',
      downloadWithYtDlp: async (u, o) => {
        ytFile = writeFake(path.join(o.dir, 'yt-silent.mp4'), 4096);
        return { ok: true, file: ytFile, bytes: 4096, title: 'Silent OK', uploader: 'up', durationSec: 5, sourceUrl: u, asGif: false };
      },
      probeVideoAudio: () => { throw new Error('non-bilibili must not probe audio'); },
      fetchVideoViaEgo: async () => ({ ok: false, error: 'should not fallback' }),
    });
    await workers.runDyxDownload(args(url));
    assert.equal(state.calls.downloadWithYtDlp.length, 1);
    assert.equal(state.calls.ytdlpPlatform.length, 1, 'platform check must run once');
    assert.equal(state.calls.probeVideoAudio.length, 0, 'non-bilibili must skip audio probe');
    assert.equal(state.fail, 0);
    assert.equal(state.ready.length, 1);
    const [key, kind, r] = state.ready[0];
    assert.equal(key, 'test-key');
    assert.equal(kind, 'dyx');
    assert.equal(r.file, state.ready[0][2].file);
    assert.notEqual(r.file, ytFile, 'sendable file is renamed to the unified platform_time_seq name');
    assert.match(path.basename(r.file), /^youtube_\d{8}-\d{6}_\d{2,}_watch\.mp4$/);
    assert.equal(r.asGif, false);
    assert.ok(fs.existsSync(r.file), 'silent file must be kept for sending');
    assert.equal(fs.existsSync(ytFile), false, 'old temp path is moved by rename');
  });

  await test('dyx 非B分支只做一次平台判定，第二次若返回 bilibili 也不触发不可达音轨探测', async () => {
    const url = 'https://example.com/watch/silent2';
    const seq = ['youtube', 'bilibili'];
    let ytFile = null;
    const { state, workers, args } = makeEnv({
      subdir: 't2',
      ytdlpPlatform: (u, n) => seq[Math.min(n - 1, seq.length - 1)],
      downloadWithYtDlp: async (u, o) => {
        ytFile = writeFake(path.join(o.dir, 'yt-seq.mp4'), 2048);
        return { ok: true, file: ytFile, bytes: 2048, title: 'Seq', uploader: 'up', durationSec: 3, sourceUrl: u, asGif: false };
      },
      probeVideoAudio: () => false,
    });
    await workers.runDyxDownload(args(url));
    assert.equal(state.calls.ytdlpPlatform.length, 1, 'platform must not be checked twice');
    assert.equal(state.calls.probeVideoAudio.length, 0, 'removed bilibili probe must not run');
    assert.equal(state.fail, 0);
    assert.equal(state.ready.length, 1);
    assert.notEqual(state.ready[0][2].file, ytFile);
    assert.match(path.basename(state.ready[0][2].file), /^other_\d{8}-\d{6}_\d{2,}_silent2\.mp4$/);
    assert.ok(fs.existsSync(state.ready[0][2].file));
  });

  await test('B站直连路径严格传 requireAudio=true 并保留 requireAudio 标记', async () => {
    const url = 'https://www.bilibili.com/video/BV1test3c';
    let file = null;
    const { state, workers, args } = makeEnv({
      subdir: 't3',
      downloadBiliVideo: async (u, o) => {
        file = writeFake(path.join(o.dir, 'bili-direct.mp4'), 8192);
        return { ok: true, file, bytes: 8192, title: 'B站视频', sourceUrl: u };
      },
    });
    await workers.runBiliDownload(args(url));
    assert.equal(state.calls.downloadBiliVideo.length, 1);
    assert.equal(state.calls.downloadBiliVideo[0].o.requireAudio, true);
    assert.equal(state.calls.downloadBiliVideo[0].o.preferQqAvc, true);
    assert.equal(state.fail, 0);
    assert.equal(state.ready.length, 1);
    const [key, kind, r] = state.ready[0];
    assert.equal(key, 'test-key');
    assert.equal(kind, 'bili');
    assert.equal(r.requireAudio, true);
    assert.equal(r.sourcePlatform, 'bili');
  });

  await test('B站回退链：yt-dlp 也要音轨，站点回退无声视频被拦下删除并提示', async () => {
    const url = 'https://www.bilibili.com/video/BV1test4';
    let silentFile = null;
    const { state, workers, args } = makeEnv({
      subdir: 't4',
      downloadBiliVideo: async () => ({ ok: false, stage: 'download', error: 'direct fail' }),
      downloadWithYtDlp: async () => ({ ok: false, stage: 'audio', error: 'yt-dlp no audio' }),
      fetchVideoViaEgo: async (u, o) => {
        silentFile = writeFake(path.join(o.dir, 'bili-silent.mp4'), 4096);
        return { ok: true, file: silentFile };
      },
      probeVideoMetaV2: () => ({ duration: 8 }),
      probeVideoAudio: () => false,
    });
    await workers.runBiliDownload(args(url));
    assert.equal(state.calls.downloadBiliVideo.length, 1);
    assert.equal(state.calls.downloadWithYtDlp.length, 1);
    assert.equal(state.calls.downloadWithYtDlp[0].o.requireAudio, true);
    assert.equal(state.calls.probeVideoAudio.length, 1);
    assert.equal(state.calls.probeVideoAudio[0].file, silentFile);
    assert.equal(state.fail, 1);
    assert.equal(state.ready.length, 0);
    assert.equal(fs.existsSync(silentFile), false, 'rejected silent file must be unlinked');
    assert.ok(state.sentToQQ.some((x) => String(x.msg).includes('没有取得可确认的音轨')), 'audio block notice expected');
  });

  await test('B站转 GIF 路径 requireAudio=false，站点回退无声也放行', async () => {
    const url = 'https://www.bilibili.com/video/BV1test5';
    let gifFile = null;
    const { state, workers, args } = makeEnv({
      subdir: 't5',
      downloadBiliVideo: async () => ({ ok: false, stage: 'download', error: 'direct fail' }),
      downloadWithYtDlp: async () => ({ ok: false, stage: 'audio', error: 'no audio' }),
      fetchVideoViaEgo: async (u, o) => {
        gifFile = writeFake(path.join(o.dir, 'bili-gif.mp4'), 4096);
        return { ok: true, file: gifFile };
      },
      probeVideoMetaV2: () => ({ duration: 4 }),
      probeVideoAudio: () => { throw new Error('asGif must not probe audio'); },
    });
    await workers.runBiliDownload(args(url, { asGif: true }));
    assert.equal(state.calls.downloadBiliVideo[0].o.requireAudio, false);
    assert.equal(state.calls.downloadWithYtDlp[0].o.requireAudio, false);
    assert.equal(state.calls.probeVideoAudio.length, 0);
    assert.equal(state.fail, 0);
    assert.equal(state.ready.length, 1);
    assert.equal(state.ready[0][2].asGif, true);
    assert.equal(state.ready[0][2].requireAudio, false);
  });

  await test('dyx 路径遇到 bilibili 平台不会进入非B yt-dlp 分支', async () => {
    const url = 'https://www.bilibili.com/video/BV1test6';
    const { state, workers, args } = makeEnv({
      subdir: 't6',
      ytdlpPlatform: () => 'bilibili',
      downloadWithYtDlp: async () => { throw new Error('bilibili must not use non-bilibili yt-dlp branch'); },
      fetchVideoViaEgo: async () => ({ ok: false, error: 'ego fail' }),
    });
    await workers.runDyxDownload(args(url));
    assert.equal(state.calls.ytdlpPlatform.length, 1);
    assert.equal(state.calls.downloadWithYtDlp.length, 0);
    assert.equal(state.fail, 1);
    assert.equal(state.ready.length, 0);
    assert.equal(state.calls.reportVideoJobFailure.length, 1);
  });
} finally {
  try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
}

for (const line of results) console.log(line);
console.log('test-four-3c: ' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exitCode = 1;
