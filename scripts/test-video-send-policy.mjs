// 视频发送板块回归：回执分类、风控闸门、空回执默认不自动补发（显式配置才冷却后补发一次）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyVideoDelivery, createMediaRiskGate, isQqEmptyReceipt } from '../src/video-send/receipt.js';
import { normalizeOneBotReceipt } from '../src/message-delivery.js';
import { createVideoSender } from '../src/video-send/sender.js';
import { createMessageSendQueue } from '../src/message-send-queue.js';
import { videoDeliveryResult } from '../src/media-delivery.js';
import { createVideoSendService } from '../src/video-send/service.js';
import { registerOperationsRoutes } from '../src/console/operations.js';

const tempDirs = [];
process.on('exit', () => { for (const dir of tempDirs) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} } });

const EMPTY_ERROR = 'group message delivery was not confirmed: QQ returned no message receipt; check the conversation before retrying';
const emptyReceipt = { status: 'unconfirmed', raw: { status: 'failed', retcode: 100, wording: EMPTY_ERROR }, error: EMPTY_ERROR };

test('transport 把 QQ 空回执标成 riskSignal，普通超时不算', () => {
  const empty = normalizeOneBotReceipt({ ok: true, status: 200 }, { status: 'failed', retcode: 100, wording: EMPTY_ERROR });
  assert.equal(empty.status, 'unconfirmed');
  assert.equal(empty.riskSignal, true);
  const timeout = normalizeOneBotReceipt({ ok: true, status: 200 }, { status: 'failed', retcode: 100, wording: 'timeout' });
  assert.equal(timeout.status, 'unconfirmed');
  assert.equal(timeout.riskSignal, undefined);
});

test('classifyVideoDelivery 把 sent / unconfirmed / failed 与空回执风控信号分开', () => {
  assert.deepEqual(classifyVideoDelivery({ status: 'sent', messageId: 42 }), { outcome: 'sent', riskSignal: false, reason: 'sent' });
  assert.deepEqual(classifyVideoDelivery({ status: 'sent', messageId: '-42' }), { outcome: 'sent', riskSignal: false, reason: 'sent' });
  assert.equal(classifyVideoDelivery({ status: 'sent', messageId: null }).outcome, 'unconfirmed');
  const risk = classifyVideoDelivery(emptyReceipt);
  assert.equal(risk.outcome, 'unconfirmed');
  assert.equal(risk.riskSignal, true);
  assert.equal(risk.reason, 'qq-empty-receipt');
  const timeout = classifyVideoDelivery({ status: 'unconfirmed', error: 'timeout' });
  assert.equal(timeout.riskSignal, false);
  assert.equal(classifyVideoDelivery({ status: 'failed' }).outcome, 'failed');
  assert.equal(isQqEmptyReceipt(emptyReceipt), true);
  assert.equal(isQqEmptyReceipt({ status: 'unconfirmed', error: 'timeout' }), false);
});

test('createMediaRiskGate：空回执触发冷却，waitTurn 等冷却结束，再提交按 mediaGap 间隔', async () => {
  let now = 1_000_000;
  const sleeps = [];
  const gate = createMediaRiskGate({
    cfg: { socialV2: { qqPacing: { riskCooldownMs: 30_000, mediaGapMs: 5_000 } } },
    now: () => now,
    sleep: async ms => { sleeps.push(ms); now += ms; },
    log() {},
  });
  assert.equal(gate.isPaused(), false);
  assert.equal(await gate.waitTurn(), 0);
  assert.equal(gate.noteOutcome({ riskSignal: false }), false);
  assert.equal(gate.noteOutcome({ riskSignal: true, reason: 'qq-empty-receipt' }), true);
  assert.equal(gate.isPaused(), true);
  assert.equal(gate.pauseRemaining(), 30_000);
  await gate.waitTurn();
  assert.deepEqual(sleeps, [30_000]);
  assert.equal(gate.isPaused(), false);
  gate.noteSubmitted();
  sleeps.length = 0;
  await gate.waitTurn();
  assert.deepEqual(sleeps, [5_000]);
  // 冷却中再次命中风控信号会顺延冷却，而不是缩短。
  gate.trip('qq-empty-receipt');
  assert.equal(gate.pauseRemaining(), 30_000);
  gate.noteOutcome({ riskSignal: true, reason: 'qq-empty-receipt' });
  assert.ok(gate.pauseRemaining() > 0);
});

