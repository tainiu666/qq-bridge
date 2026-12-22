// 离线回归：PATH 裸命令、绝对路径缺失、时长/音轨探测、HEVC 转码。
// 只用内置库与模拟依赖，不访问真实配置/服务/外网。
import assert from 'node:assert/strict';
import path from 'node:path';
import { createQqVideoPreparation } from '../src/qq-video-preparation.js';

const exe = name => (process.platform === 'win32' ? name + '.exe' : name);
const fakeBin = path.resolve('__fake_bin__');
const otherBin = path.resolve('__other_bin__');
const fakeVideoDir = path.resolve('__fake_video__');
const videoPath = path.join(fakeVideoDir, 'source.mp4');
const thumbPath = 'thumb.jpg';
const BIG = 200 * 1024 * 1024;
const ffmpegAbs = path.join(fakeBin, exe('ffmpeg'));
const ffprobeAbs = path.join(fakeBin, exe('ffprobe'));

function makeFs(entries = {}) {
  const files = new Map(Object.entries(entries));
  return {
    files,
    fsImpl: {
      existsSync(p) { return files.has(String(p)); },
      statSync(p) {
        if (!files.has(String(p))) {
          const error = new Error('ENOENT');
          error.code = 'ENOENT';
          throw error;
        }
        return { size: files.get(String(p)) };
      },
      unlinkSync(p) { files.delete(String(p)); },
    },
  };
}

function withPath(value, fn) {
  const saved = process.env.PATH;
  process.env.PATH = value;
  return Promise.resolve().then(fn).finally(() => {
    if (saved === undefined) delete process.env.PATH;
    else process.env.PATH = saved;
  });
}

function createHarness({ ffmpeg, initialFiles = {}, makeRun, probeAudio = async () => true }) {
  const { fsImpl, files } = makeFs(initialFiles);
  const calls = [];
  const logs = [];
  const runProcess = makeRun
    ? makeRun({ files, calls })
    : async () => { throw new Error('runProcess 不应被调用'); };
  const prep = createQqVideoPreparation({
    getFfmpegPath: () => ffmpeg,
    runProcess,
    makeThumbnail: async () => thumbPath,
    probeAudio,
    fsImpl,
    log: line => logs.push(String(line)),
  });
  return { prep, files, calls, logs };
}

