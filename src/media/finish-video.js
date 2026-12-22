import { Worker } from 'node:worker_threads';
import { transcodeBudget, runBounded } from '../resource-budget.js';
import { finalizeDownload, hasAudioStream } from '../ytdlp-merge.js';

function finish(dir, base, { run, log, ...options }, probe) {
  // Injected runners used by offline fixtures are functions and cannot be cloned.
  if (run) return probe ? hasAudioStream(dir, { ...options, run })
    : finalizeDownload(dir, base, { ...options, run, log });
  return runBounded(transcodeBudget, () => new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./finish-worker.js', import.meta.url), {
      workerData: { kind: 'qq-video-finish', dir, base, options, probe }, execArgv: []
    });
    let response, failure;
    worker.once('message', result => { response = result; });
    worker.once('error', error => { failure = error; });
    worker.once('exit', code => {
      if (failure || code || !response) {
        reject(failure ?? Error('video finalizer stopped (' + code + ')'));
        return;
      }
      resolve(response);
    });
  })).then(({ messages, value }) => {
    for (const line of messages) log?.(line);
    return value;
  });
}

export async function finalizeDownloadAsync(dir, base, options = {}) {
  return finish(dir, base, options, false);
}

export async function probeAudioAsync(file, options = {}) {
  return finish(file, '', options, true);
}
