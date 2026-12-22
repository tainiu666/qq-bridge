import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVideoOutbox } from '../src/media/video-outbox.js';
import { createVideoDeliveryTracker, videoSourceId, VIDEO_DEDUPE_MS } from '../src/video-delivery.js';
import { restoreActiveVideoLinks } from '../src/video-link-batch.js';

// 离线行为回归：模拟同源裁剪后整片任务重启，确认内存 clip intent 不丢、TTL 不变、未知回执不改。
// 只用内置库、冻结源码与模拟依赖；临时文件都在 .dispatch-tmp/ 下，结束即清理。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = path.join(ROOT, '.dispatch-tmp');
const RUN_DIR = path.join(TMP_ROOT, 'test-four-2e-' + process.pid);
const TTL = 30 * 60 * 1000;
const T0 = 1_800_000_000_000;
const KEY = 'group:12345';
const URL = 'https://www.bilibili.com/video/BV1ab411c7mD';
const SOURCE = videoSourceId(URL);
const realNow = Date.now;
let clock = T0;

function setClock(ms) { clock = ms; }
function waitTick() { return new Promise((resolve) => setTimeout(resolve, 30)); }

function makeTracker(deliveryFile) {
  return createVideoDeliveryTracker({
    file: deliveryFile,
    now: () => clock,
    log: () => {},
    write: (file, data) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(data));
    },
  });
}

function makeEnv(name) {
  const dir = path.join(RUN_DIR, name);
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const env = {
    dir, stateDir,
    deliveryFile: path.join(stateDir, 'video-delivery.json'),
    pendingFile: path.join(stateDir, 'pending-video.json'),
    wholeFile: path.join(stateDir, 'whole-video.mp4'),
    logs: [], sentTexts: [], videoSends: [], tracker: null,
  };
  fs.writeFileSync(env.wholeFile, Buffer.alloc(4096, 7));
  env.tracker = makeTracker(env.deliveryFile);
  return env;
}

function newSchedState() {
  return { schedulerDeps: null, droppedLinkSources: [], restored: [], resumed: 0, forgotten: [], detached: [] };
}

