import { resolveMediaFfmpegPath } from '../src/ffmpeg-path.js';
// 两个真实存在的文件供路径校验。转码调用由夹具拦截。
const fixtureConfig = process.execPath;
const fixtureEnv = process.argv[1];
const fallbackPath = resolveMediaFfmpegPath({}, {});
// 离线路由回归：只使用假下载器、假 GIF 转换、假投递账本与假 QQ 回执。
// 不启动子进程、不连接任何服务；合成素材写入 .dispatch-tmp 并在用例结束后清理。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { registerVideoGifRoutes } from '../src/media/video-gif-route.js';
import { createConsoleRouter } from '../src/console/router.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = path.join(ROOT_DIR, '.dispatch-tmp');
const PATH = '/api/media/video-gif';
const KEY = 'group:456';
const AUTH = { 'x-agent-token': 'good-token' };
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;
const SENT_NOTE = '这条媒体已发到本会话。';
const UNCONFIRMED_NOTE = '已尝试发送，QQ 回执未确认，请先核对会话消息。';

function makeFixture(t, mutate = () => {}) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const workdir = fs.mkdtempSync(path.join(TMP_ROOT, 'video-gif-route-'));
  t.after(() => fs.rmSync(workdir, { recursive: true, force: true }));
  const stateDir = path.join(workdir, 'state');
  const root = path.join(workdir, 'root');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  const source = path.join(root, 'source.mp4');
  fs.writeFileSync(source, Buffer.from('fixture-source-video'));
  const gifFile = path.join(stateDir, 'fixture.gif');
  const gifBuffer = Buffer.from('GIF89a-fixture-output');
  fs.writeFileSync(gifFile, gifBuffer);
  const calls = {
    canonical: [], tokens: [], validate: [], lookups: [], dedupes: [], remembers: [],
    gifOptions: [], policies: [], policyReturns: [], ids: [], gif: [], fileIds: [], tracked: [], preview: [], logs: [],
    ensure: 0, xDirect: [], douyin: [], download: [], cookies: [], allowed: [], results: [],
  };
  const cfg = { socialV2: { media: { ytdlpPath: 'fixture-ytdlp' }, voice: { ffmpegPath: fixtureConfig } } };
  let mode = 'reserved2';
  const deps = {
    fs, path, crypto, env: { FFMPEG_PATH: fixtureEnv }, cfg, ROOT: root, STATE_DIR: stateDir,
    get currentMode() { return mode; },
    canonicalV2Key: (value) => { calls.canonical.push(value); return /^(?:group|private):\d+$/.test(value) ? value : ''; },
    agentTokenOk: (key, token) => { calls.tokens.push({ key, token }); return token === 'good-token'; },
    validateFetchUrl: async (url) => { calls.validate.push(url); if (!/^https:\/\//.test(url)) throw new Error('blocked'); return new URL(url); },
    isXStatusLinkV2: (url) => /x\.com\/[^/]+\/status\//.test(String(url)),
    downloadXDirectBuffer: async (url, maxBytes) => { calls.xDirect.push({ url, maxBytes }); return { ok: true, buffer: Buffer.from('x-direct-video'), kind: 'video' }; },
    isDouyinUrl: (url) => /douyin\.com\//.test(String(url)),
    downloadDouyinVideo: async (url, opts) => { calls.douyin.push({ url, opts }); return { ok: true, buffer: Buffer.from('douyin-video') }; },
    douyinVideoOptions: (url, extra) => ({ fixture: 'douyin-options', url, ...extra }),
    downloadVideo: async (url, opts) => { calls.download.push({ url, opts }); return { ok: true, buffer: Buffer.from('generic-video') }; },
    resolveCookiesFileFor: async (url) => { calls.cookies.push(url); return { file: 'fixture-cookies.txt' }; },
    resolveAllowedVideoPath: (file, roots) => {
      calls.allowed.push({ file, roots });
      return file.includes('blocked') ? { ok: false, error: '只允许工作区或桥接 state 的视频文件' } : { ok: true, path: file };
    },
    gifOptionsFor: (extra) => { calls.gifOptions.push(extra); return { ffmpegPath: fixtureConfig, maxBytes: 6 * 1024 * 1024, maxSeconds: 8, fps: undefined, ...extra }; },
    gifDeliveryPolicy: (opts) => {
      calls.policies.push(opts);
      const policy = { format: 'gif', gifVariant: 'fixture-policy' };
      calls.policyReturns.push(policy);
      return policy;
    },
    ensurePendingVideoLoaded: () => { calls.ensure++; },
    videoDelivery: {
      lookup: (key, ids, own, policy) => { calls.lookups.push({ key, ids, own, policy }); return calls.existing ?? null; },
      recordDedupe: (record, ids, reason, mediaType) => { calls.dedupes.push({ record, ids, reason, mediaType }); },
      remember: (key, gifId, ids) => { calls.remembers.push({ key, gifId, ids }); },
    },
    videoDeliveryResult: (result, duplicate = false) => {
      calls.results.push({ result, duplicate });
      return { sendStatus: result.status, sent: !duplicate && result.status === 'sent', duplicate,
        format: result.format ?? 'gif', messageId: result.messageId, note: 'fixture-note' };
    },
    videoSourceId: (url) => (url ? 'url:' + url : ''),
    videoIdsForFile: async (key, file, urls) => { calls.ids.push({ key, file, urls }); return ['hash:fixture', ...urls.filter(Boolean).map((u) => 'url:' + u)]; },
    videoToGif: async (file, opts) => {
      calls.gif.push({ file, opts, exists: fs.existsSync(file), content: fs.existsSync(file) ? Buffer.from(fs.readFileSync(file)) : null });
      return { ok: true, file: gifFile, bytes: 1234, width: 480, fps: 12, seconds: 8, attempts: 1 };
    },
    gifFailureText: (stage) => stage === 'ffmpeg' ? '转 GIF 失败：本机没有可用的 ffmpeg（转码组件不可用）' : '转 GIF 失败：转码没成（原因不明）',
    videoFileId: async (file) => { calls.fileIds.push(file); return 'hash:gif-fixture'; },
    sendTrackedVideo: async (key, ids, deliver, own, mediaType, policy) => {
      calls.tracked.push({ key, ids, own, mediaType, policy });
      const receipt = await deliver(key);
      const note = receipt.status === 'sent' ? SENT_NOTE : receipt.status === 'unconfirmed' ? UNCONFIRMED_NOTE : 'fixture-note';
      return { sendStatus: receipt.status, sent: receipt.status === 'sent', duplicate: false,
        format: receipt.format, messageId: receipt.messageId, note };
    },
    sendVideoPreviewToQQ: async (scope, buffer, format) => {
      calls.preview.push({ scope, buffer: Buffer.from(buffer), format });
      return { status: 'sent', format, messageId: 7701 };
    },
    log: (message) => { calls.logs.push(String(message)); },
  };
  const fx = {
    workdir, stateDir, root, source, gifFile, gifBuffer, calls, deps,
    setMode(value) { mode = value; },
  };
  mutate(fx);
  const router = createConsoleRouter();
  registerVideoGifRoutes(router.on, deps);
  fx.call = async ({ method = 'POST', pathname = PATH, headers = {}, body } = {}) => {
    const sent = [];
    let reads = 0;
    const sendJson = (data, status = 200, options = {}) => { sent.push({ data, status, options }); };
    const readBody = async () => { reads++; return body; };
    const matched = await router.dispatch({ req: { method, headers }, url: { pathname }, readBody, sendJson });
    return { matched, sent, reads, status: sent[0]?.status, data: sent[0]?.data, options: sent[0]?.options };
  };
  return fx;
}

function cacheFilePattern(stateDir) {
  const prefix = path.join(stateDir, 'gif-cache') + path.sep;
  const escaped = prefix.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');
  return '^' + escaped + 'src-[0-9a-f-]{36}\\.mp4$';
}

test('路由只匹配 POST /api/media/video-gif，未匹配时不读取正文', async (t) => {
  const fx = makeFixture(t);
  const get = await fx.call({ method: 'GET', body: { key: KEY } });
  assert.equal(get.matched, false);
  assert.equal(get.reads, 0);
  assert.equal(get.sent.length, 0);
  const other = await fx.call({ pathname: '/api/media/video-gif-other', body: { key: KEY } });
  assert.equal(other.matched, false);
  assert.equal(other.reads, 0);
  const post = await fx.call({ headers: AUTH, body: { key: KEY, path: fx.source, send: false } });
  assert.equal(post.matched, true);
  assert.equal(post.reads, 1);
  assert.equal(post.status, 200);
});

test('key 归一化失败先返回 400，且不触碰令牌、账本、转换或发送', async (t) => {
  const fx = makeFixture(t);
  const r = await fx.call({ body: { key: 'bad-key', path: fx.source } });
  assert.equal(r.reads, 1);
  assert.equal(r.status, 400);
  assert.deepEqual(r.data, { ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' });
  assert.deepEqual(fx.calls.tokens, []);
  assert.equal(fx.calls.ensure, 0);
  assert.equal(fx.calls.lookups.length, 0);
  assert.equal(fx.calls.gif.length, 0);
  assert.equal(fx.calls.tracked.length, 0);
});

test('reserved2 缺令牌 403；普通模式无令牌可继续且模式热读取', async (t) => {
  const fx = makeFixture(t);
  const denied = await fx.call({ body: { key: KEY, path: fx.source } });
  assert.equal(denied.status, 403);
  assert.deepEqual(denied.data, { ok: false, error: 'reserved2 模式必须携带 agent token' });
  assert.equal(fx.calls.ensure, 0);
  assert.deepEqual(fx.calls.tokens, []);
  fx.setMode('normal');
  const allowed = await fx.call({ body: { key: KEY, path: fx.source, send: false } });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.data.ok, true);
  assert.deepEqual(fx.calls.tokens, []);
});

test('agent token：header 优先并 trim，body 回退，无效令牌在 path/url 互斥检查前拒绝', async (t) => {
  const fx = makeFixture(t);
  const headerWins = await fx.call({ headers: { 'x-agent-token': ' bad-token ' }, body: { key: '  group:456  ', token: 'good-token', path: fx.source, url: 'https://example.com/v' } });
  assert.equal(headerWins.status, 403);
  assert.deepEqual(headerWins.data, { ok: false, error: 'agent token 无效' });
  assert.equal(fx.calls.canonical.at(-1), 'group:456');
  assert.deepEqual(fx.calls.tokens.at(-1), { key: KEY, token: 'bad-token' });
  assert.equal(fx.calls.gif.length, 0);
  const bodyFallback = await fx.call({ body: { key: '  group:456  ', token: ' good-token ', path: fx.source, send: false } });
  assert.equal(bodyFallback.status, 200);
  assert.deepEqual(fx.calls.tokens.at(-1), { key: KEY, token: 'good-token' });
  fx.setMode('normal');
  const normalStillChecks = await fx.call({ headers: { 'x-agent-token': 'bad' }, body: { key: KEY, path: fx.source } });
  assert.equal(normalStillChecks.status, 403);
  assert.deepEqual(normalStillChecks.data, { ok: false, error: 'agent token 无效' });
});

test('path 与 url 需要且只能传一个，互斥检查早于参数整理和加载', async (t) => {
  const fx = makeFixture(t);
  fx.setMode('normal');
  const both = await fx.call({ body: { key: KEY, path: fx.source, url: 'https://example.com/v' } });
  assert.equal(both.status, 400);
  assert.deepEqual(both.data, { ok: false, error: 'path 和 url 需要且只能传一个' });
  const neither = await fx.call({ body: { key: KEY } });
  assert.equal(neither.status, 400);
  assert.deepEqual(neither.data, { ok: false, error: 'path 和 url 需要且只能传一个' });
  assert.equal(fx.calls.gifOptions.length, 0);
  assert.equal(fx.calls.ensure, 0);
  assert.equal(fx.calls.lookups.length, 0);
});

test('本地路径只允许 ROOT 内文件：越界 400，合法路径走真实转换流程', async (t) => {
  const fx = makeFixture(t);
  const blocked = await fx.call({ headers: AUTH, body: { key: KEY, path: 'blocked.mp4' } });
  assert.equal(blocked.status, 400);
  assert.deepEqual(blocked.data, { ok: false, error: '只允许工作区或桥接 state 的视频文件' });
  assert.equal(fx.calls.allowed.length, 1);
  assert.equal(fx.calls.allowed[0].file, 'blocked.mp4');
  assert.deepEqual(fx.calls.allowed[0].roots, [fx.root]);
  assert.equal(fx.calls.gif.length, 0);
  const ok = await fx.call({ headers: AUTH, body: { key: KEY, path: fx.source, send: false } });
  assert.equal(ok.status, 200);
  assert.deepEqual(fx.calls.allowed.at(-1), { file: fx.source, roots: [fx.root] });
  assert.deepEqual(fx.calls.ids.at(-1), { key: KEY, file: fx.source, urls: [''] });
  assert.equal(fx.calls.gif.at(-1).file, fx.source);
  assert.equal(fx.calls.ensure, 2);
  assert.equal(fx.calls.lookups.length, 0);
  assert.equal(fx.calls.tracked.length, 0);
  assert.equal(fx.calls.preview.length, 0);
  assert.deepEqual(ok.data, { ok: true, file: fx.gifFile, bytes: 1234, width: 480, fps: 12, seconds: 8, startSec: 0, attempts: 1, sent: false, sendStatus: 'not_requested' });
  assert.deepEqual(fx.calls.results, []);
});

test('GIF 参数整理：合法值原样传递，startSec 缺省 0，policy 与转换共用同一份参数', async (t) => {
  const fx = makeFixture(t);
  fx.setMode('normal');
  const first = await fx.call({ body: { key: KEY, path: fx.source, send: false, width: 480, fps: 12, seconds: 8, maxBytes: 6291456, startSec: 2.5 } });
  assert.equal(first.status, 200);
  assert.deepEqual(fx.calls.gifOptions[0], { width: 480, fps: 12, maxSeconds: 8, maxBytes: 6291456, startSec: 2.5 });
  const expectedOpts = { ffmpegPath: fixtureConfig, maxBytes: 6291456, maxSeconds: 8, fps: 12, width: 480, startSec: 2.5 };
  assert.deepEqual(fx.calls.policies[0], expectedOpts);
  assert.deepEqual(fx.calls.gif.at(-1).opts, expectedOpts);
  assert.equal(first.data.startSec, 2.5);
  assert.equal(first.data.attempts, 1);
  const numericString = await fx.call({ body: { key: KEY, path: fx.source, send: false, startSec: '7' } });
  assert.equal(numericString.status, 200);
  assert.deepEqual(fx.calls.gifOptions.at(-1), { startSec: 7 });
  assert.equal(numericString.data.startSec, 7);
  const optionCount = fx.calls.gifOptions.length;
  const gifCount = fx.calls.gif.length;
  const invalidCases = [
    ['width', 0], ['width', 63], ['width', 65], ['width', 4096], ['width', 480.5], ['width', ''],
    ['fps', 0], ['fps', 31], ['fps', 12.5], ['fps', ''],
    ['seconds', 0], ['seconds', 31], ['seconds', 8.5], ['seconds', ''],
    ['maxBytes', 0], ['maxBytes', 65535], ['maxBytes', 12 * 1024 * 1024 + 1],
    ['startSec', -1], ['startSec', 3601], ['startSec', 'abc'], ['startSec', null],
  ];
  for (const [field, value] of invalidCases) {
    const r = await fx.call({ body: { key: KEY, path: fx.source, send: false, [field]: value } });
    assert.equal(r.status, 400, `${field}=${String(value)} 应被拒绝`);
    assert.equal(r.data.ok, false);
    assert.match(r.data.error, /GIF 参数不合法/);
  }
  assert.equal(fx.calls.gifOptions.length, optionCount, '非法参数不得进入策略或转换');
  assert.equal(fx.calls.gif.length, gifCount, '非法参数不得触发转换');
});

test('URL 先做来源去重查询再做公网地址校验，校验失败 400 且不下载', async (t) => {
  const fx = makeFixture(t);
  const url = 'ftp://invalid.example/video.mp4';
  const r = await fx.call({ headers: AUTH, body: { key: KEY, url } });
  assert.equal(r.status, 400);
  assert.deepEqual(r.data, { ok: false, error: '视频链接必须指向可以访问的公网地址' });
  assert.equal(fx.calls.ensure, 1);
  assert.equal(fx.calls.lookups.length, 1);
  assert.equal(fx.calls.lookups[0].key, KEY);
  assert.deepEqual(fx.calls.lookups[0].ids, ['url:' + url]);
  assert.equal(fx.calls.lookups[0].own, null);
  assert.equal(fx.calls.lookups[0].policy, fx.calls.policyReturns[0]);
  assert.deepEqual(fx.calls.validate, [url]);
  assert.equal(fx.calls.xDirect.length, 0);
  assert.equal(fx.calls.download.length, 0);
  assert.equal(fx.calls.ids.length, 0);
  assert.equal(fx.calls.gif.length, 0);
});

test('已有 URL 投递记录直接返回 duplicate 并记账，不下载不转换', async (t) => {
  const existing = { status: 'unconfirmed', format: 'gif' };
  const fx = makeFixture(t, (f) => { f.calls.existing = existing; });
  const url = 'https://example.com/video.mp4';
  const r = await fx.call({ headers: AUTH, body: { key: KEY, url } });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.sendStatus, 'unconfirmed');
  assert.equal(r.data.sent, false);
  assert.equal(r.data.duplicate, true);
  assert.equal(r.data.note, 'fixture-note');
  assert.equal(fx.calls.dedupes.length, 1);
  assert.equal(fx.calls.dedupes[0].record, existing);
  assert.deepEqual(fx.calls.dedupes[0].ids, ['url:' + url]);
  assert.equal(fx.calls.dedupes[0].reason, 'video-gif');
  assert.equal(fx.calls.dedupes[0].mediaType, 'gif');
  assert.deepEqual(fx.calls.results, [{ result: existing, duplicate: true }]);
  assert.equal(fx.calls.validate.length, 0);
  assert.equal(fx.calls.xDirect.length, 0);
  assert.equal(fx.calls.download.length, 0);
  assert.equal(fx.calls.gif.length, 0);
  assert.equal(fx.calls.tracked.length, 0);
});

test('send:false 不查询旧记录、不发送，但仍转换并 remember', async (t) => {
  const fx = makeFixture(t, (f) => { f.calls.existing = { status: 'sent', format: 'gif' }; });
  const url = 'https://example.com/video.mp4';
  const r = await fx.call({ headers: AUTH, body: { key: KEY, url, send: false } });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.sent, false);
  assert.equal(r.data.sendStatus, 'not_requested');
  assert.equal(r.data.duplicate, undefined);
  assert.equal(fx.calls.lookups.length, 0);
  assert.equal(fx.calls.dedupes.length, 0);
  assert.equal(fx.calls.download.length, 1);
  assert.equal(fx.calls.gif.length, 1);
  assert.equal(fx.calls.fileIds.length, 1);
  assert.deepEqual(fx.calls.remembers, [{ key: KEY, gifId: 'hash:gif-fixture', ids: ['hash:fixture', 'url:' + url] }]);
  assert.equal(fx.calls.tracked.length, 0);
  assert.equal(fx.calls.preview.length, 0);
});

