import assert from 'node:assert/strict';
import { normalizeRestartWakesV2, clampMaxDeliveredSeqV2 } from '../src/group-state.js';

let pass = 0;
function eq(a, b, name) { assert.deepEqual(a, b, name); pass++; }

const raw = [
  { reason: 'atMention', seq: 7, owner: true, due: 1700000000000, extra: 'drop' },
  { reason: 'probability', seq: 8, owner: false, due: 1700000000001 },
  { reason: 'atMention@7', seq: 9, owner: true, due: 1700000000002 },
  { reason: 'unknown', seq: 10, owner: true, due: 1700000000003 },
  { reason: 'private', seq: 0, owner: true, due: 1700000000004 },
  { reason: 'private', seq: 1.5, owner: true, due: 1700000000005 },
  { reason: 'private', seq: 2, owner: 1, due: 1700000000006 },
  { reason: 'private', seq: 3, owner: true, due: '1700000000007' },
  { reason: 'private', seq: 4, owner: true, due: -1 },
  null,
  [],
];
eq(normalizeRestartWakesV2(raw), [
  { reason: 'atMention', seq: 7, owner: true, due: 1700000000000 },
  { reason: 'probability', seq: 8, owner: false, due: 1700000000001 },
], '只还原白名单字段并过滤非法 reason/seq/owner/due');
eq(normalizeRestartWakesV2(null), [], '非数组 restartWakes 回落空数组');

eq(clampMaxDeliveredSeqV2(20, 12), 12, 'maxDeliveredSeq 超过 lastUnreadSeq 时夹取到 lastUnreadSeq');
eq(clampMaxDeliveredSeqV2(5, 12), 5, 'maxDeliveredSeq 小于 lastUnreadSeq 时保留原值');
eq(clampMaxDeliveredSeqV2(5, 0), 0, 'lastUnreadSeq 为 0 时夹取到 0');
eq(clampMaxDeliveredSeqV2(-1, 12), 0, '非法负数回落 0');
eq(clampMaxDeliveredSeqV2('5', 12), 0, '非安全整数回落 0');

console.log('\n全部通过：' + pass + ' 项');
