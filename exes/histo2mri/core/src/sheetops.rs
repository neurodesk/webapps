//! Differentiable sampling operators of the curved-sheet refinement (`refine.py`,
//! `sampling.py`), each with a hand-written adjoint:
//!
//! - `grid_sample_2d_det` (bilinear, border, align_corners=True) and the scaling-and-squaring
//!   integration and composition built on it (`_scaling_and_squaring_2d`, `_compose_disp_2d`);
//! - the supersampled base-surface lookup of `_resample_surface`: `F.interpolate(base, scale 32,
//!   bicubic, align_corners=True)`, the per-pixel normal renormalisation, then
//!   `F.grid_sample(bilinear, border, align_corners=True)`. The 32x image (about 34 million
//!   pixels per channel on a 177 x 189 canvas) is never materialised: the four fine pixels a query
//!   needs are evaluated on demand from the canvas-resolution base;
//! - `sample_mri_on_sheet` (trilinear, border, with the nearest/zeros mask) and
//!   `sample_mri_cubic_3d` (Catmull-Rom, border), with coordinate derivatives.
//!
//! Index decisions (floors, clamps, gradient masks at the borders) follow the reference kernels:
//! `torch.clamp` passes the gradient on the closed interval, ATen's grid sampler treats the
//! border itself as outside for the gradient.

/// Taps of one bilinear lookup on an (h, w) grid with border padding (`grid_sample_2d_det`).
#[derive(Debug, Clone, Copy)]
pub struct Bil {
    /// Flat pixel index of each tap, or `usize::MAX` when the tap is outside the image.
    pub idx: [usize; 4],
    pub w: [f64; 4],
    /// d w / d ix and d w / d iy.
    pub dwx: [f64; 4],
    pub dwy: [f64; 4],
    /// d ix / d gx and d iy / d gy (zero where the clamp is active).
    pub sx: f64,
    pub sy: f64,
}

/// `grid_sample_2d_det` taps at grid point (gx, gy) in [-1, 1] units.
#[inline]
pub fn det_bil(gx: f64, gy: f64, h: usize, w: usize) -> Bil {
    let wm = (w - 1) as f64;
    let hm = (h - 1) as f64;
    let ixr = (gx + 1.0) * 0.5 * wm;
    let iyr = (gy + 1.0) * 0.5 * hm;
    let sx = if (0.0..=wm).contains(&ixr) {
        0.5 * wm
    } else {
        0.0
    };
    let sy = if (0.0..=hm).contains(&iyr) {
        0.5 * hm
    } else {
        0.0
    };
    let ix = ixr.clamp(0.0, wm);
    let iy = iyr.clamp(0.0, hm);
    let x0 = ix.floor();
    let y0 = iy.floor();
    let wx = ix - x0;
    let wy = iy - y0;
    let (x0, y0) = (x0 as usize, y0 as usize);
    let tap = |x: usize, y: usize| {
        if x < w && y < h {
            y * w + x
        } else {
            usize::MAX
        }
    };
    let idx = [
        tap(x0, y0),
        tap(x0 + 1, y0),
        tap(x0, y0 + 1),
        tap(x0 + 1, y0 + 1),
    ];
    let mut b = Bil {
        idx,
        w: [
            (1.0 - wx) * (1.0 - wy),
            wx * (1.0 - wy),
            (1.0 - wx) * wy,
            wx * wy,
        ],
        dwx: [-(1.0 - wy), 1.0 - wy, -wy, wy],
        dwy: [-(1.0 - wx), -wx, 1.0 - wx, wx],
        sx,
        sy,
    };
    for t in 0..4 {
        if idx[t] == usize::MAX {
            b.w[t] = 0.0;
            b.dwx[t] = 0.0;
            b.dwy[t] = 0.0;
        }
    }
    b
}

/// Value of a 2-channel image at the taps.
#[inline]
pub fn bil_value(b: &Bil, img: &[[f64; 2]]) -> [f64; 2] {
    let mut o = [0.0; 2];
    for t in 0..4 {
        if b.w[t] != 0.0 {
            let v = img[b.idx[t]];
            o[0] += b.w[t] * v[0];
            o[1] += b.w[t] * v[1];
        }
    }
    o
}

