// POST /api/media/gallery 离线路由回归。
// 只加载 src/console/gallery.js 与冻结的 src/console/router.js；所有网络、下载、QQ 发送与文件 I/O 均用合成夹具。
// 跑法：node --test scripts/test-gallery-routes.mjs
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createConsoleRouter } from '../src/console/router.js';
import { registerGalleryRoutes } from '../src/console/gallery.js';
import { createVideoDeliveryTracker, videoSourceId } from '../src/video-delivery.js';

const KEY = 'group:456';
const IMAGE_URL = 'https://pbs.twimg.com/media/fixture1.jpg';
const IMAGE_URL_2 = 'https://pbs.twimg.com/media/fixture2.jpg';
const VIDEO_URL = 'https://video.twimg.com/tweet_video/fixture.mp4';
const X_POST = 'https://x.com/fixture/status/1234567890123';
const X_VIDEO_2 = X_POST + '/video/2';
const OTHER_POST = 'https://example.com/post/42';
const GALLERY_PATH = '/api/media/gallery';
const IMAGE_BYTES = Buffer.concat([Buffer.from('JPEGIMG'), Buffer.alloc(16, 2)]);
const VIDEO_BYTES = Buffer.concat([Buffer.from('VIDEOHDR'), Buffer.alloc(16, 3)]);
const X_STATUS_RE = /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/[^/?#]+\/status\/\d{8,25}/i;

function makeFileSystem(initial = {}) {
  const files = new Map();
  for (const [name, content] of Object.entries(initial)) {
    files.set(name, Buffer.isBuffer(content) ? content : Buffer.from(String(content)));
  }
  const reads = [];
  const unlinks = [];
  let unlinkFailure = null;
  const fs = {
    readFileSync(file) {
      reads.push(file);
      if (!files.has(file)) throw new Error('ENOENT: ' + file);
      return files.get(file);
    },
    unlinkSync(file) {
      unlinks.push(file);
      if (unlinkFailure) throw unlinkFailure;
      files.delete(file);
    },
  };
  return { fs, files, reads, unlinks, failUnlinks(error) { unlinkFailure = error; } };
}

function createFixture(options = {}) {
  const disk = makeFileSystem(options.files ?? {});
  const calls = {
    agentTokenOk: [], validateFetchUrl: [], isXStatusLinkV2: [], xStatusIdOfV2: [], xVideoNumber: [],
    xVideoType: [], getXVideoViaFx: [], pickVideoUrlByHead: [], xTweetMediaEgo: [], fetchGallery: [],
    downloadGalleryUrls: [], downloadWithYtDlp: [], biliPythonPath: 0, resolveCookiesFileFor: [],
    canonicalV2Key: [], albumImageHash: [], albumSummary: [], albumBegin: [],
    sendVideoToQQ: [], sendAlbumImage: [], looksLikeVideoBuffer: [], log: [], readBody: 0,
  };
  const responses = [];
  const logs = [];
  const events = [];
  const state = { mode: options.mode ?? 'chat', validToken: options.validToken ?? 'token-ok', validateError: options.validateError ?? null };
  const handlers = {};
  for (const name of ['getXVideoViaFx', 'pickVideoUrlByHead', 'sendVideoToQQ', 'sendAlbumImage', 'fetchGallery', 'downloadGalleryUrls', 'downloadWithYtDlp', 'xTweetMediaEgo', 'resolveCookiesFileFor']) {
    if (typeof options[name] === 'function') handlers[name] = options[name];
  }
  const config = options.cfg ?? { socialV2: { voice: { ffmpegPath: 'ffmpeg-from-cfg' } } };
  const env = options.env ?? {};
  const stateDir = options.stateDir ?? path.join(os.tmpdir(), 'qq-gallery-route-state-fixture');
  const videoDelivery = options.videoDelivery ?? {
    albumImageHash(scope, albumId, src) {
      calls.albumImageHash.push([scope, albumId, src]);
      events.push('hash');
      return 'hash:' + src;
    },
    albumSummary(scope, albumId) {
      calls.albumSummary.push([scope, albumId]);
      events.push('summary');
      return { total: options.summaryTotal ?? 0 };
    },
    albumBegin(scope, albumId, beginOptions) {
      calls.albumBegin.push([scope, albumId, beginOptions]);
      events.push('begin');
      return null;
    },
  };
  const deps = {
    getXMediaViaFx: options.getXMediaViaFx,
    fs: disk.fs,
    path,
    env,
    stateDir,
    cfg: config,
    get currentMode() { return state.mode; },
    agentTokenOk(key, token) {
      calls.agentTokenOk.push([key, token]);
      return typeof options.agentTokenOk === 'function' ? options.agentTokenOk(key, token) : token === state.validToken;
    },
    async validateFetchUrl(target) {
      calls.validateFetchUrl.push(target);
      if (state.validateError) throw state.validateError;
      return new URL(target);
    },
    isXStatusLinkV2(target) {
      calls.isXStatusLinkV2.push(target);
      return X_STATUS_RE.test(String(target));
    },
    xStatusIdOfV2(target) {
      calls.xStatusIdOfV2.push(target);
      return (/\/status\/(\d{8,25})/.exec(String(target)) || [])[1] || '';
    },
    xVideoNumber(target) {
      calls.xVideoNumber.push(target);
      const match = /\/status\/\d+\/video\/(\d+)/.exec(String(target));
      return match ? Number(match[1]) : 0;
    },
    xVideoType(type, url) {
      calls.xVideoType.push([type, url]);
      return String(type || '').toLowerCase() === 'gif' || /video\.twimg\.com\/tweet_video\//i.test(String(url || '')) ? 'gif' : 'video';
    },
    async getXVideoViaFx(url, callOptions) {
      calls.getXVideoViaFx.push({ url, opts: callOptions });
      if (handlers.getXVideoViaFx) return handlers.getXVideoViaFx(url, callOptions);
      throw new Error('fixture: unexpected getXVideoViaFx');
    },
    async pickVideoUrlByHead(video, maxBytes) {
      calls.pickVideoUrlByHead.push({ video, maxBytes });
      if (handlers.pickVideoUrlByHead) return handlers.pickVideoUrlByHead(video, maxBytes);
      return video?.url || '';
    },
    async xTweetMediaEgo(url, callOptions) {
      calls.xTweetMediaEgo.push({ url, opts: callOptions });
      if (handlers.xTweetMediaEgo) return handlers.xTweetMediaEgo(url, callOptions);
      return { ok: false, error: 'fixture-ego-unavailable' };
    },
    async fetchGallery(url, callOptions) {
      calls.fetchGallery.push({ url, opts: callOptions });
      if (handlers.fetchGallery) return handlers.fetchGallery(url, callOptions);
      throw new Error('fixture: unexpected fetchGallery');
    },
    async downloadGalleryUrls(urls, callOptions) {
      calls.downloadGalleryUrls.push({ urls: Array.from(urls), opts: callOptions });
      if (handlers.downloadGalleryUrls) return handlers.downloadGalleryUrls(urls, callOptions);
      throw new Error('fixture: unexpected downloadGalleryUrls');
    },
    async downloadWithYtDlp(url, callOptions) {
      calls.downloadWithYtDlp.push({ url, opts: callOptions });
      if (handlers.downloadWithYtDlp) return handlers.downloadWithYtDlp(url, callOptions);
      throw new Error('fixture: unexpected downloadWithYtDlp');
    },
    biliPythonPath() {
      calls.biliPythonPath += 1;
      return 'python-fixture';
    },
    async resolveCookiesFileFor(url) {
      calls.resolveCookiesFileFor.push(url);
      if (handlers.resolveCookiesFileFor) return handlers.resolveCookiesFileFor(url);
      return { file: 'cookie-fixture.txt' };
    },
    canonicalV2Key(key) {
      calls.canonicalV2Key.push(key);
      return typeof options.canonicalV2Key === 'function' ? options.canonicalV2Key(key) : key;
    },
    videoDelivery,
    async sendVideoToQQ(key, file, sendOptions) {
      calls.sendVideoToQQ.push({ key, file, opts: { ...sendOptions, urls: Array.isArray(sendOptions?.urls) ? [...sendOptions.urls] : sendOptions?.urls } });
      if (handlers.sendVideoToQQ) return handlers.sendVideoToQQ(key, file, sendOptions);
      return { sent: true, sendStatus: 'sent' };
    },
    async sendAlbumImage(key, albumId, hash, buffer) {
      calls.sendAlbumImage.push({ key, albumId, hash, bytes: buffer.length, buffer });
      if (handlers.sendAlbumImage) return handlers.sendAlbumImage(key, albumId, hash, buffer);
      return { status: 'sent' };
    },
    looksLikeVideoBuffer(buffer) {
      calls.looksLikeVideoBuffer.push(buffer);
      return Buffer.isBuffer(buffer) && buffer.subarray(0, 8).toString('ascii') === 'VIDEOHDR';
    },
    log(...args) {
      logs.push(args.map(String).join(' '));
    },
  };
  const router = createConsoleRouter();
  registerGalleryRoutes(router.on, deps);
  async function dispatch({ method = 'POST', pathname = GALLERY_PATH, headers = {}, body = {} } = {}) {
    const fresh = [];
    const matched = await router.dispatch({
      req: { method, headers },
      url: new URL('http://127.0.0.1' + pathname),
      readBody: async () => {
        calls.readBody += 1;
        return body;
      },
      sendJson: (data, status = 200, sendOptions = {}) => {
        const entry = { status, body: data, options: sendOptions };
        responses.push(entry);
        fresh.push(entry);
      },
    });
    return { matched, responses: fresh, response: fresh.length ? fresh[fresh.length - 1] : null };
  }
  return { deps, calls, responses, logs, events, state, handlers, disk, videoDelivery, router, dispatch };
}

function onlyResponse(result) {
  assert.equal(result.matched, true, '路由应命中 POST ' + GALLERY_PATH);
  assert.equal(result.responses.length, 1, '一次请求只应写一次响应');
  return result.response;
}

test('只注册 POST /api/media/gallery，方法或路径不匹配时交还桥接', async () => {
  const h = createFixture({
    files: { 'a.jpg': IMAGE_BYTES },
    fetchGallery: () => ({ ok: true, items: [{ kind: 'image', file: 'a.jpg', src: IMAGE_URL, bytes: 3 }], total: 1, skipped: 0 }),
  });
  for (const request of [
    { method: 'GET', pathname: GALLERY_PATH },
    { method: 'POST', pathname: GALLERY_PATH + '/extra' },
    { method: 'POST', pathname: '/api/media/save' },
  ]) {
    const result = await h.dispatch(request);
    assert.equal(result.matched, false);
    assert.equal(result.responses.length, 0);
  }
  assert.equal(h.calls.readBody, 0);
  const result = await h.dispatch({ body: { key: KEY, url: OTHER_POST } });
  const response = onlyResponse(result);
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.sent, 1);
});

