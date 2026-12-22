import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { offlinePython } from './offline-python.mjs';

const python = offlinePython();
for (const file of ['tools/test_qa_sheet_slots.py', 'tools/test_draw_jobs_index.py', 'tools/test_draw_wait.py', 'tools/test_score_concurrency.py', 'tools/test_sing_rms.py', 'tools/test_palette_cache.py', 'tools/test_wardrobe_thumb.py']) {
  const result = spawnSync(python, ['-B', file], {
    windowsHide: true, timeout: 30000, encoding: 'utf8',
    env: { ...process.env, PYTHONUTF8: '1', QQ_BRIDGE_TEST_LIVE: '0' }
  });
  assert.equal(result.status, 0, String(result.error || result.stderr || result.stdout));
  console.log(result.stdout.trim());
}
