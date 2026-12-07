// End-to-end per-step error propagation (variance / error budget) for
// single-voxel MR spectroscopy and MRSI. Pure, zero external dependencies,
// Node-tested against central finite differences and Monte Carlo.
//
// Design principles:
// 1. Disjoint random/measurement steps (preprocessing, spectral fit, water
//    scaling, ECC) and parametric/prior steps (tissue placement, relaxation &
//    water-content constants) are combined in quadrature so variance shares
//    are nonnegative and sum to 100%.
// 2. Thermal noise is never double-counted: when paired transient jackknife
//    replicates (`full` vs `frozen`) are supplied, preprocessing variance comes
//    from `d_g = C_full - C_frozen`, while the `frozen` spread is reported
//    separately as a CRLB consistency check.
// 3. Discrete model/method choices (GM-only vs WM-only metabolite relaxation,
//    QUEST truncation window, LCModel line-broadening prior) are reported in
//    a separate signed `sensitivities` list, never conflated with variance.

import { rawValues } from "./inputs.js";
import { METABOLITE_RELAXATION, WATER_CONCENTRATION, WATER_RELAXATION, fieldKey } from "./tissue.js";
import { DEFAULT_UNCERTAINTY_PRIORS, metaboliteRelaxationCv } from "./uncertainty-constants.js";

export const ERROR_BUDGET_SCHEMA = 1;

const attenuation = (tr, te, t1, t2) => (1 - Math.exp(-tr / t1)) * Math.exp(-te / t2);

/** Invert a small symmetric positive-definite matrix (n x n flat row-major) via Gauss-Jordan. */
function invertSmall(mat, n) {
  const a = Array.from({ length: n }, (_, i) => [
    ...Array.from({ length: n }, (__, j) => mat[i * n + j]),
    ...Array.from({ length: n }, (__, j) => (i === j ? 1 : 0)),
  ]);
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    for (let r = col + 1; r < n; r += 1) {
      if (Math.abs(a[r][col]) > Math.abs(a[pivot][col])) pivot = r;
    }
    if (Math.abs(a[pivot][col]) < 1e-24) return null;
    if (pivot !== col) [a[col], a[pivot]] = [a[pivot], a[col]];
    const div = a[col][col];
    for (let j = 0; j < 2 * n; j += 1) a[col][j] /= div;
    for (let r = 0; r < n; r += 1) {
      if (r === col) continue;
      const f = a[r][col];
      for (let j = 0; j < 2 * n; j += 1) a[r][j] -= f * a[col][j];
    }
  }
  const inv = new Float64Array(n * n);
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j < n; j += 1) inv[i * n + j] = a[i][n + j];
  }
  return inv;
}

/** Detect unpadded usable length of an interleaved complex FID [re0, im0, ...]. */
function usableInterleavedLength(nums) {
  const n = Math.floor(nums.length / 2);
  let peak = 0;
  for (let k = 0; k < n; k += 1) {
    const m = Math.hypot(nums[2 * k], nums[2 * k + 1]);
    if (m > peak) peak = m;
  }
  if (!(peak > 1e-30)) return n;
  const thresh = peak * 1e-12;
  let last = n;
  while (last > 16 && Math.hypot(nums[2 * (last - 1)], nums[2 * (last - 1) + 1]) <= thresh) {
    last -= 1;
  }
  return last;
}

/** Estimate real/imaginary per-component noise variance sigma^2 from the unpadded tail (last 1/8). */
function tailNoiseVariance(nums, usableLen) {
  const tail = Math.min(usableLen, Math.max(32, Math.floor(usableLen / 8)));
  const start = usableLen - tail;
  if (tail < 4) return null;
  let mr = 0;
  let mi = 0;
  for (let k = start; k < usableLen; k += 1) {
    mr += nums[2 * k];
    mi += nums[2 * k + 1];
  }
  mr /= tail;
  mi /= tail;
  let ss = 0;
  for (let k = start; k < usableLen; k += 1) {
    ss += (nums[2 * k] - mr) ** 2 + (nums[2 * k + 1] - mi) ** 2;
  }
  return Math.max(ss / Math.max(1, 2 * tail - 2), 1e-30);
}

/**
 * Fisher-information uncertainty of the unsuppressed water FID t = 0 amplitude A_w.
 * Fits a single damped exponential A * exp((-alpha + i*omega)*t + i*phi) over the
 * early high-SNR samples (automatically skipping an attenuated first point when
 * |w[0]| < 0.75 * |w[1]|, matching Bruker/digital-filter extrapolation).
 *
 * Returns `{ amplitude, stdError, sdPercent, snr, sigma, startIndex, pointsUsed, method }`.
 */
