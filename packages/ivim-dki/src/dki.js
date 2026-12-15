// Diffusion Kurtosis Imaging (DKI) engine:
// OLS and two-step WLS (Veraart et al. 2013), exact spherical-average MK (analytic azimuthal
// integration + 40-point cubic-mapped Gauss-Legendre quadrature, equivalent to Tabesh et al. 2011),
// exact AK, cancellation-free closed-form RK, and Hansen et al. (2013) Mean Kurtosis Tensor (MKT).

import { clusterDkiShells } from './gradients.js';
import { eigenSym3x3, factorizeQr, gaussLegendre, solveQrLeastSquares, solveWithQr } from './linalg.js';

export const DKI_ESTIMATORS = Object.freeze(['wls', 'ols']);
export const KURTOSIS_CLIP_MIN = -3 / 7;
export const KURTOSIS_CLIP_MAX = 10;

const DEGEN_AXIS_TOL = 1e-4;
const PD_REL_FLOOR = 1e-4;
const PD_ABS_FLOOR = 1e-6; // in 10^-3 mm^2/s

// Precomputed 40-point cubic-mapped Gauss-Legendre rule on t = s^3 in [0, 1] (dt = 3 s^2 ds)
// for exact, cancellation-free, branch-free Mean Kurtosis spherical integration across all
// positive-definite eigenvalue spectra (< 1e-13 rel error up to 100:1 anisotropy, < 1e-10 at 1000:1).
const GL_N = 40;
const { nodes: _glNodes, weights: _glWeights } = gaussLegendre(GL_N);
const MK_T2 = new Float64Array(GL_N);
const MK_OMT2 = new Float64Array(GL_N);
const MK_WT = new Float64Array(GL_N);
for (let i = 0; i < GL_N; i++) {
  const s = 0.5 * (_glNodes[i] + 1);
  const ws = 0.5 * _glWeights[i];
  const t = s * s * s;
  MK_T2[i] = t * t;
  MK_OMT2[i] = 1 - t * t;
  MK_WT[i] = 3 * s * s * ws;
}

// Symmetric 4th-order tensor index table (15 unique components, matching DIPY ordering)
const W_INDEX_TUPLES = [
  [0, 0, 0, 0], // 0: xxxx (1)
  [1, 1, 1, 1], // 1: yyyy (1)
  [2, 2, 2, 2], // 2: zzzz (1)
  [0, 0, 0, 1], // 3: xxxy (4)
  [0, 0, 0, 2], // 4: xxxz (4)
  [0, 1, 1, 1], // 5: xyyy (4)
  [1, 1, 1, 2], // 6: yyyz (4)
  [0, 2, 2, 2], // 7: xzzz (4)
  [1, 2, 2, 2], // 8: yzzz (4)
  [0, 0, 1, 1], // 9: xxyy (6)
  [0, 0, 2, 2], // 10: xxzz (6)
  [1, 1, 2, 2], // 11: yyzz (6)
  [0, 0, 1, 2], // 12: xxyz (12)
  [0, 1, 1, 2], // 13: xyyz (12)
  [0, 1, 2, 2], // 14: xyzz (12)
];
const W_MULT = [1, 1, 1, 4, 4, 4, 4, 4, 4, 6, 6, 6, 12, 12, 12];

// Precompute map from each of 81 ordered 4-tuples (i,j,k,l) to its unique index in 0..14
const FULL4_TO_SYM = new Uint8Array(81);
{
  const keyMap = new Map();
  for (let idx = 0; idx < 15; idx++) {
    keyMap.set(W_INDEX_TUPLES[idx].join(','), idx);
  }
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      for (let k = 0; k < 3; k++) {
        for (let l = 0; l < 3; l++) {
          const sorted = [i, j, k, l].sort((a, b) => a - b).join(',');
          FULL4_TO_SYM[i * 27 + j * 9 + k * 3 + l] = keyMap.get(sorted);
        }
      }
    }
  }
}

