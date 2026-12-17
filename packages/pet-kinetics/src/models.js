// Dynamic PET reference-tissue kinetic models:
// - SRTM (Lammertsma & Hume 1996; Gunn et al. 1997 Basis Function Method)
// - SRTM2 (Wu & Carson 2002 fixed reference efflux k2')
// - LoganRef (Logan et al. 1996 graphical reference analysis)
// - PatlakRef (Patlak & Blasberg 1985 irreversible graphical reference analysis)
import { convolveExpLinear, integrateFramedTac } from './timing.js';

export const MODELS = Object.freeze(['SRTM', 'SRTM2', 'LoganRef', 'PatlakRef']);
export const WEIGHTINGS = Object.freeze(['duration-decay', 'duration', 'uniform']);
export const K2PRIME_MODES = Object.freeze(['auto', 'fixed', 'none']);
export const DEFAULT_BASIS_COUNT = 200;
export const DEFAULT_THETA3_MIN = 0.002;
export const DEFAULT_THETA3_MAX = 1.0;
export const MAX_ABS_BPND = 20.0;
const RATE_IDENTIFIABILITY_EPS = 1e-10;

/** Generate `count` logarithmically spaced basis rates in `[minRate, maxRate]` (min^-1). */
export function makeLogGrid(minRate, maxRate, count = DEFAULT_BASIS_COUNT) {
  if (!Number.isFinite(minRate) || !Number.isFinite(maxRate) || !(minRate > 0) || !(maxRate > minRate)) {
    throw new Error(`Basis rate bounds must satisfy 0 < theta3Min < theta3Max (got [${minRate}, ${maxRate}]).`);
  }
  if (!Number.isInteger(count) || count < 10 || count > 2000) {
    throw new Error(`Basis count must be an integer in [10, 2000] (got ${count}).`);
  }
  const grid = new Float64Array(count);
  const logMin = Math.log(minRate);
  const logMax = Math.log(maxRate);
  for (let m = 0; m < count; m++) {
    grid[m] = Math.exp(logMin + (logMax - logMin) * (m / (count - 1)));
  }
  return grid;
}

/** Compute weighted total sum of squares WTSS = sum_i w_i * (y_i - y_bar_w)^2. */
function weightedTss(y, w) {
  const T = y.length;
  let wSum = 0.0;
  let wySum = 0.0;
  for (let i = 0; i < T; i++) {
    wSum += w[i];
    wySum += w[i] * y[i];
  }
  if (!(wSum > 0)) return 0.0;
  const mean = wySum / wSum;
  let tss = 0.0;
  for (let i = 0; i < T; i++) {
    const d = y[i] - mean;
    tss += w[i] * d * d;
  }
  return tss;
}

/**
 * Precompute Gunn (1997) weighted QR basis table for SRTM:
 * Design matrix at rate `theta3`: X_m = W^(1/2) [C_R, B_m], where B_m = C_R (*) exp(-theta3 t).
 * Thin QR gives orthonormal Q_m = [q0, q1] (T x 2) and upper-triangular R_m = [[r00, r01], [0, r11]].
 */