export function estimateWaterAmplitudeUncertainty(h2oText, { deltat } = {}) {
  if (!h2oText || typeof h2oText !== "string") return null;
  let nums;
  try {
    nums = rawValues(h2oText);
  } catch {
    return null;
  }
  const n = Math.floor(nums.length / 2);
  if (n < 16) return null;
  const dt = deltat > 0 ? deltat : 0.0005;
  const usable = usableInterleavedLength(nums);
  const sigma2 = tailNoiseVariance(nums, usable);
  if (!(sigma2 > 0)) return null;

  const mag = (k) => Math.hypot(nums[2 * k], nums[2 * k + 1]);
  const m0 = mag(0);
  const m1 = mag(1);
  // Skip first point if digital-filter attenuated (Bruker leftshift).
  const startIdx = m1 > 1e-30 && m0 < 0.75 * m1 ? 1 : 0;
  let peak = 0;
  for (let k = startIdx; k < Math.min(usable, 32); k += 1) {
    const mk = mag(k);
    if (mk > peak) peak = mk;
  }
  if (!(peak > 1e-30)) return null;

  // Use early window where water exceeds 5% of peak (at least 16, at most 128 points).
  let endIdx = startIdx;
  const maxEnd = Math.min(usable, startIdx + 128);
  while (endIdx < maxEnd && (endIdx - startIdx < 16 || mag(endIdx) > 0.05 * peak)) {
    endIdx += 1;
  }
  const count = endIdx - startIdx;
  if (count < 8) return null;

  // Estimate damping alpha via log-magnitude weighted linear regression on startIdx..endIdx.
  let sw = 0;
  let st = 0;
  let st2 = 0;
  let sy = 0;
  let sty = 0;
  for (let k = startIdx; k < endIdx; k += 1) {
    const mk = mag(k);
    if (!(mk > 0.05 * peak)) continue;
    const t = k * dt;
    const w = (mk / peak) ** 2;
    const y = Math.log(mk);
    sw += w;
    st += w * t;
    st2 += w * t * t;
    sy += w * y;
    sty += w * t * y;
  }
  const det = sw * st2 - st * st;
  const alpha = det > 1e-24 ? Math.max(0.5, -(sw * sty - st * sy) / det) : 20.0;
  const logA = det > 1e-24 ? (st2 * sy - st * sty) / det : Math.log(peak);
  const A0 = Math.exp(logA);

  // Exact 4x4 Fisher information matrix for z(t) = A * exp(-alpha*t + i*(omega*t + phi)):
  // Partial derivatives w.r.t. (A, alpha, omega, phi) decouple into two 2x2 blocks:
  //   (A, alpha):      [[sum e2, -A sum t e2], [-A sum t e2, A^2 sum t^2 e2]]
  //   (omega, phi):    [[A^2 sum t^2 e2, A^2 sum t e2], [A^2 sum t e2, A^2 sum e2]]
  // Notice that the (A, alpha) block is independent of (omega, phi)!
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  for (let k = startIdx; k < endIdx; k += 1) {
    const t = k * dt;
    const e2 = Math.exp(-2 * alpha * t);
    s0 += e2;
    s1 += t * e2;
    s2 += t * t * e2;
  }
  const fisher2 = [s0, -A0 * s1, -A0 * s1, A0 * A0 * s2];
  const inv2 = invertSmall(fisher2, 2);
  if (!inv2 || !(inv2[0] > 0)) return null;
  const varA = sigma2 * inv2[0];
  const seA = Math.sqrt(varA);
  const sdPercent = A0 > 0 ? (100 * seA) / A0 : null;
  const snr = peak / Math.sqrt(2 * sigma2);
  return {
    amplitude: A0,
    stdError: seA,
    sdPercent,
    snr,
    sigma: Math.sqrt(sigma2),
    alpha,
    startIndex: startIdx,
    pointsUsed: count,
    method: startIdx > 0
      ? `Damped-exponential Fisher CRLB on water FID points ${startIdx}..${endIdx - 1} (t = 0 extrapolation)`
      : `Damped-exponential Fisher CRLB on water FID points 0..${endIdx - 1}`,
  };
}

/**
 * Approximate Klose ECC water-phase noise transfer factor kappa:
 *   sigma_ecc^2 ≈ kappa * sigma_fit^2
 * where kappa = mean_t( |y_hp(t)|^2 * sigma_w^2 / (2 * sigma_m^2 * |w(t)|^2) )
 * over the high-SNR early water window (`|w(t)| > 0.1 * w_peak`).
 * A 16-point moving-average subtraction suppresses slowly varying residual
 * on-resonance water (~4.65 ppm) from `y(t)` so water leakage does not inflate
 * kappa. Reported as an approximate diagnostic (not added twice to total SD,
 * since both LCModel and QUEST estimate CRLB from the post-ECC FID/residual).
 */
