import {parentPort,workerData} from 'node:worker_threads';
import {encodeJournal} from './journal.js';
parentPort.postMessage(encodeJournal(workerData,Date.now()));
