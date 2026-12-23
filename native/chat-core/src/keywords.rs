//! Standalone keyword-matching kernel for length-prefixed UTF-16 code units.
//! Input: [text_len, ...text, kw_len, ...kw, ...]; output: [first_index + 1] or [0].

const MAX_UNITS: usize = 262_144;
const MAX_SAFE: u64 = (1u64 << 53) - 1;

/// Match keywords in order. Returns `None` for malformed or oversized input.
pub fn run(input: &[u64]) -> Option<Vec<u64>> {
    if input.is_empty() || input.len() > MAX_UNITS || input.iter().any(|&v| v > MAX_SAFE) {
        return None;
    }
    let mut pos = 0usize;
    let text_len = take_len(input, &mut pos)?;
    if text_len > input.len() - pos {
        return None;
    }
    let text = &input[pos..pos + text_len];
    pos += text_len;
    let mut index = 0u64;
    let mut hit = 0;
    while pos < input.len() {
        let kw_len = take_len(input, &mut pos)?;
        if kw_len > input.len() - pos {
            return None;
        }
        let kw = &input[pos..pos + kw_len];
        pos += kw_len;
        index += 1;
        if hit == 0 && !kw.is_empty() && contains_keyword(text, kw) {
            hit = index;
        }
    }
    Some(vec![hit])
}

fn take_len(input: &[u64], pos: &mut usize) -> Option<usize> {
    let raw = *input.get(*pos)?;
    *pos += 1;
    usize::try_from(raw).ok()
}

fn contains_keyword(text: &[u64], kw: &[u64]) -> bool {
    if kw.is_empty() {
        return false;
    }
    // Short lowercase ASCII alphanumerics (up to 4 units) use JS `\b...\b` rules.
    if kw.len() <= 4 && kw.iter().all(|&u| is_ascii_alnum(u)) {
        return contains_bounded(text, kw);
    }
    kw.len() <= text.len() && text.windows(kw.len()).any(|w| w == kw)
}

fn contains_bounded(text: &[u64], kw: &[u64]) -> bool {
    if kw.is_empty() || kw.len() > text.len() {
        return false;
    }
    for start in 0..=text.len() - kw.len() {
        let end = start + kw.len();
        if &text[start..end] == kw
            && (start == 0 || !is_word(text[start - 1]))
            && (end == text.len() || !is_word(text[end]))
        {
            return true;
        }
    }
    false
}

fn is_ascii_alnum(u: u64) -> bool {
    matches!(u, 0x30..=0x39 | 0x61..=0x7a)
}

// JS word characters include A-Z, a-z, 0-9 and underscore for `\b` decisions.
fn is_word(u: u64) -> bool {
    matches!(u, 0x30..=0x39 | 0x41..=0x5a | 0x61..=0x7a | 0x5f)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn enc(text: &str, keywords: &[&str]) -> Vec<u64> {
        let mut out = vec![text.encode_utf16().count() as u64];
        out.extend(text.encode_utf16().map(u64::from));
        for kw in keywords {
            let units: Vec<u64> = kw.encode_utf16().map(u64::from).collect();
            out.push(units.len() as u64);
            out.extend(units);
        }
        out
    }

    #[test]
    fn short_ascii_requires_word_boundaries() {
        assert_eq!(
            run(&enc("ads bdsm dsl x_ds ds_x _ds_", &["ds"])),
            Some(vec![0])
        );
        assert_eq!(run(&enc("1ds ds2", &["ds"])), Some(vec![0]));
        assert_eq!(run(&enc("(ds)", &["ds"])), Some(vec![1]));
        assert_eq!(run(&enc("中文ds中文", &["ds"])), Some(vec![1]));
        assert_eq!(run(&enc("a_ds", &["ds"])), Some(vec![0]));
    }

    #[test]
    fn first_keyword_wins_and_empty_is_ignored() {
        assert_eq!(
            run(&enc("hello 群主 r1", &["", "zz", "群主", "hello", "r1"])),
            Some(vec![3])
        );
        assert_eq!(run(&enc("r1 hello", &["hello", "r1"])), Some(vec![1]));
        assert_eq!(run(&enc("hello", &["", ""])), Some(vec![0]));
    }

    #[test]
    fn long_and_non_ascii_keywords_are_substrings() {
        assert_eq!(run(&enc("1abcde2", &["abcde"])), Some(vec![1]));
        assert_eq!(run(&enc("x_ds", &["_ds"])), Some(vec![1]));
        assert_eq!(run(&enc("这是关键词吗", &["关键词"])), Some(vec![1]));
        assert_eq!(run(&enc("foo d s foo", &[" d "])), Some(vec![1]));
    }

    #[test]
    fn rejects_malformed_and_oversized_inputs() {
        assert_eq!(run(&[]), None);
        assert_eq!(run(&[2, 97]), None);
        assert_eq!(run(&[1, 97, 2, 98]), None);
        assert_eq!(run(&[1, (1u64 << 53)]), None);
        assert_eq!(run(&vec![0; MAX_UNITS + 1]), None);
        assert_eq!(run(&[0]), Some(vec![0]));
        assert_eq!(run(&[1, 97, 1, 98]), Some(vec![0]));
    }
}
