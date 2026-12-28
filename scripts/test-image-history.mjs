import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createImageSender } from '../src/media/image-sender.js';
import { createMessageTransport, createOutboundMessageLedger } from '../src/message-delivery.js';
import { createAlbumDelivery } from '../src/album-delivery.js';

const missing = { status: 'failed', retcode: 100, wording: 'group message delivery was not confirmed: QQ returned no message receipt' };
const row = (seq, time, user_id = 2, type = 'text') => ({
  group_id: 123, user_id, message_type: 'group', message_seq: seq, message_id: -seq,
  time, message: [{ type, data: {} }]
});
const start = [row(10, 991), row(11, 1000, 1, 'image')];
const covered = [...start, row(12, 1003)];
const gif = Buffer.from('GIF89a test');
const photo = Buffer.from('photo');
function setup(t, { histories = [start, covered, covered], first = missing, second, change, prior = true } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: 1000000 });
  const ledger = createOutboundMessageLedger();
  let self = '1', paused = false, reads = 0;
  const calls = [], marks = new Map();
  if (prior) ledger.record('group:123', -11, { kind: 'image' });
  async function send(id, parts) {
    calls.push(structuredClone(parts));
    const response = calls.length === 1 ? first : second;
    if (!response) return { message_id: -14 };
    if (response instanceof Error) throw response;
    throw Object.assign(Error(response.wording), { response, name: 'SnowLumaApiError' });
  }
  const { sendImageToQQ } = createImageSender({
    messageTransport: createMessageTransport({ ledger }),
    bot: { sendGroupMessage: send, sendPrivateMessage: send },
    messageSendQueue: { enqueue: (_, task) => task() },
    normalizeConvKeyInput: key => key, log() {}, SEND_TIMEOUT_MS: 5000,
    captureSendGuard: () => () => { if (paused) throw Error('paused'); },
    getVideoSelfId: () => self, recentOutboundMessageIds: ledger.recent,
    readVideoHistory: async group => {
      assert.equal(group, '123');
      return histories[Math.min(reads++, histories.length - 1)];
    },
    historyDelay: async ms => {
      t.mock.timers.tick(ms);
      if (change === 'pause') paused = true;
      if (change === 'account') self = '3';
    }
  });
  const { sendAlbumImage } = createAlbumDelivery({
    videoDelivery: { albumStatus: (_, __, hash) => marks.get(hash), albumMark: (_, __, hash, state) => marks.set(hash, state) },
    canonicalV2Key: key => key, log() {}, recordMediaSafe() {}, sendImageToQQ
  });
  return { calls, sendImageToQQ, sendAlbumImage, reads: () => reads };
}
test('图集排除上一张已确认图，只重试缺失项，后续补齐跳过已交接项', async t => {
  const h = setup(t);
  const send = () => h.sendAlbumImage('group:123', 'album', 'item2', photo);
  assert.equal((await send()).status, 'sent');
  assert.equal((await send()).duplicate, true);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.calls[0], h.calls[1]);
  assert.equal(h.reads(), 3);
});
test('GIF 复用原始字节，仅一次重试', async t => {
  const h = setup(t);
  assert.equal((await h.sendImageToQQ('group:123', gif)).message_id, -14);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.calls[0], h.calls[1]);
  assert.equal(h.calls[1][0].data.file, 'base64://' + gif.toString('base64'));
});
for (const [name, opts] of Object.entries({
  '疑似本号图': { prior: false }, '迟到图片': { histories: [start, covered, [...covered, row(13, 1006, 1, 'image')]] },
  '记录缺页': { histories: [start, [start[0], covered[2]]] }, '空记录': { histories: [[]] },
  '暂停': { change: 'pause' }, '换号': { change: 'account' },
  '超时': { first: Error('timeout') }, '异步受理': { first: { status: 'async', retcode: 1 } },
  '私聊': { key: 'private:123' }, '普通静态图': { buf: photo }
})) test(name + '不重发', async t => {
  const h = setup(t, opts);
  assert.equal(await h.sendImageToQQ(opts.key ?? 'group:123', opts.buf ?? gif), null);
  assert.equal(h.calls.length, 1);
  if (opts.key || opts.buf) assert.equal(h.reads(), 0);
});
for (const second of [missing, Error('timeout'), { status: 'failed', retcode: 100, wording: 'denied' }]) {
  test('重试后仍未确认，图集不再补发 ' + (second.wording ?? second.message), async t => {
    const h = setup(t, { second });
    const send = () => h.sendAlbumImage('group:123', 'album', 'item2', photo);
    assert.equal((await send()).status, 'unconfirmed');
    assert.equal((await send()).duplicate, true);
    assert.equal(h.calls.length, 2);
  });
}

