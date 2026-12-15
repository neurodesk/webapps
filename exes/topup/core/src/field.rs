// Rust port of FSL topup. Translated from basisfield/splinefield.cpp and fsl_splines.h
// (Spline3D, Memen_H_Helper, splinefield) of FSL 6.0.7.20, by Jesper Andersson and Matthew Webster,
// FMRIB Image Analysis Group. Copyright (C) 2007-2014 University of Oxford.
// Distributed under the FSL licence, solely for non-commercial use; see LICENCE.FSL.
//
// Deliberate difference: FSL loops over every coefficient and its 3D kernel. The 3D cubic
// B-spline is a product of 1D splines, so here the field, J'e and J'J are computed as three 1D
// contractions in turn. The result is the same up to the order of floating-point summation, and
// J'J costs about 7x less.

use crate::par;
use crate::spline1d::{Basis1D, Spline1D};

/// Band width of J'J and of the bending-energy Hessian: offsets -3..=3 per axis.
pub const R: isize = 3;
pub const W: usize = 7;
pub const BAND: usize = W * W * W;

/// Index of offset (dx, dy, dz) within one column of a [`Band`].
#[inline]
pub fn boff(dx: isize, dy: isize, dz: isize) -> usize {
    (((dz + R) as usize * W) + (dy + R) as usize) * W + (dx + R) as usize
}

/// A symmetric banded coefficient matrix: `data[c*BAND + boff(d)] = M[c+d, c]`.
#[derive(Clone, Debug)]
pub struct Band {
    pub csz: [usize; 3],
    pub data: Vec<f64>,
}

impl Band {
    pub fn zeros(csz: [usize; 3]) -> Self {
        Band { csz, data: vec![0.0; csz[0] * csz[1] * csz[2] * BAND] }
    }

    pub fn ncoef(&self) -> usize {
        self.csz[0] * self.csz[1] * self.csz[2]
    }

    /// `self += a*m`.
    pub fn add_scaled(&mut self, m: &Band, a: f64) {
        par::for_chunks(&mut self.data, BAND * 64, |b, chunk| {
            let o = b * BAND * 64;
            for (n, v) in chunk.iter_mut().enumerate() {
                *v += a * m.data[o + n];
            }
        });
    }

    /// `self += m + m'` for a non-symmetric banded `m` stored the same way.
    pub fn add_sym(&mut self, m: &Band) {
        let [nx, ny, nz] = self.csz;
        par::for_chunks(&mut self.data, BAND, |c, col| {
            let (cx, cy, cz) = ((c % nx) as isize, ((c / nx) % ny) as isize, (c / (nx * ny)) as isize);
            for dz in -R..=R {
                for dy in -R..=R {
                    for dx in -R..=R {
                        let (rx, ry, rz) = (cx + dx, cy + dy, cz + dz);
                        if rx < 0 || ry < 0 || rz < 0 || rx >= nx as isize || ry >= ny as isize || rz >= nz as isize {
                            continue;
                        }
                        let o = boff(dx, dy, dz);
                        let r = (rz as usize * ny + ry as usize) * nx + rx as usize;
                        col[o] += m.data[c * BAND + o] + m.data[r * BAND + boff(-dx, -dy, -dz)];
                    }
                }
            }
        });
    }

    pub fn scale(&mut self, a: f64) {
        par::for_chunks(&mut self.data, BAND * 64, |_, chunk| chunk.iter_mut().for_each(|v| *v *= a));
    }

    #[inline]
    pub fn diag(&self, c: usize) -> f64 {
        self.data[c * BAND + boff(0, 0, 0)]
    }

    #[inline]
    pub fn diag_mut(&mut self, c: usize) -> &mut f64 {
        &mut self.data[c * BAND + boff(0, 0, 0)]
    }