export function buildSrtmBasis(
  refTac,
  timing,
  weights,
  { theta3Min = DEFAULT_THETA3_MIN, theta3Max = DEFAULT_THETA3_MAX, basisCount = DEFAULT_BASIS_COUNT } = {},
) {
  const T = refTac.length;
  const rates = makeLogGrid(theta3Min, theta3Max, basisCount);
  const sqrtW = new Float64Array(T);
  for (let i = 0; i < T; i++) sqrtW[i] = Math.sqrt(weights[i]);

  // Column 0 (shared across all basis rates): x0 = sqrt(w) * C_R
  const x0 = new Float64Array(T);
  let norm0Sq = 0.0;
  for (let i = 0; i < T; i++) {
    const v = sqrtW[i] * refTac[i];
    x0[i] = v;
    norm0Sq += v * v;
  }
  const r00 = Math.sqrt(norm0Sq);
  if (!(r00 > 1e-12)) {
    throw new Error('Reference region TAC has zero or near-zero weighted norm.');
  }
  const q0 = new Float64Array(T);
  for (let i = 0; i < T; i++) q0[i] = x0[i] / r00;

  const q1Flat = new Float64Array(basisCount * T);
  const r01Arr = new Float64Array(basisCount);
  const r11Arr = new Float64Array(basisCount);
  const basisUsable = new Uint8Array(basisCount);
  const convFlat = new Float64Array(basisCount * T);

  for (let m = 0; m < basisCount; m++) {
    const B = convolveExpLinear(refTac, timing.midMin, rates[m]);
    convFlat.set(B, m * T);

    let r01 = 0.0;
    for (let i = 0; i < T; i++) r01 += q0[i] * sqrtW[i] * B[i];

    let norm1Sq = 0.0;
    const base = m * T;
    for (let i = 0; i < T; i++) {
      const orth = sqrtW[i] * B[i] - r01 * q0[i];
      q1Flat[base + i] = orth;
      norm1Sq += orth * orth;
    }
    const r11 = Math.sqrt(norm1Sq);
    r01Arr[m] = r01;
    r11Arr[m] = r11;
    if (r11 > 1e-12 * r00) {
      basisUsable[m] = 1;
      const inv = 1.0 / r11;
      for (let i = 0; i < T; i++) q1Flat[base + i] *= inv;
    }
  }

  return {
    T,
    basisCount,
    rates,
    sqrtW,
    weights,
    refTac,
    q0,
    r00,
    q1Flat,
    r01Arr,
    r11Arr,
    basisUsable,
    convFlat,
  };
}

/**
 * Fit one TAC with Gunn (1997) SRTM BFM (unconstrained argmax over basis grid;
 * physiological positivity `R1 > 0 && k2 > 0`, finite `|BP_ND| <= MAX_ABS_BPND`,
 * and `R2 >= minR2` govern `valid`; boundary hits and unidentifiable proportional-TAC
 * rates are reported as diagnostics without silently dropping valid BP_ND voxels).
 */