test('通用链接下载：200MB 上限、yt-dlp/ffmpeg/cookie 参数、临时输入、转换、发送与清理', async (t) => {
  const fx = makeFixture(t);
  const url = 'https://example.com/video.mp4';
  const r = await fx.call({ headers: AUTH, body: { key: KEY, url, startSec: 1.5 } });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.file, fx.gifFile);
  assert.equal(r.data.bytes, 1234);
  assert.equal(r.data.width, 480);
  assert.equal(r.data.fps, 12);
  assert.equal(r.data.seconds, 8);
  assert.equal(r.data.startSec, 1.5);
  assert.equal(r.data.attempts, 1);
  assert.equal(r.data.sent, true);
  assert.equal(r.data.sendStatus, 'sent');
  assert.equal(r.data.duplicate, false);
  assert.equal(r.data.format, 'gif');
  assert.equal(r.data.messageId, 7701);
  assert.equal(r.data.note, SENT_NOTE);
  assert.deepEqual(fx.calls.validate, [url]);
  assert.deepEqual(fx.calls.cookies, [url]);
  assert.equal(fx.calls.download.length, 1);
  assert.equal(fx.calls.download[0].url, url);
  assert.deepEqual(fx.calls.download[0].opts, { ytdlpPath: 'fixture-ytdlp', ffmpegPath: fixtureConfig, maxBytes: MAX_DOWNLOAD_BYTES, maxHeight: 720, timeoutMs: 180000, cookiesFile: 'fixture-cookies.txt' });
  assert.equal(fx.calls.xDirect.length, 0);
  assert.equal(fx.calls.douyin.length, 0);
  const tempInput = fx.calls.ids[0].file;
  assert.equal(fx.calls.ids[0].key, KEY);
  assert.deepEqual(fx.calls.ids[0].urls, [url]);
  assert.match(tempInput, new RegExp(cacheFilePattern(fx.stateDir)));
  assert.equal(fx.calls.gif.length, 1);
  assert.equal(fx.calls.gif[0].file, tempInput);
  assert.equal(fx.calls.gif[0].exists, true);
  assert.deepEqual(fx.calls.gif[0].content, Buffer.from('generic-video'));
  assert.equal(fs.existsSync(tempInput), false);
  assert.deepEqual(fx.calls.lookups.map((x) => x.ids), [['url:' + url], ['hash:fixture', 'url:' + url]]);
  assert.equal(fx.calls.lookups[0].own, null);
  assert.equal(fx.calls.lookups[1].own, null);
  assert.deepEqual(fx.calls.remembers, [{ key: KEY, gifId: 'hash:gif-fixture', ids: ['hash:fixture', 'url:' + url] }]);
  assert.deepEqual(fx.calls.fileIds, [fx.gifFile]);
  assert.equal(fx.calls.tracked.length, 1);
  assert.equal(fx.calls.tracked[0].key, KEY);
  assert.deepEqual(fx.calls.tracked[0].ids, ['hash:fixture', 'url:' + url, 'hash:gif-fixture']);
  assert.equal(fx.calls.tracked[0].own, null);
  assert.equal(fx.calls.tracked[0].mediaType, 'gif');
  assert.equal(fx.calls.tracked[0].policy, fx.calls.policyReturns[0]);
  assert.equal(fx.calls.preview.length, 1);
  assert.equal(fx.calls.preview[0].scope, KEY);
  assert.equal(fx.calls.preview[0].format, 'gif');
  assert.deepEqual(fx.calls.preview[0].buffer, fx.gifBuffer);
  assert.deepEqual(fx.calls.logs, []);
});