test('保留 reserved2 / agentToken 校验顺序：读体→令牌→URL，先拒绝不触网', async () => {
  const h = createFixture({
    mode: 'reserved2',
    files: { 'a.jpg': IMAGE_BYTES },
    fetchGallery: () => ({ ok: true, items: [{ kind: 'image', file: 'a.jpg', src: IMAGE_URL, bytes: 3 }], total: 1, skipped: 0 }),
  });
  let r = onlyResponse(await h.dispatch({ body: { key: ' ' + KEY + ' ', url: OTHER_POST } }));
  assert.equal(r.status, 403);
  assert.deepEqual(r.body, { ok: false, error: 'reserved2 模式必须携带 agent token' });
  assert.equal(h.calls.readBody, 1);
  assert.equal(h.calls.agentTokenOk.length, 0);
  assert.equal(h.calls.validateFetchUrl.length, 0);
  assert.equal(h.calls.isXStatusLinkV2.length, 0);
  assert.equal(h.calls.fetchGallery.length, 0);

  // body.token 在 reserved2 下可用，key/token 都先 trim；header 缺失时回退 body.token
  r = onlyResponse(await h.dispatch({ body: { key: ' ' + KEY + ' ', url: OTHER_POST, token: '  token-ok  ' } }));
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.deepEqual(h.calls.agentTokenOk[0], [KEY, 'token-ok']);
  assert.deepEqual(h.calls.validateFetchUrl[0], OTHER_POST);
  assert.equal(h.calls.fetchGallery.length, 1);

  // 空字符串 header 是“存在”，不会回退 body.token
  r = onlyResponse(await h.dispatch({ headers: { 'x-agent-token': '' }, body: { key: KEY, url: OTHER_POST, token: 'token-ok' } }));
  assert.equal(r.status, 403);
  assert.deepEqual(r.body, { ok: false, error: 'reserved2 模式必须携带 agent token' });
  assert.equal(h.calls.agentTokenOk.length, 1);

  // header 优先于 body.token：header 无效即拒绝，且先于 URL 校验
  r = onlyResponse(await h.dispatch({ headers: { 'x-agent-token': 'bad-token' }, body: { key: KEY, url: 'ftp://blocked.example/x', token: 'token-ok' } }));
  assert.equal(r.status, 403);
  assert.deepEqual(r.body, { ok: false, error: 'agent token 无效' });
  assert.deepEqual(h.calls.agentTokenOk[1], [KEY, 'bad-token']);
  assert.equal(h.calls.validateFetchUrl.length, 1);
  assert.equal(h.calls.fetchGallery.length, 1);

  // header 有效时忽略 body.token
  r = onlyResponse(await h.dispatch({ headers: { 'x-agent-token': ' token-ok ' }, body: { key: KEY, url: OTHER_POST, token: 'bad' } }));
  assert.equal(r.status, 200);
  assert.deepEqual(h.calls.agentTokenOk[2], [KEY, 'token-ok']);
  assert.equal(h.calls.fetchGallery.length, 2);
});

