import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { readLocalVideo } from '../src/video-frames.js';
import { runBench } from './bench-model-view.mjs';

test('local video respects byte limit and releases file on all paths', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-video-io-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sample.bin');
  await fs.writeFile(file, '');
  assert.equal(await readLocalVideo(file, 8), null);
  const data = Buffer.alloc(1024 * 1024, 43);
  await fs.writeFile(file, data);
  assert.equal(await readLocalVideo(file, data.length - 1), null);
  assert.deepEqual(await readLocalVideo(file, data.length), data);
  await fs.unlink(file);
  await assert.rejects(readLocalVideo(file, data.length), { code: 'ENOENT' });
});

test('serialization benchmark checks the compacted view', () => {
  const result = runBench({ count: 8, rounds: 3, warmup: 1 });
  assert.equal(result.consistent, true);
  assert.equal(result.hint.profileFurther, false);
});
