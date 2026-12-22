// Match colorsys.rgb_to_hsv operation order at bucket boundaries.
fn bucket(rgb: &[u8]) -> Option<usize> {
    let [r, g, b] = [rgb[0], rgb[1], rgb[2]].map(|x| x as f64 / 255.);
    let v = r.max(g).max(b);
    let delta = v - r.min(g).min(b);
    let (h, s) = if delta == 0. {
        (0., 0.)
    } else {
        let [rc, gc, bc] = [r, g, b].map(|x| (v - x) / delta);
        let hue = if v == r {
            bc - gc
        } else if v == g {
            2. + rc - bc
        } else {
            4. + gc - rc
        };
        ((hue / 6.0_f64).rem_euclid(1.), delta / v)
    };
    if s < 0.14 && v > 0.60 {
        return None;
    }
    let bin = |x: f64| ((x * 4.) as usize).min(3);
    Some((h * 12.) as usize % 12 * 16 + bin(s) * 4 + bin(v))
}

const WIDTH: usize = 64;
const HEIGHT: usize = 96;
const HAIR_ROWS: usize = 32; // wardrobe_index.palette(im, 0.0, 0.34)

// Pre-resized 64x96 RGB input. Background uses all four frame corners.
// Stable ties follow first occurrence.
fn extract_rows(data: &[u8], rows: usize, pair: bool) -> String {
    let bg = [0, 1, 2].map(|k| {
        [0, WIDTH - 1, (HEIGHT - 1) * WIDTH, HEIGHT * WIDTH - 1]
            .iter()
            .map(|i| data[i * 3 + k] as f64)
            .sum::<f64>()
            / 4.
    });
    let mut sums = [[0usize; 4]; 192];
    let mut order = Vec::new();
    let mut total = 0;
    let mut hair = None;
    for (pixel, rgb) in data[..rows * WIDTH * 3].chunks_exact(3).enumerate() {
        // Capture before processing the first pixel outside the hair region.
        if pair && pixel == HAIR_ROWS * WIDTH {
            hair = Some(render(&sums, order.clone(), total));
        }
        if (0..3).map(|i| (rgb[i] as f64 - bg[i]).powi(2)).sum::<f64>() < 324. {
            continue;
        }
        let Some(key) = bucket(rgb) else { continue };
        let row = &mut sums[key];
        if row[0] == 0 {
            order.push(key);
        }
        row[0] += 1;
        for i in 0..3 {
            row[1 + i] += rgb[i] as usize;
        }
        total += 1;
    }
    let full = render(&sums, order, total);
    match hair {
        Some(top) => format!("{full}|{top}"),
        None => full,
    }
}

fn render(sums: &[[usize; 4]; 192], mut order: Vec<usize>, total: usize) -> String {
    order.sort_by_key(|&k| std::cmp::Reverse(sums[k][0]));
    order
        .into_iter()
        .take(3)
        .filter_map(|k| {
            let [n, r, g, b] = sums[k];
            (n * 100 >= 6 * total)
                .then(|| format!("#{:02X}{:02X}{:02X}:{n}:{total}", r / n, g / n, b / n))
        })
        .collect::<Vec<_>>()
        .join(",")
}

pub fn extract(data: &[u8]) -> String {
    extract_rows(data, HEIGHT, false)
}

pub fn extract_hair(data: &[u8]) -> String {
    extract_rows(data, HAIR_ROWS, false)
}

pub fn extract_pair(data: &[u8]) -> String {
    extract_rows(data, HEIGHT, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn image(fill: [u8; 3]) -> Vec<u8> {
        fill.iter()
            .copied()
            .cycle()
            .take(WIDTH * HEIGHT * 3)
            .collect()
    }

    fn set_px(buf: &mut [u8], x: usize, y: usize, rgb: [u8; 3]) {
        let i = (y * WIDTH + x) * 3;
        buf[i..i + 3].copy_from_slice(&rgb);
    }

    #[test]
    fn hair_uses_top_rows_and_keeps_denominator() {
        let mut buf = image([128, 128, 128]);
        for y in HAIR_ROWS..HEIGHT {
            for x in 0..WIDTH {
                set_px(&mut buf, x, y, [0, 255, 0]);
            }
        }
        set_px(&mut buf, 0, HEIGHT - 1, [128, 128, 128]);
        set_px(&mut buf, WIDTH - 1, HEIGHT - 1, [128, 128, 128]);
        for idx in 64..194 {
            let (y, x) = (idx / WIDTH, idx % WIDTH);
            set_px(&mut buf, x, y, [200, 0, 0]);
        }
        assert_eq!(extract_hair(&buf), "#C80000:130:130");
    }

    #[test]
    fn hair_background_uses_all_four_corners() {
        let mut buf = image([0, 0, 0]);
        for y in HAIR_ROWS..HEIGHT {
            for x in 0..WIDTH {
                set_px(&mut buf, x, y, [255, 255, 255]);
            }
        }
        assert_eq!(extract_hair(&buf), "#000000:2048:2048");
    }

    #[test]
    fn extract_still_counts_full_frame() {
        let mut buf = image([128, 128, 128]);
        for y in 0..HAIR_ROWS {
            for x in 0..WIDTH {
                set_px(&mut buf, x, y, [200, 0, 0]);
            }
        }
        for y in HAIR_ROWS..HEIGHT {
            for x in 0..WIDTH {
                set_px(&mut buf, x, y, [0, 0, 255]);
            }
        }
        for (x, y) in [
            (0, 0),
            (WIDTH - 1, 0),
            (0, HEIGHT - 1),
            (WIDTH - 1, HEIGHT - 1),
        ] {
            set_px(&mut buf, x, y, [128, 128, 128]);
        }
        assert_eq!(extract(&buf), "#0000FF:4094:6140,#C80000:2046:6140");
    }
}
