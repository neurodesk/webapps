// DCE-MRI pharmacokinetic models:
// - ExtendedTofts (Tofts et al. 1999): Ct(t) = vp * Cp(t) + Ktrans * (Cp (*) exp(-kep * t))
// - Tofts (Tofts et al. 1999):         Ct(t) = Ktrans * (Cp (*) exp(-kep * t))
// - Patlak (Patlak et al. 1983):       Ct(t) = vp * Cp(t) + Ktrans * int_0^t Cp(tau) dtau
// - iAUC (Evelhoch 1999):              Model-free initial area under tissue curve, peak, and TTP
import { convolveAifAtFrames, integrateAifAtFrames } from './aif.js';

export const MODELS = Object.freeze(['ExtendedTofts', 'Tofts', 'Patlak', 'iAUC']);
export const DEFAULT_BASIS_COUNT = 200;
export const DEFAULT_KEP_MIN = 0.02; // min^-1
export const DEFAULT_KEP_MAX = 5.0; // min^-1
export const MAX_KTRANS = 5.0; // min^-1
export const MAX_VE = 1.0;
export const MAX_VP = 1.0;

/** Generate `count` logarithmically spaced rates in `[minRate, maxRate]` (min^-1). */
export function makeLogGrid(minRate, maxRate, count = DEFAULT_BASIS_COUNT) {
  if (!Number.isFinite(minRate) || !Number.isFinite(maxRate) || !(minRate > 0) || !(maxRate > minRate)) {
    throw new Error(`kep bounds must satisfy 0 < kepMin < kepMax (got [${minRate}, ${maxRate}]).`);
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

/** Overflow-safe centered total sum of squares on indices `[startIdx .. endIdx - 1]` using scaled values. */
function scaledTss(y, startIdx, endIdx, invScale) {
  const n = endIdx - startIdx;
  if (n < 2) return 0.0;
  let mean = 0.0;
  for (let i = startIdx; i < endIdx; i++) mean += y[i] * invScale;
  mean /= n;
  let tss = 0.0;
  for (let i = startIdx; i < endIdx; i++) {
    const d = y[i] * invScale - mean;
    tss += d * d;
  }
  return tss;
}

/**
 * Exact 2-variable NNLS (`a >= 0, b >= 0`) minimizing `||a * c0 + b * c1 - y||^2`,
 * with optional upper bound `b <= bMax` (for physiological `ve = Ktrans / kep <= 1.0`).
 * Takes precomputed inner products: `g00 = c0·c0`, `g01 = c0·c1`, `g11 = c1·c1`,
 * `d0 = c0·y`, `d1 = c1·y`, `yy = y·y`.
 */
export function solveNnls2Gram(g00, g01, g11, d0, d1, yy, bMax = Infinity) {
  let bestA = 0.0;
  let bestB = 0.0;
  let bestRss = yy;

  // 1. Interior unconstrained optimum (when columns are non-collinear)
  const det = g00 * g11 - g01 * g01;
  if (det > 1e-18 * g00 * g11) {
    const a = (g11 * d0 - g01 * d1) / det;
    const b = (g00 * d1 - g01 * d0) / det;
    if (a >= 0 && b >= 0 && b <= bMax) {
      const rss = Math.max(0.0, yy - 2.0 * (a * d0 + b * d1) + a * a * g00 + 2.0 * a * b * g01 + b * b * g11);
      if (rss < bestRss) {
        bestRss = rss;
        bestA = a;
        bestB = b;
      }
    }
  }

  // 2. Boundary ray a = 0, b >= 0 (clamped to bMax)
  if (g11 > 1e-24 && d1 > 0) {
    const b = d1 / g11;
    const bc = b < bMax ? b : bMax;
    const rss = Math.max(0.0, yy - 2.0 * bc * d1 + bc * bc * g11);
    if (rss < bestRss) {
      bestRss = rss;
      bestA = 0.0;
      bestB = bc;
    }
  }

  // 3. Boundary ray b = 0, a >= 0
  if (g00 > 1e-24 && d0 > 0) {
    const a = d0 / g00;
    const rss = Math.max(0.0, yy - 2.0 * a * d0 + a * a * g00);
    if (rss < bestRss) {
      bestRss = rss;
      bestA = a;
      bestB = 0.0;
    }
  }

  // 4. Upper-bound ray b = bMax, a >= 0 (when bMax is finite)
  if (bMax < Infinity && g00 > 1e-24) {
    const a = Math.max(0.0, (d0 - g01 * bMax) / g00);
    const rss = Math.max(0.0, yy - 2.0 * (a * d0 + bMax * d1) + a * a * g00 + 2.0 * a * bMax * g01 + bMax * bMax * g11);
    if (rss < bestRss) {
      bestRss = rss;
      bestA = a;
      bestB = bMax;
    }
  }

  return { a: bestA, b: bestB, rss: bestRss };
}

/**
 * Precompute basis curves and Gram entries for Tofts / Extended Tofts over `[startFrame .. T - 1]`.
 */
export function buildToftsBasis(
  aif,
  frameTimesMin,
  {
    startFrame = 0,
    kepMin = DEFAULT_KEP_MIN,
    kepMax = DEFAULT_KEP_MAX,
    basisCount = DEFAULT_BASIS_COUNT,
    requireCpEnergy = true,
  } = {},
) {
  const T = frameTimesMin.length;
  const rates = makeLogGrid(kepMin, kepMax, basisCount);
  const cp = aif.cpAtFrames;

  let g00 = 0.0;
  for (let i = startFrame; i < T; i++) g00 += cp[i] * cp[i];
  if (requireCpEnergy && !(g00 > 1e-24)) {
    throw new Error('Arterial input function has zero energy over the fitted frames.');
  }

  const convFlat = new Float64Array(basisCount * T);
  const g01Arr = new Float64Array(basisCount);
  const g11Arr = new Float64Array(basisCount);
  let maxG11 = 0.0;

  for (let m = 0; m < basisCount; m++) {
    const B = convolveAifAtFrames(aif, rates[m]);
    convFlat.set(B, m * T);
    let g01 = 0.0;
    let g11 = 0.0;
    for (let i = startFrame; i < T; i++) {
      g01 += cp[i] * B[i];
      g11 += B[i] * B[i];
    }
    g01Arr[m] = g01;
    g11Arr[m] = g11;
    if (g11 > maxG11) maxG11 = g11;
  }
  if (!(maxG11 > 1e-24)) {
    throw new Error('Convolved arterial input function has zero energy over the fitted frames.');
  }

  return {
    T,
    startFrame,
    basisCount,
    rates,
    aif,
    cp,
    g00,
    convFlat,
    g01Arr,
    g11Arr,
  };
}

/**
 * Fit one concentration curve with Extended Tofts (`Ct = vp * Cp + Ktrans * B(kep)`).
 * Uses exact 2-variable NNLS (`vp >= 0, Ktrans >= 0`, optionally `Ktrans <= kep` so `ve <= 1`).
 * When `refineContinuous` is true (used for ROI summaries), performs 14-step golden-section
 * refinement around the best basis index for < 0.01% `kep` precision.
 */
export function fitExtendedToftsOne(
  conc,
  basis,
  { minR2 = 0.5, enforceVeBound = true, refineContinuous = false, computeFitted = false, yScratch = null } = {},
) {
  const { T, startFrame, basisCount, rates, aif, cp, g00, convFlat, g01Arr, g11Arr } = basis;

  let maxAbsY = 0.0;
  for (let i = startFrame; i < T; i++) {
    const a = Math.abs(conc[i]);
    if (a > maxAbsY) maxAbsY = a;
  }
  if (!(maxAbsY > 0) || !Number.isFinite(maxAbsY)) {
    return {
      valid: false,
      reason: 'low_signal',
      ktrans: null,
      ve: null,
      vp: null,
      kep: null,
      r2: 0,
      boundaryHit: false,
      exchangeIdentifiable: false,
      fitted: null,
    };
  }

  const invScale = 1.0 / maxAbsY;
  const yScaled = yScratch ?? new Float64Array(T);
  let yy = 0.0;
  let d0 = 0.0;
  for (let i = startFrame; i < T; i++) {
    const ys = conc[i] * invScale;
    yScaled[i] = ys;
    yy += ys * ys;
    d0 += cp[i] * ys;
  }

  let bestIdx = -1;
  let bestRss = Infinity;
  let bestVpS = 0.0;
  let bestKtS = 0.0;

  for (let m = 0; m < basisCount; m++) {
    const base = m * T;
    let d1 = 0.0;
    for (let i = startFrame; i < T; i++) d1 += convFlat[base + i] * yScaled[i];
    const bMax = enforceVeBound ? rates[m] * invScale : Infinity;
    const sol = solveNnls2Gram(g00, g01Arr[m], g11Arr[m], d0, d1, yy, bMax);
    if (sol.rss < bestRss) {
      bestRss = sol.rss;
      bestVpS = sol.a;
      bestKtS = sol.b;
      bestIdx = m;
    }
  }

  let bestKep = rates[bestIdx];
  let bestConv = null;

  // Optional continuous golden-section refinement in log(kep) around bestIdx (for ROI summaries)
  if (refineContinuous && bestIdx >= 0) {
    const loIdx = Math.max(0, bestIdx - 1);
    const hiIdx = Math.min(basisCount - 1, bestIdx + 1);
    let aLog = Math.log(rates[loIdx]);
    let bLog = Math.log(rates[hiIdx]);
    const evalAt = (logK) => {
      const kep = Math.exp(logK);
      const B = convolveAifAtFrames(aif, kep);
      let g01 = 0.0;
      let g11 = 0.0;
      let d1 = 0.0;
      for (let i = startFrame; i < T; i++) {
        g01 += cp[i] * B[i];
        g11 += B[i] * B[i];
        d1 += B[i] * (conc[i] * invScale);
      }
      const bMax = enforceVeBound ? kep * invScale : Infinity;
      const sol = solveNnls2Gram(g00, g01, g11, d0, d1, yy, bMax);
      return { kep, B, sol };
    };
    const invPhi = (Math.sqrt(5.0) - 1.0) * 0.5;
    let cLog = bLog - invPhi * (bLog - aLog);
    let dLog = aLog + invPhi * (bLog - aLog);
    let fc = evalAt(cLog);
    let fd = evalAt(dLog);
    for (let iter = 0; iter < 14; iter++) {
      if (fc.sol.rss < fd.sol.rss) {
        bLog = dLog;
        dLog = cLog;
        fd = fc;
        cLog = bLog - invPhi * (bLog - aLog);
        fc = evalAt(cLog);
      } else {
        aLog = cLog;
        cLog = dLog;
        fc = fd;
        dLog = aLog + invPhi * (bLog - aLog);
        fd = evalAt(dLog);
      }
    }
    const win = fc.sol.rss < fd.sol.rss ? fc : fd;
    if (win.sol.rss < bestRss) {
      bestRss = win.sol.rss;
      bestVpS = win.sol.a;
      bestKtS = win.sol.b;
      bestKep = win.kep;
      bestConv = win.B;
    }
  }

  const vp = bestVpS * maxAbsY;
  const ktrans = bestKtS * maxAbsY;
  const exchangeIdentifiable = ktrans > 1e-6 && ktrans > 1e-5 * vp;
  const kepOut = exchangeIdentifiable ? bestKep : null;
  const veOut = exchangeIdentifiable ? ktrans / bestKep : null;
  const veBoundHit = enforceVeBound && exchangeIdentifiable && Math.abs(veOut - MAX_VE) < 1e-4;
  const boundaryHit = (exchangeIdentifiable && (bestIdx === 0 || bestIdx === basisCount - 1)) || veBoundHit;

  const tss = scaledTss(conc, startFrame, T, invScale);
  const r2 = tss > 1e-24 ? Math.max(0.0, Math.min(1.0, 1.0 - bestRss / tss)) : 0.0;

  let reason = null;
  if (!Number.isFinite(ktrans) || !Number.isFinite(vp) || ktrans < 0 || vp < 0 || ktrans > MAX_KTRANS || vp > MAX_VP) {
    reason = 'infeasible';
  } else if (exchangeIdentifiable && (!Number.isFinite(veOut) || veOut > MAX_VE + 1e-6)) {
    reason = 'infeasible';
  } else if (!Number.isFinite(r2) || !(r2 >= minR2)) {
    reason = 'low_r2';
  }

  let fitted = null;
  if (computeFitted) {
    fitted = new Float64Array(T);
    const B = bestConv ?? convFlat.subarray(bestIdx * T, (bestIdx + 1) * T);
    for (let i = startFrame; i < T; i++) {
      fitted[i] = vp * cp[i] + ktrans * B[i];
    }
  }

  return {
    valid: reason === null,
    reason,
    ktrans,
    ve: veOut,
    vp,
    kep: kepOut,
    r2,
    boundaryHit,
    exchangeIdentifiable,
    fitted,
  };
}

/**
 * Fit one concentration curve with Standard Tofts (`Ct = Ktrans * B(kep)`, `vp = 0`).
 */
export function fitToftsOne(
  conc,
  basis,
  { minR2 = 0.5, enforceVeBound = true, refineContinuous = false, computeFitted = false } = {},
) {
  const { T, startFrame, basisCount, rates, aif, convFlat, g11Arr } = basis;
  let maxAbsY = 0.0;
  for (let i = startFrame; i < T; i++) {
    const a = Math.abs(conc[i]);
    if (a > maxAbsY) maxAbsY = a;
  }
  if (!(maxAbsY > 0) || !Number.isFinite(maxAbsY)) {
    return {
      valid: false,
      reason: 'low_signal',
      ktrans: null,
      ve: null,
      kep: null,
      r2: 0,
      boundaryHit: false,
      fitted: null,
    };
  }

  const invScale = 1.0 / maxAbsY;
  let yy = 0.0;
  for (let i = startFrame; i < T; i++) {
    const ys = conc[i] * invScale;
    yy += ys * ys;
  }

  let bestIdx = -1;
  let bestRss = Infinity;
  let bestKtS = 0.0;

  for (let m = 0; m < basisCount; m++) {
    const g11 = g11Arr[m];
    if (!(g11 > 1e-24)) continue;
    const base = m * T;
    let d1 = 0.0;
    for (let i = startFrame; i < T; i++) d1 += convFlat[base + i] * (conc[i] * invScale);
    if (!(d1 > 0)) continue;
    const bMax = enforceVeBound ? rates[m] * invScale : Infinity;
    const ktS = Math.min(bMax, d1 / g11);
    const rss = Math.max(0.0, yy - 2.0 * ktS * d1 + ktS * ktS * g11);
    if (rss < bestRss) {
      bestRss = rss;
      bestKtS = ktS;
      bestIdx = m;
    }
  }

  if (bestIdx < 0) {
    return {
      valid: false,
      reason: 'infeasible',
      ktrans: null,
      ve: null,
      kep: null,
      r2: 0,
      boundaryHit: false,
      fitted: null,
    };
  }

  let bestKep = rates[bestIdx];
  let bestConv = null;

  if (refineContinuous) {
    const loIdx = Math.max(0, bestIdx - 1);
    const hiIdx = Math.min(basisCount - 1, bestIdx + 1);
    let aLog = Math.log(rates[loIdx]);
    let bLog = Math.log(rates[hiIdx]);
    const evalAt = (logK) => {
      const kep = Math.exp(logK);
      const B = convolveAifAtFrames(aif, kep);
      let g11 = 0.0;
      let d1 = 0.0;
      for (let i = startFrame; i < T; i++) {
        g11 += B[i] * B[i];
        d1 += B[i] * (conc[i] * invScale);
      }
      const bMax = enforceVeBound ? kep * invScale : Infinity;
      const ktS = g11 > 1e-24 && d1 > 0 ? Math.min(bMax, d1 / g11) : 0.0;
      const rss = Math.max(0.0, yy - 2.0 * ktS * d1 + ktS * ktS * g11);
      return { kep, B, ktS, rss };
    };
    const invPhi = (Math.sqrt(5.0) - 1.0) * 0.5;
    let cLog = bLog - invPhi * (bLog - aLog);
    let dLog = aLog + invPhi * (bLog - aLog);
    let fc = evalAt(cLog);
    let fd = evalAt(dLog);
    for (let iter = 0; iter < 14; iter++) {
      if (fc.rss < fd.rss) {
        bLog = dLog;
        dLog = cLog;
        fd = fc;
        cLog = bLog - invPhi * (bLog - aLog);
        fc = evalAt(cLog);
      } else {
        aLog = cLog;
        cLog = dLog;
        fc = fd;
        dLog = aLog + invPhi * (bLog - aLog);
        fd = evalAt(dLog);
      }
    }
    const win = fc.rss < fd.rss ? fc : fd;
    if (win.rss < bestRss) {
      bestRss = win.rss;
      bestKtS = win.ktS;
      bestKep = win.kep;
      bestConv = win.B;
    }
  }

  const ktrans = bestKtS * maxAbsY;
  const ve = ktrans / bestKep;
  const veBoundHit = enforceVeBound && Math.abs(ve - MAX_VE) < 1e-4;
  const boundaryHit = bestIdx === 0 || bestIdx === basisCount - 1 || veBoundHit;
  const tss = scaledTss(conc, startFrame, T, invScale);
  const r2 = tss > 1e-24 ? Math.max(0.0, Math.min(1.0, 1.0 - bestRss / tss)) : 0.0;

  let reason = null;
  if (!(ktrans > 0) || !Number.isFinite(ktrans) || ktrans > MAX_KTRANS || !Number.isFinite(ve) || ve > MAX_VE + 1e-6) {
    reason = 'infeasible';
  } else if (!Number.isFinite(r2) || !(r2 >= minR2)) {
    reason = 'low_r2';
  }

  let fitted = null;
  if (computeFitted) {
    fitted = new Float64Array(T);
    const B = bestConv ?? convFlat.subarray(bestIdx * T, (bestIdx + 1) * T);
    for (let i = startFrame; i < T; i++) fitted[i] = ktrans * B[i];
  }

  return {
    valid: reason === null,
    reason,
    ktrans,
    ve,
    kep: bestKep,
    r2,
    boundaryHit,
    fitted,
  };
}

/**
 * Prepare Patlak (1983) linear regression context over `[patlakStartS, patlakEndS]`,
 * integrating plasma AIF from bolus onset even when the regression window starts later.
 */
export function buildPatlakContext(aif, frameTimesMin, { startFrame = 0, patlakStartS = 0, patlakEndS = 0 } = {}) {
  const T = frameTimesMin.length;
  const cp = aif.cpAtFrames;
  const intCp = integrateAifAtFrames(aif);
  const startMin = patlakStartS / 60.0;
  const endMin = patlakEndS > 0 ? patlakEndS / 60.0 : frameTimesMin[T - 1] + 1e-9;
  if (patlakEndS > 0 && patlakEndS <= patlakStartS) {
    throw new Error(`Patlak window end (${patlakEndS} s) must exceed start (${patlakStartS} s).`);
  }

  const fitIdx = [];
  for (let i = startFrame; i < T; i++) {
    if (frameTimesMin[i] >= startMin - 1e-9 && frameTimesMin[i] <= endMin + 1e-9) {
      fitIdx.push(i);
    }
  }
  if (fitIdx.length < 3) {
    throw new Error(`Patlak needs at least 3 frames in [${patlakStartS} s, ${patlakEndS || (frameTimesMin[T - 1] * 60).toFixed(1)} s] (found ${fitIdx.length}).`);
  }

  let g00 = 0.0;
  let g01 = 0.0;
  let g11 = 0.0;
  for (const i of fitIdx) {
    g00 += cp[i] * cp[i];
    g01 += cp[i] * intCp[i];
    g11 += intCp[i] * intCp[i];
  }
  const det = g00 * g11 - g01 * g01;
  if (!(g00 > 1e-24) || !(g11 > 1e-24) || !(det > 1e-18 * g00 * g11)) {
    throw new Error('Patlak design matrix [Cp, int(Cp)] is rank-deficient over the selected time window.');
  }

  return {
    T,
    fitIdx,
    cp,
    intCp,
    g00,
    g01,
    g11,
  };
}

/** Fit one concentration curve with Patlak (`Ct = vp * Cp + Ktrans * int_0^t Cp`). */
export function fitPatlakOne(conc, ctx, { minR2 = 0.5, computeFitted = false } = {}) {
  const { T, fitIdx, cp, intCp, g00, g01, g11 } = ctx;
  let maxAbsY = 0.0;
  for (const i of fitIdx) {
    const a = Math.abs(conc[i]);
    if (a > maxAbsY) maxAbsY = a;
  }
  if (!(maxAbsY > 0) || !Number.isFinite(maxAbsY)) {
    return { valid: false, reason: 'low_signal', ktrans: null, vp: null, r2: 0, fitted: null };
  }
  const invScale = 1.0 / maxAbsY;
  let yy = 0.0;
  let d0 = 0.0;
  let d1 = 0.0;
  let meanY = 0.0;
  for (const i of fitIdx) {
    const ys = conc[i] * invScale;
    yy += ys * ys;
    d0 += cp[i] * ys;
    d1 += intCp[i] * ys;
    meanY += ys;
  }
  meanY /= fitIdx.length;
  let tss = 0.0;
  for (const i of fitIdx) {
    const dy = conc[i] * invScale - meanY;
    tss += dy * dy;
  }

  const sol = solveNnls2Gram(g00, g01, g11, d0, d1, yy, Infinity);
  const vp = sol.a * maxAbsY;
  const ktrans = sol.b * maxAbsY;
  const r2 = tss > 1e-24 ? Math.max(0.0, Math.min(1.0, 1.0 - sol.rss / tss)) : 0.0;

  let reason = null;
  if (!Number.isFinite(ktrans) || !Number.isFinite(vp) || ktrans < 0 || vp < 0 || ktrans > MAX_KTRANS || vp > MAX_VP) {
    reason = 'infeasible';
  } else if (!Number.isFinite(r2) || !(r2 >= minR2)) {
    reason = 'low_r2';
  }

  let fitted = null;
  if (computeFitted) {
    fitted = new Float64Array(T);
    for (let i = 0; i < T; i++) fitted[i] = vp * cp[i] + ktrans * intCp[i];
  }

  return {
    valid: reason === null,
    reason,
    ktrans,
    vp,
    r2,
    fitted,
  };
}

/** Linearly interpolate `values` at scalar `tQuery` over strictly increasing `times`. */
function interpAt(times, values, tQuery) {
  const n = times.length;
  if (tQuery <= times[0]) return values[0];
  if (tQuery >= times[n - 1]) return values[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= tQuery) lo = mid;
    else hi = mid;
  }
  const alpha = (tQuery - times[lo]) / (times[hi] - times[lo]);
  return values[lo] + alpha * (values[hi] - values[lo]);
}

/**
 * Validate and prepare model-free iAUC integration window `[bolusArrivalS, bolusArrivalS + iaucWindowS]`.
 * Requires the scan to cover both endpoints cleanly (no silent extrapolation past scan end).
 */
export function buildIaucContext(frameTimesMin, { bolusArrivalS = 20, iaucWindowS = 60 } = {}) {
  if (!Number.isFinite(bolusArrivalS) || bolusArrivalS < 0) {
    throw new Error(`Bolus arrival time must be non-negative in seconds (got ${bolusArrivalS}).`);
  }
  if (!Number.isFinite(iaucWindowS) || !(iaucWindowS > 0)) {
    throw new Error(`iAUC integration window must be positive in seconds (got ${iaucWindowS}).`);
  }
  const tStartMin = bolusArrivalS / 60.0;
  const tEndMin = (bolusArrivalS + iaucWindowS) / 60.0;
  const scanEndMin = frameTimesMin[frameTimesMin.length - 1];
  if (tEndMin > scanEndMin + 1e-9) {
    throw new Error(
      `iAUC window [${bolusArrivalS.toFixed(1)} s, ${(bolusArrivalS + iaucWindowS).toFixed(1)} s] extends past the end of the scan (${(scanEndMin * 60).toFixed(1)} s).`,
    );
  }
  return { frameTimesMin, tStartMin, tEndMin, bolusArrivalS, iaucWindowS };
}

/**
 * Compute model-free iAUC (exact piecewise-linear integral over `[tStartMin, tEndMin]` in unit·min),
 * peak tissue concentration/enhancement, and time-to-peak (seconds post bolus arrival) over `[tStartMin, scanEnd]`.
 */
export function fitIaucOne(conc, ctx) {
  const { frameTimesMin, tStartMin, tEndMin, bolusArrivalS } = ctx;
  const T = frameTimesMin.length;

  // Build exact knot list over [tStartMin, tEndMin]
  let prevT = tStartMin;
  let prevC = interpAt(frameTimesMin, conc, tStartMin);
  let area = 0.0;
  for (let i = 0; i < T; i++) {
    const ti = frameTimesMin[i];
    if (ti <= tStartMin) continue;
    if (ti >= tEndMin) break;
    area += 0.5 * (prevC + conc[i]) * (ti - prevT);
    prevT = ti;
    prevC = conc[i];
  }
  const endC = interpAt(frameTimesMin, conc, tEndMin);
  area += 0.5 * (prevC + endC) * (tEndMin - prevT);

  // Peak and TTP searched over [tStartMin, scanEnd], including the interpolated bolus-arrival endpoint
  const startVal = interpAt(frameTimesMin, conc, tStartMin);
  let peakConc = startVal;
  let peakTimeS = bolusArrivalS;
  for (let i = 0; i < T; i++) {
    if (frameTimesMin[i] <= tStartMin + 1e-9) continue;
    if (conc[i] > peakConc) {
      peakConc = conc[i];
      peakTimeS = frameTimesMin[i] * 60.0;
    }
  }
  if (!Number.isFinite(area) || !Number.isFinite(peakConc)) {
    return { valid: false, reason: 'degenerate', iauc: null, peakConc: null, ttpS: null };
  }
  return {
    valid: true,
    reason: null,
    iauc: area,
    peakConc,
    ttpS: Math.max(0.0, peakTimeS - bolusArrivalS),
  };
}