test('下载 ffmpeg 路径优先级：config 优先、其次 env、都缺省用自带或 PATH；cookie 缺失传 undefined', async (t) => {
  const fromConfig = makeFixture(t, (f) => {
    f.deps.env = {};
    f.deps.cfg = { socialV2: { voice: { ffmpegPath: fixtureConfig } } };
    f.deps.resolveCookiesFileFor = async (url) => { f.calls.cookies.push(url); return {}; };
  });
  const url = 'https://example.com/video.mp4';
  const r1 = await fromConfig.call({ headers: AUTH, body: { key: KEY, url, send: false } });
  assert.equal(r1.status, 200);
  const opts1 = fromConfig.calls.download[0].opts;
  assert.equal(opts1.ytdlpPath, undefined);
  assert.equal(opts1.ffmpegPath, fixtureConfig);
  assert.equal(opts1.maxBytes, MAX_DOWNLOAD_BYTES);
  assert.equal(opts1.maxHeight, 720);
  assert.equal(opts1.timeoutMs, 180000);
  assert.equal(opts1.cookiesFile, undefined);
  const none = makeFixture(t, (f) => {
    f.deps.env = {};
    f.deps.cfg = {};
    f.deps.resolveCookiesFileFor = async (url) => { f.calls.cookies.push(url); return {}; };
  });
  const r2 = await none.call({ headers: AUTH, body: { key: KEY, url, send: false } });
  assert.equal(r2.status, 200);
  const opts2 = none.calls.download[0].opts;
  assert.equal(opts2.ytdlpPath, undefined);
  assert.equal(opts2.ffmpegPath, fallbackPath);
  assert.equal(opts2.maxBytes, MAX_DOWNLOAD_BYTES);
  assert.equal(opts2.maxHeight, 720);
  assert.equal(opts2.timeoutMs, 180000);
  assert.equal(opts2.cookiesFile, undefined);
});

