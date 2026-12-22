import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stageRemoteVideo, stageLocalVideo, stageBase64Video } from '../src/video-frames.js';
import { finalizeDownload } from '../src/ytdlp-merge.js';
import { finalizeDownloadAsync, probeAudioAsync } from '../src/media/finish-video.js';

async function workspace(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq seven-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
test('download worker retains the synchronous finalizer contract', async t => {
  const dir = await workspace(t);
  const file = path.join(dir, 'video.mp4');
  await fs.writeFile(file, Buffer.alloc(8192));
  for (const requireAudio of [true, false]) {
    const options = { requireAudio, ffmpegDir: '' };
    assert.deepEqual(await finalizeDownloadAsync(dir, 'video', options), finalizeDownload(dir, 'video', options));
  }
  assert.equal(await probeAudioAsync(file), null);
});
test('stream staging validates bytes and cleans up after success or failure', async t => {
  const tmpDir = await workspace(t);
  const opts = { tmpDir, maxBytes: 10, enabled: false };
  const staged = await stageRemoteVideo('fixture', opts, async (_, file, limit, options) => {
    assert.equal(limit, 10);
    assert.equal(options.minBytes, 1);
    await fs.writeFile(file, 'abc');
    return { bytes: 3 };
  });
  assert.equal(staged.bytes, 3);
  assert.equal((await staged.grid()).ok, false);
  await staged.cleanup();
  for (const size of [0, 1, 11]) {
    await assert.rejects(stageRemoteVideo('fixture', opts, async (_, file) => {
      await fs.writeFile(file, Buffer.alloc(size));
      return { bytes: size === 1 ? 2 : size };
    }));
  }
  assert.deepEqual(await fs.readdir(tmpDir), []);
});

test('local video and base64 use bounded private staging with exact bytes', async t => {
  const tmpDir = await workspace(t);
  const payload = Buffer.alloc(640001);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
  const local = path.join(tmpDir, 'fixture.bin');
  await fs.writeFile(local, payload);
  const opts = { tmpDir, maxBytes: payload.length, enabled: false };
  for (const [fn, source] of [[stageLocalVideo, local], [stageBase64Video, payload.toString('base64')]]) {
    const result = await fn(source, opts);
    assert.equal(result.bytes, payload.length);
    const dir = (await fs.readdir(tmpDir)).find(s => s.startsWith('qqb-stream-'));
    assert.deepEqual(await fs.readFile(path.join(tmpDir, dir, 'input.mp4')), payload);
    await result.cleanup();
    await assert.rejects(fn(source, { ...opts, maxBytes: payload.length - 1 }));
  }
  for (const bad of ['!', 'a', '', 'ab=c', 'a===', 'abcd=']) await assert.rejects(stageBase64Video(bad, opts));
  assert.deepEqual(await fs.readdir(tmpDir), ['fixture.bin']);
});
