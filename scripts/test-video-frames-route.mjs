import { resolveMediaFfmpegPath } from '../src/ffmpeg-path.js';
// 两个真实存在的文件供路径校验。转码调用由夹具拦截。
const fixtureConfig = process.execPath;
const fixtureEnv = process.argv[1];
const fallbackPath = resolveMediaFfmpegPath({}, {});
// 视频抽帧路由离线回归：只用合成数据、假下载器、假抽帧器，不联网、不启动 ffmpeg。
// 运行：node --test scripts/test-video-frames-route.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createConsoleRouter } from '../src/console/router.js';
import { registerVideoFramesRoutes } from '../src/media/video-frames-route.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpRoot = path.join(root, '.dispatch-tmp');
fs.mkdirSync(tmpRoot, { recursive: true });
const FRAME = Buffer.from('fake-grid-jpeg');
const DEFAULT_MAX = 12 * 1024 * 1024;

function createRoute(t, overrides = {}) {
  const stateDir = fs.mkdtempSync(path.join(tmpRoot, 'video-frames-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const calls = {
    validate: [], xDirect: [], xNumber: [], resolveCookies: [], douyin: [],
    download: [], dyx: [], grid: [], logs: [],
  };
  const cfg = overrides.cfg ?? { socialV2: { media: {}, voice: {} } };
  const baseDeps = {
    fs, path, env: {}, cfg, STATE_DIR: stateDir,
    VIDEO_DEFAULTS: { maxBytes: DEFAULT_MAX, frames: 9, cols: 3, rows: 3, tileWidth: 320 },
    validateFetchUrl: async (url) => { calls.validate.push(url); },
    isXStatusLinkV2: (url) => /^https:\/\/(?:www\.)?(?:x|twitter)\.com\/[^/]+\/status\/\d+$/.test(url),
    downloadXDirectBuffer: async (url, maxBytes) => { calls.xDirect.push({ url, maxBytes }); return { ok: false, error: 'x-direct-not-set' }; },
    xVideoNumber: (url) => { calls.xNumber.push(url); return 0; },
    resolveCookiesFileFor: async (url) => { calls.resolveCookies.push(url); return { file: '', via: '', count: 0 }; },
    isDouyinUrl: (url) => /(?:douyin\.com|iesdouyin\.com)/i.test(url),
    siteProfileKeyV2: () => 'douyin',
    findBrowser: () => '/fake/browser',
    browseBackendForV2: () => 'headless',
    douyinPlayCache: { marker: 'fake-cache' },
    downloadDouyinVideo: async (url, opts) => { calls.douyin.push({ url, opts }); return { ok: false, error: 'douyin-not-set' }; },
    downloadVideo: async (url, opts) => { calls.download.push({ url, opts }); return { ok: true, buffer: Buffer.from('default-video'), bytes: 13 }; },
    biliPartNumber: (url) => { const m = /[?&]p=(\d+)/.exec(url); return m ? Number(m[1]) : 1; },
    fetchVideoViaDyx: async (url, opts) => { calls.dyx.push({ url, opts }); return { ok: false }; },
    videoToFrameGrid: async (buffer, opts) => {
      calls.grid.push({ buffer, opts });
      return { ok: true, buffer: FRAME, mimeType: 'image/jpeg', duration: 12.5, frames: 9, note: 'fake-grid' };
    },
    log: (...args) => { calls.logs.push(args.join(' ')); },
  };
  const deps = { ...baseDeps, ...overrides };
  const router = createConsoleRouter();
  registerVideoFramesRoutes(router.on, deps);
  return { stateDir, calls, logs: calls.logs, cfg, deps, router };
}

async function post(router, body, { method = 'POST', pathname = '/api/media/video-frames' } = {}) {
  const sent = [];
  let bodyReads = 0;
  const matched = await router.dispatch({
    req: { method },
    url: new URL('http://127.0.0.1' + pathname),
    readBody: async () => { bodyReads += 1; return body; },
    sendJson: (obj, status = 200, meta = {}) => { sent.push({ obj, status, meta }); },
  });
  const first = sent[0] ?? null;
  return { matched, sent, bodyReads, status: first?.status ?? null, data: first?.obj ?? null, meta: first?.meta ?? null };
}

test('依赖显式注入：注册固定 POST 路径与处理器', () => {
  const registered = [];
  registerVideoFramesRoutes((method, routePath, handler) => registered.push({ method, routePath, handler }), { log: () => {} });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].method, 'POST');
  assert.equal(registered[0].routePath, '/api/media/video-frames');
  assert.equal(typeof registered[0].handler, 'function');
});

test('只拦截 POST /api/media/video-frames，其他方法与路径不匹配', async (t) => {
  const r = createRoute(t);
  const get = await post(r.router, { url: 'https://example.com/a.mp4' }, { method: 'GET' });
  assert.equal(get.matched, false);
  assert.deepEqual(get.sent, []);
  assert.equal(get.bodyReads, 0);
  const other = await post(r.router, { url: 'https://example.com/a.mp4' }, { pathname: '/api/media/video-frames-extra' });
  assert.equal(other.matched, false);
  assert.deepEqual(other.sent, []);
  const ok = await post(r.router, { url: 'https://example.com/a.mp4' });
  assert.equal(ok.matched, true);
  assert.equal(ok.status, 200);
  assert.equal(ok.bodyReads, 1);
  assert.equal(ok.sent.length, 1);
  assert.deepEqual(r.calls.validate, ['https://example.com/a.mp4']);
  assert.equal(r.calls.download.length, 1);
  assert.equal(r.calls.dyx.length, 0);
});

