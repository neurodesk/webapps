// Inversion Recovery (Barral et al. 2010 RD-NLS) and Look-Locker / MOLLI T1 mapping engine:
//   IR    : S(TI_i) = |a + b * exp(-TI_i / T1)|  (magnitude)  or  a + b * exp(-TI_i / T1) (signed)
//   MOLLI : S(TI_i) = |A - B * exp(-TI_i / T1*)| (A=a, B=-b), T1 = T1* * (B / A - 1)
// Uses exhaustive polarity-split enumeration across all distinct TI splits (keeping identical TIs
// in the same sign group; exploiting exact (-a, -b) sign symmetry in magnitude mode), a 64-point
// log-spaced centered 1D Variable Projection grid scan, and golden-section refinement of all coarse
// local minima across every distinct split, classifying the winning optimum strictly with zero
// suboptimal fallback.

export const IR_DATA_TYPES = Object.freeze(['magnitude', 'signed']);
export const IR_MIN_INV_RATIO = 0.5;
export const IR_MAX_INV_RATIO = 3.0;

const BOUND_REL_TOL = 1e-4;
const PHI = (Math.sqrt(5) - 1) / 2;

/**
 * Parse comma- or whitespace-separated inversion times in ms.
 */
export function parseInversionTimes(input, expectedCount = null) {
  let values;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) {
      throw new Error('Enter comma-separated inversion times in ms (e.g. 100, 350, 700, 1200, 2000).');
    }
    const tokens = trimmed.split(/[\s,;]+/).filter(Boolean);
    values = Float64Array.from(tokens, (t) => Number(t));
  } else if (ArrayBuffer.isView(input) || Array.isArray(input)) {
    values = Float64Array.from(input, Number);
  } else {
    throw new Error('Inversion times must be a comma-separated string or numeric list.');
  }

  if (values.length < 4) {
    throw new Error(`Inversion recovery / MOLLI requires at least 4 inversion times (found ${values.length}).`);
  }
  for (let i = 0; i < values.length; i++) {
    const t = values[i];
    if (!Number.isFinite(t) || !(t > 0)) {
      throw new Error(`Invalid inversion time "${t}" at index ${i} (must be finite and > 0 ms).`);
    }
  }
  if (expectedCount !== null && values.length !== expectedCount) {
    throw new Error(`Inversion-time count (${values.length}) does not match 4D image frame count (${expectedCount}).`);
  }
  const unique = new Set(Array.from(values, (v) => v.toFixed(6)));
  if (unique.size < 4) {
    throw new Error(`Inversion recovery / MOLLI requires at least 4 distinct inversion times (found ${unique.size}).`);
  }
  return values;
}

/**
 * Precompute sorted TI ordering, exact-TI polarity groups, and 64-point log-spaced centered
 * VarPro basis tables for fast global RD-NLS evaluation across all voxels.
 */
export function prepareIrAcquisition(inversionTimesMs, { searchMinMs = 50, searchMaxMs = 6000, gridPoints = 64 } = {}) {
  const m = inversionTimesMs.length;
  const order = Array.from({ length: m }, (_, i) => i).sort((a, b) => inversionTimesMs[a] - inversionTimesMs[b]);
  const sortedTIs = Float64Array.from(order, (i) => inversionTimesMs[i]);

  // Group strictly equal TIs so duplicate TIs always receive the same polarity sign
  const splitBoundaries = [0];
  for (let i = 1; i < m; i++) {
    if (sortedTIs[i] !== sortedTIs[i - 1]) splitBoundaries.push(i);
  }
  splitBoundaries.push(m);

  const logMin = Math.log(searchMinMs);
  const logMax = Math.log(searchMaxMs);
  const gridLogs = new Float64Array(gridPoints);
  const gridT1 = new Float64Array(gridPoints);
  const gridE = new Float64Array(gridPoints * m);
  const gridEMean = new Float64Array(gridPoints);
  const gridEVar = new Float64Array(gridPoints);

  for (let g = 0; g < gridPoints; g++) {
    const lg = logMin + ((logMax - logMin) * g) / (gridPoints - 1);
    const t1 = Math.exp(lg);
    gridLogs[g] = lg;
    gridT1[g] = t1;
    let sum = 0;
    const off = g * m;
    for (let i = 0; i < m; i++) {
      const e = Math.exp(-sortedTIs[i] / t1);
      gridE[off + i] = e;
      sum += e;
    }
    const mean = sum / m;
    gridEMean[g] = mean;
    let evar = 0;
    for (let i = 0; i < m; i++) {
      const d = gridE[off + i] - mean;
      evar += d * d;
    }
    gridEVar[g] = evar;
  }

  return {
    m,
    order,
    sortedTIs,
    splitBoundaries,
    searchMinMs,
    searchMaxMs,
    logMin,
    logMax,
    gridPoints,
    gridLogs,
    gridT1,
    gridE,
    gridEMean,
    gridEVar,
  };
}

