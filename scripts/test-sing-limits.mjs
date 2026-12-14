import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { downloadSongAudio, exportSongAudio, planSongTrim, run, songCutSamples, songVoiceWindow } from '../src/singing.js';
import { ffmpegName, resolveFfmpegDir } from '../src/ytdlp-merge.js';

function scratch(context) {
  const localTemp = path.resolve('.tmp');
  fs.mkdirSync(localTemp, { recursive: true });
  const dir = fs.mkdtempSync(path.join(localTemp, 'song-limits-'));
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('唱转下载：首选与备用入口都带上 ffmpeg 和 ffprobe 目录，不重复同一解释器', async context => {
  const work = scratch(context);
  const ffmpegDir = path.join(work, 'tools with spaces');
  const source = 'https://www.bilibili.com/video/BV1GJ411x7h7?p=1';
  const python = path.join(work, 'python.exe');
  const fallback = path.join(work, 'yt-dlp.exe');
  const runs = [];
  const execute = async (command, args, options) => {
    runs.push(command);
    assert.equal(options.env.TEMP, path.join(work, 'tmp'));
    assert.equal(args[args.indexOf('--ffmpeg-location') + 1], ffmpegDir);
    assert.equal(args.at(-1), source);
    if (command === python) {
      assert.deepEqual(args.slice(0, 2), ['-m', 'yt_dlp']);
      throw new Error('模拟不可用');
    }
    assert.equal(args.includes('-m'), false);
    fs.writeFileSync(path.join(work, 'src.wav'), 'fixture');
  };
  await assert.rejects(downloadSongAudio(source, work, { execute, ffmpegDir, python, fallback: python }), /模拟不可用/);
  assert.deepEqual(runs, [python]);
  const audio = await downloadSongAudio(source, work, { execute, ffmpegDir, python, fallback });
  assert.equal(audio, path.join(work, 'src.wav'));
  assert.deepEqual(runs, [python, python, fallback]);
});

test('唱转推理：日志透传，超时待子进程退出后返回诊断信息', async () => {
  const lines = [];
  const started = Date.now();
  await assert.rejects(run(process.execPath, ['-e', "console.log('seed-vc-started'); setInterval(() => {}, 1000)"], {
    timeoutMs: 100,
    forwardOutput: true,
    onLog: line => lines.push(line),
  }), error => {
    assert.equal(error.timedOut, true);
    assert.equal(error.timeoutMs, 100);
    assert.match(error.message, /seed-vc-started/);
    return true;
  });
  assert.deepEqual(lines, ['seed-vc-started']);
  assert.ok(Date.now() - started >= 80, 'timeout result should settle after child shutdown begins');
});

test('唱转预裁：开头有人声、长前奏和无效窗口均受总时长限制', () => {
  assert.deepEqual(planSongTrim({ duration: 30, start: 0, end: 30 }, 26), { offset: 0, take: 26, trim: true });
  assert.deepEqual(planSongTrim({ duration: 71, start: 42, end: 71 }, 26), { offset: 42, take: 26, trim: true });
  assert.deepEqual(planSongTrim({ duration: 18, start: 0, end: 18 }, 26), { offset: 0, take: 18, trim: false });
  for (const window of [null, { duration: 71, start: 4, end: 4 }, { duration: 71, start: 100, end: 130 }]) {
    assert.deepEqual(planSongTrim(window, 26), { offset: 0, take: 26, trim: true });
  }
});

test('唱转尾奏：已结束的换气不当结尾，未闭合的静音才是尾奏', () => {
  assert.deepEqual(songVoiceWindow(30, [0, 25.55], [1, 25.96]), { start: 0.85, end: 30, duration: 30 });
  assert.deepEqual(songVoiceWindow(30, [0, 28], [1]), { start: 0.85, end: 28.15, duration: 30 });
  assert.deepEqual(songVoiceWindow(30, [0], []), { start: 0, end: 30, duration: 30 });
});

const rate = 44100;
test('分段：优先静音处、超一采样点即分段、600 秒音频不丢尾音', () => {
  assert.deepEqual(songCutSamples(30 * rate, 28, [[18, 20]]), [19 * rate]);
  for (const limit of [15, 28, 30, 59.99, 60, 120]) {
    const cap = Math.floor(limit * rate);
    for (const length of [cap - 1, cap, cap + 1, cap + 5 * rate, 600 * rate]) {
      const cuts = songCutSamples(length, limit);
      assert.equal(cuts.length === 0, length <= cap);
      const points = [0, ...cuts, length];
      for (let index = 1; index < points.length; index++) {
        const samples = points[index] - points[index - 1];
        assert.ok(samples > 0 && samples <= cap, `${samples} > ${cap}`);
      }
    }
  }
});

test('FFmpeg：混音尾部受限、允许不分段，分段重组与整段 PCM 完全一致', async context => {
  const dir = scratch(context);
  const binary = path.join(resolveFfmpegDir(), ffmpegName());
  const ffmpeg = args => execFileSync(binary, ['-v', 'error', ...args], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  const input = path.join(dir, 'source.wav');
  ffmpeg(['-f', 'lavfi', '-i', 'anoisesrc=sample_rate=44100:duration=30.02:seed=123', input]);
  const pcm = file => ffmpeg(['-i', path.join(dir, file), '-f', 's16le', '-']);
  const full = await exportSongAudio(input, dir, 'full', { maxSeconds: 31, segmentSeconds: 28, split: false });
  assert.equal(full.segments.length, 0);
  assert.equal(full.seconds, 30.02);
  const capped = await exportSongAudio(input, dir, 'capped', { maxSeconds: 26, segmentSeconds: 26, split: true });
  assert.equal(capped.segments.length, 0);
  assert.equal(pcm(capped.name).length, 26 * rate * 4);
  const split = await exportSongAudio(input, dir, 'split', { maxSeconds: 31, segmentSeconds: 28, split: true });
  assert.equal(split.segments.length, 2);
  assert.ok(split.segments.every(segment => segment.seconds <= 28));
  assert.ok(Buffer.concat(split.segments.map(part => pcm(part.name))).equals(pcm(full.name)));
  assert.equal(fs.existsSync(path.join(dir, 'split.wav')), false);
  assert.equal(fs.readdirSync(dir).some(name => /^p-.*\.json$/i.test(name)), false);
});
