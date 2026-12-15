// Rust port of FSL topup. Translated from topup/topup_costfunctions.cpp (TopupScan,
// TopupScanManager) and warpfns/warpfns.h (raw_general_transform, displacements_no_iT) of FSL
// 6.0.7.20, by Jesper Andersson, FMRIB Image Analysis Group. Copyright (C) 2009-2012 University
// of Oxford.
// Distributed under the FSL licence, solely for non-commercial use; see LICENCE.FSL.

use crate::field::SplineField;
use crate::imgops;
use crate::par;
use crate::rigid::{self, M4};
use crate::splinterp::SplineInterp;
use crate::volume::Vol;

/// One scan (volume) with its phase-encode vector, readout time and movement parameters.
pub struct Scan {
    pub orig: Vol,
    pub regrid: Vol,
    pub subsamp: Vol,
    pub smooth: Vol,
    smooth_interp: Option<SplineInterp>,
    pub pevec: [f64; 2],
    pub rotime: f64,
    pub mp: [f64; 6],
    uptodate: bool,
    pub resampled: Vec<f32>,
    pub derivs: [Vec<f32>; 3],
    pub mask: Vec<u8>,
    pub jac: Vec<f32>,
}

/// Field values and derivatives shared by every scan at one update.
pub struct FieldSamples {
    pub val: Vec<f64>,
    pub dx: Option<Vec<f64>>,
    pub dy: Option<Vec<f64>>,
}

impl Scan {
    pub fn new(scan: Vol, pevec: [f64; 2], rotime: f64) -> Self {
        Scan {
            regrid: scan.clone(),
            subsamp: scan.clone(),
            smooth: scan.clone(),
            orig: scan,
            smooth_interp: None,
            pevec,
            rotime,
            mp: [0.0; 6],
            uptodate: false,
            resampled: Vec::new(),
            derivs: [Vec::new(), Vec::new(), Vec::new()],
            mask: Vec::new(),
            jac: Vec::new(),
        }
    }

    pub fn has_beta(&self) -> bool {
        self.pevec[0] != 0.0
    }

    pub fn has_gamma(&self) -> bool {
        self.pevec[1] != 0.0
    }

    /// Extrapolation validity (out-of-FOV samples allowed) along x, y and z.
    fn validity(&self) -> [bool; 3] {
        let (x, y) = (self.pevec[0] != 0.0, self.pevec[1] != 0.0);
        [x && !y, y && !x, false]
    }

    /// Subsampling factor (regridded size / subsampled size).
    pub fn ss(&self) -> usize {
        self.regrid.dims[0] / self.subsamp.dims[0]
    }

    pub fn target_size(&self) -> [usize; 3] {
        let ss = self.ss();
        std::array::from_fn(|a| self.orig.dims[a] / ss)
    }

    pub fn target_vxs(&self) -> [f64; 3] {
        let ss = self.ss() as f32;
        std::array::from_fn(|a| (ss * self.orig.vxs[a]) as f64)
    }

    pub fn regrid_to(&mut self, size: [usize; 3]) {
        if size == self.orig.dims {
            self.regrid = self.orig.clone();
        } else {
            let interp = SplineInterp::new(&self.orig.data, self.orig.dims);
            self.regrid = imgops::regrid(&self.orig, &interp, size);
            self.uptodate = false;
            self.subsamp = self.regrid.clone();
            self.set_smooth(self.subsamp.clone());
        }
    }

    pub fn subsample(&mut self, ss: usize) {
        self.subsamp = imgops::subsample(&self.regrid, ss);
        self.uptodate = false;
        self.set_smooth(self.subsamp.clone());
    }

    pub fn smooth_by(&mut self, fwhm: f64) {
        let s = if fwhm == 0.0 { self.subsamp.clone() } else { imgops::smooth(&self.subsamp, fwhm) };
        self.set_smooth(s);
        self.uptodate = false;
    }

    fn set_smooth(&mut self, v: Vol) {
        self.smooth = v;
        self.smooth_interp = None;
    }

    pub fn set_movement_parameters(&mut self, mp: [f64; 6]) {
        if (0..6).any(|i| (mp[i] - self.mp[i]).abs() > 1e-9) {
            self.uptodate = false;
            self.mp = mp;
        }
    }

