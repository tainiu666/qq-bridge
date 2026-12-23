import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { offlinePython } from './offline-python.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const python = offlinePython();
const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
const result = spawnSync(python, ['-B', join(root, 'tools', 'test_qa_worker_reuse.py')], { cwd: root, env, windowsHide: true, stdio: 'inherit' });
if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