test('biliVideo.enabled=false 总开关：视频/GIF/预览/上传均直接失败且不提交', async () => {
  let sideEffects = 0;
  const sender = createVideoSender({
    cfg: { socialV2: { biliVideo: { enabled: false } } },
    ensurePendingVideoLoaded: () => {},
    prepareVideoDelivery: async () => { sideEffects++; return { ids: ['id'], duplicate: null }; },
    videoIdsForFile: async () => { sideEffects++; return ['id']; },
    videoDelivery: { remember() {} },
    captureSendGuard: () => { sideEffects++; return () => {}; },
    messageSendQueue: { enqueue: async () => { sideEffects++; return {}; } },
    messageTransport: { postOneBot: async () => { sideEffects++; return { status: 'sent', messageId: 1 }; } },
    sendTrackedVideo: async () => { sideEffects++; return {}; },
    fs, path, STATE_DIR: os.tmpdir(), log() {},
  });
  const v = await sender.sendVideoToQQ('group:1', 'a.mp4', {});
  assert.equal(v.sendStatus, 'failed');
  assert.equal(v.sent, false);
  assert.match(v.note, /视频发送已临时关闭/);
  const gif = await sender.sendVideoToQQ('group:1', 'a.mp4', { asGif: true });
  assert.equal(gif.sendStatus, 'failed');
  assert.equal(gif.format, 'gif');
  const up = await sender.uploadVideoToQQ('group:1', 'a.mp4', {});
  assert.equal(up.status, 'failed');
  const pv = await sender.sendVideoPreviewToQQ('group:1', Buffer.from('gif'), 'gif', 'sent');
  assert.equal(pv.status, 'failed');
  assert.match(pv.error, /视频发送已临时关闭/);
  assert.equal(sideEffects, 0, '总开关关闭时不得进入准备/上传/队列');
});

test('连续空回执指数退避，成功发送后风控连击清零', () => {
  let now = 1_000_000;
  const gate = createMediaRiskGate({
    cfg: { socialV2: { qqPacing: { riskCooldownMs: 30_000, mediaGapMs: 0 } } },
    now: () => now, sleep: async () => {}, log() {},
  });
  gate.noteOutcome({ outcome: 'unconfirmed', riskSignal: true, reason: 'qq-empty-receipt' });
  assert.equal(gate.pauseRemaining(), 30_000);
  assert.equal(gate.riskStreak, 1);
  now += 30_000;
  gate.noteOutcome({ outcome: 'unconfirmed', riskSignal: true, reason: 'qq-empty-receipt' });
  assert.equal(gate.pauseRemaining(), 60_000, '连续第二次空回执应翻倍冷却');
  now += 60_000;
  gate.noteOutcome({ outcome: 'unconfirmed', riskSignal: true, reason: 'qq-empty-receipt' });
  assert.equal(gate.pauseRemaining(), 120_000);
  gate.noteOutcome({ outcome: 'sent', riskSignal: false });
  assert.equal(gate.riskStreak, 0, '成功发送后清零');
  now += 120_000;
  gate.noteOutcome({ outcome: 'unconfirmed', riskSignal: true, reason: 'qq-empty-receipt' });
  assert.equal(gate.pauseRemaining(), 30_000, '清零后回到基础冷却');
  gate.clear();
  assert.equal(gate.riskStreak, 0, '手动解除也清零');
});

test('默认冷却 5 分钟、默认媒体间隔 15 秒；配置非法值回退', () => {
  const gate = createMediaRiskGate({ cfg: {}, now: () => 0, sleep: async () => {}, log() {} });
  assert.equal(gate.riskCooldownMs(), 300_000);
  assert.equal(gate.mediaGapMs(), 15_000);
  const bad = createMediaRiskGate({ cfg: { socialV2: { qqPacing: { riskCooldownMs: 0, mediaGapMs: -1 } } }, now: () => 0, sleep: async () => {}, log() {} });
  assert.equal(bad.riskCooldownMs(), 300_000);
  assert.equal(bad.mediaGapMs(), 15_000);
  const off = createMediaRiskGate({ cfg: { socialV2: { qqPacing: { enabled: false } } }, now: () => 0, sleep: async () => {}, log() {} });
  assert.equal(off.mediaGapMs(), 0, '显式关闭限速总开关才归零');
});

const row = (seq, time, author = 2, type = 'text') => ({
  group_id: 123, user_id: author, message_type: 'group', message_seq: seq, message_id: -seq,
  time, message: [{ type, data: {} }],
});
// 与 test-video-history 同一套覆盖窗口夹具：相对 sentAt=1000 的时间。
const covered = [row(12, 1004), row(11, 1001), row(10, 993)];