export function estimateEccNoiseFactor(metabRawText, h2oText) {
  if (!metabRawText || !h2oText) return null;
  let ym;
  let yw;
  try {
    ym = rawValues(metabRawText);
    yw = rawValues(h2oText);
  } catch {
    return null;
  }
  const n = Math.min(Math.floor(ym.length / 2), Math.floor(yw.length / 2));
  if (n < 16) return null;
  const uM = usableInterleavedLength(ym);
  const uW = usableInterleavedLength(yw);
  const s2M = tailNoiseVariance(ym, uM);
  const s2W = tailNoiseVariance(yw, uW);
  if (!(s2M > 0 && s2W > 0)) return null;
  let wPeak = 0;
  for (let k = 0; k < Math.min(n, 32); k += 1) {
    const mw = Math.hypot(yw[2 * k], yw[2 * k + 1]);
    if (mw > wPeak) wPeak = mw;
  }
  if (!(wPeak > 1e-30)) return null;
  const nWin = Math.min(n, 128);
  const half = 8;
  let sum = 0;
  let count = 0;
  for (let k = 0; k < nWin; k += 1) {
    const mw2 = yw[2 * k] ** 2 + yw[2 * k + 1] ** 2;
    if (mw2 < (0.1 * wPeak) ** 2) continue;
    // Subtract local 16-point mean to suppress on-resonance residual water (~4.65 ppm).
    const lo = Math.max(0, k - half);
    const hi = Math.min(n, k + half);
    let mRe = 0;
    let mIm = 0;
    for (let j = lo; j < hi; j += 1) {
      mRe += ym[2 * j];
      mIm += ym[2 * j + 1];
    }
    const len = hi - lo;
    const dRe = ym[2 * k] - mRe / len;
    const dIm = ym[2 * k + 1] - mIm / len;
    const my2 = dRe * dRe + dIm * dIm;
    sum += (my2 * s2W) / (2 * s2M * mw2);
    count += 1;
  }
  if (!count) return null;
  return {
    kappa: sum / count,
    pointsUsed: count,
    method: "Diagnostic Klose ECC phase-noise transfer (embedded in post-ECC fit CRLB; not double-counted)",
  };
}

/**
 * Exact analytical log-derivatives of Gasparovic's molal water-fraction tissue
 * correction (matching `packages/lcmodel/src/tissue.js` `correctConcentrations`):
 *   C = q * W_pure * (sum_t f_t W_t R_{w,t}) / ( (f_gm W_gm + f_wm W_wm) * R_M )
 * and Harris's alpha correction:
 *   C_alpha = q * (sum_t f_t W_t R_{w,t}) / ( (f_gm + 0.5 * f_wm) * R_M ).
 *
 * Returns partial derivatives of ln(C) w.r.t. f_t (unconstrained), ln(W_t),
 * ln(T1_{w,t}), ln(T2_{w,t}), ln(T1_M), ln(T2_M).
 */
export function gasparovicLogDerivatives(row, correction, { alpha = false } = {}) {
  const f = correction.fractions;
  const c = correction.constants;
  const W = c.waterConcentration ?? WATER_CONCENTRATION;
  const wRelax = c.waterRelaxation ?? WATER_RELAXATION[correction.field];
  const [tr, te] = [c.metabolite.trMs / 1000, c.metabolite.teMs / 1000];
  const [trW, teW] = [c.water.trMs / 1000, c.water.teMs / 1000];
  const rw = {
    gm: attenuation(trW, teW, wRelax.gm.t1, wRelax.gm.t2),
    wm: attenuation(trW, teW, wRelax.wm.t1, wRelax.wm.t2),
    csf: attenuation(trW, teW, wRelax.csf.t1, wRelax.csf.t2),
  };
  const N = f.gm * W.gm * rw.gm + f.wm * W.wm * rw.wm + f.csf * W.csf * rw.csf;
  const D = alpha ? (f.gm + 0.5 * f.wm) : (f.gm * W.gm + f.wm * W.wm);
  const omega = {
    gm: (f.gm * W.gm * rw.gm) / N,
    wm: (f.wm * W.wm * rw.wm) / N,
    csf: (f.csf * W.csf * rw.csf) / N,
  };

  // d(ln C) / d(f_t)
  const dF = alpha
    ? {
        gm: (W.gm * rw.gm) / N - 1 / D,
        wm: (W.wm * rw.wm) / N - 0.5 / D,
        csf: (W.csf * rw.csf) / N,
      }
    : {
        gm: (W.gm * rw.gm) / N - W.gm / D,
        wm: (W.wm * rw.wm) / N - W.wm / D,
        csf: (W.csf * rw.csf) / N,
      };

  // d(ln C) / d(ln W_t)
  const dLnW = alpha
    ? { gm: omega.gm, wm: omega.wm, csf: omega.csf }
    : {
        gm: omega.gm - (f.gm * W.gm) / D,
        wm: omega.wm - (f.wm * W.wm) / D,
        csf: omega.csf,
      };

  // d(ln R(TR, TE, T1, T2)) / d(ln T1) = -x * exp(-x) / (1 - exp(-x)), x = TR / T1
  // d(ln R(TR, TE, T1, T2)) / d(ln T2) = +TE / T2
  const dLnR_dLnT1 = (trVal, t1Val) => {
    const x = trVal / t1Val;
    const ex = Math.exp(-x);
    return -(x * ex) / (1 - ex);
  };
  const dLnWaterT1 = {};
  const dLnWaterT2 = {};
  for (const t of ["gm", "wm", "csf"]) {
    dLnWaterT1[t] = omega[t] * dLnR_dLnT1(trW, wRelax[t].t1);
    dLnWaterT2[t] = omega[t] * (teW / wRelax[t].t2);
  }

  let dLnMetabT1 = 0;
  let dLnMetabT2 = 0;
  if (c.metaboliteRelaxation) {
    // C proportional to 1 / R_M -> negate signs.
    dLnMetabT1 = -dLnR_dLnT1(tr, row.t1);
    dLnMetabT2 = -(te / row.t2);
  }
  return { dF, dLnW, dLnWaterT1, dLnWaterT2, dLnMetabT1, dLnMetabT2 };
}

