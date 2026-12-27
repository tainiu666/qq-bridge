// src/html_text.rs — 无依赖，对齐 web-read.js htmlToText/decodeEntities
const NAMED: &[(&str, char)] = &[
    ("amp", '&'),
    ("lt", '<'),
    ("gt", '>'),
    ("quot", '"'),
    ("apos", '\''),
    ("nbsp", ' '),
    ("ldquo", '\u{201c}'),
    ("rdquo", '\u{201d}'),
    ("lsquo", '\u{2018}'),
    ("rsquo", '\u{2019}'),
    ("hellip", '\u{2026}'),
    ("mdash", '\u{2014}'),
    ("ndash", '\u{2013}'),
    ("middot", '\u{b7}'),
    ("times", '\u{d7}'),
];
const RAW: &[&str] = &["script", "style", "noscript", "svg", "template", "iframe"];
const CL: &[&str] = &[
    "p",
    "div",
    "li",
    "tr",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "section",
    "article",
    "header",
    "footer",
    "blockquote",
    "dd",
    "dt",
    "pre",
];
const OP: &[&str] = &[
    "p",
    "div",
    "li",
    "tr",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "section",
    "article",
    "blockquote",
    "dd",
    "dt",
    "pre",
];

fn eq(h: &[u8], i: usize, n: &[u8]) -> bool {
    h.len() >= i + n.len()
        && h[i..i + n.len()]
            .iter()
            .zip(n)
            .all(|(a, b)| a.eq_ignore_ascii_case(b))
}
fn find(h: &[u8], n: &[u8], f: usize) -> Option<usize> {
    if h.len() < n.len() {
        return None;
    }
    (f.min(h.len() - n.len() + 1)..=h.len() - n.len()).find(|&i| eq(h, i, n))
}
fn wb(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn no_comment(s: &[u8]) -> std::borrow::Cow<'_, [u8]> {
    // Most pages have no comments. Borrow the input until a complete pair is found.
    let mut o = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while let Some(offset) = s[i..].iter().position(|&c| c == b'<') {
        i += offset;
        if s[i..].starts_with(b"<!--") {
            let Some(end) = find(s, b"-->", i + 4) else {
                break;
            };
            o.extend_from_slice(&s[start..i]);
            o.push(b' ');
            i = end + 3;
            start = i;
        } else {
            i += 1;
        }
    }
    if start == 0 {
        return std::borrow::Cow::Borrowed(s);
    }
    o.extend_from_slice(&s[start..]);
    std::borrow::Cow::Owned(o)
}

fn raw_strip(s: &[u8]) -> std::borrow::Cow<'_, [u8]> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut i = 0;
    // A failed search proves there is no closing tag of this kind in the suffix.
    let mut missing = [false; RAW.len()];
    'scan: while let Some(offset) = s[i..].iter().position(|&c| c == b'<') {
        i += offset + 1;
        if !matches!(
            s.get(i),
            Some(b's' | b'S' | b'n' | b'N' | b't' | b'T' | b'i' | b'I')
        ) {
            continue;
        }
        for (index, name) in RAW.iter().enumerate() {
            let tag = name.as_bytes();
            let a = i + tag.len();
            if missing[index] || !eq(s, i, tag) || a >= s.len() || wb(s[a]) {
                continue;
            }
            let Some(end) = s[a..].iter().position(|&c| c == b'>') else {
                break 'scan;
            };
            let mut from = a + end + 1;
            while let Some(q) = find(s, b"</", from) {
                let after = q + 2 + tag.len();
                if eq(s, q + 2, tag) && s.get(after) == Some(&b'>') {
                    out.extend_from_slice(&s[start..i - 1]);
                    out.push(b' ');
                    i = after + 1;
                    start = i;
                    continue 'scan;
                }
                from = q + 2;
            }
            missing[index] = true;
        }
    }
    if start == 0 {
        return std::borrow::Cow::Borrowed(s);
    }
    out.extend_from_slice(&s[start..]);
    std::borrow::Cow::Owned(out)
}

fn tags(s: &[u8]) -> Vec<u8> {
    let mut o = Vec::with_capacity(s.len());
    let mut i = 0;
    while i < s.len() {
        if s[i] == b'<' {
            if !s[i + 1..].contains(&b'>') {
                o.extend_from_slice(&s[i..]);
                break;
            }
            if eq(s, i + 1, b"br") {
                let mut j = i + 3;
                while j < s.len() && s[j].is_ascii_whitespace() {
                    j += 1
                }
                if j < s.len() && s[j] == b'/' {
                    j += 1
                }
                if j < s.len() && s[j] == b'>' {
                    o.push(b'\n');
                    i = j + 1;
                    continue;
                }
            }
            let cl = eq(s, i + 1, b"/");
            let st = i + if cl { 2 } else { 1 };
            let mut hit = 0;
            if st < s.len() {
                for n in if cl { CL } else { OP } {
                    let b = n.as_bytes();
                    let a = st + b.len();
                    if eq(s, st, b)
                        && (if cl {
                            a < s.len() && s[a] == b'>'
                        } else {
                            a < s.len() && !wb(s[a])
                        })
                    {
                        if cl {
                            o.push(b'\n');
                            i = a + 1;
                            hit = 1;
                            break;
                        }
                        if let Some(p) = s[a..].iter().position(|&c| c == b'>') {
                            o.push(b'\n');
                            i = a + p + 1;
                            hit = 1;
                            break;
                        }
                    }
                }
            }
            if hit != 0 {
                continue;
            }
            if i + 1 < s.len() {
                if let Some(p) = s[i + 1..].iter().position(|&c| c == b'>') {
                    if p > 0 {
                        o.push(b' ');
                        i = i + p + 2;
                        continue;
                    }
                }
            }
        }
        o.push(s[i]);
        i += 1
    }
    o
}