function makeHarness({ histories = [covered.slice(1), covered, covered, covered, covered], first = emptyReceipt, second = { status: 'sent', messageId: 42 }, cooldown = 30_000, mediaGapMs = 0, queue = { enqueue: (_, task) => task() }, gateSleep = null, noGate = false, guardImpl = null, retryAfterRisk = false, fallbackToGif = true, fallbackFrames } = {}) {
  const submissions = [];
  const sleeps = [];
  let reads = 0;
  let sentAt = 1000;
  let cleanupCount = 0;
  let gifCalls = 0;
  let frameCalls = 0;
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-send-policy-'));
  tempDirs.push(stateDir);
  const cfg = { socialV2: { qqPacing: { riskCooldownMs: cooldown, mediaGapMs }, biliVideo: {
    retryAfterRiskEmptyReceipt: retryAfterRisk,
    ...(fallbackToGif === false ? { fallbackToGif: false } : {}),
    ...(fallbackFrames !== undefined ? { fallbackFrames } : {}),
  } } };
  const gate = createMediaRiskGate({
    cfg,
    now: () => Date.now(),
    sleep: gateSleep ?? (async ms => { sleeps.push(ms); test.mock.timers.tick(ms); }),
    log() {},
  });
  const sender = createVideoSender({
    cfg,
    ...(noGate ? {} : { mediaRiskGate: gate }),
    getVideoSelfId: () => '1',
    readVideoHistory: async (group) => {
      assert.equal(group, '123');
      const rows = histories[Math.min(reads++, histories.length - 1)];
      return rows.map(m => ({ ...m, time: sentAt + m.time - 1000 }));
    },
    historyDelay: async ms => { test.mock.timers.tick(ms); },
    captureSendGuard: guardImpl ?? (() => () => {}),
    prepareVideoForQq: async () => ({ ok: true, filePath: 'prepared.mp4', metadata: {}, cleanup: () => { cleanupCount++; } }),
    messageSendQueue: queue,
    log() {},
    sendAddressOfKey: () => ['group', '123'],
    deliveryError: d => new Error(d?.error || 'send failed'),
    definitelyNotSubmitted: () => false,
    fs, path, STATE_DIR: stateDir,
    videoToGif: async () => { gifCalls++; return { ok: false, error: 'nogif', stage: 'input' }; },
    runMediaProcess: async () => { frameCalls++; return { status: 1 }; },
    messageTransport: { postOneBot: async (_, id, parts, opts) => {
      opts.beforeSubmit();
      sentAt = Math.floor(Date.now() / 1000);
      submissions.push({ at: Date.now(), parts });
      return submissions.length === 1 ? first : second;
    } },
  });
  return { sender, gate, submissions, sleeps, reads: () => reads, cleanup: () => cleanupCount, gifCalls: () => gifCalls, frameCalls: () => frameCalls };
}

test('空回执命中风控：默认暂停媒体、不查历史、不自动补发', async () => {
  test.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const { sender, gate, submissions, reads, cleanup } = makeHarness();
    const result = await sender.uploadVideoToQQ('group:123', 'original.mp4', {});
    assert.equal(result.status, 'unconfirmed');
    assert.equal(result.riskHold, true);
    assert.equal(submissions.length, 1, '默认不得在风控空回执后自动二次上传');
    assert.equal(reads(), 0, '默认不查群历史触发补发流程');
    assert.ok(gate.isPaused(), '空回执后应暂停媒体发送');
    assert.equal(cleanup(), 1);
  } finally { test.mock.timers.reset(); }
});

test('显式开启 retryAfterRiskEmptyReceipt：冷却结束才补发一次并成功', async () => {
  test.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const { sender, gate, submissions, sleeps, cleanup } = makeHarness({ retryAfterRisk: true });
    const result = await sender.uploadVideoToQQ('group:123', 'original.mp4', {});
    assert.equal(result.status, 'sent');
    assert.equal(result.messageId, 42);
    assert.equal(submissions.length, 2);
    const gap = submissions[1].at - submissions[0].at;
    assert.ok(gap >= 30_000, '第二次提交必须等冷却结束，实际间隔 ' + gap);
    assert.ok(sleeps.some(ms => ms > 0 && ms <= 30_000));
    assert.equal(gate.pauseRemaining() <= 0, true);
    assert.equal(cleanup(), 1);
  } finally { test.mock.timers.reset(); }
});

