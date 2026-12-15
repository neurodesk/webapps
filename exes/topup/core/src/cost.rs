// Rust port of FSL topup. Translated from topup/topup_costfunctions.cpp (TopupCF) of FSL 6.0.7.20,
// by Jesper Andersson, FMRIB Image Analysis Group. Copyright (C) 2009-2012 University of Oxford.
// Distributed under the FSL licence, solely for non-commercial use; see LICENCE.FSL.

use crate::field::{Band, SplineField};
use crate::par;
use crate::scan::Manager;
use crate::volume::Vol;

/// MISCMATHS::round for positive values.
fn round(x: f64) -> usize {
    (x + 0.5).floor().max(0.0) as usize
}

/// Knot spacing in voxels for warp resolution `wr` mm (at least 1).
pub fn knot_spacing(wr: f64, vxs: [f64; 3]) -> [usize; 3] {
    std::array::from_fn(|a| round(wr / vxs[a]).max(1))
}

/// The full Hessian [field-field (banded), field-movement; movement-field, movement-movement].
pub struct Hess {
    pub band: Band,
    pub nf: usize,
    pub nm: usize,
    /// Column m of the field-movement block: `inter[m*nf..(m+1)*nf]`.
    pub inter: Vec<f64>,
    /// Movement block, row-major nm x nm.
    pub mov: Vec<f64>,
}

impl Hess {
    pub fn npar(&self) -> usize {
        self.nf + self.nm
    }

    pub fn diag(&self, i: usize) -> f64 {
        if i < self.nf { self.band.diag(i) } else { self.mov[(i - self.nf) * self.nm + (i - self.nf)] }
    }

    pub fn scale_diag(&mut self, i: usize, f: f64) {
        if i < self.nf {
            *self.band.diag_mut(i) *= f;
        } else {
            let j = i - self.nf;
            self.mov[j * self.nm + j] *= f;
        }
    }

    pub fn mul(&self, x: &[f64]) -> Vec<f64> {
        let (nf, nm) = (self.nf, self.nm);
        let mut y = self.band.mul(&x[..nf]);
        if nm > 0 {
            let xm = &x[nf..];
            par::for_chunks(&mut y, 4096, |b, ch| {
                for (n, yv) in ch.iter_mut().enumerate() {
                    let i = b * 4096 + n;
                    for m in 0..nm {
                        *yv += self.inter[m * nf + i] * xm[m];
                    }
                }
            });
            for m in 0..nm {
                let mut s = par::dot(&self.inter[m * nf..(m + 1) * nf], &x[..nf]);
                for q in 0..nm {
                    s += self.mov[m * nm + q] * xm[q];
                }
                y.push(s);
            }
        }
        y
    }

    /// Solves `H x = b` by Jacobi-preconditioned conjugate gradients (IML++ `CG`, as
    /// `SpMat::SolveForx` with SYM_POSDEF), starting from zero.
    pub fn solve(&self, b: &[f64], tol: f64, maxiter: usize) -> Vec<f64> {
        let n = self.npar();
        let dinv: Vec<f64> = (0..n).map(|i| 1.0 / self.diag(i)).collect();
        let mut x = vec![0.0; n];
        let mut normb = par::dot(b, b).sqrt();
        let mut r = b.to_vec();
        if normb == 0.0 {
            normb = 1.0;
        }
        if par::dot(&r, &r).sqrt() / normb <= tol {
            return x;
        }
        let mut p = vec![0.0; n];
        let mut rho_1 = 0.0;
        for it in 1..=maxiter {
            let z: Vec<f64> = r.iter().zip(&dinv).map(|(r, d)| r * d).collect();
            let rho = par::dot(&r, &z);
            if it == 1 {
                p.copy_from_slice(&z);
            } else {
                let beta = rho / rho_1;
                for (pv, zv) in p.iter_mut().zip(&z) {
                    *pv = zv + beta * *pv;
                }
            }
            let q = self.mul(&p);
            let alpha = rho / par::dot(&p, &q);
            for i in 0..n {
                x[i] += alpha * p[i];
                r[i] -= alpha * q[i];
            }
            if par::dot(&r, &r).sqrt() / normb <= tol {
                break;
            }
            rho_1 = rho;
        }
        x
    }
}

