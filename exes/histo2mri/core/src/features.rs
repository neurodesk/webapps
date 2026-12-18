//! `features.py`: Sobel gradients, HOG, MIND and NGF, in float32 with the reference's operation
//! order. Transcendental functions are evaluated in float64 and rounded, which gives the
//! correctly rounded float32 value in all but vanishingly rare cases on every platform.

pub const CELL: usize = 8;
pub const BINS: usize = 18;
const HOG_EPS: f32 = 1e-6;

#[inline]
pub fn atan2f(y: f32, x: f32) -> f32 {
    (y as f64).atan2(x as f64) as f32
}
#[inline]
pub fn expf(x: f32) -> f32 {
    (x as f64).exp() as f32
}
#[inline]
pub fn logf(x: f32) -> f32 {
    (x as f64).ln() as f32
}

/// 3x3 Sobel (`F.conv2d(..., padding=1)`, zero padding) of an (h, w) image: (gx, gy).
pub fn sobel(img: &[f32], h: usize, w: usize, gx: &mut [f32], gy: &mut [f32]) {
    let at = |y: isize, x: isize| -> f32 {
        if y < 0 || x < 0 || y >= h as isize || x >= w as isize {
            0.0
        } else {
            img[y as usize * w + x as usize]
        }
    };
    for y in 0..h {
        for x in 0..w {
            let (yi, xi) = (y as isize, x as isize);
            let a00 = at(yi - 1, xi - 1);
            let a01 = at(yi - 1, xi);
            let a02 = at(yi - 1, xi + 1);
            let a10 = at(yi, xi - 1);
            let a12 = at(yi, xi + 1);
            let a20 = at(yi + 1, xi - 1);
            let a21 = at(yi + 1, xi);
            let a22 = at(yi + 1, xi + 1);
            gx[y * w + x] = -a00 + a02 - 2.0 * a10 + 2.0 * a12 - a20 + a22;
            gy[y * w + x] = -a00 - 2.0 * a01 - a02 + a20 + 2.0 * a21 + a22;
        }
    }
}

/// Per-pixel HOG votes of `_hog_from_unfolded`: masked magnitude, the two bins and weights.
#[derive(Debug, Clone, Default)]
pub struct HogVotes {
    pub w: usize,
    pub h: usize,
    pub b0: Vec<u8>,
    pub b1: Vec<u8>,
    /// mag * w0 and mag * w1 (float32 products, as scattered).
    pub v0: Vec<f32>,
    pub v1: Vec<f32>,
}

/// Bins and weights of one pixel.
#[inline]
pub fn hog_pixel(gx: f32, gy: f32, mask: bool) -> (u8, u8, f32, f32) {
    let two_pi = (2.0 * std::f64::consts::PI) as f32;
    let fac = (BINS as f64 / (2.0 * std::f64::consts::PI)) as f32;
    let t = gx * gx;
    let u = gy * gy;
    let mag = (t + u + HOG_EPS).sqrt() * if mask { 1.0 } else { 0.0 };
    let mut ang = atan2f(gy, gx) + two_pi;
    // torch.remainder for floats: fmod, then shift into the divisor's sign.
    let m = ang % two_pi;
    ang = if m != 0.0 && ((two_pi < 0.0) != (m < 0.0)) {
        m + two_pi
    } else {
        m
    };
    let bf = ang * fac;
    let fl = bf.floor();
    let b0 = ((fl as i64).rem_euclid(BINS as i64)) as u8;
    let w1 = bf - fl;
    let w0 = 1.0 - w1;
    let b1 = ((b0 as usize + 1) % BINS) as u8;
    (b0, b1, mag * w0, mag * w1)
}

impl HogVotes {
    /// Votes of a whole image from its gradients and mask.
    pub fn new(gx: &[f32], gy: &[f32], mask: &[bool], h: usize, w: usize) -> HogVotes {
        let n = h * w;
        let mut v = HogVotes {
            w,
            h,
            b0: vec![0; n],
            b1: vec![0; n],
            v0: vec![0.0; n],
            v1: vec![0.0; n],
        };
        for i in 0..n {
            let (b0, b1, a, b) = hog_pixel(gx[i], gy[i], mask[i]);
            v.b0[i] = b0;
            v.b1[i] = b1;
            v.v0[i] = a;
            v.v1[i] = b;
        }
        v
    }

    /// Histogram of the 8x8 cell with top-left (cy, cx): `scatter_add_` of the w0 votes in
    /// row-major order, then of the w1 votes.
    pub fn cell(&self, cy: usize, cx: usize, out: &mut [f32]) {
        out[..BINS].fill(0.0);
        for y in cy..cy + CELL {
            let r = y * self.w;
            for x in cx..cx + CELL {
                out[self.b0[r + x] as usize] += self.v0[r + x];
            }
        }
        for y in cy..cy + CELL {
            let r = y * self.w;
            for x in cx..cx + CELL {
                out[self.b1[r + x] as usize] += self.v1[r + x];
            }
        }
    }

