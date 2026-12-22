import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readBoundedImage } from '../src/media/file-send-route.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-bounded-'));
try {
  const ok = path.join(dir, 'ok.png');
  const data = Buffer.alloc(2048, 7);
  fs.writeFileSync(ok, data);
  assert.deepEqual(await readBoundedImage(fs, ok, 4096), data);

  const big = path.join(dir, 'big.png');
  fs.writeFileSync(big, Buffer.alloc(8192, 1));
  let readBytes = 0;
  const countingFs = { promises: { async open(p, flag) {
    const h = await fs.promises.open(p, flag);
    return new Proxy(h, { get(t, k) {
      if (k === 'read') return async (...a) => { const r = await t.read(...a); readBytes += r.bytesRead; return r; };
      return typeof t[k] === 'function' ? t[k].bind(t) : t[k];
    }});
  }}};
  await assert.rejects(readBoundedImage(countingFs, big, 4096), /有界读取上限/);
  assert.equal(readBytes, 0);

  const grow = path.join(dir, 'grow.png');
  fs.writeFileSync(grow, Buffer.alloc(1024, 1));
  const growFs = { promises: { async open(p, flag) {
    const h = await fs.promises.open(p, flag);
    let appended = false;
    return new Proxy(h, { get(t, k) {
      if (k === 'read') return async (...a) => {
        if (!appended) { appended = true; fs.appendFileSync(p, Buffer.alloc(2048, 2)); }
        return t.read(...a);
      };
      return typeof t[k] === 'function' ? t[k].bind(t) : t[k];
    }});
  }}};
  await assert.rejects(readBoundedImage(growFs, grow, 4096), /增长/);

  const src = fs.readFileSync(new URL('../src/media/file-send-route.js', import.meta.url), 'utf8');
  assert.match(src, /await readBoundedImage\(fs, abs\)/);
  assert.doesNotMatch(src, /fs\.readFileSync\(abs\)/);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log('media bounded read: ok');