test('显式开启重试后连续两次空回执：只补发一次，返回 riskHold + historyRetried，不第三次提交', async () => {
  test.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const { sender, gate, submissions } = makeHarness({ retryAfterRisk: true, second: emptyReceipt });
    const result = await sender.uploadVideoToQQ('group:123', 'original.mp4', {});
    assert.equal(result.status, 'unconfirmed');
    assert.equal(result.riskHold, true);
    assert.equal(result.historyRetried, true);
    assert.equal(submissions.length, 2);
    assert.ok(gate.isPaused(), '第二次仍空回执应继续暂停媒体发送');
    assert.equal(result.retryAt, gate.pausedUntil, 'retryAt 应与闸门 pausedUntil 同源');
  } finally { test.mock.timers.reset(); }
});

test('普通未确认（超时）不走风控冷却、不重试', async () => {
  test.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const timeout = { status: 'unconfirmed', error: 'timeout' };
    const { sender, gate, submissions, sleeps } = makeHarness({ first: timeout });
    const result = await sender.uploadVideoToQQ('group:123', 'original.mp4', {});
    assert.equal(result.status, 'unconfirmed');
    assert.equal(submissions.length, 1);
    assert.equal(gate.isPaused(), false);
    assert.equal(sleeps.filter(ms => ms >= 30_000).length, 0);
  } finally { test.mock.timers.reset(); }
});

test('明确拒绝走降级路径，不触发风控暂停', async () => {
  test.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const rejected = { status: 'failed', raw: { retcode: 100 }, httpStatus: 200, error: 'rejected' };
    const { sender, gate, submissions, gifCalls, frameCalls } = makeHarness({ first: rejected });
    // 降级会先转 GIF 再抽帧；这里只关心不进入风控冷却、只提交一次。
    const result = await sender.uploadVideoToQQ('group:123', 'original.mp4', {});
    assert.equal(submissions.length, 1);
    assert.notEqual(result.status, 'sent');
    assert.equal(gate.isPaused(), false);
    assert.equal(gifCalls(), 1);
    assert.equal(frameCalls() > 0, true);
  } finally { test.mock.timers.reset(); }
});

test('显式关闭自动降级后，明确拒绝不再转 GIF 或抽帧', async () => {
  test.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const rejected = { status: 'failed', raw: { retcode: 100 }, httpStatus: 200, error: 'rejected' };
    const { sender, submissions, gifCalls, frameCalls } = makeHarness({ first: rejected, fallbackToGif: false, fallbackFrames: 0 });
    const result = await sender.uploadVideoToQQ('group:123', 'original.mp4', {});
    assert.equal(result.status, 'failed');
    assert.match(result.error, /自动 GIF\/抽帧预览已关闭/);
    assert.equal(submissions.length, 1);
    assert.equal(gifCalls(), 0);
    assert.equal(frameCalls(), 0);
  } finally { test.mock.timers.reset(); }
});

test('媒体窗口频控：窗口内达到上限后等待最早一条过期', async () => {
  let now = 1_000_000;
  const sleeps = [];
  const gate = createMediaRiskGate({
    cfg: { socialV2: { qqPacing: { mediaGapMs: 0, mediaMaxPerWindow: 2, mediaWindowMs: 10_000 } } },
    now: () => now,
    sleep: async (ms) => { sleeps.push(ms); now += ms; },
    log() {},
  });
  gate.noteSubmitted();
  now += 1_000;
  gate.noteSubmitted();
  assert.equal(gate.needsWait(), true, '窗口内已到 2 条，第 3 条应等待');
  await gate.waitTurn();
  assert.deepEqual(sleeps, [9_000]);
  assert.equal(gate.needsWait(), false, '最早一条滑出窗口后恢复额度');
  gate.noteSubmitted();
  assert.equal(gate.needsWait(), true);
});

test('retcode=100 无文案空回执同样按风控暂停且默认不补发（与 isQqEmptyReceipt 同源）', async () => {
  test.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const bare = { status: 'unconfirmed', raw: { status: 'failed', retcode: 100 } };
    const { sender, submissions, gate } = makeHarness({ first: bare });
    const result = await sender.uploadVideoToQQ('group:123', 'original.mp4', {});
    assert.equal(result.status, 'unconfirmed');
    assert.equal(result.riskHold, true);
    assert.equal(submissions.length, 1);
    assert.ok(gate.isPaused());
  } finally { test.mock.timers.reset(); }
});