/**
 * Signed method sensitivity (% change) of using GM-only or WM-only metabolite
 * relaxation times instead of Osprey's GM/WM average.
 */
function relaxationTissueSensitivity(row, correction) {
  if (!correction?.constants?.metaboliteRelaxation) return null;
  const field = correction.field;
  const table = METABOLITE_RELAXATION[field];
  if (!table) return null;
  const aliases = { Ins: "mI", "NAA+NAAG": "tNAA", "Cr+PCr": "tCr", "GPC+PCh": "tCho", "PCh+GPC": "tCho", "Glu+Gln": "Glx" };
  const key = row.name === "Scyllo" ? (field === 3 ? "Scy" : "sI") : aliases[row.name] ?? row.name;
  const entry = Object.hasOwn(table, key) ? table[key] : table.default;
  const [t1gm, t1wm, t2gm, t2wm] = entry;
  const [tr, te] = [correction.constants.metabolite.trMs / 1000, correction.constants.metabolite.teMs / 1000];
  const rAvg = attenuation(tr, te, row.t1, row.t2);
  const rGm = attenuation(tr, te, t1gm / 1000, t2gm / 1000);
  const rWm = attenuation(tr, te, t1wm / 1000, t2wm / 1000);
  if (!(rAvg > 0 && rGm > 0 && rWm > 0)) return null;
  // C is proportional to 1 / R_M.
  return {
    gmOnlyDeltaPercent: ((rAvg / rGm) - 1) * 100,
    wmOnlyDeltaPercent: ((rAvg / rWm) - 1) * 100,
  };
}

/**
 * Compute pure preprocessing SD from paired delete-group jackknife replicates:
 *   d_g = C_full[g] - C_frozen[g]
 * Uses the exact unequal-group delete-m_g jackknife variance (Wu 1986 / Shao-Tu):
 *   d_bar = sum_g (N - m_g) d_g / sum_g (N - m_g)
 *   var_pre = (1 / (N * (G - 1))) * sum_g ((N - m_g)^2 / m_g) * (d_g - d_bar)^2
 * which reduces identically to ((G - 1) / G) * sum_g (d_g - d_bar)^2 for equal groups.
 * Also computes `frozenSd` from `C_frozen[g]` as an independent CRLB sanity check.
 */
export function summarizePairedJackknife(replicates, meta = {}) {
  if (!Array.isArray(replicates) || replicates.length < 2) return null;
  const G = replicates.length;
  const names = new Set();
  for (const r of replicates) {
    for (const k of Object.keys(r.full ?? {})) names.add(k);
    for (const k of Object.keys(r.frozen ?? {})) names.add(k);
  }
  const hasDroppedSizes = replicates.every((r) => Number.isFinite(r.dropped) && r.dropped > 0);
  const byMetabolite = {};
  for (const name of names) {
    const diffs = [];
    const frozens = [];
    const dropped = [];
    for (const r of replicates) {
      const f = r.full?.[name];
      const z = r.frozen?.[name];
      if (Number.isFinite(f) && Number.isFinite(z)) {
        diffs.push(f - z);
        frozens.push(z);
        if (hasDroppedSizes) dropped.push(r.dropped);
      }
    }
    if (diffs.length < 2) continue;
    const g = diffs.length;
    let varPre;
    let varFrozen;
    let meanZ;
    if (hasDroppedSizes) {
      const N = dropped.reduce((s, m) => s + m, 0);
      const wSum = dropped.reduce((s, m) => s + (N - m), 0);
      const meanD = dropped.reduce((s, m, i) => s + (N - m) * diffs[i], 0) / wSum;
      meanZ = dropped.reduce((s, m, i) => s + (N - m) * frozens[i], 0) / wSum;
      varPre = dropped.reduce((s, m, i) => s + (((N - m) ** 2) / m) * ((diffs[i] - meanD) ** 2), 0) / (N * (g - 1));
      varFrozen = dropped.reduce((s, m, i) => s + (((N - m) ** 2) / m) * ((frozens[i] - meanZ) ** 2), 0) / (N * (g - 1));
    } else {
      const meanD = diffs.reduce((s, v) => s + v, 0) / g;
      varPre = ((g - 1) / g) * diffs.reduce((s, v) => s + (v - meanD) ** 2, 0);
      meanZ = frozens.reduce((s, v) => s + v, 0) / g;
      varFrozen = ((g - 1) / g) * frozens.reduce((s, v) => s + (v - meanZ) ** 2, 0);
    }
    byMetabolite[name] = {
      groups: g,
      requestedGroups: meta.requestedGroups ?? G,
      preprocessingStdError: Math.sqrt(Math.max(0, varPre)),
      preprocessingSdPercent: Math.abs(meanZ) > 1e-30 ? (100 * Math.sqrt(Math.max(0, varPre))) / Math.abs(meanZ) : null,
      frozenStdError: Math.sqrt(Math.max(0, varFrozen)),
      frozenSdPercent: Math.abs(meanZ) > 1e-30 ? (100 * Math.sqrt(Math.max(0, varFrozen))) / Math.abs(meanZ) : null,
    };
  }
  return {
    groups: G,
    requestedGroups: meta.requestedGroups ?? G,
    droppedGroups: meta.droppedGroups ?? 0,
    includesCoilWeightEstimation: Boolean(meta.includesCoilWeightEstimation),
    byMetabolite,
  };
}

