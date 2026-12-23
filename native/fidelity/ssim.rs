// Exact 7x7 SSIM for the 8-bit grayscale inputs used by fidelity_check.
// Maintain five integer-valued moments per column, then slide horizontally.
// At most 49 * 255^2, exactly representable in f64.
use std::slice;

fn reflect(i: isize, n: usize) -> usize {
    let k = i.unsigned_abs();
    if k < n {
        k
    } else {
        2 * n - k - 2
    }
}

fn add(dst: &mut [f64; 5], src: [f64; 5], sign: f64) {
    for i in 0..5 {
        dst[i] += sign * src[i];
    }
}

/// # Safety
/// Input arrays must be aligned and readable for h*w doubles. Output must
/// point to a disjoint writable array of the same length.
#[no_mangle]
pub unsafe extern "C" fn qq_ssim7_v1(
    a: *const f64,
    b: *const f64,
    out: *mut f64,
    h: usize,
    w: usize,
) -> i32 {
    if a.is_null()
        || b.is_null()
        || out.is_null()
        || h < 4
        || w < 4
        || w > 32768
        || h > 32768
        || h * w > 32 * 1024 * 1024
    {
        return -1;
    }
    let a = unsafe { slice::from_raw_parts(a, h * w) };
    let b = unsafe { slice::from_raw_parts(b, h * w) };
    let out = unsafe { slice::from_raw_parts_mut(out, h * w) };
    let mut cols = vec![[0.; 5]; w];
    for y in 0..h {
        let first = if y == 0 { -3 } else { y as isize - 4 };
        for k in first..=y as isize + 3 {
            if y > 0 && k != first && k != y as isize + 3 {
                continue;
            }
            let off = reflect(k, h) * w;
            let sign = if y > 0 && k == first { -1. } else { 1. };
            for (x, c) in cols.iter_mut().enumerate() {
                let u = a[off + x];
                let v = b[off + x];
                add(c, [u, v, u * u, v * v, u * v], sign);
            }
        }
        let mut sum = [0.; 5];
        for k in -3..=2 {
            add(&mut sum, cols[reflect(k, w)], 1.);
        }
        for x in 0..w {
            add(&mut sum, cols[reflect(x as isize + 3, w)], 1.);
            let [u, v, uu, vv, uv] = sum.map(|s| s / 49.);
            let c1 = (0.01_f64 * 255.).powi(2);
            let c2 = (0.03_f64 * 255.).powi(2);
            out[y * w + x] = (2. * u * v + c1) * (2. * (uv - u * v) + c2)
                / ((u * u + v * v + c1) * ((uu - u * u) + (vv - v * v) + c2) + 1e-12);
            add(&mut sum, cols[reflect(x as isize - 3, w)], -1.);
        }
    }
    0
}
/// Compute RGB channel means and mean chroma from Pillow RGB bytes.
/// # Safety
/// rgb must contain 3*n bytes. out must be disjoint and writable for 4 doubles.
#[no_mangle]
pub unsafe extern "C" fn qq_rgb_stats_v1(rgb: *const u8, n: usize, out: *mut f64) -> i32 {
    if rgb.is_null() || out.is_null() || n == 0 || n > 32 * 1024 * 1024 {
        return -1;
    }
    let pixels = unsafe { slice::from_raw_parts(rgb, 3 * n) };
    let mut sums = [0u64; 4];
    for pixel in pixels.chunks_exact(3) {
        let (r, g, b) = (pixel[0], pixel[1], pixel[2]);
        sums[0] += r as u64;
        sums[1] += g as u64;
        sums[2] += b as u64;
        sums[3] += (r.max(g).max(b) - r.min(g).min(b)) as u64;
    }
    let stats = unsafe { slice::from_raw_parts_mut(out, 4) };
    for i in 0..4 {
        stats[i] = sums[i] as f64 / n as f64;
    }
    0
}