/// Formats like C++ `ostream <<` for a double at its default precision (6 significant digits).
pub fn fmt_g(v: f64) -> String {
    fmt_gp(v, 6)
}

/// Formats like C++ `ostream <<` with `setprecision(prec)` (general notation).
pub fn fmt_gp(v: f64, prec: usize) -> String {
    if v == 0.0 {
        return "0".into();
    }
    if !v.is_finite() {
        return format!("{v}");
    }
    let p = prec.max(1);
    let s = format!("{v:.*e}", p - 1);
    let (mant, exp) = s.split_once('e').unwrap();
    let exp: i32 = exp.parse().unwrap();
    if exp < -4 || exp >= p as i32 {
        let mant = if mant.contains('.') { mant.trim_end_matches('0').trim_end_matches('.') } else { mant };
        let sign = if exp < 0 { '-' } else { '+' };
        return format!("{mant}e{sign}{:02}", exp.abs());
    }
    let decimals = (p as i32 - 1 - exp).max(0) as usize;
    let f = format!("{v:.decimals$}");
    if f.contains('.') { f.trim_end_matches('0').trim_end_matches('.').to_string() } else { f }
}

/// `TopupCF`.
pub struct TopupCF {
    pub sm: Manager,
    pub field: SplineField,
    pub wr: f64,
    pub lambda: f64,
    pub ssql: bool,
    pub lssd: f64,
    pub mf: bool,
    pub logger: Option<Box<dyn FnMut(&str) + Send>>,
}

impl TopupCF {
    pub fn new(vols: Vec<Vol>, pevecs: &[[f64; 2]], rotimes: &[f64], warpres: f64) -> Self {
        let isz = vols[0].dims;
        let vxs: [f64; 3] = std::array::from_fn(|a| vols[0].vxs[a] as f64);
        let field = SplineField::new(isz, vxs, knot_spacing(warpres, vxs));
        TopupCF {
            sm: Manager::new(vols, pevecs, rotimes),
            field,
            wr: warpres,
            lambda: 10.0,
            ssql: true,
            lssd: 0.0,
            mf: false,
            logger: None,
        }
    }

    fn log(&mut self, s: &str) {
        if let Some(l) = self.logger.as_mut() {
            l(s);
        }
    }

    pub fn ndefpar(&self) -> usize {
        self.field.ncoef()
    }

    pub fn nmovpar(&self) -> usize {
        if self.mf { 0 } else { self.sm.n_movement_parameters() }
    }

    pub fn npar(&self) -> usize {
        self.ndefpar() + self.nmovpar()
    }

    pub fn par(&self) -> Vec<f64> {
        let mut p = self.field.coef.clone();
        if !self.mf {
            p.extend(self.sm.movement_parameters());
        }
        p
    }

    pub fn lambda_eff(&self) -> f64 {
        if self.ssql { self.lssd * self.lambda } else { self.lambda }
    }

    pub fn set_regridding(&mut self, size: [usize; 3]) {
        if size != self.sm.regrid_size() {
            self.sm.regrid(size);
        }
    }

    /// `TopupCF::SubSample`: changes subsampling and resamples the field to the new grid.
    pub fn subsample(&mut self, ss: usize) {
        if ss == self.sm.ss {
            return;
        }
        let step = ss as f64 / self.sm.ss as f64;
        self.sm.subsample(ss);
        let size = self.sm.target_size();
        let vxs = self.sm.target_vxs();
        let mut nf = SplineField::new(size, vxs, knot_spacing(self.wr, vxs));
        let start = (step - 1.0) / 2.0;
        let old = &self.field;
        let vals: Vec<f64> = par::map(size[2], |k| {
            let kk = start + k as f64 * step;
            let mut row = Vec::with_capacity(size[0] * size[1]);
            for j in 0..size[1] {
                let jj = start + j as f64 * step;
                for i in 0..size[0] {
                    let ii = start + i as f64 * step;
                    row.push(old.peek(ii, jj, kk) as f32 as f64);
                }
            }
            row
        })
        .concat();
        nf.set_from_field(&vals);
        self.field = nf;
    }