test('url 为空或纯空白返回 400，不校验地址也不取流', async (t) => {
  for (const body of [{}, { url: '' }, { url: '   ' }, null]) {
    const r = createRoute(t);
    const res = await post(r.router, body);
    assert.equal(res.status, 400);
    assert.equal(res.sent.length, 1);
    assert.deepEqual(res.data, { ok: false, error: 'url 不能为空' });
    assert.deepEqual(res.meta, {});
    assert.deepEqual(r.calls.validate, []);
    assert.deepEqual(r.calls.xDirect, []);
    assert.deepEqual(r.calls.download, []);
    assert.deepEqual(r.calls.grid, []);
  }
});

test('videoEnabled 为 false 时 403 且早于地址校验、cookie 校验和取流；空 url 仍先 400', async (t) => {
  const r = createRoute(t, {
    cfg: { socialV2: { media: { videoEnabled: false } } },
    validateFetchUrl: async () => { assert.fail('关闭时不应校验地址'); },
  });
  const res = await post(r.router, { url: 'https://example.com/v.mp4', cookiesFile: '/outside/ck.txt' });
  assert.equal(res.status, 403);
  assert.equal(res.sent.length, 1);
  assert.deepEqual(res.data, { ok: false, stage: 'frames', error: '视频抽帧已关闭' });
  assert.deepEqual(res.meta, {});
  assert.deepEqual(r.calls.download, []);
  assert.deepEqual(r.calls.grid, []);
  const empty = await post(r.router, { url: ' ' });
  assert.equal(empty.status, 400);
  assert.deepEqual(empty.data, { ok: false, error: 'url 不能为空' });
});

test('仅 videoEnabled === false 关闭抽帧', async (t) => {
  const r = createRoute(t, { cfg: { socialV2: { media: { videoEnabled: 0 } } } });
  const res = await post(r.router, { url: 'https://example.com/v.mp4' });
  assert.equal(res.status, 200);
  assert.equal(r.calls.download.length, 1);
});

test('validateFetchUrl 拒绝返回 400 并保留原因文案，不进入 cookie 校验与取流', async (t) => {
  const validated = [];
  const r = createRoute(t, {
    validateFetchUrl: async (url) => { validated.push(url); throw new Error('私有地址'); },
  });
  const res = await post(r.router, { url: '  http://127.0.0.1/x.mp4  ', cookiesFile: '/outside/ck.txt' });
  assert.equal(res.status, 400);
  assert.deepEqual(res.data, { ok: false, error: '地址被拒绝：私有地址' });
  assert.deepEqual(validated, ['http://127.0.0.1/x.mp4']);
  assert.deepEqual(r.calls.download, []);
  assert.deepEqual(r.calls.resolveCookies, []);
  const r2 = createRoute(t, { validateFetchUrl: async () => { throw 'blocked'; } });
  const res2 = await post(r2.router, { url: 'https://example.com/v.mp4' });
  assert.equal(res2.status, 400);
  assert.deepEqual(res2.data, { ok: false, error: '地址被拒绝：blocked' });
});

test('cookiesFile 只允许 state 目录内部路径，目录自身与同前缀兄弟目录都拒绝', async (t) => {
  const r = createRoute(t);
  const outside = path.join(r.stateDir + '-evil', 'ck.txt');
  for (const cookiesFile of [outside, path.dirname(r.stateDir), r.stateDir]) {
    const res = await post(r.router, { url: 'https://example.com/v.mp4', cookiesFile });
    assert.equal(res.status, 400);
    assert.deepEqual(res.data, { ok: false, error: 'cookiesFile 只允许用 state 目录下的文件' });
    assert.equal(r.calls.download.length, 0);
    assert.equal(r.calls.resolveCookies.length, 0);
  }
  const inside = path.join(r.stateDir, 'nested', '..', 'cookies.txt');
  const ok = await post(r.router, { url: 'https://example.com/v.mp4', cookiesFile: inside, cookiesFromBrowser: 'edge' });
  assert.equal(ok.status, 200);
  assert.equal(r.calls.download.length, 1);
  assert.equal(r.calls.resolveCookies.length, 0);
  assert.equal(r.calls.download[0].opts.cookiesFile, inside);
  assert.equal(r.calls.download[0].opts.cookiesFromBrowser, null);
});

test('未显式传 cookiesFile 时解析 cookie，成功或失败都按原样记录日志并传递', async (t) => {
  const resolved = [];
  const r = createRoute(t, {
    resolveCookiesFileFor: async (url) => { resolved.push(url); return { file: '/fake/state/cookies.txt', via: 'profile-export', count: 7 }; },
  });
  const res = await post(r.router, { url: 'https://example.com/v.mp4', cookiesFromBrowser: 'edge' });
  assert.equal(res.status, 200);
  assert.deepEqual(resolved, ['https://example.com/v.mp4']);
  assert.equal(r.calls.download[0].opts.cookiesFile, '/fake/state/cookies.txt');
  assert.equal(r.calls.download[0].opts.cookiesFromBrowser, null);
  assert.ok(r.logs.includes('[video] cookie 取自 profile-export（7 条）→ cookies.txt'));

  const r2 = createRoute(t, {
    resolveCookiesFileFor: async () => ({ file: '', error: '导出失败' }),
  });
  const res2 = await post(r2.router, { url: 'https://example.com/v.mp4', cookiesFromBrowser: 'edge' });
  assert.equal(res2.status, 200);
  assert.equal(r2.calls.download[0].opts.cookiesFile, undefined);
  assert.equal(r2.calls.download[0].opts.cookiesFromBrowser, 'edge');
  assert.ok(r2.logs.includes('[video] cookie 解析未成：导出失败'));
  assert.equal(r2.logs.some((line) => line.includes('cookie 取自')), false);
});

