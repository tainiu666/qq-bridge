import { execFile } from 'node:child_process';

const MAX_PROCESS_OUTPUT_BYTES = 256 * 1024;

import { runBounded, transcodeBudget } from './resource-budget.js';

export function runMediaProcess(command, args, options = {}) {
  return runBounded(transcodeBudget, () => executeMedia(command, args, options), { signal: options.signal })
    .catch(error => ({ status: -1, stdout: '', stderr: String(error?.message ?? error), error }));
}

function executeMedia(command, args, {
  timeoutMs = 30_000,
  maxBuffer = MAX_PROCESS_OUTPUT_BYTES,
  execFileImpl = execFile
} = {}) {
  return new Promise(resolve => {
    try {
      execFileImpl(command, args, {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer,
        windowsHide: true
      }, (error, stdout, stderr) => {
        resolve({
          status: error ? (Number.isInteger(error.code) && error.code !== 0 ? error.code : -1) : 0,
          stdout: String(stdout ?? error?.stdout ?? ''),
          stderr: String(stderr ?? error?.stderr ?? ''),
          ...(error ? { error } : {})
        });
      });
    } catch (error) {
      resolve({ status: -1, stdout: '', stderr: String(error?.message ?? error), error });
    }
  });
}