/**
 * Build an isotropic simplex-preserving covariance matrix from a scalar entered
 * fraction SD `s`: Sigma = (3/2) * s^2 * (I - (1/3) 1 1^T).
 * Guarantees Sigma * 1 = 0, positive semidefiniteness, and exact marginal SD = s
 * for every component (GM, WM, and CSF).
 */
export function manualFractionCovariance(fractions, fractionSd) {
  const s = Number(fractionSd);
  if (!(s > 0) || !fractions) return null;
  const diag = s * s;
  const off = -0.5 * diag;
  return [
    [diag, off, off],
    [off, diag, off],
    [off, off, diag],
  ];
}

function quadForm3(g, cov) {
  let sum = 0;
  for (let i = 0; i < 3; i += 1) {
    for (let j = 0; j < 3; j += 1) sum += g[i] * cov[i][j] * g[j];
  }
  return Math.max(0, sum);
}

const round4 = (x) => (x == null || !Number.isFinite(x) ? null : Number(x.toFixed(4)));
const round2 = (x) => (x == null || !Number.isFinite(x) ? null : Number(x.toFixed(2)));
const roundSig = (x, sig = 6) => (x == null || !Number.isFinite(x) ? null : Number(x.toPrecision(sig)));

/**
 * Compute the complete end-to-end per-step error budget for a fitted spectrum.
 */