test('X 直链成功直接采用，不调用通用下载、抖音或第三方回退，也不解析 cookie', async (t) => {
  const xVideo = Buffer.from('synthetic-x-video-bytes');
  const args = [];
  const r = createRoute(t, {
    isXStatusLinkV2: () => true,
    downloadXDirectBuffer: async (url, maxBytes) => {
      args.push({ url, maxBytes });
      return { ok: true, kind: 'video', buffer: xVideo, bytes: xVideo.length, title: 'X 标题', note: 'X 备注', via: 'x-direct' };
    },
  });
  const target = 'https://x.com/fixture/status/123456789';
  const res = await post(r.router, { url: target, cookiesFile: path.join(r.stateDir, 'ck.txt') });
  assert.equal(res.status, 200);
  assert.deepEqual(args, [{ url: target, maxBytes: DEFAULT_MAX }]);
  assert.equal(r.calls.xNumber.length, 1);
  assert.deepEqual(r.calls.resolveCookies, []);
  assert.deepEqual(r.calls.download, []);
  assert.deepEqual(r.calls.douyin, []);
  assert.deepEqual(r.calls.dyx, []);
  assert.equal(r.calls.grid.length, 1);
  assert.equal(r.calls.grid[0].buffer, xVideo);
  assert.deepEqual(res.data, {
    ok: true, url: target, title: 'X 标题', duration: 12.5, frames: 9,
    note: 'fake-grid；X 备注', via: 'x-direct',
    image: { mimeType: 'image/jpeg', data: FRAME.toString('base64') },
  });
  assert.deepEqual(res.meta, {});
});

test('非 X 链接不调用 X 直链下载，也不读取分段序号', async (t) => {
  const r = createRoute(t);
  const res = await post(r.router, { url: 'https://example.com/v.mp4' });
  assert.equal(res.status, 200);
  assert.deepEqual(r.calls.xDirect, []);
  assert.deepEqual(r.calls.xNumber, []);
  assert.equal(r.calls.download.length, 1);
});

test('X 直链失败但不是无视频结果时回落通用下载', async (t) => {
  const r = createRoute(t, {
    isXStatusLinkV2: () => true,
    xVideoNumber: () => 0,
    downloadVideo: async () => ({ ok: true, buffer: Buffer.from('fallback-video'), bytes: 15 }),
  });
  const res = await post(r.router, { url: 'https://x.com/fixture/status/123456789' });
  assert.equal(res.status, 200);
  assert.equal(r.calls.xDirect.length, 1);
  assert.equal(r.calls.download.length, 0);
  assert.equal(r.calls.grid[0].buffer.toString(), 'fallback-video');
});

test('X 返回 photos 或 none 时不走通用下载、不解析 cookie、不回落代理，错误提示分档', async (t) => {
  for (const kind of ['photos', 'none']) {
    const r = createRoute(t, {
      isXStatusLinkV2: () => true,
      downloadXDirectBuffer: async () => ({ ok: false, kind }),
    });
    const res = await post(r.router, { url: 'https://x.com/fixture/status/123456789', cookiesFile: '' });
    assert.equal(res.status, 502);
    assert.deepEqual(res.meta, { safeError: true });
    assert.equal(r.calls.resolveCookies.length, 0);
    assert.deepEqual(r.calls.download, []);
    assert.deepEqual(r.calls.douyin, []);
    assert.deepEqual(r.calls.dyx, []);
    assert.deepEqual(r.calls.grid, []);
    const expected = kind === 'photos'
      ? '这条是图片或图集，可以用 qq_gallery_fetch 获取'
      : '这条 X 推文没有返回公开媒体';
    assert.deepEqual(res.data, { ok: false, stage: 'download', error: expected, authIssue: false });
  }
});

test('X 直链成功优先于抖音分流', async (t) => {
  const r = createRoute(t, {
    isXStatusLinkV2: () => true,
    xVideoNumber: () => 0,
    isDouyinUrl: () => true,
    downloadXDirectBuffer: async () => ({ ok: true, buffer: Buffer.from('x-buf'), bytes: 5 }),
    downloadDouyinVideo: async () => { assert.fail('X 直链成功时不应走抖音'); },
  });
  const res = await post(r.router, { url: 'https://x.com/fixture/status/1' });
  assert.equal(res.status, 200);
  assert.deepEqual(r.calls.douyin, []);
  assert.deepEqual(r.calls.download, []);
  assert.equal(r.calls.grid[0].buffer.toString(), 'x-buf');
});

test('指定 X 视频序号下载失败不回落第三方代理，提示指定视频且 authIssue 独立计算', async (t) => {
  const r = createRoute(t, {
    isXStatusLinkV2: () => true,
    xVideoNumber: () => 2,
    downloadVideo: async () => ({ ok: false, error: 'requires login' }),
  });
  const res = await post(r.router, { url: 'https://x.com/fixture/status/123456789/video/2' });
  assert.equal(res.status, 502);
  assert.deepEqual(res.meta, { safeError: true });
  assert.deepEqual(res.data, { ok: false, stage: 'download', error: '没有取到链接指定的 X 视频', authIssue: true });
  assert.deepEqual(r.calls.dyx, []);
  assert.deepEqual(r.calls.grid, []);
});

