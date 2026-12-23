// Standalone pure-JS batch lookup for group history rows.
// Equivalent to the original JS baseline:
//   queries.map(seq => 1 + rows.findIndex(m => m && m.seq === seq))
// i.e. return first matching index + 1, or 0 when nothing matches.
//
// - Tiny query sets scan rows directly (no Map allocation).
// - Larger query sets build one Map of first-hit positions, then answer in O(1).
// - Strict-equality semantics are preserved for duplicates, falsy rows, NaN and
//   non-number values (Map keys use SameValueZero, so NaN keys are skipped and
//   NaN queries therefore always miss, exactly like `===`).

const TINY_QUERY_LIMIT = 4;

export function indexedHistoryBatch(rows, queries) {
  if (queries.length <= TINY_QUERY_LIMIT) {
    return queries.map(seq => 1 + rows.findIndex(m => m && m.seq === seq));
  }
  const firstHit = new Map();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const seq = row.seq;
    if (seq !== seq) continue; // NaN never equals anything under `===`
    if (!firstHit.has(seq)) firstHit.set(seq, i + 1);
  }
  return queries.map(seq => firstHit.get(seq) ?? 0);
}
