import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { biliPcdnFreeFormat } from '../src/bili-video.js';
import { planRangeChunks } from '../src/range-fetch.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const pcdn = 'https://upos-sz-mirrorcos.edge.mountaintoys.cn:4483/a.m4s';
const direct = 'https://upos-sz-mirrorcos.bilivideo.com/a.m4s';
const f = (id, x) => ({ format_id: id, url: direct, ...x });

assert.equal(biliPcdnFreeFormat({ formats: [
  f('v1080', { vcodec: 'av01.0', acodec: 'none', height: 1080, tbr: 3000, url: pcdn }),
  f('v720h264', { vcodec: 'avc1.64001f', acodec: 'none', height: 720, tbr: 1800 }),
  f('v720av1', { vcodec: 'av01.0', acodec: 'none', height: 720, tbr: 1700 }),
  f('a128', { vcodec: 'none', acodec: 'mp4a.40.2', tbr: 128 }),
] }, { preferQqAvc: true }), 'v720h264+a128');
assert.equal(biliPcdnFreeFormat({ formats: [
  f('v1080', { vcodec: 'av01.0', acodec: 'none', height: 1080, tbr: 3000, url: pcdn }),
  f('a128', { vcodec: 'none', acodec: 'mp4a.40.2', tbr: 128, url: pcdn }),
] }), '');
assert.equal(biliPcdnFreeFormat({ formats: [
  f('combined720', { vcodec: 'avc1', acodec: 'mp4a', height: 720, tbr: 1500 }),
] }), 'combined720');
assert.equal(biliPcdnFreeFormat({ formats: [
  f('v1080', { vcodec: 'avc1', acodec: 'none', height: 1440, tbr: 3000 }),
  f('v720', { vcodec: 'avc1', acodec: 'none', height: 720, tbr: 1800 }),
  f('a', { vcodec: 'none', acodec: 'mp4a', tbr: 128 }),
] }), 'v720+a');

assert.deepEqual(planRangeChunks(10, 4).map(x => [x.start, x.end, x.bytes]), [[0,2,3],[3,5,3],[6,8,3],[9,9,1]]);
assert.deepEqual(planRangeChunks(0, 4), []);

const bridge = read('src/bridge.js');
assert.match(bridge, /safeFetchRangedBuffer\(url, picked\.bytes/);
assert.match(bridge, /picked\.bytes > 2 \* 1024 \* 1024/);
const safe = read('src/safe-fetch.js');
assert.match(safe, /bytes=\(\?:0-\\d\{1,12\}\|\\d\{1,12\}-\\d\{1,12\}\|\\d\{1,12\}-\)/);
const bili = read('src/bili-video.js');
assert.match(bili, /const pcdnFreeFormat = pcdn && !exactPart/);
assert.match(bili, /safeFetchRangedToFile\(vUrl/);
const rangeSrc = read('src/range-fetch.js');
assert.match(rangeSrc, /export async function safeFetchRangedToFile/);
console.log('通过：B 站 PCDN 直连档位、X 分片并发与 Range 头回归测试');
