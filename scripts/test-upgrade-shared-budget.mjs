import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fork } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createBudget, runBounded } from '../src/resource-budget.js';

if (process.argv[2] === '--hold') {
  const slot = createBudget(1, 'fixture', process.argv[3]).tryAcquire();
  assert.ok(slot);
  process.on('message', () => slot());
  process.send('held');
} else {
  const root = mkdtempSync(join(tmpdir(), 'shared-budget-'));
  const child = fork(new URL(import.meta.url), ['--hold', root], { windowsHide: true, execArgv: [] });
  const exit = once(child, 'exit');
  try {
    await once(child, 'message', { signal: AbortSignal.timeout(10000) });
    const pool = createBudget(1, 'fixture', root);
    assert.equal(pool.tryAcquire(), null);
    const ctrl = new AbortController();
    const aborted = runBounded(pool, () => assert.fail(), { signal: ctrl.signal });
    ctrl.abort();
    await assert.rejects(aborted, { name: 'AbortError' });
    const waiting = runBounded(pool, () => 42, { signal: AbortSignal.timeout(5000) });
    await assert.rejects(runBounded(pool, () => 0, { pending: 1 }), { code: 'QUEUE_FULL' });
    child.kill();
    await exit;
    assert.equal(await waiting, 42);
    const stats = pool.pressure();
    assert.equal(stats.cancelled, 1);
    assert.equal(stats.rejected, 1);
    assert.equal(stats.pending, 0);
    assert.ok(stats.maxWaitMs > 0);
    const release = pool.tryAcquire();
    release();
    release();
    assert.equal(pool.snapshot().active, 0);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
    rmSync(root, { recursive: true, force: true });
  }
}
