import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { downloadBiliVideo, qqBiliFormat } from '../src/bili-video.js';
import { downloadWithYtDlp } from '../src/ytdlp-video.js';
import { YTDLP_FORMAT_1080P } from '../src/ytdlp-merge.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-ytdlp-download-'));
const output = path.join(root, 'out');
const ffmpegDir = path.join(root, 'ffmpeg');
const python = path.join(root, 'python.exe');
fs.mkdirSync(output);
fs.mkdirSync(ffmpegDir);
fs.writeFileSync(python, 'fixture');
fs.writeFileSync(path.join(ffmpegDir, 'ffmpeg.exe'), 'fixture');
fs.writeFileSync(path.join(ffmpegDir, 'ffprobe.exe'), 'fixture');
after(() => fs.rmSync(root, { recursive: true, force: true }));

function ytDlpStub({ formats = [], downloadOk = true, onDownload, meta = {} } = {}) {
  const calls = [];
  const runYtDlp = async (_python, args) => {
    calls.push(args);
    if (args.includes('--dump-single-json')) {
      return { ok: true, out: JSON.stringify({ title: 'fixture', uploader: 'owner', duration: 12, formats, ...meta }) };
    }
    if (!downloadOk) return { ok: false, out: '', err: 'fixture download error' };
    onDownload?.(args);
    return { ok: true, out: '', err: '' };
  };
  return { calls, runYtDlp };
}

function downloadOutput(args) {
  const template = args[args.indexOf('-o') + 1];
  return template.replace('%(ext)s', 'mp4');
}

test('QQ 自动回传只在同档且有体积余量时优先 AVC，保留原音轨与选源回退', () => {
  const audio = { vcodec: 'none', filesize: 100 };
  const best = { width: 480, height: 852, fps: 30, quality: 32, acodec: 'none', vcodec: 'av01', filesize: 500 };
  const avc = { ...best, vcodec: 'avc1.64001f', format_id: '30032', filesize: 700 };
  const pick = (changes, limit = 1300) => qqBiliFormat({ formats: [audio, { ...avc, ...changes }, best] }, limit);
  assert.equal(pick({}), '30032[vcodec^=avc1][height<=1080]+ba/' + YTDLP_FORMAT_1080P);
  for (const change of [{ width: 320 }, { fps: 24 }, { quality: 16 }, { dynamic_range: 'HDR10' },
    { filesize: 1001 }, { filesize: null }, { format_id: '30032/other' }]) {
    assert.equal(pick(change), YTDLP_FORMAT_1080P);
  }
  assert.equal(pick({}, 820), YTDLP_FORMAT_1080P);
});