test('冷却等待发生在会话发送队列之外：同会话文本不被视频冷却堵住', async () => {
  test.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const queue = createMessageSendQueue();
    const waits = [];
    let releaseWait = null;
    const { sender, submissions } = makeHarness({
      queue, retryAfterRisk: true,
      gateSleep: (ms) => new Promise(resolve => {
        waits.push(ms);
        releaseWait = () => { test.mock.timers.tick(ms); resolve(); };
      }),
    });
    const upload = sender.uploadVideoToQQ('group:123', 'original.mp4', {});
    // 等第一次提交与群历史核对完成，发送器进入冷却等待。
    for (let i = 0; i < 200 && !(submissions.length === 1 && waits.length > 0); i++) {
      await new Promise(r => setImmediate(r));
    }
    assert.equal(submissions.length, 1);
    assert.equal(waits.length, 1);
    let textRan = false;
    await queue.enqueue('group:123', async () => { textRan = true; });
    assert.equal(textRan, true, '冷却期间同会话文本应能立刻入队执行');
    assert.equal(submissions.length, 1, '文本发出时视频补发仍在等冷却');
    releaseWait();
    const result = await upload;
    assert.equal(result.status, 'sent');
    assert.equal(submissions.length, 2);
    assert.ok(submissions[1].at - submissions[0].at >= 30_000);
  } finally { test.mock.timers.reset(); }
});

test('预览提交计入媒体间隔：第二次预览前等待 mediaGapMs', async () => {
  test.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const sleeps = [];
    const gate = createMediaRiskGate({
      cfg: { socialV2: { qqPacing: { riskCooldownMs: 30_000, mediaGapMs: 400 } } },
      now: () => Date.now(),
      sleep: async ms => { sleeps.push(ms); test.mock.timers.tick(ms); },
      log() {},
    });
    let sentCount = 0;
    const sender = createVideoSender({
      mediaRiskGate: gate,
      confirmedMessageId: (r) => r?.message_id ?? null,
      sendImageToQQ: async () => { sentCount++; return { message_id: 9 }; },
    });
    await sender.sendVideoPreviewToQQ('group:1', Buffer.from('gif'), 'gif', 'sent');
    await sender.sendVideoPreviewToQQ('group:1', Buffer.from('gif'), 'gif', 'sent');
    assert.equal(sentCount, 2);
    assert.deepEqual(sleeps, [400]);
  } finally { test.mock.timers.reset(); }
});

test('服务器附加状态不算空回执：normalize 不标 riskSignal，isQqEmptyReceipt 为假', () => {
  const extra = 'group message delivery was not confirmed: QQ returned additional status without a sequence; check the conversation before retrying';
  const receipt = normalizeOneBotReceipt({ ok: true, status: 200 }, { status: 'failed', retcode: 100, wording: extra });
  assert.equal(receipt.status, 'unconfirmed');
  assert.equal(receipt.riskSignal, undefined);
  assert.equal(isQqEmptyReceipt(receipt), false);
  assert.equal(classifyVideoDelivery(receipt).riskSignal, false);
});

test('补发前 guard 抛错：返回 riskHold + retryAt + historyRetried（不丢已核对/已尝试事实）', async () => {
  test.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    let blocked = false;
    const { sender, gate, submissions } = makeHarness({
      retryAfterRisk: true,
      guardImpl: () => () => { if (blocked) throw new Error('QQ 账号已变化'); },
      // 首次提交与历史核对期间不拦；进入冷却等待时开始拦（模拟补发前 guard 失败）。
      gateSleep: (ms) => { blocked = true; test.mock.timers.tick(ms); },
    });
    const result = await sender.uploadVideoToQQ('group:123', 'original.mp4', {});
    assert.equal(result.status, 'unconfirmed');
    assert.equal(result.riskHold, true);
    assert.equal(result.historyRetried, true);
    assert.equal(result.retryAt, gate.pausedUntil);
    assert.equal(submissions.length, 1, 'guard 拦下后不应有第二次提交');
  } finally { test.mock.timers.reset(); }
});

