// 离线：state/bili 下载目录里封面与视频分开存放，缓存清理涵盖 covers 子目录。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BILI_COVERS_DIRNAME, biliCoversDir, cleanupBiliCache } from '../src/bili-video.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-bili-covers-'));
const DAY = 24 * 60 * 60 * 1000;
try {
  assert.equal(BILI_COVERS_DIRNAME, 'covers');
  assert.equal(biliCoversDir(''), '');
  assert.equal(biliCoversDir('   '), '');
  assert.equal(biliCoversDir(path.join(tmp, 'bili')), path.join(tmp, 'bili', 'covers'));

  const dir = path.join(tmp, 'bili');
  const covers = biliCoversDir(dir);
  fs.mkdirSync(covers, { recursive: true });
  const write = (p, content, ageMs) => {
    fs.writeFileSync(p, content);
    const t = new Date(Date.now() - ageMs);
    fs.utimesSync(p, t, t);
  };
  const oldVideo = path.join(dir, 'old.mp4');
  const newVideo = path.join(dir, 'new.mp4');
  const oldThumb = path.join(covers, 'old.thumb.jpg');
  const newThumb = path.join(covers, 'new.thumb.jpg');
  const legacyThumb = path.join(dir, 'legacy.thumb.jpg');
  write(oldVideo, 'v', 2 * DAY);
  write(newVideo, 'v', 1000);
  write(oldThumb, 'c', 2 * DAY);
  write(newThumb, 'c', 1000);
  write(legacyThumb, 'c', 2 * DAY);

  assert.equal(cleanupBiliCache(dir, 1), 3, '过期视频、covers 内过期封面、遗留根目录封面都应清掉');
  assert.equal(fs.existsSync(oldVideo), false);
  assert.equal(fs.existsSync(oldThumb), false);
  assert.equal(fs.existsSync(legacyThumb), false);
  assert.equal(fs.existsSync(newVideo), true);
  assert.equal(fs.existsSync(newThumb), true);
  assert.equal(fs.statSync(covers).isDirectory(), true);

  // bridge.js 写入封面走 covers 子目录，缓存清理目标包含 covers（清理已抽到 media/cache-cleanup.js）。
  const bridge = fs.readFileSync(path.join(ROOT, 'src/bridge.js'), 'utf8');
  const cleanup = fs.readFileSync(path.join(ROOT, 'src/media/cache-cleanup.js'), 'utf8');
  assert.match(cleanup, /biliCoversDir\(path\.join\(stateDir, 'bili'\)\)/);
  assert.match(cleanup, /label: 'B站视频封面'/);
  assert.match(bridge, /await makeVideoThumb\(videoPath, \{/);
  console.log('test-bili-cover-dir: ok');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