    /// `y = M x` (M symmetric).
    pub fn mul(&self, x: &[f64]) -> Vec<f64> {
        let [nx, ny, nz] = self.csz;
        par::map(self.ncoef(), |c| {
            let (cx, cy, cz) = ((c % nx) as isize, ((c / nx) % ny) as isize, (c / (nx * ny)) as isize);
            let col = &self.data[c * BAND..(c + 1) * BAND];
            let mut s = 0.0;
            for dz in -R..=R {
                let rz = cz + dz;
                if rz < 0 || rz >= nz as isize {
                    continue;
                }
                for dy in -R..=R {
                    let ry = cy + dy;
                    if ry < 0 || ry >= ny as isize {
                        continue;
                    }
                    let base = (rz as usize * ny + ry as usize) * nx;
                    for dx in -R..=R {
                        let rx = cx + dx;
                        if rx < 0 || rx >= nx as isize {
                            continue;
                        }
                        s += col[boff(dx, dy, dz)] * x[base + rx as usize];
                    }
                }
            }
            s
        })
    }
}

/// Cubic B-spline field (`BASISFIELD::splinefield`, order 3).
#[derive(Clone, Debug)]
pub struct SplineField {
    pub isz: [usize; 3],
    pub vxs: [f64; 3],
    pub ksp: [usize; 3],
    pub csz: [usize; 3],
    pub coef: Vec<f64>,
}

impl SplineField {
    pub fn new(isz: [usize; 3], vxs: [f64; 3], ksp: [usize; 3]) -> Self {
        let csz = std::array::from_fn(|a| Spline1D::new(ksp[a], 0).ncoef(isz[a]));
        let n = csz[0] * csz[1] * csz[2];
        SplineField { isz, vxs, ksp, csz, coef: vec![0.0; n] }
    }

    pub fn ncoef(&self) -> usize {
        self.coef.len()
    }

    pub fn nvox(&self) -> usize {
        self.isz[0] * self.isz[1] * self.isz[2]
    }

    pub fn basis(&self, deriv: [u32; 3]) -> [Basis1D; 3] {
        std::array::from_fn(|a| Basis1D::new(&Spline1D::new(self.ksp[a], deriv[a]), self.isz[a], self.csz[a]))
    }

    /// The field (or a derivative of it, per voxel) at every voxel (`get_field`).
    pub fn field(&self, deriv: [u32; 3]) -> Vec<f64> {
        self.field_of(deriv, &self.coef)
    }

    pub fn field_of(&self, deriv: [u32; 3], coef: &[f64]) -> Vec<f64> {
        let [bx, by, bz] = self.basis(deriv);
        let [nx, ny, nz] = self.isz;
        let [cx, cy, cz] = self.csz;
        // Contract x: v1[cz][cy][vx].
        let mut v1 = vec![0.0; cz * cy * nx];
        par::for_chunks(&mut v1, nx, |row, out| {
            let c = &coef[row * cx..(row + 1) * cx];
            for (vx, o) in out.iter_mut().enumerate() {
                *o = bx.by_vox[vx].iter().map(|&(i, w)| c[i] * w).sum();
            }
        });
        // Contract y: v2[cz][vy][vx].
        let mut v2 = vec![0.0; cz * ny * nx];
        par::for_chunks(&mut v2, ny * nx, |k, out| {
            let src = &v1[k * cy * nx..(k + 1) * cy * nx];
            for vy in 0..ny {
                let o = &mut out[vy * nx..(vy + 1) * nx];
                for &(j, w) in &by.by_vox[vy] {
                    let s = &src[j * nx..(j + 1) * nx];
                    for vx in 0..nx {
                        o[vx] += s[vx] * w;
                    }
                }
            }
        });
        // Contract z.
        let mut f = vec![0.0; nz * ny * nx];
        par::for_chunks(&mut f, ny * nx, |vz, out| {
            for &(k, w) in &bz.by_vox[vz] {
                let s = &v2[k * ny * nx..(k + 1) * ny * nx];
                for (o, &v) in out.iter_mut().zip(s) {
                    *o += v * w;
                }
            }
        });
        f
    }