    pub fn set_up_to_date(&mut self, v: bool) {
        self.uptodate = v;
    }

    pub fn up_to_date(&self) -> bool {
        self.uptodate
    }

    pub fn mp_to_matrix(&self, mp: &[f64; 6]) -> M4 {
        rigid::movpar_to_matrix(mp, self.subsamp.dims, self.subsamp.vxs)
    }

    /// `TopupScan::update`: resampled image, its derivatives, mask and Jacobian.
    pub fn update(&mut self, field: &SplineField, fs: &FieldSamples) {
        if self.uptodate {
            return;
        }
        if self.smooth_interp.is_none() {
            self.smooth_interp = Some(SplineInterp::new(&self.smooth.data, self.smooth.dims));
        }
        let interp = self.smooth_interp.as_ref().unwrap();
        let tsz = self.target_size();
        let tvxs = self.target_vxs();
        let nvox = tsz[0] * tsz[1] * tsz[2];
        // Displacements (mm) for the non-subsampled data.
        let sy = (self.rotime * self.pevec[1] * self.orig.vxs[1] as f64) as f32;
        let sx = (self.rotime * self.pevec[0] * self.orig.vxs[0] as f64) as f32;
        let a = rigid::mul(&rigid::inv(&self.mp_to_matrix(&self.mp)), &rigid::diag(tvxs));
        let fvxs = self.smooth.vxs;
        let mdiag: [f32; 3] = std::array::from_fn(|i| (1.0 / fvxs[i] as f64) as f32);
        let af: [[f32; 4]; 3] = std::array::from_fn(|r| std::array::from_fn(|c| a[r][c] as f32));
        let valid = self.validity();
        let fd = self.smooth.dims;
        let tol = 1e-8;
        struct Out {
            res: Vec<f32>,
            d: [Vec<f32>; 3],
            m: Vec<u8>,
        }
        let slab = tsz[0] * tsz[1];
        let parts: Vec<Out> = par::map(tsz[2], |k| {
            let mut o = Out { res: vec![0.0; slab], d: [vec![0.0; slab], vec![0.0; slab], vec![0.0; slab]], m: vec![0; slab] };
            for j in 0..tsz[1] {
                for i in 0..tsz[0] {
                    let n = j * tsz[0] + i;
                    let v = k * slab + n;
                    let (fi, fj, fk) = (i as f32, j as f32, k as f32);
                    let mut x: [f32; 3] =
                        std::array::from_fn(|r| fi * af[r][0] + fj * af[r][1] + fk * af[r][2] + af[r][3]);
                    let f0 = fs.val[v] as f32;
                    x[0] += f0 * sx;
                    x[1] += sy * f0;
                    let xx: [f32; 3] = std::array::from_fn(|r| x[r] * mdiag[r]);
                    let (val, dd) = interp.value_and_derivs(xx[0] as f64, xx[1] as f64, xx[2] as f64);
                    o.res[n] = val as f32;
                    for r in 0..3 {
                        o.d[r][n] = dd[r] as f32;
                    }
                    let ok = (0..3).all(|r| {
                        let c = xx[r] as f64;
                        valid[r] || (c + tol >= 0.0 && c <= (fd[r] - 1) as f64 + tol)
                    });
                    o.m[n] = ok as u8;
                }
            }
            o
        });
        self.resampled = Vec::with_capacity(nvox);
        self.derivs = [Vec::with_capacity(nvox), Vec::with_capacity(nvox), Vec::with_capacity(nvox)];
        self.mask = Vec::with_capacity(nvox);
        for p in parts {
            self.resampled.extend_from_slice(&p.res);
            for r in 0..3 {
                self.derivs[r].extend_from_slice(&p.d[r]);
            }
            self.mask.extend_from_slice(&p.m);
        }
        // Zero a frame in the non-phase-encode directions of the mask.
        let [nx, ny, nz] = tsz;
        let id = |i: usize, j: usize, k: usize| (k * ny + j) * nx + i;
        for j in 0..ny {
            for i in 0..nx {
                self.mask[id(i, j, 0)] = 0;
                self.mask[id(i, j, nz - 1)] = 0;
            }
        }
        let (px, py) = (self.pevec[0] != 0.0, self.pevec[1] != 0.0);
        if px && !py {
            for k in 0..nz {
                for i in 0..nx {
                    self.mask[id(i, 0, k)] = 0;
                    self.mask[id(i, ny - 1, k)] = 0;
                }
            }
        } else if !px && py {
            for k in 0..nz {
                for j in 0..ny {
                    self.mask[id(0, j, k)] = 0;
                    self.mask[id(nx - 1, j, k)] = 0;
                }
            }
        }
        // Jacobian of the displacement field.
        self.jac = if px != py {
            let (sf, d, vxs) = if px {
                (self.rotime * self.pevec[0] * self.orig.vxs[0] as f64, fs.dx.as_ref().unwrap(), field.vxs[0])
            } else {
                (self.rotime * self.pevec[1] * self.orig.vxs[1] as f64, fs.dy.as_ref().unwrap(), field.vxs[1])
            };
            d.iter().map(|&g| (1.0 + (1.0 / vxs) * (sf * g)) as f32).collect()
        } else {
            let (ax, ay) = (
                self.rotime * self.pevec[0] * self.orig.vxs[0] as f64,
                self.rotime * self.pevec[1] * self.orig.vxs[1] as f64,
            );
            let (dx, dy) = (fs.dx.as_ref().unwrap(), fs.dy.as_ref().unwrap());
            let (vx, vy) = (field.vxs[0], field.vxs[1]);
            dx.iter()
                .zip(dy)
                .map(|(&gx, &gy)| {
                    // Displacement x = ax*f and y = ay*f, so dx/dy = ax*f_y etc.
                    let (a, b, c, d) = (ax * gx / vx, ax * gy / vy, ay * gx / vx, ay * gy / vy);
                    ((1.0 + a) * (1.0 + d) - b * c) as f32
                })
                .collect()
        };
        self.uptodate = true;
    }