test('非 reserved2 可不带令牌；无效令牌先于 URL 校验；validateFetchUrl 拒绝时 400 并截断', async () => {
  const h = createFixture({ fetchGallery: () => ({ ok: true, items: [], total: 0, skipped: 0 }) });
  // chat 模式无令牌：不调用 agentTokenOk，继续 URL 检查
  let r = onlyResponse(await h.dispatch({ body: { key: KEY, url: 'file:///etc/passwd' } }));
  assert.equal(r.status, 400);
  assert.deepEqual(r.body, { ok: false, error: 'url 必须是 http(s) 链接' });
  assert.equal(h.calls.agentTokenOk.length, 0);
  assert.equal(h.calls.validateFetchUrl.length, 0);
  for (const url of [undefined, '', 'ftp://example.com/a.jpg']) {
    r = onlyResponse(await h.dispatch({ body: { key: KEY, url } }));
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'url 必须是 http(s) 链接');
  }
  // 带无效令牌：先 403，不看 URL 格式
  r = onlyResponse(await h.dispatch({ headers: { 'x-agent-token': 'bad' }, body: { key: KEY, url: 'not-a-url' } }));
  assert.equal(r.status, 403);
  assert.deepEqual(r.body, { ok: false, error: 'agent token 无效' });
  assert.equal(h.calls.validateFetchUrl.length, 0);
  assert.equal(h.calls.fetchGallery.length, 0);

  // validateFetchUrl 抛错：400，错误消息截到 120 字符，不进入 X/gallery 分支
  h.state.validateError = new Error('内网地址被拒绝：' + 'x'.repeat(200));
  r = onlyResponse(await h.dispatch({ body: { key: KEY, url: ' https://blocked.example/a ' } }));
  assert.equal(r.status, 400);
  assert.equal(r.body.ok, false);
  assert.equal(r.body.error, '地址被拒绝：' + ('内网地址被拒绝：' + 'x'.repeat(200)).slice(0, 120));
  assert.equal(h.calls.validateFetchUrl[0], 'https://blocked.example/a');
  assert.equal(h.calls.fetchGallery.length, 0);
  assert.equal(h.calls.isXStatusLinkV2.length, 0);

  // 抛出非 Error 也按字符串处理
  h.state.validateError = 'blocked-private';
  r = onlyResponse(await h.dispatch({ body: { key: KEY, url: OTHER_POST } }));
  assert.equal(r.status, 400);
  assert.equal(r.body.error, '地址被拒绝：blocked-private');

  // 校验通过：空图集也会走正常响应（ok:false 但 HTTP 200）
  h.state.validateError = null;
  r = onlyResponse(await h.dispatch({ body: { key: KEY, url: OTHER_POST } }));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: false, sent: 0, found: 0, downloaded: 0, skipped: 0, videoSkipped: 0, videoUnconfirmed: 0, albumSkipped: 0, albumUnconfirmed: 0, albumId: undefined, failed: [] });
});

test('图集下载参数：count 默认 6、MB 换算字节、cookieFile/python 透传', async () => {
  const fetchGallery = () => ({ ok: true, items: [], total: 0, skipped: 0 });
  const h = createFixture({ fetchGallery });
  await h.dispatch({ body: { key: KEY, url: OTHER_POST, count: 4, maxImageMB: 2, maxVideoMB: '5' } });
  assert.deepEqual(h.calls.fetchGallery[0], {
    url: OTHER_POST,
    opts: { python: 'python-fixture', cookieFile: 'cookie-fixture.txt', limit: 4, maxImageBytes: 2 * 1024 * 1024, maxVideoBytes: 5 * 1024 * 1024 },
  });
  assert.deepEqual(h.calls.resolveCookiesFileFor, [OTHER_POST]);
  assert.equal(h.calls.biliPythonPath, 1);

  const h2 = createFixture({ fetchGallery, resolveCookiesFileFor: () => ({ file: '' }) });
  await h2.dispatch({ body: { key: KEY, url: OTHER_POST, count: 0, maxImageMB: 'abc', maxVideoMB: 0 } });
  assert.deepEqual(h2.calls.fetchGallery[0].opts, {
    python: 'python-fixture', cookieFile: undefined, limit: 6, maxImageBytes: undefined, maxVideoBytes: undefined,
  });
});

test('send:false 只返回下载清单：不发送、不读文件、不清理', async () => {
  const h = createFixture({
    files: { 'img1.jpg': IMAGE_BYTES, 'vid1.mp4': VIDEO_BYTES },
    fetchGallery: () => ({
      ok: true, total: 2, skipped: 1,
      items: [
        { kind: 'image', file: 'img1.jpg', src: IMAGE_URL, bytes: 11 },
        { kind: 'video', file: 'vid1.mp4', src: VIDEO_URL, bytes: 22 },
      ],
    }),
  });
  const r = onlyResponse(await h.dispatch({ body: { key: KEY, url: OTHER_POST, send: false } }));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, {
    ok: true, sent: 0, found: 2, downloaded: 2, skipped: 1,
    items: [{ path: 'img1.jpg', kind: 'image', bytes: 11 }, { path: 'vid1.mp4', kind: 'video', bytes: 22 }],
  });
  assert.equal(h.calls.sendVideoToQQ.length, 0);
  assert.equal(h.calls.sendAlbumImage.length, 0);
  assert.deepEqual(h.disk.reads, []);
  assert.deepEqual(h.disk.unlinks, []);
  assert.deepEqual(h.calls.albumSummary, []);
  assert.deepEqual(h.calls.albumBegin, []);
  assert.ok(h.disk.files.has('img1.jpg') && h.disk.files.has('vid1.mp4'));
});

test('非 X 图集按内容分流视频与图片：参数、结果计数、逐项清理', async () => {
  const videoResults = [
    { sent: true, sendStatus: 'sent' },
    { duplicate: true, sent: false, sendStatus: 'sending', note: 'dup' },
    { sent: true, sendStatus: 'sent' },
    { sent: false, sendStatus: 'failed', note: 'QQ 明确拒绝' },
  ];
  const albumResults = [{ status: 'sent' }, { status: 'unconfirmed' }];
  let videoIndex = 0;
  let albumIndex = 0;
  const h = createFixture({
    files: {
      'img-a.jpg': IMAGE_BYTES, 'disguised.mp4': VIDEO_BYTES, 'disguised-local.bin': VIDEO_BYTES,
      'video1.mp4': VIDEO_BYTES, 'video2.mp4': VIDEO_BYTES, 'img-b.jpg': IMAGE_BYTES,
    },
    fetchGallery: () => ({
      ok: true, total: 7, skipped: 2,
      items: [
        { kind: 'image', file: 'img-a.jpg', src: IMAGE_URL, bytes: 1 },
        { kind: 'image', file: 'disguised.mp4', src: 'https://cdn.example.com/disguised.mp4', bytes: 2 },
        { kind: 'image', file: 'disguised-local.bin', src: 'local-not-url', bytes: 3 },
        { kind: 'video', file: 'video1.mp4', src: 'https://cdn.example.com/v1.mp4', bytes: 4, asGif: true },
        { kind: 'video', file: 'video2.mp4', src: 'https://cdn.example.com/v2.mp4', bytes: 5 },
        { kind: 'image', file: 'img-b.jpg', src: IMAGE_URL_2, bytes: 6 },
      ],
    }),
    sendVideoToQQ: () => videoResults[videoIndex++],
    sendAlbumImage: () => albumResults[albumIndex++],
  });
  const r = onlyResponse(await h.dispatch({ body: { key: KEY, url: OTHER_POST } }));
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.sent, 3);
  assert.equal(r.body.found, 7);
  assert.equal(r.body.downloaded, 6);
  assert.equal(r.body.skipped, 2);
  assert.equal(r.body.videoSkipped, 1);
  assert.equal(r.body.videoUnconfirmed, 0);
  assert.equal(r.body.albumSkipped, 0);
  assert.equal(r.body.albumUnconfirmed, 1);
  assert.equal(r.body.albumId, undefined);
  assert.deepEqual(r.body.failed, [{ kind: 'video', error: 'QQ 明确拒绝' }]);

  assert.deepEqual(h.calls.sendVideoToQQ.map(call => call.file), ['disguised.mp4', 'disguised-local.bin', 'video1.mp4', 'video2.mp4']);
  assert.deepEqual(h.calls.sendVideoToQQ[0].opts, { urls: ['https://cdn.example.com/disguised.mp4'] });
  assert.equal('asGif' in h.calls.sendVideoToQQ[0].opts, false);
  assert.deepEqual(h.calls.sendVideoToQQ[1].opts, { urls: [] });
  assert.deepEqual(h.calls.sendVideoToQQ[2].opts, { urls: ['https://cdn.example.com/v1.mp4'], asGif: true });
  assert.deepEqual(h.calls.sendVideoToQQ[3].opts, { urls: ['https://cdn.example.com/v2.mp4'], asGif: false });
  assert.equal(h.calls.sendAlbumImage.length, 2);
  assert.deepEqual(h.calls.sendAlbumImage.map(call => ({ key: call.key, albumId: call.albumId, hash: call.hash, bytes: call.bytes })), [
    { key: KEY, albumId: '', hash: '', bytes: IMAGE_BYTES.length },
    { key: KEY, albumId: '', hash: '', bytes: IMAGE_BYTES.length },
  ]);
  assert.ok(h.calls.sendAlbumImage[0].buffer.equals(IMAGE_BYTES));
  assert.equal(h.calls.looksLikeVideoBuffer.length, 4);
  assert.deepEqual(h.disk.unlinks, ['img-a.jpg', 'disguised.mp4', 'disguised-local.bin', 'video1.mp4', 'video2.mp4', 'img-b.jpg']);
  assert.equal(h.disk.files.size, 0);
  assert.deepEqual(h.calls.albumSummary, []);
  assert.deepEqual(h.calls.albumBegin, []);
  const expectedLog = '[gallery] ' + OTHER_POST.slice(0, 80) + ' → 抓 7 项，发 3/6（跳过 2，图集已发 0 张跳过，回执未确认 1）';
  assert.ok(h.logs.includes(expectedLog + ' 视频跳过 1，视频未确认 0，图片未确认 1，失败 1'), h.logs.join('\n'));
});

