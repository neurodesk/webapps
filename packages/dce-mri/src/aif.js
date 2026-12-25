// Arterial Input Function (Parker et al. 2006 population AIF & user CSV plasma AIF),
// fine-grid quadrature, and exact exponential convolution for DCE-MRI.

export const AIF_SOURCES = Object.freeze(['parker', 'csv']);

// Parker et al. (2006) MRM 56:993-1000, Table 1 population whole-blood AIF constants
export const PARKER_CONSTANTS = Object.freeze({
  A1: 0.809, // mM * min
  A2: 0.33, // mM * min
  T1: 0.17046, // min
  T2: 0.365, // min
  sigma1: 0.0563, // min
  sigma2: 0.132, // min
  alpha: 1.05, // mM
  beta: 0.1685, // min^-1
  s: 38.078, // min^-1
  tau: 0.483, // min
});

const SQRT_2PI = Math.sqrt(2.0 * Math.PI);

/**
 * Evaluate Parker et al. (2006) whole-blood concentration (mM) at time `uMin` (minutes post bolus arrival).
 * Explicitly returns 0 for `uMin < 0` (strict pre-arrival zero) and the Parker right-hand limit at `uMin >= 0`.
 */
export function parkerBloodAif(uMin) {
  if (uMin < 0) return 0.0;
  const { A1, A2, T1, T2, sigma1, sigma2, alpha, beta, s, tau } = PARKER_CONSTANTS;
  const z1 = (uMin - T1) / sigma1;
  const z2 = (uMin - T2) / sigma2;
  const g1 = (A1 / (sigma1 * SQRT_2PI)) * Math.exp(-0.5 * z1 * z1);
  const g2 = (A2 / (sigma2 * SQRT_2PI)) * Math.exp(-0.5 * z2 * z2);
  const sigmoid = 1.0 / (1.0 + Math.exp(-s * (uMin - tau)));
  return g1 + g2 + alpha * Math.exp(-beta * uMin) * sigmoid;
}

/**
 * Numerically stable phi1(z) = (1 - exp(-z)) / z and phi2(z) = (1 - phi1(z)) / z for z >= 0.
 * Uses 5th-order Taylor expansion for z < 1e-3 so continuity is accurate to < 1e-15.
 */
export function phi1Phi2(z) {
  if (z < 1e-3) {
    const z2 = z * z;
    const z3 = z2 * z;
    const z4 = z2 * z2;
    const phi1 = 1.0 - 0.5 * z + z2 / 6.0 - z3 / 24.0 + z4 / 120.0;
    const phi2 = 0.5 - z / 6.0 + z2 / 24.0 - z3 / 120.0 + z4 / 720.0;
    return { phi1, phi2 };
  }
  const phi1 = -Math.expm1(-z) / z;
  const phi2 = (1.0 - phi1) / z;
  return { phi1, phi2 };
}

/**
 * Build a fine-grid plasma AIF representation (dt <= 0.2 s) for Parker (2006),
 * with exact knots at bolus arrival `t0` and every MRI frame time so there is zero
 * pre-arrival leakage across the arrival jump and < 0.05% quadrature error.
 */
export function buildParkerAif(frameTimesMin, { bolusArrivalS = 20, hct = 0.42, doseScale = 1.0, fineDtS = 0.2 } = {}) {
  if (!Number.isFinite(bolusArrivalS) || bolusArrivalS < 0) {
    throw new Error(`Bolus arrival time must be non-negative in seconds (got ${bolusArrivalS}).`);
  }
  if (!Number.isFinite(hct) || hct < 0 || hct >= 0.85) {
    throw new Error(`Hematocrit must lie in [0, 0.85) (got ${hct}).`);
  }
  if (!Number.isFinite(doseScale) || !(doseScale > 0)) {
    throw new Error(`Contrast dose scale must be positive (got ${doseScale}).`);
  }
  if (!Number.isFinite(fineDtS) || !(fineDtS > 0)) {
    throw new Error(`Parker fine-grid step fineDtS must be positive in seconds (got ${fineDtS}).`);
  }
  const tEndMin = frameTimesMin[frameTimesMin.length - 1];
  const t0Min = bolusArrivalS / 60.0;
  if (t0Min >= tEndMin) {
    throw new Error(`Bolus arrival (${bolusArrivalS.toFixed(1)} s) must precede the end of the scan (${(tEndMin * 60).toFixed(1)} s).`);
  }

  const plasmaFactor = doseScale / (1.0 - hct);
  const dtMin = fineDtS / 60.0;

  // Build sorted post-arrival fine grid starting at t0Min, containing every post-arrival frame time
  const knotSet = [t0Min];
  const nSteps = Math.max(1, Math.ceil((tEndMin - t0Min) / dtMin));
  for (let k = 1; k <= nSteps; k++) {
    const tk = t0Min + ((tEndMin - t0Min) * k) / nSteps;
    knotSet.push(tk);
  }
  for (let i = 0; i < frameTimesMin.length; i++) {
    if (frameTimesMin[i] >= t0Min) knotSet.push(frameTimesMin[i]);
  }
  knotSet.sort((a, b) => a - b);

  // Deduplicate knots within 1e-12 min
  const fineT = [knotSet[0]];
  for (let k = 1; k < knotSet.length; k++) {
    if (knotSet[k] - fineT[fineT.length - 1] > 1e-12) fineT.push(knotSet[k]);
  }
  const fineTimeMin = Float64Array.from(fineT);
  const fineCp = new Float64Array(fineTimeMin.length);
  for (let k = 0; k < fineTimeMin.length; k++) {
    fineCp[k] = plasmaFactor * parkerBloodAif(fineTimeMin[k] - t0Min);
  }

  // Map each frame time to its exact fine-grid index (-1 for strictly pre-arrival frames)
  const frameToFineIdx = new Int32Array(frameTimesMin.length);
  const cpAtFrames = new Float64Array(frameTimesMin.length);
  let ptr = 0;
  for (let i = 0; i < frameTimesMin.length; i++) {
    const tf = frameTimesMin[i];
    if (tf < t0Min - 1e-12) {
      frameToFineIdx[i] = -1;
      cpAtFrames[i] = 0.0;
    } else {
      while (ptr + 1 < fineTimeMin.length && fineTimeMin[ptr + 1] <= tf + 1e-11) ptr++;
      frameToFineIdx[i] = ptr;
      cpAtFrames[i] = fineCp[ptr];
    }
  }

  return {
    source: 'parker',
    t0Min,
    hct,
    doseScale,
    fineTimeMin,
    fineCp,
    frameToFineIdx,
    cpAtFrames,
  };
}

