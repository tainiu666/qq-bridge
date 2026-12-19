import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVideoClipHandler } from '../src/media/video-clip-handler.js';

const JOB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = path.join(JOB_DIR, '.dispatch-tmp');
const KEY_ERROR = 'key 格式应为 group:群号 或 private:QQ号';
const DURATION_ERROR = '下载器返回片段长度与请求不符，拒绝发送';
const CLIPPED_DURATION_ERROR = '裁剪成品时长与请求不符，拒绝发送';
const SIZE_ERROR = '截取成品为空或超过 200MB 发送上限';
const FALLBACK_ERROR = '视频裁剪处理失败，请查看桥接日志';

function expectedVariant(sourceId, { startSec = 0, seconds = 10, position = '' } = {}) {
  return `clip:${sourceId}:${position === 'middle' ? `middle:${seconds}` : `start:${startSec}:${seconds}`}`;
}

function fakeResolveRange({ startSec, seconds = 10, position = '', durationSec = 0 } = {}) {
  const length = Number(seconds);
  if (!Number.isFinite(length) || length < 1 || length > 120) return { ok: false, error: '截取时长须为 1 至 120 秒' };
  if (position && position !== 'middle') return { ok: false, error: 'position 只支持 middle' };
  if (position === 'middle' && startSec !== undefined) return { ok: false, error: 'middle 与 startSec 只能指定一个' };
  const duration = Number(durationSec);
  let start = position === 'middle'
    ? (Number.isFinite(duration) && duration > 0 ? Math.max(0, (duration - length) / 2) : NaN)
    : Number(startSec ?? 0);
  if (position === 'middle' && !Number.isFinite(start)) return { ok: false, error: '无法取得视频时长，不能定位中间片段' };
  if (!Number.isFinite(start) || start < 0 || start > 43200) return { ok: false, error: '截取起点无效或超出 12 小时范围' };
  if (Number.isFinite(duration) && duration > 0) {
    if (start >= duration) return { ok: false, error: '截取起点已超过视频时长' };
    const actual = Math.min(length, duration - start);
    if (actual < 1) return { ok: false, error: '视频剩余时长不足 1 秒，无法截取' };
    return { ok: true, startSec: start, seconds: actual, durationSec: duration };
  }
  return { ok: true, startSec: start, seconds: length, durationSec: 0 };
}

function fakeSafeError(error) {
  const message = String(error?.message ?? error ?? '').trim();
  if (!message) return '视频裁剪失败';
  const safe = [
    DURATION_ERROR, CLIPPED_DURATION_ERROR, SIZE_ERROR, '截取片段没有音轨', '无法确认截取片段音轨',
    '视频裁剪或编码失败', '截取起点已超过视频时长', '视频剩余时长不足 1 秒，无法截取', FALLBACK_ERROR,
  ];
  return safe.includes(message) ? message : FALLBACK_ERROR;
}