export function fitSrtmOne(tac, basis, { minR2 = 0.5, computeFitted = false, yWeightedScratch = null } = {}) {
  const { T, basisCount, rates, sqrtW, weights, refTac, q0, r00, q1Flat, r01Arr, r11Arr, basisUsable, convFlat } = basis;
  const yw = yWeightedScratch ?? new Float64Array(T);
  let maxAbsY = 0.0;
  for (let i = 0; i < T; i++) {
    const a = Math.abs(tac[i]);
    if (a > maxAbsY) maxAbsY = a;
  }
  if (!(maxAbsY > 0) || !Number.isFinite(maxAbsY)) {
    return {
      valid: false,
      reason: 'low_activity',
      rateIdentifiable: false,
      r1: null,
      k2: null,
      k2prime: null,
      theta3: null,
      bpNd: null,
      r2: 0,
      boundaryHit: false,
      fitted: null,
    };
  }
  const invScale = 1.0 / maxAbsY;
  let yNormSq = 0.0;
  let p0 = 0.0;
  for (let i = 0; i < T; i++) {
    const v = sqrtW[i] * tac[i] * invScale;
    yw[i] = v;
    yNormSq += v * v;
    p0 += q0[i] * v;
  }

  let bestIdx = -1;
  let bestP1Sq = -1.0;
  let bestP1 = 0.0;

  for (let m = 0; m < basisCount; m++) {
    if (!basisUsable[m]) continue;
    const base = m * T;
    let p1 = 0.0;
    for (let i = 0; i < T; i++) p1 += q1Flat[base + i] * yw[i];
    const p1Sq = p1 * p1;
    if (p1Sq > bestP1Sq) {
      bestP1Sq = p1Sq;
      bestP1 = p1;
      bestIdx = m;
    }
  }

  if (bestIdx < 0) {
    return {
      valid: false,
      reason: 'degenerate',
      rateIdentifiable: false,
      r1: null,
      k2: null,
      k2prime: null,
      theta3: null,
      bpNd: null,
      r2: 0,
      boundaryHit: false,
      fitted: null,
    };
  }

  // Scaled weighted TSS for overflow-safe R^2
  const scaledTac = new Float64Array(T);
  for (let i = 0; i < T; i++) scaledTac[i] = tac[i] * invScale;
  const wtss = weightedTss(scaledTac, weights);

  // If C_T is proportional to C_R (orthogonal convolution explains <= 1e-10 of weighted energy),
  // theta3, k2, and k2' are mathematically unidentifiable; report BP_ND = 0, R1 = p0 / r00 cleanly.
  if (bestP1Sq <= RATE_IDENTIFIABILITY_EPS * yNormSq) {
    const r1 = (p0 / r00) * maxAbsY;
    const wrss = Math.max(0.0, yNormSq - p0 * p0);
    const r2 = wtss > 1e-24 ? Math.max(0.0, Math.min(1.0, 1.0 - wrss / wtss)) : 0.0;
    let reason = null;
    if (!(r1 > 0) || !Number.isFinite(r1)) reason = 'infeasible';
    else if (!Number.isFinite(r2) || !(r2 >= minR2)) reason = 'low_r2';

    let fitted = null;
    if (computeFitted) {
      fitted = new Float64Array(T);
      for (let i = 0; i < T; i++) fitted[i] = r1 * refTac[i];
    }
    return {
      valid: reason === null,
      reason,
      rateIdentifiable: false,
      r1,
      k2: null,
      k2prime: null,
      theta3: null,
      bpNd: 0.0,
      r2,
      boundaryHit: false,
      fitted,
    };
  }

  const theta3 = rates[bestIdx];
  const theta2 = (bestP1 / r11Arr[bestIdx]) * maxAbsY;
  const theta1 = ((p0 - r01Arr[bestIdx] * (bestP1 / r11Arr[bestIdx])) / r00) * maxAbsY;

  const r1 = theta1;
  const k2 = theta2 + theta1 * theta3;
  const bpNd = k2 / theta3 - 1.0;
  const k2prime = r1 > 0 ? k2 / r1 : Number.NaN;
  const wrss = Math.max(0.0, yNormSq - (p0 * p0 + bestP1Sq));
  const r2 = wtss > 1e-24 ? Math.max(0.0, Math.min(1.0, 1.0 - wrss / wtss)) : 0.0;
  const boundaryHit = bestIdx === 0 || bestIdx === basisCount - 1;

  let reason = null;
  if (!(r1 > 0) || !(k2 > 0) || !Number.isFinite(bpNd)) reason = 'infeasible';
  else if (Math.abs(bpNd) > MAX_ABS_BPND) reason = 'range';
  else if (!Number.isFinite(r2) || !(r2 >= minR2)) reason = 'low_r2';

  let fitted = null;
  if (computeFitted) {
    fitted = new Float64Array(T);
    const base = bestIdx * T;
    for (let i = 0; i < T; i++) {
      fitted[i] = theta1 * refTac[i] + theta2 * convFlat[base + i];
    }
  }

  return {
    valid: reason === null,
    reason,
    rateIdentifiable: true,
    r1,
    k2,
    k2prime,
    theta3,
    bpNd,
    r2,
    boundaryHit,
    fitted,
  };
}

/**
 * Precompute single-column unit basis vectors for SRTM2 (Wu & Carson 2002) with fixed `k2prime`:
 *   u_m = W^(1/2) [ C_R + (k2' - theta3_m) * B_m ]
 */
