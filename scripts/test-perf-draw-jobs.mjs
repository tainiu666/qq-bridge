import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { offlinePython } from './offline-python.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const python = offlinePython();
const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
let failed = 0;

function run(label, script, extra = []) {
  const res = spawnSync(python, ['-B', script, ...extra], {
    cwd: root, encoding: 'utf8', env, windowsHide: true, timeout: 180000,
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.status !== 0) {
    failed++;
    const why = res.error ? res.error.message : `status ${res.status}`;
    console.error(`[FAIL] ${label} (${why})`);
  } else {
    console.log(`[PASS] ${label}`);
  }
  return res;
}

run('test_draw_jobs_index.py', 'tools/test_draw_jobs_index.py');
run('test_draw_reconcile_perf.py', 'tools/test_draw_reconcile_perf.py');
if (failed) {
  console.error(`test-perf-draw-jobs failed: ${failed}`);
  process.exit(1);
}
console.log('test-perf-draw-jobs ok');