test('通用下载返回 images 时提示使用图集工具', async (t) => {
  const r = createRoute(t, { downloadVideo: async () => ({ ok: false, kind: 'images', error: 'not a video' }) });
  const res = await post(r.router, { url: 'https://example.com/post' });
  assert.equal(res.status, 502);
  assert.equal(res.data.error, '这条是图片或图集，可以用 qq_gallery_fetch 获取');
  assert.equal(res.data.authIssue, false);
  assert.equal(r.calls.dyx.length, 1);
});

test('抖音走专用取流：透传浏览器、ego、缓存、cookie、profile、上限、超时与进度日志', async (t) => {
  const cache = { id: 'play-cache' };
  const seen = [];
  const progress = [];
  const egoArgs = [];
  const r = createRoute(t, {
    douyinPlayCache: cache,
    findBrowser: () => '/fake/chrome',
    browseBackendForV2: (url, cfg) => { egoArgs.push({ url, cfg }); return 'ego'; },
    siteProfileKeyV2: () => 'douyin-key',
    resolveCookiesFileFor: async () => ({ file: '/fake/state/ck.txt', via: 'profile', count: 2 }),
    downloadDouyinVideo: async (url, opts) => {
      seen.push({ url, opts });
      opts.onStep('step-one');
      return { ok: true, buffer: Buffer.from('douyin-video'), bytes: 12, via: 'dy-direct', title: '抖音标题', note: '抖音备注' };
    },
    videoToFrameGrid: async (buffer, opts) => {
      progress.push({ buffer, opts });
      return { ok: true, buffer: FRAME, mimeType: 'image/jpeg', duration: 5, frames: 4, note: 'grid' };
    },
  });
  const target = 'https://www.douyin.com/video/1';
  const res = await post(r.router, { url: target, browseTimeoutMs: '1500' });
  assert.equal(res.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, target);
  const opts = seen[0].opts;
  assert.equal(opts.browser, '/fake/chrome');
  assert.equal(opts.ego, true);
  assert.equal(opts.cache, cache);
  assert.equal(opts.cookiesFile, '/fake/state/ck.txt');
  assert.equal(opts.profileDir, path.join(r.stateDir, 'wb-profile-douyin-key'));
  assert.equal(opts.maxBytes, DEFAULT_MAX);
  assert.equal(opts.browseTimeoutMs, 1500);
  assert.equal(typeof opts.onStep, 'function');
  assert.deepEqual(egoArgs, [{ url: target, cfg: r.cfg }]);
  assert.deepEqual(r.calls.download, []);
  assert.deepEqual(r.calls.dyx, []);
  assert.ok(r.logs.includes('[video/dy] step-one'));
  assert.ok(r.logs.includes('[video] cookie 取自 profile（2 条）→ ck.txt'));
  assert.ok(r.logs.some((line) => line.startsWith('[video] 抖音路径开工 target=') && line.includes('ck=ck.txt') && line.includes('profile=wb-profile-douyin-key')));
  assert.ok(r.logs.some((line) => line.startsWith('[video] 抖音返回 ok=true via=dy-direct bytes=12')));
  assert.ok(r.logs.some((line) => line.includes('抖音直链取流成功（via=dy-direct）12 字节')));
  assert.equal(progress.length, 1);
  assert.equal(progress[0].buffer.toString(), 'douyin-video');
  assert.deepEqual(res.data, {
    ok: true, url: target, title: '抖音标题', duration: 5, frames: 4,
    note: 'grid；抖音备注', via: 'dy-direct',
    image: { mimeType: 'image/jpeg', data: FRAME.toString('base64') },
  });
});

test('抖音显式 cookiesFile 优先，browseTimeoutMs 缺失或 0 为 undefined，headless 与 profile 名按注入值', async (t) => {
  const seen = [];
  let egoArgs = null;
  const r = createRoute(t, {
    isDouyinUrl: () => true,
    siteProfileKeyV2: () => 'dy-extra',
    browseBackendForV2: (url, cfg) => { egoArgs = { url, cfg }; return 'headless'; },
    downloadDouyinVideo: async (url, opts) => { seen.push(opts); return { ok: true, buffer: Buffer.from('dy'), bytes: 2 }; },
  });
  const ck = path.join(r.stateDir, 'sub', 'cookies.txt');
  const res = await post(r.router, { url: 'https://v.douyin.com/abc/', cookiesFile: ck, cookiesFromBrowser: 'edge' });
  assert.equal(res.status, 200);
  assert.equal(r.calls.resolveCookies.length, 0);
  assert.equal(seen[0].cookiesFile, ck);
  assert.equal(seen[0].ego, false);
  assert.equal(seen[0].profileDir, path.join(r.stateDir, 'wb-profile-dy-extra'));
  assert.equal(seen[0].browseTimeoutMs, undefined);
  assert.equal(seen[0].maxBytes, DEFAULT_MAX);
  assert.deepEqual(egoArgs, { url: 'https://v.douyin.com/abc/', cfg: r.cfg });
  await post(r.router, { url: 'https://v.douyin.com/abc/', browseTimeoutMs: 0 });
  assert.equal(seen[1].browseTimeoutMs, undefined);
  await post(r.router, { url: 'https://v.douyin.com/abc/', browseTimeoutMs: 3600 });
  assert.equal(seen[2].browseTimeoutMs, 3600);
});