function createHarness(t, options = {}) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(TMP_ROOT, 'clip-handler-'));
  const stateDir = path.join(tempDir, 'state');
  const workDir = path.join(stateDir, 'video-clips');
  const sourceFile = path.join(tempDir, 'source.mp4');
  fs.writeFileSync(sourceFile, 'SOURCE-CONTENT-'.repeat(20));
  const calls = [];
  const responses = [];
  const logs = [];
  const downloads = [];
  let downloadSeq = 0;

  const cfg = {
    platform: 'bilibili',
    cookies: { file: '/fake/cookies.txt' },
    python: 'fake-python',
    ffmpegPath: 'fake-ffmpeg',
    metaDuration: 10,
    claims: [],
    metaQueue: [],
    sendError: null,
    sendResult: undefined,
    unlinkThrows: false,
  };

  function makeDownload(overrides = {}) {
    downloadSeq += 1;
    const file = path.join(tempDir, `downloaded-${downloadSeq}.mp4`);
    fs.writeFileSync(file, 'FAKE-DOWNLOAD-' + downloadSeq);
    return { ok: true, file, title: '下载标题', sourceDurationSec: 10, sourceUrl: '', ...overrides, ...(overrides.file ? {} : { file }) };
  }

  function defaultClip(input, opts) {
    const content = 'FAKE-MP4-'.repeat(100);
    fs.writeFileSync(opts.output, content);
    return { ok: true, file: opts.output, bytes: Buffer.byteLength(content), startSec: opts.startSec, seconds: opts.seconds };
  }

  const videoClip = {
    VIDEO_CLIP_LIMITS: { maxSeconds: 120, maxStartSec: 43200, maxBytes: 200 * 1024 * 1024, ...(options.limits ?? {}) },
    resolveVideoClipRange(args) {
      calls.push({ name: 'resolveVideoClipRange', args });
      return cfg.resolveRange ? cfg.resolveRange(args) : fakeResolveRange(args);
    },
    clipVideo(input, opts) {
      calls.push({ name: 'clipVideo', input, opts });
      return cfg.clip ? cfg.clip(input, opts) : defaultClip(input, opts);
    },
    videoClipVariantId(id, args = {}) {
      calls.push({ name: 'videoClipVariantId', id, args });
      if (cfg.variantId) return cfg.variantId(id, args);
      if (!id) return '';
      return expectedVariant(id, args);
    },
    resolveAllowedVideoPath(p, roots) {
      calls.push({ name: 'resolveAllowedVideoPath', p, roots });
      if (cfg.resolvePath) return cfg.resolvePath(p, roots);
      return { ok: true, path: p };
    },
    safeVideoClipError(error) {
      calls.push({ name: 'safeVideoClipError', error });
      return cfg.safeError ? cfg.safeError(error) : fakeSafeError(error);
    },
    videoClipDownloadError(stage, error) {
      calls.push({ name: 'videoClipDownloadError', stage, error });
      return cfg.downloadError ? cfg.downloadError(stage, error) : `safe-download-error:${stage}:${error}`;
    },
  };

  const tracker = {
    records: [],
    claimVariant(key, identityIds, lockIds, status, mediaType = 'video', own = null) {
      const entry = { name: 'claimVariant', key, identityIds, lockIds, status, mediaType, own };
      calls.push(entry);
      const plan = cfg.claims.length ? cfg.claims.shift() : null;
      if (plan) {
        if (plan.throw) throw plan.throw;
        if (plan.existing !== undefined) return { existing: plan.existing };
        if (plan.result) return plan.result;
        if (plan.record) return { record: plan.record };
      }
      const record = own ?? { key };
      const mergedIds = [...new Set([
        ...(record.ids ?? []).filter((id) => !String(id).startsWith('clip-intent:')),
        ...identityIds,
      ])];
      const mergedLocks = [...new Set([...(record.lockIds ?? []), ...lockIds])];
      Object.assign(record, {
        key, ids: mergedIds, lockIds: mergedLocks,
        variantId: [...identityIds].reverse().find((id) => String(id).startsWith('clip:')) || record.variantId || '',
        status,
      });
      if (!tracker.records.includes(record)) tracker.records.push(record);
      entry.record = record;
      return { record };
    },
    update(record, status) {
      calls.push({ name: 'update', record, status });
      if (record) record.status = status;
      return true;
    },
    setMetadata(record, metadata) {
      calls.push({ name: 'setMetadata', record, metadata });
      if (record && metadata?.clipRange) record.clipRange = { ...metadata.clipRange };
      return true;
    },
    finish(record, result) {
      calls.push({ name: 'finish', record, result });
      if (record) { record.status = result.status; record.error = result.error; }
    },
    release(record) {
      calls.push({ name: 'release', record });
    },
    remember(key, hash, ids) {
      calls.push({ name: 'remember', key, hash, ids });
    },
  };

  const fsDep = {
    mkdirSync(...args) { return fs.mkdirSync(...args); },
    statSync(...args) {
      calls.push({ name: 'statSync', path: args[0] });
      return cfg.statSync ? cfg.statSync(...args) : fs.statSync(...args);
    },
    unlinkSync(...args) {
      calls.push({ name: 'unlinkSync', path: args[0] });
      if (cfg.unlinkThrows) throw new Error('EPERM');
      return fs.unlinkSync(...args);
    },
  };

  const deps = {
    root: tempDir,
    stateDir,
    fs: fsDep,
    videoClip,
    canonicalV2Key(value) {
      const m = /^(group|private):(\d+)$/.exec(String(value ?? '').trim());
      if (!m) return null;
      const id = Number(m[2]);
      return Number.isSafeInteger(id) && id > 0 ? `${m[1]}:${id}` : null;
    },
    ensurePendingVideoLoaded() { calls.push({ name: 'ensurePendingVideoLoaded' }); },
    videoDelivery: tracker,
    videoDeliveryResult(existing, duplicate) {
      calls.push({ name: 'videoDeliveryResult', existing, duplicate });
      if (cfg.deliveryResult) return cfg.deliveryResult(existing, duplicate);
      return { sendStatus: existing?.status ?? 'sent', duplicate: duplicate === true, messageId: 99 };
    },
    sanitizeVideoUrl(url) {
      calls.push({ name: 'sanitizeVideoUrl', url });
      return cfg.sanitize ? cfg.sanitize(url) : url;
    },
    async validateFetchUrl(url) {
      calls.push({ name: 'validateFetchUrl', url });
      if (cfg.validateError) throw new Error(cfg.validateError);
    },
    videoSourceId(url) {
      calls.push({ name: 'videoSourceId', url });
      if (cfg.videoSourceId) return cfg.videoSourceId(url);
      return url ? 'url-src:' + url : '';
    },
    async videoFileId(file) {
      calls.push({ name: 'videoFileId', file });
      if (cfg.videoFileId) return cfg.videoFileId(file);
      return 'file:' + path.basename(file);
    },
    async resolveCookiesFileFor(url) {
      calls.push({ name: 'resolveCookiesFileFor', url });
      if (cfg.cookiesError) throw cfg.cookiesError;
      return cfg.cookies;
    },
    biliPythonPath() { calls.push({ name: 'biliPythonPath' }); return cfg.python; },
    ytdlpPlatform(url) {
      calls.push({ name: 'ytdlpPlatform', url });
      return cfg.platform === undefined ? 'bilibili' : cfg.platform;
    },
    async downloadBiliVideo(url, opts) {
      calls.push({ name: 'downloadBiliVideo', url, opts });
      const result = typeof cfg.download === 'function' ? await cfg.download(url, opts) : (cfg.download ?? makeDownload({ sourceUrl: url }));
      downloads.push(result);
      return result;
    },
    async downloadWithYtDlp(url, opts) {
      calls.push({ name: 'downloadWithYtDlp', url, opts });
      const result = typeof cfg.download === 'function' ? await cfg.download(url, opts) : (cfg.download ?? makeDownload({ sourceUrl: url }));
      downloads.push(result);
      return result;
    },
    getFfmpegPath() { calls.push({ name: 'getFfmpegPath' }); return cfg.ffmpegPath; },
    async probeVideoMetaExactV2(file) {
      calls.push({ name: 'probeVideoMetaExactV2', file });
      if (cfg.metaQueue.length) return cfg.metaQueue.shift();
      if (typeof cfg.meta === 'function') return cfg.meta(file);
      return { duration: cfg.metaDuration };
    },
    async probeVideoAudio(file) {
      calls.push({ name: 'probeVideoAudio', file });
      if ('audioResult' in cfg) return typeof cfg.audioResult === 'function' ? cfg.audioResult(file) : cfg.audioResult;
      return true;
    },
    async sendTrackedVideo(key, sendIds, uploadFn, record) {
      calls.push({ name: 'sendTrackedVideo', key, sendIds, record,
        recordStatusAtSend: record?.status,
        recordClipRangeAtSend: record?.clipRange ? { ...record.clipRange } : record?.clipRange,
        recordKeyAtSend: record?.key });
      const uploadResult = await uploadFn(key);
      calls.push({ name: 'uploadFnResult', uploadResult });
      if (cfg.sendError) throw cfg.sendError;
      const result = typeof cfg.sendResult === 'function'
        ? await cfg.sendResult({ key, sendIds, record, uploadResult })
        : cfg.sendResult;
      return result ?? { sendStatus: 'sent', messageId: 42, duplicate: false };
    },
    async uploadVideoToQQ(scope, file, uploadOptions) {
      calls.push({ name: 'uploadVideoToQQ', scope, file, options: uploadOptions });
      return cfg.uploadResult ?? { status: 'sent', messageId: 42 };
    },
    log(message) { calls.push({ name: 'log', message }); logs.push(message); },
  };

  const handle = createVideoClipHandler(deps);

  const h = {
    tempDir, stateDir, workDir, sourceFile, calls, responses, logs, downloads, cfg, tracker, deps,
    mark() { return calls.length; },
    since(index) { return calls.slice(index); },
    named(name) { return calls.filter((c) => c.name === name); },
    makeDownload,
    async invoke(body) {
      const before = responses.length;
      await handle(body, (payload, status = 200, opts = {}) => { responses.push({ payload, status, opts }); });
      const sent = responses.slice(before);
      assert.equal(sent.length, 1, `expected exactly one sendJson call, got ${sent.length}`);
      return sent[0];
    },
    cleanup() {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
      try { fs.rmdirSync(TMP_ROOT); } catch {}
    },
  };
  t.after(() => h.cleanup());
  return h;
}

test('参数校验：非法输入在落盘、认领与发送前返回 400', async (t) => {
  const h = createHarness(t);
  const cases = [
    [undefined, KEY_ERROR],
    [{}, KEY_ERROR],
    [{ key: 'group:abc', url: 'https://x' }, KEY_ERROR],
    [{ key: 'group:1' }, 'url 和 path 需要且只能传一个'],
    [{ key: 'group:1', url: 'https://x', path: h.sourceFile }, 'url 和 path 需要且只能传一个'],
    [{ key: 'group:1', url: 'https://x', seconds: 0 }, '截取时长须为 1 至 120 秒'],
    [{ key: 'group:1', url: 'https://x', seconds: 121 }, '截取时长须为 1 至 120 秒'],
    [{ key: 'group:1', url: 'https://x', seconds: 'abc' }, '截取时长须为 1 至 120 秒'],
    [{ key: 'group:1', url: 'https://x', position: 'end' }, 'position 只支持 middle'],
    [{ key: 'group:1', url: 'https://x', position: 'middle', startSec: 0 }, 'middle 与 startSec 只能指定一个'],
    [{ key: 'group:1', url: 'https://x', startSec: -1 }, '截取起点无效或超出 12 小时范围'],
    [{ key: 'group:1', url: 'https://x', startSec: 43201 }, '截取起点无效或超出 12 小时范围'],
    [{ key: 'group:1', url: 'https://x', startSec: 'abc' }, '截取起点无效或超出 12 小时范围'],
  ];
  for (const [body, error] of cases) {
    const res = await h.invoke(body);
    assert.equal(res.status, 400);
    assert.deepEqual(res.payload, { ok: false, error });
    assert.deepEqual(res.opts, {});
  }
  assert.equal(h.calls.length, 0);
  assert.equal(fs.existsSync(h.workDir), false);
});