/// Gradient of the grid point (gx, gy) from the output gradient `g` (both channels).
#[inline]
pub fn bil_grid_grad(b: &Bil, img: &[[f64; 2]], g: [f64; 2]) -> [f64; 2] {
    let (mut dx, mut dy) = (0.0, 0.0);
    for t in 0..4 {
        if b.idx[t] == usize::MAX {
            continue;
        }
        let v = img[b.idx[t]];
        let gv = g[0] * v[0] + g[1] * v[1];
        dx += b.dwx[t] * gv;
        dy += b.dwy[t] * gv;
    }
    [dx * b.sx, dy * b.sy]
}

/// Scatter the output gradient `g` onto the image taps.
#[inline]
pub fn bil_scatter(b: &Bil, gimg: &mut [[f64; 2]], g: [f64; 2]) {
    for t in 0..4 {
        if b.w[t] != 0.0 {
            let q = &mut gimg[b.idx[t]];
            q[0] += b.w[t] * g[0];
            q[1] += b.w[t] * g[1];
        }
    }
}

/// Record of a scaling-and-squaring integration, for its adjoint.
pub struct SsTape {
    pub h: usize,
    pub w: usize,
    pub n_steps: u32,
    /// Input displacement of each squaring step.
    d: Vec<Vec<[f64; 2]>>,
    b: Vec<Vec<Bil>>,
}

/// `_scaling_and_squaring_2d(v, n_steps)`: `d = v / 2^n`, then n times
/// `d = d + grid_sample_2d_det(d, id + d)`. Returns the displacement and, if asked, the tape.
pub fn scaling_and_squaring(
    v: &[[f64; 2]],
    gid: &[[f64; 2]],
    h: usize,
    w: usize,
    n_steps: u32,
    tape: bool,
) -> (Vec<[f64; 2]>, Option<SsTape>) {
    let s = (1u64 << n_steps) as f64;
    let mut d: Vec<[f64; 2]> = v.iter().map(|p| [p[0] / s, p[1] / s]).collect();
    let mut t = SsTape {
        h,
        w,
        n_steps,
        d: vec![],
        b: vec![],
    };
    for _ in 0..n_steps {
        let bils: Vec<Bil> = d
            .iter()
            .zip(gid)
            .map(|(p, g)| det_bil(g[0] + p[0], g[1] + p[1], h, w))
            .collect();
        let next: Vec<[f64; 2]> = d
            .iter()
            .zip(&bils)
            .map(|(p, b)| {
                let s = bil_value(b, &d);
                [p[0] + s[0], p[1] + s[1]]
            })
            .collect();
        if tape {
            t.d.push(std::mem::replace(&mut d, next));
            t.b.push(bils);
        } else {
            d = next;
        }
    }
    (d, if tape { Some(t) } else { None })
}

/// Adjoint of `scaling_and_squaring`: gradient of v from the gradient of the displacement.
pub fn scaling_and_squaring_backward(t: &SsTape, g_out: &[[f64; 2]]) -> Vec<[f64; 2]> {
    let mut g = g_out.to_vec();
    for k in (0..t.d.len()).rev() {
        let d = &t.d[k];
        let bils = &t.b[k];
        let mut gin = g.clone();
        for (p, b) in bils.iter().enumerate() {
            let gp = g[p];
            if gp[0] == 0.0 && gp[1] == 0.0 {
                continue;
            }
            bil_scatter(b, &mut gin, gp);
            let gg = bil_grid_grad(b, d, gp);
            gin[p][0] += gg[0];
            gin[p][1] += gg[1];
        }
        g = gin;
    }
    let s = (1u64 << t.n_steps) as f64;
    g.iter().map(|p| [p[0] / s, p[1] / s]).collect()
}

/// `_compose_disp_2d(base, extra)` = base + grid_sample_2d_det(extra, base). Returns the grid
/// and the taps (for either adjoint).
pub fn compose(
    base: &[[f64; 2]],
    extra: &[[f64; 2]],
    h: usize,
    w: usize,
) -> (Vec<[f64; 2]>, Vec<Bil>) {
    let bils: Vec<Bil> = base.iter().map(|g| det_bil(g[0], g[1], h, w)).collect();
    let out = base
        .iter()
        .zip(&bils)
        .map(|(g, b)| {
            let s = bil_value(b, extra);
            [g[0] + s[0], g[1] + s[1]]
        })
        .collect();
    (out, bils)
}