    /// Unnormalised HOG of the patch with top-left (y0, x0): cell histograms concatenated.
    pub fn patch_raw(&self, y0: usize, x0: usize, patch: usize, out: &mut [f32]) {
        let nc = patch / CELL;
        for cy in 0..nc {
            for cx in 0..nc {
                let k = (cy * nc + cx) * BINS;
                self.cell(y0 + cy * CELL, x0 + cx * CELL, &mut out[k..k + BINS]);
            }
        }
    }
}

/// Whether the L2 norm of `F.normalize` accumulates with fused multiply-adds (set from the
/// parity check against the container's descriptors).
pub const NORM_FMA: bool = false;

/// The vectorised last-dimension L2 norm of ATen (`norm_two_reduce_step`, 16 float lanes on
/// AVX-512), in float32.
pub fn l2norm_lastdim(v: &[f32]) -> f32 {
    const LANES: usize = 16;
    let mut acc = [0f32; LANES];
    let full = v.len() - v.len() % LANES;
    let mut d = 0;
    while d < full {
        for l in 0..LANES {
            let x = v[d + l];
            acc[l] = if NORM_FMA {
                x.mul_add(x, acc[l])
            } else {
                acc[l] + x * x
            };
        }
        d += LANES;
    }
    let mut s = acc[0];
    for a in acc.iter().skip(1) {
        s += *a;
    }
    for &x in &v[full..] {
        s = if NORM_FMA { x.mul_add(x, s) } else { s + x * x };
    }
    s.sqrt()
}

/// `F.normalize(v, p=2, dim=-1, eps)` in place.
pub fn normalize_lastdim(v: &mut [f32], eps: f32) {
    let n = l2norm_lastdim(v).max(eps);
    for x in v.iter_mut() {
        *x /= n;
    }
}

/// float64-accumulated dot product rounded to float32 (stands in for BLAS sgemm / sum).
#[inline]
pub fn dot(a: &[f32], b: &[f32]) -> f32 {
    let mut s = 0f64;
    for (x, y) in a.iter().zip(b) {
        s += (*x as f64) * (*y as f64);
    }
    s as f32
}

/// HOG of one patch given its gradients and mask (`_hog_from_unfolded`, normalised, float32).
pub fn hog_patch(gx: &[f32], gy: &[f32], mask: &[bool], patch: usize, out: &mut [f32]) {
    let votes = HogVotes::new(gx, gy, mask, patch, patch);
    votes.patch_raw(0, 0, patch, out);
    normalize_lastdim(out, HOG_EPS);
}

pub fn hog_dim(patch: usize) -> usize {
    (patch / CELL) * (patch / CELL) * BINS
}

const MIND_OFFSETS: [(isize, isize); 8] = [
    (1, 0),
    (-1, 0),
    (0, 1),
    (0, -1),
    (1, 1),
    (1, -1),
    (-1, 1),
    (-1, -1),
];

/// `_mind_2d` (radius 2, dilation 1, reflect padding) of one p x p patch: (8, P) channel-major,
/// normalised over the channels per pixel. Independent of any mask.
pub fn mind_channels(img: &[f32], p: usize, out: &mut [f32]) {
    const RADIUS: isize = 2;
    let n = p * p;
    let refl = |i: isize| -> usize {
        let pi = p as isize;
        let r = if i < 0 {
            -i
        } else if i >= pi {
            2 * (pi - 1) - i
        } else {
            i
        };
        r as usize
    };
    let mut diff2 = vec![0f32; n];
    let mut ssd = vec![0f32; 8 * n];
    for (k, &(dy, dx)) in MIND_OFFSETS.iter().enumerate() {
        for y in 0..p {
            for x in 0..p {
                let s = img[refl(y as isize + dy) * p + refl(x as isize + dx)];
                let d = img[y * p + x] - s;
                diff2[y * p + x] = d * d;
            }
        }
        let dst = &mut ssd[k * n..(k + 1) * n];
        for y in 0..p as isize {
            for x in 0..p as isize {
                let mut sum = 0f32;
                for yy in (y - RADIUS).max(0)..(y + RADIUS + 1).min(p as isize) {
                    for xx in (x - RADIUS).max(0)..(x + RADIUS + 1).min(p as isize) {
                        sum += diff2[yy as usize * p + xx as usize];
                    }
                }
                dst[y as usize * p + x as usize] = sum / 25.0;
            }
        }
    }
    for i in 0..n {
        let mut s = 0f32;
        for k in 0..8 {
            s += ssd[k * n + i];
        }
        let var = (s / 8.0).max(1e-8);
        let mut d = [0f32; 8];
        let mut ss = 0f32;
        for k in 0..8 {
            d[k] = expf(-ssd[k * n + i] / var);
            ss += d[k] * d[k];
        }
        let nrm = ss.sqrt().max(1e-12);
        for k in 0..8 {
            out[k * n + i] = d[k] / nrm;
        }
    }
}