test('URL 预校验：不支持的链接或 fetch 校验拒绝返回 400', async (t) => {
  const h = createHarness(t);
  h.cfg.sanitize = () => '';
  let res = await h.invoke({ key: 'group:1', url: 'ftp://bad' });
  assert.equal(res.status, 400);
  assert.deepEqual(res.payload, { ok: false, error: '不支持该视频链接或链接格式无效' });
  assert.equal(h.named('ensurePendingVideoLoaded').length, 1);
  assert.equal(h.named('videoSourceId').length, 0);
  assert.equal(h.named('validateFetchUrl').length, 0);
  assert.equal(fs.existsSync(h.workDir), true);

  h.cfg.sanitize = () => 'https://normalized.example/v';
  h.cfg.validateError = 'x'.repeat(200);
  const mark = h.mark();
  res = await h.invoke({ key: 'group:1', url: 'https://raw.example/v' });
  assert.equal(res.status, 400);
  assert.deepEqual(res.payload, { ok: false, error: '地址被拒绝：' + 'x'.repeat(120) });
  const validate = h.since(mark).filter((c) => c.name === 'validateFetchUrl');
  assert.equal(validate.length, 1);
  assert.equal(validate[0].url, 'https://normalized.example/v');
  assert.equal(h.named('claimVariant').length, 0);
  assert.equal(h.named('downloadBiliVideo').length, 0);
});