test('X 选中视频位次：fx 选档、tweet_video 判 GIF、单视频带原帖 URL 并回写账本', async () => {
  const url = X_VIDEO_2 + '?s=20';
  const fxVideo = { type: 'gif', url: VIDEO_URL, variants: [{ url: VIDEO_URL }] };
  const downloaded = { kind: 'video', file: 'x-video.mp4', src: VIDEO_URL, bytes: 123 };
  const h = createFixture({
    files: { 'x-video.mp4': VIDEO_BYTES },
    fetchGallery: () => { throw new Error('选中位次不应调用 fetchGallery'); },
    getXVideoViaFx: () => ({ ok: true, kind: 'video', video: fxVideo, url: VIDEO_URL }),
    pickVideoUrlByHead: () => VIDEO_URL,
    downloadGalleryUrls: () => ({ ok: true, items: [downloaded], total: 1, skipped: 0 }),
    sendVideoToQQ: () => ({ sent: true, sendStatus: 'sent' }),
    summaryTotal: 5,
  });
  const r = onlyResponse(await h.dispatch({ body: { key: KEY, url, maxVideoMB: 2 } }));
  assert.equal(r.status, 200);
  assert.equal(h.calls.fetchGallery.length, 0);
  assert.deepEqual(h.calls.getXVideoViaFx, [{ url, opts: { timeoutMs: 12000, getxbotTimeoutMs: 12000 } }]);
  assert.deepEqual(h.calls.pickVideoUrlByHead, [{ video: fxVideo, maxBytes: 2 * 1024 * 1024 }]);
  assert.deepEqual(h.calls.xVideoType[0], ['gif', VIDEO_URL]);
  assert.deepEqual(h.calls.downloadGalleryUrls, [{ urls: [VIDEO_URL], opts: { limit: 1, maxVideoBytes: 2 * 1024 * 1024 } }]);
  assert.equal(downloaded.asGif, true);
  assert.equal(h.calls.sendVideoToQQ.length, 1);
  assert.deepEqual(h.calls.sendVideoToQQ[0], { key: KEY, file: 'x-video.mp4', opts: { urls: [url, VIDEO_URL], asGif: true } });
  assert.deepEqual(h.disk.unlinks, ['x-video.mp4']);
  assert.equal(h.calls.canonicalV2Key.at(-1), KEY);
  assert.deepEqual(h.calls.albumSummary, [[KEY, '1234567890123']]);
  assert.deepEqual(h.calls.albumBegin, [[KEY, '1234567890123', { total: 5 }]]);
  assert.deepEqual(h.events, ['summary', 'begin']);
  assert.deepEqual(r.body, {
    ok: true, sent: 1, found: 1, downloaded: 1, skipped: 0,
    videoSkipped: 0, videoUnconfirmed: 0, albumSkipped: 0, albumUnconfirmed: 0,
    albumId: '1234567890123', failed: [],
  });
});

