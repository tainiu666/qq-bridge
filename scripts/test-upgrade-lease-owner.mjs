import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { offlinePython } from './offline-python.mjs';
import { writeGpuLease, readGpuLease, releaseDrawLease, renewGpuLease } from '../src/gpu-lease.js';

const dir = mkdtempSync(join(tmpdir(), 'lease-owner-'));
const file = join(dir, 'fixture.json');
function python(code) {
  execFileSync(offlinePython(), ['-B', '-c', "import sys;sys.path.insert(0,'tools');import gpu_lease as g;f=sys.argv[1];" + code, file],
    { windowsHide: true, timeout: 15000 });
}
try {
  writeGpuLease('draw', 'a', { file });
  python("assert g.release_draw_lease('done',file=f,expected_note='a');assert g.claim_draw_lease(note='b',wait_ms=0,file=f)");
  assert.equal(releaseDrawLease('done', { file, expectedNote: 'a' }), false);
  assert.equal(renewGpuLease('draw', 'a', { file, expectedNote: 'a' }), false);
  assert.equal(readGpuLease(file).note, 'b');
  assert.ok(releaseDrawLease('done', { file, expectedNote: 'b' }));
  writeGpuLease('draw', 'c', { file });
  python("assert not g.release_draw_lease('done',file=f,expected_note='b');assert not g.renew_lease('draw','b',file=f,expected_note='b')");
  assert.equal(readGpuLease(file).note, 'c');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