export function buildSrtm2Basis(
  refTac,
  timing,
  weights,
  k2prime,
  { theta3Min = DEFAULT_THETA3_MIN, theta3Max = DEFAULT_THETA3_MAX, basisCount = DEFAULT_BASIS_COUNT } = {},
) {
  if (!Number.isFinite(k2prime) || !(k2prime > 0)) {
    throw new Error(`SRTM2 requires a positive k2' value (got ${k2prime}).`);
  }
  const T = refTac.length;
  const rates = makeLogGrid(theta3Min, theta3Max, basisCount);
  const sqrtW = new Float64Array(T);
  for (let i = 0; i < T; i++) sqrtW[i] = Math.sqrt(weights[i]);

  const uFlat = new Float64Array(basisCount * T);
  const normArr = new Float64Array(basisCount);
  const basisUsable = new Uint8Array(basisCount);
  const rawBasisFlat = new Float64Array(basisCount * T);

  for (let m = 0; m < basisCount; m++) {
    const theta3 = rates[m];
    const B = convolveExpLinear(refTac, timing.midMin, theta3);
    const coeff = k2prime - theta3;
    const base = m * T;
    let normSq = 0.0;
    for (let i = 0; i < T; i++) {
      const raw = refTac[i] + coeff * B[i];
      rawBasisFlat[base + i] = raw;
      const wv = sqrtW[i] * raw;
      uFlat[base + i] = wv;
      normSq += wv * wv;
    }
    const norm = Math.sqrt(normSq);
    normArr[m] = norm;
    if (norm > 1e-12) {
      basisUsable[m] = 1;
      const inv = 1.0 / norm;
      for (let i = 0; i < T; i++) uFlat[base + i] *= inv;
    }
  }

  return {
    T,
    basisCount,
    rates,
    k2prime,
    sqrtW,
    weights,
    uFlat,
    normArr,
    basisUsable,
    rawBasisFlat,
  };
}

/**
 * Fit one TAC with Wu & Carson (2002) SRTM2.
 * With one column, maximizing `(u_hat · y_w)^2` strictly over `u_hat · y_w > 0`
 * is the exact constrained optimum for `R1 > 0`.
 */
export function fitSrtm2One(tac, basis, { minR2 = 0.5, computeFitted = false, yWeightedScratch = null } = {}) {
  const { T, basisCount, rates, k2prime, sqrtW, weights, uFlat, normArr, basisUsable, rawBasisFlat } = basis;
  const yw = yWeightedScratch ?? new Float64Array(T);
  let maxAbsY = 0.0;
  for (let i = 0; i < T; i++) {
    const a = Math.abs(tac[i]);
    if (a > maxAbsY) maxAbsY = a;
  }
  if (!(maxAbsY > 0) || !Number.isFinite(maxAbsY)) {
    return {
      valid: false,
      reason: 'low_activity',
      r1: null,
      k2: null,
      k2prime,
      theta3: null,
      bpNd: null,
      r2: 0,
      boundaryHit: false,
      fitted: null,
    };
  }
  const invScale = 1.0 / maxAbsY;
  let yNormSq = 0.0;
  for (let i = 0; i < T; i++) {
    const v = sqrtW[i] * tac[i] * invScale;
    yw[i] = v;
    yNormSq += v * v;
  }

  let bestIdx = -1;
  let bestProj = 0.0;
  for (let m = 0; m < basisCount; m++) {
    if (!basisUsable[m]) continue;
    const base = m * T;
    let proj = 0.0;
    for (let i = 0; i < T; i++) proj += uFlat[base + i] * yw[i];
    if (proj > bestProj) {
      bestProj = proj;
      bestIdx = m;
    }
  }

  if (bestIdx < 0) {
    return {
      valid: false,
      reason: 'infeasible',
      r1: null,
      k2: null,
      k2prime,
      theta3: null,
      bpNd: null,
      r2: 0,
      boundaryHit: false,
      fitted: null,
    };
  }

  const theta3 = rates[bestIdx];
  const r1 = (bestProj / normArr[bestIdx]) * maxAbsY;
  const k2 = r1 * k2prime;
  const bpNd = k2 / theta3 - 1.0;
  const wrss = Math.max(0.0, yNormSq - bestProj * bestProj);
  const scaledTac = new Float64Array(T);
  for (let i = 0; i < T; i++) scaledTac[i] = tac[i] * invScale;
  const wtss = weightedTss(scaledTac, weights);
  const r2 = wtss > 1e-24 ? Math.max(0.0, Math.min(1.0, 1.0 - wrss / wtss)) : 0.0;
  const boundaryHit = bestIdx === 0 || bestIdx === basisCount - 1;

  let reason = null;
  if (!(r1 > 0) || !(k2 > 0) || !Number.isFinite(bpNd)) reason = 'infeasible';
  else if (Math.abs(bpNd) > MAX_ABS_BPND) reason = 'range';
  else if (!Number.isFinite(r2) || !(r2 >= minR2)) reason = 'low_r2';

  let fitted = null;
  if (computeFitted) {
    fitted = new Float64Array(T);
    const base = bestIdx * T;
    for (let i = 0; i < T; i++) {
      fitted[i] = r1 * rawBasisFlat[base + i];
    }
  }

  return {
    valid: reason === null,
    reason,
    r1,
    k2,
    k2prime,
    theta3,
    bpNd,
    r2,
    boundaryHit,
    fitted,
  };
}