    /// J'e: `out[c] = sum_v B_c(v) ima(v)` (`get_jte`). Mask and products belong in `ima`.
    pub fn jte(&self, deriv: [u32; 3], ima: &[f32]) -> Vec<f64> {
        let [bx, by, bz] = self.basis(deriv);
        let [nx, ny, nz] = self.isz;
        let [cx, cy, cz] = self.csz;
        let mut u1 = vec![0.0; nz * ny * cx];
        par::for_chunks(&mut u1, cx, |row, out| {
            let im = &ima[row * nx..(row + 1) * nx];
            for (c, o) in out.iter_mut().enumerate() {
                let (f, vals) = &bx.by_coef[c];
                *o = vals.iter().enumerate().map(|(n, &w)| w * im[f + n] as f64).sum();
            }
        });
        let mut u2 = vec![0.0; nz * cy * cx];
        par::for_chunks(&mut u2, cy * cx, |k, out| {
            let src = &u1[k * ny * cx..(k + 1) * ny * cx];
            for j in 0..cy {
                let (f, vals) = &by.by_coef[j];
                let o = &mut out[j * cx..(j + 1) * cx];
                for (n, &w) in vals.iter().enumerate() {
                    let s = &src[(f + n) * cx..(f + n + 1) * cx];
                    for i in 0..cx {
                        o[i] += w * s[i];
                    }
                }
            }
        });
        let mut out = vec![0.0; cz * cy * cx];
        par::for_chunks(&mut out, cy * cx, |k, o| {
            let (f, vals) = &bz.by_coef[k];
            for (n, &w) in vals.iter().enumerate() {
                let s = &u2[(f + n) * cy * cx..(f + n + 1) * cy * cx];
                for (a, &b) in o.iter_mut().zip(s) {
                    *a += w * b;
                }
            }
        });
        out
    }

    /// J'diag(ima)J with rows from splines differentiated by `drow` and columns by `dcol`
    /// (`make_fully_symmetric_jtj` / `make_asymmetric_jtj`). Not symmetric unless `drow == dcol`.
    pub fn jtj(&self, drow: [u32; 3], dcol: [u32; 3], ima: &[f32]) -> Band {
        let rows = self.basis(drow);
        let cols = self.basis(dcol);
        let pt: [PairTab; 3] = std::array::from_fn(|a| PairTab::new(&rows[a], &cols[a]));
        let [nx, ny, nz] = self.isz;
        let [cx, cy, _] = self.csz;
        // t1[z][y][cx][dx]
        let mut t1 = vec![0.0; nz * ny * cx * W];
        par::for_chunks(&mut t1, cx * W, |row, out| {
            let im = &ima[row * nx..(row + 1) * nx];
            for (cd, o) in out.iter_mut().enumerate() {
                let (v0, pr) = &pt[0].e[cd];
                *o = pr.iter().enumerate().map(|(n, &p)| p * im[v0 + n] as f64).sum();
            }
        });
        // t2[z][cy][dy][cx][dx]
        let s1 = cx * W;
        let mut t2 = vec![0.0; nz * cy * W * s1];
        par::for_chunks(&mut t2, cy * W * s1, |k, out| {
            let src = &t1[k * ny * s1..(k + 1) * ny * s1];
            for cd in 0..cy * W {
                let (v0, pr) = &pt[1].e[cd];
                let o = &mut out[cd * s1..(cd + 1) * s1];
                for (n, &p) in pr.iter().enumerate() {
                    let s = &src[(v0 + n) * s1..(v0 + n + 1) * s1];
                    for i in 0..s1 {
                        o[i] += p * s[i];
                    }
                }
            }
        });
        // band[cz][cy][cx][dz][dy][dx]
        let s2 = cy * W * s1;
        let mut band = Band::zeros(self.csz);
        par::for_chunks(&mut band.data, cy * cx * BAND, |k, slab| {
            for dz in 0..W {
                let (v0, pr) = &pt[2].e[k * W + dz];
                for (n, &p) in pr.iter().enumerate() {
                    let t = &t2[(v0 + n) * s2..(v0 + n + 1) * s2];
                    for j in 0..cy {
                        for dy in 0..W {
                            let trow = &t[(j * W + dy) * s1..(j * W + dy + 1) * s1];
                            for i in 0..cx {
                                let o = &mut slab[(j * cx + i) * BAND + (dz * W + dy) * W..][..W];
                                let tv = &trow[i * W..(i + 1) * W];
                                for dx in 0..W {
                                    o[dx] += p * tv[dx];
                                }
                            }
                        }
                    }
                }
            }
        });
        band
    }