test('X 直链优先走 downloadXDirectBuffer，成功不回落；photos/none 不回落通用下载', async (t) => {
  const url = 'https://x.com/fixture/status/1234567890/video/2';
  const ok = makeFixture(t);
  const r = await ok.call({ headers: AUTH, body: { key: KEY, url, send: false } });
  assert.equal(r.status, 200);
  assert.deepEqual(ok.calls.xDirect, [{ url, maxBytes: MAX_DOWNLOAD_BYTES }]);
  assert.equal(ok.calls.download.length, 0);
  const tempInput = ok.calls.ids[0].file;
  assert.match(tempInput, new RegExp(cacheFilePattern(ok.stateDir)));
  assert.equal(ok.calls.gif[0].exists, true);
  assert.deepEqual(ok.calls.gif[0].content, Buffer.from('x-direct-video'));
  assert.equal(fs.existsSync(tempInput), false);
  for (const kind of ['photos', 'none']) {
    const skipped = makeFixture(t, (f) => {
      f.deps.downloadXDirectBuffer = async (u, maxBytes) => { f.calls.xDirect.push({ url: u, maxBytes }); return { ok: false, kind }; };
    });
    const failed = await skipped.call({ headers: AUTH, body: { key: KEY, url } });
    assert.equal(failed.status, 502);
    assert.equal(failed.options.safeError, true);
    assert.deepEqual(failed.data, { ok: false, error: '转 GIF 失败：没有取得链接对应的视频', stage: 'download' });
    assert.deepEqual(skipped.calls.xDirect, [{ url, maxBytes: MAX_DOWNLOAD_BYTES }]);
    assert.equal(skipped.calls.download.length, 0);
    assert.equal(skipped.calls.ids.length, 0);
    assert.equal(skipped.calls.gif.length, 0);
    assert.equal(fs.existsSync(path.join(skipped.stateDir, 'gif-cache')), false);
    assert.deepEqual(skipped.calls.logs, ['[gif] 下载失败：']);
  }
});

