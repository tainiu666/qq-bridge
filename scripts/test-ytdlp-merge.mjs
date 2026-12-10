import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import {
  finalizeDownload,
  hasAudioStream,
  mergeParts,
  pickDownloadedParts,
  resolveFfmpegDir
} from '../src/ytdlp-merge.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-ytdlp-merge-'));
const ffmpegDir = path.join(temp, 'ffmpeg');
const outDir = path.join(temp, 'downloads');
fs.mkdirSync(ffmpegDir);
fs.mkdirSync(outDir);
fs.writeFileSync(path.join(ffmpegDir, 'ffmpeg'), 'fixture');
fs.writeFileSync(path.join(ffmpegDir, 'ffprobe'), 'fixture');
after(() => fs.rmSync(temp, { recursive: true, force: true }));

function add(name, bytes = 12000) {
  const file = path.join(outDir, name);
  fs.writeFileSync(file, Buffer.alloc(bytes, 0x41));
  return file;
}

test('ffmpeg 路径解析同时校验可执行文件，并从 PATH 目录定位', () => {
  const explicit = path.join(ffmpegDir, 'ffmpeg');
  assert.equal(resolveFfmpegDir(explicit, { platform: 'linux' }), ffmpegDir);
  const dirOnly = path.join(temp, 'ffmpeg');
  assert.equal(resolveFfmpegDir(dirOnly, { platform: 'linux' }), dirOnly);
  assert.equal(resolveFfmpegDir(path.join(temp, 'absent'), { platform: 'linux', exists: () => false }), '');
});

test('精确挑选合并成品及视频/音频分片，忽略临时文件', () => {
  add('fixture.f137.mp4', 16000);
  add('fixture.f140-drc.m4a', 4000);
  add('fixture.f137.mp4.part', 90000);
  add('fixture.mp4', 20000);
  const picked = pickDownloadedParts(outDir, 'fixture');
  assert.equal(picked.final, 'fixture.mp4');
  assert.equal(picked.videoPart, 'fixture.f137.mp4');
  assert.equal(picked.audioPart, 'fixture.f140-drc.m4a');
  assert.equal(picked.all.includes('fixture.f137.mp4.part'), true);
});

test('copy 合并失败时清除半成品并以 AAC 编码重试', () => {
  const video = add('copy.f137.mp4');
  const audio = add('copy.f140.m4a');
  const out = path.join(outDir, 'copy.mp4');
  const calls = [];
  let runIndex = 0;
  const result = mergeParts(video, audio, out, {
    ffmpegDir,
    platform: 'linux',
    run: (_exe, args) => {
      calls.push(args);
      if (runIndex++ === 0) {
        fs.writeFileSync(out, Buffer.alloc(10000));
        return { status: 1, stderr: 'codec not supported in container' };
      }
      fs.writeFileSync(out, Buffer.alloc(14000));
      return { status: 0, stderr: '' };
    }
  });
  assert.equal(result.ok, true);
  assert.equal(result.bytes, 14000);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes('copy'));
  assert.ok(calls[1].includes('aac'));
  assert.ok(calls[0].includes('-map') && calls[0].includes('1:a:0'));
});

test('ffprobe 明确音轨有无，探测异常返回未知', () => {
  const file = add('probe.mp4');
  const exists = fs.existsSync;
  fs.existsSync = (target) => String(target).endsWith('ffprobe') || exists(target);
  try {
    assert.equal(hasAudioStream(file, { ffmpegDir, platform: 'linux', run: () => ({ status: 0, stdout: 'audio\n' }) }), true);
    assert.equal(hasAudioStream(file, { ffmpegDir, platform: 'linux', run: () => ({ status: 0, stdout: '' }) }), false);
    assert.equal(hasAudioStream(file, { ffmpegDir, platform: 'linux', run: () => { throw new Error('spawn failed'); } }), null);
    assert.equal(hasAudioStream(file, { ffmpegDir: '', platform: 'linux' }), null);
  } finally { fs.existsSync = exists; }
});

test('已经有声的最终成品优先，跳过再次合并并清理孤立分片', () => {
  const final = add('good.mp4');
  const video = add('good.f137.mp4');
  const audio = add('good.f140.m4a');
  const runs = [];
  const result = finalizeDownload(outDir, 'good', {
    ffmpegDir,
    platform: 'linux',
    run: (_exe, args) => {
      runs.push(args);
      return { status: 0, stdout: 'audio\n', stderr: '' };
    }
  });
  assert.equal(result.file, final);
  assert.equal(result.audio, true);
  assert.equal(result.merged, false);
  assert.equal(runs.length, 1, '只运行 ffprobe');
  assert.equal(fs.existsSync(video), false);
  assert.equal(fs.existsSync(audio), false);
});

test('无声最终文件加音频分片时合并到临时产物再验证后替换', () => {
  const final = add('repair.mp4');
  const audio = add('repair.f140.m4a');
  const calls = [];
  let hasAudio = false;
  const result = finalizeDownload(outDir, 'repair', {
    ffmpegDir,
    platform: 'linux',
    run: (_exe, args) => {
      calls.push(args);
      if (args[0] === '-v') return { status: 0, stdout: hasAudio ? 'audio\n' : '', stderr: '' };
      const out = args.at(-1);
      fs.writeFileSync(out, Buffer.alloc(18000, 0x42));
      hasAudio = true;
      return { status: 0, stdout: '', stderr: '' };
    }
  });
  assert.equal(result.audio, true);
  assert.equal(result.merged, true);
  assert.notEqual(result.file, final);
  assert.equal(fs.existsSync(final), false);
  assert.equal(fs.existsSync(audio), false);
  assert.ok(calls.some(args => args.includes('1:a:0')));
});

test('合并失败绝不返回可发送的纯视频文件', () => {
  add('broken.f137.mp4');
  add('broken.f140.m4a');
  const result = finalizeDownload(outDir, 'broken', {
    ffmpegDir,
    platform: 'linux',
    run: (_exe, args) => {
      if (args[0] === '-v') return { status: 0, stdout: '', stderr: '' };
      return { status: 1, stderr: 'merge failed' };
    }
  });
  assert.equal(result.file, '');
  assert.equal(result.audio, null);
  assert.equal(result.mergeFailed, true);
  assert.equal(result.expectedAudio, true);
});
