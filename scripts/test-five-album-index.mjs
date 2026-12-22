import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { createVideoDeliveryTracker } from '../src/video-delivery.js';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-prune-'));
const file = path.join(dir, 'vd.json');
let t = 1e6; const writes = [];
const tr = createVideoDeliveryTracker({ file, now: () => t, log() {}, write: (f, d) => { writes.push(d); fs.writeFileSync(f, JSON.stringify(d)); } });
try {
  tr.albumBegin('group:12345', '123456789', { total: 2 });
  tr.albumMark('group:12345', '123456789', 'h1', 'sent');
  tr.albumMark('group:12345', '123456789', 'h2', 'unconfirmed');
  tr.albumNote('group:12345', '123456789', '9001');
  assert.equal(writes.length, 4); // 同步落盘，顺序不变
  assert.equal(writes.at(-1).albums[0].items.at(-1).status, 'unconfirmed');
  t += 24 * 60 * 60 * 1000 - 1;
  assert.equal(tr.albumStatus('group:12345', '123456789', 'h1'), 'sent');
  assert.equal(tr.albumByNote('group:12345', '9001'), '123456789');
  t += 1;
  assert.equal(tr.albumStatus('group:12345', '123456789', 'h1'), '');
  assert.equal(tr.albumByNote('group:12345', '9001'), '');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