test('URL 首轮认领命中已有记录：返回重复回执，不下载，不释放空认领', async (t) => {
  const h = createHarness(t);
  const existing = { status: 'sent', clipRange: { startSec: 3, seconds: 4 } };
  h.cfg.claims = [{ existing }];
  const res = await h.invoke({ key: ' group:00123 ', url: 'https://example.com/v' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.opts, {});
  assert.deepEqual(res.payload, { ok: true, sendStatus: 'sent', duplicate: true, messageId: 99, startSec: 3, seconds: 4 });
  const claims = h.named('claimVariant');
  assert.equal(claims.length, 1);
  const sourceId = 'url-src:https://example.com/v';
  assert.equal(claims[0].key, 'group:123');
  assert.deepEqual(claims[0].identityIds, [expectedVariant(sourceId, { startSec: 0, seconds: 10 })]);
  assert.deepEqual(claims[0].lockIds, [sourceId]);
  assert.equal(claims[0].status, 'processing');
  assert.equal(claims[0].mediaType, 'video');
  assert.equal(claims[0].own, null);
  const resultCall = h.named('videoDeliveryResult');
  assert.equal(resultCall.length, 1);
  assert.equal(resultCall[0].existing, existing);
  assert.equal(resultCall[0].duplicate, true);
  for (const name of ['downloadBiliVideo', 'downloadWithYtDlp', 'resolveCookiesFileFor', 'probeVideoMetaExactV2', 'clipVideo', 'sendTrackedVideo', 'update', 'setMetadata', 'finish', 'release', 'remember', 'uploadVideoToQQ']) {
    assert.equal(h.named(name).length, 0, name);
  }
  assert.equal(fs.readdirSync(h.workDir).length, 0);

  h.cfg.claims = [{ existing: { status: 'fallback' } }];
  h.calls.length = 0;
  h.responses.length = 0;
  const res2 = await h.invoke({ key: 'private:7', url: 'https://example.com/v2', startSec: 2, seconds: 5 });
  assert.deepEqual(res2.payload, { ok: true, sendStatus: 'fallback', duplicate: true, messageId: 99, startSec: 2, seconds: 5 });
  assert.equal(h.named('release').length, 0);
});

test('URL 下载成功（bilibili）：参数透传、精确时长、音轨、去重记账与发送回执', async (t) => {
  const h = createHarness(t);
  h.cfg.metaDuration = 5;
  const url = 'https://www.bilibili.com/video/BV1xx411c7mD';
  const res = await h.invoke({ key: ' group:00123 ', url, startSec: 2, seconds: 5 });
  assert.equal(res.status, 200);
  assert.deepEqual(res.opts, {});
  assert.deepEqual(res.payload, { ok: true, sendStatus: 'sent', messageId: 42, duplicate: false, startSec: 2, seconds: 5, bytes: 900, title: '下载标题' });
  const sourceId = 'url-src:' + url;
  const initialVariant = expectedVariant(sourceId, { startSec: 2, seconds: 5 });

  assert.equal(h.named('ensurePendingVideoLoaded').length, 1);
  const claims = h.named('claimVariant');
  assert.equal(claims.length, 1);
  assert.equal(claims[0].key, 'group:123');
  assert.deepEqual(claims[0].identityIds, [initialVariant]);
  assert.deepEqual(claims[0].lockIds, [sourceId]);
  assert.equal(claims[0].status, 'processing');
  assert.equal(claims[0].mediaType, 'video');
  assert.equal(claims[0].own, null);
  const record = claims[0].record;

  const cookies = h.named('resolveCookiesFileFor');
  assert.equal(cookies.length, 1);
  assert.equal(cookies[0].url, url);
  const dl = h.named('downloadBiliVideo');
  assert.equal(dl.length, 1);
  assert.equal(dl[0].url, url);
  assert.deepEqual(dl[0].opts, {
    dir: h.workDir, python: 'fake-python', cookieFile: '/fake/cookies.txt', maxBytes: 200 * 1024 * 1024,
    requireAudio: true, timeoutMs: 300000, ffmpegPath: 'fake-ffmpeg', section: { startSec: 2, seconds: 5 }, log: dl[0].opts.log,
  });
  assert.equal(typeof dl[0].opts.log, 'function');
  dl[0].opts.log('透传日志');
  assert.ok(h.logs.includes('[video-clip] 透传日志'));
  assert.equal(h.named('downloadWithYtDlp').length, 0);
  assert.equal(h.named('getFfmpegPath').length, 2);
  assert.equal(h.downloads.length, 1);
  const downloadedFile = h.downloads[0].file;

  const clip = h.named('clipVideo')[0];
  const outputFile = clip.opts.output;
  assert.equal(clip.input, downloadedFile);
  assert.equal(path.dirname(outputFile), h.workDir);
  assert.ok(path.basename(outputFile).startsWith('clip-') && outputFile.endsWith('.mp4'));
  assert.deepEqual({ ...clip.opts, output: outputFile }, { output: outputFile, startSec: 0, seconds: 5, ffmpegPath: 'fake-ffmpeg' });
  assert.deepEqual(h.named('probeVideoMetaExactV2').map((c) => c.file), [downloadedFile, outputFile]);
  assert.deepEqual(h.named('probeVideoAudio').map((c) => c.file), [outputFile]);

  const metadata = h.named('setMetadata');
  assert.equal(metadata.length, 1);
  assert.equal(metadata[0].record, record);
  assert.deepEqual(metadata[0].metadata, { clipRange: { startSec: 2, seconds: 5 } });
  const updates = h.named('update');
  assert.deepEqual(updates.map((u) => u.status), ['processing', 'sending']);
  assert.ok(h.calls.indexOf(metadata[0]) < h.calls.indexOf(clip));
  assert.ok(h.calls.indexOf(updates[1]) < h.calls.indexOf(h.named('sendTrackedVideo')[0]));

  const fileId = 'file:' + path.basename(outputFile);
  const remember = h.named('remember');
  assert.equal(remember.length, 1);
  assert.equal(remember[0].key, 'group:123');
  assert.equal(remember[0].hash, fileId);
  assert.deepEqual(remember[0].ids, [initialVariant]);
  assert.equal(h.named('videoFileId').length, 1);
  assert.equal(h.named('videoFileId')[0].file, outputFile);

  const st = h.named('sendTrackedVideo');
  assert.equal(st.length, 1);
  assert.equal(st[0].key, 'group:123');
  assert.deepEqual(st[0].sendIds, [initialVariant]);
  assert.equal(st[0].record, record);
  assert.equal(st[0].recordStatusAtSend, 'sending');
  assert.deepEqual(st[0].recordClipRangeAtSend, { startSec: 2, seconds: 5 });
  assert.equal(st[0].recordKeyAtSend, 'group:123');
  const upload = h.named('uploadVideoToQQ');
  assert.equal(upload.length, 1);
  assert.equal(upload[0].scope, 'group:123');
  assert.equal(upload[0].file, outputFile);
  assert.deepEqual(upload[0].options, { requireAudio: true });

  assert.equal(h.named('videoClipVariantId').length, 2);
  assert.deepEqual(h.named('videoClipVariantId')[0].args, { startSec: 2, seconds: 5, position: '' });
  assert.deepEqual(h.named('videoClipVariantId')[1].args, { startSec: 2, seconds: 5 });
  assert.equal(h.named('finish').length, 0);
  assert.equal(h.named('release').length, 0);
  assert.equal(fs.existsSync(downloadedFile), false);
  assert.equal(fs.existsSync(outputFile), false);
  assert.equal(fs.existsSync(h.sourceFile), true);
  assert.equal(fs.readdirSync(h.workDir).length, 0);
});

test('URL 平台分流：yt-dlp 兜底、未知平台与下载失败', async (t) => {
  const h = createHarness(t);
  h.cfg.platform = 'youtube';
  const url = 'https://youtu.be/abc';
  const title = 'T'.repeat(200);
  h.cfg.download = (u) => h.makeDownload({ title, sourceUrl: u });
  let res = await h.invoke({ key: 'group:1', url });
  assert.equal(res.status, 200);
  assert.equal(res.payload.ok, true);
  assert.equal(res.payload.title.length, 120);
  assert.equal(res.payload.seconds, 10);
  const yt = h.named('downloadWithYtDlp');
  assert.equal(yt.length, 1);
  assert.equal(yt[0].url, url);
  assert.deepEqual(yt[0].opts.section, { startSec: 0, seconds: 10 });
  assert.equal(h.named('downloadBiliVideo').length, 0);

  h.cfg.platform = null;
  const mark = h.mark();
  res = await h.invoke({ key: 'group:1', url: 'https://unknown.example/v' });
  assert.equal(res.status, 502);
  assert.deepEqual(res.opts, { safeError: true });
  const detail = 'safe-download-error:undefined:该平台没有可用的 yt-dlp 截取支持';
  assert.deepEqual(res.payload, { ok: false, sendStatus: 'failed', error: detail });
  const slice = h.since(mark);
  assert.equal(slice.filter((c) => c.name === 'downloadBiliVideo' || c.name === 'downloadWithYtDlp').length, 0);
  const downloadError = slice.find((c) => c.name === 'videoClipDownloadError');
  assert.equal(downloadError.stage, undefined);
  assert.equal(downloadError.error, '该平台没有可用的 yt-dlp 截取支持');
  const finished = slice.filter((c) => c.name === 'finish');
  assert.equal(finished.length, 1);
  assert.deepEqual(finished[0].result, { status: 'failed', error: detail });
  assert.ok(slice.some((c) => c.name === 'log' && c.message === '[video-clip] group:1 下载失败（unknown）：该平台没有可用的 yt-dlp 截取支持'));
  assert.equal(slice.filter((c) => c.name === 'release').length, 0);
  assert.equal(slice.filter((c) => c.name === 'clipVideo').length, 0);

  h.cfg.platform = 'bilibili';
  h.cfg.download = () => ({ ok: false, stage: 'audio' });
  const mark2 = h.mark();
  res = await h.invoke({ key: 'group:1', url: 'https://b.example/v' });
  assert.equal(res.status, 502);
  assert.deepEqual(res.opts, { safeError: true });
  assert.deepEqual(res.payload, { ok: false, sendStatus: 'failed', error: 'safe-download-error:audio:截取下载失败' });
  const slice2 = h.since(mark2);
  const downloadError2 = slice2.find((c) => c.name === 'videoClipDownloadError');
  assert.equal(downloadError2.stage, 'audio');
  assert.equal(downloadError2.error, '截取下载失败');
  assert.ok(slice2.some((c) => c.name === 'log' && c.message === '[video-clip] group:1 下载失败（audio）：'));
  const finished2 = slice2.find((c) => c.name === 'finish');
  assert.deepEqual(finished2.result, { status: 'failed', error: 'safe-download-error:audio:截取下载失败' });
  assert.equal(slice2.filter((c) => c.name === 'release').length, 0);
  assert.equal(slice2.filter((c) => c.name === 'clipVideo').length, 0);
  assert.equal(fs.readdirSync(h.workDir).length, 0);
});

test('下载结果 sourceId 变化：成功时用关联认领记录继续', async (t) => {
  const h = createHarness(t);
  const initialUrl = 'https://share.example/v';
  const resolvedUrl = 'https://resolved.example/v';
  h.cfg.download = () => h.makeDownload({ title: '关联片段', sourceUrl: resolvedUrl, sourceDurationSec: 10 });
  const res = await h.invoke({ key: 'group:5', url: initialUrl });
  assert.equal(res.payload.ok, true);
  assert.equal(res.payload.title, '关联片段');
  const initialId = 'url-src:' + initialUrl;
  const resolvedId = 'url-src:' + resolvedUrl;
  const initialVariant = expectedVariant(initialId, { startSec: 0, seconds: 10 });
  const resolvedVariant = expectedVariant(resolvedId, { startSec: 0, seconds: 10 });
  const claims = h.named('claimVariant');
  assert.equal(claims.length, 2);
  assert.equal(claims[0].key, 'group:5');
  assert.deepEqual(claims[0].identityIds, [initialVariant]);
  assert.deepEqual(claims[0].lockIds, [initialId]);
  const firstRecord = claims[0].record;
  assert.deepEqual(claims[1].identityIds, [resolvedVariant]);
  assert.deepEqual(claims[1].lockIds, [initialId, resolvedId]);
  assert.equal(claims[1].status, 'processing');
  assert.equal(claims[1].mediaType, 'video');
  assert.equal(claims[1].own, firstRecord);
  assert.equal(claims[1].record, firstRecord);
  const metadata = h.named('setMetadata');
  assert.equal(metadata.length, 1);
  assert.equal(metadata[0].record, firstRecord);
  assert.deepEqual(metadata[0].metadata, { clipRange: { startSec: 0, seconds: 10 } });
  assert.deepEqual(h.named('sendTrackedVideo')[0].sendIds, [resolvedVariant]);
  assert.deepEqual(h.named('remember')[0].ids, [resolvedVariant]);
  assert.equal(h.named('finish').length, 0);
  assert.equal(h.named('release').length, 0);
  assert.equal(fs.existsSync(h.downloads[0].file), false);
  assert.equal(fs.readdirSync(h.workDir).length, 0);
});

test('下载结果 sourceId 变化：关联认领命中重复则清理并释放原记录', async (t) => {
  const h = createHarness(t);
  const initialUrl = 'https://share.example/v';
  const resolvedUrl = 'https://resolved.example/v';
  h.cfg.download = () => h.makeDownload({ sourceUrl: resolvedUrl });
  h.cfg.claims = [null, { existing: { status: 'sent', clipRange: { startSec: 1, seconds: 4 } } }];
  const res = await h.invoke({ key: 'group:5', url: initialUrl });
  assert.equal(res.status, 200);
  assert.deepEqual(res.payload, { ok: true, sendStatus: 'sent', duplicate: true, messageId: 99, startSec: 1, seconds: 4 });
  const claims = h.named('claimVariant');
  assert.equal(claims.length, 2);
  const firstRecord = claims[0].record;
  assert.equal(h.named('release').length, 1);
  assert.equal(h.named('release')[0].record, firstRecord);
  assert.equal(h.named('finish').length, 0);
  assert.equal(h.named('clipVideo').length, 0);
  assert.equal(fs.existsSync(h.downloads[0].file), false);
  assert.equal(fs.existsSync(h.sourceFile), true);
  assert.equal(fs.readdirSync(h.workDir).length, 0);
});

test('URL 下载片段精确时长校验：拒绝分支', async (t) => {
  const cases = [
    { name: '时长为 0', download: { sourceDurationSec: 10 }, metaQueue: [{ duration: 0 }] },
    { name: '超出请求', download: { sourceDurationSec: 20 }, metaQueue: [{ duration: 10.9 }] },
    { name: '短于请求且原片时长已知', download: { sourceDurationSec: 20 }, metaQueue: [{ duration: 8.5 }] },
    { name: '短于 1 秒且原片时长未知', download: { sourceDurationSec: 0 }, metaQueue: [{ duration: 0.5 }] },
  ];
  for (const [index, item] of cases.entries()) {
    const h = createHarness(t);
    h.cfg.download = () => h.makeDownload(item.download);
    h.cfg.metaQueue = [...item.metaQueue];
    const res = await h.invoke({ key: `group:${index + 1}`, url: `https://example.com/v${index}`, startSec: 0, seconds: 10 });
    assert.equal(res.status, 502, item.name);
    assert.deepEqual(res.opts, { safeError: true }, item.name);
    assert.deepEqual(res.payload, { ok: false, sendStatus: 'failed', error: DURATION_ERROR }, item.name);
    const finished = h.named('finish');
    assert.equal(finished.length, 1, item.name);
    assert.deepEqual(finished[0].result, { status: 'failed', error: DURATION_ERROR }, item.name);
    assert.equal(h.named('release').length, 0, item.name);
    assert.equal(h.named('clipVideo').length, 0, item.name);
    assert.equal(h.named('sendTrackedVideo').length, 0, item.name);
    assert.deepEqual(h.named('update').map((u) => u.status), ['processing'], item.name);
    assert.equal(h.named('log').at(-1).message, `[video-clip] group:${index + 1} 处理失败：${DURATION_ERROR}`, item.name);
    assert.equal(fs.existsSync(h.downloads[0].file), false, item.name);
    assert.equal(fs.readdirSync(h.workDir).length, 0, item.name);
  }
});

test('URL 短尾片段（原片时长未知）更新真实时长与身份；重复认领返回重复回执', async (t) => {
  const h = createHarness(t);
  const url = 'https://example.com/short-tail';
  h.cfg.download = () => h.makeDownload({ title: '短尾', sourceDurationSec: 0 });
  h.cfg.metaQueue = [{ duration: 5.6 }, { duration: 5.6 }];
  const res = await h.invoke({ key: 'group:9', url, startSec: 0, seconds: 10 });
  assert.equal(res.payload.ok, true);
  assert.deepEqual(res.payload, { ok: true, sendStatus: 'sent', messageId: 42, duplicate: false, startSec: 0, seconds: 5.6, bytes: 900, title: '短尾' });
  const sourceId = 'url-src:' + url;
  const initialVariant = expectedVariant(sourceId, { startSec: 0, seconds: 10 });
  const actualVariant = expectedVariant(sourceId, { startSec: 0, seconds: 5.6 });
  const claims = h.named('claimVariant');
  assert.equal(claims.length, 2);
  assert.deepEqual(claims[0].identityIds, [initialVariant]);
  assert.deepEqual(claims[1].identityIds, [initialVariant, actualVariant]);
  assert.deepEqual(claims[1].lockIds, [sourceId]);
  assert.equal(claims[1].status, 'processing');
  assert.equal(claims[1].mediaType, 'video');
  assert.equal(claims[1].own, claims[0].record);
  const metadata = h.named('setMetadata');
  assert.equal(metadata.length, 1);
  assert.deepEqual(metadata[0].metadata, { clipRange: { startSec: 0, seconds: 10 } });
  const clip = h.named('clipVideo')[0];
  assert.equal(clip.opts.startSec, 0);
  assert.equal(clip.opts.seconds, 5.6);
  assert.deepEqual(h.named('remember')[0].ids, [actualVariant]);
  assert.deepEqual(h.named('sendTrackedVideo')[0].sendIds, [actualVariant]);
  assert.deepEqual(claims[0].record.clipRange, { startSec: 0, seconds: 5.6 });
  assert.deepEqual(h.named('probeVideoMetaExactV2').map((c) => c.file), [h.downloads[0].file, clip.opts.output]);
  assert.equal(h.named('finish').length, 0);
  assert.equal(h.named('release').length, 0);

  const h2 = createHarness(t);
  h2.cfg.download = () => h2.makeDownload({ sourceDurationSec: 0 });
  h2.cfg.metaQueue = [{ duration: 5.6 }];
  h2.cfg.claims = [null, { existing: { status: 'sent', clipRange: { startSec: 0, seconds: 5.6 } } }];
  const res2 = await h2.invoke({ key: 'group:9', url, seconds: 10 });
  assert.equal(res2.status, 200);
  assert.deepEqual(res2.payload, { ok: true, sendStatus: 'sent', duplicate: true, messageId: 99, startSec: 0, seconds: 5.6 });
  assert.equal(h2.named('clipVideo').length, 0);
  assert.equal(h2.named('release').length, 1);
  assert.equal(fs.existsSync(h2.downloads[0].file), false);
  assert.equal(fs.readdirSync(h2.workDir).length, 0);
});

test('range 解析失败：完成认领后标记 failed 并返回 422', async (t) => {
  const h = createHarness(t);
  h.cfg.download = () => h.makeDownload({ sourceDurationSec: 5 });
  let res = await h.invoke({ key: 'group:4', url: 'https://example.com/v', startSec: 5, seconds: 10 });
  assert.equal(res.status, 422);
  assert.deepEqual(res.opts, { safeError: true });
  assert.deepEqual(res.payload, { ok: false, sendStatus: 'failed', error: '截取起点已超过视频时长' });
  const range = h.named('resolveVideoClipRange');
  assert.equal(range.length, 1);
  assert.deepEqual(range[0].args, { startSec: 5, seconds: 10, durationSec: 5 });
  const finished = h.named('finish');
  assert.equal(finished.length, 1);
  assert.deepEqual(finished[0].result, { status: 'failed', error: '截取起点已超过视频时长' });
  assert.equal(h.named('release').length, 0);
  assert.equal(h.named('clipVideo').length, 0);
  assert.equal(fs.existsSync(h.downloads[0].file), false);

  const h2 = createHarness(t);
  h2.cfg.metaQueue = [{ duration: 5 }];
  res = await h2.invoke({ key: 'private:4', path: h2.sourceFile, startSec: 4.5, seconds: 10 });
  assert.equal(res.status, 422);
  assert.deepEqual(res.opts, { safeError: true });
  assert.deepEqual(res.payload, { ok: false, sendStatus: 'failed', error: '视频剩余时长不足 1 秒，无法截取' });
  assert.deepEqual(h2.named('resolveVideoClipRange')[0].args, { startSec: 4.5, seconds: 10, durationSec: 5 });
  assert.equal(h2.named('finish').length, 1);
  assert.equal(h2.named('release').length, 0);
  assert.equal(h2.named('clipVideo').length, 0);
  assert.equal(fs.existsSync(h2.sourceFile), true);
});

test('range 修正后变体再次认领：命中重复返回回执并释放先前记录', async (t) => {
  const h = createHarness(t);
  h.cfg.metaQueue = [{ duration: 20 }];
  h.cfg.claims = [null, { existing: { status: 'sending', clipRange: { startSec: 7, seconds: 6 } } }];
  const res = await h.invoke({ key: 'private:7', path: h.sourceFile, position: 'middle', seconds: 6 });
  assert.equal(res.status, 200);
  assert.deepEqual(res.payload, { ok: true, sendStatus: 'sending', duplicate: true, messageId: 99, startSec: 7, seconds: 6 });
  const claims = h.named('claimVariant');
  assert.equal(claims.length, 2);
  const sid = 'file:source.mp4';
  assert.deepEqual(claims[0].identityIds, [expectedVariant(sid, { startSec: 0, seconds: 6, position: 'middle' })]);
  const resolved = expectedVariant(sid, { startSec: 7, seconds: 6 });
  assert.deepEqual(claims[1].identityIds, [resolved]);
  assert.deepEqual(claims[1].lockIds, [sid]);
  assert.equal(claims[1].status, 'processing');
  assert.equal(claims[1].mediaType, 'video');
  assert.equal(claims[1].own, claims[0].record);
  const metadata = h.named('setMetadata');
  assert.equal(metadata.length, 1);
  assert.deepEqual(metadata[0].metadata, { clipRange: { startSec: 7, seconds: 6 } });
  assert.ok(h.calls.indexOf(metadata[0]) < h.calls.indexOf(claims[1]));
  assert.equal(h.named('release').length, 1);
  assert.equal(h.named('release')[0].record, claims[0].record);
  assert.equal(h.named('clipVideo').length, 0);
  assert.equal(h.named('sendTrackedVideo').length, 0);
  assert.equal(fs.existsSync(h.sourceFile), true);
  assert.equal(fs.readdirSync(h.workDir).length, 0);
});

test('本地路径校验失败返回 400；首轮重复命中返回回执且不探测', async (t) => {
  const h = createHarness(t);
  h.cfg.resolvePath = () => ({ ok: false, error: 'path 只允许工作区或桥接 state 内的文件' });
  let res = await h.invoke({ key: 'private:7', path: '/outside/v.mp4' });
  assert.equal(res.status, 400);
  assert.deepEqual(res.payload, { ok: false, error: 'path 只允许工作区或桥接 state 内的文件' });
  const resolved = h.named('resolveAllowedVideoPath');
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].p, '/outside/v.mp4');
  assert.deepEqual(resolved[0].roots, [path.resolve(h.tempDir)]);
  assert.equal(h.named('videoFileId').length, 0);
  assert.equal(h.named('claimVariant').length, 0);

  h.cfg.resolvePath = undefined;
  h.cfg.claims = [{ existing: { status: 'sent', clipRange: { startSec: 2, seconds: 3 } } }];
  res = await h.invoke({ key: 'private:0007', path: h.sourceFile, seconds: 10 });
  assert.deepEqual(res.payload, { ok: true, sendStatus: 'sent', duplicate: true, messageId: 99, startSec: 2, seconds: 3 });
  const ids = h.named('videoFileId');
  assert.equal(ids.length, 1);
  assert.equal(ids[0].file, h.sourceFile);
  const claims = h.named('claimVariant');
  assert.equal(claims.length, 1);
  assert.equal(claims[0].key, 'private:7');
  assert.deepEqual(claims[0].identityIds, [expectedVariant('file:source.mp4', { startSec: 0, seconds: 10 })]);
  assert.deepEqual(claims[0].lockIds, ['file:source.mp4']);
  assert.equal(h.named('probeVideoMetaExactV2').length, 0);
  assert.equal(h.named('clipVideo').length, 0);
  assert.equal(h.named('release').length, 0);
  assert.equal(fs.existsSync(h.sourceFile), true);
});