/**
 * Build the M x 22 DKI design matrix in scaled units b_tilde = b / 1000 (ms/um^2):
 * Columns 0..5:   -b_tilde * [gx^2, gy^2, gz^2, 2 gx gy, 2 gx gz, 2 gy gz]
 * Columns 6..20:  (b_tilde^2 / 6) * mult_q * g_i g_j g_k g_l  (15 unique V = Dbar^2 W components)
 * Column  21:     1  (ln S0)
 */
export function buildDkiDesignMatrix(bvals, bvecs, activeIndices) {
  const m = activeIndices.length;
  const X = new Float64Array(m * 22);
  for (let r = 0; r < m; r++) {
    const idx = activeIndices[r];
    const bt = bvals[idx] / 1000;
    const bt2Over6 = (bt * bt) / 6;
    const [gx, gy, gz] = bvecs[idx];
    const g = [gx, gy, gz];
    const off = r * 22;
    X[off + 0] = -bt * gx * gx;
    X[off + 1] = -bt * gy * gy;
    X[off + 2] = -bt * gz * gz;
    X[off + 3] = -2 * bt * gx * gy;
    X[off + 4] = -2 * bt * gx * gz;
    X[off + 5] = -2 * bt * gy * gz;
    for (let q = 0; q < 15; q++) {
      const [i, j, k, l] = W_INDEX_TUPLES[q];
      X[off + 6 + q] = bt2Over6 * W_MULT[q] * g[i] * g[j] * g[k] * g[l];
    }
    X[off + 21] = 1;
  }
  return X;
}

/**
 * Contract symmetric 4th-order tensor V (15 unique components) with 4 unit vectors a, b, c, d.
 */
function contractV(V15, a, b, c, d) {
  let sum = 0;
  for (let i = 0; i < 3; i++) {
    const ai = a[i];
    if (ai === 0) continue;
    for (let j = 0; j < 3; j++) {
      const aibj = ai * b[j];
      if (aibj === 0) continue;
      for (let k = 0; k < 3; k++) {
        const aibjck = aibj * c[k];
        if (aibjck === 0) continue;
        const base = i * 27 + j * 9 + k * 3;
        sum +=
          aibjck *
          (V15[FULL4_TO_SYM[base]] * d[0] +
            V15[FULL4_TO_SYM[base + 1]] * d[1] +
            V15[FULL4_TO_SYM[base + 2]] * d[2]);
      }
    }
  }
  return sum;
}

/**
 * Exact spherical-average weights for Mean Kurtosis (Tabesh et al. 2011):
 *   MK = c11 * V~_1111 + c22 * V~_2222 + c33 * V~_3333 + c12 * V~_1122 + c13 * V~_1133 + c23 * V~_2233
 * where:
 *   c_pp = (1 / 4pi) \iint_{S^2} u_p^4 / (l1 u1^2 + l2 u2^2 + l3 u3^2)^2 dOmega
 *   c_pq = 6 * (1 / 4pi) \iint_{S^2} u_p^2 u_q^2 / (l1 u1^2 + l2 u2^2 + l3 u3^2)^2 dOmega
 *
 * Places the largest eigenvalue l1 on the polar axis (u1 = t) and integrates azimuth phi in [0, 2pi]
 * analytically in cancellation-free closed form, followed by 40-point cubic-mapped Gauss-Legendre
 * quadrature over t = s^3 in [0, 1]. Achieves < 1e-13 relative accuracy across triaxial, prolate,
 * oblate, and isotropic spectra up to 100:1 anisotropy with zero eigenvalue-difference singularities.
 */
