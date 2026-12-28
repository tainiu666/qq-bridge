import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createVideoSender } from '../src/media/video-sender.js';
import { inspectMediaHistory } from '../src/media/video-history.js';

const missing = { status: 'unconfirmed', raw: { status: 'failed', retcode: 100 },
  error: 'group message delivery was not confirmed: QQ returned no message receipt; check the conversation before retrying' };
const row = (seq, time, author = 2, type = 'text') => ({
  group_id: 123, user_id: author, message_type: 'group', message_seq: seq, message_id: -seq,
  time, message: [{ type, data: {} }],
});
const covered = [row(12, 1004), row(11, 1001), row(10, 993)];
const own = [row(12, 1004), row(11, 1001, 1, 'video'), row(10, 993)];
const params = { group: '123', self: '1', started: 1000000, ended: 1001000, now: 1010000 };
for (const [name, rows] of Object.entries({
  '截断': covered.slice(0, 2), '序号缺失': [covered[0], covered[2]], '空列表': [],
  '序号重复': [...covered, covered[1]], '错群': [...covered, { ...row(13, 1005), group_id: 321 }],
  '时间乱序': [row(10, 993), row(11, 1006), row(12, 1004)],
  '身份不明': [row(10, 993), row(11, 1001, 0), row(12, 1004)],
  '隐藏消息': [row(10, 993), row(11, 1001, 1, 'unknown'), row(12, 1004)]
})) test(name + '不认定为未送达', () => assert.equal(inspectMediaHistory(rows, params), 'unknown'));

async function run({ histories = [covered, covered], first = missing, second, change, onQuiet, kind = 'group' } = {}) {
  let reads = 0, self = '1', paused = false, cleanup = 0, sentAt;
  const submissions = [];
  const sender = createVideoSender({
    // 这里回归的是显式开启空回执重试时的历史核对链；默认关闭由 test-video-send-policy 覆盖。
    cfg: { socialV2: { qqPacing: { mediaGapMs: 0 }, biliVideo: { retryAfterRiskEmptyReceipt: true } } },
    getVideoSelfId: () => self,
    readVideoHistory: async group => {
      assert.equal(group, '123');
      const rows = histories[Math.min(reads++, histories.length - 1)];
      if (rows instanceof Error) throw rows;
      return rows.map(m => ({ ...m, time: sentAt + m.time - 1000 }));
    },
    historyDelay: async ms => {
      test.mock.timers.tick(ms);
      if (change === 'self') self = '3';
      if (change === 'pause') paused = true;
    },
    captureSendGuard: () => () => { if (paused) throw Error('paused'); },
    prepareVideoForQq: async () => ({ ok: true, filePath: 'prepared.mp4', metadata: {}, cleanup: () => cleanup++ }),
    messageSendQueue: { enqueue: (_, task) => task() }, log() {},
    sendAddressOfKey: () => [kind, '123'],
    messageTransport: { postOneBot: async (_, id, parts, opts) => {
      opts.beforeSubmit();
      sentAt = Math.floor(Date.now() / 1000);
      submissions.push(parts);
      return submissions.length === 1 ? first : second ?? { status: 'sent', messageId: 42 };
    } },
  });
  const result = await sender.uploadVideoToQQ(kind + ':123', 'original.mp4', { onQuiet });
  assert.equal(cleanup, 1);
  return { submissions, result, reads };
}

test.beforeEach(() => test.mock.timers.enable({ apis: ['Date'], now: 1000000 }));
test.afterEach(() => test.mock.timers.reset());

test('连续覆盖两次后原视频只重试一次，使用第二次回执', async () => {
  const { submissions, result, reads } = await run({ histories: [covered.slice(1), covered, covered] });
  assert.equal(reads, 3);
  assert.equal(submissions.length, 2);
  assert.deepEqual(submissions[0], submissions[1]);
  assert.equal(result.messageId, 42);
});

for (const [name, opts] of Object.entries({
  '已有本号视频': { histories: [own.slice(1)] }, '迟到视频': { histories: [covered.slice(1), covered, own] },
  '查询异常': { histories: [Error('offline')] }, '静默群': { histories: [[row(10, 993)]] },
  '暂停': { change: 'pause', histories: [covered.slice(1)] }, '换号': { change: 'self', histories: [covered.slice(1)] }, '私聊': { kind: 'private' },
  '超时': { first: { status: 'unconfirmed', error: 'timeout' } },
})) test(name + '不重发', async () => {
  const { result, submissions } = await run(opts);
  assert.equal(result.status, 'unconfirmed');
  assert.equal(submissions.length, 1);
});

for (const second of [missing, { status: 'failed' }]) test('重试后' + second.status + '不再换格式或第三次提交', async () => {
  const { submissions, result } = await run({ histories: [covered.slice(1), covered, covered], second });
  assert.equal(submissions.length, 2);
  assert.equal(result.status, 'unconfirmed');
  assert.equal(result.historyRetried, true);
});

for (const [name, late, attempts] of [
  ['提示已入群且连续两次未见视频', [row(11, 1013, 1)], 2],
  ['提示也未进入历史', [], 1],
  ['视频迟到', [row(11, 1013, 1), row(12, 1014, 1, 'video')], 1],
  ['提示前有缺页', [row(12, 1013, 1)], 1]
]) test('静默群 ' + name, async () => {
  const before = [row(10, 993)];
  const notices = [];
  const { submissions, reads } = await run({
    histories: [before, before, before, [...before, ...late]],
    onQuiet: async media => notices.push(media)
  });
  assert.deepEqual(notices, ['video']);
  assert.equal(submissions.length, attempts);
  if (attempts === 2) assert.equal(reads, 5);
});

test('第二次仍缺回执时只读复核迟到视频，禁止第三次提交', async () => {
  const { result, submissions, reads } = await run({ histories: [covered.slice(1), covered, covered, own], second: missing });
  assert.equal(reads, 4);
  assert.equal(submissions.length, 2);
  assert.equal(result.status, 'unconfirmed');
  assert.equal(result.historyRetried, true);
});

for (const late of [false, true]) test('重试后静默群只复用一次结束提示，迟到视频=' + late, async () => {
  const notices = [];
  const open = [row(10, 993)];
  const closed = [...open, row(11, 1004, 1)];
  const final = [...closed, ...(late ? [row(12, 1005, 1, 'video')] : [])];
  const { reads, submissions, result } = await run({
    histories: [open, open, open, closed, closed, open, final],
    second: missing, onQuiet: async (media, stage) => { notices.push([media, stage]); return true; }
  });
  assert.equal(reads, 7);
  assert.equal(submissions.length, 2);
  assert.deepEqual(notices, [['video', undefined], ['video', 'afterRetry']]);
  assert.equal(result.status, 'unconfirmed');
});