test('本地路径成功（middle）：二次认领、裁剪起点、精确时长、音轨与发送记账', async (t) => {
  const h = createHarness(t);
  h.cfg.metaQueue = [{ duration: 20 }, { duration: 6 }];
  const res = await h.invoke({ key: 'private:0007', path: h.sourceFile, position: 'middle', seconds: 6 });
  assert.equal(res.status, 200);
  assert.deepEqual(res.opts, {});
  assert.deepEqual(res.payload, { ok: true, sendStatus: 'sent', messageId: 42, duplicate: false, startSec: 7, seconds: 6, bytes: 900, title: '' });
  const sid = 'file:source.mp4';
  const initial = expectedVariant(sid, { startSec: 0, seconds: 6, position: 'middle' });
  const resolved = expectedVariant(sid, { startSec: 7, seconds: 6 });
  const claims = h.named('claimVariant');
  assert.equal(claims.length, 2);
  assert.equal(claims[0].key, 'private:7');
  assert.deepEqual(claims[0].identityIds, [initial]);
  assert.deepEqual(claims[0].lockIds, [sid]);
  assert.equal(claims[0].status, 'processing');
  assert.equal(claims[0].mediaType, 'video');
  assert.equal(claims[0].own, null);
  assert.deepEqual(claims[1].identityIds, [resolved]);
  assert.deepEqual(claims[1].lockIds, [sid]);
  assert.equal(claims[1].status, 'processing');
  assert.equal(claims[1].mediaType, 'video');
  assert.equal(claims[1].own, claims[0].record);
  assert.equal(claims[1].record, claims[0].record);
  const metadata = h.named('setMetadata');
  assert.equal(metadata.length, 1);
  assert.equal(metadata[0].record, claims[0].record);
  assert.deepEqual(metadata[0].metadata, { clipRange: { startSec: 7, seconds: 6 } });
  assert.ok(h.calls.indexOf(metadata[0]) < h.calls.indexOf(claims[1]));
  const updates = h.named('update');
  assert.deepEqual(updates.map((u) => u.status), ['processing', 'sending']);
  assert.equal(updates[0].record, claims[0].record);
  assert.equal(updates[1].record, claims[0].record);
  assert.equal(h.named('getFfmpegPath').length, 1);
  assert.equal(h.named('downloadBiliVideo').length, 0);
  assert.equal(h.named('downloadWithYtDlp').length, 0);
  assert.equal(h.named('resolveCookiesFileFor').length, 0);
  const clip = h.named('clipVideo')[0];
  assert.equal(clip.input, h.sourceFile);
  assert.equal(path.dirname(clip.opts.output), h.workDir);
  assert.deepEqual({ startSec: clip.opts.startSec, seconds: clip.opts.seconds, ffmpegPath: clip.opts.ffmpegPath }, { startSec: 7, seconds: 6, ffmpegPath: 'fake-ffmpeg' });
  assert.deepEqual(h.named('probeVideoMetaExactV2').map((c) => c.file), [h.sourceFile, clip.opts.output]);
  assert.equal(h.named('probeVideoAudio').length, 1);
  assert.equal(h.named('probeVideoAudio')[0].file, clip.opts.output);
  const ids = h.named('videoFileId');
  assert.equal(ids.length, 2);
  assert.equal(ids[0].file, h.sourceFile);
  assert.equal(ids[1].file, clip.opts.output);
  const fileId = 'file:' + path.basename(clip.opts.output);
  const remember = h.named('remember');
  assert.equal(remember.length, 1);
  assert.equal(remember[0].key, 'private:7');
  assert.equal(remember[0].hash, fileId);
  assert.deepEqual(remember[0].ids, [resolved]);
  const st = h.named('sendTrackedVideo')[0];
  assert.equal(st.key, 'private:7');
  assert.deepEqual(st.sendIds, [resolved]);
  assert.equal(st.record, claims[0].record);
  assert.equal(st.recordStatusAtSend, 'sending');
  assert.deepEqual(st.recordClipRangeAtSend, { startSec: 7, seconds: 6 });
  const upload = h.named('uploadVideoToQQ');
  assert.equal(upload.length, 1);
  assert.equal(upload[0].scope, 'private:7');
  assert.equal(upload[0].file, clip.opts.output);
  assert.deepEqual(upload[0].options, { requireAudio: true });
  assert.equal(h.named('finish').length, 0);
  assert.equal(h.named('release').length, 0);
  assert.equal(fs.existsSync(clip.opts.output), false);
  assert.equal(fs.existsSync(h.sourceFile), true);
  assert.equal(fs.readdirSync(h.workDir).length, 0);
});