test('X 选中位次：无直链文件时回落 yt-dlp，GIF 身份保留，ffmpegPath 依次取 env、cfg、null', async () => {
  const fxVideo = { type: 'gif', url: VIDEO_URL };
  const h = createFixture({
    files: { 'x-yt.mp4': VIDEO_BYTES },
    env: { FFMPEG_PATH: 'ffmpeg-env' },
    getXVideoViaFx: () => ({ ok: true, kind: 'video', video: fxVideo, url: VIDEO_URL }),
    pickVideoUrlByHead: () => '',
    downloadWithYtDlp: () => ({ ok: true, file: 'x-yt.mp4', bytes: 77, asGif: false }),
    sendVideoToQQ: () => ({ sent: true, sendStatus: 'sent' }),
  });
  let r = onlyResponse(await h.dispatch({ body: { key: KEY, url: X_VIDEO_2 } }));
  assert.equal(r.status, 200);
  assert.equal(h.calls.downloadGalleryUrls.length, 0);
  assert.equal(h.calls.downloadWithYtDlp.length, 1);
  assert.equal(h.calls.downloadWithYtDlp[0].url, X_VIDEO_2);
  assert.deepEqual(h.calls.downloadWithYtDlp[0].opts, {
    dir: path.join(h.deps.stateDir, 'gallery-cache'),
    python: 'python-fixture',
    cookieFile: 'cookie-fixture.txt',
    maxBytes: 100 * 1024 * 1024,
    ffmpegPath: 'ffmpeg-env',
  });
  assert.deepEqual(h.calls.sendVideoToQQ[0], { key: KEY, file: 'x-yt.mp4', opts: { urls: [X_VIDEO_2, X_VIDEO_2], asGif: true } });
  assert.equal(r.body.ok, true);
  assert.equal(r.body.sent, 1);

  // 下载器失败后回落 yt-dlp：沿用 yt 的 asGif，ffmpegPath 取 cfg
  const h2 = createFixture({
    files: { 'x-yt2.mp4': VIDEO_BYTES },
    getXVideoViaFx: () => ({ ok: true, kind: 'video', video: { type: 'video', url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/a.mp4' } }),
    pickVideoUrlByHead: () => 'https://video.twimg.com/ext_tw_video/1/pu/vid/a.mp4',
    downloadGalleryUrls: () => ({ ok: false, error: 'too big', total: 1 }),
    downloadWithYtDlp: () => ({ ok: true, file: 'x-yt2.mp4', bytes: 1, asGif: true }),
    sendVideoToQQ: () => ({ sent: true, sendStatus: 'sent' }),
  });
  r = onlyResponse(await h2.dispatch({ body: { key: KEY, url: X_VIDEO_2, maxVideoMB: 3 } }));
  assert.equal(r.status, 200);
  assert.equal(h2.calls.downloadWithYtDlp.length, 1);
  assert.equal(h2.calls.downloadWithYtDlp[0].opts.ffmpegPath, 'ffmpeg-from-cfg');
  assert.equal(h2.calls.downloadWithYtDlp[0].opts.maxBytes, 3 * 1024 * 1024);
  assert.deepEqual(h2.calls.downloadGalleryUrls[0].opts, { limit: 1, maxVideoBytes: 3 * 1024 * 1024 });
  assert.equal(h2.calls.sendVideoToQQ[0].opts.asGif, true);
  assert.equal(r.body.sent, 1);

  // cfg 也没有时传 null，且默认体积上限为 100MB
  const h3 = createFixture({
    files: { 'x-yt3.mp4': VIDEO_BYTES },
    cfg: {},
    getXVideoViaFx: () => ({ ok: true, kind: 'video', video: { type: 'video', url: 'https://example.com/v.mp4' } }),
    pickVideoUrlByHead: () => '',
    downloadWithYtDlp: () => ({ ok: true, file: 'x-yt3.mp4', bytes: 1, asGif: false }),
    sendVideoToQQ: () => ({ sent: true, sendStatus: 'sent' }),
  });
  r = onlyResponse(await h3.dispatch({ body: { key: KEY, url: X_VIDEO_2 } }));
  assert.equal(r.status, 200);
  assert.equal(h3.calls.downloadWithYtDlp[0].opts.ffmpegPath, null);
  assert.equal(h3.calls.downloadWithYtDlp[0].opts.maxBytes, 100 * 1024 * 1024);
  assert.equal(h3.calls.sendVideoToQQ[0].opts.asGif, false);
});

test('X 选中位次：kind=none 不回落 yt-dlp，失败返回 502 固定文案', async () => {
  const h = createFixture({
    getXVideoViaFx: () => ({ ok: false, kind: 'none', error: 'no media' }),
    downloadWithYtDlp: () => { throw new Error('不应回落'); },
    downloadGalleryUrls: () => { throw new Error('不应下载'); },
    sendVideoToQQ: () => { throw new Error('不应发送'); },
  });
  const r = onlyResponse(await h.dispatch({ body: { key: KEY, url: X_VIDEO_2 } }));
  assert.equal(r.status, 502);
  assert.deepEqual(r.body, { ok: false, error: '没有取得链接指定的 X 视频', total: 0 });
  assert.deepEqual(r.options, { safeError: true });
  assert.equal(h.calls.pickVideoUrlByHead.length, 0);
  assert.equal(h.calls.xVideoType.length, 0);
  assert.equal(h.calls.downloadGalleryUrls.length, 0);
  assert.equal(h.calls.downloadWithYtDlp.length, 0);
  assert.equal(h.calls.xTweetMediaEgo.length, 0);
});

test('X 选中位次：压到上限以下的下载失败再回落 yt-dlp，仍失败时不走 ego 并返回 502', async () => {
  const h = createFixture({
    getXVideoViaFx: () => ({ ok: true, kind: 'video', video: { type: 'video', url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/a.mp4' } }),
    pickVideoUrlByHead: () => 'https://video.twimg.com/ext_tw_video/1/pu/vid/a.mp4',
    downloadGalleryUrls: () => ({ ok: false, error: 'too big', total: 1 }),
    downloadWithYtDlp: () => ({ ok: false, error: 'yt failed' }),
    xTweetMediaEgo: () => { throw new Error('不应 ego'); },
  });
  const r = onlyResponse(await h.dispatch({ body: { key: KEY, url: X_VIDEO_2 } }));
  assert.equal(r.status, 502);
  assert.deepEqual(r.body, { ok: false, error: '没有取得链接指定的 X 视频', total: 1 });
  assert.deepEqual(r.options, { safeError: true });
  assert.equal(h.calls.downloadGalleryUrls.length, 1);
  assert.equal(h.calls.downloadWithYtDlp.length, 1);
  assert.equal(h.calls.xTweetMediaEgo.length, 0);
  assert.equal(h.calls.sendVideoToQQ.length, 0);
});

test('X 图集抓取失败回落 ego：优先视频、保留 tweet_video GIF 身份、透传限额', async () => {
  const egoVideos = [VIDEO_URL];
  const egoImages = [IMAGE_URL];
  const downloaded = { ok: true, items: [{ kind: 'video', type: '', file: 'ego-v.mp4', src: VIDEO_URL, bytes: 9 }], total: 1, skipped: 0 };
  const h = createFixture({
    files: { 'ego-v.mp4': VIDEO_BYTES },
    fetchGallery: () => ({ ok: false, error: 'Unavailable', total: 0 }),
    xTweetMediaEgo: () => ({ ok: true, videos: egoVideos, images: egoImages }),
    downloadGalleryUrls: () => downloaded,
    sendVideoToQQ: () => ({ sent: true, sendStatus: 'sent' }),
    summaryTotal: 0,
  });
  const r = onlyResponse(await h.dispatch({ body: { key: KEY, url: X_POST, count: 3, maxImageMB: 1, maxVideoMB: 4 } }));
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.sent, 1);
  assert.equal(r.body.albumId, '1234567890123');
  assert.deepEqual(h.calls.xTweetMediaEgo, [{ url: X_POST, opts: { timeoutMs: 90000 } }]);
  assert.deepEqual(h.calls.downloadGalleryUrls, [{ urls: egoVideos, opts: { limit: 3, maxImageBytes: 1024 * 1024, maxVideoBytes: 4 * 1024 * 1024 } }]);
  assert.deepEqual(h.calls.xVideoType, [['', VIDEO_URL]]);
  assert.equal(downloaded.items[0].asGif, true);
  assert.deepEqual(h.calls.sendVideoToQQ[0].opts, { urls: [X_POST, VIDEO_URL], asGif: true });
  assert.deepEqual(h.calls.albumSummary, [[KEY, '1234567890123']]);
  assert.deepEqual(h.calls.albumBegin, [[KEY, '1234567890123', { total: 0 }]]);
  assert.ok(h.logs.includes('[gallery] ego 回落成功 ' + X_POST.slice(0, 80) + '：1/1'));
  assert.ok(h.logs.some(line => line.includes('→ 抓 1 项，发 1/1（跳过 0，图集已发 0 张跳过，回执未确认 0）')));
});

test('X 图集回落 ego：无视频时只用图片；ego 下载失败保留原抓取错误', async () => {
  const images = [IMAGE_URL, IMAGE_URL_2];
  const h = createFixture({
    files: { 'e1.jpg': IMAGE_BYTES, 'e2.jpg': IMAGE_BYTES },
    fetchGallery: () => ({ ok: false, error: 'Unavailable', total: 0 }),
    xTweetMediaEgo: () => ({ ok: true, videos: [], images }),
    downloadGalleryUrls: () => ({
      ok: true, total: 2, skipped: 0,
      items: [{ kind: 'image', file: 'e1.jpg', src: IMAGE_URL, bytes: 1 }, { kind: 'image', file: 'e2.jpg', src: IMAGE_URL_2, bytes: 2 }],
    }),
    sendAlbumImage: () => ({ status: 'sent' }),
  });
  let r = onlyResponse(await h.dispatch({ body: { key: KEY, url: X_POST } }));
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.sent, 2);
  assert.deepEqual(h.calls.downloadGalleryUrls[0].urls, images);
  assert.deepEqual(h.disk.unlinks, ['e1.jpg', 'e2.jpg']);
  assert.equal(h.calls.albumImageHash.length, 2);
  assert.equal(h.calls.sendAlbumImage.length, 2);
  assert.equal(h.calls.sendAlbumImage[0].albumId, '1234567890123');
  assert.equal(h.calls.sendAlbumImage[0].hash, 'hash:' + IMAGE_URL);

  const h2 = createFixture({
    fetchGallery: () => ({ ok: false, error: 'Unavailable', total: 3 }),
    xTweetMediaEgo: () => ({ ok: true, videos: [], images }),
    downloadGalleryUrls: () => ({ ok: false, error: '尺寸超限' }),
  });
  r = onlyResponse(await h2.dispatch({ body: { key: KEY, url: X_POST } }));
  assert.equal(r.status, 502);
  assert.deepEqual(r.body, { ok: false, error: 'Unavailable', total: 3 });
  assert.deepEqual(r.options, {});
  assert.ok(h2.logs.includes('[gallery] ego 列出 2 条但下载失败：尺寸超限'));
  assert.equal(h2.calls.sendVideoToQQ.length + h2.calls.sendAlbumImage.length, 0);
  assert.deepEqual(h2.disk.unlinks, []);
});

test('X 图集回落 ego 失败：截断日志、保留原错误；非 X 目标不触发 ego', async () => {
  const h = createFixture({
    fetchGallery: () => ({ ok: false, error: 'Unavailable', total: 0 }),
    xTweetMediaEgo: () => ({ ok: false, error: 'e'.repeat(150) }),
  });
  let r = onlyResponse(await h.dispatch({ body: { key: KEY, url: X_POST } }));
  assert.equal(r.status, 502);
  assert.deepEqual(r.body, { ok: false, error: 'Unavailable', total: 0 });
  assert.ok(h.logs.includes('[gallery] ego 回落也没拿到媒体：' + 'e'.repeat(120)));
  assert.equal(h.calls.downloadGalleryUrls.length, 0);

  const h2 = createFixture({
    fetchGallery: () => ({ ok: false, error: 'Unavailable', total: 0 }),
    xTweetMediaEgo: () => { throw new Error('boom-' + 'x'.repeat(150)); },
  });
  r = onlyResponse(await h2.dispatch({ body: { key: KEY, url: X_POST } }));
  assert.equal(r.status, 502);
  assert.ok(h2.logs.includes('[gallery] ego 回落异常：' + ('boom-' + 'x'.repeat(150)).slice(0, 120)));

  const h3 = createFixture({ fetchGallery: () => ({ ok: false, error: 'gallery failed', total: 3 }) });
  r = onlyResponse(await h3.dispatch({ body: { key: KEY, url: OTHER_POST } }));
  assert.equal(r.status, 502);
  assert.deepEqual(r.body, { ok: false, error: 'gallery failed', total: 3 });
  assert.equal(h3.calls.xTweetMediaEgo.length, 0);
  assert.ok(h3.logs.includes('[gallery] 抓取失败 ' + OTHER_POST.slice(0, 100) + '：gallery failed'));
});

test('单视频附带原帖 URL：仅当只抓到一个视频且目标不是 /media 直链', async () => {
  const src = 'https://cdn.example.com/v.mp4';
  const make = () => createFixture({
    files: { 'v.mp4': VIDEO_BYTES },
    fetchGallery: () => ({ ok: true, items: [{ kind: 'video', file: 'v.mp4', src, bytes: 1 }], total: 1, skipped: 0 }),
    sendVideoToQQ: () => ({ sent: true, sendStatus: 'sent' }),
  });
  let h = make();
  await h.dispatch({ body: { key: KEY, url: OTHER_POST } });
  assert.deepEqual(h.calls.sendVideoToQQ[0].opts, { urls: [OTHER_POST, src], asGif: false });

  for (const target of ['https://example.com/media', 'https://example.com/media?x=1', 'https://example.com/media/']) {
    h = make();
    await h.dispatch({ body: { key: KEY, url: target } });
    assert.deepEqual(h.calls.sendVideoToQQ[0].opts, { urls: [src], asGif: false });
  }
});

test('图片结果分类：只有回执未确认时 ok 仍为 true；重复/未确认优先级；失败截断与清理', async () => {
  const twoImages = () => ({
    ok: true, total: 2, skipped: 0,
    items: [
      { kind: 'image', file: 'i1.jpg', src: IMAGE_URL, bytes: 1 },
      { kind: 'image', file: 'i2.jpg', src: IMAGE_URL_2, bytes: 2 },
    ],
  });
  // 只有图片回执未确认：ok 仍为 true
  let h = createFixture({
    files: { 'i1.jpg': IMAGE_BYTES, 'i2.jpg': IMAGE_BYTES },
    fetchGallery: twoImages,
    sendAlbumImage: () => ({ status: 'unconfirmed' }),
  });
  let r = onlyResponse(await h.dispatch({ body: { key: KEY, url: OTHER_POST } }));
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.sent, 0);
  assert.equal(r.body.albumUnconfirmed, 2);
  assert.equal(r.body.albumSkipped, 0);
  assert.equal(r.body.albumId, undefined);
  assert.equal('albumId' in r.body, true);
  assert.deepEqual(r.body.failed, []);
  assert.deepEqual(h.disk.unlinks, ['i1.jpg', 'i2.jpg']);

  // 重复（无未确认）→ albumSkipped；未确认优先于 duplicate
  let albumCall = 0;
  h = createFixture({
    files: { 'i1.jpg': IMAGE_BYTES, 'i2.jpg': IMAGE_BYTES },
    fetchGallery: twoImages,
    sendAlbumImage: () => {
      albumCall += 1;
      return albumCall === 1 ? { duplicate: true, status: 'tried' } : { duplicate: true, status: 'unconfirmed' };
    },
  });
  r = onlyResponse(await h.dispatch({ body: { key: KEY, url: OTHER_POST } }));
  assert.equal(r.body.ok, true);
  assert.equal(r.body.sent, 0);
  assert.equal(r.body.albumSkipped, 1);
  assert.equal(r.body.albumUnconfirmed, 1);

  // 6 张图：4 次异常（只回前 3 条，异常文本截 100 字符）、1 次 status=failed 按既有语义计入 gSent、1 次 unconfirmed
  const results = [
    () => { throw new Error('E'.repeat(150)); },
    () => { throw 'raw-failure-' + 'F'.repeat(130); },
    () => ({ status: 'failed', note: 'QQ 明确拒绝' }),
    () => { throw new Error('third-failure'); },
    () => { throw new Error('fourth-failure'); },
    () => ({ status: 'unconfirmed' }),
  ];
  const files = {};
  for (let n = 1; n <= 6; n += 1) files['i' + n + '.jpg'] = IMAGE_BYTES;
  let callIndex = 0;
  h = createFixture({
    files,
    fetchGallery: () => ({
      ok: true, total: 8, skipped: 1,
      items: Array.from({ length: 6 }, (_, i) => ({ kind: 'image', file: 'i' + (i + 1) + '.jpg', src: 'https://cdn.example.com/' + (i + 1) + '.jpg', bytes: i + 1 })),
    }),
    sendAlbumImage: () => results[callIndex++](),
  });
  r = onlyResponse(await h.dispatch({ body: { key: KEY, url: OTHER_POST } }));
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.sent, 1);
  assert.equal(r.body.albumUnconfirmed, 1);
  assert.equal(r.body.albumSkipped, 0);
  assert.equal(r.body.failed.length, 3);
  assert.deepEqual(r.body.failed, [
    { kind: 'image', error: 'E'.repeat(100) },
    { kind: 'image', error: ('raw-failure-' + 'F'.repeat(130)).slice(0, 100) },
    { kind: 'image', error: 'third-failure' },
  ]);
  assert.equal(h.disk.unlinks.length, 6);
  assert.equal(h.calls.sendAlbumImage.length, 6);

  // 全部失败：ok=false，回执未确认与发送均为 0
  h = createFixture({
    files: { 'i1.jpg': IMAGE_BYTES, 'i2.jpg': IMAGE_BYTES },
    fetchGallery: twoImages,
    sendAlbumImage: () => { throw new Error('全部失败'); },
  });
  r = onlyResponse(await h.dispatch({ body: { key: KEY, url: OTHER_POST } }));
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, false);
  assert.equal(r.body.sent, 0);
  assert.equal(r.body.failed.length, 2);
  assert.equal(r.body.failed[0].error, '全部失败');
  assert.equal(r.body.albumUnconfirmed, 0);
  assert.deepEqual(h.disk.unlinks, ['i1.jpg', 'i2.jpg']);
});

test('视频结果分类：unconfirmed 优先于 duplicate/sent；失败 note 进 failed；duplicate 也让 ok 为 true', async () => {
  const results = [
    { sendStatus: 'unconfirmed', duplicate: true, sent: true, note: '回执未确认' },
    { sendStatus: 'sending', duplicate: true, sent: true, note: '重复命中' },
    { sendStatus: 'sent', duplicate: false, sent: true },
    { sendStatus: 'failed', sent: false, note: 'QQ 明确拒绝' },
    { sendStatus: 'sending' },
  ];
  let call = 0;
  const files = {};
  for (let i = 0; i < results.length; i += 1) files['v' + i + '.mp4'] = VIDEO_BYTES;
  const h = createFixture({
    files,
    fetchGallery: () => ({
      ok: true, total: 5, skipped: 0,
      items: results.map((_, i) => ({ kind: 'video', file: 'v' + i + '.mp4', src: 'https://cdn.example.com/v' + i + '.mp4', bytes: i })),
    }),
    sendVideoToQQ: () => results[call++],
  });
  const r = onlyResponse(await h.dispatch({ body: { key: KEY, url: OTHER_POST } }));
  assert.equal(r.status, 200);
  assert.deepEqual({
    ok: r.body.ok, sent: r.body.sent, videoSkipped: r.body.videoSkipped, videoUnconfirmed: r.body.videoUnconfirmed,
    albumSkipped: r.body.albumSkipped, albumUnconfirmed: r.body.albumUnconfirmed,
  }, { ok: true, sent: 1, videoSkipped: 1, videoUnconfirmed: 1, albumSkipped: 0, albumUnconfirmed: 0 });
  assert.deepEqual(r.body.failed, [{ kind: 'video', error: 'QQ 明确拒绝' }, { kind: 'video', error: undefined }]);
  assert.deepEqual(h.disk.unlinks, ['v0.mp4', 'v1.mp4', 'v2.mp4', 'v3.mp4', 'v4.mp4']);

  const h2 = createFixture({
    files: { 'v.mp4': VIDEO_BYTES },
    fetchGallery: () => ({ ok: true, total: 1, skipped: 0, items: [{ kind: 'video', file: 'v.mp4', src: 'https://cdn.example.com/v.mp4', bytes: 1 }] }),
    sendVideoToQQ: () => ({ duplicate: true, sent: false, sendStatus: 'sending', note: '重复' }),
  });
  const r2 = onlyResponse(await h2.dispatch({ body: { key: KEY, url: OTHER_POST } }));
  assert.equal(r2.body.ok, true);
  assert.equal(r2.body.videoSkipped, 1);
  assert.equal(r2.body.sent, 0);
});

test('混入视频与异常清理：伪装视频失败归视频通道，读文件/发送异常仍清理且 unlink 异常吞掉', async () => {
  const h = createFixture({
    files: { 'disguised.mp4': VIDEO_BYTES, 'img-ok.jpg': IMAGE_BYTES },
    fetchGallery: () => ({
      ok: true, total: 3, skipped: 0,
      items: [
        { kind: 'image', file: 'disguised.mp4', src: 'local-path', bytes: 1 },
        { kind: 'image', file: 'img-ok.jpg', src: IMAGE_URL, bytes: 2 },
        { kind: 'image', file: 'missing.jpg', src: IMAGE_URL_2, bytes: 3 },
      ],
    }),
    sendVideoToQQ: () => ({ sent: false, sendStatus: 'failed', note: 'QQ 拒绝伪装视频' }),
    sendAlbumImage: () => ({ status: 'sent' }),
  });
  let unlinkCount = 0;
  const originalUnlink = h.deps.fs.unlinkSync;
  h.deps.fs.unlinkSync = (file) => {
    unlinkCount += 1;
    originalUnlink(file);
    if (unlinkCount === 2) throw new Error('unlink EPERM');
  };
  const r = onlyResponse(await h.dispatch({ body: { key: KEY, url: OTHER_POST } }));
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.sent, 1);
  assert.deepEqual(r.body.failed, [
    { kind: 'video', error: 'QQ 拒绝伪装视频' },
    { kind: 'image', error: 'ENOENT: missing.jpg' },
  ]);
  assert.equal(h.calls.sendVideoToQQ.length, 1);
  assert.deepEqual(h.calls.sendVideoToQQ[0].opts, { urls: [] });
  assert.equal(h.calls.sendAlbumImage.length, 1);
  assert.deepEqual(h.disk.unlinks, ['disguised.mp4', 'img-ok.jpg', 'missing.jpg']);
  assert.equal(h.disk.files.size, 0);
});

