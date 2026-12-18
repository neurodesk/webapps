//! `losses.py` (and the loss terms of `refine.py`) with hand-written adjoints: min-max
//! normalisation, masked SSIM, masked MIND, the first-fundamental-form rigidity terms, the
//! stay-inside-volume penalty and the soft dilated mask.
//!
//! Images are single-channel (h, w) row-major float64 buffers.

/// Normalised 1D Gaussian window of `win` taps (`_gaussian_kernel` is its outer product).
pub fn gauss1d(win: usize, sigma: f64, eps: f64) -> Vec<f64> {
    let half = (win / 2) as f64;
    let g: Vec<f64> = (0..win)
        .map(|i| {
            let x = (i as f64 - half) / sigma;
            (-0.5 * x * x).exp()
        })
        .collect();
    let s: f64 = g.iter().sum::<f64>() + eps;
    g.into_iter().map(|v| v / s).collect()
}

/// Zero-padded "same" correlation with the separable kernel k (x) k. k is symmetric, so this is
/// also its own adjoint.
pub fn conv_sep(img: &[f64], h: usize, w: usize, k: &[f64]) -> Vec<f64> {
    let r = (k.len() / 2) as isize;
    let mut tmp = vec![0.0; h * w];
    for y in 0..h {
        let row = &img[y * w..(y + 1) * w];
        let out = &mut tmp[y * w..(y + 1) * w];
        for (x, o) in out.iter_mut().enumerate() {
            let mut s = 0.0;
            for (j, &kv) in k.iter().enumerate() {
                let xx = x as isize + j as isize - r;
                if xx >= 0 && (xx as usize) < w {
                    s += kv * row[xx as usize];
                }
            }
            *o = s;
        }
    }
    let mut out = vec![0.0; h * w];
    for y in 0..h {
        for (j, &kv) in k.iter().enumerate() {
            let yy = y as isize + j as isize - r;
            if yy < 0 || yy as usize >= h {
                continue;
            }
            let src = &tmp[yy as usize * w..(yy as usize + 1) * w];
            let dst = &mut out[y * w..(y + 1) * w];
            for (d, &s) in dst.iter_mut().zip(src) {
                *d += kv * s;
            }
        }
    }
    out
}

// ---------------------------------------------------------------- min-max normalisation

/// State of `_norm01_t` for its adjoint.
pub struct Norm01 {
    pub mn: f64,
    pub mx: f64,
    pub den: f64,
    n_min: usize,
    n_max: usize,
}

/// `(x - min) / (max - min + 1e-8)`.
pub fn norm01(x: &[f64]) -> (Vec<f64>, Norm01) {
    let mn = x.iter().cloned().fold(f64::INFINITY, f64::min);
    let mx = x.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
    let den = mx - mn + 1e-8;
    let st = Norm01 {
        mn,
        mx,
        den,
        n_min: x.iter().filter(|&&v| v == mn).count(),
        n_max: x.iter().filter(|&&v| v == mx).count(),
    };
    (x.iter().map(|&v| (v - mn) / den).collect(), st)
}

/// Adjoint of `norm01`. The gradients of the minimum and the maximum are shared evenly among
/// the pixels that attain them, as `amin`/`amax` do.
pub fn norm01_backward(x: &[f64], st: &Norm01, g: &[f64]) -> Vec<f64> {
    let d2 = st.den * st.den;
    let (mut gmn, mut gmx) = (0.0, 0.0);
    for (&v, &gv) in x.iter().zip(g) {
        gmn += gv * (-1.0 / st.den + (v - st.mn) / d2);
        gmx += gv * (-(v - st.mn) / d2);
    }
    let a = gmn / st.n_min as f64;
    let b = gmx / st.n_max as f64;
    x.iter()
        .zip(g)
        .map(|(&v, &gv)| {
            let mut o = gv / st.den;
            if v == st.mn {
                o += a;
            }
            if v == st.mx {
                o += b;
            }
            o
        })
        .collect()
}

// ---------------------------------------------------------------- SSIM

/// The fixed half of `combined_masked_ssim_mind_loss`: the normalised histology and its
/// statistics, and the binarised mask.
pub struct SimilarityConst {
    pub h: usize,
    pub w: usize,
    pub k: Vec<f64>,
    pub hn: Vec<f64>,
    mu2: Vec<f64>,
    s22: Vec<f64>,
    pub m: Vec<f64>,
    pub msum: f64,
    mind_h: Mind,
}

