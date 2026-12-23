// Synthetic inputs only. Compare the default route with explicit js and native.
import { chatThread } from '../src/chat-threads.js';
import { readThroughSeqV2, findV2MessageBySeq } from '../src/group-history.js';
import { evaluateWakeTrigger } from '../src/group-wake.js';
import { historyBatch, chatCoreStatus } from '../src/chat-core.js';

const rows = Array.from({length:200}, (_, i) => ({
  seq:i+1, userId:String(i), plain:'聊天问题', replyToSeq:i
}));
const state = {unread:rows, modelSeenSeqs:new Set(rows.slice(0,120).map(m => m.seq)), lastUnreadSeq:200};
const terms = Array.from({length:20}, (_, i) => i*10+1);
const tail = rows.slice(-50).map(m => m.seq);
const plain = rows.map(m => ({ ...m, replyToSeq: 0 }));
const sparse = rows.map(m => m.seq % 10 ? plain[m.seq-1] : m);
const input = {triggers:{keywords:['ds','r1','图片','喵','英文','小鱼']}, plainText:'随便一段聊天正文小鱼'};
const us = {};
for (const [name, iterations, run] of [
  ['chain', 30, () => chatThread(rows,200)],
  ['sparse', 100, () => chatThread(sparse,200)],
  ['plain', 100, () => chatThread(plain,200)],
  ['read', 1500, () => readThroughSeqV2(state)],
  ['find', 5000, () => findV2MessageBySeq(state,184)],
  ['batch', 1500, () => historyBatch(rows,terms)],
  ['tailBatch', 500, () => historyBatch(rows,tail)],
  ['keyword', 5000, () => evaluateWakeTrigger(input)]
]) {
  for (let i=0; i<Math.min(iterations,500); i++) run();
  const times = [];
  for (let round=0; round<3; round++) {
    const start = performance.now();
    for (let i=0; i<iterations; i++) run();
    times.push((performance.now()-start)*1000/iterations);
  }
  us[name] = +times.sort((a,b) => a-b)[1].toFixed(2);
}
const {mode, reason, operations} = chatCoreStatus();
console.log({ mode, reason, medianMicroseconds:us, operations });
if (process.env.QQB_CHAT_CORE === 'native' && mode !== 'native') process.exitCode = 1;