test('图集账本并发认领：同一 X 帖并发两次只实际发送一次，重复项计 albumSkipped', async () => {
  const tracker = createVideoDeliveryTracker();
  const sends = [];
  let albumClaimCalls = 0;
  const h = createFixture({
    files: { 'c1.jpg': IMAGE_BYTES, 'c2.jpg': IMAGE_BYTES },
    videoDelivery: tracker,
    fetchGallery: () => ({
      ok: true, total: 2, skipped: 0,
      items: [
        { kind: 'image', file: 'c1.jpg', src: IMAGE_URL, bytes: 1 },
        { kind: 'image', file: 'c2.jpg', src: IMAGE_URL_2, bytes: 2 },
      ],
    }),
    sendAlbumImage: async (key, albumId, hash) => {
      albumClaimCalls += 1;
      if (!tracker.albumWanted(key, albumId, hash)) {
        return { duplicate: true, status: tracker.albumStatus(key, albumId, hash) || 'tried' };
      }
      tracker.albumMark(key, albumId, hash, 'tried');
      await new Promise(resolve => setImmediate(resolve));
      sends.push(hash);
      tracker.albumMark(key, albumId, hash, 'sent');
      return { sent: true, status: 'sent' };
    },
  });
  const [a, b] = await Promise.all([
    h.dispatch({ body: { key: KEY, url: X_POST } }),
    h.dispatch({ body: { key: KEY, url: X_POST } }),
  ]);
  const ra = onlyResponse(a);
  const rb = onlyResponse(b);
  assert.equal(ra.status, 200);
  assert.equal(rb.status, 200);
  assert.equal(ra.body.ok, true);
  assert.equal(rb.body.ok, true);
  assert.equal(ra.body.sent + rb.body.sent, 2);
  assert.equal(ra.body.albumSkipped + rb.body.albumSkipped, 2);
  assert.equal(ra.body.sent, 1);
  assert.equal(rb.body.sent, 1);
  assert.equal(sends.length, 2);
  assert.equal(albumClaimCalls, 4);
  const summary = tracker.albumSummary(KEY, '1234567890123');
  assert.equal(summary.sent, 2);
  assert.equal(summary.attempted, 2);
  assert.equal(summary.failed, 0);
  assert.equal(summary.unconfirmed, 0);
  assert.equal(summary.remaining, 0);
  assert.equal(summary.total, 2);
  assert.equal(ra.body.albumId, '1234567890123');
  assert.equal(rb.body.albumId, '1234567890123');
});

