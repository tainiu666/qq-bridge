import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePython, speakerSimilarityEres, getWorkerStats, resetWorkerStats, stopVoiceWorker } from '../src/voice-worker.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
import os from 'node:os';
import { offlinePython } from './offline-python.mjs';
const py = offlinePython();

test('Python路径、冷暖与超时回退统计', async () => {
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-stats-'));
  fs.mkdirSync(path.join(TMP, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'scripts', 'voice-sim2.py'),
    "import json,os,time\n" +
    "time.sleep(float(os.environ.get('STUB_FB_SLEEP','0')))\n" +
    "print(json.dumps([{'file':'g.wav','sim':0.9}]))\n");
  fs.writeFileSync(path.join(TMP, 'stub.py'),
    "import os,time\n" +
    "def load(op): time.sleep(float(os.environ.get('STUB_SLEEP','0'))); return op\n" +
    "def run(op,m,p): return [{'file':g,'sim':0.9} for g in p['gens']]\n");
  const fake = path.join(TMP, 'py file.exe');
  fs.writeFileSync(fake, 'x');
  const old = { ...process.env };
  Object.assign(process.env, { VOICE_WORKER_BACKEND: path.join(TMP, 'stub.py') });
  try {
    assert.equal(resolvePython('"' + fake + '"'), fake);
    const opts = { root: TMP, pythonPath: py };
    assert.equal((await speakerSimilarityEres('ref.wav', ['g.wav'], opts)).ok, true);
    assert.equal((await speakerSimilarityEres('ref.wav', ['g.wav'], opts)).ok, true);
    let s = getWorkerStats();
    assert.equal(s.cold.eres, 1); assert.equal(s.warm.eres, 1);
    const oldLimit = process.env.VOICE_WORKER_MAX_QUEUE;
    process.env.VOICE_WORKER_MAX_QUEUE = '1';
    try {
      const [first, over] = await Promise.all([1, 2].map(() => speakerSimilarityEres('ref.wav', ['g.wav'], opts)));
      assert.ok(first.ok);
      assert.equal(over.code, 'WORKER_QUEUE_FULL');
      assert.equal(getWorkerStats().rejected, 1);
    } finally {
      if (oldLimit === undefined) delete process.env.VOICE_WORKER_MAX_QUEUE;
      else process.env.VOICE_WORKER_MAX_QUEUE = oldLimit;
    }
    await stopVoiceWorker(); resetWorkerStats();
    process.env.VOICE_WORKER_MIN_SPAWN_MS = '30000';
    const stale = [1, 2].map(() => speakerSimilarityEres('ref.wav', ['g.wav'], opts));
    await new Promise(resolve => setImmediate(resolve));
    await stopVoiceWorker();
    for (const result of await Promise.all(stale)) assert.equal(result.code, 'VOICE_WORKER_STOPPED');
    assert.equal(getWorkerStats().spawns, 0);
    assert.equal(getWorkerStats().fallbacks.eres, 0);
    process.env.VOICE_WORKER_MIN_SPAWN_MS = '0';
    process.env.STUB_SLEEP = '4';
    assert.equal((await speakerSimilarityEres('ref.wav', ['g.wav'], { ...opts, timeoutMs: 800 })).ok, true);
    s = getWorkerStats();
    assert.equal(s.timeouts.eres, 1); assert.equal(s.fallbacks.eres, 1);
    assert.equal(s.lastFallback.timeout, true); assert.equal(s.lastFallback.ok, true);
    await stopVoiceWorker(); resetWorkerStats();
    process.env.STUB_FB_SLEEP = '4';
    assert.equal((await speakerSimilarityEres('ref.wav', ['g.wav'], { ...opts, timeoutMs: 800 })).ok, false);
    s = getWorkerStats();
    assert.equal(s.fallbackTimeouts.eres, 1); assert.equal(s.lastFallback.ok, false);
  } finally {
    await stopVoiceWorker();
    for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k];
    Object.assign(process.env, old);
    fs.rmSync(TMP, { recursive: true, force: true });
  }
});