    /// `GetResampled`: jac * resampled.
    pub fn resampled_jac(&self, v: usize) -> f32 {
        self.jac[v] * self.resampled[v]
    }

    fn sf_sub_orig(&self) -> [f64; 3] {
        std::array::from_fn(|a| self.subsamp.vxs[a] as f64 / self.orig.vxs[a] as f64)
    }

    /// `GetAlpha` at every voxel.
    pub fn alpha(&self) -> Vec<f32> {
        let sf = self.sf_sub_orig();
        let (px, py) = (self.pevec[0] != 0.0, self.pevec[1] != 0.0);
        if px && !py {
            let c = (self.rotime / sf[0] * self.pevec[0]) as f32;
            self.derivs[0].iter().zip(&self.jac).map(|(&d, &j)| c * d * j).collect()
        } else if !px && py {
            let c = (self.rotime / sf[1] * self.pevec[1]) as f32;
            self.derivs[1].iter().zip(&self.jac).map(|(&d, &j)| c * d * j).collect()
        } else {
            let r = self.rotime as f32;
            let (ex, ey) = (self.pevec[0] as f32, self.pevec[1] as f32);
            let (s0, s1) = (sf[0] as f32, sf[1] as f32);
            (0..self.jac.len())
                .map(|v| r * ((ex * self.derivs[0][v]) / s0 + (ey * self.derivs[1][v]) / s1) * self.jac[v])
                .collect()
        }
    }

    /// `GetBeta` (axis 0) or `GetGamma` (axis 1) at every voxel.
    pub fn beta_gamma(&self, axis: usize) -> Vec<f32> {
        if self.pevec[axis] == 0.0 {
            return vec![0.0; self.resampled.len()];
        }
        let ss = (self.target_vxs()[axis] / self.orig.vxs[axis] as f64) as f32;
        let c = (self.rotime / ss as f64 * self.pevec[axis]) as f32;
        self.resampled.iter().map(|&r| c * r).collect()
    }