function mediaRun({
  source = { codec: 'hevc', audio: true, width: 1920, height: 1080, duration: '12.345' },
  output = { codec: 'h264', audio: true, width: 1280, height: 720, duration: '12.6' },
  transcodeSize = 100000,
  failTranscode = false,
  oversizeFirst = false,
} = {}) {
  return ({ files, calls }) => {
    let transcodeCount = 0;
    return async (cmd, args, opts = {}) => {
      calls.push({ cmd, args: [...args], stage: opts.stage });
      const last = args[args.length - 1];
      if (opts.stage === 'video-clip-duration-probe') {
        return { status: 0, stdout: source.duration + '\n', stderr: '' };
      }
      if (opts.stage === 'video-metadata-probe') {
        return { status: 0, stdout: `width=${source.width}\nheight=${source.height}\nduration=${source.duration}\n`, stderr: '' };
      }
      if (opts.stage === 'video-upload-probe') {
        const info = last === videoPath ? source : output;
        const streams = [{ codec_type: 'video', codec_name: info.codec, width: info.width, height: info.height }];
        if (info.audio) streams.push({ codec_type: 'audio', codec_name: 'aac' });
        return { status: 0, stdout: JSON.stringify({ streams, format: { duration: info.duration } }), stderr: '' };
      }
      if (opts.stage === 'video-codec-probe') {
        return { status: 0, stdout: source.codec + '\n', stderr: '' };
      }
      if (opts.stage === 'video-transcode') {
        transcodeCount += 1;
        if (failTranscode) return { status: 1, stdout: '', stderr: 'boom' };
        files.set(last, oversizeFirst && transcodeCount === 1 ? BIG + 1 : transcodeSize);
        return { status: 0, stdout: '', stderr: '' };
      }
      throw new Error('unexpected stage ' + opts.stage);
    };
  };
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('PATH 裸命令：时长/音轨探测与 HEVC 转码', async () => {
  await withPath(fakeBin, async () => {
    const probeAudioCalls = [];
    const h = createHarness({
      ffmpeg: 'ffmpeg',
      initialFiles: { [ffmpegAbs]: 1, [ffprobeAbs]: 1, [videoPath]: 5000 },
      makeRun: mediaRun(),
      probeAudio: async (p, opts) => { probeAudioCalls.push({ p, opts }); return true; },
    });
    assert.deepEqual(await h.prep.probeClipMeta(videoPath), { duration: 12.345 });
    assert.deepEqual(await h.prep.probeVideoMeta(videoPath), { duration: 12, width: 1920, height: 1080 });
    const result = await h.prep.prepareVideoForQq(videoPath, { requireAudio: true });
    assert.equal(result.ok, true);
    assert.equal(result.transcoded, true);
    assert.notEqual(result.filePath, videoPath);
    assert.equal(result.metadata.duration, 13);
    assert.equal(result.metadata.width, 1280);
    assert.equal(result.thumbnail, thumbPath);
    assert.equal(h.files.has(result.filePath), true);
    const transcode = h.calls.find(call => call.stage === 'video-transcode');
    assert.ok(transcode);
    assert.equal(transcode.cmd, 'ffmpeg');
    assert.ok(transcode.args.includes('libx264'));
    assert.ok(transcode.args.includes('aac'));
    const durationProbe = h.calls.find(call => call.stage === 'video-clip-duration-probe');
    assert.equal(durationProbe.cmd, 'ffprobe');
    assert.equal(probeAudioCalls.length, 0);
    result.cleanup();
    assert.equal(h.files.has(result.filePath), false);
  });
});

test('PATH 裸命令缺失：不调用外部命令并保留原片', async () => {
  await withPath(otherBin, async () => {
    const probeAudioCalls = [];
    const h = createHarness({
      ffmpeg: 'ffmpeg',
      initialFiles: { [videoPath]: 5000 },
      probeAudio: async (p, opts) => { probeAudioCalls.push({ p, opts }); return true; },
    });
    assert.deepEqual(await h.prep.probeClipMeta(videoPath), { duration: 0 });
    assert.deepEqual(await h.prep.probeVideoMeta(videoPath), { duration: 0, width: 0, height: 0 });
    const result = await h.prep.prepareVideoForQq(videoPath, { requireAudio: true });
    assert.equal(result.ok, true);
    assert.equal(result.transcoded, false);
    assert.equal(result.filePath, videoPath);
    assert.deepEqual(result.metadata, { duration: 0, width: 0, height: 0 });
    assert.equal(h.calls.length, 0);
    assert.equal(probeAudioCalls.length, 1);
    assert.equal(probeAudioCalls[0].p, videoPath);
    assert.equal(typeof probeAudioCalls[0].opts.run, 'function');
    assert.equal(typeof probeAudioCalls[0].opts.ffmpegDir, 'string');
  });
});

test('绝对路径缺失：按命令不可用处理', async () => {
  await withPath(otherBin, async () => {
    const missing = path.join(otherBin, exe('ffmpeg'));
    const h = createHarness({ ffmpeg: missing, initialFiles: { [videoPath]: 5000 } });
    assert.deepEqual(await h.prep.probeClipMeta(videoPath), { duration: 0 });
    const result = await h.prep.prepareVideoForQq(videoPath);
    assert.equal(result.ok, true);
    assert.equal(result.transcoded, false);
    assert.equal(result.filePath, videoPath);
    assert.equal(h.calls.length, 0);
  });
});

test('绝对路径存在：探测编码并转码 HEVC', async () => {
  await withPath(otherBin, async () => {
    const h = createHarness({
      ffmpeg: ffmpegAbs,
      initialFiles: { [ffmpegAbs]: 1, [ffprobeAbs]: 1, [videoPath]: 5000 },
      makeRun: mediaRun(),
    });
    const out = await h.prep.ensureQqVideoCodec(videoPath);
    assert.notEqual(out, videoPath);
    assert.ok(h.calls.some(call => call.stage === 'video-codec-probe' && call.cmd === ffprobeAbs));
    assert.ok(h.calls.some(call => call.stage === 'video-transcode' && call.cmd === ffmpegAbs));
    assert.equal(h.files.has(out), true);
  });
});

test('必需音轨：源片无音轨直接拦截', async () => {
  await withPath(fakeBin, async () => {
    const h = createHarness({
      ffmpeg: 'ffmpeg',
      initialFiles: { [ffmpegAbs]: 1, [ffprobeAbs]: 1, [videoPath]: 5000 },
      makeRun: mediaRun({ source: { codec: 'hevc', audio: false, width: 1920, height: 1080, duration: '5.5' } }),
      probeAudio: async () => false,
    });
    const result = await h.prep.prepareVideoForQq(videoPath, { requireAudio: true });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'B 站视频没有音轨');
    assert.equal(h.calls.some(call => call.stage === 'video-transcode'), false);
  });
});

