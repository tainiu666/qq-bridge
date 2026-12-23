//! Standalone message-history lookup kernel.
//!
//! `run(input)` accepts:
//!   * `[0|1, needle, id...]`  -> `[first|last position of needle]` (1-based, 0 = missing)
//!   * `[2, queryCount, query..., id...]` -> one position per query (first hit wins)
//!
//! All values must be <= 2^53-1; id 0 means "missing"; input is capped at 262144 u64.

use std::collections::HashMap;

const MAX_VALUE: u64 = 9_007_199_254_740_991; // 2^53 - 1
const MAX_LEN: usize = 262_144;

/// Message-history search entry point. Returns `None` on malformed input.
pub fn run(input: &[u64]) -> Option<Vec<u64>> {
    if input.is_empty() || input.len() > MAX_LEN {
        return None;
    }
    if input.iter().any(|&v| v > MAX_VALUE) {
        return None;
    }
    match input[0] {
        0 | 1 => {
            if input.len() < 2 {
                return None;
            }
            let needle = input[1];
            if needle == 0 {
                return None;
            }
            let ids = &input[2..];
            let pos = if input[0] == 0 {
                ids.iter().position(|&id| id == needle)
            } else {
                ids.iter().rposition(|&id| id == needle)
            };
            Some(vec![pos.map_or(0, |i| i as u64 + 1)])
        }
        2 => {
            if input.len() < 2 {
                return None;
            }
            let count = usize::try_from(input[1]).ok()?;
            let lines_start = count.checked_add(2)?;
            if lines_start > input.len() {
                return None;
            }
            let queries = &input[2..lines_start];
            let ids = &input[lines_start..];
            // For the bounded snapshot page a short scan avoids building a map.
            if queries.len().saturating_mul(ids.len()) <= 8192 {
                return Some(
                    queries
                        .iter()
                        .map(|q| {
                            if *q == 0 {
                                return 0;
                            }
                            ids.iter()
                                .position(|id| id == q)
                                .map_or(0, |i| i as u64 + 1)
                        })
                        .collect(),
                );
            }
            let mut first: HashMap<u64, u64> = HashMap::new();
            for (i, &id) in ids.iter().enumerate() {
                if id != 0 {
                    first.entry(id).or_insert(i as u64 + 1);
                }
            }
            let out: Vec<u64> = queries
                .iter()
                .map(|q| *first.get(q).unwrap_or(&0))
                .collect();
            Some(out)
        }
        // Cursor reads keep original buffer order, even across a catch-up boundary.
        3 | 4 => {
            let limit = usize::try_from(*input.get(1)?).ok()?;
            if limit > 100 || input.len() < 3 {
                return None;
            }
            let rows = &input[3..];
            if input[0] == 3 {
                let after = input[2];
                Some(
                    rows.iter()
                        .enumerate()
                        .filter(|(_, seq)| **seq > after)
                        .take(limit)
                        .map(|(i, _)| i as u64)
                        .collect(),
                )
            } else {
                let mut mine: Vec<u64> = rows
                    .iter()
                    .enumerate()
                    .rev()
                    .filter(|(_, flag)| **flag == 1)
                    .take(limit)
                    .map(|(i, _)| i as u64)
                    .collect();
                mine.reverse();
                Some(mine)
            }
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn direction_zero_and_one_with_duplicates() {
        // first hit for 0, last hit for 1; id 0 is skipped; missing needle gives [0].
        assert_eq!(run(&[0, 7, 0, 9, 7, 7, 3]), Some(vec![3]));
        assert_eq!(run(&[1, 7, 0, 9, 7, 7, 3]), Some(vec![4]));
        assert_eq!(run(&[0, 5, 0, 0]), Some(vec![0]));
        assert_eq!(run(&[1, 5]), Some(vec![0])); // no lines: valid empty history
    }

    #[test]
    fn rejects_malformed_input() {
        assert_eq!(run(&[]), None);
        assert_eq!(run(&[0]), None);
        assert_eq!(run(&[0, 0, 1, 2]), None); // needle must be positive
        assert_eq!(run(&[5, 1, 1]), None); // unknown direction
        assert_eq!(run(&[0, MAX_VALUE + 1, 1]), None); // exceeds 2^53-1
        assert_eq!(run(&[2, 3, 1, 2]), None); // queryCount longer than input
        let mut big = vec![0, 1];
        big.resize(MAX_LEN + 1, 1);
        assert_eq!(run(&big), None); // input larger than 262144 u64
    }

    #[test]
    fn batch_first_occurrence_wins_and_orders_queries() {
        // queries 9,7,0,4 ; lines: 7,0,9,7,4
        let input = [2, 4, 9, 7, 0, 4, 7, 0, 9, 7, 4];
        assert_eq!(run(&input), Some(vec![3, 1, 0, 5]));
    }

    #[test]
    fn pages_preserve_order() {
        assert_eq!(run(&[3, 2, 7, 2, 7, 8, 0, 10, 11]), Some(vec![2, 4]));
        assert_eq!(run(&[4, 2, 0, 1, 0, 1, 1, 0]), Some(vec![2, 3]));
        assert_eq!(run(&[3, 101, 0]), None);
    }

    #[test]
    fn batch_edge_cases() {
        assert_eq!(run(&[2, 0]), Some(vec![])); // zero queries, zero lines
        assert_eq!(run(&[2, 0, 5, 6]), Some(vec![])); // zero queries, ids treated as lines
        assert_eq!(run(&[2, 2, 1, 2]), Some(vec![0, 0])); // queries but no ids
        assert_eq!(run(&[2, 2, 1, 1, 1]), Some(vec![1, 1])); // duplicate query same answer
        assert_eq!(run(&[0, 1, 2, 1]), Some(vec![2]));
    }
}
