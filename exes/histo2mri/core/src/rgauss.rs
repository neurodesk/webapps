//! `sitk.RecursiveGaussian` (ITK RecursiveGaussianImageFilter, zero order, Deriche IIR) along one
//! line, in double precision exactly as ITK 5.4 computes it.

/// Recursive filter coefficients of `RecursiveGaussianImageFilter::SetUp` (zero order, no
/// normalisation across scale).
#[derive(Debug, Clone, Copy)]
pub struct Deriche {
    n: [f64; 4],
    d: [f64; 4],
    m: [f64; 4],
    bn: [f64; 4],
    bm: [f64; 4],
}

impl Deriche {
    /// Coefficients for `sigma` (physical units) on a line with pixel `spacing`.
    pub fn new(sigma: f64, spacing: f64) -> Deriche {
        let spacing = spacing.abs();
        let sigmad = sigma / spacing;
        let (a1, b1, w1, l1) = (1.3530f64, 1.8151f64, 0.6681f64, -1.3932f64);
        let (a2, b2, w2, l2) = (-0.3531f64, 0.0902f64, 2.0787f64, -1.3732f64);

        // ComputeDCoefficients
        let cos1 = (w1 / sigmad).cos();
        let cos2 = (w2 / sigmad).cos();
        let exp1 = (l1 / sigmad).exp();
        let exp2 = (l2 / sigmad).exp();
        let d4 = exp1 * exp1 * exp2 * exp2;
        let mut d3 = -2.0 * cos1 * exp1 * exp2 * exp2;
        d3 += -2.0 * cos2 * exp2 * exp1 * exp1;
        let mut d2 = 4.0 * cos2 * cos1 * exp1 * exp2;
        d2 += exp1 * exp1 + exp2 * exp2;
        let d1 = -2.0 * (exp2 * cos2 + exp1 * cos1);
        let sd = 1.0 + d1 + d2 + d3 + d4;

        // ComputeNCoefficients
        let sin1 = (w1 / sigmad).sin();
        let sin2 = (w2 / sigmad).sin();
        let n0 = a1 + a2;
        let mut n1 = exp2 * (b2 * sin2 - (a2 + 2.0 * a1) * cos2);
        n1 += exp1 * (b1 * sin1 - (a1 + 2.0 * a2) * cos1);
        let mut n2 = (a1 + a2) * cos2 * cos1;
        n2 -= b1 * cos2 * sin1 + b2 * cos1 * sin2;
        n2 *= 2.0 * exp1 * exp2;
        n2 += a2 * exp1 * exp1 + a1 * exp2 * exp2;
        let mut n3 = exp2 * exp1 * exp1 * (b2 * sin2 - a2 * cos2);
        n3 += exp1 * exp2 * exp2 * (b1 * sin1 - a1 * cos1);
        let sn = n0 + n1 + n2 + n3;

        let alpha0 = 2.0 * sn / sd - n0;
        let across = 1.0;
        let n0 = n0 * (across / alpha0);
        let n1 = n1 * (across / alpha0);
        let n2 = n2 * (across / alpha0);
        let n3 = n3 * (across / alpha0);

        // ComputeRemainingCoefficients(symmetric = true)
        let m1 = n1 - d1 * n0;
        let m2 = n2 - d2 * n0;
        let m3 = n3 - d3 * n0;
        let m4 = -d4 * n0;
        let sn = n0 + n1 + n2 + n3;
        let sm = m1 + m2 + m3 + m4;
        let sd = 1.0 + d1 + d2 + d3 + d4;
        Deriche {
            n: [n0, n1, n2, n3],
            d: [d1, d2, d3, d4],
            m: [m1, m2, m3, m4],
            bn: [d1 * sn / sd, d2 * sn / sd, d3 * sn / sd, d4 * sn / sd],
            bm: [d1 * sm / sd, d2 * sm / sd, d3 * sm / sd, d4 * sm / sd],
        }
    }

    /// `RecursiveSeparableImageFilter::FilterDataArray`: filters `data` into `outs`;
    /// `scratch` must have the same length (>= 4).
    pub fn filter(&self, outs: &mut [f64], data: &[f64], scratch: &mut [f64]) {
        let ln = data.len();
        assert!(ln >= 4 && outs.len() == ln && scratch.len() == ln);
        let [n0, n1, n2, n3] = self.n;
        let [d1, d2, d3, d4] = self.d;
        let [m1, m2, m3, m4] = self.m;
        let [bn1, bn2, bn3, bn4] = self.bn;
        let [bm1, bm2, bm3, bm4] = self.bm;
        #[inline(always)]
        fn ema(a1: f64, b1: f64, a2: f64, b2: f64, a3: f64, b3: f64, a4: f64, b4: f64) -> f64 {
            a1 * b1 + a2 * b2 + a3 * b3 + a4 * b4
        }
        let s1 = outs;
        let v1 = data[0];
        s1[0] = ema(v1, n0, v1, n1, v1, n2, v1, n3);
        s1[1] = ema(data[1], n0, v1, n1, v1, n2, v1, n3);
        s1[2] = ema(data[2], n0, data[1], n1, v1, n2, v1, n3);
        s1[3] = ema(data[3], n0, data[2], n1, data[1], n2, v1, n3);
        s1[0] -= ema(v1, bn1, v1, bn2, v1, bn3, v1, bn4);
        s1[1] -= ema(s1[0], d1, v1, bn2, v1, bn3, v1, bn4);
        s1[2] -= ema(s1[1], d1, s1[0], d2, v1, bn3, v1, bn4);
        s1[3] -= ema(s1[2], d1, s1[1], d2, s1[0], d3, v1, bn4);
        for i in 4..ln {
            s1[i] = ema(
                data[i],
                n0,
                data[i - 1],
                n1,
                data[i - 2],
                n2,
                data[i - 3],
                n3,
            );
            s1[i] -= ema(s1[i - 1], d1, s1[i - 2], d2, s1[i - 3], d3, s1[i - 4], d4);
        }
        let s2 = scratch;
        let v2 = data[ln - 1];
        s2[ln - 1] = ema(v2, m1, v2, m2, v2, m3, v2, m4);
        s2[ln - 2] = ema(data[ln - 1], m1, v2, m2, v2, m3, v2, m4);
        s2[ln - 3] = ema(data[ln - 2], m1, data[ln - 1], m2, v2, m3, v2, m4);
        s2[ln - 4] = ema(data[ln - 3], m1, data[ln - 2], m2, data[ln - 1], m3, v2, m4);
        s2[ln - 1] -= ema(v2, bm1, v2, bm2, v2, bm3, v2, bm4);
        s2[ln - 2] -= ema(s2[ln - 1], d1, v2, bm2, v2, bm3, v2, bm4);
        s2[ln - 3] -= ema(s2[ln - 2], d1, s2[ln - 1], d2, v2, bm3, v2, bm4);
        s2[ln - 4] -= ema(s2[ln - 3], d1, s2[ln - 2], d2, s2[ln - 1], d3, v2, bm4);
        let mut i = ln - 4;
        while i > 0 {
            s2[i - 1] = ema(
                data[i],
                m1,
                data[i + 1],
                m2,
                data[i + 2],
                m3,
                data[i + 3],
                m4,
            );
            s2[i - 1] -= ema(s2[i], d1, s2[i + 1], d2, s2[i + 2], d3, s2[i + 3], d4);
            i -= 1;
        }
        for i in 0..ln {
            s1[i] += s2[i];
        }
    }
}