test('抖音取流抛异常被捕获为下载失败，不适用通用下载也不回落第三方代理', async (t) => {
  const r = createRoute(t, {
    downloadDouyinVideo: async () => { throw new Error('dy boom'); },
  });
  const res = await post(r.router, { url: 'https://www.douyin.com/video/1' });
  assert.equal(res.status, 502);
  assert.deepEqual(res.meta, { safeError: true });
  assert.deepEqual(res.data, { ok: false, stage: 'download', error: '没有从来源站取到可用的视频流', authIssue: false });
  assert.ok(r.logs.some((line) => line.startsWith('[video] 抖音取流抛异常：') && line.includes('dy boom')));
  assert.ok(r.logs.includes('[video] 抽帧兜底异常：') === false);
  assert.ok(r.logs.some((line) => line.startsWith('[video] 抖音路径开工 target=') && line.includes('ck=(无)') && line.includes('profile=wb-profile-douyin')));
  assert.deepEqual(r.calls.download, []);
  assert.deepEqual(r.calls.dyx, []);
  assert.deepEqual(r.calls.grid, []);
});

test('抖音下载失败含登录/权限关键词时 authIssue 为 true 并返回权限提示', async (t) => {
  const r = createRoute(t, { downloadDouyinVideo: async () => ({ ok: false, error: '该视频需要登录后观看' }) });
  const res = await post(r.router, { url: 'https://www.douyin.com/video/1' });
  assert.equal(res.status, 502);
  assert.deepEqual(res.meta, { safeError: true });
  assert.deepEqual(res.data, {
    ok: false, stage: 'download',
    error: '没有取到视频流，来源站可能要求有效登录或观看权限', authIssue: true,
  });
});

test('通用下载参数、cookiesFromBrowser 与抽帧选项按原优先级整理', async (t) => {
  const cfg = {
    socialV2: {
      media: {
        videoEnabled: true, videoMaxBytes: 20 * 1024 * 1024, videoFrames: 6, videoMaxSeconds: 8,
        videoCols: 4, videoRows: 2, videoTileWidth: 480, videoTmpDir: '/fake/tmp', ytdlpPath: '/fake/yt-dlp',
      },
      voice: { ffmpegPath: fixtureConfig },
    },
  };
  const args = [];
  const gridArgs = [];
  const r = createRoute(t, {
    cfg,
    env: { FFMPEG_PATH: fixtureEnv },
    downloadVideo: async (url, opts) => { args.push(opts); return { ok: true, buffer: Buffer.from('video'), bytes: 5, title: 't', note: 'n', via: 'v' }; },
    videoToFrameGrid: async (buffer, opts) => { gridArgs.push({ buffer, opts }); return { ok: true, buffer: Buffer.from('img'), mimeType: 'image/png', duration: 3, frames: 6, note: 'g' }; },
  });
  const target = 'https://example.com/v.mp4';
  const res = await post(r.router, { url: target, maxBytes: 5 * 1024 * 1024, maxHeight: 720, frames: 3, maxSeconds: 5, cookiesFromBrowser: 'edge' });
  assert.equal(res.status, 200);
  assert.deepEqual(args[0], {
    ytdlpPath: '/fake/yt-dlp',
    ffmpegPath: fixtureConfig,
    maxBytes: 5 * 1024 * 1024,
    maxHeight: 720,
    cookiesFromBrowser: 'edge',
    cookiesFile: undefined,
  });
  assert.deepEqual(gridArgs[0].opts, {
    frames: 3, maxSeconds: 5, cols: 4, rows: 2, tileWidth: 480,
    maxBytes: 5 * 1024 * 1024, tmpDir: '/fake/tmp', ffmpegPath: fixtureConfig,
  });
  assert.equal(gridArgs[0].buffer.toString(), 'video');
  assert.deepEqual(res.data, {
    ok: true, url: target, title: 't', duration: 3, frames: 6,
    note: 'g；n', via: 'v',
    image: { mimeType: 'image/png', data: Buffer.from('img').toString('base64') },
  });
});

test('抽帧选项忽略 undefined、null、空字符串但保留 0，nullish 才回落配置默认值', async (t) => {
  const r = createRoute(t, {
    cfg: { socialV2: { media: { videoFrames: 5, videoMaxSeconds: 7, videoCols: 0, videoRows: '', videoTileWidth: null }, voice: {} } },
  });
  const res = await post(r.router, { url: 'https://example.com/v.mp4', frames: 0 });
  assert.equal(res.status, 200);
  assert.deepEqual(r.calls.grid[0].opts, { frames: 0, maxSeconds: 7, cols: 0, maxBytes: DEFAULT_MAX, ffmpegPath: fallbackPath });
  assert.equal(r.calls.grid[0].opts.ffmpegPath, fallbackPath);
  assert.equal(r.calls.download[0].opts.ffmpegPath, fallbackPath);

  const r2 = createRoute(t, { cfg: { socialV2: { media: { videoFrames: 5 } } } });
  await post(r2.router, { url: 'https://example.com/v.mp4', frames: '' });
  assert.equal('frames' in r2.calls.grid[0].opts, false);
  await post(r2.router, { url: 'https://example.com/v.mp4', frames: null });
  assert.equal(r2.calls.grid[1].opts.frames, 5);
});