/// `_mind_desc_from_patch_batch` for one p x p patch: MIND channels, masked, then
/// L2-normalised over all 8 * p * p values (channel-major).
pub fn mind_patch(img: &[f32], mask: &[bool], p: usize, out: &mut [f32]) {
    let n = p * p;
    mind_channels(img, p, out);
    for k in 0..8 {
        for i in 0..n {
            out[k * n + i] *= if mask[i] { 1.0 } else { 0.0 };
        }
    }
    normalize_lastdim(&mut out[..8 * n], 1e-8);
}

/// `_pairwise_masked_hog_similarity` for one pair: gradients on the full patches (zero
/// padding at the patch border), HOG on the pair mask, cosine.
pub fn pair_hog_similarity(
    h_g: (&[f32], &[f32]),
    m_g: (&[f32], &[f32]),
    pair: &[bool],
    p: usize,
    scratch: &mut [f32],
    scratch2: &mut [f32],
) -> f32 {
    hog_patch(h_g.0, h_g.1, pair, p, scratch);
    hog_patch(m_g.0, m_g.1, pair, p, scratch2);
    sum_products(scratch, scratch2)
}

/// `(a * b).sum(dim=1)`: float32 products, summed (float64 accumulation, rounded).
pub fn sum_products(a: &[f32], b: &[f32]) -> f32 {
    let mut s = 0f64;
    for (x, y) in a.iter().zip(b) {
        s += (x * y) as f64;
    }
    s as f32
}

/// `_masked_minmax_normalize_patch_batch` for one patch.
pub fn masked_minmax(img: &[f32], mask: &[bool], out: &mut [f32]) {
    let any = mask.iter().any(|&m| m);
    let (mut mn, mut mx) = (f32::MAX, f32::MIN);
    for (v, &m) in img.iter().zip(mask) {
        if m || !any {
            mn = mn.min(*v);
            mx = mx.max(*v);
        }
    }
    let den = mx - mn + 1e-8;
    for i in 0..img.len() {
        let y = (img[i] - mn) / den;
        out[i] = y * if mask[i] { 1.0 } else { 0.0 };
    }
}

/// `_pairwise_masked_ngf_similarity` for one pair.
pub fn pair_ngf_similarity(h_img: &[f32], m_img: &[f32], pair: &[bool], p: usize) -> f32 {
    let n = p * p;
    let mut hn = vec![0f32; n];
    let mut mn = vec![0f32; n];
    masked_minmax(h_img, pair, &mut hn);
    masked_minmax(m_img, pair, &mut mn);
    let (mut ix, mut iy, mut jx, mut jy) =
        (vec![0f32; n], vec![0f32; n], vec![0f32; n], vec![0f32; n]);
    sobel(&hn, p, p, &mut ix, &mut iy);
    sobel(&mn, p, p, &mut jx, &mut jy);
    let mut s = 0f64;
    let mut cnt = 0f32;
    for i in 0..n {
        let dot = ix[i] * jx[i] + iy[i] * jy[i];
        let ni = ix[i] * ix[i] + iy[i] * iy[i];
        let nj = jx[i] * jx[i] + jy[i] * jy[i];
        let map = (dot * dot) / (ni * nj + 1e-8);
        let v = if pair[i] { 1.0f32 } else { 0.0 };
        s += (map * v) as f64;
        cnt += v;
    }
    (s as f32) / cnt.max(1.0)
}

/// `_norm01_torch`: min-max over the finite entries; non-finite entries become 0.
pub fn norm01(x: &[f32]) -> Vec<f32> {
    let fin: Vec<f32> = x.iter().cloned().filter(|v| v.is_finite()).collect();
    if fin.len() <= 1 {
        return vec![0.0; x.len()];
    }
    let mn = fin.iter().cloned().fold(f32::INFINITY, f32::min);
    let mx = fin.iter().cloned().fold(f32::NEG_INFINITY, f32::max);
    let den = mx - mn + 1e-8;
    x.iter()
        .map(|&v| if v.is_finite() { (v - mn) / den } else { 0.0 })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hog_is_unit_norm() {
        let p = 16;
        let img: Vec<f32> = (0..p * p)
            .map(|i| ((i * 7919) % 97) as f32 / 97.0)
            .collect();
        let mut gx = vec![0f32; p * p];
        let mut gy = vec![0f32; p * p];
        sobel(&img, p, p, &mut gx, &mut gy);
        let mask = vec![true; p * p];
        let mut d = vec![0f32; hog_dim(p)];
        hog_patch(&gx, &gy, &mask, p, &mut d);
        let n: f32 = d.iter().map(|v| v * v).sum();
        assert!((n - 1.0).abs() < 1e-5);
    }

    #[test]
    fn mind_is_unit_norm() {
        let p = 8;
        let img: Vec<f32> = (0..p * p).map(|i| ((i * 31) % 17) as f32 / 17.0).collect();
        let mask = vec![true; p * p];
        let mut d = vec![0f32; 8 * p * p];
        mind_patch(&img, &mask, p, &mut d);
        let n: f32 = d.iter().map(|v| v * v).sum();
        assert!((n - 1.0).abs() < 1e-5);
    }
}
