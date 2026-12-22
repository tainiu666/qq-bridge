// 离线回归：exportSongAudio 临时目录校验，失败清理半成品且不删已有音频
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { exportSongAudio } from '../src/singing.js';

const root = path.join(process.cwd(), '.dispatch-tmp');
fs.mkdirSync(root, { recursive: true });
const dir = fs.mkdtempSync(path.join(root, 'export-test-'));
const lib = path.join(dir, 'audio');
fs.mkdirSync(lib, { recursive: true });

// 假 ffmpeg：把最后一个参数当输出文件写占位字节；'-' 是管道输出，跳过
const fakeRun = (failOn = null) => async (_cmd, args) => {
  const out = args[args.length - 1];
  if (out !== '-') {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, Buffer.alloc(64, 1));
    if (failOn && failOn(out)) throw new Error('ffmpeg 模拟失败');
  }
  return { code: 0, tail: [] };
};
const opts = { maxSeconds: 30, segmentSeconds: 4, split: true };

try {
  // 1) 采样率校验失败：库中原有音频不动，不出现半成品
  fs.writeFileSync(path.join(lib, 'keep.wav'), 'existing');
  await assert.rejects(
    exportSongAudio('in.wav', lib, 'bad', { ...opts, execute: fakeRun(), probe: async () => ({ ok: true, duration: 1, sampleRate: 48000 }) }),
    /时长校验失败/);
  assert.deepEqual(fs.readdirSync(lib), ['keep.wav']);
  assert.equal(fs.readFileSync(path.join(lib, 'keep.wav'), 'utf8'), 'existing');

  // 2) 切分到第 2 段失败：临时产物不落库，已有音频仍在
  await assert.rejects(
    exportSongAudio('in.wav', lib, 'mid', { ...opts, execute: fakeRun((out) => out.endsWith('-2.wav')), probe: async () => ({ ok: true, duration: 5, sampleRate: 44100 }) }),
    /ffmpeg 模拟失败/);
  assert.deepEqual(fs.readdirSync(lib), ['keep.wav']);

  // 3) 目标名被占用：拒绝覆盖，旧音频内容不变
  fs.writeFileSync(path.join(lib, 'taken.wav'), 'old-audio');
  await assert.rejects(
    exportSongAudio('in.wav', lib, 'taken', { ...opts, split: false, execute: fakeRun(), probe: async () => ({ ok: true, duration: 2, sampleRate: 44100 }) }),
    /拒绝覆盖/);
  assert.equal(fs.readFileSync(path.join(lib, 'taken.wav'), 'utf8'), 'old-audio');
  assert.ok(!fs.existsSync(path.join(lib, 'taken-1.wav')));

  // 4) 成功路径：不切分返回 segments=[]；切分返回多段且不泄漏 temp 字段
  const one = await exportSongAudio('in.wav', lib, 'good', { ...opts, split: false, execute: fakeRun(), probe: async () => ({ ok: true, duration: 2, sampleRate: 44100 }) });
  assert.equal(one.name, 'good.wav');
  assert.deepEqual(one.segments, []);
  assert.equal(one.bytes, 64);
  assert.ok(fs.existsSync(path.join(lib, 'good.wav')));

  const parts = await exportSongAudio('in.wav', lib, 'many', { ...opts, execute: fakeRun(), probe: async () => ({ ok: true, duration: 5, sampleRate: 44100 }) });
  assert.equal(parts.segments.length, 2);
  assert.equal(parts.name, 'many-1.wav');
  assert.equal(parts.bytes, 128);
  for (const s of parts.segments) {
    assert.equal('temp' in s, false);
    assert.ok(fs.existsSync(path.join(lib, s.name)));
  }
  assert.ok(!fs.existsSync(path.join(lib, 'many.wav')));
  console.log('export-cleanup 回归通过');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
