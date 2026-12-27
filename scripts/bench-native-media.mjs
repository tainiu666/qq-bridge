// Offline benchmark: JS crypto vs resident qq-perf pipe on synthetic data.
// Writes results to .dispatch-tmp/bench-native-media.json. Never touches
// real state, never spawns anything beyond the native hash child.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNativePipe, executable } from '../src/native-pipe.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = path.join(root, '.dispatch-tmp');
fs.mkdirSync(work, { recursive: true });

function synthetic(size) {
  const out = Buffer.allocUnsafe(size);
  let x = 0x9e3779b9;
  for (let i = 0; i < size; i++) { x = (Math.imul(x ^ (x >>> 15), 0x85ebca6b) + i) >>> 0; out[i] = x & 255; }
  return out;
}
const sha = data => crypto.createHash('sha256').update(data).digest('hex');
const now = () => Number(process.hrtime.bigint()) / 1e6;
async function measure(fn, iterations) {
  const start = now();
  for (let i = 0; i < iterations; i++) await fn(i);
  return now() - start;
}

const results = { node: process.version, platform: process.platform, binary: executable, cases: [] };
const hasBinary = fs.existsSync(executable);
results.native = hasBinary ? 'available' : 'absent (JS-only benchmark)';
const pipes = [];
let pipe = null;
if (hasBinary) {
  pipe = createNativePipe({ timeoutMs: 10000 });
  pipes.push(pipe);
}

const sizes = [4096, 65536, 512 * 1024, 2 * 1024 * 1024];
for (const size of sizes) {
  const data = synthetic(size);
  const iterations = size <= 65536 ? 200 : 40;
  await measure(() => sha(data), 5);
  const jsStart = now();
  const js = await measure(() => sha(data), iterations);
  const jsTotal = now() - jsStart;
  const row = {
    case: 'sha256-buffer',
    bytes: size,
    iterations,
    jsMs: Number(js.toFixed(2)),
    jsMBps: Number((size * iterations / 1048576 / (js / 1000)).toFixed(1)),
  };
  if (pipe && !pipe.stopped) {
    const first = await pipe.sha256(data);
    if (first !== sha(data)) throw Error('native sha256 mismatch');
    await measure(() => pipe.sha256(data), 5);
    const native = await measure(() => pipe.sha256(data), iterations);
    row.nativeMs = Number(native.toFixed(2));
    row.nativeMBps = Number((size * iterations / 1048576 / (native / 1000)).toFixed(1));
    row.speedup = Number((js / native).toFixed(2));
  }
  results.cases.push(row);
}

const probeFile = path.join(work, 'bench-head.bin');
fs.writeFileSync(probeFile, synthetic(8 * 1024 * 1024));
try {
  if (pipe && !pipe.stopped) {
    const first = await pipe.probeHead(probeFile, 16);
    if (first.length !== 16) throw Error('native probe mismatch');
    const iterations = 500;
    const native = await measure(() => pipe.probeHead(probeFile, 16), iterations);
    results.cases.push({
      case: 'probe-head-16',
      iterations,
      nativeMs: Number(native.toFixed(2)),
      nativePerOpMs: Number((native / iterations).toFixed(4)),
    });
  } else {
    results.cases.push({ case: 'probe-head-16', skipped: 'native binary absent' });
  }
} finally {
  fs.rmSync(probeFile, { force: true });
}

for (const item of pipes) item.close();
const out = path.join(work, 'bench-native-media.json');
fs.writeFileSync(out, JSON.stringify(results, null, 2) + '\n');
console.log(JSON.stringify(results, null, 2));
