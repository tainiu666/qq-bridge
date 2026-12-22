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

// Only full-height, pre-resized RGB input. Stable ties follow first occurrence.
pub fn extract(data: &[u8]) -> String {
    let bg = [0, 1, 2].map(|k| {
        [0, 63, 95 * 64, 96 * 64 - 1]
            .iter()
            .map(|i| data[i * 3 + k] as f64)
            .sum::<f64>()
            / 4.
    });
    let mut sums = [[0usize; 4]; 192];
    let mut order = Vec::new();
    let mut total = 0;
    for rgb in data.chunks_exact(3) {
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