export function computeErrorBudget({
  rows = [],
  unit = "a.u.",
  ratioTo = null,
  waterScaled = false,
  fitMethod = "lcmodel",
  ecc = false,
  metabRaw = null,
  waterRaw = null,
  deltat = null,
  correction = null,
  placement = null,
  manualFractionSd = null,
  jackknife = null,
  methodSensitivities = [],
  priors = DEFAULT_UNCERTAINTY_PRIORS,
  tier = "analytic",
  preprocessingAvailable = false,
  preprocessingReason = null,
}) {
  const waterInfo = waterScaled && waterRaw ? estimateWaterAmplitudeUncertainty(waterRaw, { deltat }) : null;
  const eccInfo = ecc && waterRaw && metabRaw ? estimateEccNoiseFactor(metabRaw, waterRaw) : null;
  const hasTissue = Boolean(correction && !correction.reason && correction.rows?.length === rows.length);
  const field = hasTissue ? correction.field : null;

  const fractionCov = hasTissue
    ? (placement?.covariance ?? (manualFractionSd > 0 ? manualFractionCovariance(correction.fractions, manualFractionSd) : null))
    : null;

  const jkMethod = jackknife
    ? `Paired delete-group jackknife (G=${jackknife.groups}${jackknife.droppedGroups ? `, ${jackknife.droppedGroups} dropped` : ""}, full minus frozen pipeline${jackknife.includesCoilWeightEstimation ? "; includes metabolite coil-weight estimation" : ""})`
    : "Not assessed";

  const steps = [
    {
      id: "preprocessing",
      label: "Preprocessing (FID-A)",
      kind: "random",
      applicable: true,
      includedInTotal: true,
      assessed: Boolean(jackknife),
      method: jkMethod,
      reason: jackknife
        ? null
        : (preprocessingReason ?? (tier !== "full"
            ? "Requires Full error-propagation tier (paired transient jackknife)."
            : (!preprocessingAvailable
                ? "Pre-averaged input: individual transients are not available."
                : "Preprocessing jackknife did not run."))),
    },
    {
      id: "spectralFit",
      label: fitMethod === "quest" ? "Spectral fit (QUEST CRLB)" : "Spectral fit (LCModel CRLB)",
      kind: "random",
      applicable: true,
      includedInTotal: true,
      assessed: true,
      method: fitMethod === "quest"
        ? "MAP Fisher-information CRLB on unpadded unitary FFT grid"
        : "LCModel Cramér-Rao lower bound (%SD)",
      reason: null,
    },
    {
      id: "ecc",
      label: "Eddy-current correction (diagnostic)",
      kind: "diagnostic",
      applicable: Boolean(ecc),
      includedInTotal: false,
      assessed: Boolean(eccInfo),
      approximate: true,
      method: eccInfo ? eccInfo.method : "Not applicable",
      reason: eccInfo ? null : (ecc ? "Water reference FID unavailable for ECC diagnostic estimate." : "Eddy-current correction was not applied."),
    },
    {
      id: "waterScaling",
      label: "Water reference scaling",
      kind: "random",
      applicable: Boolean(waterScaled),
      includedInTotal: true,
      assessed: Boolean(waterInfo),
      method: waterInfo ? waterInfo.method : "Not applicable",
      reason: waterInfo ? null : (waterScaled ? "Water reference FID unavailable." : "Unscaled fit (no water reference)."),
    },
    {
      id: "tissuePlacement",
      label: "Tissue segmentation & placement",
      kind: "parametric",
      applicable: hasTissue,
      includedInTotal: true,
      assessed: Boolean(fractionCov),
      method: placement?.method ?? (fractionCov ? `Manual isotropic simplex fraction SD = ${manualFractionSd}` : "Not applicable"),
      reason: fractionCov
        ? null
        : (hasTissue
            ? "Fractions were entered manually without MindMap maps or a placement SD."
            : "Tissue correction not applied."),
    },
    {
      id: "relaxationConstants",
      label: "Relaxation & water constants",
      kind: "parametric",
      applicable: hasTissue,
      includedInTotal: true,
      assessed: hasTissue,
      method: hasTissue
        ? `Analytical Gasparovic Jacobian with ${priors.id} literature CVs (${field} T)`
        : "Not applicable",
      reason: hasTissue ? null : "Tissue correction not applied.",
    },
  ];

  const estimand = hasTissue ? "tissueCorrected" : (waterScaled ? "waterScaled" : "unscaled");
  const primaryUnit = hasTissue ? correction.constants.unit : unit;

  const wCv = priors.waterConcentrationCv;
  const wRelaxCv = hasTissue ? (priors.waterRelaxationCv[field] ?? priors.waterRelaxationCv[3]) : null;

  const metabolites = [];
  const gmWmSens = { id: "relaxationTissueSplit", label: "Metabolite relaxation: GM-only vs WM-only (instead of GM/WM average)", deltasPercent: {} };
  let hasGmWmSens = false;

  const unassessedApplicable = steps.filter((s) => s.applicable && !s.assessed);
  const allApplicableAssessed = unassessedApplicable.length === 0;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const corrRow = hasTissue ? correction.rows[i] : null;
    const value = hasTissue ? corrRow.corrected : row.concentration;
    const rawC = Number.isFinite(row.concentrationExact) ? row.concentrationExact : row.concentration;

    // 1. Spectral fit relative variance (CV^2) using matched unrounded concentration & stdError.
    let fitRelSd = null;
    if (rawC > 0 && row.identifiable !== false && !(row.sdPercent >= 999)) {
      if (Number.isFinite(row.stdError) && row.stdError >= 0) {
        fitRelSd = row.stdError / rawC;
      } else if (Number.isFinite(row.sdPercent) && row.sdPercent >= 0) {
        fitRelSd = row.sdPercent / 100;
      }
    }
    const fitUnident = !(rawC > 0) || row.identifiable === false || row.sdPercent >= 999 || fitRelSd == null;

    // 2. Preprocessing relative SD from paired jackknife (zero double-counting).
    const jk = jackknife?.byMetabolite?.[row.name] ?? null;
    const preRelSd = !fitUnident && jk && jk.preprocessingSdPercent != null ? jk.preprocessingSdPercent / 100 : null;

    // 3. ECC phase-noise diagnostic relative SD (already embedded in post-ECC fit CRLB,
    //    so reported as a diagnostic and NOT added into totalVar).
    const eccRelSd = eccInfo && fitRelSd != null ? Math.sqrt(Math.max(0, eccInfo.kappa)) * fitRelSd : null;

    // 4. Water scaling relative SD (d ln C / d ln A_w = -1).
    const waterRelSd = waterInfo && waterInfo.sdPercent != null ? waterInfo.sdPercent / 100 : null;

    // 5. Tissue placement & 6. Relaxation/water constants relative SDs via exact Gasparovic Jacobian.
    let placeRelSd = null;
    let constRelSd = null;
    let alphaSummary = null;
    if (hasTissue && corrRow) {
      const derivs = gasparovicLogDerivatives(corrRow, correction, { alpha: false });
      if (fractionCov) {
        const gF = [derivs.dF.gm, derivs.dF.wm, derivs.dF.csf];
        placeRelSd = Math.sqrt(quadForm3(gF, fractionCov));
      }
      const mCv = metaboliteRelaxationCv(row.name, field, corrRow.relaxationKnown, priors);
      let varConst = 0;
      for (const t of ["gm", "wm", "csf"]) {
        varConst += (derivs.dLnW[t] * wCv[t]) ** 2;
        varConst += (derivs.dLnWaterT1[t] * wRelaxCv[t].t1) ** 2;
        varConst += (derivs.dLnWaterT2[t] * wRelaxCv[t].t2) ** 2;
      }
      if (correction.constants.metaboliteRelaxation) {
        varConst += (derivs.dLnMetabT1 * mCv.t1) ** 2;
        varConst += (derivs.dLnMetabT2 * mCv.t2) ** 2;
      }
      constRelSd = Math.sqrt(Math.max(0, varConst));

      const split = relaxationTissueSensitivity(corrRow, correction);
      if (split && (Math.abs(split.gmOnlyDeltaPercent) > 0.05 || Math.abs(split.wmOnlyDeltaPercent) > 0.05)) {
        gmWmSens.deltasPercent[row.name] = {
          gmOnly: round2(split.gmOnlyDeltaPercent),
          wmOnly: round2(split.wmOnlyDeltaPercent),
        };
        hasGmWmSens = true;
      }

      if (corrRow.alphaCorrected != null) {
        const aDerivs = gasparovicLogDerivatives(corrRow, correction, { alpha: true });
        const aPlace = fractionCov ? Math.sqrt(quadForm3([aDerivs.dF.gm, aDerivs.dF.wm, aDerivs.dF.csf], fractionCov)) : null;
        let aVarConst = 0;
        for (const t of ["gm", "wm", "csf"]) {
          aVarConst += (aDerivs.dLnW[t] * wCv[t]) ** 2;
          aVarConst += (aDerivs.dLnWaterT1[t] * wRelaxCv[t].t1) ** 2;
          aVarConst += (aDerivs.dLnWaterT2[t] * wRelaxCv[t].t2) ** 2;
        }
        if (correction.constants.metaboliteRelaxation) {
          aVarConst += (aDerivs.dLnMetabT1 * mCv.t1) ** 2;
          aVarConst += (aDerivs.dLnMetabT2 * mCv.t2) ** 2;
        }
        const aConst = Math.sqrt(Math.max(0, aVarConst));
        const aTotVar = [preRelSd, fitRelSd, waterRelSd, aPlace, aConst]
          .filter((v) => v != null)
          .reduce((s, v) => s + v * v, 0);
        alphaSummary = fitUnident
          ? { value: corrRow.alphaCorrected, totalSdPercent: null }
          : {
              value: corrRow.alphaCorrected,
              totalSdPercent: round2(100 * Math.sqrt(aTotVar)),
              totalStdError: roundSig(Math.abs(corrRow.alphaCorrected) * Math.sqrt(aTotVar)),
            };
      }
    }

    const relByStep = {
      preprocessing: preRelSd,
      spectralFit: fitRelSd,
      ecc: eccRelSd,
      waterScaling: waterRelSd,
      tissuePlacement: placeRelSd,
      relaxationConstants: constRelSd,
    };

    // Only steps with includedInTotal === true contribute to quadrature total & variance shares.
    const randomVar = !fitUnident
      ? ["preprocessing", "spectralFit", "waterScaling"]
          .map((k) => relByStep[k])
          .filter((v) => v != null)
          .reduce((s, v) => s + v * v, 0)
      : null;
    const paramVar = !fitUnident
      ? ["tissuePlacement", "relaxationConstants"]
          .map((k) => relByStep[k])
          .filter((v) => v != null)
          .reduce((s, v) => s + v * v, 0)
      : null;
    const totalVar = !fitUnident ? randomVar + paramVar : null;

    const stepBreakdown = {};
    for (const st of steps) {
      const key = st.id;
      const r = relByStep[key];
      const share = !fitUnident && st.includedInTotal && r != null && totalVar > 0
        ? round2((100 * r * r) / totalVar)
        : null;
      stepBreakdown[key] = {
        sdPercent: r == null ? null : round2(100 * r),
        stdError: r == null || !(value > 0) ? null : roundSig(Math.abs(value) * r),
        varianceShare: share,
      };
    }

    const totalRelSd = !fitUnident && totalVar > 0 ? Math.sqrt(totalVar) : null;
    metabolites.push({
      name: row.name,
      combination: Boolean(row.combination),
      value: roundSig(value),
      unit: primaryUnit,
      ratio: row.ratio ?? null,
      status: fitUnident ? "unidentifiable" : (allApplicableAssessed ? "complete" : "partial"),
      steps: stepBreakdown,
      totalRandomSdPercent: !fitUnident && randomVar > 0 ? round2(100 * Math.sqrt(randomVar)) : null,
      totalParametricSdPercent: !fitUnident && paramVar > 0 ? round2(100 * Math.sqrt(paramVar)) : null,
      totalSdPercent: totalRelSd == null ? null : round2(100 * totalRelSd),
      totalStdError: totalRelSd == null ? null : roundSig(Math.abs(value) * totalRelSd),
      ...(alphaSummary ? { alphaCorrected: alphaSummary } : {}),
      ...(jk ? { crlbCheck: { fitterSdPercent: row.sdPercent, frozenJackknifeSdPercent: round2(jk.frozenSdPercent) } } : {}),
    });
  }

  const allSensitivities = [
    ...(hasGmWmSens ? [gmWmSens] : []),
    ...methodSensitivities,
  ];

  const unassessedNotes = unassessedApplicable.map((s) => `${s.label}: ${s.reason}`);
  if (placement?.missingAxes?.length) {
    unassessedNotes.push(`Tissue placement shift fell outside the segmentation volume along ${placement.missingAxes.join(", ")}; placement SD may be underestimated.`);
  }
  return {
    schemaVersion: ERROR_BUDGET_SCHEMA,
    tier,
    estimand,
    unit: primaryUnit,
    ratioTo,
    coverage: unassessedApplicable.length ? "partial" : "complete",
    unassessedNotes,
    steps,
    metabolites,
    sensitivities: allSensitivities,
    waterDiagnostics: waterInfo,
    eccDiagnostics: eccInfo,
    placementDiagnostics: placement
      ? { deltaMm: placement.deltaMm, placementSdMm: placement.placementSdMm, missingAxes: placement.missingAxes ?? [], method: placement.method }
      : null,
    priors: hasTissue ? priors : null,
  };
}

