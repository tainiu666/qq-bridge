// Offline equivalence against the original strict-equality scan.
import assert from 'node:assert/strict';

process.env.QQB_CHAT_CORE = 'js';
const { historyBatch } = await import('../src/chat-core.js');
const { indexedHistoryBatch } = await import('../src/history-batch-index.js');

let checks = 0;
function same(rows, queries, label) {
  const expected = queries.map(seq => 1 + rows.findIndex(m => m && m.seq === seq));
  assert.deepEqual(historyBatch(rows, queries), expected, label);
  const actual = indexedHistoryBatch(rows, queries);
  assert.deepEqual(actual, expected, label);
  checks++;
}

// 1. Basic hit / miss, first-hit on duplicate rows, duplicate queries.
const rows = [
  { seq: 5 }, { seq: 7 }, { seq: 5 }, { seq: 9 },
  null, undefined, 0, '', false,
  { seq: 0 }, { seq: -1 }, { seq: '7' }, { seq: 7.5 },
  {}, { seq: null }, { seq: undefined }, { seq: NaN },
];
same(rows, [5, 7, 9], 'tiny: basic');
same(rows, [5, 5, 7, 5, 9, 9], 'large: duplicates');
same(rows, [4, 5, 7, 9, 10, 0, -1, 7.5], 'large: misses and non-integers');
same(rows, [0, -1, '7', 7.5], 'tiny: invalid numeric values');

// 2. Invalid / odd query values (no validation in the baseline).
same(rows, [null, undefined, NaN, '7', true, false, {}, [], 0n], 'large: invalid queries');
same([{ seq: null }, { seq: undefined }], [null, undefined, NaN], 'tiny: null/undefined keys');
same([{ seq: null }, { seq: undefined }], [null, undefined, NaN, 'x', 0], 'large: null/undefined keys');
same([{ seq: NaN }, { seq: NaN }], [NaN, NaN, NaN, NaN, NaN], 'large: NaN rows and queries');

// 3. -0 / 0 equivalence and object identity keys.
same([{ seq: -0 }, { seq: 0 }], [0, -0, 0, -0, 1], 'large: signed zero');
const keyA = { id: 'a' }, keyB = { id: 'b' };
same([{ seq: keyA }, { seq: keyB }, { seq: keyA }], [keyA, keyB, { id: 'a' }, keyA, null], 'large: object keys');

// 4. Empty inputs and rows without seq.
same([], [1, 2, 3, 4, 5], 'large: empty rows');
same([{}, {}], [undefined, undefined, undefined, undefined, undefined], 'large: implicit undefined seq');
same([], [], 'empty queries');
same(rows, [], 'tiny: empty queries');

// 5. Inputs are not mutated.
const frozenRows = JSON.parse(JSON.stringify(rows.slice(0, 4)));
const frozenQueries = [5, 7, 5, 7, 9];
const snapshot = JSON.stringify([frozenRows, frozenQueries]);
indexedHistoryBatch(frozenRows, frozenQueries);
assert.equal(JSON.stringify([frozenRows, frozenQueries]), snapshot, 'inputs mutated');
checks++;

// 6. Deterministic fuzz over both paths (<=4 queries = scan, >4 = Map).
let seed = 0x12345678;
const rand = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
const pool = [0, 1, 2, 3, 4, 5, -1, '1', '2', null, undefined, NaN, 1.5, true, false];
for (let round = 0; round < 400; round++) {
  const rowCount = rand(12);
  const fuzzRows = [];
  for (let i = 0; i < rowCount; i++) {
    const kind = rand(6);
    if (kind === 0) fuzzRows.push(null);
    else if (kind === 1) fuzzRows.push({});
    else fuzzRows.push({ seq: pool[rand(pool.length)] });
  }
  const queryCount = 1 + rand(9);
  const fuzzQueries = [];
  for (let i = 0; i < queryCount; i++) fuzzQueries.push(pool[rand(pool.length)]);
  same(fuzzRows, fuzzQueries, 'fuzz round ' + round);
}

// 7. Both paths agree on a realistic history shape.
const realistic = Array.from({ length: 200 }, (_, i) => ({ seq: 1000 + i * 3, sender: 'u' + (i % 7) }));
const realisticQueries = [1000, 1003, 1003, 1597, 999, 1600, 1006, 1006, 1000];
same(realistic, realisticQueries, 'realistic rows');

console.log('ok: ' + checks + ' equivalence checks passed');