test('必需音轨：转码产物无音轨则清理并拦截', async () => {
  await withPath(fakeBin, async () => {
    const h = createHarness({
      ffmpeg: 'ffmpeg',
      initialFiles: { [ffmpegAbs]: 1, [ffprobeAbs]: 1, [videoPath]: 5000 },
      makeRun: mediaRun({ output: { codec: 'h264', audio: false, width: 1280, height: 720, duration: '12.6' } }),
    });
    const result = await h.prep.prepareVideoForQq(videoPath, { requireAudio: true });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'H.264 转码后音轨缺失或无法确认');
    const transcode = h.calls.find(call => call.stage === 'video-transcode');
    const output = transcode.args[transcode.args.length - 1];
    assert.equal(h.files.has(output), false);
  });
});

test('转码产物超限：提高 CRF 重试', async () => {
  await withPath(fakeBin, async () => {
    const h = createHarness({
      ffmpeg: 'ffmpeg',
      initialFiles: { [ffmpegAbs]: 1, [ffprobeAbs]: 1, [videoPath]: 5000 },
      makeRun: mediaRun({ oversizeFirst: true }),
    });
    const out = await h.prep.ensureQqVideoCodec(videoPath, 'hevc');
    assert.notEqual(out, videoPath);
    const transcodes = h.calls.filter(call => call.stage === 'video-transcode');
    assert.equal(transcodes.length, 2);
    assert.equal(transcodes[0].args[transcodes[0].args.indexOf('-crf') + 1], '23');
    assert.equal(transcodes[1].args[transcodes[1].args.indexOf('-crf') + 1], '28');
    assert.equal(h.files.has(out), true);
    assert.ok(h.logs.some(line => line.includes('CRF 28')));
  });
});

test('转码命令失败：保留原片', async () => {
  await withPath(fakeBin, async () => {
    const h = createHarness({
      ffmpeg: 'ffmpeg',
      initialFiles: { [ffmpegAbs]: 1, [ffprobeAbs]: 1, [videoPath]: 5000 },
      makeRun: mediaRun({ failTranscode: true }),
    });
    const result = await h.prep.prepareVideoForQq(videoPath);
    assert.equal(result.ok, true);
    assert.equal(result.transcoded, false);
    assert.equal(result.filePath, videoPath);
    assert.ok(h.logs.some(line => line.includes('转码失败')));
  });
});

test('探测命令失败：时长与元数据回退为 0', async () => {
  await withPath(fakeBin, async () => {
    const h = createHarness({
      ffmpeg: 'ffmpeg',
      initialFiles: { [ffmpegAbs]: 1, [ffprobeAbs]: 1, [videoPath]: 5000 },
      makeRun: ({ calls }) => async (cmd, args, opts) => {
        calls.push({ cmd, args: [...args], stage: opts.stage });
        return { status: 1, stdout: '', stderr: 'probe failed' };
      },
    });
    assert.deepEqual(await h.prep.probeClipMeta(videoPath), { duration: 0 });
    assert.deepEqual(await h.prep.probeVideoMeta(videoPath), { duration: 0, width: 0, height: 0 });
    assert.equal(h.calls.length, 2);
  });
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log('ok - ' + name);
  } catch (error) {
    failed += 1;
    console.error('not ok - ' + name);
    console.error(error?.stack || error);
  }
}
if (failed > 0) {
  console.error(`失败 ${failed}/${tests.length}`);
  process.exitCode = 1;
} else {
  console.log(`全部通过 ${tests.length}/${tests.length}`);
}