/// Adjoint of `compose` with respect to the base grid (extra fixed).
pub fn compose_backward_base(
    bils: &[Bil],
    extra: &[[f64; 2]],
    g_out: &[[f64; 2]],
) -> Vec<[f64; 2]> {
    g_out
        .iter()
        .zip(bils)
        .map(|(g, b)| {
            let gg = bil_grid_grad(b, extra, *g);
            [g[0] + gg[0], g[1] + gg[1]]
        })
        .collect()
}

/// Adjoint of `compose` with respect to the extra displacement (base fixed).
pub fn compose_backward_extra(bils: &[Bil], g_out: &[[f64; 2]], n: usize) -> Vec<[f64; 2]> {
    let mut ge = vec![[0.0; 2]; n];
    for (g, b) in g_out.iter().zip(bils) {
        bil_scatter(b, &mut ge, *g);
    }
    ge
}

// ---------------------------------------------------------------- supersampled base surface

/// Taps of one output index of `F.interpolate(mode="bicubic", align_corners=True)` (ATen's
/// `HelperInterpCubic`, A = -0.75, indices clamped to the input), float32 weights.
fn cubic_axis(in_size: usize, out_size: usize) -> Vec<([u32; 4], [f32; 4])> {
    let scale = if out_size > 1 {
        (in_size as f32 - 1.0) / (out_size as f32 - 1.0)
    } else {
        0.0
    };
    const A: f32 = -0.75;
    let cc1 = |x: f32| ((A + 2.0) * x - (A + 3.0)) * x * x + 1.0;
    let cc2 = |x: f32| ((A * x - 5.0 * A) * x + 8.0 * A) * x - 4.0 * A;
    (0..out_size)
        .map(|i| {
            let real = scale * i as f32;
            let i0 = (real.floor() as i64).min(in_size as i64 - 1);
            let t = (real - i0 as f32).clamp(0.0, 1.0);
            let x2 = 1.0 - t;
            let w = [cc2(t + 1.0), cc1(t), cc1(x2), cc2(x2 + 1.0)];
            let mut idx = [0u32; 4];
            for (j, v) in idx.iter_mut().enumerate() {
                *v = (i0 - 1 + j as i64).clamp(0, in_size as i64 - 1) as u32;
            }
            (idx, w)
        })
        .collect()
}

/// Result of one base-surface lookup: position, normal (before the final renormalisation) and
/// their derivatives with respect to the grid point (gx, gy).
#[derive(Debug, Clone, Copy, Default)]
pub struct BaseLook {
    pub xyz: [f64; 3],
    pub n: [f64; 3],
    pub dxyz: [[f64; 3]; 2],
    pub dn: [[f64; 3]; 2],
}

/// The base sheet and its unit normal, supersampled `factor` times on demand.
pub struct BaseSurface {
    pub h: usize,
    pub w: usize,
    pub hs: usize,
    pub ws: usize,
    xyz: Vec<[f64; 3]>,
    n0: Vec<[f64; 3]>,
    tx: Vec<([u32; 4], [f64; 4])>,
    ty: Vec<([u32; 4], [f64; 4])>,
    scale_x: f64,
    scale_y: f64,
}

impl BaseSurface {
    pub fn new(
        xyz: &[[f32; 3]],
        n0: &[[f32; 3]],
        h: usize,
        w: usize,
        factor: usize,
    ) -> BaseSurface {
        let (hs, ws) = (h * factor, w * factor);
        let widen = |v: Vec<([u32; 4], [f32; 4])>| -> Vec<([u32; 4], [f64; 4])> {
            v.into_iter()
                .map(|(i, w)| (i, w.map(|x| x as f64)))
                .collect()
        };
        BaseSurface {
            h,
            w,
            hs,
            ws,
            xyz: xyz.iter().map(|p| p.map(|x| x as f64)).collect(),
            n0: n0.iter().map(|p| p.map(|x| x as f64)).collect(),
            tx: widen(cubic_axis(w, ws)),
            ty: widen(cubic_axis(h, hs)),
            scale_x: ((ws - 1) as f32 / 2.0) as f64,
            scale_y: ((hs - 1) as f32 / 2.0) as f64,
        }
    }