test('maxBytes 至少 1MB、取配置与调用方较小值并以抽帧硬顶为上限', async (t) => {
  const cases = [
    { md: {}, body: {}, want: DEFAULT_MAX },
    { md: { videoMaxBytes: 100 }, body: {}, want: 1024 * 1024 },
    { md: { videoMaxBytes: 20 * 1024 * 1024 }, body: { maxBytes: 5 * 1024 * 1024 }, want: 5 * 1024 * 1024 },
    { md: { videoMaxBytes: 20 * 1024 * 1024 }, body: { maxBytes: 50 * 1024 * 1024 }, want: 20 * 1024 * 1024 },
    { md: { videoMaxBytes: 20 * 1024 * 1024 }, body: { maxBytes: 10 }, want: 1024 * 1024 },
    { md: { videoMaxBytes: 20 * 1024 * 1024 }, body: { maxBytes: 'abc' }, want: 20 * 1024 * 1024 },
    { md: { videoMaxBytes: '1048576' }, body: {}, want: 1024 * 1024 },
  ];
  for (const c of cases) {
    const args = [];
    const r = createRoute(t, {
      cfg: { socialV2: { media: c.md } },
      downloadVideo: async (url, opts) => { args.push(opts); return { ok: true, buffer: Buffer.from('v'), bytes: 1 }; },
    });
    const res = await post(r.router, { url: 'https://example.com/v.mp4', ...c.body });
    assert.equal(res.status, 200);
    assert.equal(args[0].maxBytes, c.want);
    assert.equal(r.calls.grid[0].opts.maxBytes, c.want);
  }
  const r2 = createRoute(t, {
    VIDEO_DEFAULTS: { maxBytes: 100 },
    downloadVideo: async () => ({ ok: true, buffer: Buffer.from('v'), bytes: 1 }),
  });
  await post(r2.router, { url: 'https://example.com/v.mp4' });
  assert.equal(r2.calls.grid[0].opts.maxBytes, 1024 * 1024);
  const r3 = createRoute(t, {
    cfg: { socialV2: { media: { videoMaxBytes: 'not-a-number' } } },
    VIDEO_DEFAULTS: { maxBytes: 2 * 1024 * 1024 },
    downloadVideo: async () => ({ ok: true, buffer: Buffer.from('v'), bytes: 1 }),
  });
  await post(r3.router, { url: 'https://example.com/v.mp4' });
  assert.equal(r3.calls.grid[0].opts.maxBytes, 2 * 1024 * 1024);
});

test('X 直链下载同样受 maxBytes 上限约束', async (t) => {
  const args = [];
  const r = createRoute(t, {
    cfg: { socialV2: { media: { videoMaxBytes: 20 * 1024 * 1024 } } },
    isXStatusLinkV2: () => true,
    xVideoNumber: () => 0,
    downloadXDirectBuffer: async (url, maxBytes) => {
      args.push(maxBytes);
      return { ok: true, buffer: Buffer.from('x'), bytes: 1 };
    },
  });
  const res = await post(r.router, { url: 'https://x.com/fixture/status/1', maxBytes: 2 * 1024 * 1024 });
  assert.equal(res.status, 200);
  assert.deepEqual(args, [2 * 1024 * 1024]);
  assert.equal(r.calls.grid[0].opts.maxBytes, 2 * 1024 * 1024);
});

test('ffmpegPath 优先级：配置 > 环境变量 > 自带或 PATH，并同步传给下载与抽帧', async (t) => {
  const seen = [];
  const grid = [];
  const mk = (cfg, env) => createRoute(t, {
    cfg: { socialV2: { media: {}, ...cfg } },
    env,
    downloadVideo: async (url, opts) => { seen.push(opts.ffmpegPath); return { ok: true, buffer: Buffer.from('v'), bytes: 1 }; },
    videoToFrameGrid: async (buffer, opts) => { grid.push(opts); return { ok: true, buffer: Buffer.from('i'), mimeType: 'image/jpeg' }; },
  });
  const a = mk({ voice: { ffmpegPath: fixtureConfig } }, { FFMPEG_PATH: fixtureEnv });
  await post(a.router, { url: 'https://example.com/v.mp4' });
  const b = mk({ voice: { ffmpegPath: fixtureConfig } }, {});
  await post(b.router, { url: 'https://example.com/v.mp4' });
  const c = mk({ voice: {} }, {});
  await post(c.router, { url: 'https://example.com/v.mp4' });
  assert.deepEqual(seen, [fixtureConfig, fixtureConfig, fallbackPath]);
  assert.equal(grid[0].ffmpegPath, fixtureConfig);
  assert.equal(grid[1].ffmpegPath, fixtureConfig);
  assert.equal(grid[2].ffmpegPath, fallbackPath);
});

test('通用下载失败时回落第三方代理一次，读取并清理缓存文件后采用结果', async (t) => {
  const dyxArgs = [];
  let fbFile = '';
  const r = createRoute(t, {
    downloadVideo: async () => ({ ok: false, error: 'yt-dlp failed' }),
    fetchVideoViaDyx: async (url, opts) => {
      dyxArgs.push({ url, opts });
      fs.mkdirSync(opts.dir, { recursive: true });
      fbFile = path.join(opts.dir, 'fb.mp4');
      fs.writeFileSync(fbFile, Buffer.alloc(5000, 7));
      opts.log('proxy-step');
      return { ok: true, file: fbFile };
    },
  });
  const target = 'https://www.bilibili.com/video/BV1test?p=1';
  const res = await post(r.router, { url: target });
  assert.equal(res.status, 200);
  assert.equal(dyxArgs.length, 1);
  assert.equal(dyxArgs[0].url, target);
  assert.equal(dyxArgs[0].opts.dir, path.join(r.stateDir, 'gallery-cache'));
  assert.equal(dyxArgs[0].opts.maxBytes, DEFAULT_MAX);
  assert.equal(dyxArgs[0].opts.downloadMs, 180000);
  assert.equal(typeof dyxArgs[0].opts.log, 'function');
  assert.equal(fs.existsSync(fbFile), false);
  assert.ok(r.logs.includes('[video/fb] proxy-step'));
  assert.ok(r.logs.some((line) => line.startsWith('[video] 抽帧兜底成功：第三方站代理 ')));
  assert.equal(r.calls.grid.length, 1);
  assert.equal(r.calls.grid[0].buffer.length, 5000);
  assert.deepEqual(r.calls.grid[0].buffer, Buffer.alloc(5000, 7));
  assert.deepEqual(res.data, {
    ok: true, url: target, title: '', duration: 12.5, frames: 9,
    note: 'fake-grid；yt-dlp 没拿到，改走第三方站代理', via: 'dyx',
    image: { mimeType: 'image/jpeg', data: FRAME.toString('base64') },
  });
});