export function computeMkWeights(l1, l2, l3) {
  let c11 = 0;
  let c22 = 0;
  let c33 = 0;
  let c12 = 0;
  let c13 = 0;
  let c23 = 0;
  for (let i = 0; i < GL_N; i++) {
    const t2 = MK_T2[i];
    const omt2 = MK_OMT2[i];
    const wt = MK_WT[i];
    const A = l1 * t2 + l2 * omt2;
    const B = l1 * t2 + l3 * omt2;
    const a = Math.sqrt(A);
    const b = Math.sqrt(B);
    const ab = a * b;
    const apb2 = (a + b) * (a + b);

    const i0 = (A + B) / (2 * A * B * ab);
    const ic2 = 1 / (2 * A * ab);
    const is2 = 1 / (2 * B * ab);
    const ic4 = (2 * a + b) / (2 * A * a * apb2);
    const is4 = (2 * b + a) / (2 * B * b * apb2);
    const ic2s2 = 1 / (2 * ab * apb2);

    const t4 = t2 * t2;
    const omt4 = omt2 * omt2;
    const t2omt2 = t2 * omt2;

    c11 += wt * t4 * i0;
    c22 += wt * omt4 * ic4;
    c33 += wt * omt4 * is4;
    c12 += wt * t2omt2 * ic2;
    c13 += wt * t2omt2 * is2;
    c23 += wt * omt4 * ic2s2;
  }
  return { c11, c22, c33, c12: 6 * c12, c13: 6 * c13, c23: 6 * c23 };
}

/**
 * Compute exact DKI invariants from diffusion tensor D (6 components, in 10^-3 mm^2/s)
 * and V = Dbar^2 * W (15 components, in (10^-3 mm^2/s)^2).
 */
export function computeDkiInvariants(D6, V15) {
  if (!D6 || D6.length < 6 || !V15 || V15.length < 15) {
    return {
      valid: false,
      reason: 'invalid_tensor',
      md: null,
      ad: null,
      rd: null,
      fa: null,
      mk: null,
      ak: null,
      rk: null,
      mkt: null,
      directionalDegenerate: false,
    };
  }
  for (let i = 0; i < 6; i++) {
    if (!Number.isFinite(D6[i])) {
      return {
        valid: false,
        reason: 'non_finite_tensor',
        md: null,
        ad: null,
        rd: null,
        fa: null,
        mk: null,
        ak: null,
        rk: null,
        mkt: null,
        directionalDegenerate: false,
      };
    }
  }
  for (let i = 0; i < 15; i++) {
    if (!Number.isFinite(V15[i])) {
      return {
        valid: false,
        reason: 'non_finite_tensor',
        md: null,
        ad: null,
        rd: null,
        fa: null,
        mk: null,
        ak: null,
        rk: null,
        mkt: null,
        directionalDegenerate: false,
      };
    }
  }
  const [dxx, dyy, dzz, dxy, dxz, dyz] = D6;
  const { values, vectors } = eigenSym3x3(dxx, dyy, dzz, dxy, dxz, dyz);
  const [l1, l2, l3] = values;
  const md = (l1 + l2 + l3) / 3;
  const ad = l1;
  const rd = 0.5 * (l2 + l3);

  const pdOk = Number.isFinite(l1) && Number.isFinite(l3) && l1 > PD_ABS_FLOOR && l3 > PD_ABS_FLOOR && l3 > PD_REL_FLOOR * l1;
  if (!pdOk) {
    return {
      valid: false,
      reason: 'non_pd',
      md,
      ad,
      rd,
      fa: null,
      mk: null,
      ak: null,
      rk: null,
      mkt: null,
      directionalDegenerate: false,
    };
  }

  const denomFa = l1 * l1 + l2 * l2 + l3 * l3;
  const fa =
    denomFa > 0
      ? Math.sqrt(1.5 * (((l1 - md) ** 2 + (l2 - md) ** 2 + (l3 - md) ** 2) / denomFa))
      : 0;

  // Hansen et al. (2013) Mean Kurtosis Tensor: MKT = (1/5) Tr(W) = (1/5) Tr(V) / MD^2
  const mkt = (V15[0] + V15[1] + V15[2] + 2 * (V15[9] + V15[10] + V15[11])) / (5 * md * md);

  // Rotate V into eigenframe E = [e1, e2, e3]
  const [e1, e2, e3] = vectors;
  const v1111 = contractV(V15, e1, e1, e1, e1);
  const v2222 = contractV(V15, e2, e2, e2, e2);
  const v3333 = contractV(V15, e3, e3, e3, e3);
  const v1122 = contractV(V15, e1, e1, e2, e2);
  const v1133 = contractV(V15, e1, e1, e3, e3);
  const v2233 = contractV(V15, e2, e2, e3, e3);

  // Tabesh (2011) Eq. 31: Axial Kurtosis
  const ak = v1111 / (l1 * l1);

  // Cancellation-free exact closed-form Radial Kurtosis (valid for ALL l2 >= l3 > 0 including l2 == l3)
  const u = Math.sqrt(l2);
  const v = Math.sqrt(l3);
  const uvSum = u + v;
  const rk =
    (((2 * u + v) / (2 * u * u * u)) * v2222 +
      ((2 * v + u) / (2 * v * v * v)) * v3333 +
      (3 / (u * v)) * v2233) /
    (uvSum * uvSum);

  // Exact Mean Kurtosis via analytic azimuthal integration + 40-pt cubic-mapped Gauss-Legendre
  const w = computeMkWeights(l1, l2, l3);
  const mk =
    w.c11 * v1111 + w.c22 * v2222 + w.c33 * v3333 + w.c12 * v1122 + w.c13 * v1133 + w.c23 * v2233;

  const directionalDegenerate = (l1 - l2) / l1 < DEGEN_AXIS_TOL;
  const akOut = directionalDegenerate ? null : ak;
  const rkOut = directionalDegenerate ? null : rk;
  const finite =
    Number.isFinite(md) &&
    Number.isFinite(fa) &&
    Number.isFinite(mk) &&
    Number.isFinite(mkt) &&
    (directionalDegenerate || (Number.isFinite(ak) && Number.isFinite(rk)));

  return {
    valid: finite,
    reason: finite ? 'ok' : 'non_finite',
    md,
    ad,
    rd,
    fa,
    mk,
    ak: akOut,
    rk: rkOut,
    mkt,
    directionalDegenerate,
  };
}