    /// Fine pixel (X, Y) of the supersampled position and (renormalised) normal.
    #[inline]
    pub fn fine(&self, fx: usize, fy: usize) -> ([f64; 3], [f64; 3]) {
        let (ix, wx) = &self.tx[fx];
        let (iy, wy) = &self.ty[fy];
        let mut p = [0.0; 3];
        let mut n = [0.0; 3];
        for i in 0..4 {
            let row = iy[i] as usize * self.w;
            let (mut rp, mut rn) = ([0.0; 3], [0.0; 3]);
            for j in 0..4 {
                let k = row + ix[j] as usize;
                let a = wx[j];
                let (q, m) = (&self.xyz[k], &self.n0[k]);
                rp[0] += a * q[0];
                rp[1] += a * q[1];
                rp[2] += a * q[2];
                rn[0] += a * m[0];
                rn[1] += a * m[1];
                rn[2] += a * m[2];
            }
            for c in 0..3 {
                p[c] += wy[i] * rp[c];
                n[c] += wy[i] * rn[c];
            }
        }
        let nn = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt() + 1e-8;
        (p, [n[0] / nn, n[1] / nn, n[2] / nn])
    }

    /// `F.grid_sample(fine, grid, bilinear, border, align_corners=True)` at (gx, gy), with the
    /// derivatives with respect to (gx, gy).
    pub fn lookup(&self, gx: f64, gy: f64) -> BaseLook {
        let xm = (self.ws - 1) as f64;
        let ym = (self.hs - 1) as f64;
        let xr = (gx + 1.0) * self.scale_x;
        let yr = (gy + 1.0) * self.scale_y;
        let gmx = if xr > 0.0 && xr < xm {
            self.scale_x
        } else {
            0.0
        };
        let gmy = if yr > 0.0 && yr < ym {
            self.scale_y
        } else {
            0.0
        };
        let x = xr.clamp(0.0, xm);
        let y = yr.clamp(0.0, ym);
        let xw = x.floor();
        let yn = y.floor();
        let we = x - xw;
        let e = 1.0 - we;
        let nf = y - yn;
        let s = 1.0 - nf;
        let (x0, y0) = (xw as usize, yn as usize);
        let get = |fx: usize, fy: usize| -> ([f64; 3], [f64; 3]) {
            if fx < self.ws && fy < self.hs {
                self.fine(fx, fy)
            } else {
                ([0.0; 3], [0.0; 3])
            }
        };
        let (pnw, nnw) = get(x0, y0);
        let (pne, nne) = get(x0 + 1, y0);
        let (psw, nsw) = get(x0, y0 + 1);
        let (pse, nse) = get(x0 + 1, y0 + 1);
        let mut o = BaseLook::default();
        for c in 0..3 {
            o.xyz[c] =
                pnw[c] * (s * e) + pne[c] * (s * we) + psw[c] * (nf * e) + pse[c] * (nf * we);
            o.n[c] = nnw[c] * (s * e) + nne[c] * (s * we) + nsw[c] * (nf * e) + nse[c] * (nf * we);
            o.dxyz[0][c] = ((pne[c] - pnw[c]) * s + (pse[c] - psw[c]) * nf) * gmx;
            o.dxyz[1][c] = ((psw[c] - pnw[c]) * e + (pse[c] - pne[c]) * we) * gmy;
            o.dn[0][c] = ((nne[c] - nnw[c]) * s + (nse[c] - nsw[c]) * nf) * gmx;
            o.dn[1][c] = ((nsw[c] - nnw[c]) * e + (nse[c] - nne[c]) * we) * gmy;
        }
        o
    }
}

// ---------------------------------------------------------------- MRI sampling

/// The MRI slab and its mask, (z, y, x).
#[derive(Clone, Copy)]
pub struct MriVol<'a> {
    pub nz: usize,
    pub ny: usize,
    pub nx: usize,
    pub img: &'a [f32],
    pub mask: &'a [u8],
}