/**
 * Build plasma AIF representation from user-supplied CSV `cp_mM` column at frame times.
 */
export function buildCsvAif(frameTimesMin, cpMm) {
  if (!cpMm || cpMm.length !== frameTimesMin.length) {
    throw new Error('CSV AIF mode requires a non-empty cp_mM (or aif_mM) column in the timing table.');
  }
  let peak = 0.0;
  let minVal = Infinity;
  let negativeCount = 0;
  for (let i = 0; i < cpMm.length; i++) {
    const v = cpMm[i];
    if (!Number.isFinite(v)) {
      throw new Error(`Invalid CSV AIF value at frame ${i + 1} (${v}).`);
    }
    if (v > peak) peak = v;
    if (v < minVal) minVal = v;
    if (v < 0) negativeCount++;
  }
  if (!(peak > 0)) {
    throw new Error('CSV AIF has zero peak concentration.');
  }
  if (minVal < 0 && Math.abs(minVal) > peak) {
    throw new Error(
      `CSV AIF minimum (${minVal.toPrecision(3)} mM) exceeds positive peak (${peak.toPrecision(3)} mM); check concentration sign or baseline subtraction.`,
    );
  }
  if (negativeCount > cpMm.length / 2) {
    throw new Error(
      `CSV AIF has ${negativeCount}/${cpMm.length} negative samples (min ${minVal.toPrecision(3)} mM); check baseline subtraction or concentration sign.`,
    );
  }
  const clipped = new Float64Array(cpMm.length);
  for (let i = 0; i < cpMm.length; i++) {
    clipped[i] = cpMm[i] < 0 ? 0.0 : cpMm[i];
  }
  const warnings = [];
  if (negativeCount > 0) {
    const relNeg = Math.abs(minVal) / peak;
    if (relNeg > 0.05) {
      warnings.push(
        `CSV AIF had ${negativeCount} negative sample(s) down to ${minVal.toPrecision(3)} mM (${(relNeg * 100).toFixed(1)}% of peak); clipped to 0 mM — check baseline subtraction or concentration sign.`,
      );
    } else {
      warnings.push(
        `Clipped ${negativeCount} small negative CSV AIF sample(s) (min ${minVal.toExponential(2)} mM) to 0 mM.`,
      );
    }
  }
  const fineTimeMin = Float64Array.from(frameTimesMin);
  const fineCp = Float64Array.from(clipped);
  const frameToFineIdx = Int32Array.from(frameTimesMin, (_, i) => i);
  return {
    source: 'csv',
    t0Min: 0.0,
    hct: null,
    doseScale: null,
    fineTimeMin,
    fineCp,
    frameToFineIdx,
    cpAtFrames: clipped,
    warnings,
  };
}

/**
 * Exact piecewise-linear exponential convolution (Cp * exp(-kep * t)) evaluated on `aif.fineTimeMin`
 * and sampled at each MRI frame time.
 * For Parker AIF, `fineTimeMin` starts at `t0Min` with `dt <= 0.2 s` so pre-arrival frames are exact zero
 * and first-pass integration error is < 0.05%.
 */
export function convolveAifAtFrames(aif, kep) {
  const { fineTimeMin, fineCp, frameToFineIdx } = aif;
  const M = fineTimeMin.length;
  const fineConv = new Float64Array(M);
  let prevB = 0.0;
  for (let k = 1; k < M; k++) {
    const h = fineTimeMin[k] - fineTimeMin[k - 1];
    const z = kep * h;
    const { phi1, phi2 } = phi1Phi2(z);
    const decay = Math.exp(-z);
    const seg = h * (fineCp[k] * phi2 + fineCp[k - 1] * (phi1 - phi2));
    prevB = decay * prevB + seg;
    fineConv[k] = prevB;
  }
  const out = new Float64Array(frameToFineIdx.length);
  for (let i = 0; i < frameToFineIdx.length; i++) {
    const idx = frameToFineIdx[i];
    out[i] = idx >= 0 ? fineConv[idx] : 0.0;
  }
  return out;
}

/**
 * Exact cumulative trapezoidal integral of plasma AIF from bolus onset sampled at each MRI frame time.
 */
export function integrateAifAtFrames(aif) {
  const { fineTimeMin, fineCp, frameToFineIdx } = aif;
  const M = fineTimeMin.length;
  const fineInt = new Float64Array(M);
  let cum = 0.0;
  for (let k = 1; k < M; k++) {
    const h = fineTimeMin[k] - fineTimeMin[k - 1];
    cum += 0.5 * (fineCp[k - 1] + fineCp[k]) * h;
    fineInt[k] = cum;
  }
  const out = new Float64Array(frameToFineIdx.length);
  for (let i = 0; i < frameToFineIdx.length; i++) {
    const idx = frameToFineIdx[i];
    out[i] = idx >= 0 ? fineInt[idx] : 0.0;
  }
  return out;
}