    pub fn smooth(&mut self, fwhm: f64) {
        if fwhm != self.sm.fwhm {
            self.sm.smooth(fwhm);
        }
    }

    /// `TopupCF::SetWarpResolution`: refits the field with a new knot spacing.
    pub fn set_warp_resolution(&mut self, wr: f64) {
        if wr == self.wr {
            return;
        }
        self.wr = wr;
        self.sm.field_updated();
        let size = self.sm.target_size();
        let vxs = self.sm.target_vxs();
        let mut nf = SplineField::new(size, vxs, knot_spacing(wr, vxs));
        let vals: Vec<f64> = self.field.field([0, 0, 0]).iter().map(|&v| v as f32 as f64).collect();
        nf.set_from_field(&vals);
        self.field = nf;
    }

    fn set_field_params(&mut self, p: &[f64]) {
        let n = self.field.ncoef();
        if (0..n).any(|i| (p[i] - self.field.coef[i]).abs() > 1e-6) {
            self.field.coef.copy_from_slice(&p[..n]);
            self.sm.field_updated();
        }
    }

    fn set_movement_params(&mut self, p: &[f64]) {
        if !self.mf {
            let n = self.field.ncoef();
            self.sm.set_movement_parameters(&p[n..]);
        }
    }

    fn masked_sum(&self, f: impl Fn(usize) -> f64 + Sync + Send) -> f64 {
        let mask = &self.sm.mask;
        par::sum(mask.len(), |v| if mask[v] != 0 { f(v) } else { 0.0 })
    }

    /// Cost function: SSD to the mean plus regularisation.
    pub fn cf(&mut self, p: &[f64]) -> f64 {
        self.set_field_params(p);
        self.set_movement_params(p);
        self.sm.update(&self.field);
        let n = self.sm.mask_count();
        let m = self.sm.nscans();
        let mut ssd = 0.0;
        for s in 0..m {
            let sc = &self.sm.scans[s];
            let mean = &self.sm.mean;
            ssd += self.masked_sum(|v| {
                let d = mean[v] - sc.resampled_jac(v);
                (d * d) as f64
            });
        }
        ssd /= (n * (m as u64 - 1)) as f64;
        let mut line = format!("SSD = {}\tn = {}", fmt_g(ssd), n);
        self.lssd = ssd;
        let reg = self.lambda_eff() * self.field.bend_energy();
        let cost = ssd + reg;
        line += &format!("\tReg = {}\tCost = {}", fmt_g(reg), fmt_g(cost));
        self.log(&line);
        cost
    }

    fn masked(&self, ima: &[f32]) -> Vec<f32> {
        ima.iter().zip(&self.sm.mask).map(|(&v, &m)| if m != 0 { v } else { 0.0 }).collect()
    }

    /// `hadamard(ima1, ima2, mask)`: float(mask) * ima1 * ima2.
    fn hadamard(&self, a: &[f32], b: &[f32]) -> Vec<f32> {
        a.iter().zip(b).zip(&self.sm.mask).map(|((&x, &y), &m)| m as f32 * x * y).collect()
    }