test('裁剪失败与成品时长不符：标记 failed 并返回 502，清理成品', async (t) => {
  const h = createHarness(t);
  h.cfg.metaQueue = [{ duration: 20 }];
  h.cfg.clip = () => ({ ok: false, error: '视频裁剪或编码失败' });
  let res = await h.invoke({ key: 'private:7', path: h.sourceFile, seconds: 6 });
  assert.equal(res.status, 502);
  assert.deepEqual(res.opts, { safeError: true });
  assert.deepEqual(res.payload, { ok: false, sendStatus: 'failed', error: '视频裁剪或编码失败' });
  let finished = h.named('finish');
  assert.equal(finished.length, 1);
  assert.deepEqual(finished[0].result, { status: 'failed', error: '视频裁剪或编码失败' });
  assert.equal(h.named('release').length, 0);
  assert.equal(h.named('sendTrackedVideo').length, 0);
  assert.equal(h.named('log').at(-1).message, '[video-clip] private:7 处理失败：视频裁剪或编码失败');
  assert.equal(fs.existsSync(h.sourceFile), true);

  const h2 = createHarness(t);
  h2.cfg.metaQueue = [{ duration: 20 }, { duration: 2 }];
  res = await h2.invoke({ key: 'private:7', path: h2.sourceFile, seconds: 6 });
  assert.equal(res.status, 502);
  assert.deepEqual(res.payload, { ok: false, sendStatus: 'failed', error: CLIPPED_DURATION_ERROR });
  finished = h2.named('finish');
  assert.equal(finished.length, 1);
  assert.deepEqual(finished[0].result, { status: 'failed', error: CLIPPED_DURATION_ERROR });
  assert.equal(fs.existsSync(h2.named('clipVideo')[0].opts.output), false);
  assert.equal(fs.existsSync(h2.sourceFile), true);
  assert.equal(h2.named('release').length, 0);

  const h3 = createHarness(t);
  h3.cfg.metaQueue = [{ duration: 10 }, { duration: 0 }];
  res = await h3.invoke({ key: 'private:7', path: h3.sourceFile, seconds: 10 });
  assert.equal(res.status, 502);
  assert.deepEqual(res.payload, { ok: false, sendStatus: 'failed', error: CLIPPED_DURATION_ERROR });
  assert.equal(fs.existsSync(h3.named('clipVideo')[0].opts.output), false);
  assert.equal(h3.named('release').length, 0);
});

