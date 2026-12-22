import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

export function offlinePython() {
  // A Windows Store alias can exist on PATH yet exit 9009. Probe before running the assertions.
  const python = process.env.PYTHON || [
    'python', 'python3',
    join(homedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'),
  ].find(exe => spawnSync(exe, ['-B', '-c', 'import ast; assert hasattr(ast, "unparse")'],
    { windowsHide: true, timeout: 5000 }).status === 0);
  if (!python) throw new Error('Set PYTHON to a working Python 3.9+ executable');
  return python;
}