test('无风控闸门时空回执默认不自动补发；提示明确不会自动重发', async () => {
  test.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const { sender, submissions } = makeHarness({ noGate: true, second: emptyReceipt });
    const result = await sender.uploadVideoToQQ('group:123', 'original.mp4', {});
    assert.equal(result.status, 'unconfirmed');
    assert.equal(result.riskHold, true);
    assert.equal(result.historyRetried, undefined);
    assert.equal('retryAt' in result, false);
    assert.equal(submissions.length, 1);
    const view = videoDeliveryResult(result);
    assert.equal('retryAt' in view, false);
    assert.match(view.note, /不会自动重发/);
    assert.doesNotMatch(view.note, /自动补发一次/);
    const paused = videoDeliveryResult({ status: 'unconfirmed', riskHold: true, retryAt: 123 });
    assert.match(paused.note, /媒体发送已暂停/);
    assert.match(paused.note, /不会自动补发/);
    assert.equal(paused.retryAt, 123);
    const stopped = videoDeliveryResult({ status: 'unconfirmed', riskHold: true });
    assert.match(stopped.note, /不会自动重发/);
    assert.doesNotMatch(stopped.note, /自动补发/);
  } finally { test.mock.timers.reset(); }
});

test('两条并发视频：槽位内复核闸门，第二条延后补入队，提交间隔不小于 mediaGapMs', async () => {
  test.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const queue = createMessageSendQueue();
    const { sender, submissions, gate } = makeHarness({
      queue, mediaGapMs: 400,
      first: { status: 'sent', messageId: 1 },
      second: { status: 'sent', messageId: 2 },
      histories: [covered, covered, covered, covered, covered],
    });
    const [a, b] = await Promise.all([
      sender.uploadVideoToQQ('group:123', 'a.mp4', {}),
      sender.uploadVideoToQQ('group:123', 'b.mp4', {}),
    ]);
    assert.equal(a.status, 'sent');
    assert.equal(b.status, 'sent');
    assert.equal(submissions.length, 2);
    assert.ok(submissions[1].at - submissions[0].at >= 400, '间隔被绕过：' + (submissions[1].at - submissions[0].at));
    assert.equal(gate.needsWait(), true, '刚提交完应处于 mediaGap 内');
    test.mock.timers.tick(400);
    assert.equal(gate.needsWait(), false);
  } finally { test.mock.timers.reset(); }
});

test('槽位内复核连续未通过：有限次后结构化返回失败，不抛异常也不提交', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-send-policy-'));
  tempDirs.push(stateDir);
  const gate = {
    waitTurn: async () => 0,
    needsWait: () => true,
    noteSubmitted() {},
    pauseRemaining: () => 500,
    pausedUntil: Date.now() + 500,
  };
  let enqueued = 0;
  let submitted = 0;
  let cleanupCount = 0;
  const sender = createVideoSender({
    mediaRiskGate: gate,
    messageSendQueue: { enqueue: (_, task) => { enqueued++; return task(); } },
    messageTransport: { postOneBot: async (_, __, ___, opts) => { opts.beforeSubmit(); submitted++; return { status: 'sent', messageId: 1 }; } },
    getVideoSelfId: () => '1',
    readVideoHistory: async () => { throw new Error('不应读取历史'); },
    historyDelay: async () => {},
    captureSendGuard: () => () => {},
    prepareVideoForQq: async () => ({ ok: true, filePath: 'prepared.mp4', metadata: {}, cleanup: () => { cleanupCount++; } }),
    sendAddressOfKey: () => ['group', '123'],
    deliveryError: d => new Error(d?.error || 'send failed'),
    definitelyNotSubmitted: () => false,
    fs, path, STATE_DIR: stateDir,
    log() {},
  });
  const result = await sender.uploadVideoToQQ('group:123', 'original.mp4', {});
  assert.equal(result.status, 'failed');
  assert.match(result.error, /未提交/);
  assert.equal(result.retryAt, gate.pausedUntil);
  assert.equal(submitted, 0, '闸门未就绪时不得提交');
  assert.equal(enqueued, 21, '20 次延后 + 第 21 次结构化返回');
  assert.equal(cleanupCount, 1);
});

test('视频预览/GIF 空回执：不触发发图层自动重试并触发风控暂停', async () => {
  test.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const gate = createMediaRiskGate({ cfg: { socialV2: { qqPacing: { riskCooldownMs: 30_000, mediaGapMs: 0 } } }, now: () => Date.now(), sleep: async () => {}, log() {} });
    let previewOpts = null;
    const sender = createVideoSender({
      mediaRiskGate: gate,
      confirmedMessageId: () => null,
      sendImageToQQ: async (_key, _buf, options) => {
        previewOpts = options;
        options.onRiskSignal?.({ status: 'unconfirmed', riskSignal: true, raw: { retcode: 100, wording: 'group message delivery was not confirmed: QQ returned no message receipt' } });
        return null;
      },
    });
    const result = await sender.sendVideoPreviewToQQ('group:1', Buffer.from('gif'), 'frames', 'fallback');
    assert.equal(previewOpts.retryOnEmptyReceipt, false, '视频预览必须关闭发图层的空回执自动重试');
    assert.equal(result.status, 'unconfirmed');
    assert.equal(result.riskHold, true);
    assert.ok(gate.isPaused(), '预览空回执也要触发媒体风控冷却');
  } finally { test.mock.timers.reset(); }
});