test('第三方代理文件恰为 4096 字节或超过 maxBytes 不采用，但仍清理缓存文件', async (t) => {
  for (const size of [4096, 1024 * 1024 + 1]) {
    let fbFile = '';
    let seenOpts = null;
    const r = createRoute(t, {
      cfg: { socialV2: { media: { videoMaxBytes: 1024 * 1024 } } },
      downloadVideo: async () => ({ ok: false, error: 'yt-dlp failed' }),
      fetchVideoViaDyx: async (url, opts) => {
        seenOpts = opts;
        fs.mkdirSync(opts.dir, { recursive: true });
        fbFile = path.join(opts.dir, 'fb-' + size + '.mp4');
        fs.writeFileSync(fbFile, Buffer.alloc(size, 1));
        return { ok: true, file: fbFile };
      },
    });
    const res = await post(r.router, { url: 'https://example.com/v.mp4' });
    assert.equal(res.status, 502);
    assert.equal(res.data.stage, 'download');
    assert.ok(seenOpts);
    assert.equal(seenOpts.maxBytes, 1024 * 1024);
    assert.equal(fs.existsSync(fbFile), false);
    assert.deepEqual(r.calls.grid, []);
    assert.equal(r.logs.some((line) => line.includes('抽帧兜底成功')), false);
  }
});

test('第三方代理返回不存在的文件时保持下载失败，不读取也不生成帧图', async (t) => {
  const r = createRoute(t, {
    downloadVideo: async () => ({ ok: false, error: 'yt-dlp failed' }),
    fetchVideoViaDyx: async (url, opts) => ({ ok: true, file: path.join(opts.dir, 'missing.mp4') }),
  });
  const res = await post(r.router, { url: 'https://example.com/v.mp4' });
  assert.equal(res.status, 502);
  assert.deepEqual(res.data, { ok: false, stage: 'download', error: '没有从来源站取到可用的视频流', authIssue: false });
  assert.deepEqual(r.calls.grid, []);
  assert.equal(r.logs.some((line) => line.includes('抽帧兜底成功')), false);
});

test('第三方代理异常只记日志，仍按原下载失败返回 502', async (t) => {
  const r = createRoute(t, {
    downloadVideo: async () => ({ ok: false, error: 'timeout' }),
    fetchVideoViaDyx: async () => { throw new Error('proxy down'); },
  });
  const res = await post(r.router, { url: 'https://example.com/v.mp4' });
  assert.equal(res.status, 502);
  assert.deepEqual(res.meta, { safeError: true });
  assert.deepEqual(res.data, { ok: false, stage: 'download', error: '下载视频超时', authIssue: false });
  assert.ok(r.logs.includes('[video] 抽帧兜底异常：proxy down'));
});

test('指定 X 视频、X 无视频、B 站多 P 与抖音失败均不回落第三方代理；B 站第 1 P 与无 P 允许回落', async (t) => {
  let r = createRoute(t, {
    isXStatusLinkV2: () => true,
    xVideoNumber: () => 2,
    downloadXDirectBuffer: async () => ({ ok: false }),
    downloadVideo: async () => ({ ok: false, error: 'x fail' }),
  });
  await post(r.router, { url: 'https://x.com/fixture/status/1234' });
  assert.equal(r.calls.dyx.length, 0);

  r = createRoute(t, {
    isXStatusLinkV2: () => true,
    downloadXDirectBuffer: async () => ({ ok: false, kind: 'photos' }),
  });
  await post(r.router, { url: 'https://x.com/fixture/status/1234' });
  assert.equal(r.calls.dyx.length, 0);

  r = createRoute(t, { downloadVideo: async () => ({ ok: false, error: 'bili fail' }) });
  await post(r.router, { url: 'https://www.bilibili.com/video/BV1test?p=2' });
  assert.equal(r.calls.dyx.length, 0);

  r = createRoute(t, { downloadVideo: async () => ({ ok: false, error: 'bili fail' }) });
  await post(r.router, { url: 'https://www.bilibili.com/video/BV1test?p=1' });
  assert.equal(r.calls.dyx.length, 1);

  r = createRoute(t, { downloadVideo: async () => ({ ok: false, error: 'bili fail' }) });
  await post(r.router, { url: 'https://www.bilibili.com/video/BV1test' });
  assert.equal(r.calls.dyx.length, 1);

  r = createRoute(t, { downloadDouyinVideo: async () => ({ ok: false, error: 'dy fail' }) });
  await post(r.router, { url: 'https://www.douyin.com/video/1' });
  assert.equal(r.calls.dyx.length, 0);
});

