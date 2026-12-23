import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { offlinePython } from './offline-python.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const python = offlinePython();
const result = spawnSync(
  python,
  ['-B', join('tools', 'test_fidelity_reuse.py')],
  {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  },
);

process.exit(result.status ?? 1);