test('两条并发预览也遵守 mediaGapMs：第二条重新等待后再提交', async () => {
  test.mock.timers.enable({ apis: ['Date'], now: 1_500_000 });
  try {
    const gate = createMediaRiskGate({ cfg: { socialV2: { qqPacing: { riskCooldownMs: 30_000, mediaGapMs: 400 } } }, now: () => Date.now(), sleep: async ms => { test.mock.timers.tick(ms); }, log() {} });
    const times = [];
    const sender = createVideoSender({
      mediaRiskGate: gate,
      confirmedMessageId: r => r?.message_id ?? null,
      sendImageToQQ: async () => { times.push(Date.now()); return { message_id: 9 }; },
    });
    const [a, b] = await Promise.all([
      sender.sendVideoPreviewToQQ('group:1', Buffer.from('gif'), 'gif', 'sent'),
      sender.sendVideoPreviewToQQ('group:1', Buffer.from('gif'), 'gif', 'sent'),
    ]);
    assert.equal(a.messageId, 9);
    assert.equal(b.messageId, 9);
    assert.equal(times.length, 2);
    assert.ok(times[1] - times[0] >= 400, '并发预览间隔被绕过：' + (times[1] - times[0]));
  } finally { test.mock.timers.reset(); }
});

test('预览闸门持续繁忙：有限次复核后结构化失败，不提交图片', async () => {
  const gate = { waitTurn: async () => 0, needsWait: () => true, noteSubmitted() {} };
  let sent = 0;
  const sender = createVideoSender({
    mediaRiskGate: gate,
    confirmedMessageId: r => r?.message_id ?? null,
    sendImageToQQ: async () => { sent++; return { message_id: 9 }; },
  });
  const result = await sender.sendVideoPreviewToQQ('group:1', Buffer.from('gif'), 'gif', 'sent');
  assert.equal(result.status, 'failed');
  assert.match(result.error, /未提交/);
  assert.equal(sent, 0);
});

test('风控闸门持久化：lastSubmitAt 随 snapshot/onChange 保存并在 restore 后延续媒体间隔', async () => {
  let now = 1_000_000;
  let saved = null;
  const cfg = { socialV2: { qqPacing: { riskCooldownMs: 30_000, mediaGapMs: 5_000 } } };
  const gate1 = createMediaRiskGate({ cfg, now: () => now, sleep: async () => {}, log() {}, onChange: s => { saved = s; } });
  gate1.noteSubmitted();
  assert.equal(saved.lastSubmitAt, 1_000_000);
  assert.equal(gate1.snapshot().lastSubmitAt, 1_000_000);
  const sleeps = [];
  now = 1_001_000;
  const gate2 = createMediaRiskGate({ cfg, now: () => now, sleep: async ms => { sleeps.push(ms); now += ms; }, log() {}, initial: saved });
  assert.equal(gate2.snapshot().lastSubmitAt, 1_000_000);
  await gate2.waitTurn();
  assert.deepEqual(sleeps, [4_000], '重启后应继续等待剩余 mediaGap');
});

test('冷却时长上限 1 小时：配置误填超大值被钳制', () => {
  const gate = createMediaRiskGate({ cfg: { socialV2: { qqPacing: { riskCooldownMs: 10 ** 12 } } }, now: () => 0, log() {} });
  assert.equal(gate.riskCooldownMs(), 3_600_000);
});

test('显式开启空回执重试时同会话并发视频串行：A 未结束前 B 不开始，A 补发成功后才发 B', async () => {
  test.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const queue = createMessageSendQueue();
    const { sender, submissions, gate } = makeHarness({
      queue, retryAfterRisk: true,
      first: emptyReceipt,
      second: { status: 'sent', messageId: 42 },
    });
    const [a, b] = await Promise.all([
      sender.uploadVideoToQQ('group:123', 'a.mp4', {}),
      sender.uploadVideoToQQ('group:123', 'b.mp4', {}),
    ]);
    assert.equal(a.status, 'sent');
    assert.equal(b.status, 'sent');
    assert.equal(submissions.length, 3, 'A 首发 + A 冷却后补发 + B 首发');
    assert.ok(submissions[1].at - submissions[0].at >= 30_000, 'A 补发必须等冷却');
    assert.ok(submissions[2].at >= submissions[1].at, 'B 必须排在 A 之后');
    assert.equal(gate.isPaused(), false);
  } finally { test.mock.timers.reset(); }
});

