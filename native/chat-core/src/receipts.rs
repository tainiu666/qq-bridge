//! 历史已读水位计算：`readThroughSeqV2` 精确语义的独立纯内核。
//!
//! 输入布局：`[lastUnreadSeq, confirmed, seenCount, ...seen, ...buffered]`。
//! 约定 0 表示缺失位（与 JS 侧缺省/非安全整数等价），序号 0 不参与比较。
//! 输出 `[through]`：从 `lastUnreadSeq` 起，逐个被缓冲且未确认、未展示的序号回退，
//! 绝不跨过未展示消息；结果不小于 `confirmed`。

use std::collections::HashSet;

/// 安全整数上限（2^53 - 1），与 JS `Number.MAX_SAFE_INTEGER` 一致。
pub const MAX_SAFE: u64 = 9_007_199_254_740_991;
/// 输入元素个数上限。
pub const MAX_LEN: usize = 262_144;

/// 长度/取值非法时返回 `None`；否则返回 `Some(vec![through])`。
pub fn run(input: &[u64]) -> Option<Vec<u64>> {
    // 至少要有 3 个头字段：[lastUnreadSeq, confirmed, seenCount]。
    if input.len() < 3 || input.len() > MAX_LEN {
        return None;
    }
    if input.iter().any(|&v| v > MAX_SAFE) {
        return None;
    }
    let last_unread = input[0];
    let confirmed = input[1];
    // 先按 u64 比较再转换，避免 32 位平台上 as usize 截断。
    if input[2] > (input.len() - 3) as u64 {
        return None;
    }
    let seen_end = 3 + input[2] as usize;
    // Most receipts live just above the confirmed cursor. Sparse jumps keep
    // their full 53-bit identity without allocating an array spanning the gap.
    let mut near = [0u64; 64];
    let mut distant = HashSet::new();
    for &seq in &input[3..seen_end] {
        if seq <= confirmed {
            continue;
        }
        let delta = seq - confirmed - 1;
        if delta < 4096 {
            near[(delta / 64) as usize] |= 1 << (delta % 64);
        } else {
            distant.insert(seq);
        }
    }
    let mut through = last_unread;
    for &seq in &input[seen_end..] {
        // 只统计 confirmed 之后且未展示的缓冲序号（0 天然不满足 seq > confirmed）。
        if seq <= confirmed || seq > through {
            continue;
        }
        let delta = seq - confirmed - 1;
        let displayed = if delta < 4096 {
            near[(delta / 64) as usize] & (1 << (delta % 64)) != 0
        } else {
            distant.contains(&seq)
        };
        if !displayed {
            // seq >= 1，seq - 1 不会下溢。
            let limit = seq - 1;
            if limit < through {
                through = limit;
            }
        }
    }
    let through = if through > confirmed {
        through
    } else {
        confirmed
    };
    Some(vec![through])
}

#[cfg(test)]
mod tests {
    #[test]
    fn receipt_window_edges() {
        let high = (1u64 << 53) - 1;
        assert_eq!(
            super::run(&[high, 5, 3, 4101, 4102, high, 4101, 4102, high]),
            Some(vec![high])
        );
        assert_eq!(
            super::run(&[high, 5, 1, 4101, 4102, 4101]),
            Some(vec![4101])
        );
    }
    use super::*;

    #[test]
    fn empty_and_truncated_inputs_are_invalid() {
        assert_eq!(run(&[]), None);
        assert_eq!(run(&[10]), None);
        assert_eq!(run(&[10, 2]), None);
        // seenCount 声明 3 个但只给了 1 个。
        assert_eq!(run(&[10, 2, 3, 5]), None);
    }

    #[test]
    fn seen_count_greater_than_remaining_is_invalid() {
        assert_eq!(run(&[10, 0, 2, 7]), None);
        assert_eq!(run(&[10, 0, 1, 7]), Some(vec![10]));
    }

    #[test]
    fn no_buffer_returns_last_unread() {
        assert_eq!(run(&[10, 0, 0]), Some(vec![10]));
        assert_eq!(run(&[0, 0, 0]), Some(vec![0]));
    }

    #[test]
    fn cannot_cross_unseen_buffered_message() {
        // 缓冲 5/7/9，只展示了 5：7 挡住了水位，最多到 6。
        assert_eq!(run(&[10, 3, 1, 5, 5, 7, 9]), Some(vec![6]));
    }

    #[test]
    fn all_buffered_seen_reaches_last_unread() {
        assert_eq!(run(&[10, 3, 3, 5, 7, 9, 5, 7, 9]), Some(vec![10]));
        // 未展示的更早缓冲（4）先压制水位。
        assert_eq!(run(&[10, 3, 3, 5, 7, 9, 4, 5, 7, 9]), Some(vec![3]));
    }

    #[test]
    fn confirmed_is_a_floor() {
        // confirmed 之后没有未展示缓冲，水位仍不低于 confirmed。
        assert_eq!(run(&[5, 9, 0]), Some(vec![9]));
        // 缓冲里 confirmed 之前的未展示序号不再压低水位。
        assert_eq!(run(&[10, 8, 0, 6]), Some(vec![10]));
        // 正好等于 confirmed 的未展示序号被忽略。
        assert_eq!(run(&[10, 6, 0, 6]), Some(vec![10]));
    }

    #[test]
    fn zero_marks_missing_slots() {
        // seenCount 槽里的 0 是缺失序号，不影响正序号匹配；缓冲里的 0 永远被忽略。
        assert_eq!(run(&[10, 0, 1, 0, 0, 9]), Some(vec![8]));
        assert_eq!(run(&[0, 0, 1, 0, 9]), Some(vec![0]));
        // confirmed 为 0、seen 含 1、缓冲含 1：1 已展示，不压低水位。
        assert_eq!(run(&[3, 0, 1, 1, 1]), Some(vec![3]));
    }

    #[test]
    fn values_above_max_safe_are_invalid() {
        assert_eq!(run(&[MAX_SAFE, 0, 0]), Some(vec![MAX_SAFE]));
        assert_eq!(run(&[MAX_SAFE + 1, 0, 0]), None);
        assert_eq!(run(&[1, 0, 1, MAX_SAFE + 1, 1]), None);
        // 边界值参与计算：MAX_SAFE 未展示时水位退到 MAX_SAFE - 1。
        assert_eq!(run(&[MAX_SAFE, 0, 0, MAX_SAFE]), Some(vec![MAX_SAFE - 1]));
    }

    #[test]
    fn length_cap_is_enforced() {
        let mut at_cap = vec![0u64; MAX_LEN];
        at_cap[0] = 7;
        at_cap[2] = 0;
        assert_eq!(run(&at_cap), Some(vec![7]));
        let mut over_cap = vec![0u64; MAX_LEN + 1];
        over_cap[0] = 7;
        assert_eq!(run(&over_cap), None);
    }
}
