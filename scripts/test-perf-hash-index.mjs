// 离线验收：node scripts/test-perf-hash-index.mjs
// 所有临时文件写在 .dispatch-tmp/ 下，结束后清理。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHashIndex, hashMediaBuffer } from '../src/media/hash-index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const tmpRoot = path.join(root, '.dispatch-tmp', 'hash-index-test-' + process.pid);
fs.rmSync(tmpRoot, { recursive: true, force: true });
fs.mkdirSync(tmpRoot, { recursive: true });

let passed = 0;
const startedAll = Date.now();

async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    passed++;
    console.log('ok - ' + name + ' (' + (Date.now() - started) + 'ms)');
  } catch (err) {
    console.error('not ok - ' + name);
    throw err;
  }
}

function freshDir(name) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function media(dir, name, text) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, text);
  return p;
}

function fsSpy() {
  const reads = [];
  return {
    reads,
    fs: {
      statSync: (...a) => fs.statSync(...a),
      existsSync: (...a) => fs.existsSync(...a),
      readFileSync: (p, ...rest) => { reads.push(String(p)); return fs.readFileSync(p, ...rest); },
      mkdirSync: (...a) => fs.mkdirSync(...a),
      writeFileSync: (...a) => fs.writeFileSync(...a),
      renameSync: (...a) => fs.renameSync(...a),
      unlinkSync: (...a) => fs.unlinkSync(...a),
    },
  };
}

try {
  await test('legacy format compatibility and corrupt JSON fallback', () => {
    const dir = freshDir('legacy');
    const indexPath = path.join(dir, '.hashes.json');
    const img = media(dir, 'a.jpg', 'AAA');
    const hash = hashMediaBuffer(Buffer.from('AAA'));
    fs.writeFileSync(indexPath, JSON.stringify({ [hash]: img, bad: 42, ext: { path: img } }));
    const idx = createHashIndex({ file: indexPath, fs, path });
    assert.equal(idx.lookup(hash), img);
    assert.equal(idx.lookup('bad'), null);
    fs.writeFileSync(indexPath, '{oops');
    const idx2 = createHashIndex({ file: indexPath, fs, path });
    assert.equal(idx2.lookup(hash), null);
    assert.deepEqual(idx2.save(), {});
  });

  await test('lookup verifies cached target exists without dropping entry', () => {
    const dir = freshDir('exists');
    const indexPath = path.join(dir, '.hashes.json');
    const img = media(dir, 'p.jpg', 'payload');
    const hash = hashMediaBuffer(Buffer.from('payload'));
    const idx = createHashIndex({ file: indexPath, fs, path });
    idx.record(hash, img);
    idx.save();
    assert.equal(idx.lookup(hash), img);
    fs.unlinkSync(img);
    assert.equal(idx.lookup(hash), null);
    assert.equal(idx.snapshot()[hash], img);
  });

  await test('caches index by mtimeMs/ctimeMs/size/ino and rereads on change', () => {
    const dir = freshDir('sig');
    const indexPath = path.join(dir, '.hashes.json');
    const a = media(dir, 'a.jpg', 'a');
    const b = media(dir, 'b.jpg', 'b');
    const ha = hashMediaBuffer(Buffer.from('a'));
    const hb = hashMediaBuffer(Buffer.from('b'));
    fs.writeFileSync(indexPath, JSON.stringify({ [ha]: a }));
    const spy = fsSpy();
    const idx = createHashIndex({ file: indexPath, fs: spy.fs, path });
    assert.equal(idx.lookup(ha), a);
    assert.equal(idx.lookup(ha), a);
    assert.equal(spy.reads.filter((p) => p === indexPath).length, 1);
    assert.equal(spy.reads.filter((p) => p === a).length, 0);
    // 外部写入新条目（大小/mtime/ctime 变化）后应自动重读
    fs.writeFileSync(indexPath, JSON.stringify({ [ha]: a, [hb]: b, [ha + 'x']: b }));
    assert.equal(idx.lookup(hb), b);
    assert.equal(spy.reads.filter((p) => p === indexPath).length, 2);
  });

  await test('save merges single key with latest disk and keeps all old entries', () => {
    const dir = freshDir('merge');
    const indexPath = path.join(dir, '.hashes.json');
    const p1 = media(dir, 'm1.jpg', 'one');
    const p2 = media(dir, 'm2.jpg', 'two');
    const h1 = hashMediaBuffer(Buffer.from('one'));
    const h2 = hashMediaBuffer(Buffer.from('two'));
    const a = createHashIndex({ file: indexPath, fs, path });
    const b = createHashIndex({ file: indexPath, fs, path });
    a.record(h1, p1);
    a.save();
    b.snapshot(); // b 缓存旧状态
    a.record(h2, p2);
    a.save();
    b.record('k-b', p2);
    b.save();
    const disk = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    assert.equal(disk[h1], p1);
    assert.equal(disk[h2], p2);
    assert.equal(disk['k-b'], p2);
    const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp') || f.endsWith('.lock'));
    assert.deepEqual(leftovers, []);
  });

  await test('does not hard-cap at 5000 entries', () => {
    const dir = freshDir('nocap');
    const indexPath = path.join(dir, '.hashes.json');
    const idx = createHashIndex({ file: indexPath, fs, path });
    const total = 5005;
    for (let i = 0; i < total; i++) idx.record('h' + i, path.join(dir, 'f' + i + '.jpg'));
    const saved = idx.save();
    assert.equal(Object.keys(saved).length, total);
    assert.equal(Object.keys(JSON.parse(fs.readFileSync(indexPath, 'utf8'))).length, total);
  });

  await test('failed replacement preserves previous index and retry merges a later write', () => {
    const dir = freshDir('retry');
    const file = path.join(dir, '.hashes.json');
    const img = media(dir, 'a.jpg', 'sample');
    fs.writeFileSync(file, JSON.stringify({ original: img }));
    const spy = fsSpy();
    const idx = createHashIndex({ file, fs: spy.fs });
    idx.record('pending', img);
    spy.fs.renameSync = () => { throw Error('busy'); };
    assert.throws(() => idx.save(), /busy/);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), { original: img });
    fs.writeFileSync(file, JSON.stringify({ original: img, external: img }));
    spy.fs.renameSync = fs.renameSync;
    assert.deepEqual(idx.save(), { original: img, external: img, pending: img });
  });

  await test('perf: cached lookups avoid index and media reads', () => {
    const dir = freshDir('perf');
    const indexPath = path.join(dir, '.hashes.json');
    const text = 'x'.repeat(2 * 1024 * 1024);
    const img = media(dir, 'big.jpg', text);
    const hash = hashMediaBuffer(Buffer.from(text));
    const spy = fsSpy();
    const idx = createHashIndex({ file: indexPath, fs: spy.fs, path });
    idx.record(hash, img);
    idx.save();
    spy.reads.length = 0;
    const started = process.hrtime.bigint();
    for (let i = 0; i < 2000; i++) assert.equal(idx.lookup(hash), img);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    console.log('  lookup x2000 on 2MB file: ' + ms.toFixed(1) + 'ms');
    assert.equal(spy.reads.filter((p) => p === img).length, 0);
    assert.equal(spy.reads.filter((p) => p === indexPath).length, 0);
    assert.ok(ms < 5000, 'lookups too slow: ' + ms + 'ms');
  });

  console.log('ALL PASS (' + passed + ' tests, ' + (Date.now() - startedAll) + 'ms)');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