test('回执分类表驱动/畸形输入：不抛异常、sent 需合法 messageId、附加状态不误判风控', () => {
  const cases = [null, undefined, 0, '', 'x', [], {}, { status: 'sent' },
    { status: 'sent', messageId: 0 }, { status: 'sent', messageId: -1 }, { status: 'sent', messageId: '42' },
    { status: 'sent', messageId: 1.5 }, { status: 'sent', messageId: NaN },
    { status: 'unconfirmed' }, { status: 'unconfirmed', error: null },
    { status: 'unconfirmed', error: 'QQ returned additional status without a sequence' },
    { status: 'unconfirmed', raw: { retcode: 100 } }, { status: 'failed', raw: null }];
  for (const input of cases) {
    const verdict = classifyVideoDelivery(input);
    assert.ok(['sent', 'unconfirmed', 'failed'].includes(verdict.outcome));
    assert.equal(typeof verdict.riskSignal, 'boolean');
    assert.equal(isQqEmptyReceipt(input), !!input && input.status === 'unconfirmed' && (input.riskSignal === true || (input.raw?.retcode === 100 && !input.error && !input.raw?.wording && !input.raw?.message)));
  }
  assert.equal(classifyVideoDelivery({ status: 'sent', messageId: 42 }).outcome, 'sent');
  assert.equal(classifyVideoDelivery({ status: 'sent', messageId: '42' }).outcome, 'sent');
  assert.equal(classifyVideoDelivery({ status: 'sent', messageId: 0 }).outcome, 'sent', '0 是安全整数，沿用现有判定');
  assert.equal(classifyVideoDelivery({ status: 'sent', messageId: '' }).outcome, 'unconfirmed');
  assert.equal(classifyVideoDelivery({ status: 'sent', messageId: '42x' }).outcome, 'unconfirmed');
  assert.equal(classifyVideoDelivery({ status: 'unconfirmed', error: 'QQ returned additional status without a sequence' }).riskSignal, false);
  assert.equal(classifyVideoDelivery({ status: 'unconfirmed', raw: { retcode: 100 } }).reason, 'qq-empty-receipt');
});

test('服务层：风控状态持久化到 media-risk.json，控制台接口可读状态并手动解除', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-risk-service-'));
  tempDirs.push(dir);
  const deps = { cfg: { socialV2: { qqPacing: { riskCooldownMs: 30_000, mediaGapMs: 1000 } } }, STATE_DIR: dir, path, fs, log() {} };
  const svc = createVideoSendService(deps);
  svc.mediaRiskGate.trip('qq-empty-receipt');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'media-risk.json'), 'utf8'));
  assert.ok(saved.pausedUntil > Date.now());
  assert.equal(saved.lastReason, 'qq-empty-receipt');
  assert.equal(svc.riskState().paused, true);
  const routes = {};
  registerOperationsRoutes((method, route, handler) => { routes[method + ' ' + route] = handler; }, {
    isAgentCall: req => req.agent === true,
    getMediaRisk: () => svc.riskState(),
    clearMediaRisk: () => svc.clearRisk(),
  });
  let status; let body;
  routes['GET /api/operations/media-risk']({ req: {}, sendJson: (b, s) => { body = b; status = s; } });
  assert.equal(status, undefined);
  assert.equal(body.ok, true);
  assert.equal(body.paused, true);
  assert.ok(body.remainingMs > 0);
  status = undefined; body = undefined;
  routes['GET /api/operations/media-risk']({ req: { agent: true }, sendJson: (b, s) => { body = b; status = s; } });
  assert.equal(status, 403, 'agent 身份不得读风控状态');
  status = undefined; body = undefined;
  routes['POST /api/operations/media-risk/clear']({ req: {}, sendJson: (b, s) => { body = b; status = s; } });
  assert.equal(status, undefined);
  assert.equal(body.ok, true);
  assert.equal(body.paused, false);
  assert.equal(body.remainingMs, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'media-risk.json'), 'utf8')).pausedUntil, 0, '解除冷却应持久化');
  const reloaded = createVideoSendService(deps);
  assert.equal(reloaded.riskState().paused, false, '重启后不再恢复已解除的冷却');
});