impl SimilarityConst {
    /// `hist` is the histology on the canvas, `mask` the soft mask (pixels > 0.1 count).
    pub fn new(hist: &[f64], mask: &[f64], h: usize, w: usize) -> SimilarityConst {
        let k = gauss1d(11, 1.5, 0.0);
        let (hn, _) = norm01(hist);
        let mu2 = conv_sep(&hn, h, w, &k);
        let hh: Vec<f64> = hn.iter().map(|v| v * v).collect();
        let s22: Vec<f64> = conv_sep(&hh, h, w, &k)
            .iter()
            .zip(&mu2)
            .map(|(a, b)| a - b * b)
            .collect();
        let m: Vec<f64> = mask
            .iter()
            .map(|&v| if v > 0.1 { 1.0 } else { 0.0 })
            .collect();
        let msum = m.iter().sum();
        let mind_h = Mind::forward(&hn, h, w);
        SimilarityConst {
            h,
            w,
            k,
            hn,
            mu2,
            s22,
            m,
            msum,
            mind_h,
        }
    }
}

const C1: f64 = 0.01 * 0.01;
const C2: f64 = 0.03 * 0.03;
const EPS: f64 = 1e-8;

/// `L_ssim = 1 - sum(ssim_map * m) / (sum(m) + eps)` of the normalised MRI `wn` against the
/// normalised histology, and its gradient with respect to `wn`.
pub fn ssim_loss(c: &SimilarityConst, wn: &[f64], grad: bool) -> (f64, Option<Vec<f64>>) {
    let (h, w, k) = (c.h, c.w, &c.k);
    let mu1 = conv_sep(wn, h, w, k);
    let ww: Vec<f64> = wn.iter().map(|v| v * v).collect();
    let wh: Vec<f64> = wn.iter().zip(&c.hn).map(|(a, b)| a * b).collect();
    let s11 = conv_sep(&ww, h, w, k);
    let s12 = conv_sep(&wh, h, w, k);
    let n = h * w;
    let denom = c.msum + EPS;
    let mut acc = 0.0;
    let (mut g_mu1, mut g_s11, mut g_s12) = if grad {
        (vec![0.0; n], vec![0.0; n], vec![0.0; n])
    } else {
        (vec![], vec![], vec![])
    };
    for i in 0..n {
        let (m1, m2) = (mu1[i], c.mu2[i]);
        let sig1 = s11[i] - m1 * m1;
        let sig12 = s12[i] - m1 * m2;
        let a1 = 2.0 * m1 * m2 + C1;
        let a2 = 2.0 * sig12 + C2;
        let b1 = m1 * m1 + m2 * m2 + C1;
        let b2 = sig1 + c.s22[i] + C2;
        let d = b1 * b2 + EPS;
        let ssim = a1 * a2 / d;
        acc += ssim * c.m[i];
        if grad && c.m[i] != 0.0 {
            let gs = -c.m[i] / denom;
            let da1 = a2 / d;
            let da2 = a1 / d;
            let db1 = -a1 * a2 * b2 / (d * d);
            let db2 = -a1 * a2 * b1 / (d * d);
            g_mu1[i] = gs * (da1 * 2.0 * m2 + db1 * 2.0 * m1 - db2 * 2.0 * m1 - da2 * 2.0 * m2);
            g_s11[i] = gs * db2;
            g_s12[i] = gs * da2 * 2.0;
        }
    }
    let l = 1.0 - acc / denom;
    if !grad {
        return (l, None);
    }
    let a = conv_sep(&g_mu1, h, w, k);
    let b = conv_sep(&g_s11, h, w, k);
    let cc = conv_sep(&g_s12, h, w, k);
    let g = (0..n)
        .map(|i| a[i] + 2.0 * wn[i] * b[i] + c.hn[i] * cc[i])
        .collect();
    (l, Some(g))
}

// ---------------------------------------------------------------- MIND

const MIND_OFFS: [(isize, isize); 8] = [
    (-1, 0),
    (1, 0),
    (0, -1),
    (0, 1),
    (-1, -1),
    (-1, 1),
    (1, -1),
    (1, 1),
];

