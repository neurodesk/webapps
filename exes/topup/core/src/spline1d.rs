// Rust port of FSL topup. Translated from basisfield/fsl_splines.h (Spline1D, cubic case) of
// FSL 6.0.7.20, by Jesper Andersson, FMRIB Image Analysis Group.
// Copyright (C) 2007-2014 University of Oxford.
// Distributed under the FSL licence, solely for non-commercial use; see LICENCE.FSL.
//
// Only cubic splines (topup's --splineorder=3) are ported.

/// `Spline1D<double>::kernel_value` for order 3. Derivatives are per voxel (divided by ksp).
pub fn kernel_value(x: f64, ksp: usize, deriv: u32) -> f64 {
    let ax = x.abs();
    let k = ksp as f64;
    match deriv {
        0 => {
            if ax <= 1.0 {
                (2.0 / 3.0) + (ax * ax) * (ax / 2.0 - 1.0)
            } else if ax < 2.0 {
                (1.0 / 6.0) * (2.0 - ax) * (2.0 - ax) * (2.0 - ax)
            } else {
                0.0
            }
        }
        1 => {
            if ax < 1e-6 {
                0.0
            } else if ax <= 1.0 {
                (x / ax) * (1.5 * ax * ax - 2.0 * ax) / k
            } else if ax < 2.0 {
                (x / ax) * (-0.5 * (2.0 - ax) * (2.0 - ax)) / k
            } else {
                0.0
            }
        }
        2 => {
            let kk = (ksp * ksp) as f64;
            if ax <= 1.0 {
                (3.0 * ax - 2.0) / kk
            } else if ax < 2.0 {
                (2.0 - ax) / kk
            } else {
                0.0
            }
        }
        _ => 0.0,
    }
}

/// A cubic B-spline along one axis with knot spacing `ksp` voxels.
#[derive(Clone, Debug)]
pub struct Spline1D {
    pub ksp: usize,
    pub deriv: u32,
    /// The spline sampled at integer voxel offsets, centred: length 4*ksp-1.
    pub kernel: Vec<f64>,
}

impl Spline1D {
    pub fn new(ksp: usize, deriv: u32) -> Self {
        assert!(ksp >= 1, "knot spacing must be positive");
        let n = 4 * ksp - 1;
        let coa = (n - 1) as f64 / 2.0;
        let kernel = (0..n).map(|i| kernel_value((i as f64 - coa) / ksp as f64, ksp, deriv)).collect();
        Spline1D { ksp, deriv, kernel }
    }

    pub fn n(&self) -> usize {
        self.kernel.len()
    }

    /// Number of coefficients needed for a field of `isz` voxels.
    pub fn ncoef(&self, isz: usize) -> usize {
        if self.ksp == 1 {
            isz
        } else {
            ((isz + 1) as f64 / self.ksp as f64).ceil() as usize + 2
        }
    }

    /// Voxel index (may be negative) of the centre of spline `c`.
    pub fn offset_into_field(&self, c: usize) -> isize {
        if self.ksp == 1 { c as isize } else { (c as isize - 1) * self.ksp as isize }
    }

    /// Voxels `[first, last)` that spline `c` covers within a field of `isz` voxels.
    pub fn range(&self, c: usize, isz: usize) -> (usize, usize) {
        let off = self.offset_into_field(c);
        let h = (self.n() / 2) as isize;
        let first = (off - h).max(0) as usize;
        let last = (off + h + 1).min(isz as isize).max(0) as usize;
        (first, last.max(first))
    }

    /// Index into the kernel of the first voxel in [`Self::range`].
    pub fn offset(&self, c: usize) -> usize {
        let off = self.offset_into_field(c);
        let h = (self.n() / 2) as isize;
        (-(off - h).min(0)) as usize
    }

    /// Splines `[first, last)` with support at (possibly fractional) voxel `vox`.
    pub fn range_of_splines(&self, vox: f64, csz: usize) -> (usize, usize) {
        let o0 = self.offset_into_field(0) as f64;
        let h = (self.n() as f64 + 1.0) / 2.0;
        let k = self.ksp as f64;
        let first = (((vox - o0 - h) / k).ceil() as i64).max(0) as usize;
        let last = (((vox - o0 + h) / k).ceil() as i64).min(csz as i64).max(0) as usize;
        (first, last)
    }

    /// Value of spline `c` at voxel `vox`.
    pub fn value_at_voxel(&self, vox: f64, c: usize) -> f64 {
        kernel_value((vox - self.offset_into_field(c) as f64) / self.ksp as f64, self.ksp, self.deriv)
    }

    /// Range of coefficients whose splines overlap spline `c` (`RangeOfOverlappingSplines`).
    pub fn overlapping(&self, c: usize, csz: usize) -> (usize, usize) {
        let r = if self.ksp == 1 { 2 } else { 3 };
        (c.saturating_sub(r), (c + r + 1).min(csz))
    }
}

/// The basis of one axis as a sparse matrix B(v, c), stored both ways round.
#[derive(Clone, Debug)]
pub struct Basis1D {
    pub isz: usize,
    pub csz: usize,
    /// For coefficient c: first voxel and the values on `[first, first+len)`.
    pub by_coef: Vec<(usize, Vec<f64>)>,
    /// For voxel v: (coefficient, value) pairs, coefficients ascending.
    pub by_vox: Vec<Vec<(usize, f64)>>,
}

impl Basis1D {
    pub fn new(sp: &Spline1D, isz: usize, csz: usize) -> Self {
        let mut by_coef = Vec::with_capacity(csz);
        let mut by_vox = vec![Vec::new(); isz];
        for c in 0..csz {
            let (f, l) = sp.range(c, isz);
            let o = sp.offset(c);
            let vals: Vec<f64> = (f..l).map(|v| sp.kernel[o + v - f]).collect();
            for (n, &val) in vals.iter().enumerate() {
                by_vox[f + n].push((c, val));
            }
            by_coef.push((f, vals));
        }
        Basis1D { isz, csz, by_coef, by_vox }
    }

    /// Dense isz x csz matrix, row-major (`GetAMatrix`).
    pub fn dense(&self) -> Vec<f64> {
        let mut a = vec![0.0; self.isz * self.csz];
        for (c, (f, vals)) in self.by_coef.iter().enumerate() {
            for (n, &v) in vals.iter().enumerate() {
                a[(f + n) * self.csz + c] = v;
            }
        }
        a
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ncoef_matches_fsl_fieldcoef_sizes() {
        // 116x116x82 at 2 mm with 4 mm warps gives a 61x61x44 topup_fieldcoef.
        let sp = Spline1D::new(2, 0);
        assert_eq!(sp.ncoef(116), 61);
        assert_eq!(sp.ncoef(82), 44);
        assert_eq!(Spline1D::new(1, 0).ncoef(10), 10);
    }

    #[test]
    fn kernel_is_partition_of_unity() {
        for ksp in 1..6 {
            let sp = Spline1D::new(ksp, 0);
            let isz = 40;
            let b = Basis1D::new(&sp, isz, sp.ncoef(isz));
            // With ksp 1 the outermost voxels lack their outer neighbour spline.
            let edge = usize::from(ksp == 1);
            for v in edge..isz - edge {
                let s: f64 = b.by_vox[v].iter().map(|x| x.1).sum();
                assert!((s - 1.0).abs() < 1e-12, "ksp {ksp} voxel {v}: {s}");
            }
        }
    }
}
