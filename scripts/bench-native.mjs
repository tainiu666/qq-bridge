// Synthetic only. Include both pipe transfers and UTF-8 encoding/decoding.
import assert from 'node:assert/strict';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { htmlToText } from '../src/web-read.js';
import { createNativeProbe } from './perf-native.mjs';

import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import { once } from 'node:events';

if (!isMainThread) {
  parentPort.on('message', html => parentPort.postMessage(htmlToText(html)));
} else {
  await benchmark();
}

async function benchmark() {
  const worker = new Worker(new URL(import.meta.url));
  async function convert(html) {
    worker.postMessage(html);
    const [result] = await once(worker, 'message');
    return result;
  }
  const started = performance.now();
  const probe = createNativeProbe();
  const rate = times => Math.round(times.length * 1000 / times.reduce((a, b) => a + b));
  const p95 = times => +times.sort((a, b) => a - b)[94].toFixed(3);
  try {
    assert.equal(await probe.convert('ready'), 'ready');
    console.log(JSON.stringify({ firstReplyMs: +(performance.now() - started).toFixed(3) }));
    for (const count of [4000, 40000]) {
      const html = '<p>testing sample abc</p>'.repeat(count);
      const expected = htmlToText(html);
      for (let round = 1; round <= 3; round++) {
        const js = [], rust = [], thread = [];
        for (let i = -5; i < 100; i++) {
          for (let n = 0; n < 3; n++) {
            const mode = (i + n + 6) % 3;
            const start = performance.now();
            const result = mode === 2 ? await probe.convert(html) : mode ? await convert(html) : htmlToText(html);
            if (i >= 0) [js, thread, rust][mode].push(performance.now() - start);
            assert.ok(result === expected);
          }
          await yieldLoop();
        }
        console.log(JSON.stringify({ bytes: html.length, round, samples: js.length,
          conversionsPerSecond: { worker: rate(thread), js: rate(js), rust: rate(rust) },
          workerP95Ms: p95(thread), jsP95Ms: p95(js), rustP95Ms: p95(rust) }));
      }
    }
  } finally { probe.close(); await worker.terminate(); }
}
