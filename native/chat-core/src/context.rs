//! 群聊上下文候选扫描（纯函数，无外部依赖）。
//!
//! 输入布局：
//!   [targetSeq, readThrough, seenCount, ...已展示seq, recentCount, ...最近可读seq,
//!    ...重复的(seq, flags)]
//! flags 位 1 为自发，位 2 为撤回。recentCount = 0 表示不限制最近集合。
//! 输出：所有非自发、未撤回、seq 大于 targetSeq 与 readThrough、未展示、且在最近集合
//! （若有）内的可读行零基下标，按原顺序。

use std::collections::HashSet;

const MAX_SAFE: u64 = (1u64 << 53) - 1;
const MAX_INPUT: usize = 262_144;
const FLAG_SELF: u64 = 1;
const FLAG_RECALLED: u64 = 2;

pub fn run(input: &[u64]) -> Option<Vec<u64>> {
    if input.len() < 3 || input.len() > MAX_INPUT {
        return None;
    }
    if input.iter().any(|&v| v > MAX_SAFE) {
        return None;
    }
    let target_seq = input[0];
    let read_through = input[1];
    let seen_count = usize::try_from(input[2]).ok()?;

    let seen_end = 3usize.checked_add(seen_count)?;
    if seen_end >= input.len() {
        return None;
    }
    let seen: HashSet<u64> = input[3..seen_end].iter().copied().collect();

    let recent_count = usize::try_from(input[seen_end]).ok()?;
    let recent_start = seen_end + 1;
    let recent_end = recent_start.checked_add(recent_count)?;
    if recent_end > input.len() {
        return None;
    }
    let recent: HashSet<u64> = if recent_count == 0 {
        HashSet::new()
    } else {
        input[recent_start..recent_end].iter().copied().collect()
    };

    let pairs = &input[recent_end..];
    if pairs.len() % 2 != 0 {
        return None;
    }

    let floor = target_seq.max(read_through);
    let mut out = Vec::new();
    for (index, pair) in pairs.chunks_exact(2).enumerate() {
        let seq = pair[0];
        let flags = pair[1];
        if flags & (FLAG_SELF | FLAG_RECALLED) != 0 {
            continue;
        }
        if seq <= floor {
            continue;
        }
        if seen.contains(&seq) {
            continue;
        }
        if recent_count > 0 && !recent.contains(&seq) {
            continue;
        }
        out.push(index as u64);
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::run;

    #[test]
    fn filters_self_recalled_old_and_seen_in_order() {
        // target=5, readThrough=3, seen={7}, recentCount=0
        let input = vec![5, 3, 1, 7, 0, 6, 0, 7, 0, 8, 0, 5, 0, 9, 1, 10, 2, 11, 0];
        assert_eq!(run(&input), Some(vec![0, 2, 6]));
    }

    #[test]
    fn recent_count_zero_is_unlimited_but_nonzero_restricts() {
        let pairs = [6, 0, 7, 0, 8, 0, 9, 0];
        let mut unlimited = vec![5, 5, 1, 7, 0];
        unlimited.extend_from_slice(&pairs);
        assert_eq!(run(&unlimited), Some(vec![0, 2, 3]));

        // 仅 6 与 9 在最近可读集合中
        let mut restricted = vec![5, 5, 1, 7, 2, 9, 6];
        restricted.extend_from_slice(&pairs);
        assert_eq!(run(&restricted), Some(vec![0, 3]));
    }

    #[test]
    fn read_through_floor_and_boundary_seq_excluded() {
        // readThrough 大于 target：seq=10 与 floor 相等应排除
        let input = vec![5, 10, 0, 0, 10, 0, 11, 0];
        assert_eq!(run(&input), Some(vec![1]));
    }

    #[test]
    fn flag_bits_combine_and_unknown_high_bits_ignored() {
        let input = vec![0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 0];
        // 行0 flags=1 自发, 行1 flags=2 撤回, 行2 flags=3 同时, 行3 flags=4 仅高位不排除
        assert_eq!(run(&input), Some(vec![3, 4]));
    }

    #[test]
    fn malformed_lengths_return_none() {
        assert_eq!(run(&[]), None);
        assert_eq!(run(&[1, 2]), None);
        // seenCount 超出剩余长度
        assert_eq!(run(&[1, 2, 3, 4]), None);
        // 缺 recentCount 槽位
        assert_eq!(run(&[1, 2, 1, 4]), None);
        // recentCount 超出剩余长度
        assert_eq!(run(&[1, 2, 0, 2, 3]), None);
        // 行对落单
        assert_eq!(run(&[1, 2, 0, 0, 5]), None);
        // 空行集合合法
        assert_eq!(run(&[1, 2, 0, 0]), Some(vec![]));
    }

    #[test]
    fn values_above_max_safe_integer_return_none() {
        let too_big = 1u64 << 53;
        assert_eq!(run(&[too_big, 0, 0, 0]), None);
        let input = vec![0, 0, 0, 0, 5, too_big];
        assert_eq!(run(&input), None);
        // 2^53-1 仍合法
        let max = (1u64 << 53) - 1;
        assert_eq!(run(&[0, 0, 0, 0, max, 0]), Some(vec![0]));
    }

    #[test]
    fn input_length_cap_is_enforced() {
        let mut input = vec![0, 0, 0, 0];
        input.resize(262_144, 0);
        assert_eq!(run(&input), Some(vec![]));
        input.push(0);
        assert_eq!(run(&input), None);
    }
}
