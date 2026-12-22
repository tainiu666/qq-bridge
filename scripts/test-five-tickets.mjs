import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { withDispatchAdmission } from '../src/dsh-dispatch.mjs';

test('共享票据计数参与退避并清理过期票据', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-adm-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'tickets');
  fs.mkdirSync(dir);
  const live = path.join(dir, `${process.ppid}-${Date.now()}-live.ticket`);
  const old = path.join(dir, `${process.ppid}-${Date.now() - 60000}-old.ticket`);
  fs.writeFileSync(live, ''); fs.writeFileSync(old, '');
  let seen;
  const slept = [];
  assert.equal(await withDispatchAdmission(root, async (_, c) => {
    seen = c.inFlight; c.probeMs = 3000; return 'ok';
  }, { ticketDir: dir, ticketTtlMs: 30000, sleep: async ms => slept.push(ms) }), 'ok');
  assert.equal(seen, 2);
  assert.equal(fs.existsSync(old), false);
  assert.deepEqual(slept, [2250]);
  assert.deepEqual(fs.readdirSync(dir), [path.basename(live)]);
});