function createOutbox(env, sched) {
  const links = [];
  const active = [];
  const createVideoDownloadScheduler = (deps) => {
    sched.schedulerDeps = deps;
    return {
      videoSenderCheck: () => {},
      videoSenderCommit: () => {},
      snapshot: () => ({ links: links.map((x) => ({ ...x })), active: active.map((x) => ({ ...x })) }),
      dropPendingLinkSources: (key, sourceIds) => {
        sched.droppedLinkSources.push({ key, sourceIds: [...sourceIds] });
        const blocked = new Set(sourceIds);
        for (let i = links.length - 1; i >= 0; i--) {
          const item = links[i];
          if (item.key === key && (item.ids || []).some((id) => blocked.has(id))) links.splice(i, 1);
        }
      },
      restore: (key, lane, job) => {
        sched.restored.push({ key, lane, url: job.url, at: job.at, ids: job.ids || [] });
        links.push({ key, lane, url: job.url, at: job.at, ids: job.ids || [], status: 'queued' });
      },
      resume: () => { sched.resumed++; },
      forget: (key, source) => { sched.forgotten.push({ key, source }); },
      detach: (key, lane) => { sched.detached.push({ key, lane }); },
    };
  };
  return createVideoOutbox({
    path, STATE_DIR: env.stateDir, createVideoDownloadScheduler,
    videoDelivery: env.tracker,
    gifDeliveryPolicy: () => ({}),
    videoPlatformName: () => 'B站',
    log: (message) => env.logs.push(String(message)),
    cfg: { socialV2: { biliVideo: { enabled: true, dyx: true } } },
    runBiliDownload: async () => ({}),
    runDyxDownload: async () => ({}),
    fs,
    canonicalV2Key: (key) => String(key || '').trim(),
    videoSourceId,
    readJsonSafe: (file, fallback) => {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
    },
    videoDeliveryFile: env.deliveryFile,
    sanitizeVideoUrl: (url) => String(url || '').trim(),
    extractBiliUrls: (text) => [...String(text || '').matchAll(/https?:\/\/[^\s"'<>]+/g)]
      .map((m) => m[0]).filter((u) => /(?:bilibili\.com|b23\.tv|bili2233\.cn)/.test(u)),
    extractDyxUrls: (text) => [...String(text || '').matchAll(/https?:\/\/[^\s"'<>]+/g)]
      .map((m) => m[0]).filter((u) => /(?:douyin\.com|iesdouyin\.com)/.test(u)),
    restoreActiveVideoLinks,
    sendToQQ: async (key, text, opts) => { env.sentTexts.push({ key, text, opts }); return { message_id: 1 }; },
    captureSendGuard: () => () => {},
    SELF_GUARD: { mismatch: false },
    snowlumaHealth: { connected: true, accountOnline: true },
    sendVideoToQQ: async (key, file, opts) => {
      env.videoSends.push({ key, file, opts });
      return { sent: true, format: opts.asGif ? 'gif' : 'video', sendStatus: 'sent', note: '' };
    },
    appendActivity: () => {},
    biliNoteIntroV2: () => {},
    sendBiliIntroNoteV2: async () => {},
    nudgeVideoCommentaryV2: () => {},
    VIDEO_DEDUPE_MS,
    modeKnown: true, currentMode: 'reserved2', selfUserId: '10001',
  });
}

function boot(env, sched = newSchedState()) {
  const outbox = createOutbox(env, sched);
  return { outbox, sched };
}

function wholeItem(env, at, extra = {}) {
  return {
    key: KEY, lane: 'bili', file: env.wholeFile, title: '整片', uploader: 'up', durationSec: 60,
    asGif: false, requireAudio: true, sourcePlatform: 'bili', at, ids: ['queued-video:whole-1', SOURCE], ...extra,
  };
}

// 模拟裁剪已发出：clip-intent 账本行转成已发送的裁剪记录；超过常规去重窗口后只剩持久化裁剪保护。
function finishClipAsSent(env) {
  const claimed = env.tracker.claimVariant(KEY, [SOURCE, 'clip:0-10'], [SOURCE], 'queued');
  assert.ok(claimed.record, '裁剪变体应能认领');
  env.tracker.finish(claimed.record, { status: 'sent', format: 'video' });
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('clip intent 写入 pending-video.json 并在重启后恢复未过期保护', async () => {
  setClock(T0);
  const env = makeEnv('restore');
  const first = boot(env);
  first.outbox.ensurePendingVideoLoaded();
  first.outbox.noteClipIntent(KEY, [URL]);
  assert.equal(first.outbox.hasClipIntent(KEY, [SOURCE]), true);
  const saved = JSON.parse(fs.readFileSync(env.pendingFile, 'utf8'));
  assert.equal(saved.version, 3, '保持现有持久化版本');
  assert.ok(Array.isArray(saved.items) && Array.isArray(saved.links) && Array.isArray(saved.active));
  assert.deepEqual(saved.clipIntents, [{ key: KEY, source: SOURCE, expiresAt: T0 + TTL }], 'TTL 保持 30 分钟');

  env.tracker = makeTracker(env.deliveryFile);
  const second = boot(env);
  second.outbox.ensurePendingVideoLoaded();
  assert.equal(second.outbox.hasClipIntent(KEY, [SOURCE]), true, '重启后同源裁剪保护不能丢');
  assert.equal(second.outbox.hasClipIntent(KEY, ['bili:other:1']), false);
  assert.equal(second.sched.schedulerDeps.hasClipIntent(KEY, [SOURCE]), true, '调度器拿到恢复后的判断');
  const delivery = { variantId: '', status: 'queued', ids: [SOURCE] };
  assert.equal(second.outbox.autoVideoAllowed(KEY, delivery, [SOURCE]), false, '阻止整片自动回传');
  for (const name of ['downloads', 'videoSenderCheck', 'videoSenderCommit', 'savePendingVideoV2', 'noteClipIntent',
    'hasClipIntent', 'autoVideoAllowed', 'ensurePendingVideoLoaded', 'notifyVideoGate', 'autoMediaAllowed',
    'resumeVideoWorkV2', 'flushReadyVideosV2', 'flushBiliPendingV2', 'sendReadyVideo', 'getActiveVideo']) {
    assert.ok(name in second.outbox, '保持导出接口: ' + name);
  }
});

test('整片待发项与链接任务重启后仍被同源裁剪保护拦住，不重发整片', async () => {
  setClock(T0);
  const env = makeEnv('whole-protected');
  const first = boot(env);
  first.outbox.ensurePendingVideoLoaded();
  first.outbox.noteClipIntent(KEY, [URL]);
  finishClipAsSent(env);
  // 11 分钟：超过常规去重窗口（10 分钟），仍在裁剪保护 TTL 内。
  setClock(T0 + 11 * 60 * 1000);
  env.tracker = makeTracker(env.deliveryFile);
  const saved = JSON.parse(fs.readFileSync(env.pendingFile, 'utf8'));
  saved.items = [wholeItem(env, clock)];
  saved.links = [{ key: KEY, lane: 'bili', url: URL, at: clock, ids: [SOURCE], status: 'queued', senderId: 'u1' }];
  saved.active = [{ key: KEY, lane: 'bili', url: URL, at: clock, ids: [SOURCE], status: 'processing', senderId: 'u1' }];
  fs.writeFileSync(env.pendingFile, JSON.stringify(saved));

  const second = boot(env);
  second.outbox.ensurePendingVideoLoaded();
  second.outbox.resumeVideoWorkV2();
  await second.outbox.flushBiliPendingV2(KEY);
  await waitTick();
  assert.equal(second.outbox.hasClipIntent(KEY, [SOURCE]), true, '重启后仍识别同源裁剪');
  assert.equal(env.videoSends.length, 0, '不得重发整片');
  assert.equal(second.sched.restored.length, 0, '不得恢复同源整片下载或等待链接');
  assert.equal(fs.existsSync(env.wholeFile), false, '被拦截的整片成品应清理');
  assert.ok(second.sched.droppedLinkSources.some((call) => call.key === KEY && call.sourceIds.includes(SOURCE)),
    '应把同源等待链接从调度器移除');
  const after = JSON.parse(fs.readFileSync(env.pendingFile, 'utf8'));
  assert.equal(after.items.length, 0, '整片待发项应移除');
  assert.ok(after.clipIntents.some((entry) => entry.key === KEY && entry.source === SOURCE), '未过期保护继续落盘');
});

test('保存与恢复裁剪保护不改变未知回执，也不补发整片', async () => {
  setClock(T0);
  const env = makeEnv('unconfirmed');
  const claimed = env.tracker.claim(KEY, [SOURCE, 'queued-video:whole-u'], 'queued');
  assert.ok(claimed.record);
  assert.equal(env.tracker.update(claimed.record, 'sending'), true);
  env.tracker.finish(claimed.record, { status: 'unconfirmed', format: 'video' });
  const ledgerBefore = fs.readFileSync(env.deliveryFile, 'utf8');
  const ledgerRow = JSON.parse(ledgerBefore).records.find((row) => row.ids.includes('queued-video:whole-u'));
  assert.equal(ledgerRow.status, 'unconfirmed');

  const first = boot(env);
  first.outbox.ensurePendingVideoLoaded();
  first.outbox.noteClipIntent(KEY, [URL]);
  assert.equal(first.outbox.hasClipIntent(KEY, [SOURCE]), true);
  assert.equal(fs.readFileSync(env.deliveryFile, 'utf8'), ledgerBefore, '裁剪意图落盘不得改写未确认回执');

  const saved = JSON.parse(fs.readFileSync(env.pendingFile, 'utf8'));
  saved.items = [wholeItem(env, clock, { ids: ['queued-video:whole-u', SOURCE], status: 'unconfirmed' })];
  fs.writeFileSync(env.pendingFile, JSON.stringify(saved));

  env.tracker = makeTracker(env.deliveryFile);
  const second = boot(env);
  second.outbox.ensurePendingVideoLoaded();
  await second.outbox.flushBiliPendingV2(KEY);
  await waitTick();
  assert.equal(second.outbox.hasClipIntent(KEY, [SOURCE]), true);
  assert.equal(env.videoSends.length, 0, '未知回执的整片不得自动重发');
  assert.equal(fs.existsSync(env.wholeFile), false);
  assert.equal(fs.readFileSync(env.deliveryFile, 'utf8'), ledgerBefore, '重启加载不得改写未确认回执');
  const ledgerAfter = JSON.parse(fs.readFileSync(env.deliveryFile, 'utf8'));
  const rowAfter = ledgerAfter.records.find((row) => row.ids.includes('queued-video:whole-u'));
  assert.equal(rowAfter.status, 'unconfirmed');
  assert.deepEqual(ledgerAfter.recoveryReceipts, []);
});

test('TTL 到期后不再恢复保护，整片任务按原逻辑发送', async () => {
  setClock(T0);
  const env = makeEnv('ttl');
  const first = boot(env);
  first.outbox.ensurePendingVideoLoaded();
  first.outbox.noteClipIntent(KEY, [URL]);
  finishClipAsSent(env);
  const saved = JSON.parse(fs.readFileSync(env.pendingFile, 'utf8'));
  saved.items = [wholeItem(env, T0)];
  fs.writeFileSync(env.pendingFile, JSON.stringify(saved));

  // 20 分钟：仍在 TTL 内，重启后保护恢复且拦住整片。
  setClock(T0 + 20 * 60 * 1000);
  env.tracker = makeTracker(env.deliveryFile);
  const second = boot(env);
  second.outbox.ensurePendingVideoLoaded();
  await second.outbox.flushBiliPendingV2(KEY);
  await waitTick();
  assert.equal(second.outbox.hasClipIntent(KEY, [SOURCE]), true);
  assert.equal(env.videoSends.length, 0, 'TTL 内不得重发整片');

  // 超过 30 分钟 TTL：同一进程内保护自然过期。
  setClock(T0 + 31 * 60 * 1000);
  assert.equal(second.outbox.hasClipIntent(KEY, [SOURCE]), false, '超过 TTL 后保护过期');
  const beforeExpiredRun = env.videoSends.length;
  // 上一轮被拦截的成品已被清理，换一份新的同源整片成品。
  const wholeFile2 = path.join(env.stateDir, 'whole-video-2.mp4');
  fs.writeFileSync(wholeFile2, Buffer.alloc(4096, 9));
  const fresh = JSON.parse(fs.readFileSync(env.pendingFile, 'utf8'));
  fresh.items = [{ ...wholeItem(env, clock), file: wholeFile2 }];
  fresh.links = [];
  fresh.active = [];
  fs.writeFileSync(env.pendingFile, JSON.stringify(fresh));
  env.tracker = makeTracker(env.deliveryFile);
  const third = boot(env);
  third.outbox.ensurePendingVideoLoaded();
  await third.outbox.flushBiliPendingV2(KEY);
  await waitTick();
  assert.equal(third.outbox.hasClipIntent(KEY, [SOURCE]), false);
  assert.equal(env.videoSends.length, beforeExpiredRun + 1, '保护过期后整片按原逻辑发送（证明夹具本身会重发）');
  assert.equal(env.videoSends.at(-1).opts.asGif, false);
});

test('时钟回拨也不能把恢复的保护延长到本次 TTL 之外', async () => {
  setClock(T0);
  const env = makeEnv('ttl-cap');
  const first = boot(env);
  first.outbox.ensurePendingVideoLoaded();
  first.outbox.noteClipIntent(KEY, [URL]);
  const saved = JSON.parse(fs.readFileSync(env.pendingFile, 'utf8'));
  saved.clipIntents[0].expiresAt = clock + 5 * TTL;
  fs.writeFileSync(env.pendingFile, JSON.stringify(saved));
  env.tracker = makeTracker(env.deliveryFile);
  const second = boot(env);
  second.outbox.ensurePendingVideoLoaded();
  assert.equal(second.outbox.hasClipIntent(KEY, [SOURCE]), true);
  setClock(T0 + TTL + 1);
  assert.equal(second.outbox.hasClipIntent(KEY, [SOURCE]), false, '恢复后的保护不得超过本次 TTL');
});

test('旧版 pending-video.json（无 clipIntents）保持兼容并按原行为恢复发送整片', async () => {
  setClock(T0);
  const env = makeEnv('legacy');
  fs.writeFileSync(env.pendingFile, JSON.stringify({
    version: 3,
    items: [wholeItem(env, clock, { title: '旧版整片', ids: ['queued-video:legacy-1', SOURCE] })],
    links: [], active: [],
  }));
  const run = boot(env);
  run.outbox.ensurePendingVideoLoaded();
  assert.equal(run.outbox.hasClipIntent(KEY, [SOURCE]), false);
  await run.outbox.flushBiliPendingV2(KEY);
  await waitTick();
  assert.equal(env.videoSends.length, 1, '旧文件没有裁剪保护时整片照常发送');
  assert.equal(env.videoSends[0].opts.asGif, false);
});

let failed = 0;
try {
  Date.now = () => clock;
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log('ok - ' + name);
    } catch (error) {
      failed++;
      console.log('not ok - ' + name);
      console.log(String(error?.stack || error).split('\n').map((line) => '  ' + line).join('\n'));
    }
  }
} finally {
  Date.now = realNow;
  try { fs.rmSync(RUN_DIR, { recursive: true, force: true }); } catch {}
}
console.log('');
console.log((tests.length - failed) + '/' + tests.length + ' 通过');
if (failed) process.exitCode = 1;
