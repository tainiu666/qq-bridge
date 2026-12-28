// 离线单测：视频预览兜底的抽帧路径（不联网、不启动真实 FFmpeg、不碰真实状态目录）。
// 运行：node scripts/test-perf-frames.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVideoSender } from '../src/media/video-sender.js';
import { confirmedMessageId } from '../src/video-delivery.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const work = path.join(root, '.dispatch-tmp');
const stateDir = path.join(work, 'frames-test-' + process.pid);
const video = path.join(work, 'frames-test-input-' + process.pid + '.mp4');

const argAfter = (args, flag) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));
const outputsOf = (args) => args.flatMap((a, i) => (a === '-q:v' && args[i + 1] === '3' ? [args[i + 2]] : []));

function makeRunner(mode, calls) {
  return async (ffmpeg, args, opts) => {
    calls.push({ args: [...args], opts: { ...opts } });
    const merged = args.includes('-map');
    const outputs = outputsOf(args);
    const stops = argAfter(args, '-ss');
    if (merged && mode !== 'merge-ok') {
      // 合并进程失败/抛错时可能留下半成品，必须被回退清理掉。
      fs.writeFileSync(outputs[0], Buffer.alloc(4096, 7));
      if (mode === 'merge-throw') throw new Error('boom');
      return { status: 1, error: { message: 'boom' } };
    }
    for (const [i, out] of outputs.entries()) fs.writeFileSync(out, Buffer.from('frame-' + stops[i] + '-' + 'x'.repeat(4096)));
    return { status: 0 };
  };
}

function makeDeps({ duration, runner, sent }) {
  let seq = 0;
  return {
    confirmedMessageId,
    sendImageToQQ: async (key, buffer) => { sent.push(buffer.toString()); return { message_id: String(++seq) }; },
    looksLikeUnknownSendError: () => false,
    ensurePendingVideoLoaded: () => {},
    canonicalV2Key: (k) => k,
    videoIdsForFile: async () => ['id-1'],
    gifOptionsFor: (o) => o,
    sendTrackedVideo: async (key, ids, fn) => fn(key, () => {}),
    videoToGif: async () => ({ ok: false, error: 'no-gif' }),
    log: () => {},
    gifFailureText: () => '',
    videoFileId: async () => 'file-id',
    videoDelivery: { remember: () => {} },
    fs,
    gifDeliveryPolicy: () => ({}),
    prepareVideoDelivery: async () => ({ ids: ['id-1'], duplicate: null }),
    path,
    captureSendGuard: () => () => {},
    messageSendQueue: { enqueue: (key, fn) => fn() },
    prepareVideoForQq: async (p) => ({ ok: true, filePath: p, cleanup: () => {}, thumbnail: null,
      metadata: { duration, width: 640, height: 360 } }),
    sendAddressOfKey: () => ['group', 'g1'],
    messageTransport: { postOneBot: async (kind, id, seg, opts) => {
      opts?.beforeSubmit?.();
      return { status: 'failed', error: 'rejected', raw: { retcode: 100 } };
    } },
    deliveryError: () => 'rejected',
    definitelyNotSubmitted: () => false,
    process,
    cfg: { socialV2: { qqPacing: { mediaGapMs: 0 }, biliVideo: { gifMaxBytes: 1024, gifSeconds: 3, fallbackFrames: 3 } } },
    ROOT: root,
    STATE_DIR: stateDir,
    runMediaProcess: runner,
  };
}

async function runCase(name, { mode, duration, expectCalls, expectStops, expectSent }) {
  const calls = [];
  const sent = [];
  const sender = createVideoSender(makeDeps({ duration, runner: makeRunner(mode, calls), sent }));
  const result = await sender.sendVideoToQQ('group:g1', video);
  assert.deepEqual(result, { status: 'fallback', format: 'frames', messageId: '1' }, name + ': result');
  assert.equal(calls.length, expectCalls.length, name + ': ffmpeg 调用次数');
  for (const [i, want] of expectCalls.entries()) {
    const got = calls[i];
    assert.deepEqual(argAfter(got.args, '-ss'), want.stops, name + ': stops order #' + i);
    assert.equal(got.opts.timeoutMs, 30_000, name + ': timeout');
    assert.equal(got.opts.stage, 'video-fallback-frame', name + ': stage');
    assert.equal(got.args.includes('-map'), want.merged, name + ': merged flag #' + i);
    assert.deepEqual(argAfter(got.args, '-map'), want.maps, name + ': maps #' + i);
    assert.equal(got.args[0], '-y', name + ': -y');
  }
  assert.deepEqual(argAfter(calls[0].args, '-ss'), expectStops, name + ': stops');
  assert.equal(sent.length, expectSent.length, name + ': 发送次数（不重复发送）');
  sent.forEach((text, i) => assert.ok(text.startsWith('frame-' + expectSent[i] + '-'), name + ': 发送顺序/内容 #' + i));
  const leftoverDir = path.join(stateDir, 'bili');
  const leftovers = fs.existsSync(leftoverDir) ? fs.readdirSync(leftoverDir) : [];
  assert.deepEqual(leftovers, [], name + ': 帧文件已清理');
  console.log('PASS ' + name);
}

fs.mkdirSync(stateDir, { recursive: true });
fs.writeFileSync(video, Buffer.from('not-a-real-video'));
try {
  await runCase('合并抽帧：一次 FFmpeg 多输入独立 -ss + 顺序 -map', {
    mode: 'merge-ok', duration: 10, expectStops: ['1.50', '5.00', '8.50'], expectSent: ['1.50', '5.00', '8.50'],
    expectCalls: [{ merged: true, stops: ['1.50', '5.00', '8.50'], maps: ['0:v:0', '1:v:0', '2:v:0'] }],
  });
  for (const mode of ['merge-fail', 'merge-throw']) {
    await runCase('合并失败回退逐帧：清掉半成品、顺序不变、不重复发送', {
      mode, duration: 10, expectStops: ['1.50', '5.00', '8.50'], expectSent: ['1.50', '5.00', '8.50'],
      expectCalls: [
        { merged: true, stops: ['1.50', '5.00', '8.50'], maps: ['0:v:0', '1:v:0', '2:v:0'] },
        { merged: false, stops: ['1.50'], maps: [] },
        { merged: false, stops: ['5.00'], maps: [] },
        { merged: false, stops: ['8.50'], maps: [] },
      ],
    });
  }
  await runCase('短视频仅一帧，不创建多输入', {
    mode: 'merge-ok', duration: 0.8, expectStops: ['0'], expectSent: ['0'],
    expectCalls: [
      { merged: false, stops: ['0'], maps: [] },
    ],
  });
} finally {
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.rmSync(video, { force: true });
}