fn decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut o = String::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'&' {
            let j = i + 1;
            if j < b.len() && b[j] == b'#' {
                let h = j + 1 < b.len() && b[j + 1] == b'x';
                let d = if h { j + 2 } else { j + 1 };
                let mut e = d;
                while e < b.len() && b[e].is_ascii_hexdigit() {
                    e += 1
                }
                if e > d && e < b.len() && b[e] == b';' {
                    let v = &s[d..e];
                    let c = if h {
                        u32::from_str_radix(v, 16).ok()
                    } else {
                        let x: String = v.chars().take_while(|c| c.is_ascii_digit()).collect();
                        if x.is_empty() {
                            None
                        } else {
                            x.parse().ok()
                        }
                    };
                    if let Some(c) = c
                        .filter(|&c| (1..=0x10ffff).contains(&c))
                        .and_then(char::from_u32)
                    {
                        o.push(c)
                    } else {
                        o.push_str(&s[i..=e])
                    }
                    i = e + 1;
                    continue;
                }
            } else if j < b.len() && b[j].is_ascii_alphabetic() {
                let mut e = j;
                while e < b.len() && b[e].is_ascii_alphabetic() {
                    e += 1
                }
                if e < b.len() && b[e] == b';' {
                    let nm = s[j..e].to_ascii_lowercase();
                    if let Some(&(_, c)) = NAMED.iter().find(|(k, _)| *k == nm) {
                        o.push(c);
                        i = e + 1;
                        continue;
                    }
                }
            }
        }
        let c = s[i..].chars().next().unwrap();
        o.push(c);
        i += c.len_utf8()
    }
    o
}

// JS trim includes BOM and excludes NEXT LINE.
fn trim_js(c: char) -> bool {
    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
}

pub fn html_to_text(html: &str) -> String {
    let bytes = tags(&raw_strip(&no_comment(html.as_bytes())));
    // Tags only cut at ASCII boundaries. Avoid copying the tag buffer to decode it.
    let text = String::from_utf8(bytes).expect("tag boundaries preserve UTF-8");
    let decoded = if text.contains('&') {
        decode(&text)
    } else {
        text
    };
    let mut out = String::with_capacity(decoded.len());
    let mut space = false;
    let mut newlines = 0;
    for c in decoded.chars() {
        match c {
            '\r' => continue,
            ' ' | '\t' | '\u{a0}' => space = newlines == 0,
            '\n' => {
                space = false;
                if newlines < 2 {
                    out.push('\n');
                    newlines += 1;
                }
            }
            _ => {
                if space {
                    out.push(' ');
                    space = false;
                }
                newlines = 0;
                out.push(c);
            }
        }
    }
    let end = out.trim_end_matches(trim_js).len();
    out.truncate(end);
    let start = out.len() - out.trim_start_matches(trim_js).len();
    if start > 0 {
        out.drain(..start);
    }
    out
}

#[cfg(test)]
mod t {
    use super::html_to_text;
    #[test]
    fn edge_cases() {
        assert_eq!(
            html_to_text("a<!--x-->b<!--unfinished"),
            "a b<!--unfinished"
        );
        assert_eq!(
            html_to_text("甲<script>x</script>乙<svg>z</svg>丙"),
            "甲 乙 丙"
        );
        assert_eq!(html_to_text("a<script>one<script>two"), "a one two");
        assert_eq!(
            html_to_text("\u{feff}甲 \r \n \n\n 乙 \u{feff}"),
            "甲\n\n乙"
        );
        assert_eq!(html_to_text("x<角度"), "x<角度");
    }
    #[test]
    fn aligns() {
        let h = html_to_text;
        assert_eq!(h("<p>Hi&nbsp;<b>there</b></p>"), "Hi there");
        assert_eq!(h("a<!--x-->b"), "a b");
        assert_eq!(
            h("<div>A<script>var x=1;</script><style>.a{}</style>B</div>"),
            "A B"
        );
        assert_eq!(
            h("<svg><title>z</title></svg>Y<iframe>x</iframe><SCRIPT>q</SCRIPT>"),
            "Y"
        );
        assert_eq!(h("a<br>b<br />c<DIV>d</DIV><H2>e</H2>"), "a\nb\nc\nd\n\ne");
        assert_eq!(h("<tr><td>x</td><td>y</td></tr>"), "x y");
        assert_eq!(
            h("&amp;&lt;&gt;&quot;&apos;&#39;&#x27;&#x1F600;&unknown;&#0;"),
            "&<>\"'''😀&unknown;&#0;"
        );
        assert_eq!(h("  a\t\t b  \n\n\n\n c\u{a0}\u{a0}d  "), "a b\n\nc d");
    }
}
