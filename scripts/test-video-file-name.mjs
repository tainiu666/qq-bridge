import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { platformKeyForVideo, videoIdForUrl, formatVideoStamp, makeVideoFileName, nameVideoFile, isNamedVideoFile } from '../src/video-file-name.js';

assert.equal(platformKeyForVideo('https://x.com/a/status/123456'), 'x');
assert.equal(platformKeyForVideo('https://www.bilibili.com/video/BV1ocUQzVEa3'), 'bili');
assert.equal(platformKeyForVideo('https://v.douyin.com/abc/'), 'douyin');
assert.equal(platformKeyForVideo('', '小红书'), 'xiaohongshu');
assert.equal(platformKeyForVideo('https://example.com/v/1'), 'other');
// 回归：查询参数里的 x 或路径里的 bili 不能把普通站点误判成 X / B 站
assert.equal(platformKeyForVideo('https://www.youtube.com/watch?v=x'), 'youtube');
assert.equal(platformKeyForVideo('https://example.com/page?x=1'), 'other');
assert.equal(platformKeyForVideo('https://example.com/bibliography/1'), 'other');
assert.equal(platformKeyForVideo('', 'B站'), 'bili');
assert.equal(platformKeyForVideo('', 'X'), 'x');
assert.equal(platformKeyForVideo('', '这个平台'), 'other');
assert.equal(videoIdForUrl('https://x.com/a/status/2136084494524317826', 'x'), '2136084494524317826');
assert.equal(videoIdForUrl('https://www.bilibili.com/video/BV1ocUQzVEa3', 'bili'), 'BV1ocUQzVEa3');

const t = new Date(2026, 11, 25, 13, 54, 32);
assert.equal(formatVideoStamp(t.getTime()), '20261225-135432');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-video-name-'));
const src = path.join(dir, 'xg-random.mp4');
fs.writeFileSync(src, Buffer.alloc(2048));
const named = nameVideoFile(src, { url: 'https://x.com/a/status/2136084494524317826', platform: 'x', now: t.getTime() });
assert.match(path.basename(named), /^x_20261225-135432_\d{2}_2136084494524317826\.mp4$/);
assert.equal(isNamedVideoFile(named), true);
assert.equal(fs.existsSync(src), false);
assert.equal(fs.existsSync(named), true);
const n1 = makeVideoFileName({ url: 'https://www.bilibili.com/video/BV1ocUQzVEa3', platform: 'bili', now: new Date(2027, 0, 2, 3, 4, 5).getTime() });
const n2 = makeVideoFileName({ url: 'https://www.bilibili.com/video/BV1ocUQzVEa3', platform: 'bili', now: new Date(2027, 0, 2, 3, 4, 5).getTime() });
assert.match(n1, /^bili_20270102-030405_01_BV1ocUQzVEa3\.mp4$/);
assert.match(n2, /^bili_20270102-030405_02_BV1ocUQzVEa3\.mp4$/);
assert.equal(isNamedVideoFile('bili_20270102-030405_01_BV1ocUQzVEa3.mp4'), true);
assert.equal(isNamedVideoFile('xg-random.mp4'), false);
fs.rmSync(dir, { recursive: true, force: true });
console.log('通过：视频文件按平台_时间_序号统一命名');