test('抖音链接走 downloadDouyinVideo 与 douyinVideoOptions，200MB 上限不变', async (t) => {
  const url = 'https://www.douyin.com/video/900000000000000001';
  const fx = makeFixture(t);
  const r = await fx.call({ headers: AUTH, body: { key: KEY, url, send: false } });
  assert.equal(r.status, 200);
  assert.equal(fx.calls.douyin.length, 1);
  assert.equal(fx.calls.douyin[0].url, url);
  assert.deepEqual(fx.calls.douyin[0].opts, { fixture: 'douyin-options', url, maxBytes: MAX_DOWNLOAD_BYTES });
  assert.equal(fx.calls.xDirect.length, 0);
  assert.equal(fx.calls.download.length, 0);
  const tempInput = fx.calls.ids[0].file;
  assert.match(tempInput, new RegExp(cacheFilePattern(fx.stateDir)));
  assert.deepEqual(fx.calls.gif[0].content, Buffer.from('douyin-video'));
  assert.equal(fs.existsSync(tempInput), false);
});

test('下载失败固定 502 安全文案，日志只保留截断后的内部错误，且不落临时文件', async (t) => {
  const secret = 'internal-download-error-' + 'E'.repeat(300);
  const fx = makeFixture(t, (f) => {
    f.deps.downloadVideo = async (url, opts) => { f.calls.download.push({ url, opts }); return { ok: false, error: secret }; };
  });
  const url = 'https://example.com/video.mp4';
  const r = await fx.call({ headers: AUTH, body: { key: KEY, url } });
  assert.equal(r.status, 502);
  assert.equal(r.options.safeError, true);
  assert.deepEqual(r.data, { ok: false, error: '转 GIF 失败：没有取得链接对应的视频', stage: 'download' });
  assert.equal(JSON.stringify(r.data).includes('internal-download-error'), false);
  assert.deepEqual(fx.calls.logs, ['[gif] 下载失败：' + secret.slice(0, 160)]);
  assert.equal(fx.calls.ids.length, 0);
  assert.equal(fx.calls.gif.length, 0);
  assert.equal(fx.calls.tracked.length, 0);
  assert.equal(fs.existsSync(path.join(fx.stateDir, 'gif-cache')), false);
});