    pub fn grad(&mut self, p: &[f64]) -> Vec<f64> {
        self.set_field_params(p);
        if !self.mf {
            self.set_movement_params(p);
        }
        self.sm.update(&self.field);
        let nf = self.ndefpar();
        let mut g = vec![0.0; self.npar()];
        let sm = &self.sm;
        let n = sm.mask_count();
        let m = sm.nscans();
        let nv = sm.mean.len();
        let denom = (n * (m as u64 - 1)) as f64;
        let mut abf = [vec![0.0f32; nv], vec![0.0f32; nv], vec![0.0f32; nv]];
        for i in 0..m {
            let s = &sm.scans[i];
            let alpha = s.alpha();
            let beta = sm.hasx.then(|| s.beta_gamma(0));
            let gamma = sm.hasy.then(|| s.beta_gamma(1));
            for v in 0..nv {
                let diff = sm.mean[v] - s.resampled_jac(v);
                abf[0][v] += (sm.mean_alpha[v] - alpha[v]) * diff;
                if let Some(b) = &beta {
                    abf[1][v] += (sm.mean_beta[v] - b[v]) * diff;
                }
                if let Some(c) = &gamma {
                    abf[2][v] += (sm.mean_gamma[v] - c[v]) * diff;
                }
            }
        }
        let j0 = self.field.jte([0, 0, 0], &self.masked(&abf[0]));
        for i in 0..nf {
            g[i] += 2.0 * j0[i] / denom;
        }
        if sm.hasx {
            let j1 = self.field.jte([1, 0, 0], &self.masked(&abf[1]));
            for i in 0..nf {
                g[i] += 2.0 * j1[i] / denom;
            }
        }
        if sm.hasy {
            let j2 = self.field.jte([0, 1, 0], &self.masked(&abf[2]));
            for i in 0..nf {
                g[i] += 2.0 * j2[i] / denom;
            }
        }
        if !self.mf {
            let mut gi = nf;
            for s in 0..m {
                if sm.mpi[s].is_empty() {
                    continue;
                }
                let sc = &sm.scans[s];
                let diff: Vec<f32> = (0..nv).map(|v| sm.mean[v] - sc.resampled_jac(v)).collect();
                for &d in &sm.mpi[s] {
                    let der = sc.movement_derivative(d);
                    let sop = self.masked_sum(|v| (diff[v] * der[v]) as f64);
                    g[gi] = -(2.0 / denom) * sop;
                    gi += 1;
                }
            }
        }
        let le = self.lambda_eff();
        let bg = self.field.bend_grad();
        for i in 0..nf {
            g[i] += le * bg[i];
        }
        g
    }

