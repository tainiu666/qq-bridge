// Offline regression for the qq-perf native media path.
// Uses a synthetic mock child (no real qq-perf binary, no state, no QQ).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  createNativePipe, getSharedNativePipe, setSharedNativePipe, MAX_PROBE_BYTES,
} from '../src/native-pipe.js';
import { videoFileId } from '../src/video-delivery.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = path.join(root, '.dispatch-tmp', 'native-media-test');
fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(work, { recursive: true });
const logLines = [];
let failures = 0;
function pass(name) { logLines.push('PASS ' + name); }
function fail(name, error) { failures++; logLines.push('FAIL ' + name + ': ' + (error?.stack || error)); }
async function check(name, fn) {
  try { await fn(); pass(name); } catch (error) { fail(name, error); }
}
function assert(condition, message) { if (!condition) throw Error(message); }
function same(a, b, message) { if (a !== b) throw Error(message + ' expected=' + b + ' got=' + a); }
function synthetic(size) {
  const out = Buffer.allocUnsafe(size);
  let x = 0x9e3779b9;
  for (let i = 0; i < size; i++) { x = (Math.imul(x ^ (x >>> 15), 0x85ebca6b) + i) >>> 0; out[i] = x & 255; }
  return out;
}
const sha = data => crypto.createHash('sha256').update(data).digest('hex');

const mockPath = path.join(work, 'mock-native.mjs');
fs.writeFileSync(mockPath, [
  "import crypto from 'node:crypto';",
  "import fs from 'node:fs';",
  'let buf = Buffer.alloc(0);',
  'function send(data) { const b = Buffer.isBuffer(data) ? data : Buffer.from(data); const h = Buffer.alloc(4); h.writeUInt32BE(b.length, 0); process.stdout.write(Buffer.concat([h, b])); }',
  'function handle(op, data) {',
  "  if (op === 0) return 'qq-perf/1';",
  "  if (op === 1) return data.toString('utf8');",
  "  if (op === 6) return crypto.createHash('sha256').update(data).digest('hex');",
  '  if (op === 7) {',
  '    const max = data.readUInt32BE(0); const file = data.subarray(4).toString("utf8");',
  '    const fd = fs.openSync(file, "r"); try { if (!fs.fstatSync(fd).isFile()) throw Error("nofile"); const b = Buffer.alloc(max); const n = fs.readSync(fd, b, 0, max, 0); return b.subarray(0, n); } finally { fs.closeSync(fd); }',
  '  }',
  '  if (op === 8) return crypto.createHash("sha256").update(fs.readFileSync(data.toString("utf8"))).digest("hex");',
  '  throw Error("bad op");',
  '}',
  'process.stdin.on("data", chunk => {',
  '  buf = Buffer.concat([buf, chunk]);',
  '  while (buf.length >= 5) {',
  '    const op = buf[0]; const len = buf.readUInt32BE(1); if (buf.length < 5 + len) break;',
  '    const data = buf.subarray(5, 5 + len); buf = buf.subarray(5 + len);',
  '    let response; try { response = handle(op, data); } catch (e) { process.exit(1); }',
  '    send(response);',
  '  }',
  '});',
].join('\n'));

const pipeArgs = [mockPath];
let pipe = createNativePipe({ binary: process.execPath, args: pipeArgs, timeoutMs: 5000 });

await check('sha256 matches node for empty/abc/random', async () => {
  same(await pipe.sha256(Buffer.alloc(0)), sha(Buffer.alloc(0)), 'empty');
  same(await pipe.sha256(Buffer.from('abc')), sha(Buffer.from('abc')), 'abc');
  const data = synthetic(65536);
  same(await pipe.sha256(data), sha(data), 'random');
});

await check('batch queues 48 requests over one resident child', async () => {
  const inputs = Array.from({ length: 48 }, (_, i) => synthetic(1000 + i * 37));
  const results = await Promise.all(inputs.map(input => pipe.sha256(input)));
  inputs.forEach((input, i) => same(results[i], sha(input), 'batch #' + i));
  assert(!pipe.stopped, 'pipe must stay alive after batch');
});

