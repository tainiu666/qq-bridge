// 上下文引用链闭包：仅沿实际存在的节点做双向可达，线性遍历，非递归。
use std::collections::{HashMap, HashSet};

const MAX_LEN: usize = 262_144;
const MAX_VAL: u64 = 9_007_199_254_740_991; // 2^53 - 1

pub fn run(input: &[u64]) -> Option<Vec<u64>> {
    if input.is_empty() || input.len() > MAX_LEN {
        return None;
    }
    if input.iter().any(|&v| v > MAX_VAL) {
        return None;
    }
    let seed_count = usize::try_from(input[0]).ok()?;
    let rest = input.len() - 1;
    if seed_count > rest || (rest - seed_count) % 4 != 0 {
        return None;
    }
    let seeds = &input[1..1 + seed_count];
    let rows = &input[1 + seed_count..];
    let mut adj: HashMap<u64, Vec<u64>> = HashMap::new();
    for row in rows.chunks_exact(4) {
        let seq = row[0];
        if seq == 0 || adj.contains_key(&seq) {
            return None;
        }
        adj.insert(seq, Vec::new());
    }
    for row in rows.chunks_exact(4) {
        let seq = row[0];
        for &target in &row[1..4] {
            if target != 0 && target != seq && adj.contains_key(&target) {
                adj.get_mut(&seq).unwrap().push(target);
                adj.get_mut(&target).unwrap().push(seq);
            }
        }
    }
    let mut visited: HashSet<u64> = HashSet::new();
    let mut stack: Vec<u64> = Vec::new();
    for &s in seeds {
        if adj.contains_key(&s) && visited.insert(s) {
            stack.push(s);
        }
    }
    while let Some(node) = stack.pop() {
        if let Some(neighbors) = adj.get(&node) {
            for &n in neighbors {
                if visited.insert(n) {
                    stack.push(n);
                }
            }
        }
    }
    let mut out: Vec<u64> = visited.into_iter().collect();
    out.sort_unstable();
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::{run, MAX_LEN};

    #[test]
    fn rejects_invalid_lengths_and_values() {
        assert_eq!(run(&[]), None);
        assert_eq!(run(&[0]), Some(vec![]));
        assert_eq!(run(&[2, 9]), None);
        assert_eq!(run(&[1, 1, 1, 0]), None);
        assert_eq!(run(&[1, 1, 1, 0, 0]), None);
        assert_eq!(run(&[1, 1, 1, 0, 0, 9_007_199_254_740_992]), None);
        assert_eq!(run(&[2, 1, 2, 1, 0, 0]), None);
        assert_eq!(run(&[1, 0, 0, 0, 0, 0]), None); // 行 seq 为 0
        assert_eq!(run(&[1, 1, 1, 0, 0, 0, 1, 0, 0, 0]), None); // seq 重复
    }

    #[test]
    fn missing_nodes_do_not_bridge() {
        // 1 -> 2 <- 3，但 2 不存在，不能把 1 和 3 串起来。
        let input = [1, 1, 1, 2, 0, 0, 3, 2, 0, 0];
        assert_eq!(run(&input), Some(vec![1]));
        // 缺失的中转节点同样不串联：1 -> 9 <- 4，9 不存在。
        let input = [1, 1, 1, 9, 0, 0, 4, 9, 0, 0];
        assert_eq!(run(&input), Some(vec![1]));
    }

    #[test]
    fn closure_is_bidirectional_across_all_fields() {
        // 种子在最末端：1 <-(reply) 2 <-(inReplyTo) 3 <-(thread) 4，双向全闭包。
        let input = [1, 1, 1, 0, 0, 0, 2, 4, 1, 0, 3, 0, 2, 0, 4, 0, 0, 3];
        assert_eq!(run(&input), Some(vec![1, 2, 3, 4]));
        // 断开的一支不并入。
        let input = [1, 2, 1, 0, 0, 0, 2, 1, 0, 0, 5, 5, 0, 0];
        assert_eq!(run(&input), Some(vec![1, 2]));
    }

    #[test]
    fn sorted_output_multiple_seeds_and_absent_seed_skipped() {
        let input = [
            3, 7, 99, 2, 10, 0, 0, 0, 2, 10, 0, 0, 4, 0, 2, 0, 7, 0, 0, 4,
        ];
        // 10 <-(reply) 2 <-(inReplyTo) 4 <-(thread) 7；99 不是节点，不输出也不串联。
        assert_eq!(run(&input), Some(vec![2, 4, 7, 10]));
    }

    #[test]
    fn handles_maximum_input_size_and_linear_chain() {
        let rows = (MAX_LEN - 4) / 4;
        let mut input = Vec::with_capacity(MAX_LEN);
        input.push(3);
        input.extend_from_slice(&[1, 2, rows as u64]);
        for i in 1..=rows as u64 {
            input.extend_from_slice(&[i, if i > 1 { i - 1 } else { 0 }, 0, 0]);
        }
        assert_eq!(input.len(), MAX_LEN);
        let out = run(&input).unwrap();
        assert_eq!(out.len(), rows);
        assert_eq!(out[0], 1);
        assert_eq!(*out.last().unwrap(), rows as u64);
        // 超出上限直接拒绝。
        input.push(0);
        assert_eq!(run(&input), None);
    }
}
