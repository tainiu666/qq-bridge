import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import {
  finalizeDownload,
  buildYtDlpDownloadArgs,
  hasAudioStream,
  mergeParts,
  pickDownloadedParts,
  resolveFfmpegDir,
  YTDLP_FORMAT_1080P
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

test('Linux 仓库兜底按当前平台寻找 ffmpeg 文件名', () => {
  const linuxRepo = path.join(temp, 'linux-repo');
  const linuxTools = path.join(linuxRepo, 'tools', 'ffmpeg');
  fs.mkdirSync(linuxTools, { recursive: true });
  fs.writeFileSync(path.join(linuxTools, 'ffmpeg'), 'fixture');
  assert.equal(resolveFfmpegDir('', { platform: 'linux', repoRoot: linuxRepo }), linuxTools);
});

test('yt-dlp 视频参数限制 1080p、合并为 MP4 并显式传入 ffmpeg 目录', () => {
  const args = buildYtDlpDownloadArgs({
    prefix: ['-m', 'yt_dlp'],
    commonArgs: ['--no-playlist', '--no-warnings'],
    ffmpegDir,
    output: path.join(outDir, '%(id)s.%(ext)s'),
    url: 'https://www.bilibili.com/video/BVfixture',
  });
  assert.deepEqual(args.slice(0, 6), ['-m', 'yt_dlp', '--no-playlist', '--no-warnings', '-f', YTDLP_FORMAT_1080P]);
  assert.ok(args.includes('--merge-output-format'));
  assert.ok(args.includes('mp4'));
  assert.ok(args.includes('--ffmpeg-location'));
  assert.equal(args[args.indexOf('--ffmpeg-location') + 1], ffmpegDir);
  assert.equal(args.at(-1), 'https://www.bilibili.com/video/BVfixture');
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

test('WebM 分片用 ffprobe 区分视频和 Opus 音频', () => {
  add('webm-parts.f248.webm', 16000);
  add('webm-parts.f251.webm', 4000);
  const picked = pickDownloadedParts(outDir, 'webm-parts', {
    streamTypes: (file) => path.basename(file).includes('.f248.') ? ['video'] : ['audio'],
  });
  assert.equal(picked.videoPart, 'webm-parts.f248.webm');
  assert.equal(picked.audioPart, 'webm-parts.f251.webm');
});

test('随机输出后缀 f3k9z1 不会把已合并成品认成分片', () => {
  const base = 'BV1ab411c7mD.f3k9z1';
  const final = add(base + '.mp4');
  const picked = pickDownloadedParts(outDir, base);
  assert.equal(picked.final, path.basename(final));
  assert.equal(picked.videoPart, '');
  assert.equal(picked.audioPart, '');
  const finalized = finalizeDownload(outDir, base, {
    ffmpegDir,
    platform: 'linux',
    requireAudio: true,
    run: (_exe, args) => args.includes('-select_streams')
      ? { status: 0, stdout: 'audio\n' }
      : { status: 1, stdout: '', stderr: 'no merge should be attempted' },
  });
  assert.equal(finalized.file, final);
  assert.equal(finalized.audio, true);
  assert.equal(finalized.mergeFailed, false);
});

test('随机后缀不会撞进 yt-dlp 格式分片判定', () => {
  let state = 0x6d2b79f5;
  const random = () => {
    state = Math.imul(state ^ (state >>> 15), state | 1);
    state ^= state + Math.imul(state ^ (state >>> 7), state | 61);
    return ((state ^ (state >>> 14)) >>> 0) / 0x100000000;
  };
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
  for (let sample = 0; sample < 20000; sample += 1) {
    let suffix = '';
    for (let index = 0; index < 6; index += 1) suffix += alphabet[Math.floor(random() * alphabet.length)];
    const base = `video-${sample}.f${suffix}`;
    const name = base + '.mp4';
    const picked = pickDownloadedParts(outDir, base, { readdir: () => [name], size: () => 12000 });
    assert.equal(picked.final, name, `random suffix ${suffix} must remain a final file`);
    assert.equal(picked.videoPart, '');
  }
});

test('WebM 视频分片与 Opus 音频分片合并后验证音轨', () => {
  add('webm-merge.f248.webm', 16000);
  add('webm-merge.f251.webm', 4000);
  let outputFile = '';
  const result = finalizeDownload(outDir, 'webm-merge', {
    ffmpegDir,
    platform: 'linux',
    requireAudio: true,
    run: (_exe, args) => {
      if (args.includes('-show_entries')) {
        if (args.includes('-select_streams')) return { status: 0, stdout: 'audio\n' };
        const input = String(args.at(-1));
        return { status: 0, stdout: input.includes('.f248.') ? 'video\n' : 'audio\n' };
      }
      outputFile = args.at(-1);
      fs.writeFileSync(outputFile, Buffer.alloc(18000, 0x45));
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(result.file, outputFile);
  assert.equal(result.audio, true);
  assert.equal(result.merged, true);
  assert.equal(fs.existsSync(path.join(outDir, 'webm-merge.f248.webm')), false);
  assert.equal(fs.existsSync(path.join(outDir, 'webm-merge.f251.webm')), false);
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

test('严格模式下修复合并的 ffprobe 仍未知时保留原件和音频分片', () => {
  const final = add('strict-repair.mp4');
  const audio = add('strict-repair.f140.m4a');
  let mergedFile = '';
  const result = finalizeDownload(outDir, 'strict-repair', {
    ffmpegDir,
    platform: 'linux',
    requireAudio: true,
    run: (_exe, args) => {
      if (args[0] === '-v') return { status: 1, stdout: '', stderr: 'probe failed' };
      mergedFile = args.at(-1);
      fs.writeFileSync(mergedFile, Buffer.alloc(18000, 0x43));
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(result.file, '');
  assert.equal(result.audio, null);
  assert.equal(fs.existsSync(final), true, '无声原始成品可供后续排查');
  assert.equal(fs.existsSync(audio), true, '原始音频分片保留');
  assert.equal(fs.existsSync(mergedFile), false, '未验证产物已清除');
});

test('merge 产物音轨探测失败时保留原始文件和分片', () => {
  const final = add('merge-probe-unknown.mp4');
  const audio = add('merge-probe-unknown.f140.m4a');
  let mergedFile = '';
  const result = finalizeDownload(outDir, 'merge-probe-unknown', {
    ffmpegDir,
    platform: 'linux',
    requireAudio: true,
    run: (_exe, args) => {
      if (args[0] === '-v') return { status: 1, stdout: '', stderr: 'probe failed' };
      mergedFile = args.at(-1);
      fs.writeFileSync(mergedFile, Buffer.alloc(18000, 0x44));
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(result.file, '');
  assert.equal(result.audio, null);
  assert.equal(fs.existsSync(final), true, '原始视频保留以便排查');
  assert.equal(fs.existsSync(audio), true, '原始音频保留以便重试');
  assert.equal(fs.existsSync(mergedFile), false, '探测失败的合并产物清理');
});

test('清理时忽略残留的 audiofix 中间文件', () => {
  add('orphan.audiofix-123-456.mp4', 30000);
  add('orphan.f137.mp4', 16000);
  const picked = pickDownloadedParts(outDir, 'orphan');
  assert.equal(picked.final, '');
  assert.equal(picked.videoPart, 'orphan.f137.mp4');
});

test('合并失败绝不返回可发送的纯视频文件', () => {
  add('broken.f137.mp4');
  add('broken.f140.m4a');
  const result = finalizeDownload(outDir, 'broken', {
    ffmpegDir,
    platform: 'linux',
    requireAudio: true,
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

test('严格模式下音轨未知也不返回下载成品', () => {
  add('unknown.mp4');
  const result = finalizeDownload(outDir, 'unknown', {
    ffmpegDir,
    platform: 'linux',
    requireAudio: true,
    run: () => { throw new Error('ffprobe spawn failed'); },
  });
  assert.equal(result.file, '');
  assert.equal(result.audio, null);
  assert.equal(result.mergeFailed, true);
});