    /// Bending-energy helper (`Memen_H_Helper` sums of `calculate_bender_AtAb`), including the
    /// factor 2 for cross terms: `h[boff(d)]`.
    pub fn bend_helper(&self) -> Vec<f64> {
        // s[a][o][d+R]: discrete inner product of the order-o derivative spline with itself
        // shifted by d knots along axis a.
        let s: Vec<Vec<Vec<f64>>> = (0..3)
            .map(|a| {
                (0..3u32)
                    .map(|o| {
                        let k = Spline1D::new(self.ksp[a], o).kernel;
                        let ksp = self.ksp[a] as isize;
                        (-R..=R)
                            .map(|d| {
                                let sh = d * ksp;
                                let n = k.len() as isize;
                                let mut acc = 0.0;
                                for i in 0..n {
                                    let j = i - sh;
                                    if j >= 0 && j < n {
                                        acc += k[i as usize] * k[j as usize];
                                    }
                                }
                                acc
                            })
                            .collect()
                    })
                    .collect()
            })
            .collect();
        let mut h = vec![0.0; BAND];
        for d1 in 0..3 {
            for d2 in d1..3 {
                let mut ord = [0usize; 3];
                ord[d1] += 1;
                ord[d2] += 1;
                let sc = 1.0 / (self.vxs[d1] * self.vxs[d2]);
                let w = if d1 != d2 { 2.0 } else { 1.0 };
                for dz in -R..=R {
                    for dy in -R..=R {
                        for dx in -R..=R {
                            let v = (s[0][ord[0]][(dx + R) as usize] * sc)
                                * s[1][ord[1]][(dy + R) as usize]
                                * s[2][ord[2]][(dz + R) as usize]
                                * sc;
                            h[boff(dx, dy, dz)] += w * v;
                        }
                    }
                }
            }
        }
        // FSL only keeps offsets of overlapping splines: +-2 when ksp is 1.
        for a in 0..3 {
            if self.ksp[a] == 1 {
                for dz in -R..=R {
                    for dy in -R..=R {
                        for dx in -R..=R {
                            if [dx, dy, dz][a].abs() > 2 {
                                h[boff(dx, dy, dz)] = 0.0;
                            }
                        }
                    }
                }
            }
        }
        h
    }

    /// `BendEnergyGrad()`: `2 * sum_d h(d) coef(c+d)`.
    pub fn bend_grad_with(&self, h: &[f64]) -> Vec<f64> {
        let [nx, ny, nz] = self.csz;
        let coef = &self.coef;
        par::map(self.ncoef(), |c| {
            let (cx, cy, cz) = ((c % nx) as isize, ((c / nx) % ny) as isize, (c / (nx * ny)) as isize);
            let mut s = 0.0;
            for dz in -R..=R {
                let rz = cz + dz;
                if rz < 0 || rz >= nz as isize {
                    continue;
                }
                for dy in -R..=R {
                    let ry = cy + dy;
                    if ry < 0 || ry >= ny as isize {
                        continue;
                    }
                    for dx in -R..=R {
                        let rx = cx + dx;
                        if rx < 0 || rx >= nx as isize {
                            continue;
                        }
                        s += h[boff(dx, dy, dz)] * coef[(rz as usize * ny + ry as usize) * nx + rx as usize];
                    }
                }
            }
            2.0 * s
        })
    }

    pub fn bend_grad(&self) -> Vec<f64> {
        self.bend_grad_with(&self.bend_helper())
    }

    /// `BendEnergy()`: `coef . (0.5 * grad)`.
    pub fn bend_energy(&self) -> f64 {
        let g = self.bend_grad();
        self.coef.iter().zip(&g).map(|(c, g)| c * (0.5 * g)).sum()
    }