test('图集账本：回执未确认记 unconfirmed 后不再重发，重复查询仍计回执未确认', async () => {
  const tracker = createVideoDeliveryTracker();
  let actualSends = 0;
  const h = createFixture({
    files: { 'u1.jpg': IMAGE_BYTES },
    videoDelivery: tracker,
    fetchGallery: () => ({ ok: true, total: 1, skipped: 0, items: [{ kind: 'image', file: 'u1.jpg', src: IMAGE_URL, bytes: 1 }] }),
    sendAlbumImage: async (key, albumId, hash) => {
      const status = tracker.albumStatus(key, albumId, hash);
      if (status) return { duplicate: true, status };
      actualSends += 1;
      tracker.albumMark(key, albumId, hash, 'unconfirmed');
      return { status: 'unconfirmed' };
    },
  });
  let r = onlyResponse(await h.dispatch({ body: { key: KEY, url: X_POST } }));
  assert.equal(r.body.ok, true);
  assert.equal(r.body.albumUnconfirmed, 1);
  assert.equal(r.body.albumSkipped, 0);
  assert.equal(r.body.sent, 0);
  h.disk.files.set('u1.jpg', IMAGE_BYTES);
  r = onlyResponse(await h.dispatch({ body: { key: KEY, url: X_POST } }));
  assert.equal(r.body.ok, true);
  assert.equal(r.body.albumUnconfirmed, 1);
  assert.equal(r.body.albumSkipped, 0);
  assert.equal(r.body.sent, 0);
  assert.equal(actualSends, 1);
  const hash = tracker.albumImageHash(KEY, '1234567890123', IMAGE_URL);
  assert.equal(tracker.albumStatus(KEY, '1234567890123', hash), 'unconfirmed');
  assert.equal(tracker.albumSummary(KEY, '1234567890123').remaining, 0);
});