test('B站 yt-dlp 参数显式带 ffmpeg、MP4 合并与有界视频优选', async () => {
  const logs = [];
  const stub = ytDlpStub({ onDownload: (args) => fs.writeFileSync(downloadOutput(args), Buffer.alloc(9000)) });
  const result = await downloadBiliVideo('https://www.bilibili.com/video/BV1234567890', {
    dir: output,
    python,
    ffmpegPath: path.join(ffmpegDir, 'ffmpeg.exe'),
    requireAudio: true,
    runYtDlp: stub.runYtDlp,
    log: (message) => logs.push(message),
    finalize: (_dir, base, options) => {
      assert.equal(options.requireAudio, true);
      const file = path.join(output, base + '.mp4');
      return { file, bytes: fs.statSync(file).size, audio: true };
    },
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  const args = stub.calls[1];
  assert.equal(args[args.indexOf('-f') + 1], YTDLP_FORMAT_1080P);
  assert.equal(args[args.indexOf('--merge-output-format') + 1], 'mp4');
  assert.equal(args[args.indexOf('--ffmpeg-location') + 1], ffmpegDir);
  assert.equal(args.at(-1), 'https://www.bilibili.com/video/BV1234567890');
  assert.equal(logs.length, 0);
});

test('X 备用下载器发现同帖媒体位次冲突时停止，不能按请求位次重新标记', async () => {
  const post = 'https://x.com/fixture/status/1234567890123';
  const stub = ytDlpStub({ meta: { webpage_url: post + '/video/1' }, downloadOk: false });
  const result = await downloadWithYtDlp(post + '/video/2', {
    dir: output, python, runYtDlp: stub.runYtDlp,
    ffmpegPath: path.join(ffmpegDir, 'ffmpeg.exe'), log: () => {},
  });
  assert.ok(stub.calls[0]?.includes('--dump-single-json'), JSON.stringify(result));
  assert.equal(stub.calls.length, 1, '探测到第 1 位时不应继续下载');
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'probe');
});

test('X 备用下载器只给请求位次而不提供网页位次时，允许明确位次下载', async () => {
  const post = 'https://x.com/fixture/status/1234567890123';
  const outputFile = path.join(output, 'x-indexed.mp4');
  const stub = ytDlpStub({
    meta: { webpage_url: post, formats: [{ url: 'https://video.twimg.com/tweet_video/123.mp4' }] },
    onDownload: args => fs.writeFileSync(downloadOutput(args), Buffer.alloc(9000)),
  });
  const result = await downloadWithYtDlp(post + '/video/2', {
    dir: output, python, runYtDlp: stub.runYtDlp,
    ffmpegPath: path.join(ffmpegDir, 'ffmpeg.exe'),
    finalize: (_dir, base) => ({ file: outputFile, bytes: 9000, audio: true }),
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.sourceUrl, post + '/video/2');
});

test('B 站元数据 ID 缺少分 P 后缀时，网页明确指向其他分 P 必须在探测阶段停止', async () => {
  const id = 'BV1wGsw6gE6Q';
  const page = 'https://www.bilibili.com/video/' + id;
  const stub = ytDlpStub({ meta: { id, webpage_url: page + '?p=1' }, downloadOk: false });
  const result = await downloadBiliVideo(page + '?p=2', {
    dir: output, python, runYtDlp: stub.runYtDlp,
    ffmpegPath: path.join(ffmpegDir, 'ffmpeg.exe'),
    downloadFallback: async () => assert.fail('分 P 冲突不得回落下载'),
    log: () => {},
  });
  assert.equal(stub.calls.length, 1, '只允许元数据探测，不应下载正文');
  assert.ok(stub.calls[0].includes('--dump-single-json'));
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'probe');
  assert.match(result.error, /分\s*P/i);
});

test('B 站分 P 保留来源身份，失败时不取未经确认的其他分 P', async () => {
  const baseUrl = 'https://www.bilibili.com/video/BV1234567890';
  const meta = { id: 'BV1234567890_p2', webpage_url: baseUrl };
  const good = ytDlpStub({ meta, onDownload: (args) => fs.writeFileSync(downloadOutput(args), Buffer.alloc(9000)) });
  const options = {
    dir: output,
    python,
    ffmpegPath: path.join(ffmpegDir, 'ffmpeg.exe'),
    finalize: (_dir, base) => ({ file: path.join(output, base + '.mp4'), bytes: 9000, audio: true }),
    downloadFallback: async () => assert.fail('不能选用不校验分 P 的代理'),
  };
  const p2 = await downloadBiliVideo(baseUrl + '?p=2', { ...options, runYtDlp: good.runYtDlp });
  assert.equal(p2.ok, true);
  assert.equal(new URL(p2.sourceUrl).searchParams.get('p'), '2');
  const mismatch = await downloadBiliVideo(baseUrl + '?p=3', { ...options, runYtDlp: good.runYtDlp });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.stage, 'probe');
  const retry = await downloadWithYtDlp(baseUrl + '?p=3', { ...options, runYtDlp: good.runYtDlp });
  assert.equal(retry.ok, false);
  assert.match(retry.error, /分 P/);
  const bad = ytDlpStub({ meta, downloadOk: false });
  const failed = await downloadBiliVideo(baseUrl + '?p=2', { ...options, runYtDlp: bad.runYtDlp });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /分 P/);
});