    /// `GetMovementDerivative` for movement parameter `i` (0-5).
    pub fn movement_derivative(&self, i: usize) -> Vec<f32> {
        let tsz = self.target_size();
        let tvxs = self.target_vxs();
        let sdim = self.subsamp.vxs;
        let sf: [f64; 3] = std::array::from_fn(|a| tvxs[a] / sdim[a] as f64);
        let tiny = if i > 2 { 1e-5 } else { 1e-4 };
        let mut p = self.mp;
        p[i] += tiny;
        let s = rigid::diag(std::array::from_fn(|a| tvxs[a] as f32 as f64));
        let si = rigid::inv(&s);
        let t1 = rigid::mul(&rigid::mul(&si, &rigid::inv(&self.mp_to_matrix(&self.mp))), &s);
        let t2 = rigid::mul(&rigid::mul(&si, &rigid::inv(&self.mp_to_matrix(&p))), &s);
        let ftiny = tiny as f32;
        let slab = tsz[0] * tsz[1];
        let mut out = vec![0.0f32; slab * tsz[2]];
        par::for_chunks(&mut out, slab, |k, o| {
            for j in 0..tsz[1] {
                for ii in 0..tsz[0] {
                    let x = [ii as f64, j as f64, k as f64, 1.0];
                    let y1 = rigid::apply(&t1, x);
                    let y2 = rigid::apply(&t2, x);
                    let n = j * tsz[0] + ii;
                    let v = k * slab + n;
                    let r = (sf[0] * (y2[0] - y1[0]) * self.derivs[0][v] as f64
                        + sf[1] * (y2[1] - y1[1]) * self.derivs[1][v] as f64
                        + sf[2] * (y2[2] - y1[2]) * self.derivs[2][v] as f64) as f32;
                    o[n] = (r / ftiny) * self.jac[v];
                }
            }
        });
        out
    }
}

/// `TopupScanManager`.
pub struct Manager {
    pub scans: Vec<Scan>,
    /// Movement parameters estimated for each scan (indices into 0..6).
    pub mpi: Vec<Vec<usize>>,
    pub hasx: bool,
    pub hasy: bool,
    pub ss: usize,
    pub fwhm: f64,
    regrid_sz: [usize; 3],
    up_to_date: bool,
    pub mean: Vec<f32>,
    pub mask: Vec<u8>,
    pub mean_alpha: Vec<f32>,
    pub mean_beta: Vec<f32>,
    pub mean_gamma: Vec<f32>,
}

fn have_different_signs(a: f64, b: f64) -> bool {
    (a < 0.0) != (b < 0.0)
}

impl Manager {
    pub fn new(vols: Vec<Vol>, pevecs: &[[f64; 2]], rotimes: &[f64]) -> Self {
        let scans: Vec<Scan> = vols.into_iter().zip(pevecs).zip(rotimes).map(|((v, &p), &r)| Scan::new(v, p, r)).collect();
        let (mut hasx, mut hasy) = (false, false);
        let (mut first_x, mut first_y) = (0.0, 0.0);
        let mut index_five = 0;
        for (i, s) in scans.iter().enumerate() {
            let pe = s.pevec;
            if pe[0] != 0.0 {
                hasx = true;
                if first_x == 0.0 {
                    first_x = pe[0];
                } else if have_different_signs(first_x, pe[0]) && index_five == 0 {
                    index_five = i;
                }
            }
            if pe[1] != 0.0 {
                hasy = true;
                if first_y == 0.0 {
                    first_y = pe[1];
                } else if have_different_signs(first_y, pe[1]) && index_five == 0 {
                    index_five = i;
                }
            }
        }
        let mut mpi = vec![Vec::new(); scans.len()];
        for i in 1..scans.len() {
            mpi[i] = if hasx && hasy {
                (0..6).collect()
            } else if i == index_five {
                if hasx { (1..6).collect() } else { vec![0, 2, 3, 4, 5] }
            } else {
                (0..6).collect()
            };
        }
        let regrid_sz = scans[0].orig.dims;
        Manager {
            scans,
            mpi,
            hasx,
            hasy,
            ss: 1,
            fwhm: 0.0,
            regrid_sz,
            up_to_date: false,
            mean: Vec::new(),
            mask: Vec::new(),
            mean_alpha: Vec::new(),
            mean_beta: Vec::new(),
            mean_gamma: Vec::new(),
        }
    }

    pub fn nscans(&self) -> usize {
        self.scans.len()
    }

    pub fn n_movement_parameters(&self) -> usize {
        self.mpi.iter().map(|m| m.len()).sum()
    }

    pub fn target_size(&self) -> [usize; 3] {
        self.scans[0].target_size()
    }

    pub fn target_vxs(&self) -> [f64; 3] {
        self.scans[0].target_vxs()
    }

    pub fn regrid_size(&self) -> [usize; 3] {
        self.regrid_sz
    }