impl MriVol<'_> {
    /// `F.grid_sample(mask, 2 xyz - 1, nearest, zeros, align_corners=True) > 0` (float32 index
    /// arithmetic, round half to even).
    pub fn mask_nearest(&self, p: [f64; 3]) -> bool {
        let idx = |c: f64, n: usize| -> Option<usize> {
            let g = 2.0f32 * (c as f32) - 1.0;
            let i = (((g + 1.0) / 2.0) * (n as f32 - 1.0)).round_ties_even();
            if i >= 0.0 && i < n as f32 {
                Some(i as usize)
            } else {
                None
            }
        };
        match (idx(p[0], self.nx), idx(p[1], self.ny), idx(p[2], self.nz)) {
            (Some(x), Some(y), Some(z)) => self.mask[(z * self.ny + y) * self.nx + x] != 0,
            _ => false,
        }
    }

    /// `F.grid_sample(img, 2 xyz - 1, bilinear, border, align_corners=True)` at the normalised
    /// position p = (x, y, z), and its gradient with respect to p.
    pub fn trilinear(&self, p: [f64; 3]) -> (f64, [f64; 3]) {
        let dims = [self.nx, self.ny, self.nz];
        let mut c = [0.0f64; 3];
        let mut mult = [0.0f64; 3];
        for a in 0..3 {
            let m = (dims[a] - 1) as f64;
            let g = 2.0 * p[a] - 1.0;
            let raw = ((g + 1.0) / 2.0) * m;
            // d raw / d p = m (d raw / d g = m / 2, d g / d p = 2); the border has zero gradient.
            if raw <= 0.0 {
                c[a] = 0.0;
            } else if raw >= m {
                c[a] = m;
            } else {
                c[a] = raw;
                mult[a] = m;
            }
        }
        let f = [c[0].floor(), c[1].floor(), c[2].floor()];
        let t = [c[0] - f[0], c[1] - f[1], c[2] - f[2]];
        let (x0, y0, z0) = (f[0] as usize, f[1] as usize, f[2] as usize);
        let mut val = 0.0;
        let mut d = [0.0; 3];
        for dz in 0..2 {
            let z = z0 + dz;
            if z >= self.nz {
                continue;
            }
            let wz = if dz == 1 { t[2] } else { 1.0 - t[2] };
            let sz = if dz == 1 { 1.0 } else { -1.0 };
            for dy in 0..2 {
                let y = y0 + dy;
                if y >= self.ny {
                    continue;
                }
                let wy = if dy == 1 { t[1] } else { 1.0 - t[1] };
                let sy = if dy == 1 { 1.0 } else { -1.0 };
                for dx in 0..2 {
                    let x = x0 + dx;
                    if x >= self.nx {
                        continue;
                    }
                    let wx = if dx == 1 { t[0] } else { 1.0 - t[0] };
                    let sx = if dx == 1 { 1.0 } else { -1.0 };
                    let v = self.img[(z * self.ny + y) * self.nx + x] as f64;
                    val += v * wx * wy * wz;
                    d[0] += v * sx * wy * wz;
                    d[1] += v * wx * sy * wz;
                    d[2] += v * wx * wy * sz;
                }
            }
        }
        (val, [d[0] * mult[0], d[1] * mult[1], d[2] * mult[2]])
    }

    /// `sample_mri_cubic_3d(kernel="catmull-rom", padding_mode="border")` at voxel position
    /// (x, y, z), with its gradient with respect to the position.
    pub fn catmull_rom(&self, pv: [f64; 3]) -> (f64, [f64; 3]) {
        let dims = [self.nx, self.ny, self.nz];
        let mut idx = [[0usize; 4]; 3];
        let mut w = [[0.0f64; 4]; 3];
        let mut dw = [[0.0f64; 4]; 3];
        for a in 0..3 {
            let f = pv[a].floor();
            let t = pv[a] - f;
            let (ws, ds) = catmull_rom_weights(t);
            w[a] = ws;
            dw[a] = ds;
            for (j, v) in idx[a].iter_mut().enumerate() {
                *v = (f as i64 - 1 + j as i64).clamp(0, dims[a] as i64 - 1) as usize;
            }
        }
        let mut val = 0.0;
        let mut g = [0.0; 3];
        for (kz, &z) in idx[2].iter().enumerate() {
            for (ky, &y) in idx[1].iter().enumerate() {
                let row = (z * self.ny + y) * self.nx;
                for (kx, &x) in idx[0].iter().enumerate() {
                    let v = self.img[row + x] as f64;
                    val += v * w[2][kz] * w[1][ky] * w[0][kx];
                    g[0] += v * w[2][kz] * w[1][ky] * dw[0][kx];
                    g[1] += v * w[2][kz] * dw[1][ky] * w[0][kx];
                    g[2] += v * dw[2][kz] * w[1][ky] * w[0][kx];
                }
            }
        }
        (val, g)
    }
}