test('B站回退拒绝 ffprobe 未知音轨并删除不合格文件', async () => {
  const fallbackFile = path.join(output, 'fallback-unknown.mp4');
  const stub = ytDlpStub({
    formats: [{ url: 'https://node.edge.mountaintoys.cn:4483/video' }],
  });
  const result = await downloadBiliVideo('https://www.bilibili.com/video/BV1234567890', {
    dir: output,
    python,
    ffmpegPath: path.join(ffmpegDir, 'ffmpeg.exe'),
    runYtDlp: stub.runYtDlp,
    probeAudio: () => null,
    downloadFallback: async () => {
      fs.writeFileSync(fallbackFile, Buffer.alloc(9000));
      return { ok: true, file: fallbackFile, bytes: 9000 };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'download');
  assert.equal(fs.existsSync(fallbackFile), false);
  assert.equal(stub.calls.length, 3, '首次探测 + 两次换 CDN 重探，正文下载仍跳过');
});

test('B站正文下载后音轨未知会走已校验回退且不把未知成品返回', async () => {
  const stub = ytDlpStub({ onDownload: (args) => fs.writeFileSync(downloadOutput(args), Buffer.alloc(9000)) });
  const fallbackFile = path.join(output, 'fallback-after-unknown.mp4');
  const result = await downloadBiliVideo('https://www.bilibili.com/video/BV1234567890', {
    dir: output,
    python,
    ffmpegPath: path.join(ffmpegDir, 'ffmpeg.exe'),
    runYtDlp: stub.runYtDlp,
    finalize: (_dir, base) => {
      const file = path.join(output, base + '.mp4');
      return { file, bytes: fs.statSync(file).size, audio: null, expectedAudio: false };
    },
    probeAudio: () => null,
    downloadFallback: async () => {
      fs.writeFileSync(fallbackFile, Buffer.alloc(9000));
      return { ok: true, file: fallbackFile };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'audio');
  assert.equal(fs.existsSync(fallbackFile), false);
  assert.equal(fs.readdirSync(output).some((name) => name.startsWith('BV1234567890.') && name.endsWith('.mp4')), true,
    'ffprobe 未知时保留 yt-dlp 原件供排查');
});

test('B站回退只接收确认有音轨且未超体积的视频', async () => {
  const fallbackFile = path.join(output, 'fallback-audio.mp4');
  const stub = ytDlpStub({ formats: [{ url: 'https://node.edge.mountaintoys.cn:4483/video' }] });
  const result = await downloadBiliVideo('https://www.bilibili.com/video/BV1234567890', {
    dir: output,
    python,
    ffmpegPath: path.join(ffmpegDir, 'ffmpeg.exe'),
    runYtDlp: stub.runYtDlp,
    probeAudio: () => true,
    downloadFallback: async () => {
      fs.writeFileSync(fallbackFile, Buffer.alloc(9000));
      return { ok: true, file: fallbackFile, bytes: 9000 };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.file, fallbackFile);
  assert.equal(result.bytes, 9000);
});

test('B站明确要求 GIF 时允许无音轨视频进入 GIF 转换链路', async () => {
  const stub = ytDlpStub({ onDownload: (args) => fs.writeFileSync(downloadOutput(args), Buffer.alloc(9000)) });
  const result = await downloadBiliVideo('https://www.bilibili.com/video/BV1234567890', {
    dir: output,
    python,
    ffmpegPath: path.join(ffmpegDir, 'ffmpeg.exe'),
    requireAudio: false,
    runYtDlp: stub.runYtDlp,
    probeAudio: () => false,
    finalize: (_dir, base, options) => {
      assert.equal(options.requireAudio, false);
      const file = path.join(output, base + '.mp4');
      return { file, bytes: fs.statSync(file).size, audio: false };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.audio, undefined);
});

test('通用 yt-dlp 下载同样要求音轨确认成功', async () => {
  const finalFile = path.join(output, 'generic.mp4');
  const stub = ytDlpStub({ onDownload: (args) => fs.writeFileSync(downloadOutput(args), Buffer.alloc(9000)) });
  const result = await downloadWithYtDlp('https://weibo.com/u/123', {
    dir: output,
    python,
    ffmpegPath: path.join(ffmpegDir, 'ffmpeg.exe'),
    requireAudio: true,
    runYtDlp: stub.runYtDlp,
    finalize: () => ({ file: finalFile, bytes: 9000, audio: null }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'audio');
  assert.match(result.error, /无法确认/);
  const args = stub.calls[1];
  assert.equal(args[args.indexOf('-f') + 1], YTDLP_FORMAT_1080P);
  assert.equal(args[args.indexOf('--ffmpeg-location') + 1], ffmpegDir);
});

test('yt-dlp 片段下载使用小数秒终点、要求音轨且绝不请求整条视频回退', async () => {
  const finalFile = path.join(output, 'generic-clip.mp4');
  const stub = ytDlpStub({
    onDownload: (args) => fs.writeFileSync(downloadOutput(args), Buffer.alloc(9000)),
  });
  const result = await downloadWithYtDlp('https://weibo.com/u/123', {
    dir: output,
    python,
    ffmpegPath: path.join(ffmpegDir, 'ffmpeg.exe'),
    requireAudio: true,
    section: { startSec: 1.25, seconds: 2.5 },
    runYtDlp: stub.runYtDlp,
    finalize: (_dir, _base, options) => {
      assert.equal(options.requireAudio, true);
      return { file: finalFile, bytes: 9000, audio: true };
    },
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.sourceDurationSec, 12);
  assert.equal(result.clipStartSec, 1.25);
  assert.equal(result.clipSeconds, 2.5);
  const args = stub.calls[1];
  assert.deepEqual(args.slice(args.indexOf('--download-sections'), args.indexOf('--download-sections') + 3), [
    '--download-sections', '*00:00:01.250-00:00:03.750', '--force-keyframes-at-cuts',
  ]);
});

test('通用 yt-dlp 片段裁切音轨未知时失败，不返回整条或模糊成品', async () => {
  const stub = ytDlpStub({ onDownload: (args) => fs.writeFileSync(downloadOutput(args), Buffer.alloc(9000)) });
  const result = await downloadWithYtDlp('https://weibo.com/u/123', {
    dir: output,
    python,
    ffmpegPath: path.join(ffmpegDir, 'ffmpeg.exe'),
    requireAudio: true,
    section: { startSec: 4, seconds: 5 },
    runYtDlp: stub.runYtDlp,
    finalize: () => ({ file: '', bytes: 0, audio: null }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'audio');
  assert.match(result.error, /无法确认/);
});