await check('sha256File streams a 300KB file identically', async () => {
  const file = path.join(work, 'large.bin');
  const data = synthetic(300 * 1024 + 13);
  fs.writeFileSync(file, data);
  same(await pipe.sha256File(file), sha(data), 'file hash');
  const empty = path.join(work, 'empty.bin'); fs.writeFileSync(empty, Buffer.alloc(0));
  same(await pipe.sha256File(empty), sha(Buffer.alloc(0)), 'empty file');
});

await check('probeHead returns at most the bound and short files verbatim', async () => {
  const file = path.join(work, 'head.bin');
  const data = synthetic(40); fs.writeFileSync(file, data);
  assert((await pipe.probeHead(file, 16)).equals(data.subarray(0, 16)), '16-byte head');
  assert((await pipe.probeHead(file, 100)).equals(data), 'short file whole');
  const big = path.join(work, 'big-head.bin'); fs.writeFileSync(big, synthetic(MAX_PROBE_BYTES + 100));
  const top = await pipe.probeHead(big, MAX_PROBE_BYTES);
  same(top.length, MAX_PROBE_BYTES, 'max bound');
  await pipe.probeHead(file, 0).then(() => { throw Error('size 0 accepted'); }, () => {});
  await pipe.probeHead(file, MAX_PROBE_BYTES + 1).then(() => { throw Error('oversize accepted'); }, () => {});
});

await check('probe of a directory fails and closes the child', async () => {
  let rejected = false;
  try { await pipe.probeHead(work, 16); } catch { rejected = true; }
  assert(rejected, 'directory probe must reject');
});

await check('missing binary rejects without hanging', async () => {
  const dead = createNativePipe({ binary: path.join(work, 'no-such-binary'), timeoutMs: 2000 });
  let rejected = false;
  try { await dead.sha256(Buffer.from('x')); } catch { rejected = true; }
  assert(rejected, 'missing binary must reject');
  dead.close();
});

await check('videoFileId falls back to JS when native pipe fails', async () => {
  const file = path.join(work, 'fallback.bin');
  const data = synthetic(5000); fs.writeFileSync(file, data);
  setSharedNativePipe(null);
  const dead = createNativePipe({ binary: path.join(work, 'no-such-binary'), timeoutMs: 1000 });
  setSharedNativePipe(dead);
  const id = await videoFileId(file);
  same(id, 'file:' + sha(data), 'fallback hash semantics');
  assert(getSharedNativePipe() === null, 'failed shared pipe must enter cooldown');
});

await check('videoFileId uses native sha256 when pipe is healthy', async () => {
  const file = path.join(work, 'native.bin');
  const data = synthetic(4096); fs.writeFileSync(file, data);
  const live = createNativePipe({ binary: process.execPath, args: pipeArgs, timeoutMs: 5000 });
  setSharedNativePipe(live);
  try {
    same(await videoFileId(file), 'file:' + sha(data), 'native hash semantics');
  } finally {
    setSharedNativePipe(null);
  }
});

await check('videoFileId caches identical file and invalidates when size/content changes', async () => {
  setSharedNativePipe(null);
  const file = path.join(work, 'cache.bin');
  const a = synthetic(1000); fs.writeFileSync(file, a);
  const first = await videoFileId(file);
  same(first, 'file:' + sha(a), 'first hash');
  same(await videoFileId(file), first, 'cached hash');
  const b = synthetic(1001); fs.writeFileSync(file, b);
  const changed = await videoFileId(file);
  assert(changed !== first, 'changed file must invalidate cache');
  same(changed, 'file:' + sha(b), 'changed hash semantics');
});

await check('scoped JS files pass node --check', async () => {
  for (const rel of ['src/native-pipe.js', 'src/video-delivery.js', 'src/media/file-send-route.js', 'src/media/save-route.js']) {
    const res = spawnSync(process.execPath, ['--check', path.join(root, rel)], { encoding: 'utf8' });
    same(res.status, 0, rel + ' syntax: ' + res.stderr);
  }
});

pipe?.close();
setSharedNativePipe(null);
fs.rmSync(work, { recursive: true, force: true });
logLines.push(failures ? 'RESULT failed=' + failures : 'RESULT all-pass');
const logPath = path.join(root, '.dispatch-tmp', 'test-native-media.log');
fs.writeFileSync(logPath, logLines.join('\n') + '\n');
console.log(logLines.join('\n'));
process.exit(failures ? 1 : 0);