    /// `band += a * BendEnergyHess()`.
    pub fn add_bend_hess(&self, band: &mut Band, a: f64) {
        let h = self.bend_helper();
        par::for_chunks(&mut band.data, BAND, |_, col| {
            for (o, &v) in col.iter_mut().zip(&h) {
                *o += a * (2.0 * v);
            }
        });
    }

    /// Least-squares fit of the coefficients to a field sampled at every voxel (`Set`).
    pub fn set_from_field(&mut self, vals: &[f64]) {
        assert_eq!(vals.len(), self.nvox());
        let mut cur = vals.to_vec();
        let mut dims = self.isz;
        for a in 0..3 {
            let m = fit_matrix(&Spline1D::new(self.ksp[a], 0), self.isz[a], self.csz[a]);
            cur = apply_along(&cur, dims, a, &m, self.csz[a]);
            dims[a] = self.csz[a];
        }
        self.coef = cur;
    }

    /// Field value at a (fractional) voxel (`Peek`).
    pub fn peek(&self, x: f64, y: f64, z: f64) -> f64 {
        let sp: [Spline1D; 3] = std::array::from_fn(|a| Spline1D::new(self.ksp[a], 0));
        let (fx, lx) = sp[0].range_of_splines(x, self.csz[0]);
        let (fy, ly) = sp[1].range_of_splines(y, self.csz[1]);
        let (fz, lz) = sp[2].range_of_splines(z, self.csz[2]);
        let mut r = 0.0;
        for k in fz..lz {
            for j in fy..ly {
                for i in fx..lx {
                    let c = self.coef[(k * self.csz[1] + j) * self.csz[0] + i];
                    let w = sp[2].value_at_voxel(z, k) * sp[1].value_at_voxel(y, j) * sp[0].value_at_voxel(x, i);
                    r += c * w;
                }
            }
        }
        r
    }
}

/// Products B_row(v, c+d) B_col(v, c) along one axis, for every column c and offset d.
struct PairTab {
    /// Entry `c*W + (d+R)`: first voxel and products.
    e: Vec<(usize, Vec<f64>)>,
}

impl PairTab {
    fn new(rows: &Basis1D, cols: &Basis1D) -> Self {
        let mut e = Vec::with_capacity(cols.csz * W);
        for c in 0..cols.csz {
            let (fc, vc) = &cols.by_coef[c];
            for d in -R..=R {
                let r = c as isize + d;
                if r < 0 || r >= rows.csz as isize {
                    e.push((0, Vec::new()));
                    continue;
                }
                let (fr, vr) = &rows.by_coef[r as usize];
                let f = (*fc).max(*fr);
                let l = (fc + vc.len()).min(fr + vr.len());
                let pr = if l > f { (f..l).map(|v| vr[v - fr] * vc[v - fc]).collect() } else { Vec::new() };
                e.push((f, pr));
            }
        }
        PairTab { e }
    }
}

/// `M = (A'A + 0.005^2 S'S)^-1 A'` of `splinefield::get_coefs_one_dim`, row-major csz x isz.
fn fit_matrix(sp: &Spline1D, isz: usize, csz: usize) -> Vec<f64> {
    let a = Basis1D::new(sp, isz, csz).dense();
    let mut s = vec![0.0; isz * csz];
    s[0] = 2.0;
    s[1] = -1.0;
    s[csz - 1] = -1.0;
    s[(isz - 1) * csz] = -1.0;
    s[(isz - 1) * csz + csz - 2] = -1.0;
    s[(isz - 1) * csz + csz - 1] = 2.0;
    let mut ata = vec![0.0; csz * csz];
    for i in 0..csz {
        for j in 0..csz {
            let mut acc = 0.0;
            for r in 0..isz {
                acc += a[r * csz + i] * a[r * csz + j];
            }
            for r in 0..isz {
                acc += (0.005 * s[r * csz + i]) * (0.005 * s[r * csz + j]);
            }
            ata[i * csz + j] = acc;
        }
    }
    let inv = invert(&ata, csz);
    let mut m = vec![0.0; csz * isz];
    for i in 0..csz {
        for v in 0..isz {
            let mut acc = 0.0;
            for j in 0..csz {
                acc += inv[i * csz + j] * a[v * csz + j];
            }
            m[i * isz + v] = acc;
        }
    }
    m
}