/** Overflow-safe ordinary least squares linear regression `y = slope * x + intercept` over length `n >= 3`. */
function olsLine(xs, ys, n) {
  let mx = 0.0;
  let my = 0.0;
  for (let i = 0; i < n; i++) {
    mx += xs[i];
    my += ys[i];
  }
  mx /= n;
  my /= n;
  let maxDx = 0.0;
  let maxDy = 0.0;
  for (let i = 0; i < n; i++) {
    const adx = Math.abs(xs[i] - mx);
    const ady = Math.abs(ys[i] - my);
    if (adx > maxDx) maxDx = adx;
    if (ady > maxDy) maxDy = ady;
  }
  if (!(maxDx > 1e-9) || !Number.isFinite(maxDx) || !Number.isFinite(maxDy)) return null;
  const invDx = 1.0 / maxDx;
  const invDy = maxDy > 0 ? 1.0 / maxDy : 0.0;
  let sxx = 0.0;
  let syy = 0.0;
  let sxy = 0.0;
  for (let i = 0; i < n; i++) {
    const dx = (xs[i] - mx) * invDx;
    const dy = (ys[i] - my) * invDy;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  if (!(sxx > 1e-18)) return null;
  const slope = maxDy > 0 ? (maxDy / maxDx) * (sxy / sxx) : 0.0;
  const intercept = my - slope * mx;
  const r2 = maxDy > 0 && syy > 1e-24 ? Math.max(0.0, Math.min(1.0, (sxy * sxy) / (sxx * syy))) : 1.0;
  if (!Number.isFinite(slope) || !Number.isFinite(intercept) || !Number.isFinite(r2)) return null;
  return { slope, intercept, r2 };
}

/**
 * Prepare shared reference quantities for Logan Reference Tissue Graphical Analysis (Logan et al. 1996).
 * Full-TAC framed integrals are computed before applying `tStarMin`.
 */
export function buildLoganRefContext(refTac, timing, { tStarMin = 30, k2prime = null, activityFloor = 1e-6 } = {}) {
  const T = refTac.length;
  const intRef = integrateFramedTac(refTac, timing.durationMin);
  const startIdx = [];
  for (let i = 0; i < T; i++) {
    if (timing.midMin[i] >= tStarMin - 1e-9) startIdx.push(i);
  }
  if (startIdx.length < 3) {
    throw new Error(
      `LoganRef needs at least 3 frames at or after t* = ${tStarMin} min (only ${startIdx.length} frames found; scan ends at ${timing.totalDurationMin.toFixed(1)} min).`,
    );
  }
  const numRef = new Float64Array(startIdx.length);
  const invK2p = k2prime && k2prime > 0 ? 1.0 / k2prime : 0.0;
  for (let k = 0; k < startIdx.length; k++) {
    const i = startIdx[k];
    if (!(refTac[i] > activityFloor)) {
      throw new Error(
        `Reference region TAC (${refTac[i]}) falls at or below activity floor at frame ${i + 1} (t = ${timing.midMin[i].toFixed(2)} min); LoganRef requires positive reference activity for all t >= t*.`,
      );
    }
    numRef[k] = intRef[i] + refTac[i] * invK2p;
  }
  return {
    T,
    durationMin: timing.durationMin,
    midMin: timing.midMin,
    intRef,
    startIdx,
    numRef,
    k2prime: k2prime && k2prime > 0 ? k2prime : null,
    tStarMin,
    activityFloor,
  };
}

/**
 * Fit one TAC with Logan Reference Tissue Analysis (OLS on frames with `t_mid >= t*`).
 * Requires every frame at `t_mid >= t*` to exceed `activityFloor` (no cherry-picking noisy frames).
 */
export function fitLoganRefOne(tac, ctx, { minR2 = 0.5, computeGraphical = false, xScratch = null, yScratch = null } = {}) {
  const { durationMin, startIdx, numRef, activityFloor } = ctx;
  const n = startIdx.length;
  const intTarget = integrateFramedTac(tac, durationMin);
  const xs = xScratch ?? new Float64Array(n);
  const ys = yScratch ?? new Float64Array(n);

  for (let k = 0; k < n; k++) {
    const i = startIdx[k];
    const ct = tac[i];
    if (!(ct > activityFloor)) {
      return { valid: false, reason: 'low_activity', dvr: null, bpNd: null, intercept: null, r2: 0, graphical: null };
    }
    xs[k] = numRef[k] / ct;
    ys[k] = intTarget[i] / ct;
  }

  const fit = olsLine(xs, ys, n);
  if (!fit) {
    return { valid: false, reason: 'degenerate', dvr: null, bpNd: null, intercept: null, r2: 0, graphical: null };
  }
  const dvr = fit.slope;
  const bpNd = dvr - 1.0;

  let reason = null;
  if (!(dvr > 0) || !Number.isFinite(bpNd)) reason = 'infeasible';
  else if (Math.abs(bpNd) > MAX_ABS_BPND) reason = 'range';
  else if (!Number.isFinite(fit.r2) || !(fit.r2 >= minR2)) reason = 'low_r2';

  let graphical = null;
  if (computeGraphical) {
    graphical = [];
    for (let k = 0; k < n; k++) {
      graphical.push({
        frame: startIdx[k] + 1,
        midMin: ctx.midMin[startIdx[k]],
        x: xs[k],
        y: ys[k],
        yFit: fit.slope * xs[k] + fit.intercept,
      });
    }
  }

  return {
    valid: reason === null,
    reason,
    dvr,
    bpNd,
    intercept: fit.intercept,
    r2: fit.r2,
    graphical,
  };
}

/**
 * Prepare shared reference quantities for Patlak Reference Tissue Graphical Analysis (Patlak & Blasberg 1985).
 * Refuses globally if any reference frame at `t_mid >= t*` is non-positive.
 */
export function buildPatlakRefContext(refTac, timing, { tStarMin = 30, activityFloor = null } = {}) {
  const T = refTac.length;
  const intRef = integrateFramedTac(refTac, timing.durationMin);
  let refPeak = 0.0;
  for (let i = 0; i < T; i++) if (refTac[i] > refPeak) refPeak = refTac[i];
  const resolvedFloor = activityFloor ?? Math.max(1e-6, refPeak * 1e-4);
  const startIdx = [];
  for (let i = 0; i < T; i++) {
    if (timing.midMin[i] >= tStarMin - 1e-9) startIdx.push(i);
  }
  if (startIdx.length < 3) {
    throw new Error(
      `PatlakRef needs at least 3 frames at or after t* = ${tStarMin} min (only ${startIdx.length} frames found; scan ends at ${timing.totalDurationMin.toFixed(1)} min).`,
    );
  }
  const xs = new Float64Array(startIdx.length);
  const refAtStart = new Float64Array(startIdx.length);
  for (let k = 0; k < startIdx.length; k++) {
    const i = startIdx[k];
    const cr = refTac[i];
    if (!(cr > 0)) {
      throw new Error(`Reference region TAC is non-positive (${cr}) at frame ${i + 1} (t = ${timing.midMin[i].toFixed(2)} min); PatlakRef requires positive reference activity for all t >= t*.`);
    }
    refAtStart[k] = cr;
    xs[k] = intRef[i] / cr;
  }
  const n = startIdx.length;
  let mx = 0.0;
  for (let k = 0; k < n; k++) mx += xs[k];
  mx /= n;
  let maxDx = 0.0;
  for (let k = 0; k < n; k++) {
    const adx = Math.abs(xs[k] - mx);
    if (adx > maxDx) maxDx = adx;
  }
  if (!(maxDx > 1e-9) || !Number.isFinite(maxDx)) {
    throw new Error('Reference region Patlak predictor X(t) has zero variance over t >= t*.');
  }
  const dxScaled = new Float64Array(n);
  let sxxScaled = 0.0;
  for (let k = 0; k < n; k++) {
    const dxs = (xs[k] - mx) / maxDx;
    dxScaled[k] = dxs;
    sxxScaled += dxs * dxs;
  }
  if (!(sxxScaled > 1e-18)) {
    throw new Error('Reference region Patlak predictor X(t) has zero variance over t >= t*.');
  }
  return {
    T,
    midMin: timing.midMin,
    startIdx,
    xs,
    refAtStart,
    mx,
    maxDx,
    dxScaled,
    sxxScaled,
    tStarMin,
    activityFloor: resolvedFloor,
  };
}

/** Fit one TAC with Patlak Reference Tissue Graphical Analysis (OLS over frames with `t_mid >= t*`). */
export function fitPatlakRefOne(tac, ctx, { minR2 = 0.5, computeGraphical = false, yScratch = null } = {}) {
  const { startIdx, xs, refAtStart, mx, maxDx, dxScaled, sxxScaled, activityFloor } = ctx;
  const n = startIdx.length;
  const ys = yScratch ?? new Float64Array(n);
  let my = 0.0;
  let sumCt = 0.0;
  let maxCt = -Infinity;
  for (let k = 0; k < n; k++) {
    const ct = tac[startIdx[k]];
    sumCt += ct;
    if (ct > maxCt) maxCt = ct;
    const y = ct / refAtStart[k];
    ys[k] = y;
    my += y;
  }
  if (!(sumCt / n > activityFloor) || !(maxCt > activityFloor)) {
    return { valid: false, reason: 'low_activity', kiRef: null, v0: null, r2: 0, graphical: null };
  }
  my /= n;

  let maxDy = 0.0;
  for (let k = 0; k < n; k++) {
    const ady = Math.abs(ys[k] - my);
    if (ady > maxDy) maxDy = ady;
  }
  if (!Number.isFinite(my) || !Number.isFinite(maxDy)) {
    return { valid: false, reason: 'degenerate', kiRef: null, v0: null, r2: 0, graphical: null };
  }

  let kiRef = 0.0;
  let r2 = 1.0;
  if (maxDy > 0) {
    const invDy = 1.0 / maxDy;
    let syy = 0.0;
    let sxy = 0.0;
    for (let k = 0; k < n; k++) {
      const dy = (ys[k] - my) * invDy;
      syy += dy * dy;
      sxy += dxScaled[k] * dy;
    }
    kiRef = (maxDy / maxDx) * (sxy / sxxScaled);
    r2 = syy > 1e-24 ? Math.max(0.0, Math.min(1.0, (sxy * sxy) / (sxxScaled * syy))) : 1.0;
  }
  const v0 = my - kiRef * mx;

  let reason = null;
  if (!Number.isFinite(kiRef) || !Number.isFinite(v0) || !Number.isFinite(r2)) reason = 'degenerate';
  else if (!(r2 >= minR2)) reason = 'low_r2';

  let graphical = null;
  if (computeGraphical) {
    graphical = [];
    for (let k = 0; k < n; k++) {
      graphical.push({
        frame: startIdx[k] + 1,
        midMin: ctx.midMin[startIdx[k]],
        x: xs[k],
        y: ys[k],
        yFit: kiRef * xs[k] + v0,
      });
    }
  }

  return {
    valid: reason === null,
    reason,
    kiRef,
    v0,
    r2,
    graphical,
  };
}
