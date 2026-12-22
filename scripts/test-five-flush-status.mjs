import assert from 'node:assert/strict';
import test from 'node:test';
import { createAsyncConfigWriter } from '../src/config-store.js';

function gate() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }

test('同文件合并/在途诊断/flush 等待', async () => {
  const calls = []; const g = gate();
  const w = createAsyncConfigWriter({ writeText: async (f, t) => { calls.push(t); if (calls.length === 1) await g.promise; } });
  const p1 = w.writeText('/tmp/a', 'A'), p2 = w.writeText('/tmp/a', 'B'), p3 = w.writeText('/tmp/a', 'C');
  let s = w.diagnostics();
  assert.deepEqual([calls.join(','), s.runningFiles, s.pendingFiles, s.activeFiles, s.coalesced], ['A', 1, 1, 1, 1]);
  const flushing = w.flush();
  await Promise.resolve();
  assert.equal(w.diagnostics().drainWaiters, 1);
  g.resolve();
  const sum = await flushing;
  assert.deepEqual(calls, ['A', 'C']);
  assert.deepEqual([sum.ok, sum.activeFiles, sum.unconfirmedFiles, w.diagnostics().succeeded], [true, 0, 0, 2]);
  await Promise.all([p1, p2, p3]);
});

test('失败不误报成功，重试成功后方可 ok', async () => {
  let fail = true;
  const err = Object.assign(new Error('disk down'), { code: 'EIO' });
  const w = createAsyncConfigWriter({ writeText: async () => { if (fail) throw err; } });
  await assert.rejects(w.writeText('/tmp/s', '1'), /disk down/);
  let s = w.diagnostics(), sum = await w.flush();
  assert.ok(s.lastFailureAt > 0);
  assert.deepEqual([s.failed, s.unconfirmedFiles, s.lastFailureCode, sum.ok, sum.unconfirmedFiles, sum.failed], [1, 1, 'EIO', false, 1, 0]);
  fail = false;
  await w.writeText('/tmp/s', '2');
  s = w.diagnostics(); sum = await w.flush();
  assert.deepEqual([s.unconfirmedFiles, sum.ok, sum.unconfirmedFiles], [0, true, 0]);
});