function clipKurtosis(v) {
  if (!Number.isFinite(v)) return 0;
  if (v < KURTOSIS_CLIP_MIN) return KURTOSIS_CLIP_MIN;
  if (v > KURTOSIS_CLIP_MAX) return KURTOSIS_CLIP_MAX;
  return v;
}

/**
 * Fit a single voxel's DKI model (OLS or two-step Veraart WLS) dropping any non-positive rows (S_m <= 0).
 */
export function fitDkiVoxel(signals, bvals, bvecs, activeIndices, fullX, fullQr, estimator = 'wls') {
  const mFull = activeIndices.length;
  let allPos = true;
  for (let r = 0; r < mFull; r++) {
    const s = signals[activeIndices[r]];
    if (!(s > 0) || !Number.isFinite(s)) {
      allPos = false;
      break;
    }
  }

  let X;
  let y;
  let sKeep;
  let m;
  let thetaOls;

  if (allPos) {
    m = mFull;
    X = fullX;
    y = new Float64Array(m);
    sKeep = new Float64Array(m);
    for (let r = 0; r < m; r++) {
      const s = signals[activeIndices[r]];
      sKeep[r] = s;
      y[r] = Math.log(s);
    }
    thetaOls = solveWithQr(fullQr, y);
    if (!thetaOls) return { ok: false, reason: 'ols_singular' };
  } else {
    const kept = [];
    for (let r = 0; r < mFull; r++) {
      const idx = activeIndices[r];
      const s = signals[idx];
      if (s > 0 && Number.isFinite(s)) kept.push(idx);
    }
    m = kept.length;
    if (m < 22) return { ok: false, reason: 'too_few_positive' };
    // Re-check baseline + 2 nonzero shells on retained rows
    const keptB = new Float64Array(m);
    for (let r = 0; r < m; r++) keptB[r] = bvals[kept[r]];
    const sh = clusterDkiShells(keptB);
    if (sh.baselineIndices.length < 1 || sh.shells.length < 2) {
      return { ok: false, reason: 'insufficient_shells' };
    }
    X = buildDkiDesignMatrix(bvals, bvecs, kept);
    y = new Float64Array(m);
    sKeep = new Float64Array(m);
    for (let r = 0; r < m; r++) {
      const s = signals[kept[r]];
      sKeep[r] = s;
      y[r] = Math.log(s);
    }
    const olsRes = solveQrLeastSquares(X, y, m, 22);
    if (!olsRes.ok) return { ok: false, reason: 'ols_ill_conditioned' };
    thetaOls = olsRes.x;
  }

  let theta = thetaOls;
  if (estimator === 'wls') {
    // Veraart et al. (2013) two-step WLS: row-scale by exp(y_hat - max(y_hat)) -> exact weights proportional to exp(2 y_hat)
    const yHat = new Float64Array(m);
    let maxYHat = -Infinity;
    for (let r = 0; r < m; r++) {
      let pred = 0;
      const off = r * 22;
      for (let c = 0; c < 22; c++) pred += X[off + c] * thetaOls[c];
      if (!Number.isFinite(pred)) return { ok: false, reason: 'wls_non_finite_pred' };
      yHat[r] = pred;
      if (pred > maxYHat) maxYHat = pred;
    }
    const Xw = new Float64Array(m * 22);
    const yw = new Float64Array(m);
    for (let r = 0; r < m; r++) {
      const w = Math.exp(yHat[r] - maxYHat);
      yw[r] = w * y[r];
      const off = r * 22;
      for (let c = 0; c < 22; c++) Xw[off + c] = w * X[off + c];
    }
    const wlsRes = solveQrLeastSquares(Xw, yw, m, 22);
    if (!wlsRes.ok) return { ok: false, reason: 'wls_ill_conditioned' };
    theta = wlsRes.x;
  }

  const s0 = Math.exp(theta[21]);
  if (!Number.isFinite(s0) || !(s0 > 0)) {
    return { ok: false, reason: 'invalid_s0' };
  }

  // Compute signal-space R^2 over retained positive observations
  let meanS = 0;
  for (let r = 0; r < m; r++) meanS += sKeep[r];
  meanS /= m;
  let sse = 0;
  let sst = 0;
  for (let r = 0; r < m; r++) {
    let predLog = 0;
    const off = r * 22;
    for (let c = 0; c < 22; c++) predLog += X[off + c] * theta[c];
    if (!Number.isFinite(predLog) || predLog > 300) return { ok: false, reason: 'non_finite_signal_pred' };
    const sHat = Math.exp(predLog);
    const err = sKeep[r] - sHat;
    const dev = sKeep[r] - meanS;
    sse += err * err;
    sst += dev * dev;
  }
  const r2 = sst > 1e-30 ? 1 - sse / sst : 0;

  const inv = computeDkiInvariants(theta.subarray(0, 6), theta.subarray(6, 21));
  if (!inv.valid) {
    return { ok: false, reason: inv.reason, s0, r2, md: inv.md };
  }

  const mkClipped = inv.mk < KURTOSIS_CLIP_MIN || inv.mk > KURTOSIS_CLIP_MAX;
  const akClipped = !inv.directionalDegenerate && (inv.ak < KURTOSIS_CLIP_MIN || inv.ak > KURTOSIS_CLIP_MAX);
  const rkClipped = !inv.directionalDegenerate && (inv.rk < KURTOSIS_CLIP_MIN || inv.rk > KURTOSIS_CLIP_MAX);
  const mktClipped = inv.mkt < KURTOSIS_CLIP_MIN || inv.mkt > KURTOSIS_CLIP_MAX;

  return {
    ok: true,
    droppedRows: mFull - m,
    s0,
    r2,
    md: inv.md,
    ad: inv.ad,
    rd: inv.rd,
    fa: inv.fa,
    mkRaw: inv.mk,
    akRaw: inv.ak,
    rkRaw: inv.rk,
    mktRaw: inv.mkt,
    mk: clipKurtosis(inv.mk),
    ak: inv.directionalDegenerate ? null : clipKurtosis(inv.ak),
    rk: inv.directionalDegenerate ? null : clipKurtosis(inv.rk),
    mkt: clipKurtosis(inv.mkt),
    mkClipped,
    akClipped,
    rkClipped,
    mktClipped,
    directionalDegenerate: inv.directionalDegenerate,
    theta,
  };
}