    pub fn hess(&mut self, p: &[f64]) -> Hess {
        self.set_field_params(p);
        if !self.mf {
            self.set_movement_params(p);
        }
        self.sm.update(&self.field);
        let sm = &self.sm;
        let n = sm.mask_count();
        let m = sm.nscans();
        let nv = sm.mean.len();
        let denom = (n * (m as u64 - 1)) as f64;
        let (hx, hy) = (sm.hasx, sm.hasy);
        // abc: aa, ab, ag, bb, bg, gg
        let mut abc: [Vec<f32>; 6] = std::array::from_fn(|_| vec![0.0f32; nv]);
        for i in 0..m {
            let s = &sm.scans[i];
            let alpha = s.alpha();
            let ad: Vec<f32> = (0..nv).map(|v| sm.mean_alpha[v] - alpha[v]).collect();
            let bd: Option<Vec<f32>> = hx.then(|| {
                let b = s.beta_gamma(0);
                (0..nv).map(|v| sm.mean_beta[v] - b[v]).collect()
            });
            let gd: Option<Vec<f32>> = hy.then(|| {
                let c = s.beta_gamma(1);
                (0..nv).map(|v| sm.mean_gamma[v] - c[v]).collect()
            });
            for v in 0..nv {
                abc[0][v] += ad[v] * ad[v];
                if let Some(b) = &bd {
                    abc[1][v] += ad[v] * b[v];
                    abc[3][v] += b[v] * b[v];
                }
                if let Some(c) = &gd {
                    abc[2][v] += ad[v] * c[v];
                    abc[5][v] += c[v] * c[v];
                    if let Some(b) = &bd {
                        abc[4][v] += b[v] * c[v];
                    }
                }
            }
        }
        let f = &self.field;
        let ones = vec![1.0f32; nv];
        let z = [0, 0, 0];
        let (dx, dy) = ([1, 0, 0], [0, 1, 0]);
        let mut band = f.jtj(z, z, &self.hadamard(&abc[0], &ones));
        if hx {
            band.add_sym(&f.jtj(z, dx, &self.hadamard(&abc[1], &ones)));
            band.add_scaled(&f.jtj(dx, dx, &self.hadamard(&abc[3], &ones)), 1.0);
        }
        if hy {
            band.add_sym(&f.jtj(z, dy, &self.hadamard(&abc[2], &ones)));
            band.add_scaled(&f.jtj(dy, dy, &self.hadamard(&abc[5], &ones)), 1.0);
        }
        if hx && hy {
            band.add_sym(&f.jtj(dx, dy, &self.hadamard(&abc[4], &ones)));
        }
        band.scale(2.0 / denom);
        let le = self.lambda_eff();
        if le != 0.0 {
            f.add_bend_hess(&mut band, le);
        }
        let nf = f.ncoef();
        let mut h = Hess { band, nf, nm: 0, inter: Vec::new(), mov: Vec::new() };
        if self.mf {
            return h;
        }
        // Movement derivatives of every scan with movement parameters.
        let derivs: Vec<Vec<Vec<f32>>> =
            (0..m).map(|s| sm.mpi[s].iter().map(|&d| sm.scans[s].movement_derivative(d)).collect()).collect();
        let nm = sm.n_movement_parameters();
        let mut offs = vec![0; m + 1];
        for s in 0..m {
            offs[s + 1] = offs[s] + sm.mpi[s].len();
        }
        let mut mov = vec![0.0; nm * nm];
        let mask = &sm.mask;
        let sop = |a: &[f32], b: &[f32]| par::sum(nv, |v| if mask[v] != 0 { (a[v] * b[v]) as f64 } else { 0.0 });
        for s1 in 1..m {
            for s2 in s1..m {
                let (n1, n2) = (sm.mpi[s1].len(), sm.mpi[s2].len());
                if s1 == s2 {
                    let sc = (2.0 / denom) * (1.0 - 1.0 / m as f64);
                    for d1 in 0..n1 {
                        for d2 in d1..n1 {
                            let v = sop(&derivs[s1][d1], &derivs[s1][d2]);
                            mov[(offs[s1] + d1) * nm + offs[s1] + d2] = sc * v;
                            mov[(offs[s1] + d2) * nm + offs[s1] + d1] = sc * v;
                        }
                    }
                } else {
                    let sc = -((1.0 / denom) * (2.0 / m as f64));
                    for d1 in 0..n1 {
                        for d2 in 0..n2 {
                            let v = sc * sop(&derivs[s1][d1], &derivs[s2][d2]);
                            mov[(offs[s1] + d1) * nm + offs[s2] + d2] = v;
                            mov[(offs[s2] + d2) * nm + offs[s1] + d1] = v;
                        }
                    }
                }
            }
        }
        let mut inter = vec![0.0; nm * nf];
        let mut col = 0;
        for s in 1..m {
            let sc = &sm.scans[s];
            let alpha = sc.alpha();
            let ad: Vec<f32> = (0..nv).map(|v| sm.mean_alpha[v] - alpha[v]).collect();
            let bd: Option<Vec<f32>> = hx.then(|| {
                let b = sc.beta_gamma(0);
                (0..nv).map(|v| sm.mean_beta[v] - b[v]).collect()
            });
            let gd: Option<Vec<f32>> = hy.then(|| {
                let c = sc.beta_gamma(1);
                (0..nv).map(|v| sm.mean_gamma[v] - c[v]).collect()
            });
            for d in 0..sm.mpi[s].len() {
                let dm = &derivs[s][d];
                let mut c: Vec<f64> = f.jte(z, &self.hadamard(dm, &ad)).iter().map(|v| -v).collect();
                if let Some(b) = &bd {
                    for (cv, jv) in c.iter_mut().zip(f.jte(dx, &self.hadamard(dm, b))) {
                        *cv -= jv;
                    }
                }
                if let Some(g) = &gd {
                    for (cv, jv) in c.iter_mut().zip(f.jte(dy, &self.hadamard(dm, g))) {
                        *cv -= jv;
                    }
                }
                let scl = 2.0 / denom;
                for (o, v) in inter[col * nf..(col + 1) * nf].iter_mut().zip(c) {
                    *o = v * scl;
                }
                col += 1;
            }
        }
        h.nm = nm;
        h.inter = inter;
        h.mov = mov;
        h
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_like_cpp_streams() {
        assert_eq!(fmt_g(2125.8912), "2125.89");
        assert_eq!(fmt_g(0.0), "0");
        assert_eq!(fmt_g(93.75504), "93.755");
        assert_eq!(fmt_g(126672.0), "126672");
        assert_eq!(fmt_g(0.310956), "0.310956");
        assert_eq!(fmt_g(1234567.0), "1.23457e+06");
        assert_eq!(fmt_g(0.00001234), "1.234e-05");
    }
}