const csvEscape = (v) => (v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));

/** Long-form CSV of per-metabolite propagated error budget and per-step variance shares. */
export function errorBudgetCsv(budget) {
  const stepIds = ["preprocessing", "spectralFit", "ecc", "waterScaling", "tissuePlacement", "relaxationConstants"];
  const header = [
    "Metabolite",
    "Value",
    "Unit",
    "Status",
    "Total SD (%)",
    "Total StdError",
    "Random SD (%)",
    "Parametric SD (%)",
    ...stepIds.flatMap((id) => [`${id}_sd_percent`, `${id}_variance_share_percent`]),
  ];
  const lines = budget.metabolites.map((m) => [
    m.name,
    m.value ?? "",
    m.unit ?? "",
    m.status,
    m.totalSdPercent ?? "",
    m.totalStdError ?? "",
    m.totalRandomSdPercent ?? "",
    m.totalParametricSdPercent ?? "",
    ...stepIds.flatMap((id) => [m.steps[id]?.sdPercent ?? "", m.steps[id]?.varianceShare ?? ""]),
  ]);
  return [header, ...lines].map((row) => row.map(csvEscape).join(",")).join("\n") + "\n";
}

const escXml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * Clean horizontal variance-share breakdown SVG for top quantified metabolites.
 * Uses CSS classes styled via shared tokens (no hardcoded hex colours outside
 * neutral opacity steps on currentColor / accent).
 */