test('图集重试后迟到图片只复核，不发探测消息或第三次提交', async t => {
  const h = setup(t, { second: missing, histories: [start, covered, covered, covered,
    [...covered, row(13, 1011, 1, 'image')]] });
  const send = () => h.sendAlbumImage('group:123', 'album', 'late', photo);
  assert.equal((await send()).status, 'unconfirmed');
  assert.equal(h.reads(), 5);
  assert.equal((await send()).duplicate, true);
  assert.equal(h.calls.length, 2);
});

test('静默群 GIF 复用提示后仍须两次覆盖，重试不换格式', async t => {
  const after = [...start, row(12, 1013, 1)];
  const h = setup(t, { histories: [start, start, start, after, after] });
  const notices = [];
  const receipt = await h.sendImageToQQ('group:123', gif, { onQuiet: async media => notices.push(media) });
  assert.deepEqual(notices, ['image']);
  assert.equal(h.reads(), 5);
  assert.equal(receipt.message_id, -14);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.calls[0], h.calls[1]);
});

for (const enabled of [true, false]) test('静默群图集逐项核对，共用提示并保留引用续发，开关 ' + enabled, async () => {
  const notices = [], refs = [], submitted = [];
  const h = createAlbumDelivery({
    getConfig: () => ({ xAlbumNote: enabled }), canonicalV2Key: key => key,
    videoDelivery: {
      albumImageHash: (_, __, url) => url, albumBegin() {}, albumWanted: () => true,
      albumStatus() {}, albumMark() {}, albumSummary: () => null,
      albumNote: (...args) => refs.push(args)
    },
    log() {}, recordMediaSafe() {}, xPhotoOrigUrl: u => u,
    fetchPhoto: async () => Buffer.alloc(1024), acceptImageBuffer: () => true,
    sendToQQ: async (_, text) => { notices.push(text); return { messageIds: [18] }; },
    sendImageToQQ: async (_, __, { onQuiet }) => {
      submitted.push(typeof onQuiet);
      await onQuiet?.();
      return null;
    },
  });
  const result = await h.sendXPhotosV2('group:123', [1,2].map(i => ({url:'https://example.invalid/' + i})), {albumId:'abc'});
  await h.sendXAlbumNoteV2('group:123', 'abc', result);
  assert.equal(result.unconfirmed, 2);
  assert.deepEqual(submitted, Array(2).fill(enabled ? 'function' : 'undefined'));
  assert.equal(notices.length, enabled ? 1 : 0);
  assert.deepEqual(refs, enabled ? [['group:123', 'abc', 18]] : []);
});

test('GIF 重试未确认时仅复核一次，保留本次重试标记', async t => {
  const h = setup(t, { histories: [start, covered, covered, [...covered, row(13, 1009, 1, 'image')]], second: missing });
  let retries = 0;
  assert.equal(await h.sendImageToQQ('group:123', gif, { onRetry: () => retries++ }), null);
  assert.equal(h.reads(), 4);
  assert.equal(retries, 1);
  assert.equal(h.calls.length, 2);
});

test('视频预览调用显式关闭空回执重试：不查历史、不二次提交，并上报风险信号', async t => {
  const h = setup(t);
  let risk = null;
  assert.equal(await h.sendImageToQQ('group:123', gif, { retryOnEmptyReceipt: false, onRiskSignal: d => { risk = d; } }), null);
  assert.equal(h.calls.length, 1);
  assert.equal(h.reads(), 0);
  assert.equal(risk?.status, 'unconfirmed');
});