test('成品大小校验：空文件或超过上限拒绝发送', async (t) => {
  const h = createHarness(t);
  h.cfg.metaQueue = [{ duration: 10 }, { duration: 10 }];
  h.cfg.clip = (input, opts) => { fs.writeFileSync(opts.output, ''); return { ok: true, file: opts.output }; };
  let res = await h.invoke({ key: 'private:7', path: h.sourceFile, seconds: 10 });
  assert.equal(res.status, 502);
  assert.deepEqual(res.opts, { safeError: true });
  assert.deepEqual(res.payload, { ok: false, sendStatus: 'failed', error: SIZE_ERROR });
  assert.equal(fs.existsSync(h.named('clipVideo')[0].opts.output), false);
  assert.equal(h.named('probeVideoAudio').length, 0);
  assert.equal(h.named('release').length, 0);

  const h2 = createHarness(t, { limits: { maxBytes: 100 } });
  h2.cfg.metaQueue = [{ duration: 10 }, { duration: 10 }];
  res = await h2.invoke({ key: 'private:7', path: h2.sourceFile, seconds: 10 });
  assert.equal(res.status, 502);
  assert.deepEqual(res.payload, { ok: false, sendStatus: 'failed', error: SIZE_ERROR });
  assert.equal(fs.existsSync(h2.named('clipVideo')[0].opts.output), false);
  assert.equal(h2.named('probeVideoAudio').length, 0);
  assert.equal(h2.named('release').length, 0);
});

test('音轨校验：明确无音轨与无法确认都拒绝发送', async (t) => {
  for (const [audioResult, message] of [[false, '截取片段没有音轨'], [undefined, '无法确认截取片段音轨']]) {
    const h = createHarness(t);
    h.cfg.metaQueue = [{ duration: 10 }, { duration: 10 }];
    h.cfg.audioResult = audioResult;
    const res = await h.invoke({ key: 'private:7', path: h.sourceFile, seconds: 10 });
    assert.equal(res.status, 502);
    assert.deepEqual(res.opts, { safeError: true });
    assert.deepEqual(res.payload, { ok: false, sendStatus: 'failed', error: message });
    const finished = h.named('finish');
    assert.equal(finished.length, 1);
    assert.deepEqual(finished[0].result, { status: 'failed', error: message });
    assert.equal(h.named('remember').length, 0);
    assert.equal(h.named('sendTrackedVideo').length, 0);
    assert.equal(h.named('release').length, 0);
    assert.equal(fs.existsSync(h.named('clipVideo')[0].opts.output), false);
    assert.equal(fs.existsSync(h.sourceFile), true);
  }
});