test('下载失败提示按图片、登录权限、超限、超时与通用原因分档，内部错误只进日志', async (t) => {
  const cases = [
    { error: 'requires login', want: '没有取到视频流，来源站可能要求有效登录或观看权限', auth: true },
    { error: 'video is private', want: '没有取到视频流，来源站可能要求有效登录或观看权限', auth: true },
    { error: 'account suspended', want: '没有取到视频流，来源站可能要求有效登录或观看权限', auth: true },
    { error: '文件超过大小限制', want: '视频超过抽帧下载上限', auth: false },
    { error: 'video too large', want: '视频超过抽帧下载上限', auth: false },
    { error: 'request timeout', want: '下载视频超时', auth: false },
    { error: 'timed out', want: '下载视频超时', auth: false },
    { error: '连接超时', want: '下载视频超时', auth: false },
    { error: 'unknown failure', want: '没有从来源站取到可用的视频流', auth: false },
    { error: '', want: '没有从来源站取到可用的视频流', auth: false },
  ];
  for (const c of cases) {
    const r = createRoute(t, { downloadVideo: async () => ({ ok: false, error: c.error }) });
    const target = 'https://example.com/v.mp4';
    const res = await post(r.router, { url: target });
    assert.equal(res.status, 502);
    assert.deepEqual(res.meta, { safeError: true });
    assert.deepEqual(res.data, { ok: false, stage: 'download', error: c.want, authIssue: c.auth });
    assert.deepEqual(r.calls.grid, []);
    assert.ok(r.logs.includes('[video] 下载失败 ' + target + '：' + (c.error || '未知错误')));
    assert.equal(JSON.stringify(res.data).includes('unknown failure'), false);
  }
});

test('抽帧失败返回 502 stage=frames，ffmpeg 错误与普通解码错误分档且不泄漏内部错误', async (t) => {
  const cases = [
    { error: 'ffmpeg exited with code 1', want: 'FFmpeg 未能解码或生成帧图' },
    { error: 'moov atom not found', want: '取得的视频无法生成帧图' },
    { error: '', want: '取得的视频无法生成帧图' },
    { error: undefined, want: '取得的视频无法生成帧图' },
  ];
  for (const c of cases) {
    const r = createRoute(t, {
      downloadVideo: async () => ({ ok: true, buffer: Buffer.from('v'), bytes: 1 }),
      videoToFrameGrid: async () => ({ ok: false, error: c.error }),
    });
    const target = 'https://example.com/v.mp4';
    const res = await post(r.router, { url: target });
    assert.equal(res.status, 502);
    assert.deepEqual(res.meta, { safeError: true });
    assert.deepEqual(res.data, { ok: false, stage: 'frames', error: c.want });
    assert.equal(JSON.stringify(res.data).includes('moov'), false);
    assert.ok(r.logs.includes('[video] 抽帧失败 ' + target + '：' + (c.error || '未知错误')));
  }
});

test('成功响应缺失可选字段时以空串或 null 补齐，url 使用 trim 后目标', async (t) => {
  const r = createRoute(t, {
    downloadVideo: async () => ({ ok: true, buffer: Buffer.from('v'), bytes: 1 }),
    videoToFrameGrid: async () => ({ ok: true, buffer: Buffer.from('jpeg'), mimeType: 'image/jpeg', note: '仅网格备注' }),
  });
  const res = await post(r.router, { url: ' https://example.com/v.mp4 ' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.meta, {});
  assert.deepEqual(r.calls.validate, ['https://example.com/v.mp4']);
  assert.deepEqual(res.data, {
    ok: true, url: 'https://example.com/v.mp4', title: '', duration: null, frames: null,
    note: '仅网格备注', via: '',
    image: { mimeType: 'image/jpeg', data: Buffer.from('jpeg').toString('base64') },
  });
  assert.ok(r.logs.includes('[video] 抽帧成功 1 字节 → 仅网格备注'));
});

test('抽帧备注与下载备注都缺失时备注为空串', async (t) => {
  const r = createRoute(t, {
    downloadVideo: async () => ({ ok: true, buffer: Buffer.from('v'), bytes: 1, title: 'T', via: 'V' }),
    videoToFrameGrid: async () => ({ ok: true, buffer: Buffer.from('jpeg'), mimeType: 'image/png' }),
  });
  const res = await post(r.router, { url: 'https://example.com/v.mp4' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data, {
    ok: true, url: 'https://example.com/v.mp4', title: 'T', duration: null, frames: null,
    note: '', via: 'V',
    image: { mimeType: 'image/png', data: Buffer.from('jpeg').toString('base64') },
  });
});

test('通用下载抛异常保持原语义向上抛出，不发送成功或 502 回执', async (t) => {
  const r = createRoute(t, { downloadVideo: async () => { throw new Error('network boom'); } });
  const sent = [];
  await assert.rejects(() => r.router.dispatch({
    req: { method: 'POST' },
    url: new URL('http://127.0.0.1/api/media/video-frames'),
    readBody: async () => ({ url: 'https://example.com/v.mp4' }),
    sendJson: (obj, status) => { sent.push({ obj, status }); },
  }), /network boom/);
  assert.deepEqual(sent, []);
  assert.deepEqual(r.calls.grid, []);
  assert.deepEqual(r.calls.dyx, []);
});

test('抽帧器抛异常向上抛出，不伪造失败回执', async (t) => {
  const r = createRoute(t, {
    downloadVideo: async () => ({ ok: true, buffer: Buffer.from('v'), bytes: 1 }),
    videoToFrameGrid: async () => { throw new Error('grid exploded'); },
  });
  const sent = [];
  await assert.rejects(() => r.router.dispatch({
    req: { method: 'POST' },
    url: new URL('http://127.0.0.1/api/media/video-frames'),
    readBody: async () => ({ url: 'https://example.com/v.mp4' }),
    sendJson: (obj, status) => { sent.push({ obj, status }); },
  }), /grid exploded/);
  assert.deepEqual(sent, []);
});