/// Inverse of a dense n x n matrix by Gauss-Jordan elimination with partial pivoting.
pub fn invert(a: &[f64], n: usize) -> Vec<f64> {
    let mut m = a.to_vec();
    let mut inv = vec![0.0; n * n];
    for i in 0..n {
        inv[i * n + i] = 1.0;
    }
    for col in 0..n {
        let piv = (col..n).max_by(|&x, &y| m[x * n + col].abs().total_cmp(&m[y * n + col].abs())).unwrap();
        if piv != col {
            for k in 0..n {
                m.swap(piv * n + k, col * n + k);
                inv.swap(piv * n + k, col * n + k);
            }
        }
        let p = m[col * n + col];
        for k in 0..n {
            m[col * n + k] /= p;
            inv[col * n + k] /= p;
        }
        for r in 0..n {
            if r != col {
                let f = m[r * n + col];
                if f != 0.0 {
                    for k in 0..n {
                        m[r * n + k] -= f * m[col * n + k];
                        inv[r * n + k] -= f * inv[col * n + k];
                    }
                }
            }
        }
    }
    inv
}

/// Applies `m` (nout x dims[axis], row-major) to every line along `axis`.
fn apply_along(src: &[f64], dims: [usize; 3], axis: usize, m: &[f64], nout: usize) -> Vec<f64> {
    let mut od = dims;
    od[axis] = nout;
    let nin = dims[axis];
    let stride_in = [1, dims[0], dims[0] * dims[1]];
    let stride_out = [1, od[0], od[0] * od[1]];
    let (oa, ob) = match axis {
        0 => (1, 2),
        1 => (0, 2),
        _ => (0, 1),
    };
    let lines: Vec<Vec<f64>> = par::map(dims[oa] * dims[ob], |l| {
        let (ia, ib) = (l % dims[oa], l / dims[oa]);
        let base = ia * stride_in[oa] + ib * stride_in[ob];
        let y: Vec<f64> = (0..nin).map(|v| src[base + v * stride_in[axis]]).collect();
        (0..nout).map(|c| (0..nin).map(|v| m[c * nin + v] * y[v]).sum()).collect()
    });
    let mut out = vec![0.0; od[0] * od[1] * od[2]];
    for (l, line) in lines.iter().enumerate() {
        let (ia, ib) = (l % dims[oa], l / dims[oa]);
        let base = ia * stride_out[oa] + ib * stride_out[ob];
        for (c, &v) in line.iter().enumerate() {
            out[base + c * stride_out[axis]] = v;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_field() -> SplineField {
        let mut f = SplineField::new([13, 11, 9], [2.0, 2.5, 3.0], [3, 2, 1]);
        for (n, c) in f.coef.iter_mut().enumerate() {
            *c = ((n * 7919) % 101) as f64 / 50.0 - 1.0;
        }
        f
    }

    /// Brute-force 3D basis value of coefficient c at voxel v.
    fn b3(f: &SplineField, deriv: [u32; 3], c: [usize; 3], v: [usize; 3]) -> f64 {
        (0..3).map(|a| Spline1D::new(f.ksp[a], deriv[a]).value_at_voxel(v[a] as f64, c[a])).product()
    }

    #[test]
    fn separable_field_matches_brute_force() {
        let f = test_field();
        for deriv in [[0, 0, 0], [1, 0, 0], [0, 1, 0]] {
            let fld = f.field(deriv);
            for v in [[0, 0, 0], [5, 7, 3], [12, 10, 8], [6, 0, 4]] {
                let mut s = 0.0;
                for k in 0..f.csz[2] {
                    for j in 0..f.csz[1] {
                        for i in 0..f.csz[0] {
                            s += f.coef[(k * f.csz[1] + j) * f.csz[0] + i] * b3(&f, deriv, [i, j, k], v);
                        }
                    }
                }
                let got = fld[(v[2] * f.isz[1] + v[1]) * f.isz[0] + v[0]];
                assert!((got - s).abs() < 1e-12, "{deriv:?} {v:?}: {got} vs {s}");
            }
        }
    }

    #[test]
    fn peek_matches_field_at_voxels() {
        let f = test_field();
        let fld = f.field([0, 0, 0]);
        for v in [[0, 0, 0], [5, 7, 3], [12, 10, 8]] {
            let p = f.peek(v[0] as f64, v[1] as f64, v[2] as f64);
            assert!((p - fld[(v[2] * 11 + v[1]) * 13 + v[0]]).abs() < 1e-12);
        }
    }

    #[test]
    fn jte_and_jtj_match_brute_force() {
        let f = test_field();
        let n = f.nvox();
        let ima: Vec<f32> = (0..n).map(|i| ((i * 31) % 17) as f32 / 7.0).collect();
        let (dr, dc) = ([0, 1, 0], [0, 0, 0]);
        let jte = f.jte(dr, &ima);
        let band = f.jtj(dr, dc, &ima);
        let idx = |c: [usize; 3]| (c[2] * f.csz[1] + c[1]) * f.csz[0] + c[0];
        let vox = |v: [usize; 3]| (v[2] * f.isz[1] + v[1]) * f.isz[0] + v[0];
        let all_v: Vec<[usize; 3]> =
            (0..f.isz[2]).flat_map(|z| (0..f.isz[1]).flat_map(move |y| (0..f.isz[0]).map(move |x| [x, y, z]))).collect();
        for c in [[0, 0, 0], [2, 3, 4], [6, 5, 8]] {
            let s: f64 = all_v.iter().map(|&v| b3(&f, dr, c, v) * ima[vox(v)] as f64).sum();
            assert!((jte[idx(c)] - s).abs() < 1e-10);
            for d in [[0, 0, 0], [1, -1, 2], [-3, 2, -1]] {
                let r = [c[0] as isize + d[0], c[1] as isize + d[1], c[2] as isize + d[2]];
                if r.iter().zip(f.csz).any(|(&x, n)| x < 0 || x >= n as isize) {
                    continue;
                }
                let r = [r[0] as usize, r[1] as usize, r[2] as usize];
                let s: f64 = all_v.iter().map(|&v| b3(&f, dr, r, v) * b3(&f, dc, c, v) * ima[vox(v)] as f64).sum();
                let got = band.data[idx(c) * BAND + boff(d[0], d[1], d[2])];
                assert!((got - s).abs() < 1e-10, "{c:?} {d:?}: {got} vs {s}");
            }
        }
    }

    #[test]
    fn set_recovers_a_smooth_field() {
        let mut f = SplineField::new([24, 20, 16], [2.0, 2.0, 2.0], [3, 3, 3]);
        let mut vals = vec![0.0; f.nvox()];
        for z in 0..16 {
            for y in 0..20 {
                for x in 0..24 {
                    vals[(z * 20 + y) * 24 + x] = 10.0 + 0.3 * x as f64 - 0.2 * y as f64 + 0.1 * z as f64;
                }
            }
        }
        f.set_from_field(&vals);
        let back = f.field([0, 0, 0]);
        // FSL's fit penalises second differences with wrap-around rows, so a linear field
        // is only approximated near the edges.
        let err = vals.iter().zip(&back).map(|(a, b)| (a - b).abs()).fold(0.0, f64::max);
        assert!(err < 0.1, "max error {err}");
        // Sizes whose last voxels are fully covered by FSL's coefficient count (for 20 voxels at
        // a spacing of 3 they are not, and FSL's fit is then inexact as well).
        let mut c = SplineField::new([24, 16, 16], [2.0, 2.0, 2.0], [3, 3, 3]);
        c.set_from_field(&vec![7.5; c.nvox()]);
        let err = c.field([0, 0, 0]).iter().map(|v| (v - 7.5).abs()).fold(0.0, f64::max);
        assert!(err < 1e-8, "constant field max error {err}");
    }
}
