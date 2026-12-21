import { parentPort, workerData } from 'node:worker_threads';
import { createEmotionReplay } from '../emotion-replay.js';

const { rows, store, key, id, cfg, scoresOnly }=workerData;
const replay=createEmotionReplay();
replay.restore(rows);
const plan=replay.previewUndo(store,key,id,cfg,scoresOnly);
if (!plan) parentPort.postMessage(null);
else {
  plan.apply();
  parentPort.postMessage({store,rows:replay.snapshot(),changes:plan.changes});
}
