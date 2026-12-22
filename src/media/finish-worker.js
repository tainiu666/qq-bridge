// Run the entire synchronous finalizer, including ambiguous part probes, off the bridge loop.
import { parentPort, workerData } from 'node:worker_threads';
import { finalizeDownload, hasAudioStream } from '../ytdlp-merge.js';

if (parentPort && workerData?.kind === 'qq-video-finish') {
  const { dir, base, options, probe } = workerData;
  const messages = [];
  const value = probe ? hasAudioStream(dir, options)
    : finalizeDownload(dir, base, { ...options, log: line => messages.push(line) });
  parentPort.postMessage({ value, messages });
}
