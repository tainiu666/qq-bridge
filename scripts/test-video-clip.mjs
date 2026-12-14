import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import {
  VIDEO_CLIP_LIMITS,
  buildVideoClipArgs,
  buildYtDlpSectionArgs,
  clipVideo,
  detectVideoClipIntent,
  resolveAllowedVideoPath,
  resolveVideoClipRange,
  safeVideoClipError,
  videoClipDownloadError,
  videoClipVariantId,
} from '../src/video-clip.js';
import { videoSourceId } from '../src/video-delivery.js';
import { videoToGif } from '../src/video-gif.js';
import { videoToFrameGrid } from '../src/video-frames.js';

// 【2026-12-11 修】测试临时目录一律落在仓库 .tmp 下。
// 原来用 os.tmpdir()：受限沙箱里 ffmpeg 写 %TEMP% 直接 Permission denied，
// 两条真实 ffmpeg 用例当场假红（2026-12-11 实测）。系统临时目录只保留在
// 「必须验证被拒绝」的用例里（resolveAllowedVideoPath 那两条）。
function makeTempRoot(prefix) {
  const base = path.resolve('.tmp');
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, prefix));
}

test('片段范围支持起点、中点、尾端和边界拒绝', () => {
  assert.deepEqual(resolveVideoClipRange({ seconds: 10, durationSec: 60 }), {
    ok: true, startSec: 0, seconds: 10, durationSec: 60,
  });
  assert.deepEqual(resolveVideoClipRange({ startSec: 15.5, seconds: 5, durationSec: 60 }), {
    ok: true, startSec: 15.5, seconds: 5, durationSec: 60,
  });
  assert.deepEqual(resolveVideoClipRange({ position: 'middle', seconds: 10, durationSec: 60 }), {
    ok: true, startSec: 25, seconds: 10, durationSec: 60,
  });
  assert.deepEqual(resolveVideoClipRange({ startSec: 58, seconds: 10, durationSec: 60 }), {
    ok: true, startSec: 58, seconds: 2, durationSec: 60,
  });
  assert.equal(resolveVideoClipRange({ startSec: 59.2, seconds: 10, durationSec: 60 }).ok, false);
  assert.equal(resolveVideoClipRange({ position: 'middle', seconds: 10 }).ok, false);
  assert.equal(resolveVideoClipRange({ startSec: 0, seconds: VIDEO_CLIP_LIMITS.maxSeconds + 1 }).ok, false);
  assert.equal(resolveVideoClipRange({ startSec: VIDEO_CLIP_LIMITS.maxStartSec + 1 }).ok, false);
  assert.equal(resolveVideoClipRange({ startSec: 0, seconds: 10, position: 'middle', durationSec: 60 }).ok, false);
});

test('yt-dlp section 参数保留毫秒且用片段终点', () => {
  assert.deepEqual(buildYtDlpSectionArgs({ startSec: 83.5, seconds: 10 }), [
    '--download-sections', '*00:01:23.500-00:01:33.500', '--force-keyframes-at-cuts',
  ]);
  assert.throws(() => buildYtDlpSectionArgs({ startSec: -1, seconds: 10 }), RangeError);
});

test('ffmpeg 成品参数保留视频与可选音轨并统一编码', () => {
  const args = buildVideoClipArgs('source.mkv', 'clip.mp4', { startSec: 5, seconds: 8 });
  assert.deepEqual(args.slice(0, 10), [
    '-hide_banner', '-loglevel', 'error', '-y', '-ss', '5', '-i', 'source.mkv', '-t', '8',
  ]);
  assert.ok(args.includes('0:v:0'));
  assert.ok(args.includes('0:a:0?'));
  assert.ok(args.includes('libx264'));
  assert.ok(args.includes('aac'));
  assert.equal(args.at(-1), 'clip.mp4');
});