test('下载后 videoIdsForFile 抛错：finally 删除临时输入，返回通用 502 并记日志', async (t) => {
  const fx = makeFixture(t, (f) => {
    f.deps.videoIdsForFile = async (key, file, urls) => {
      f.calls.seenTemp = file;
      f.calls.seenExisted = fs.existsSync(file);
      f.calls.seenContent = Buffer.from(fs.readFileSync(file));
      throw new Error('boom after download');
    };
  });
  const url = 'https://example.com/video.mp4';
  const r = await fx.call({ headers: AUTH, body: { key: KEY, url } });
  assert.equal(r.status, 502);
  assert.equal(r.options.safeError, true);
  assert.deepEqual(r.data, { ok: false, error: '转 GIF 失败：准备或处理视频时发生错误' });
  assert.equal(fx.calls.seenExisted, true);
  assert.deepEqual(fx.calls.seenContent, Buffer.from('generic-video'));
  assert.match(fx.calls.seenTemp, new RegExp(cacheFilePattern(fx.stateDir)));
  assert.equal(fs.existsSync(fx.calls.seenTemp), false);
  assert.deepEqual(fx.calls.logs, ['[gif] 处理异常：boom after download']);
  assert.equal(fx.calls.gif.length, 0);
  assert.equal(fx.calls.tracked.length, 0);
  assert.equal(fx.calls.preview.length, 0);
  assert.equal(fx.calls.remembers.length, 0);
});