/// Keys cubic weights (a = -0.5) for offsets -1, 0, +1, +2 from the floor sample, and their
/// derivatives with respect to the fractional offset t.
pub fn catmull_rom_weights(t: f64) -> ([f64; 4], [f64; 4]) {
    const A: f64 = -0.5;
    let phi = |x: f64| -> (f64, f64) {
        let ax = x.abs();
        let s = if x < 0.0 { -1.0 } else { 1.0 };
        if ax <= 1.0 {
            (
                (A + 2.0) * ax * ax * ax - (A + 3.0) * ax * ax + 1.0,
                s * (3.0 * (A + 2.0) * ax * ax - 2.0 * (A + 3.0) * ax),
            )
        } else if ax < 2.0 {
            (
                A * ax * ax * ax - 5.0 * A * ax * ax + 8.0 * A * ax - 4.0 * A,
                s * (3.0 * A * ax * ax - 10.0 * A * ax + 8.0 * A),
            )
        } else {
            (0.0, 0.0)
        }
    };
    let (w0, d0) = phi(t + 1.0);
    let (w1, d1) = phi(t);
    let (w2, d2) = phi(1.0 - t);
    let (w3, d3) = phi(2.0 - t);
    ([w0, w1, w2, w3], [d0, d1, -d2, -d3])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grid_id(h: usize, w: usize) -> Vec<[f64; 2]> {
        let mut g = vec![];
        for y in 0..h {
            for x in 0..w {
                let u = (x as f32 / (w - 1) as f32) as f64;
                let v = (y as f32 / (h - 1) as f32) as f64;
                g.push([2.0 * u - 1.0, 2.0 * v - 1.0]);
            }
        }
        g
    }

    fn field(h: usize, w: usize, a: f64) -> Vec<[f64; 2]> {
        (0..h * w)
            .map(|i| {
                let (y, x) = ((i / w) as f64, (i % w) as f64);
                [
                    a * (0.3 * x).sin() * (0.2 * y).cos(),
                    a * (0.25 * y + 0.1 * x).sin(),
                ]
            })
            .collect()
    }

    #[test]
    fn scaling_and_squaring_adjoint_matches_fd() {
        let (h, w) = (9, 11);
        let gid = grid_id(h, w);
        // Offset so that no sample point sits exactly on a pixel node (a kink of the bilinear
        // interpolation, where central differences average the one-sided derivatives).
        let v: Vec<[f64; 2]> = field(h, w, 0.3)
            .iter()
            .map(|p| [p[0] + 0.0731, p[1] - 0.0517])
            .collect();
        let gout = field(h, w, 1.0);
        let loss = |v: &[[f64; 2]]| -> f64 {
            let (d, _) = scaling_and_squaring(v, &gid, h, w, 6, false);
            d.iter()
                .zip(&gout)
                .map(|(a, b)| a[0] * b[0] + a[1] * b[1])
                .sum()
        };
        let (_, tape) = scaling_and_squaring(&v, &gid, h, w, 6, true);
        let g = scaling_and_squaring_backward(tape.as_ref().unwrap(), &gout);
        let mut worst: f64 = 0.0;
        let gmax = g.iter().flatten().fold(0.0f64, |m, x| m.max(x.abs()));
        for i in 0..h * w {
            for c in 0..2 {
                let e = 1e-7;
                let mut p = v.clone();
                p[i][c] += e;
                let mut m = v.clone();
                m[i][c] -= e;
                let fd = (loss(&p) - loss(&m)) / (2.0 * e);
                worst = worst.max((fd - g[i][c]).abs() / gmax);
            }
        }
        assert!(worst < 1e-5, "worst {worst}");
    }

    #[test]
    fn base_lookup_identity_reproduces_base() {
        // Bicubic with A = -0.75 reproduces constants (not linear ramps), and align_corners maps
        // every canvas pixel onto the fine grid's partition of unity.
        let (h, w) = (6, 7);
        let xyz: Vec<[f32; 3]> = (0..h * w).map(|_| [0.25, 0.5, 0.75]).collect();
        let n0: Vec<[f32; 3]> = vec![[0.0, 0.0, 1.0]; h * w];
        let b = BaseSurface::new(&xyz, &n0, h, w, 32);
        for (i, g) in grid_id(h, w).iter().enumerate() {
            let l = b.lookup(g[0], g[1]);
            for c in 0..3 {
                assert!((l.xyz[c] - xyz[i][c] as f64).abs() < 1e-5, "{i} {c}");
            }
        }
    }

    #[test]
    fn base_lookup_derivative_matches_fd() {
        let (h, w) = (6, 7);
        let xyz: Vec<[f32; 3]> = (0..h * w)
            .map(|i| {
                let (x, y) = ((i % w) as f32, (i / w) as f32);
                [x * 0.1 + 0.01 * y * y, y * 0.2, 0.5 + 0.03 * (x * y).sin()]
            })
            .collect();
        let n0: Vec<[f32; 3]> = (0..h * w)
            .map(|i| [0.1 * (i as f32).sin(), 0.05, 1.0])
            .collect();
        let b = BaseSurface::new(&xyz, &n0, h, w, 32);
        for &(gx, gy) in &[(0.123, -0.456), (-0.77, 0.31), (0.5, 0.5001)] {
            let l = b.lookup(gx, gy);
            let e = 1e-8;
            let (lp, lm) = (b.lookup(gx + e, gy), b.lookup(gx - e, gy));
            for c in 0..3 {
                let fd = (lp.xyz[c] - lm.xyz[c]) / (2.0 * e);
                assert!((fd - l.dxyz[0][c]).abs() < 1e-5 * fd.abs().max(1.0));
                let fdn = (lp.n[c] - lm.n[c]) / (2.0 * e);
                assert!((fdn - l.dn[0][c]).abs() < 1e-5 * fdn.abs().max(1.0));
            }
        }
    }

    #[test]
    fn mri_samplers_gradients_match_fd() {
        let (nz, ny, nx) = (7, 8, 9);
        let img: Vec<f32> = (0..nz * ny * nx)
            .map(|i| ((i * 2654435761usize) % 1000) as f32 / 1000.0)
            .collect();
        let mask = vec![1u8; img.len()];
        let m = MriVol {
            nz,
            ny,
            nx,
            img: &img,
            mask: &mask,
        };
        let p = [0.4123, 0.5377, 0.6611];
        let (_, g) = m.trilinear(p);
        for a in 0..3 {
            let e = 1e-7;
            let (mut pp, mut pm) = (p, p);
            pp[a] += e;
            pm[a] -= e;
            let fd = (m.trilinear(pp).0 - m.trilinear(pm).0) / (2.0 * e);
            assert!(
                (fd - g[a]).abs() < 1e-4 * fd.abs().max(1.0),
                "{a}: {fd} {}",
                g[a]
            );
        }
        let pv = [3.3, 4.6, 2.2];
        let (_, g) = m.catmull_rom(pv);
        for a in 0..3 {
            let e = 1e-6;
            let (mut pp, mut pm) = (pv, pv);
            pp[a] += e;
            pm[a] -= e;
            let fd = (m.catmull_rom(pp).0 - m.catmull_rom(pm).0) / (2.0 * e);
            assert!(
                (fd - g[a]).abs() < 1e-5 * fd.abs().max(1.0),
                "{a}: {fd} {}",
                g[a]
            );
        }
        // Catmull-Rom interpolates the samples.
        let (v, _) = m.catmull_rom([4.0, 3.0, 2.0]);
        assert!((v - img[(2 * ny + 3) * nx + 4] as f64).abs() < 1e-12);
    }
}