/// Forward state of `mind_descriptor_2d` (radius 1, dilation 1, sigma 0.8).
pub struct Mind {
    h: usize,
    w: usize,
    ssd: Vec<Vec<f64>>,
    argmin: Vec<u8>,
    v: Vec<f64>,
    e: Vec<Vec<f64>>,
    s: Vec<Vec<f64>>,
    mean: Vec<f64>,
    pub desc: Vec<Vec<f64>>,
    gk: Vec<f64>,
}

fn shift_src(y: usize, x: usize, dy: isize, dx: isize, h: usize, w: usize) -> usize {
    let yy = (y as isize - dy).clamp(0, h as isize - 1) as usize;
    let xx = (x as isize - dx).clamp(0, w as isize - 1) as usize;
    yy * w + xx
}

/// `F.avg_pool2d(kernel 3, stride 1, padding 1)` (zero padding, divisor 9). Symmetric, so also
/// its own adjoint.
fn box3(img: &[f64], h: usize, w: usize) -> Vec<f64> {
    let k = [1.0, 1.0, 1.0];
    conv_sep(img, h, w, &k)
        .into_iter()
        .map(|v| v / 9.0)
        .collect()
}

impl Mind {
    pub fn forward(img: &[f64], h: usize, w: usize) -> Mind {
        let n = h * w;
        let mut ssd = Vec::with_capacity(8);
        for &(dy, dx) in &MIND_OFFS {
            let mut d2 = vec![0.0; n];
            for y in 0..h {
                for x in 0..w {
                    let i = y * w + x;
                    let d = img[i] - img[shift_src(y, x, dy, dx, h, w)];
                    d2[i] = d * d;
                }
            }
            ssd.push(box3(&d2, h, w));
        }
        let mut argmin = vec![0u8; n];
        let mut v = vec![0.0; n];
        for i in 0..n {
            let mut best = 0;
            for c in 1..8 {
                if ssd[c][i] < ssd[best][i] {
                    best = c;
                }
            }
            argmin[i] = best as u8;
            v[i] = ssd[best][i] + EPS;
        }
        let e: Vec<Vec<f64>> = ssd
            .iter()
            .map(|s| s.iter().zip(&v).map(|(a, b)| (-(a / b)).exp()).collect())
            .collect();
        // sigma 0.8: win = max(3, 2 * round(2.4) + 1) = 5, kernel normalised with eps.
        let gk = gauss1d(5, 0.8, EPS);
        let s: Vec<Vec<f64>> = e.iter().map(|ec| conv_sep(ec, h, w, &gk)).collect();
        let mean: Vec<f64> = (0..n)
            .map(|i| s.iter().map(|sc| sc[i]).sum::<f64>() / 8.0)
            .collect();
        let desc = s
            .iter()
            .map(|sc| sc.iter().zip(&mean).map(|(a, m)| a / (m + EPS)).collect())
            .collect();
        Mind {
            h,
            w,
            ssd,
            argmin,
            v,
            e,
            s,
            mean,
            desc,
            gk,
        }
    }

    /// Adjoint: gradient of the image from the gradient of the descriptor.
    pub fn backward(&self, img: &[f64], gdesc: &[Vec<f64>]) -> Vec<f64> {
        let (h, w) = (self.h, self.w);
        let n = h * w;
        // desc = s / (mean + eps)
        let mut g_mean = vec![0.0; n];
        for c in 0..8 {
            for i in 0..n {
                let me = self.mean[i] + EPS;
                g_mean[i] -= gdesc[c][i] * self.s[c][i] / (me * me);
            }
        }
        let mut g_ssd: Vec<Vec<f64>> = vec![vec![0.0; n]; 8];
        let mut g_v = vec![0.0; n];
        for c in 0..8 {
            let gs: Vec<f64> = (0..n)
                .map(|i| gdesc[c][i] / (self.mean[i] + EPS) + g_mean[i] / 8.0)
                .collect();
            let ge = conv_sep(&gs, h, w, &self.gk);
            for i in 0..n {
                let t = ge[i] * self.e[c][i];
                g_ssd[c][i] -= t / self.v[i];
                g_v[i] += t * self.ssd[c][i] / (self.v[i] * self.v[i]);
            }
        }
        for i in 0..n {
            g_ssd[self.argmin[i] as usize][i] += g_v[i];
        }
        let mut g = vec![0.0; n];
        for (c, &(dy, dx)) in MIND_OFFS.iter().enumerate() {
            let gd2 = box3(&g_ssd[c], h, w);
            for y in 0..h {
                for x in 0..w {
                    let i = y * w + x;
                    let j = shift_src(y, x, dy, dx, h, w);
                    let t = 2.0 * (img[i] - img[j]) * gd2[i];
                    g[i] += t;
                    g[j] -= t;
                }
            }
        }
        g
    }
}