test('转换失败按阶段返回固定文案，透出 stage/attempts，内部错误只进日志，临时文件清理', async (t) => {
  const internal = 'spawn ffmpeg ENOENT secret-token /private/ffmpeg/path';
  const fx = makeFixture(t, (f) => {
    f.deps.videoToGif = async (file, opts) => { f.calls.gif.push({ file, opts }); return { ok: false, stage: 'ffmpeg', attempts: 4, error: internal }; };
  });
  const url = 'https://example.com/video.mp4';
  const r = await fx.call({ headers: AUTH, body: { key: KEY, url } });
  assert.equal(r.status, 502);
  assert.equal(r.options.safeError, true);
  assert.deepEqual(r.data, { ok: false, error: '转 GIF 失败：本机没有可用的 ffmpeg（转码组件不可用）', stage: 'ffmpeg', attempts: 4 });
  assert.equal(JSON.stringify(r.data).includes('secret-token'), false);
  const tempInput = fx.calls.gif[0].file;
  assert.match(tempInput, new RegExp(cacheFilePattern(fx.stateDir)));
  assert.deepEqual(fx.calls.logs, ['[gif] 转换失败 ' + tempInput + '：stage=ffmpeg attempts=4 ' + internal]);
  assert.equal(fs.existsSync(tempInput), false);
  assert.equal(fx.calls.remembers.length, 0);
  assert.equal(fx.calls.tracked.length, 0);
  assert.equal(fx.calls.preview.length, 0);
  const unknown = makeFixture(t, (f) => {
    f.deps.videoToGif = async (file, opts) => { f.calls.gif.push({ file, opts }); return { ok: false, error: 'no stage' }; };
  });
  const r2 = await unknown.call({ headers: AUTH, body: { key: KEY, path: unknown.source, send: false } });
  assert.equal(r2.status, 502);
  assert.deepEqual(r2.data, { ok: false, error: '转 GIF 失败：转码没成（原因不明）', stage: 'unknown', attempts: 0 });
  assert.equal(unknown.calls.logs.length, 1);
  assert.match(unknown.calls.logs[0], /stage=\? attempts=0 no stage$/);
});

test('videoToGif 抛异常走统一 502 并清理 URL 临时输入', async (t) => {
  const fx = makeFixture(t, (f) => {
    f.deps.videoToGif = async (file, opts) => { f.calls.seenTemp = file; throw new Error('convert exploded'); };
  });
  const url = 'https://example.com/video.mp4';
  const r = await fx.call({ headers: AUTH, body: { key: KEY, url } });
  assert.equal(r.status, 502);
  assert.equal(r.options.safeError, true);
  assert.deepEqual(r.data, { ok: false, error: '转 GIF 失败：准备或处理视频时发生错误' });
  assert.match(fx.calls.seenTemp, new RegExp(cacheFilePattern(fx.stateDir)));
  assert.equal(fs.existsSync(fx.calls.seenTemp), false);
  assert.deepEqual(fx.calls.logs, ['[gif] 处理异常：convert exploded']);
  assert.equal(fx.calls.tracked.length, 0);
  assert.equal(fx.calls.preview.length, 0);
});

test('本地文件二次去重：videoDelivery.lookup 命中后只记 dedupe 并返回 duplicate，不转换不发送', async (t) => {
  const existing = { status: 'sending', format: 'gif' };
  const fx = makeFixture(t, (f) => { f.calls.existing = existing; });
  const r = await fx.call({ headers: AUTH, body: { key: KEY, path: fx.source } });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.duplicate, true);
  assert.equal(r.data.sendStatus, 'sending');
  assert.equal(r.data.sent, false);
  assert.equal(fx.calls.lookups.length, 1);
  assert.deepEqual(fx.calls.lookups[0].ids, ['hash:fixture']);
  assert.equal(fx.calls.dedupes.length, 1);
  assert.equal(fx.calls.dedupes[0].record, existing);
  assert.deepEqual(fx.calls.dedupes[0].ids, ['hash:fixture']);
  assert.equal(fx.calls.dedupes[0].reason, 'video-gif');
  assert.equal(fx.calls.dedupes[0].mediaType, 'gif');
  assert.deepEqual(fx.calls.results, [{ result: existing, duplicate: true }]);
  assert.equal(fx.calls.gif.length, 0);
  assert.equal(fx.calls.remembers.length, 0);
  assert.equal(fx.calls.tracked.length, 0);
  assert.equal(fx.calls.preview.length, 0);
});

