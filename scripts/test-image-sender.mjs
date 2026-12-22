import { resolveMediaFfmpegPath } from '../src/ffmpeg-path.js';
// 两个真实存在的文件供路径校验。转码调用由夹具拦截。
const fixtureConfig = process.execPath;
const fixtureEnv = process.argv[1];
const fallbackPath = resolveMediaFfmpegPath({}, process.env);
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { createImageSender } from '../src/media/image-sender.js';
import { createMessageSendQueue } from '../src/message-send-queue.js';

const STATE_DIR = path.join('/virtual', 'state');
const BOT = { id: 'fake-bot-not-connected' };
const SEND_TIMEOUT_MS = 15000;
const FFMPEG_SOCIAL = fixtureConfig;
const FFMPEG_LEGACY = fixtureEnv;
const KEY_ERROR = '会话 key 格式应为 group:群号 或 private:QQ号';
const IMG_TAG_IN = path.join(STATE_DIR, '_qq_img_in_');
const IMG_TAG_OUT = path.join(STATE_DIR, '_qq_img_out_');

// ── 合成图片夹具（只造头部，不依赖任何真实图片文件）──
function png(width, height, totalBytes = 128, fill = 0x31) {
  const buf = Buffer.alloc(Math.max(totalBytes, 24), fill);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function gif(width, height, totalBytes = 128, fill = 0x32) {
  const buf = Buffer.alloc(Math.max(totalBytes, 24), fill);
  buf.write('GIF89a', 0, 'ascii');
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

function webp(width, height, totalBytes = 128, fill = 0x33) {
  const buf = Buffer.alloc(Math.max(totalBytes, 30), fill);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8X', 12, 'ascii');
  buf.writeUIntLE(width - 1, 24, 3);
  buf.writeUIntLE(height - 1, 27, 3);
  return buf;
}

function jpeg(width, height, totalBytes = 128, fill = 0x34) {
  const buf = Buffer.alloc(Math.max(totalBytes, 64), fill);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xe0;
  buf.writeUInt16BE(16, 4);
  const sof = 2 + 2 + 16;
  buf[sof] = 0xff;
  buf[sof + 1] = 0xc0;
  buf.writeUInt16BE(17, sof + 2);
  buf[sof + 4] = 8;
  buf.writeUInt16BE(height, sof + 5);
  buf.writeUInt16BE(width, sof + 7);
  buf[sof + 9] = 3;
  return buf;
}

function createFakeFs() {
  const files = new Map();
  const writes = [];
  const unlinks = [];
  return {
    files,
    writes,
    unlinks,
    api: {
      writeFileSync(file, data) {
        const buf = Buffer.from(data);
        writes.push({ file, bytes: buf.length });
        files.set(file, buf);
      },
      readFileSync(file) {
        if (!files.has(file)) {
          const err = new Error('ENOENT: ' + file);
          err.code = 'ENOENT';
          throw err;
        }
        return Buffer.from(files.get(file));
      },
      unlinkSync(file) {
        unlinks.push(file);
        if (!files.has(file)) {
          const err = new Error('ENOENT: ' + file);
          err.code = 'ENOENT';
          throw err;
        }
        files.delete(file);
      },
    },
  };
}

function createSpyQueue() {
  const inner = createMessageSendQueue({ keyOf: key => String(key ?? '') });
  const enqueued = [];
  return {
    enqueued,
    enqueue(key, operation) {
      enqueued.push(key);
      return inner.enqueue(key, operation);
    },
    runDetached: operation => inner.runDetached(operation),
    current: key => inner.current(key),
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeEnv(options = {}) {
  const fakeFs = createFakeFs();
  const logs = [];
  const execCalls = [];
  const transportCalls = [];
  const deliveryErrorCalls = [];
  const queue = createSpyQueue();
  const guard = { allowed: true, captures: [], checks: [], captureImpl: options.captureImpl ?? null };
  const captureSendGuard = (key, opts) => {
    guard.captures.push({ key, opts });
    if (guard.captureImpl) return guard.captureImpl(key, opts);
    return () => {
      guard.checks.push({ key, allowed: guard.allowed });
      if (!guard.allowed) throw new Error('发送已取消：会话、模式或白名单已变化');
    };
  };
  // 假的 execFile：绝不启动子进程，只按测试提供的剧本往内存文件系统写合成输出。
  const execFile = (file, args, opts, callback) => {
    const input = args[args.indexOf('-i') + 1];
    const call = {
      index: execCalls.length,
      file,
      args: [...args],
      opts,
      input,
      vf: args[args.indexOf('-vf') + 1],
      quality: args[args.indexOf('-q:v') + 1],
      output: args[args.length - 1],
      inputBuffer: fakeFs.files.get(input) ?? null,
    };
    execCalls.push(call);
    queueMicrotask(() => {
      let result;
      try {
        if (!options.execHandler) throw new Error('测试禁止调用真实 ffmpeg：' + file);
        result = options.execHandler(call);
      } catch (error) {
        callback(error);
        return;
      }
      if (result && result.buffer) fakeFs.files.set(call.output, Buffer.from(result.buffer));
      callback(result && result.error ? result.error : null);
    });
  };
  const messageTransport = {
    async sendSdk(...args) {
      transportCalls.push(args);
      if (options.sendImpl) return options.sendImpl(...args);
      return { status: 'sent', data: { messageId: 'msg-1' } };
    },
  };
  const cfg = options.cfg ?? {
    socialV2: { voice: { ffmpegPath: FFMPEG_SOCIAL } },
    voice: { ffmpegPath: FFMPEG_LEGACY },
  };
  const normalizeConvKeyInput = options.normalizeConvKeyInput
    ?? (value => String(value ?? '').trim().replace(/[.#:~]guest$/i, ''));
  const sender = createImageSender({
    cfg,
    fs: fakeFs.api,
    path,
    STATE_DIR,
    execFile,
    log: (...parts) => logs.push(parts.join(' ')),
    captureSendGuard,
    messageSendQueue: queue,
    normalizeConvKeyInput,
    messageTransport,
    bot: BOT,
    SEND_TIMEOUT_MS,
    deliveryError: (delivery) => {
      const error = new Error('delivery:' + (delivery?.error ?? delivery?.status ?? 'unknown'));
      error.deliveryStatus = delivery?.status;
      deliveryErrorCalls.push(delivery);
      return error;
    },
  });
  return { sender, fakeFs, logs, execCalls, transportCalls, deliveryErrorCalls, queue, guard, configure: { cfg } };
}

test('小图不转码：按原图 base64 发送并返回回执 data', async () => {
  const cases = [
    { key: 'group:12345.guest', image: png(800, 600, 2048), kind: 'group', id: '12345' },
    { key: ' private:98765#guest ', image: png(2560, 2560, 4096), kind: 'private', id: '98765' },
    { key: 'group:7001', image: Buffer.from('tiny'), kind: 'group', id: '7001' },
  ];
  for (const item of cases) {
    const env = makeEnv();
    const result = await env.sender.sendImageToQQ(item.key, item.image);
    assert.deepEqual(result, { messageId: 'msg-1' });
    assert.deepEqual(env.queue.enqueued, [item.key]);
    assert.equal(env.guard.captures.length, 1);
    assert.deepEqual(env.guard.captures[0], { key: item.key, opts: { ai: true } });
    assert.equal(env.guard.checks.length, 2);
    assert.ok(env.guard.checks.every(check => check.allowed === true));
    assert.equal(env.execCalls.length, 0);
    assert.equal(env.fakeFs.writes.length, 0);
    assert.equal(env.fakeFs.unlinks.length, 0);
    assert.equal(env.transportCalls.length, 1);
    const [botArg, kind, id, segments, transportOpts] = env.transportCalls[0];
    assert.equal(botArg, BOT);
    assert.equal(kind, item.kind);
    assert.equal(id, item.id);
    assert.deepEqual(segments, [{ type: 'image', data: { file: 'base64://' + item.image.toString('base64') } }]);
    assert.deepEqual(transportOpts, { timeoutMs: SEND_TIMEOUT_MS, label: 'QQ 发送图片', info: { kind: 'image', preview: '[图片]' } });
    assert.equal(env.deliveryErrorCalls.length, 0);
    assert.deepEqual(env.logs, []);
  }
});

test('超限宽图：首档按长边 2560 缩到 scale=2560:-2，达标即停并清理', async () => {
  const input = png(4000, 2500, 1_000_000, 0x12);
  const shrunk = Buffer.alloc(700_000, 0x71);
  const env = makeEnv({ execHandler: () => ({ buffer: shrunk }) });
  const result = await env.sender.sendImageToQQ('group:3001', input);
  assert.deepEqual(result, { messageId: 'msg-1' });
  assert.equal(env.execCalls.length, 1);
  const call = env.execCalls[0];
  assert.equal(call.file, FFMPEG_SOCIAL);
  assert.deepEqual(call.opts, { timeout: 25000, windowsHide: true });
  assert.ok(call.input.startsWith(IMG_TAG_IN) && call.input.endsWith('.png'), call.input);
  assert.ok(call.output.startsWith(IMG_TAG_OUT) && call.output.endsWith('.jpg'), call.output);
  const tag = call.input.slice(IMG_TAG_IN.length, -'.png'.length);
  assert.ok(tag.length > 0);
  assert.equal(call.output, path.join(STATE_DIR, '_qq_img_out_' + tag + '.jpg'));
  assert.deepEqual(call.args, ['-y', '-loglevel', 'error', '-i', call.input, '-vf', 'scale=2560:-2', '-q:v', '3', call.output]);
  assert.equal(call.quality, '3');
  assert.equal(call.inputBuffer.equals(input), true);
  assert.equal(env.transportCalls.length, 1);
  assert.equal(env.transportCalls[0][3][0].data.file, 'base64://' + shrunk.toString('base64'));
  assert.equal(env.fakeFs.files.size, 0);
  assert.deepEqual(env.fakeFs.unlinks, [call.input, call.output]);
  assert.deepEqual(env.logs, ['[发图] 原图 4000x2500 超尺寸，已缩到长边 2560（977KB → 684KB）']);
});

test('超限分级压缩：2560→2048(4)→1800(4) 达标即停，竖图按长边对应方向', async () => {
  const input = png(2000, 4000, 1_100_000, 0x13);
  const outputs = new Map([
    ['scale=-2:2560', Buffer.alloc(1_400_000, 0x81)],
    ['scale=-2:2048', Buffer.alloc(1_300_000, 0x82)],
    ['scale=-2:1800', Buffer.alloc(1_000_000, 0x83)],
  ]);
  const env = makeEnv({
    execHandler: (call) => {
      const buffer = outputs.get(call.vf);
      if (!buffer) throw new Error('意外的转码档位：' + call.vf);
      return { buffer };
    },
  });
  const result = await env.sender.sendImageToQQ('group:3002', input);
  assert.deepEqual(result, { messageId: 'msg-1' });
  assert.equal(env.execCalls.length, 3);
  assert.deepEqual(env.execCalls.map(call => call.vf), ['scale=-2:2560', 'scale=-2:2048', 'scale=-2:1800']);
  assert.deepEqual(env.execCalls.map(call => call.quality), ['3', '4', '4']);
  for (const call of env.execCalls) {
    assert.equal(call.file, FFMPEG_SOCIAL);
    assert.equal(call.input, env.execCalls[0].input);
    assert.equal(call.output, env.execCalls[0].output);
    assert.equal(call.inputBuffer.equals(input), true);
  }
  assert.equal(env.transportCalls.length, 1);
  assert.equal(env.transportCalls[0][3][0].data.file, 'base64://' + outputs.get('scale=-2:1800').toString('base64'));
  assert.equal(env.fakeFs.files.size, 0);
  assert.equal(env.fakeFs.unlinks.length, 2);
  assert.equal(env.fakeFs.writes.length, 1);
  assert.equal(env.logs.length, 1);
  assert.ok(env.logs[0].startsWith('[发图] 原图 2000x4000 超尺寸，已缩到长边 2560'), env.logs[0]);
});

test('超限分级压缩：四档跑满仍超体积时返回最后一档，1600 用 q5', async () => {
  const input = png(5000, 3000, 1_200_000, 0x14);
  const outputs = new Map([
    ['scale=2560:-2', Buffer.alloc(1_500_000, 0x91)],
    ['scale=2048:-2', Buffer.alloc(1_400_000, 0x92)],
    ['scale=1800:-2', Buffer.alloc(1_350_000, 0x93)],
    ['scale=1600:-2', Buffer.alloc(1_300_000, 0x94)],
  ]);
  const env = makeEnv({
    execHandler: (call) => {
      const buffer = outputs.get(call.vf);
      if (!buffer) throw new Error('意外的转码档位：' + call.vf);
      return { buffer };
    },
  });
  const result = await env.sender.sendImageToQQ('group:3003', input);
  assert.deepEqual(result, { messageId: 'msg-1' });
  assert.equal(env.execCalls.length, 4);
  assert.deepEqual(env.execCalls.map(call => call.vf), ['scale=2560:-2', 'scale=2048:-2', 'scale=1800:-2', 'scale=1600:-2']);
  assert.deepEqual(env.execCalls.map(call => call.quality), ['3', '4', '4', '5']);
  assert.equal(env.transportCalls.length, 1);
  assert.equal(env.transportCalls[0][3][0].data.file, 'base64://' + outputs.get('scale=1600:-2').toString('base64'));
  assert.equal(env.fakeFs.files.size, 0);
  assert.equal(env.fakeFs.unlinks.length, 2);
  assert.equal(env.logs.length, 1);
  assert.ok(env.logs[0].startsWith('[发图] 原图 5000x3000 超尺寸，已缩到长边 2560'), env.logs[0]);
});

test('降档失败：保留上一档并停止继续降，临时文件清理', async () => {
  const input = png(4000, 2500, 1_100_000, 0x15);
  const outputs = new Map([
    ['scale=2560:-2', Buffer.alloc(1_500_000, 0xa1)],
    ['scale=2048:-2', Buffer.alloc(1_300_000, 0xa2)],
  ]);
  const env = makeEnv({
    execHandler: (call) => {
      if (call.vf === 'scale=1800:-2') return { error: new Error('模拟降档失败') };
      const buffer = outputs.get(call.vf);
      if (!buffer) throw new Error('意外的转码档位：' + call.vf);
      return { buffer };
    },
  });
  const result = await env.sender.sendImageToQQ('group:3004', input);
  assert.deepEqual(result, { messageId: 'msg-1' });
  assert.equal(env.execCalls.length, 3);
  assert.deepEqual(env.execCalls.map(call => call.vf), ['scale=2560:-2', 'scale=2048:-2', 'scale=1800:-2']);
  assert.deepEqual(env.execCalls.map(call => call.quality), ['3', '4', '4']);
  assert.equal(env.transportCalls.length, 1);
  assert.equal(env.transportCalls[0][3][0].data.file, 'base64://' + outputs.get('scale=2048:-2').toString('base64'));
  assert.equal(env.fakeFs.files.size, 0);
  assert.equal(env.fakeFs.unlinks.length, 2);
  assert.equal(env.logs.length, 2);
  assert.equal(env.logs[0], '[发图] 体积兜底降档失败（保留上一档）：模拟降档失败');
  assert.ok(env.logs[1].startsWith('[发图] 原图 4000x2500 超尺寸，已缩到长边 2560'), env.logs[1]);
});

test('首档缩图失败：照原样发送并清理临时文件', async () => {
  const input = png(3200, 2000, 600_000, 0xb1);
  const env = makeEnv({ execHandler: () => ({ error: new Error('模拟首档失败') }) });
  const result = await env.sender.sendImageToQQ('group:3005', input);
  assert.deepEqual(result, { messageId: 'msg-1' });
  assert.equal(env.execCalls.length, 1);
  assert.equal(env.transportCalls.length, 1);
  assert.equal(env.transportCalls[0][3][0].data.file, 'base64://' + input.toString('base64'));
  assert.deepEqual(env.logs, ['[发图] 缩图失败（照原样发）：模拟首档失败']);
  assert.equal(env.fakeFs.files.size, 0);
  assert.deepEqual(env.fakeFs.unlinks, [env.execCalls[0].input, env.execCalls[0].output]);
  assert.equal(env.fakeFs.writes.length, 1);
});

test('首档输出为空：照原样发送并清理临时文件', async () => {
  const input = png(3200, 2000, 600_000, 0xb2);
  const env = makeEnv({ execHandler: () => ({ buffer: Buffer.alloc(0) }) });
  const result = await env.sender.sendImageToQQ('group:3006', input);
  assert.deepEqual(result, { messageId: 'msg-1' });
  assert.equal(env.execCalls.length, 1);
  assert.equal(env.transportCalls.length, 1);
  assert.equal(env.transportCalls[0][3][0].data.file, 'base64://' + input.toString('base64'));
  assert.deepEqual(env.logs, []);
  assert.equal(env.fakeFs.files.size, 0);
  assert.equal(env.fakeFs.unlinks.length, 2);
});

test('回执 unconfirmed：返回 null、记录日志且绝不重发', async () => {
  const longError = '发送后断链'.repeat(40);
  const cases = [
    { error: '', detail: '回执缺失' },
    { error: longError, detail: longError.slice(0, 90) },
  ];
  for (const item of cases) {
    const env = makeEnv({ sendImpl: async () => ({ status: 'unconfirmed', error: item.error }) });
    const result = await env.sender.sendImageToQQ('group:4001', png(800, 600, 2048));
    assert.equal(result, null);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(env.transportCalls.length, 1);
    assert.equal(env.queue.enqueued.length, 1);
    assert.equal(env.deliveryErrorCalls.length, 0);
    assert.deepEqual(env.logs, ['[发图] 没拿到回执/发送后断链，按未知态处理（不重发）：' + item.detail]);
  }
});

test('回执 failed：抛出 deliveryError 结果且只投递一次', async () => {
  const delivery = { status: 'failed', error: '平台拒绝' };
  const env = makeEnv({ sendImpl: async () => delivery });
  await assert.rejects(env.sender.sendImageToQQ('group:4002', png(800, 600, 2048)), (error) => {
    assert.equal(error.message, 'delivery:平台拒绝');
    assert.equal(error.deliveryStatus, 'failed');
    return true;
  });
  assert.equal(env.transportCalls.length, 1);
  assert.deepEqual(env.deliveryErrorCalls, [delivery]);
  assert.equal(env.queue.enqueued.length, 1);
  assert.deepEqual(env.logs, []);
});

test('transport 抛错：原样上抛且不重发', async () => {
  const env = makeEnv({ sendImpl: async () => { throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }); } });
  await assert.rejects(env.sender.sendImageToQQ('group:4003', png(800, 600, 2048)), { message: 'socket reset' });
  assert.equal(env.transportCalls.length, 1);
  assert.equal(env.queue.enqueued.length, 1);
  assert.equal(env.deliveryErrorCalls.length, 0);
  assert.deepEqual(env.logs, []);
});

test('等待后取消：入队时捕获闸门，轮到发送时已暂停则拒发且不转码', async () => {
  const env = makeEnv({ execHandler: () => ({ buffer: Buffer.alloc(700_000, 0xe1) }) });
  const key = 'group:5001';
  const started = deferred();
  const release = deferred();
  const blocker = env.queue.enqueue(key, async () => {
    started.resolve();
    await release.promise;
    return 'blocker-done';
  });
  await started.promise;
  const pending = env.sender.sendImageToQQ(key, png(3200, 2400, 800_000, 0xe2));
  const outcome = pending.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
  // 入队时就捕获：此时还没轮到它，但 captureSendGuard 已同步调用。
  assert.equal(env.guard.captures.length, 1);
  assert.deepEqual(env.guard.captures[0], { key, opts: { ai: true } });
  assert.deepEqual(env.queue.enqueued, [key, key]);
  await Promise.resolve();
  assert.equal(env.guard.checks.length, 0);
  assert.equal(env.execCalls.length, 0);
  assert.equal(env.transportCalls.length, 0);
  // 等待期间会话被暂停/白名单或模式变化。
  env.guard.allowed = false;
  release.resolve();
  assert.equal(await blocker, 'blocker-done');
  const result = await outcome;
  assert.equal(result.ok, false);
  assert.equal(result.error.message, '发送已取消：会话、模式或白名单已变化');
  assert.equal(env.guard.checks.length, 1);
  assert.equal(env.guard.checks[0].allowed, false);
  assert.equal(env.execCalls.length, 0);
  assert.equal(env.transportCalls.length, 0);
  assert.equal(env.fakeFs.writes.length, 0);
  assert.equal(env.fakeFs.files.size, 0);
  assert.equal(env.fakeFs.unlinks.length, 0);
  assert.deepEqual(env.logs, []);
});

test('缩图后取消：第二次闸门校验失败时不投递，临时文件照样清理', async () => {
  const checks = [];
  const env = makeEnv({
    captureImpl: (key, opts) => () => {
      checks.push({ key, opts });
      if (checks.length === 2) throw new Error('缩图后已取消');
    },
    execHandler: () => ({ buffer: Buffer.alloc(700_000, 0xc1) }),
  });
  const input = png(3000, 2000, 500_000, 0xc2);
  await assert.rejects(env.sender.sendImageToQQ('group:5002', input), { message: '缩图后已取消' });
  assert.equal(checks.length, 2);
  assert.equal(env.execCalls.length, 1);
  assert.equal(env.transportCalls.length, 0);
  assert.equal(env.deliveryErrorCalls.length, 0);
  assert.equal(env.fakeFs.files.size, 0);
  assert.deepEqual(env.fakeFs.unlinks, [env.execCalls[0].input, env.execCalls[0].output]);
  assert.equal(env.logs.length, 1);
  assert.ok(env.logs[0].startsWith('[发图] 原图 3000x2000 超尺寸，已缩到长边 2560'), env.logs[0]);
});

test('非法会话 key：在真正发送前拒绝，不缩图不投递', async () => {
  const env = makeEnv({ execHandler: () => ({ buffer: Buffer.alloc(10) }) });
  const key = 'group:abc';
  await assert.rejects(env.sender.sendImageToQQ(key, png(3000, 2000, 300_000)), { message: KEY_ERROR });
  assert.equal(env.guard.captures.length, 1);
  assert.deepEqual(env.guard.captures[0], { key, opts: { ai: true } });
  assert.deepEqual(env.queue.enqueued, [key]);
  assert.equal(env.guard.checks.length, 0);
  assert.equal(env.execCalls.length, 0);
  assert.equal(env.transportCalls.length, 0);
  assert.equal(env.fakeFs.writes.length, 0);
  assert.deepEqual(env.logs, []);
});

test('超限格式识别：GIF/WebP/JPEG/PNG 按各自扩展名落临时输入并缩图', async () => {
  const cases = [
    { ext: 'gif', image: gif(3000, 2000), vf: 'scale=2560:-2' },
    { ext: 'webp', image: webp(3000, 2000), vf: 'scale=2560:-2' },
    { ext: 'jpg', image: jpeg(3000, 2000), vf: 'scale=2560:-2' },
    { ext: 'png', image: png(2000, 3000), vf: 'scale=-2:2560' },
  ];
  for (const item of cases) {
    const output = Buffer.alloc(400_000, 0xd1);
    const env = makeEnv({ execHandler: () => ({ buffer: output }) });
    const result = await env.sender.sendImageToQQ('group:6001', item.image);
    assert.deepEqual(result, { messageId: 'msg-1' }, item.ext);
    assert.equal(env.execCalls.length, 1, item.ext);
    const call = env.execCalls[0];
    assert.ok(call.input.endsWith('.' + item.ext), item.ext + ' -> ' + call.input);
    assert.equal(call.vf, item.vf, item.ext);
    assert.equal(env.transportCalls[0][3][0].data.file, 'base64://' + output.toString('base64'), item.ext);
    assert.equal(env.fakeFs.files.size, 0, item.ext);
    assert.equal(env.fakeFs.unlinks.length, 2, item.ext);
  }
});

test('ffmpeg 路径优先级：socialV2 > voice > 裸 ffmpeg', async () => {
  const cases = [
    { cfg: {}, file: fallbackPath },
    { cfg: { voice: { ffmpegPath: FFMPEG_LEGACY } }, file: FFMPEG_LEGACY },
    { cfg: { socialV2: { voice: { ffmpegPath: FFMPEG_SOCIAL } }, voice: { ffmpegPath: FFMPEG_LEGACY } }, file: FFMPEG_SOCIAL },
  ];
  for (const item of cases) {
    const env = makeEnv({ cfg: item.cfg, execHandler: () => ({ buffer: Buffer.alloc(200_000, 0xd2) }) });
    const result = await env.sender.sendImageToQQ('group:6002', png(3000, 2000, 300_000));
    assert.deepEqual(result, { messageId: 'msg-1' });
    assert.equal(env.execCalls.length, 1);
    assert.equal(env.execCalls[0].file, item.file);
    assert.equal(env.fakeFs.files.size, 0);
  }
});
