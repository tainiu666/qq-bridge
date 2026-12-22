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

fn no_comment(s: &[u8]) -> Vec<u8> {
    let mut o = vec![];
    let mut i = 0;
    while i < s.len() {
        if eq(s, i, b"<!--") {
            if let Some(p) = find(s, b"-->", i + 4) {
                o.push(b' ');
                i = p + 3;
                continue;
            }
        }
        o.push(s[i]);
        i += 1
    }
    o
}

fn raw_strip(s: &[u8]) -> Vec<u8> {
    let mut o = vec![];
    let mut i = 0;
    'a: while i < s.len() {
        if s[i] == b'<' {
            for n in RAW {
                let b = n.as_bytes();
                let a = i + 1 + b.len();
                if eq(s, i + 1, b) && (a >= s.len() || !wb(s[a])) && s[a..].contains(&b'>') {
                    let mut f = a + s[a..].iter().position(|&c| c == b'>').unwrap() + 1;
                    while let Some(q) = find(s, b"</", f) {
                        let z = q + 2;
                        if eq(s, z, b) && z + b.len() < s.len() && s[z + b.len()] == b'>' {
                            o.push(b' ');
                            i = z + b.len() + 1;
                            continue 'a;
                        }
                        f = q + 1
                    }
                }
            }
        }
        o.push(s[i]);
        i += 1
    }
    o
}

fn tags(s: &[u8]) -> Vec<u8> {
    let mut o = vec![];
    let mut i = 0;
    while i < s.len() {
        if s[i] == b'<' {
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

pub fn html_to_text(html: &str) -> String {
    let t = String::from_utf8_lossy(&tags(&raw_strip(&no_comment(html.as_bytes())))).into_owned();
    let d = decode(&t);
    let mut u = String::with_capacity(d.len());
    let mut sp = false;
    for c in d.chars() {
        if c == '\r' {
            continue;
        }
        if c == ' ' || c == '\t' || c == '\u{a0}' {
            if !sp {
                u.push(' ')
            }
            sp = true
        } else {
            u.push(c);
            sp = false
        }
    }
    let v: Vec<&str> = u.split('\n').map(|x| x.trim_matches(' ')).collect();
    let j = v.join("\n");
    let mut z = String::new();
    let mut n = 0;
    for c in j.chars() {
        if c == '\n' {
            n += 1
        } else {
            n = 0
        }
        if n <= 2 {
            z.push(c)
        }
    }
    z.trim().to_string()
}

#[cfg(test)]
mod t {
    use super::html_to_text;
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