/**
 * Evaluate exact centered 2-parameter VarPro for signed target vector y at a given T1 (ms).
 * Returns { a, b, sseSigned, sseMag } where sseMag scores |a + b*exp(-TI/T1)| vs rawObs (when provided).
 */
function evalVarProT1(sortedTIs, ySigned, rawObs, t1Ms, isMagnitude) {
  const m = sortedTIs.length;
  let eMean = 0;
  let yMean = 0;
  const e = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    const ei = Math.exp(-sortedTIs[i] / t1Ms);
    e[i] = ei;
    eMean += ei;
    yMean += ySigned[i];
  }
  eMean /= m;
  yMean /= m;

  let eVar = 0;
  let eyCov = 0;
  for (let i = 0; i < m; i++) {
    const de = e[i] - eMean;
    eVar += de * de;
    eyCov += de * (ySigned[i] - yMean);
  }
  if (!(eVar > 1e-18)) {
    return { a: NaN, b: NaN, sse: Infinity, sseSigned: Infinity };
  }
  const b = eyCov / eVar;
  const a = yMean - b * eMean;

  let sseSigned = 0;
  let sseMag = 0;
  for (let i = 0; i < m; i++) {
    const f = a + b * e[i];
    const rs = f - ySigned[i];
    sseSigned += rs * rs;
    if (isMagnitude) {
      const rm = Math.abs(f) - rawObs[i];
      sseMag += rm * rm;
    }
  }
  return { a, b, sse: isMagnitude ? sseMag : sseSigned, sseSigned };
}

function refineSplitBracket(sortedTIs, ySigned, rawObs, aLog, bLog, isMagnitude) {
  let lo = aLog;
  let hi = bLog;
  let c = hi - PHI * (hi - lo);
  let d = lo + PHI * (hi - lo);
  let fc = evalVarProT1(sortedTIs, ySigned, rawObs, Math.exp(c), isMagnitude);
  let fd = evalVarProT1(sortedTIs, ySigned, rawObs, Math.exp(d), isMagnitude);
  for (let it = 0; it < 35; it++) {
    if (fc.sseSigned < fd.sseSigned) {
      hi = d;
      d = c;
      fd = fc;
      c = hi - PHI * (hi - lo);
      fc = evalVarProT1(sortedTIs, ySigned, rawObs, Math.exp(c), isMagnitude);
    } else {
      lo = c;
      c = d;
      fc = fd;
      d = lo + PHI * (hi - lo);
      fd = evalVarProT1(sortedTIs, ySigned, rawObs, Math.exp(d), isMagnitude);
    }
    if (hi - lo < 1e-10) break;
  }
  const mid = 0.5 * (lo + hi);
  const t1 = Math.exp(mid);
  const fm = evalVarProT1(sortedTIs, ySigned, rawObs, t1, isMagnitude);
  return { t1, a: fm.a, b: fm.b, sse: fm.sse, sseSigned: fm.sseSigned };
}

