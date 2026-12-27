import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createQqVideoPreparation } from '../src/qq-video-preparation.js';

const ffmpeg = path.resolve('.dispatch-tmp', 'fake-tools', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
const ffprobe = path.resolve(path.dirname(ffmpeg), 'ffprobe' + (process.platform === 'win32' ? '.exe' : ''));
const video = name => path.resolve('.dispatch-tmp', 'fake-media', name);
const asset = (streams, duration, extra = {}) => ({
  streams, duration, upload: JSON.stringify({ streams, format: { duration } }),
  audioProbe: streams.some(stream => stream.codec_type === 'audio'), ...extra,
});
const firstVideo = item => item.streams.find(stream => stream.codec_type === 'video');

function harness({ source = video('source.mp4'), sourceAsset, outputAsset }) {
  const disk = new Map([[source, 64 * 1024]]);
  const assets = new Map([[source, sourceAsset]]);
  const transcodes = [], thumbnails = [];
  const missing = file => { throw new Error(`missing fake file: ${file}`); };
  const fsImpl = {
    existsSync: file => [ffmpeg, ffprobe].includes(file) || disk.has(file),
    statSync: file => disk.has(file) ? { size: disk.get(file) } : missing(file),
    unlinkSync: file => { if (!disk.delete(file)) missing(file); },
  };
  const probeAudio = async file => assets.get(file) ? assets.get(file).audioProbe : null;
  async function runProcess(command, args, { stage } = {}) {
    if (command === ffmpeg) {
      const output = args.at(-1);
      transcodes.push(output);
      disk.set(output, 32 * 1024);
      assets.set(output, outputAsset);
      return { status: 0, stdout: '', stderr: '' };
    }
    assert.equal(command, ffprobe);
    const file = args.at(-1);
    const item = assets.get(file);
    if (!item) throw new Error(`unexpected media file: ${file}`);
    if (stage === 'video-upload-probe') return { status: 0, stdout: item.upload, stderr: '' };
    if (stage === 'video-codec-probe') return { status: 0, stdout: firstVideo(item).codec_name + '\r\n', stderr: '' };
    if (stage === 'video-metadata-probe') {
      const stream = firstVideo(item);
      const stdout = `width=${stream.width}\r\nheight=${stream.height}\r\nduration=${item.duration}\r\n`;
      return { status: 0, stdout, stderr: '' };
    }
    throw new Error(`unexpected probe stage: ${stage}`);
  }
  const preparation = createQqVideoPreparation({
    getFfmpegPath: () => ffmpeg,
    runProcess,
    makeThumbnail: async file => { thumbnails.push(file); return 'offline.jpg'; },
    probeAudio, fsImpl, log: () => {},
  });
  return { preparation, disk, transcodes, thumbnails };
}

test('h264 有音轨时保留源文件、首视频尺寸并四舍五入时长', async () => {
  const source = video('h264.mp4');
  const sourceAsset = asset([
    { codec_type: 'audio', codec_name: 'aac' },
    { codec_type: 'video', codec_name: 'h264', width: 1280, height: 720 },
    { codec_type: 'video', codec_name: 'hevc', width: 640, height: 360 },
  ], '12.6');
  const h = harness({ source, sourceAsset });
  const result = await h.preparation.prepareVideoForQq(source, { requireAudio: true });
  assert.equal(result.ok, true);
  assert.equal(result.error, undefined);
  assert.equal(result.filePath, source);
  assert.equal(result.transcoded, false);
  assert.deepEqual(result.metadata, { duration: 13, width: 1280, height: 720 });
  assert.equal(result.thumbnail, 'offline.jpg');
  assert.deepEqual(h.thumbnails, [source]);
  assert.equal(h.transcodes.length, 0);
  assert.equal(h.disk.has(source), true);
  assert.equal(typeof result.cleanup, 'function');
  await result.cleanup();
  assert.equal(h.disk.has(source), true);
});

test('requireAudio 无音轨时在转码前拦截', async () => {
  const source = video('mute.mp4');
  const sourceAsset = asset([{ codec_type: 'video', codec_name: 'h264', width: 1280, height: 720 }], '5.2');
  const h = harness({ source, sourceAsset });
  const result = await h.preparation.prepareVideoForQq(source, { requireAudio: true });
  assert.equal(result.ok, false);
  assert.equal(result.filePath, source);
  assert.match(result.error, /没有音轨/);
  assert.equal(h.transcodes.length, 0);
  assert.equal(h.thumbnails.length, 0);
  assert.equal(h.disk.has(source), true);
  assert.equal(h.disk.size, 1);
});

test('hevc 成功转码后使用产物音轨、尺寸时长并可由 cleanup 清理', async () => {
  const source = video('hevc.mp4');
  const sourceAsset = asset([{ codec_type: 'audio', codec_name: 'aac' },
    { codec_type: 'video', codec_name: 'hevc', width: 1920, height: 1080 }], '9.8');
  const outputAsset = asset([{ codec_type: 'audio', codec_name: 'aac' },
    { codec_type: 'video', codec_name: 'h264', width: 1280, height: 720 }], '7.4');
  const h = harness({ source, sourceAsset, outputAsset });
  h.disk.set(source, 200 * 1024 * 1024);
  const result = await h.preparation.prepareVideoForQq(source, { requireAudio: true });
  assert.equal(result.ok, true);
  assert.equal(result.error, undefined);
  assert.equal(result.transcoded, true);
  assert.equal(h.transcodes.length, 1);
  const output = h.transcodes[0];
  assert.notEqual(output, source);
  assert.equal(result.filePath, output);
  assert.equal(h.disk.has(output), true);
  assert.deepEqual(result.metadata, { duration: 7, width: 1280, height: 720 });
  assert.equal(result.thumbnail, 'offline.jpg');
  assert.deepEqual(h.thumbnails, [output]);
  assert.equal(typeof result.cleanup, 'function');
  await result.cleanup();
  assert.equal(h.disk.has(output), false);
  assert.equal(h.disk.has(source), true);
});

test('hevc 转码产物缺少音轨时拦截并清理产物', async () => {
  const source = video('hevc-to-mute.mp4');
  const sourceAsset = asset([{ codec_type: 'audio', codec_name: 'aac' },
    { codec_type: 'video', codec_name: 'hevc', width: 1920, height: 1080 }], '8.4');
  const outputAsset = asset([{ codec_type: 'video', codec_name: 'h264', width: 1024, height: 576 }], '8.2');
  const h = harness({ source, sourceAsset, outputAsset });
  const result = await h.preparation.prepareVideoForQq(source, { requireAudio: true });
  assert.equal(result.ok, false);
  assert.equal(result.filePath, source);
  assert.match(result.error, /H\.264 转码后音轨缺失或无法确认/);
  assert.equal(h.transcodes.length, 1);
  const output = h.transcodes[0];
  assert.notEqual(output, source);
  assert.equal(h.thumbnails.length, 0);
  assert.equal(h.disk.has(output), false);
  assert.equal(h.disk.has(source), true);
});

test('requireAudio 音轨无法确认时拦截且不转码', async () => {
  const source = video('unknown-audio.mp4');
  const sourceAsset = asset([{ codec_type: 'audio', codec_name: 'aac' },
    { codec_type: 'video', codec_name: 'h264', width: 1280, height: 720 }], '5.8',
  { upload: '{"streams": [', audioProbe: null });
  const h = harness({ source, sourceAsset });
  const result = await h.preparation.prepareVideoForQq(source, { requireAudio: true });
  assert.equal(result.ok, false);
  assert.equal(result.filePath, source);
  assert.match(result.error, /无法确认/);
  assert.equal(h.transcodes.length, 0);
  assert.equal(h.thumbnails.length, 0);
  assert.equal(h.disk.has(source), true);
  assert.equal(h.disk.size, 1);
});
