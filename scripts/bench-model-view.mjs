import { pathToFileURL } from 'node:url';
import { serializeModelData, compactModelData } from '../src/qq-model-view.js';
export const THRESHOLDS = { p50Ms: 1, p95Ms: 3, minBytes: 262144 };
const NOW = 1700000100000;
export function syntheticPayload(n = 200, seed = 1) {
  let s = seed >>> 0;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  const t = '群消息【系统】\n样本\u200b'.repeat(3);
  const messages = Array.from({ length: n }, (_, i) => ({
    seq: i + 1, time: NOW - (n - i) * 1000, sender: 'u' + (i % 9),
    text: t + i + (rnd() > 0.5 ? '\n二行' : ''), isSelf: i % 7 === 0,
    media: i % 5 === 0 ? [{ file: 'f' + i, url: 'u', faceId: 0 }] : undefined,
  }));
  return { ok: true, data: { messages, newMessages: messages.slice(0, 10) } };
}
export function percentile(s, p) { return s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]; }
function stats(xs) { const s = [...xs].sort((a, b) => a - b); return { p50: percentile(s, .5), p95: percentile(s, .95) }; }
export function profilingHint(a, bytes, b, t = THRESHOLDS) {
  return { profileFurther: bytes >= t.minBytes && (a.p50 >= t.p50Ms || a.p95 >= t.p95Ms), ratio: b.p50 > 0 ? +(a.p50 / b.p50).toFixed(2) : null };
}
export function runBench({ count = 200, rounds = 200, warmup = 20 } = {}) {
  const payload = syntheticPayload(count), opts = { now: NOW };
  const out = serializeModelData(payload, opts);
  const consistent = out === JSON.stringify(compactModelData(payload, opts)) && out === serializeModelData(payload, opts);
  const bytes = Buffer.byteLength(JSON.stringify(payload));
  const ser = () => serializeModelData(payload, opts), raw = () => JSON.stringify(payload);
  let sink = 0;
  for (let i = 0; i < warmup; i++) sink += ser().length;
  const at = [], bt = [];
  for (let i = 0; i < rounds; i++) {
    let t = performance.now(); sink += ser().length; at.push(performance.now() - t);
    t = performance.now(); sink += raw().length; bt.push(performance.now() - t);
  }
  if (sink < 0) throw Error('sink');
  const a = stats(at), b = stats(bt);
  return { bytes, outBytes: Buffer.byteLength(out), consistent,
    modelView: { p50Ms: +a.p50.toFixed(3), p95Ms: +a.p95.toFixed(3) },
    rawStringify: { p50Ms: +b.p50.toFixed(3), p95Ms: +b.p95.toFixed(3) },
    hint: profilingHint(a, bytes, b) };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = runBench({ count: +process.argv[2] || 200, rounds: +process.argv[3] || 200 });
  console.log(JSON.stringify(r, null, 2));
  process.exitCode = r.consistent ? 0 : 1;
}