/**
 * Fit one voxel's Inversion Recovery (`mode = 'ir'`) or Look-Locker MOLLI (`mode = 'molli'`) model.
 */
export function fitIrVoxel(
  signals,
  acq,
  { dataType = 'magnitude', mode = 'ir', t1MinMs = 50, t1MaxMs = 6000 } = {},
) {
  const { m, order, sortedTIs, splitBoundaries, searchMinMs, searchMaxMs, gridPoints, gridLogs, gridT1, gridE, gridEMean, gridEVar } = acq;
  const isMagnitude = dataType === 'magnitude';

  const obs = new Float64Array(m);
  let maxAbs = 0;
  for (let i = 0; i < m; i++) {
    const s = signals[order[i]];
    if (!Number.isFinite(s)) return { ok: false, reason: 'non_finite_signal' };
    if (isMagnitude && s < 0) return { ok: false, reason: 'negative_magnitude' };
    obs[i] = s;
    const absS = Math.abs(s);
    if (absS > maxAbs) maxAbs = absS;
  }
  if (!(maxAbs > 0)) return { ok: false, reason: 'zero_signal' };

  // Normalize signal by maxAbs so VarPro tolerances and R^2 are invariant to arbitrary signal scaling.
  const invScale = 1 / maxAbs;
  let meanObs = 0;
  for (let i = 0; i < m; i++) {
    obs[i] *= invScale;
    meanObs += obs[i];
  }
  meanObs /= m;

  let sst = 0;
  for (let i = 0; i < m; i++) {
    const d = obs[i] - meanObs;
    sst += d * d;
  }

  // Evaluate signed VarPro across all grid points for one polarity split ySigned and refine all local minima
  const gridSseBuf = new Float64Array(gridPoints);
  const refineSplit = (ySigned, splitIdx) => {
    let yMean = 0;
    for (let i = 0; i < m; i++) yMean += ySigned[i];
    yMean /= m;

    let bestGridIdx = 0;
    let bestGridSse = Infinity;
    for (let g = 0; g < gridPoints; g++) {
      const evar = gridEVar[g];
      if (!(evar > 1e-18)) {
        gridSseBuf[g] = Infinity;
        continue;
      }
      const em = gridEMean[g];
      const off = g * m;
      let cov = 0;
      for (let i = 0; i < m; i++) {
        cov += (gridE[off + i] - em) * (ySigned[i] - yMean);
      }
      const b = cov / evar;
      const a = yMean - b * em;
      let sse = 0;
      for (let i = 0; i < m; i++) {
        const r = a + b * gridE[off + i] - ySigned[i];
        sse += r * r;
      }
      gridSseBuf[g] = sse;
      if (sse < bestGridSse) {
        bestGridSse = sse;
        bestGridIdx = g;
      }
    }

    const localMin = [];
    for (let g = 0; g < gridPoints; g++) {
      const v = gridSseBuf[g];
      if (!Number.isFinite(v)) continue;
      const left = g === 0 ? Infinity : gridSseBuf[g - 1];
      const right = g === gridPoints - 1 ? Infinity : gridSseBuf[g + 1];
      if (v <= left && v <= right) localMin.push(g);
    }
    if (!localMin.includes(bestGridIdx)) localMin.unshift(bestGridIdx);

    let best = null;
    for (let k = 0; k < localMin.length; k++) {
      const g = localMin[k];
      const aLog = gridLogs[Math.max(0, g - 1)];
      const bLog = gridLogs[Math.min(gridPoints - 1, g + 1)];
      const cand = refineSplitBracket(sortedTIs, ySigned, obs, aLog, bLog, isMagnitude);
      if (!best || cand.sse < best.sse) best = { ...cand, splitIdx };
    }
    // Check explicit endpoints [searchMinMs, searchMaxMs]
    for (const tEnd of [searchMinMs, searchMaxMs]) {
      const ev = evalVarProT1(sortedTIs, ySigned, obs, tEnd, isMagnitude);
      if (!best || ev.sse < best.sse) {
        best = { t1: tEnd, a: ev.a, b: ev.b, sse: ev.sse, sseSigned: ev.sseSigned, splitIdx };
      }
    }
    return best;
  };

  let globalBest = null;
  const ySigned = new Float64Array(m);

  if (!isMagnitude) {
    ySigned.set(obs);
    globalBest = refineSplit(ySigned, -1);
  } else {
    // Exhaustively scan and refine all G distinct polarity splits.
    // Split k = m (-obs) is the exact (-a, -b) symmetry twin of k = 0 (+obs) under |a + b*exp(-TI/T1)|.
    const distinctSplits = splitBoundaries.length - 1;
    for (let s = 0; s < distinctSplits; s++) {
      const cut = splitBoundaries[s];
      for (let i = 0; i < m; i++) ySigned[i] = i < cut ? -obs[i] : obs[i];
      const cand = refineSplit(ySigned, cut);
      if (!globalBest || cand.sse < globalBest.sse) globalBest = cand;
    }
  }

  if (!globalBest || !Number.isFinite(globalBest.sse) || !Number.isFinite(globalBest.a) || !Number.isFinite(globalBest.b)) {
    return { ok: false, reason: 'fit_failed' };
  }

  // Orient magnitude fits using |a + b*e| == |(-a) + (-b)*e| so all-pre-null curves
  // (where k=0 fits a<0, b>0) map to the canonical (a>0, b<0) branch while true decays
  // (a>0, b>0 -> a<0, b<0) remain rejected as non_inverting.
  let { a, b, splitIdx } = globalBest;
  const { t1: tFit, sse: sseNorm } = globalBest;
  if (isMagnitude && b > 0) {
    a = -a;
    b = -b;
    if (splitIdx === 0) splitIdx = m;
  }

  // Strict classification of the unconstrained optimum (no suboptimal fallback!)
  const flippedPolarity = !isMagnitude && a < 0 && b > 0;
  if (!(a > 0) || !(b < 0)) {
    return { ok: false, reason: 'non_inverting', flippedPolarity };
  }

  const loSearchAccept = searchMinMs * (1 + BOUND_REL_TOL);
  const hiSearchAccept = searchMaxMs * (1 - BOUND_REL_TOL);
  if (tFit <= loSearchAccept || tFit >= hiSearchAccept) {
    return { ok: false, reason: mode === 'molli' ? 't1star_at_bound' : 't1_at_bound' };
  }

  const invRatio = -b / a; // B / A
  const r2 = sst > 1e-24 ? 1 - sseNorm / sst : 0;
  const aScaled = a * maxAbs;
  const bScaled = b * maxAbs;
  const sseScaled = sseNorm * maxAbs * maxAbs;

  if (mode === 'molli') {
    if (!(invRatio > 1.0)) {
      return { ok: false, reason: 'non_positive_molli_t1' };
    }
    const t1StarMs = tFit;
    const t1Ms = t1StarMs * (invRatio - 1.0);
    if (!Number.isFinite(t1Ms) || t1Ms < t1MinMs || t1Ms > t1MaxMs) {
      return { ok: false, reason: 'corrected_t1_out_of_range' };
    }
    return {
      ok: true,
      t1Ms,
      t1StarMs,
      r1S1: 1000 / t1Ms,
      amplitude: aScaled,
      bCoeff: bScaled,
      invRatio,
      lowInvFactorLt2: invRatio < 2.0,
      splitIdx,
      sse: sseScaled,
      r2,
    };
  }

  // Standard Inversion Recovery mode
  if (invRatio < IR_MIN_INV_RATIO || invRatio > IR_MAX_INV_RATIO) {
    return { ok: false, reason: 'implausible_inv_ratio' };
  }
  return {
    ok: true,
    t1Ms: tFit,
    t1StarMs: null,
    r1S1: 1000 / tFit,
    amplitude: aScaled,
    bCoeff: bScaled,
    invRatio,
    lowInvFactorLt2: false,
    splitIdx,
    sse: sseScaled,
    r2,
  };
}