/// `masked_mind_loss(wn, hn, m)` and its gradient with respect to `wn`.
pub fn mind_loss(c: &SimilarityConst, wn: &[f64], grad: bool) -> (f64, Option<Vec<f64>>) {
    let n = c.h * c.w;
    let d1 = Mind::forward(wn, c.h, c.w);
    let denom = c.msum + EPS;
    let mut acc = 0.0;
    for i in 0..n {
        if c.m[i] == 0.0 {
            continue;
        }
        let mut s = 0.0;
        for k in 0..8 {
            s += (d1.desc[k][i] - c.mind_h.desc[k][i]).abs();
        }
        acc += s / 8.0 * c.m[i];
    }
    let l = acc / denom;
    if !grad {
        return (l, None);
    }
    let gdesc: Vec<Vec<f64>> = (0..8)
        .map(|k| {
            (0..n)
                .map(|i| {
                    let d = d1.desc[k][i] - c.mind_h.desc[k][i];
                    let sg = if d > 0.0 {
                        1.0
                    } else if d < 0.0 {
                        -1.0
                    } else {
                        0.0
                    };
                    c.m[i] / denom / 8.0 * sg
                })
                .collect()
        })
        .collect();
    (l, Some(d1.backward(wn, &gdesc)))
}

// ---------------------------------------------------------------- geometry terms

/// Central differences (Su along columns, Sv along rows), one-sided at the borders.
pub fn central_diff(s: &[[f64; 3]], h: usize, w: usize) -> (Vec<[f64; 3]>, Vec<[f64; 3]>) {
    let mut su = vec![[0.0; 3]; h * w];
    let mut sv = vec![[0.0; 3]; h * w];
    for y in 0..h {
        for x in 0..w {
            let i = y * w + x;
            let (a, b, f) = if x == 0 {
                (i, i + 1, 1.0)
            } else if x == w - 1 {
                (i - 1, i, 1.0)
            } else {
                (i - 1, i + 1, 0.5)
            };
            let (c, d, g) = if y == 0 {
                (i, i + w, 1.0)
            } else if y == h - 1 {
                (i - w, i, 1.0)
            } else {
                (i - w, i + w, 0.5)
            };
            for k in 0..3 {
                su[i][k] = (s[b][k] - s[a][k]) * f;
                sv[i][k] = (s[d][k] - s[c][k]) * g;
            }
        }
    }
    (su, sv)
}

fn central_diff_adjoint(gu: &[[f64; 3]], gv: &[[f64; 3]], h: usize, w: usize) -> Vec<[f64; 3]> {
    let mut g = vec![[0.0; 3]; h * w];
    for y in 0..h {
        for x in 0..w {
            let i = y * w + x;
            let (a, b, f) = if x == 0 {
                (i, i + 1, 1.0)
            } else if x == w - 1 {
                (i - 1, i, 1.0)
            } else {
                (i - 1, i + 1, 0.5)
            };
            let (c, d, s) = if y == 0 {
                (i, i + w, 1.0)
            } else if y == h - 1 {
                (i - w, i, 1.0)
            } else {
                (i - w, i + w, 0.5)
            };
            for k in 0..3 {
                g[b][k] += gu[i][k] * f;
                g[a][k] -= gu[i][k] * f;
                g[d][k] += gv[i][k] * s;
                g[c][k] -= gv[i][k] * s;
            }
        }
    }
    g
}