test('视频投递账本并发认领：同源视频第二请求计 videoSkipped，未确认记录计 videoUnconfirmed', async () => {
  const tracker = createVideoDeliveryTracker();
  let actualVideoSends = 0;
  let returnUnconfirmedForExisting = false;
  const h = createFixture({
    files: { 'v.mp4': VIDEO_BYTES },
    fetchGallery: () => ({ ok: true, total: 1, skipped: 0, items: [{ kind: 'video', file: 'v.mp4', src: 'https://cdn.example.com/x.mp4', bytes: 1 }] }),
    sendVideoToQQ: async (key, file, opts) => {
      const claim = tracker.claim(key, [opts.urls[opts.urls.length - 1]], 'sending', null, 'video');
      if (claim.existing) {
        return { duplicate: true, sendStatus: returnUnconfirmedForExisting ? 'unconfirmed' : claim.existing.status, note: '重复命中' };
      }
      await new Promise(resolve => setImmediate(resolve));
      actualVideoSends += 1;
      return { sent: true, sendStatus: 'sent' };
    },
  });
  const [a, b] = await Promise.all([
    h.dispatch({ body: { key: KEY, url: OTHER_POST } }),
    h.dispatch({ body: { key: KEY, url: OTHER_POST } }),
  ]);
  const ra = onlyResponse(a);
  const rb = onlyResponse(b);
  assert.equal(ra.body.ok, true);
  assert.equal(rb.body.ok, true);
  assert.equal(ra.body.sent + rb.body.sent, 1);
  assert.equal(ra.body.videoSkipped + rb.body.videoSkipped, 1);
  assert.equal(ra.body.videoUnconfirmed + rb.body.videoUnconfirmed, 0);
  assert.equal(actualVideoSends, 1);

  returnUnconfirmedForExisting = true;
  h.disk.files.set('v.mp4', VIDEO_BYTES);
  const r = onlyResponse(await h.dispatch({ body: { key: KEY, url: OTHER_POST } }));
  assert.equal(r.body.ok, true);
  assert.equal(r.body.sent, 0);
  assert.equal(r.body.videoSkipped, 0);
  assert.equal(r.body.videoUnconfirmed, 1);
  assert.equal(actualVideoSends, 1);
  assert.equal(h.calls.sendVideoToQQ.length, 3);
});

test('同群 X 视频未确认时不重新提交，抓取失败仍保留上次回执状态', async () => {
  const tracker = createVideoDeliveryTracker();
  const { record } = tracker.claim(KEY, [videoSourceId(X_POST)], 'sending');
  tracker.finish(record, { status: 'unconfirmed', format: 'video' });
  const h = createFixture({ videoDelivery: tracker, getXMediaViaFx: async () =>
    ({ kind: 'video', videos: [{ url: VIDEO_URL }] }) });
  const r = onlyResponse(await h.dispatch({ body: { key: KEY, url: X_POST } }));
  assert.equal(r.body.videoUnconfirmed, 1);
  assert.equal(r.body.sent, 0);
  assert.equal(h.calls.downloadGalleryUrls.length + h.calls.sendVideoToQQ.length, 0);
  for (const [key, send] of [[KEY, true], ['group:789', true], [KEY, false]]) {
    const f = createFixture({ videoDelivery: tracker,
      fetchGallery: async () => ({ ok: false, error: 'Unavailable' }),
      xTweetMediaEgo: async () => ({ ok: false }) });
    const result = onlyResponse(await f.dispatch({ body: { key, url: X_POST, send } }));
    assert.equal(result.status, 502);
    assert.equal(result.body.videoUnconfirmed, key === KEY && send ? 1 : undefined);
    assert.equal(f.calls.sendVideoToQQ.length, 0);
  }
});

test('X 多动图直接列全，不依赖 gallery-dl，限制到一项时不占整帖', async () => {
  const videos = Array.from({ length: 7 }, (_, i) => ({ type: 'gif', url: VIDEO_URL.replace('fixture', 'g' + i) }));
  for (const count of [1, 7]) {
    const h = createFixture({
      getXMediaViaFx: async () => ({ videos, photos: [] }),
      downloadGalleryUrls: urls => ({ ok: true, skipped: 0, items: urls.map((src, i) => ({ kind: 'video', src, file: i + '.mp4' })) }),
    });
    const r = onlyResponse(await h.dispatch({ body: { key: KEY, url: X_POST, count } }));
    assert.equal(r.body.found, 7);
    assert.equal(r.body.sent, count);
    assert.equal(h.calls.fetchGallery.length, 0);
    assert.equal(h.calls.resolveCookiesFileFor.length, 0);
    assert.deepEqual(h.calls.sendVideoToQQ.map(c => c.opts), videos.slice(0, count).map(v => ({ urls: [v.url], asGif: true })));
  }
});