test('clipVideo 校验输出、限制体积并清理失败产物', async () => {
  const root = makeTempRoot('qqb-video-clip-');
  try {
    const source = path.join(root, 'source.mp4');
    const output = path.join(root, 'clip.mp4');
    fs.writeFileSync(source, Buffer.alloc(1024));
    const success = await clipVideo(source, {
      output,
      startSec: 2,
      seconds: 5,
      ffmpegPath: 'ffmpeg-fixture',
      run: async (_command, args) => {
        assert.ok(args.includes('libx264'));
        fs.writeFileSync(output, Buffer.alloc(9000));
        return { status: 0 };
      },
    });
    assert.equal(success.ok, true);
    assert.equal(success.startSec, 2);
    assert.equal(success.seconds, 5);

    const failedOutput = path.join(root, 'failed.mp4');
    const failed = await clipVideo(source, {
      output: failedOutput,
      ffmpegPath: 'ffmpeg-fixture',
      run: async () => {
        fs.writeFileSync(failedOutput, Buffer.alloc(9000));
        return { status: 1 };
      },
    });
    assert.equal(failed.ok, false);
    assert.equal(fs.existsSync(failedOutput), false);

    const oversizedOutput = path.join(root, 'large.mp4');
    const oversized = await clipVideo(source, {
      output: oversizedOutput,
      ffmpegPath: 'ffmpeg-fixture',
      run: async () => {
        const fd = fs.openSync(oversizedOutput, 'w');
        fs.ftruncateSync(fd, VIDEO_CLIP_LIMITS.maxBytes + 1);
        fs.closeSync(fd);
        return { status: 0 };
      },
    });
    assert.equal(oversized.ok, false);
    assert.equal(fs.existsSync(oversizedOutput), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('本地输入必须在允许根目录内，符号链接越界会被拒绝', () => {
  const root = path.resolve(os.tmpdir(), 'allowed-video-root');
  const input = path.join(root, 'link.mp4');
  const outside = path.resolve(os.tmpdir(), 'private-video.mp4');
  const ok = resolveAllowedVideoPath(input, [root], {
    realpath: (candidate) => candidate === path.resolve(root) ? candidate : path.resolve(input),
    stat: () => ({ isFile: () => true }),
  });
  assert.equal(ok.ok, true);
  const escaped = resolveAllowedVideoPath(input, [root], {
    realpath: (candidate) => candidate === path.resolve(root) ? candidate : outside,
    stat: () => ({ isFile: () => true }),
  });
  assert.equal(escaped.ok, false);
});

test('裁剪意图覆盖秒数和常见裁切表达，不误认普通视频分享', () => {
  for (const text of [
    '前十秒', '发前十秒', '请把中间 20 秒发我', '给我开头30秒', '截取前 20 秒',
    '中间15秒', '从 1:23 到 1:40', '1:23-1:40 这段', '从 10 秒到 20 秒', '10-20秒那段', '裁一下这个视频', '裁剪一下视频',
    '把视频第 83 秒发给我', '视频第 83 秒发给我', '视频第 120 秒发给我', '视频 1:23 那段发一下',
  ]) {
    assert.equal(detectVideoClipIntent(text), true, text);
  }
  for (const text of [
    '看看这个视频讲什么', '视频里提到第 10 秒的功能吗', '这段讲到了前十秒前的准备', '视频里展示了 1-2 个球',
    'https://b23.tv/abc 第10秒看到笑死我了', '视频第12秒开始就很好笑了', '前10秒我看了三遍',
    '从 1:23 到 1:40 一直在笑', '3:20 那段太顶了',
    'https://example.com/video/开头20秒.mp4',
  ]) {
    assert.equal(detectVideoClipIntent(text), false, text);
  }
});

test('本地视频路径只允许工作区和桥接 state，系统临时目录不会作为绕行路径', () => {
  const root = path.resolve(os.tmpdir(), 'qq-bridge-root');
  const allowed = path.join(root, 'state', 'clip.mp4');
  const blocked = path.join(os.tmpdir(), 'agent-created-video.mp4');
  const realpath = (candidate) => path.resolve(candidate);
  const stat = () => ({ isFile: () => true });
  assert.equal(resolveAllowedVideoPath(allowed, [root], { realpath, stat }).ok, true);
  const result = resolveAllowedVideoPath(blocked, [root], { realpath, stat });
  assert.equal(result.ok, false);
  assert.match(result.error, /只允许工作区或桥接 state/);
});

test('用仓库随附 FFmpeg 实测裁剪音轨、视频和 GIF 的实际时长', async () => {
  const root = makeTempRoot('qqb-media-clip-');
  try {
    const ffmpegDir = path.resolve('tools', 'ffmpeg');
    const ffmpeg = path.join(ffmpegDir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
    const ffprobe = path.join(ffmpegDir, process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
    if (!fs.existsSync(ffmpeg) || !fs.existsSync(ffprobe)) return;
    const source = path.join(root, 'source.mp4');
    const output = path.join(root, 'clip.mp4');
    const makeSource = await new Promise((resolve) => {
      const child = spawn(ffmpeg, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25:duration=3',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=3',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', source,
      ], { windowsHide: true, stdio: 'ignore' });
      child.on('error', () => resolve(false));
      child.on('close', (status) => resolve(status === 0));
    });
    if (!makeSource) return;
    const result = await clipVideo(source, { output, startSec: 0.75, seconds: 1.25, ffmpegPath: ffmpeg });
    assert.equal(result.ok, true, JSON.stringify(result));
    const probed = spawnSync(ffprobe, [
      '-v', 'error', '-show_entries', 'format=duration', '-show_entries', 'stream=codec_type',
      '-of', 'default=noprint_wrappers=1', output,
    ], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    assert.equal(probed.status, 0, probed.stderr);
    assert.match(probed.stdout, /codec_type=video/);
    assert.match(probed.stdout, /codec_type=audio/);
    const duration = Number(probed.stdout.match(/duration=(\d+(?:\.\d+)?)/)?.[1]);
    assert.ok(Math.abs(duration - 1.25) < 0.08, `expected 1.25s, got ${duration}`);
    const gif = await videoToGif(source, { dir: root, ffmpegPath: ffmpeg, maxSeconds: 8, width: 160 });
    assert.equal(gif.ok, true, JSON.stringify(gif));
    assert.ok(Math.abs(gif.seconds - 3) < 0.15, `expected 3s GIF, got ${gif.seconds}`);
    const beyond = await videoToGif(source, { dir: root, ffmpegPath: ffmpeg, startSec: 10 });
    assert.equal(beyond.stage, 'range');
    assert.equal(beyond.attempts, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('真实 FFmpeg 抽帧遵守目标帧数和时间边界', async (t) => {
  const ffmpeg = path.resolve('tools', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  if (!fs.existsSync(ffmpeg)) { t.skip('本机无随附 FFmpeg'); return; }
  const root = makeTempRoot('qqb-frames-test-');
  try {
    const source = path.join(root, 'window.mp4');
    const encoded = spawnSync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=red:s=160x120:r=24:d=1.2',
      '-f', 'lavfi', '-i', 'color=blue:s=160x120:r=24:d=2',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', source,
    ], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
    assert.equal(encoded.status, 0, encoded.stderr);
    const bytes = fs.readFileSync(source);
    const options = { ffmpegPath: ffmpeg, tmpDir: root, cols: 3, rows: 4, tileWidth: 96 };
    const four = await videoToFrameGrid(bytes, { ...options, frames: 4, maxSeconds: 1 });
    assert.equal(four.ok, true, four.error);
    assert.equal(four.frames, 4);
    assert.match(four.note, /抽 4 帧拼成 2×2/);
    const pixels = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], {
      input: four.buffer, windowsHide: true, timeout: 10000,
    });
    assert.equal(pixels.status, 0, pixels.stderr?.toString());
    const width = 96 * 2 + 4;
    for (const [x, y] of [[48, 36], [148, 36], [48, 112], [148, 112]]) {
      const offset = (y * width + x) * 3;
      assert.ok(pixels.stdout[offset] > 180 && pixels.stdout[offset + 2] < 70, '时间上限内的采样格应全部为红色');
    }
    const twelve = await videoToFrameGrid(bytes, { ...options, frames: 12, maxSeconds: 2 });
    assert.equal(twelve.ok, true, twelve.error);
    assert.equal(twelve.frames, 12);
    const veryShort = await videoToFrameGrid(bytes, { ...options, frames: 12, maxSeconds: 0.06 });
    assert.equal(veryShort.ok, true, veryShort.error);
    assert.equal(veryShort.frames, 1);
  } finally {
    fs.rmSync(path.join(root, 'window.mp4'), { force: true });
    fs.rmdirSync(root);
  }
});

test('错误回执不暴露任意本地路径，片段身份区分不同区间', () => {
  const error = safeVideoClipError('C:\\private\\secret.mp4: ffmpeg crashed');
  assert.equal(error.includes('secret.mp4'), false);
  const source = videoSourceId('https://www.bilibili.com/video/BV1wGsw6gE6Q');
  assert.notEqual(videoClipVariantId(source, { startSec: 0, seconds: 10 }), videoClipVariantId(source, { startSec: 10, seconds: 10 }));
  assert.equal(videoClipDownloadError('probe', 'yt-dlp ERROR: secret cookie token'), '无法读取视频链接，可能需要登录、受地区限制或已删除');
  assert.equal(videoClipDownloadError('download', 'yt-dlp ERROR: https://secret.example/path'), 'yt-dlp 片段下载失败，未回退为整条视频');
});