fn dot3(a: &[f64; 3], b: &[f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

/// `first_fundamental_form(xyz_norm, dims)`.
pub fn first_fundamental_form(
    xyz: &[[f64; 3]],
    dims: [f64; 3],
    h: usize,
    w: usize,
) -> (Vec<f64>, Vec<f64>, Vec<f64>) {
    let s: Vec<[f64; 3]> = xyz
        .iter()
        .map(|p| [p[0] * dims[0], p[1] * dims[1], p[2] * dims[2]])
        .collect();
    let (su, sv) = central_diff(&s, h, w);
    (
        su.iter().map(|a| dot3(a, a)).collect(),
        su.iter().zip(&sv).map(|(a, b)| dot3(a, b)).collect(),
        sv.iter().map(|b| dot3(b, b)).collect(),
    )
}

/// The base metric and the per-pixel weight of the rigidity terms (`_rigidity_terms`).
pub struct Rigidity {
    pub h: usize,
    pub w: usize,
    pub dims: [f64; 3],
    e0: Vec<f64>,
    f0: Vec<f64>,
    g0: Vec<f64>,
    area0: Vec<f64>,
    area0_sq: Vec<f64>,
    pub weight: Vec<f64>,
    pub wsum: f64,
}

impl Rigidity {
    pub fn new(
        base: &[[f64; 3]],
        dims: [f64; 3],
        weight: Vec<f64>,
        h: usize,
        w: usize,
    ) -> Rigidity {
        let (e0, f0, g0) = first_fundamental_form(base, dims, h, w);
        let area0_sq: Vec<f64> = (0..h * w)
            .map(|i| (e0[i] * g0[i] - f0[i] * f0[i]).max(1e-12))
            .collect();
        let area0 = area0_sq.iter().map(|v| v.sqrt()).collect();
        let wsum = weight.iter().sum::<f64>().max(1e-8);
        Rigidity {
            h,
            w,
            dims,
            e0,
            f0,
            g0,
            area0,
            area0_sq,
            weight,
            wsum,
        }
    }

    /// (L_area, L_shape) and, if asked, the gradient of `la * L_area + ls * L_shape` with respect
    /// to the sheet. L_shape is only evaluated when `ls > 0` (as the reference).
    pub fn terms(
        &self,
        xyz: &[[f64; 3]],
        la: f64,
        ls: f64,
        grad: bool,
    ) -> (f64, f64, Option<Vec<[f64; 3]>>) {
        let (h, w, dims) = (self.h, self.w, self.dims);
        let s: Vec<[f64; 3]> = xyz
            .iter()
            .map(|p| [p[0] * dims[0], p[1] * dims[1], p[2] * dims[2]])
            .collect();
        let (su, sv) = central_diff(&s, h, w);
        let n = h * w;
        let (mut l_area, mut l_shape) = (0.0, 0.0);
        let (mut gsu, mut gsv) = if grad {
            (vec![[0.0; 3]; n], vec![[0.0; 3]; n])
        } else {
            (vec![], vec![])
        };
        for i in 0..n {
            let wi = self.weight[i];
            let e = dot3(&su[i], &su[i]);
            let f = dot3(&su[i], &sv[i]);
            let g = dot3(&sv[i], &sv[i]);
            let det = e * g - f * f;
            let area = det.max(1e-12).sqrt();
            let r = (area / self.area0[i]).ln();
            l_area += wi * r * r;
            let shape = if ls > 0.0 {
                let (de, df, dg) = (e - self.e0[i], f - self.f0[i], g - self.g0[i]);
                let v = (de * de + 2.0 * df * df + dg * dg) / self.area0_sq[i];
                l_shape += wi * v;
                Some((de, df, dg))
            } else {
                None
            };
            if grad && wi != 0.0 {
                let (mut ge, mut gf, mut gg) = (0.0, 0.0, 0.0);
                if det >= 1e-12 {
                    let g_area = la * 2.0 * wi * r / self.wsum / area;
                    let g_det = g_area / (2.0 * area);
                    ge += g_det * g;
                    gg += g_det * e;
                    gf += g_det * (-2.0 * f);
                }
                if let Some((de, df, dg)) = shape {
                    let k = ls * wi / self.wsum / self.area0_sq[i];
                    ge += k * 2.0 * de;
                    gf += k * 4.0 * df;
                    gg += k * 2.0 * dg;
                }
                for c in 0..3 {
                    gsu[i][c] = 2.0 * ge * su[i][c] + gf * sv[i][c];
                    gsv[i][c] = 2.0 * gg * sv[i][c] + gf * su[i][c];
                }
            }
        }
        l_area /= self.wsum;
        l_shape /= self.wsum;
        if !grad {
            return (l_area, l_shape, None);
        }
        let gs = central_diff_adjoint(&gsu, &gsv, h, w);
        let gx = gs
            .iter()
            .map(|p| [p[0] * dims[0], p[1] * dims[1], p[2] * dims[2]])
            .collect();
        (l_area, l_shape, Some(gx))
    }
}

/// `sheet_inside_volume_penalty` and its gradient.
pub fn sheet_penalty(xyz: &[[f64; 3]], grad: bool) -> (f64, Option<Vec<[f64; 3]>>) {
    let n = (xyz.len() * 3) as f64;
    let mut l = 0.0;
    let mut g = if grad {
        vec![[0.0; 3]; xyz.len()]
    } else {
        vec![]
    };
    for (i, p) in xyz.iter().enumerate() {
        for c in 0..3 {
            let v = p[c];
            let o = if v < 0.0 {
                v
            } else if v > 1.0 {
                v - 1.0
            } else {
                0.0
            };
            l += o * o;
            if grad {
                g[i][c] = 2.0 * o / n;
            }
        }
    }
    (l / n, if grad { Some(g) } else { None })
}

/// `(a^2 * (1 - mask_soft)).mean()` and its gradient with respect to a.
pub fn out_penalty(a: &[f64], mask_soft: &[f64], grad: bool) -> (f64, Option<Vec<f64>>) {
    let n = a.len() as f64;
    let l = a
        .iter()
        .zip(mask_soft)
        .map(|(v, m)| v * v * (1.0 - m))
        .sum::<f64>()
        / n;
    let g = grad.then(|| {
        a.iter()
            .zip(mask_soft)
            .map(|(v, m)| 2.0 * v * (1.0 - m) / n)
            .collect()
    });
    (l, g)
}

/// `make_soft_dilated_mask(mask, dilate_px, blur_ks, 1 pass)`, float32 as the reference
/// (the window sums are exact integers, divided by blur_ks^2).
pub fn soft_dilated_mask(mask: &[f32], h: usize, w: usize, dilate: usize, blur: usize) -> Vec<f32> {
    let m: Vec<bool> = mask.iter().map(|&v| v > 0.5).collect();
    // Max pool (2 dilate + 1), separable.
    let mut t = vec![false; h * w];
    for y in 0..h {
        for x in 0..w {
            let lo = x.saturating_sub(dilate);
            let hi = (x + dilate).min(w - 1);
            t[y * w + x] = (lo..=hi).any(|xx| m[y * w + xx]);
        }
    }
    let mut d = vec![false; h * w];
    for y in 0..h {
        let lo = y.saturating_sub(dilate);
        let hi = (y + dilate).min(h - 1);
        for x in 0..w {
            d[y * w + x] = (lo..=hi).any(|yy| t[yy * w + x]);
        }
    }
    let blur = if blur % 2 == 0 { blur + 1 } else { blur };
    if blur <= 1 {
        return d.iter().map(|&b| b as u8 as f32).collect();
    }
    let r = blur / 2;
    let mut rows = vec![0u32; h * w];
    for y in 0..h {
        for x in 0..w {
            let lo = x.saturating_sub(r);
            let hi = (x + r).min(w - 1);
            rows[y * w + x] = (lo..=hi).filter(|&xx| d[y * w + xx]).count() as u32;
        }
    }
    let div = (blur * blur) as f32;
    let mut out = vec![0f32; h * w];
    for y in 0..h {
        let lo = y.saturating_sub(r);
        let hi = (y + r).min(h - 1);
        for x in 0..w {
            let s: u32 = (lo..=hi).map(|yy| rows[yy * w + x]).sum();
            out[y * w + x] = (s as f32 / div).clamp(0.0, 1.0);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn img(h: usize, w: usize, seed: u64) -> Vec<f64> {
        let mut s = seed;
        (0..h * w)
            .map(|i| {
                s = s
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add(1442695040888963407);
                let r = (s >> 33) as f64 / (1u64 << 31) as f64;
                let (y, x) = ((i / w) as f64, (i % w) as f64);
                0.5 + 0.3 * (0.4 * x).sin() * (0.3 * y).cos() + 0.1 * r
            })
            .collect()
    }

    fn check_fd(f: &dyn Fn(&[f64]) -> f64, x: &[f64], g: &[f64], tol: f64) {
        let gmax = g.iter().fold(0.0f64, |m, v| m.max(v.abs()));
        let mut worst: f64 = 0.0;
        for i in (0..x.len()).step_by(7) {
            if g[i].abs() < 1e-3 * gmax {
                continue;
            }
            let e = 1e-6;
            let mut p = x.to_vec();
            p[i] += e;
            let mut m = x.to_vec();
            m[i] -= e;
            let fd = (f(&p) - f(&m)) / (2.0 * e);
            worst = worst.max((fd - g[i]).abs() / g[i].abs());
        }
        assert!(worst < tol, "worst rel {worst}");
    }

    #[test]
    fn ssim_gradient_matches_fd() {
        let (h, w) = (23, 29);
        let hist = img(h, w, 1);
        let mut mask = vec![1.0; h * w];
        mask[..40].iter_mut().for_each(|v| *v = 0.05);
        let c = SimilarityConst::new(&hist, &mask, h, w);
        let x = img(h, w, 7);
        let (_, g) = ssim_loss(&c, &x, true);
        check_fd(&|v| ssim_loss(&c, v, false).0, &x, &g.unwrap(), 1e-5);
    }

    #[test]
    fn mind_gradient_matches_fd() {
        let (h, w) = (19, 21);
        let hist = img(h, w, 3);
        let mask = vec![1.0; h * w];
        let c = SimilarityConst::new(&hist, &mask, h, w);
        let x = img(h, w, 11);
        let (_, g) = mind_loss(&c, &x, true);
        check_fd(&|v| mind_loss(&c, v, false).0, &x, &g.unwrap(), 1e-4);
    }

    #[test]
    fn norm01_gradient_matches_fd() {
        let x = img(7, 9, 5);
        let wts = img(7, 9, 9);
        let f = |v: &[f64]| {
            norm01(v)
                .0
                .iter()
                .zip(&wts)
                .map(|(a, b)| a * b)
                .sum::<f64>()
        };
        let (_, st) = norm01(&x);
        let g = norm01_backward(&x, &st, &wts);
        check_fd(&f, &x, &g, 1e-6);
    }

    #[test]
    fn rigidity_gradient_matches_fd() {
        let (h, w) = (11, 13);
        let base: Vec<[f64; 3]> = (0..h * w)
            .map(|i| {
                let (y, x) = ((i / w) as f64, (i % w) as f64);
                [x / 50.0, y / 40.0, 0.5 + 0.01 * (0.3 * x).sin()]
            })
            .collect();
        let wts: Vec<f64> = (0..h * w)
            .map(|i| 0.5 + 0.5 * ((i % 5) as f64 / 4.0))
            .collect();
        let r = Rigidity::new(&base, [49.0, 39.0, 29.0], wts, h, w);
        let sheet: Vec<f64> = base
            .iter()
            .enumerate()
            .flat_map(|(i, p)| {
                let t = i as f64;
                [
                    p[0] + 0.002 * (0.7 * t).sin(),
                    p[1] + 0.001 * (0.3 * t).cos(),
                    p[2] + 0.003 * (0.11 * t).sin(),
                ]
            })
            .collect();
        let as3 =
            |v: &[f64]| -> Vec<[f64; 3]> { v.chunks(3).map(|c| [c[0], c[1], c[2]]).collect() };
        for &(la, ls) in &[(2.0, 0.0), (1.0, 0.5)] {
            let (_, _, g) = r.terms(&as3(&sheet), la, ls, true);
            let g: Vec<f64> = g.unwrap().into_iter().flatten().collect();
            let f = |v: &[f64]| {
                let (a, s, _) = r.terms(&as3(v), la, ls, false);
                la * a + ls * s
            };
            check_fd(&f, &sheet, &g, 1e-5);
        }
    }

    #[test]
    fn soft_mask_of_ones_falls_off_at_the_border() {
        let (h, w) = (30, 40);
        let m = soft_dilated_mask(&vec![1.0; h * w], h, w, 8, 11);
        assert_eq!(m[15 * w + 20], 1.0);
        assert_eq!(m[0], 36.0f32 / 121.0);
    }
}