test('URL 下载后第二次 lookups 命中同样去重，并删除已落盘的临时输入', async (t) => {
  const fx = makeFixture(t, (f) => {
    let count = 0;
    f.deps.videoDelivery.lookup = (key, ids, own, policy) => {
      f.calls.lookups.push({ key, ids, own, policy });
      count++;
      return count === 1 ? null : { status: 'sent', format: 'gif', messageId: 55 };
    };
  });
  const url = 'https://example.com/video.mp4';
  const r = await fx.call({ headers: AUTH, body: { key: KEY, url } });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.duplicate, true);
  assert.equal(r.data.sendStatus, 'sent');
  assert.equal(r.data.sent, false);
  assert.equal(r.data.messageId, 55);
  assert.equal(fx.calls.lookups.length, 2);
  assert.deepEqual(fx.calls.lookups[1].ids, ['hash:fixture', 'url:' + url]);
  assert.equal(fx.calls.dedupes.length, 1);
  assert.deepEqual(fx.calls.dedupes[0].ids, ['hash:fixture', 'url:' + url]);
  assert.equal(fx.calls.gif.length, 0);
  assert.equal(fx.calls.remembers.length, 0);
  assert.equal(fx.calls.tracked.length, 0);
  assert.equal(fx.calls.preview.length, 0);
  const cacheDir = path.join(fx.stateDir, 'gif-cache');
  assert.equal(fs.existsSync(cacheDir), true);
  assert.deepEqual(fs.readdirSync(cacheDir), []);
});

test('QQ 回执未确认原样透传：只提交一次，不补发视频也不改回执状态', async (t) => {
  const fx = makeFixture(t, (f) => {
    f.deps.sendVideoPreviewToQQ = async (scope, buffer, format) => {
      f.calls.preview.push({ scope, buffer: Buffer.from(buffer), format });
      return { status: 'unconfirmed', format: 'gif' };
    };
  });
  const r = await fx.call({ headers: AUTH, body: { key: KEY, path: fx.source } });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.sendStatus, 'unconfirmed');
  assert.equal(r.data.sent, false);
  assert.equal(r.data.duplicate, false);
  assert.equal(r.data.format, 'gif');
  assert.equal(r.data.messageId, undefined);
  assert.equal(r.data.note, UNCONFIRMED_NOTE);
  assert.equal(fx.calls.tracked.length, 1);
  assert.equal(fx.calls.preview.length, 1);
});

test('发送阶段抛错：转换仍算成功，回执标记 failed 并记日志，临时输入清理', async (t) => {
  const fx = makeFixture(t, (f) => {
    f.deps.sendTrackedVideo = async (key, ids, deliver, own, mediaType, policy) => {
      f.calls.tracked.push({ key, ids, own, mediaType, policy });
      await deliver(key);
      throw new Error('receipt lost after submit');
    };
  });
  const url = 'https://example.com/video.mp4';
  const r = await fx.call({ headers: AUTH, body: { key: KEY, url } });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.file, fx.gifFile);
  assert.equal(r.data.bytes, 1234);
  assert.equal(r.data.sendStatus, 'failed');
  assert.equal(r.data.sent, false);
  assert.equal(r.data.sendStatus === 'sent', false);
  assert.equal(fx.calls.remembers.length, 1);
  assert.equal(fx.calls.preview.length, 1);
  assert.deepEqual(fx.calls.logs, ['[gif] 发送失败：receipt lost after submit']);
  const tempInput = fx.calls.ids[0].file;
  assert.equal(fs.existsSync(tempInput), false);
});

test('临时文件删除异常被吞掉，不影响成功响应', async (t) => {
  const fx = makeFixture(t, (f) => {
    const realFs = f.deps.fs;
    f.deps.fs = { ...realFs, unlinkSync: (file) => { f.calls.unlinked = file; throw new Error('busy file'); } };
  });
  const url = 'https://example.com/video.mp4';
  const r = await fx.call({ headers: AUTH, body: { key: KEY, url } });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.sendStatus, 'sent');
  assert.match(fx.calls.unlinked, new RegExp(cacheFilePattern(fx.stateDir)));
  assert.equal(fs.existsSync(fx.calls.unlinked), true);
  assert.equal(fx.calls.logs.some((line) => line.includes('处理异常')), false);
});

test('biliVideo.enabled=false 时发送请求在入口被拒，不做下载/转码/发送', async (t) => {
  const fx = makeFixture(t, (f) => { f.deps.cfg.socialV2.biliVideo = { enabled: false }; });
  const r = await fx.call({ headers: AUTH, body: { key: KEY, path: fx.source } });
  assert.equal(r.status, 403);
  assert.match(r.data.error, /视频发送已临时关闭/);
  assert.equal(fx.calls.allowed.length, 0);
  assert.equal(fx.calls.gif.length, 0);
  assert.equal(fx.calls.tracked.length, 0);
  // send=false 只做本地转换、不碰 QQ，仍允许。
  const convert = await fx.call({ headers: AUTH, body: { key: KEY, path: fx.source, send: false } });
  assert.equal(convert.status, 200);
  assert.equal(convert.data.ok, true);
  assert.equal(fx.calls.tracked.length, 0);
});