/**
 * Validate DKI acquisition schedule and precompute full-sample OLS QR factorization.
 */
export function prepareDkiAcquisition(bvals, bvecs, maxBValue = 0) {
  const activeIndices = [];
  for (let i = 0; i < bvals.length; i++) {
    if (maxBValue > 0 && bvals[i] > maxBValue) continue;
    activeIndices.push(i);
  }
  if (activeIndices.length < 22) {
    throw new Error(
      `DKI requires at least 22 volumes after b-value filtering (found ${activeIndices.length}).`,
    );
  }
  const activeB = Float64Array.from(activeIndices, (i) => bvals[i]);
  const shellInfo = clusterDkiShells(activeB);
  if (shellInfo.baselineIndices.length < 1) {
    throw new Error('DKI requires at least one baseline volume (b <= 50 s/mm²).');
  }
  if (shellInfo.shells.length < 2) {
    throw new Error(
      `DKI requires at least 2 distinct nonzero b-shells (found ${shellInfo.shells.length}). Single-shell DWI cannot estimate kurtosis.`,
    );
  }

  const fullX = buildDkiDesignMatrix(bvals, bvecs, activeIndices);
  const fullQr = factorizeQr(fullX, activeIndices.length, 22);
  if (!fullQr.ok) {
    throw new Error(
      `DKI design matrix is rank-deficient or ill-conditioned (cond=${fullQr.condRatio.toExponential(2)}). Check that gradient directions span at least 15 non-collinear directions across >=2 shells.`,
    );
  }

  const maxB = Math.max(...activeB);
  const minShellB = shellInfo.shells[0].meanB;
  const maxShellB = shellInfo.shells[shellInfo.shells.length - 1].meanB;
  const warnings = [];
  if (maxShellB - minShellB < 400) {
    warnings.push(
      `Nonzero b-shells span only ${(maxShellB - minShellB).toFixed(0)} s/mm² (${minShellB.toFixed(0)}–${maxShellB.toFixed(0)} s/mm²); kurtosis estimates may be poorly determined.`,
    );
  }
  if (maxB > 3000) {
    warnings.push(
      `Maximum included b-value is ${maxB.toFixed(0)} s/mm² (>3000 s/mm²); the DKI cumulant expansion may lose accuracy at very high b-values (consider setting maxBValue <= 3000).`,
    );
  } else if (maxB < 1500) {
    warnings.push(
      `Maximum included b-value is ${maxB.toFixed(0)} s/mm² (<1500 s/mm²); kurtosis sensitivity may be limited.`,
    );
  }

  return {
    activeIndices,
    baselineCount: shellInfo.baselineIndices.length,
    shells: shellInfo.shells.map((s) => ({
      meanB: s.meanB,
      indices: s.indices.map((localIdx) => activeIndices[localIdx]),
    })),
    baselineIndices: shellInfo.baselineIndices.map((localIdx) => activeIndices[localIdx]),
    fullX,
    fullQr,
    condRatio: fullQr.condRatio,
    maxB,
    warnings,
  };
}