    pub fn field_updated(&mut self) {
        self.up_to_date = false;
        for s in &mut self.scans {
            s.set_up_to_date(false);
        }
    }

    pub fn regrid(&mut self, size: [usize; 3]) {
        if size != self.regrid_sz {
            self.regrid_sz = size;
            self.up_to_date = false;
            let (ss, fwhm) = (self.ss, self.fwhm);
            for s in &mut self.scans {
                s.regrid_to(size);
                s.subsample(ss);
                s.smooth_by(fwhm);
            }
        }
    }

    pub fn subsample(&mut self, ss: usize) {
        if ss != self.ss {
            self.ss = ss;
            self.up_to_date = false;
            let fwhm = self.fwhm;
            for s in &mut self.scans {
                s.subsample(ss);
                s.smooth_by(fwhm);
            }
        }
    }

    pub fn smooth(&mut self, fwhm: f64) {
        if fwhm != self.fwhm {
            self.fwhm = fwhm;
            self.up_to_date = false;
            for s in &mut self.scans {
                s.smooth_by(fwhm);
            }
        }
    }

    pub fn movement_parameters(&self) -> Vec<f64> {
        let mut out = Vec::new();
        for (s, idx) in self.scans.iter().zip(&self.mpi) {
            out.extend(idx.iter().map(|&j| s.mp[j]));
        }
        out
    }

    pub fn set_movement_parameters(&mut self, p: &[f64]) {
        let mut at = 0;
        for i in 0..self.scans.len() {
            let n = self.mpi[i].len();
            let tmp = &p[at..at + n];
            at += n;
            if n > 0 {
                let mut mp = [0.0; 6];
                for (j, &k) in self.mpi[i].iter().enumerate() {
                    mp[k] = tmp[j];
                }
                self.scans[i].set_movement_parameters(mp);
            }
            if !self.scans[i].up_to_date() {
                self.up_to_date = false;
            }
        }
    }

    /// `TopupScanManager::update`.
    pub fn update(&mut self, field: &SplineField) {
        if self.up_to_date && self.scans.iter().all(|s| s.up_to_date()) {
            return;
        }
        let need_dx = self.hasx;
        let need_dy = self.hasy;
        let fs = FieldSamples {
            val: field.field([0, 0, 0]),
            dx: need_dx.then(|| field.field([1, 0, 0])),
            dy: need_dy.then(|| field.field([0, 1, 0])),
        };
        for s in &mut self.scans {
            s.update(field, &fs);
        }
        let m = self.scans.len();
        let s0 = &self.scans[0];
        let n = s0.jac.len();
        let mut mean: Vec<f32> = (0..n).map(|v| s0.resampled_jac(v)).collect();
        let mut mask = s0.mask.clone();
        let mut ma = s0.alpha();
        let mut mb = if self.hasx { s0.beta_gamma(0) } else { Vec::new() };
        let mut mg = if self.hasy { s0.beta_gamma(1) } else { Vec::new() };
        for s in &self.scans[1..] {
            for v in 0..n {
                mean[v] += s.resampled_jac(v);
                mask[v] *= s.mask[v];
            }
            for (a, b) in ma.iter_mut().zip(s.alpha()) {
                *a += b;
            }
            if s.has_beta() {
                for (a, b) in mb.iter_mut().zip(s.beta_gamma(0)) {
                    *a += b;
                }
            }
            if s.has_gamma() {
                for (a, b) in mg.iter_mut().zip(s.beta_gamma(1)) {
                    *a += b;
                }
            }
        }
        let mf = m as f32;
        for v in mean.iter_mut().chain(ma.iter_mut()).chain(mb.iter_mut()).chain(mg.iter_mut()) {
            *v /= mf;
        }
        self.mean = mean;
        self.mask = mask;
        self.mean_alpha = ma;
        self.mean_beta = mb;
        self.mean_gamma = mg;
        self.up_to_date = true;
    }

    /// `GetScan(i)`: jac * resampled (unmasked).
    pub fn scan(&self, i: usize) -> Vec<f32> {
        let s = &self.scans[i];
        (0..s.jac.len()).map(|v| s.resampled_jac(v)).collect()
    }

    pub fn mask_count(&self) -> u64 {
        self.mask.iter().map(|&m| m as u64).sum()
    }
}