export function errorBudgetSvg(budget, { maxMetabolites = 12 } = {}) {
  const items = (budget?.metabolites ?? [])
    .filter((m) => m.status !== "unidentifiable" && m.totalSdPercent != null && m.totalSdPercent < 50)
    .sort((a, b) => (b.combination - a.combination) || (a.totalSdPercent - b.totalSdPercent))
    .slice(0, maxMetabolites);
  if (!items.length) return "";
  const stepOrder = [
    { id: "preprocessing", label: "Preprocessing", opacity: 0.95 },
    { id: "spectralFit", label: "Spectral fit", opacity: 0.72 },
    { id: "waterScaling", label: "Water scaling", opacity: 0.48 },
    { id: "tissuePlacement", label: "Tissue placement", opacity: 0.30 },
    { id: "relaxationConstants", label: "Relaxation constants", opacity: 0.16 },
  ];
  const activeSteps = stepOrder.filter((s) => {
    const b = budget.steps.find((x) => x.id === s.id);
    return b?.assessed && b?.includedInTotal !== false;
  });
  const rowH = 26;
  const labelW = 104;
  const barW = 360;
  const valW = 104;
  const topPad = 36;
  const width = labelW + barW + valW + 16;
  const height = topPad + items.length * rowH + 18;

  const legend = activeSteps.map((s, idx) => {
    const lx = 10 + idx * 102;
    return `<g transform="translate(${lx},10)">
      <rect width="10" height="10" rx="2" fill="currentColor" fill-opacity="${s.opacity}" />
      <text x="14" y="9" font-size="10" fill="currentColor">${escXml(s.label)}</text>
    </g>`;
  }).join("");

  const rowsSvg = items.map((m, r) => {
    const y = topPad + r * rowH;
    let x = labelW;
    const segs = activeSteps.map((s) => {
      const share = m.steps[s.id]?.varianceShare ?? 0;
      const w = (barW * share) / 100;
      const rect = w > 0.5
        ? `<rect x="${x.toFixed(1)}" y="${y + 4}" width="${w.toFixed(1)}" height="16" fill="currentColor" fill-opacity="${s.opacity}"><title>${escXml(`${m.name} — ${s.label}: ${m.steps[s.id].sdPercent}% SD (${share}% of variance)`)}</title></rect>`
        : "";
      x += w;
      return rect;
    }).join("");
    return `<g>
      <text x="${labelW - 8}" y="${y + 16}" text-anchor="end" font-size="11" fill="currentColor">${escXml(m.name)}</text>
      <rect x="${labelW}" y="${y + 4}" width="${barW}" height="16" fill="currentColor" fill-opacity="0.06" rx="2" />
      ${segs}
      <text x="${labelW + barW + 8}" y="${y + 16}" font-size="11" fill="currentColor">±${m.totalSdPercent}% total</text>
    </g>`;
  }).join("");

  return `<svg class="lcm-budget-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Per-step variance share error budget across metabolites" xmlns="http://www.w3.org/2000/svg">${legend}${rowsSvg}</svg>`;
}
