//! 话题文本匹配内核：复刻 group-context.js 的 topicBigrams 两侧求交。
//! 输入 [leftLen, ...left码点, ...right码点]，返回 [1] 或 [0]，长度非法返回 None。

use std::collections::HashSet;

const MAX_INPUT: usize = 262_144;
const MAX_INT: u64 = (1u64 << 53) - 1;
// 与 JS topicStopChars 相同（重复项不影响判定）。
const STOP: &str = "的了呢吗吧啊呀嘛哦嗯我你他她它们在是有就不都很也还要会这那个些和与及把被给让对跟向从到为以于之其而且但是因为所以如果可能应该已经一下是不没别";

pub fn run(input: &[u64]) -> Option<Vec<u64>> {
    if input.is_empty() || input.len() > MAX_INPUT || input.iter().any(|&v| v > MAX_INT) {
        return None;
    }
    let left_len = usize::try_from(input[0]).ok()?;
    if left_len >= input.len() {
        return None;
    }
    let split = 1 + left_len;
    let (left, right) = (grams(&input[1..split]), grams(&input[split..]));
    let hit = if left.len() <= right.len() {
        left.iter().any(|g| right.contains(g))
    } else {
        right.iter().any(|g| left.contains(g))
    };
    Some(vec![if hit { 1 } else { 0 }])
}

fn grams(cps: &[u64]) -> HashSet<String> {
    let mut set = HashSet::new();
    let mut chunk: Vec<u32> = Vec::new();
    for v in cps.iter().copied().chain(std::iter::once(0x20)) {
        if v == 0x20 {
            flush(&mut chunk, &mut set);
        } else if v <= 0x10_FFFF && !(0xD800..=0xDFFF).contains(&v) {
            chunk.push(v as u32);
        } else {
            flush(&mut chunk, &mut set);
        } // 非法标量值视作分隔，不 panic
    }
    set
}

fn cp(c: u32) -> char {
    char::from_u32(c).unwrap()
}

fn flush(chunk: &mut Vec<u32>, set: &mut HashSet<String>) {
    if chunk.is_empty() {
        return;
    }
    if chunk
        .iter()
        .all(|&c| (0x61..=0x7A).contains(&c) || (0x30..=0x39).contains(&c))
    {
        // 纯 ASCII 段：整段作为一个 gram，长度至少 2。
        if chunk.len() >= 2 {
            set.insert(chunk.iter().map(|&c| c as u8 as char).collect());
        }
    } else {
        // 混排段：只取 Han 码点，按原顺序相邻成二元组；双停用跳过。
        let han: Vec<u32> = chunk.iter().copied().filter(|&c| is_han(c)).collect();
        for w in han.windows(2) {
            if STOP.chars().any(|x| x as u32 == w[0]) && STOP.chars().any(|x| x as u32 == w[1]) {
                continue;
            }
            set.insert([cp(w[0]), cp(w[1])].iter().collect());
        }
    }
    chunk.clear();
}

// JS has already applied Unicode Script=Han filtering using its own Unicode version.
// The only remaining non-ASCII characters are Han, including newer extensions.
fn is_han(c: u32) -> bool {
    c > 127
}

#[cfg(test)]
mod tests {
    use super::run;

    fn pair(left: &str, right: &str) -> Option<Vec<u64>> {
        let mut v = vec![left.chars().count() as u64];
        v.extend(left.chars().map(|c| c as u64));
        v.extend(right.chars().map(|c| c as u64));
        run(&v)
    }

    #[test]
    fn invalid_lengths_and_limits_return_none() {
        assert_eq!(run(&[]), None);
        assert_eq!(run(&[1]), None);
        assert_eq!(run(&[3, 0x5403, 0x996D]), None);
        assert_eq!(run(&[u64::MAX]), None);
        assert_eq!(run(&[1, 1u64 << 53, 2]), None);
        let mut too_long = vec![0x20u64; 262_144];
        too_long[0] = 0;
        assert_eq!(run(&too_long), Some(vec![0]));
        too_long.push(0x20);
        assert_eq!(run(&too_long), None);
    }

    #[test]
    fn bigram_intersection_and_basic_miss() {
        assert_eq!(pair("今天吃火锅", "明天吃火锅吗"), Some(vec![1]));
        assert_eq!(pair("今天吃火锅", "明天去散步"), Some(vec![0]));
        assert_eq!(pair("", "吃火锅"), Some(vec![0]));
        assert_eq!(pair("吃火锅", ""), Some(vec![0]));
    }

    #[test]
    fn stop_chars_skip_only_double_stop_pairs() {
        assert_eq!(pair("我们", "我你"), Some(vec![0]));
        assert_eq!(pair("我的猫", "你的猫"), Some(vec![1]));
        assert_eq!(pair("这是", "那是"), Some(vec![0]));
        assert_eq!(pair("的的", "的的"), Some(vec![0]));
    }

    #[test]
    fn mixed_ascii_and_han_chunks() {
        assert_eq!(pair("吃a饭", "吃饭"), Some(vec![1]));
        assert_eq!(pair("abc12", "abc"), Some(vec![0]));
        assert_eq!(pair("a", "a"), Some(vec![0]));
        assert_eq!(pair("abc", "吃abc饭"), Some(vec![0]));
        assert_eq!(pair("token价格", "价格"), Some(vec![1]));
    }

    #[test]
    fn non_bmp_and_invalid_codepoints_are_safe() {
        assert_eq!(
            pair("\u{20000}\u{20001}", "\u{20000}\u{20001}\u{20002}"),
            Some(vec![1])
        );
        assert_eq!(
            pair("\u{20000}\u{20001}", "\u{20002}\u{20003}"),
            Some(vec![0])
        );
        assert_eq!(run(&[1, 0xD800, 0x5403]), Some(vec![0]));
    }
}
