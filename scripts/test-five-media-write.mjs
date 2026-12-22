import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVideoWorkers } from '../src/media/video-workers.js';

const tmp = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.dispatch-tmp');
fs.mkdirSync(tmp, { recursive: true });
const dir = fs.mkdtempSync(path.join(tmp, 'mw-'));
const URL_DY = 'https://www.douyin.com/video/1234567890123456789';

function make(fsImpl, buffer) {
  const ready = [], failed = [];
  const workers = createVideoWorkers({
    path, STATE_DIR: dir, fs: fsImpl, process, cfg: { socialV2: {} }, BILI_LIMITS: { maxBytes: 1048576, maxDurationSec: 60 },
    biliPythonPath: () => 'python', defaultCookiesFileFor: () => '', log: () => {}, browseBackendForV2: () => "browser", videoPlatformName: () => 'douyin',
    isDouyinUrl: () => true, douyinAwemeId: () => '1234567890123456789', resolveDouyinUrl: async (u) => u, douyinPostKind: () => null,
    isXStatusLinkV2: () => false, xVideoNumber: () => 0, findBrowser: () => null, douyinPlayCache: {},
    downloadDouyinVideo: async () => ({ ok: true, buffer, bytes: buffer.length, sourceUrl: URL_DY }),
    videoSourceId: (u) => 'src:' + u, autoVideoAllowed: () => true, claimResolved: () => true,
    rememberVideoFileSource: async () => {}, appendActivity: () => {}, cleanupBiliCache: () => {},
    downloads: { detach: () => {} }, savePendingVideoV2: () => {}, sendToQQ: async () => {},
    probeVideoMetaV2: async () => ({ duration: 5 }), sendReadyVideo: async (...a) => ready.push(a),
    reportVideoJobFailure: async (a) => failed.push(a), videoDelivery: { release: () => {} }, formatBiliDurV2: (s) => s + 's',
  });
  const args = { key: 'k', item: { url: URL_DY, asGif: false, delivery: { id: 'd' } }, turn: null, source: 's', claimResolved: () => true, fail: () => {}, deferIfPaused: () => false, forgetRecent: () => {} };
  return { workers, ready, failed, args };
}

{
  let sync = 0, asyncW = 0;
  const wrapped = { ...fs, writeFileSync: (...a) => { sync++; return fs.writeFileSync(...a); }, promises: { ...fs.promises, writeFile: async (...a) => { asyncW++; return fs.promises.writeFile(...a); } } };
  const buf = Buffer.alloc(8192, 9);
  const { workers, ready, args } = make(wrapped, buf);
  await workers.runDyxDownload(args);
  assert.equal(sync, 0); assert.equal(asyncW, 1); assert.equal(ready.length, 1);
  const file = ready[0][2].file;
  assert.deepEqual(fs.readFileSync(file), buf);
  fs.rmSync(file, { force: true });
}
{
  const bad = { ...fs, promises: { ...fs.promises, writeFile: async (p, b) => { await fs.promises.writeFile(p, b.subarray(0, 512)); throw new Error('disk full'); } } };
  const { workers, ready, failed, args } = make(bad, Buffer.alloc(4096, 1));
  await workers.runDyxDownload(args);
  assert.equal(ready.length, 0); assert.equal(failed.length, 1); assert.deepEqual(fs.readdirSync(path.join(dir, "bili")), []);
}
fs.rmSync(dir, { recursive: true, force: true });
console.log('PASS media async write');