test('发送结果分支：sent/fallback/unconfirmed/failed 与抛错', async (t) => {
  const h = createHarness(t);
  const cases = [
    { name: 'sent', sendResult: { sendStatus: 'sent', messageId: 42, duplicate: false },
      payload: { ok: true, sendStatus: 'sent', messageId: 42, duplicate: false, startSec: 0, seconds: 10, bytes: 900, title: '' }, status: 200, opts: {}, release: 0, finish: 0 },
    { name: 'fallback', sendResult: { sendStatus: 'fallback', messageId: 43, duplicate: true },
      payload: { ok: true, sendStatus: 'fallback', messageId: 43, duplicate: true, startSec: 0, seconds: 10, bytes: 900, title: '' }, status: 200, opts: {}, release: 0, finish: 0 },
    { name: 'unconfirmed', sendResult: { sendStatus: 'unconfirmed', duplicate: false },
      payload: { ok: false, sendStatus: 'unconfirmed', duplicate: false, startSec: 0, seconds: 10, bytes: 900, title: '' }, status: 200, opts: {}, release: 0, finish: 0 },
    { name: 'failed', sendResult: { sendStatus: 'failed', error: 'QQ 发不出去', duplicate: false },
      payload: { ok: false, sendStatus: 'failed', error: 'QQ 发不出去', duplicate: false, startSec: 0, seconds: 10, bytes: 900, title: '' }, status: 200, opts: {}, release: 1, finish: 0 },
    { name: 'throw', sendError: new Error('网络炸了'),
      payload: { ok: false, sendStatus: 'failed', error: FALLBACK_ERROR }, status: 502, opts: { safeError: true }, release: 1, finish: 0 },
  ];
  for (const item of cases) {
    h.cfg.metaQueue = [{ duration: 10 }, { duration: 10 }];
    h.cfg.sendResult = item.sendError ? undefined : item.sendResult;
    h.cfg.sendError = item.sendError ?? null;
    const mark = h.mark();
    const res = await h.invoke({ key: 'private:7', path: h.sourceFile, seconds: 10 });
    const slice = h.since(mark);
    assert.equal(res.status, item.status, item.name);
    assert.deepEqual(res.opts, item.opts, item.name);
    assert.deepEqual(res.payload, item.payload, item.name);
    assert.equal(slice.filter((c) => c.name === 'release').length, item.release, item.name);
    assert.equal(slice.filter((c) => c.name === 'finish').length, item.finish, item.name);
    assert.equal(slice.filter((c) => c.name === 'sendTrackedVideo').length, 1, item.name);
    assert.equal(slice.filter((c) => c.name === 'uploadVideoToQQ').length, 1, item.name);
    assert.equal(slice.filter((c) => c.name === 'remember').length, 1, item.name);
    const clip = slice.find((c) => c.name === 'clipVideo');
    assert.equal(fs.existsSync(clip.opts.output), false, item.name);
    assert.equal(fs.existsSync(h.sourceFile), true, item.name);
    if (item.sendError) {
      assert.ok(!JSON.stringify(res.payload).includes('网络炸了'), item.name);
      assert.equal(slice.filter((c) => c.name === 'log').at(-1).message, `[video-clip] private:7 处理失败：${FALLBACK_ERROR}`, item.name);
    }
  }
});

test('清理阶段：不删除源文件；unlink 失败不掩盖发送结果', async (t) => {
  const h = createHarness(t);
  h.cfg.metaQueue = [{ duration: 10 }, { duration: 10 }];
  h.cfg.clip = () => ({ ok: true, file: h.sourceFile });
  const res = await h.invoke({ key: 'private:7', path: h.sourceFile, seconds: 10 });
  assert.equal(res.payload.ok, true);
  const sourceBytes = fs.statSync(h.sourceFile).size;
  assert.equal(res.payload.bytes, sourceBytes);
  assert.equal(h.named('uploadVideoToQQ')[0].file, h.sourceFile);
  assert.equal(fs.existsSync(h.sourceFile), true);
  const unlinks = h.named('unlinkSync').map((c) => c.path);
  assert.ok(!unlinks.some((p) => path.resolve(p) === path.resolve(h.sourceFile)));
  assert.equal(fs.readdirSync(h.workDir).length, 0);

  const h2 = createHarness(t);
  h2.cfg.metaQueue = [{ duration: 10 }, { duration: 10 }];
  h2.cfg.unlinkThrows = true;
  const res2 = await h2.invoke({ key: 'private:7', path: h2.sourceFile, seconds: 10 });
  assert.equal(res2.payload.ok, true);
  assert.equal(res2.status, 200);
  assert.equal(h2.named('unlinkSync').length, 1);
  assert.equal(fs.existsSync(h2.named('clipVideo')[0].opts.output), true);
  assert.equal(h2.named('release').length, 0);
});

test('意外错误经 safeVideoClipError 脱敏并结束认领', async (t) => {
  const h = createHarness(t);
  h.cfg.cookiesError = new Error('internal /secret/path');
  const res = await h.invoke({ key: 'group:8', url: 'https://e.example/v', seconds: 10 });
  assert.equal(res.status, 502);
  assert.deepEqual(res.opts, { safeError: true });
  assert.deepEqual(res.payload, { ok: false, sendStatus: 'failed', error: FALLBACK_ERROR });
  assert.ok(!JSON.stringify(res.payload).includes('/secret/path'));
  const finished = h.named('finish');
  assert.equal(finished.length, 1);
  assert.deepEqual(finished[0].result, { status: 'failed', error: FALLBACK_ERROR });
  assert.equal(h.named('release').length, 0);
  assert.equal(h.named('clipVideo').length, 0);
  assert.equal(h.named('log').at(-1).message, `[video-clip] group:8 处理失败：${FALLBACK_ERROR}`);
  assert.equal(fs.readdirSync(h.workDir).length, 0);
});

test('URL middle 位置透传与空转换身份分支', async (t) => {
  const h = createHarness(t);
  h.cfg.metaDuration = 6;
  h.cfg.download = () => h.makeDownload({ sourceDurationSec: 20 });
  const res = await h.invoke({ key: 'group:3', url: 'https://e.example/v', position: 'middle', seconds: 6 });
  assert.equal(res.payload.ok, true);
  const dl = h.named('downloadBiliVideo')[0];
  assert.deepEqual(dl.opts.section, { position: 'middle', seconds: 6 });
  const range = h.named('resolveVideoClipRange')[0];
  assert.deepEqual(range.args, { position: 'middle', seconds: 6, durationSec: 20 });
  const clip = h.named('clipVideo')[0];
  assert.equal(clip.opts.startSec, 0);
  assert.equal(clip.opts.seconds, 6);
  assert.equal(res.payload.startSec, 7);
  assert.equal(res.payload.seconds, 6);
  assert.equal(h.named('claimVariant').length, 2);

  const h2 = createHarness(t);
  let calls = 0;
  h2.cfg.variantId = () => { calls += 1; return calls === 1 ? 'clip:request-v1' : ''; };
  h2.cfg.metaQueue = [{ duration: 10 }, { duration: 10 }];
  const res2 = await h2.invoke({ key: 'private:7', path: h2.sourceFile, seconds: 10 });
  assert.equal(res2.payload.ok, true);
  assert.equal(h2.named('claimVariant').length, 1);
  assert.deepEqual(h2.named('remember')[0].ids, ['clip:request-v1']);
  assert.deepEqual(h2.named('sendTrackedVideo')[0].sendIds, ['clip:request-v1']);
  assert.equal(h2.named('setMetadata').length, 1);
});

test('下载结果没有 sourceUrl 时沿用初始来源身份', async (t) => {
  const h = createHarness(t);
  h.cfg.download = () => h.makeDownload({ sourceUrl: '', title: '无来源' });
  const res = await h.invoke({ key: 'group:2', url: 'https://e.example/v', seconds: 10 });
  assert.equal(res.payload.ok, true);
  assert.equal(res.payload.title, '无来源');
  assert.equal(h.named('claimVariant').length, 1);
  const sourceId = 'url-src:https://e.example/v';
  assert.deepEqual(h.named('claimVariant')[0].identityIds, [expectedVariant(sourceId, { startSec: 0, seconds: 10 })]);
  assert.deepEqual(h.named('sendTrackedVideo')[0].sendIds, [expectedVariant(sourceId, { startSec: 0, seconds: 10 })]);
});
