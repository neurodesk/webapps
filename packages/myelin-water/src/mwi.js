// Myelin Water Imaging (MWI) voxelwise and volume analysis engine ported from
// DECAES.jl v0.7.1 (Prasloski et al. 2012; Doucette et al. 2020).

import {
  buildEpgAngleTable,
  buildEpgBasisInto,
  buildExponentialBasis,
  computeGramMatrix,
  createEpgWorkspace,
  logspaceT2Grid,
} from "./epg.js";
import {
  computeDataResidualSq,
  LCURVE_SLOPE_MAX_DEFAULT,
  lsqnonnegChi2,
  lsqnonnegLcurve,
  NNLSGramWorkspace,
  nnlsSolve,
} from "./nnls.js";

const EPS = Number.EPSILON;
const SQRT2 = Math.SQRT2;
const BRENT_ALPHA = 2 - 0.5 * (1 + Math.sqrt(5)); // ~0.3819660112501051
const FLOAT32_MAX = 3.4028234663852886e38;
// Exact sqrt(2) * erfinv(2 * 0.1 - 1) = Phi^{-1}(0.1)
const NORMAL_QUANTILE_10PCT = -1.2815515655446004;

export const DEFAULT_MWI_PARAMS = Object.freeze({
  model: "epg", // "epg" | "exponential"
  flipAngleMode: "optimize", // "optimize" | "fixed" | "b1map" (EPG only)
  regularization: "chi2", // "chi2" | "lcurve" | "none"
  echoSpacingMs: 6.0,
  echoTimesMs: null, // optional custom echo times (exponential mode only)
  t1Ms: 1000.0,
  t2MinMs: 10.0,
  t2MaxMs: 2000.0,
  nT2: 40,
  spMinMs: 10.0,
  spMaxMs: 40.0,
  mpMinMs: 40.0,
  mpMaxMs: 200.0,
  sigmoidWidthMs: 0.0, // 0 disables sigmoid transition (hard window)
  chi2Factor: 1.02,
  lcurveMaxSlope: LCURVE_SLOPE_MAX_DEFAULT,
  fixedFlipAngleDeg: 180.0,
  minRefAngleDeg: 90.0,
  refConAngleDeg: 180.0,
  nRefAngles: 181,
  b1Units: "relative", // "relative" (0,2) | "degrees" (0,360) | "percent" (0,200)
  maskThresholdPct: 10.0, // % of first-echo maximum when no explicit mask is supplied
});

/**
 * High-precision complementary error function erfc(x) (Cody rational Chebyshev approximation,
 * relative accuracy < 1e-15 across all finite x).
 */
export function erfc(x) {
  if (Number.isNaN(x)) return Number.NaN;
  if (x === Number.POSITIVE_INFINITY) return 0;
  if (x === Number.NEGATIVE_INFINITY) return 2;

  const ax = Math.abs(x);

  // Exact Cody (1969) rational Chebyshev approximation for erfc(x) (IEEE-754 double precision)
  if (ax <= 0.46875) {
    const z = ax * ax;
    const num =
      (((0.185777706184603 * z + 3.16112374387057) * z + 113.86415415105) * z +
        377.485237685302) *
        z +
      3209.37758913847;
    const den =
      (((z + 23.6012909523441) * z + 244.024637934444) * z + 1282.61652607737) * z +
      2844.23683343917;
    const erfVal = (ax * num) / den;
    return x >= 0 ? 1 - erfVal : 1 + erfVal;
  }

  if (ax <= 4.0) {
    const num =
      (((((((2.15311535474404e-8 * ax + 0.56418849698867) * ax + 8.88314979438838) *
        ax +
        66.1191906371416) *
        ax +
        298.6351381974) *
        ax +
        881.952221241769) *
        ax +
        1712.04761263407) *
        ax +
        2051.07837782607) *
        ax +
      1230.339354798;
    const den =
      (((((((ax + 15.7449261107098) * ax + 117.693950891312) * ax +
        537.18110186201) *
        ax +
        1621.38957456669) *
        ax +
        3290.79923573346) *
        ax +
        4362.61909014325) *
        ax +
        3439.36767414372) *
        ax +
      1230.33935480375;
    const ex = Math.exp(-ax * ax);
    const val = (ex * num) / den;
    return x >= 0 ? val : 2 - val;
  }

  if (ax >= 27.3) {
    return x >= 0 ? 0 : 2;
  }

  const z = 1 / (ax * ax);
  const num =
    ((((0.0163153871373021 * z + 0.305326634961232) * z + 0.360344899949804) * z +
      0.125781726111229) *
      z +
      0.0160837851487423) *
      z +
    0.000658749161529838;
  const den =
    ((((z + 2.56852019228982) * z + 1.87295284992346) * z + 0.527905102951428) * z +
      0.0605183413124413) *
      z +
    0.00233520497626869;
  const val = (Math.exp(-ax * ax) / ax) * (1 / Math.sqrt(Math.PI) - (z * num) / den);
  return x >= 0 ? val : 2 - val;
}

/**
 * Standard normal complementary CDF P(Z > z) = 0.5 * erfc(z / sqrt(2)).
 */
export function normccdf(z) {
  return 0.5 * erfc(z / SQRT2);
}

/**
 * Compute DECAES sigmoid transition weights over the ENTIRE T2 grid (matching T2partSEcorr.jl).
 * Returns null when sigmoidWidthMs === 0. Weights <= Number.EPSILON are set to 0.
 */
export function sigmoidWeights(t2GridMs, spMaxMs, sigmoidWidthMs) {
  if (!sigmoidWidthMs || sigmoidWidthMs <= 0) {
    return null;
  }
  const sigma = Math.abs(sigmoidWidthMs / NORMAL_QUANTILE_10PCT);
  const weights = new Float64Array(t2GridMs.length);
  for (let i = 0; i < t2GridMs.length; i += 1) {
    const w = normccdf((t2GridMs[i] - spMaxMs) / sigma);
    weights[i] = w <= EPS ? 0 : w;
  }
  return weights;
}

/**
 * Parse and validate MWI parameters and echo timing contract.
 */
export function validateMyelinWaterParams(rawParams, nTE, { hasB1Map = false } = {}) {
  if (!Number.isInteger(nTE) || nTE < 4) {
    throw new Error(`Multi-echo series must have at least 4 echoes, got ${nTE}`);
  }
  const p = { ...DEFAULT_MWI_PARAMS, ...rawParams };

  if (p.model !== "epg" && p.model !== "exponential") {
    throw new Error(`Invalid model "${p.model}": expected "epg" or "exponential"`);
  }
  if (p.regularization !== "chi2" && p.regularization !== "lcurve" && p.regularization !== "none") {
    throw new Error(`Invalid regularization "${p.regularization}": expected "chi2", "lcurve", or "none"`);
  }
  if (p.model === "epg") {
    if (p.flipAngleMode !== "optimize" && p.flipAngleMode !== "fixed" && p.flipAngleMode !== "b1map") {
      throw new Error(`Invalid flipAngleMode "${p.flipAngleMode}"`);
    }
    if (p.flipAngleMode === "b1map" && !hasB1Map) {
      throw new Error("Flip-angle mode 'b1map' requires a B1+ map input");
    }
    if (!Number.isFinite(p.echoSpacingMs) || p.echoSpacingMs <= 0) {
      throw new Error(`EPG mode requires positive echoSpacingMs, got ${p.echoSpacingMs}`);
    }
    if (!Number.isFinite(p.t1Ms) || p.t1Ms <= 0) {
      throw new Error(`EPG mode requires positive t1Ms, got ${p.t1Ms}`);
    }
    if (!Number.isFinite(p.refConAngleDeg) || p.refConAngleDeg <= 0 || p.refConAngleDeg > 180) {
      throw new Error(`refConAngleDeg must be in (0, 180], got ${p.refConAngleDeg}`);
    }
    if (p.flipAngleMode === "optimize") {
      if (!Number.isFinite(p.minRefAngleDeg) || p.minRefAngleDeg <= 0 || p.minRefAngleDeg >= 180) {
        throw new Error(`minRefAngleDeg must be in (0, 180), got ${p.minRefAngleDeg}`);
      }
      if (!Number.isInteger(p.nRefAngles) || p.nRefAngles < 2) {
        throw new Error(`nRefAngles must be an integer >= 2, got ${p.nRefAngles}`);
      }
    }
    if (p.flipAngleMode === "fixed") {
      if (!Number.isFinite(p.fixedFlipAngleDeg) || p.fixedFlipAngleDeg <= 0 || p.fixedFlipAngleDeg >= 360) {
        throw new Error(`fixedFlipAngleDeg must be in (0, 360), got ${p.fixedFlipAngleDeg}`);
      }
    }
    if (p.flipAngleMode === "b1map") {
      if (p.b1Units !== "relative" && p.b1Units !== "degrees" && p.b1Units !== "percent") {
        throw new Error(`Invalid b1Units "${p.b1Units}": expected "relative", "degrees", or "percent"`);
      }
    }
  }

  // Build validated echoTimesMs vector
  let echoTimesMs;
  if (p.model === "exponential" && Array.isArray(p.echoTimesMs) && p.echoTimesMs.length > 0) {
    if (p.echoTimesMs.length !== nTE) {
      throw new Error(`echoTimesMs length (${p.echoTimesMs.length}) must match echo count (${nTE})`);
    }
    echoTimesMs = new Float64Array(nTE);
    for (let i = 0; i < nTE; i += 1) {
      const te = Number(p.echoTimesMs[i]);
      if (!Number.isFinite(te) || te <= 0) {
        throw new Error(`echoTimesMs[${i}] must be finite and positive, got ${p.echoTimesMs[i]}`);
      }
      if (i > 0 && te <= echoTimesMs[i - 1]) {
        throw new Error("echoTimesMs must be strictly increasing");
      }
      echoTimesMs[i] = te;
    }
  } else {
    if (!Number.isFinite(p.echoSpacingMs) || p.echoSpacingMs <= 0) {
      throw new Error(`echoSpacingMs must be finite and positive, got ${p.echoSpacingMs}`);
    }
    echoTimesMs = new Float64Array(nTE);
    for (let i = 0; i < nTE; i += 1) {
      echoTimesMs[i] = (i + 1) * p.echoSpacingMs;
    }
  }

  if (!Number.isFinite(p.t2MinMs) || !Number.isFinite(p.t2MaxMs) || p.t2MinMs <= 0 || p.t2MaxMs <= p.t2MinMs) {
    throw new Error(`Invalid T2 range [${p.t2MinMs}, ${p.t2MaxMs}] ms`);
  }
  if (!Number.isInteger(p.nT2) || p.nT2 < 10 || p.nT2 > 200) {
    throw new Error(`nT2 must be an integer in [10, 200], got ${p.nT2}`);
  }
  if (!Number.isFinite(p.spMinMs) || !Number.isFinite(p.spMaxMs) || p.spMinMs <= 0 || p.spMaxMs <= p.spMinMs) {
    throw new Error(`Invalid myelin window [${p.spMinMs}, ${p.spMaxMs}] ms`);
  }
  if (!Number.isFinite(p.mpMinMs) || !Number.isFinite(p.mpMaxMs) || p.mpMinMs <= 0 || p.mpMaxMs <= p.mpMinMs) {
    throw new Error(`Invalid IE window [${p.mpMinMs}, ${p.mpMaxMs}] ms`);
  }
  const checkGrid = logspaceT2Grid(p.t2MinMs, p.t2MaxMs, p.nT2);
  const spCheck = findInclusiveRange(checkGrid, p.spMinMs, p.spMaxMs);
  if (spCheck.start > spCheck.end) {
    throw new Error(
      `Myelin window [${p.spMinMs}, ${p.spMaxMs}] ms contains no points of the T2 grid [${p.t2MinMs}, ${p.t2MaxMs}] ms`,
    );
  }
  const mpCheck = findInclusiveRange(checkGrid, p.mpMinMs, p.mpMaxMs);
  if (mpCheck.start > mpCheck.end) {
    throw new Error(
      `IE water window [${p.mpMinMs}, ${p.mpMaxMs}] ms contains no points of the T2 grid [${p.t2MinMs}, ${p.t2MaxMs}] ms`,
    );
  }
  if (!Number.isFinite(p.sigmoidWidthMs) || p.sigmoidWidthMs < 0) {
    throw new Error(`sigmoidWidthMs must be >= 0, got ${p.sigmoidWidthMs}`);
  }
  if (p.regularization === "chi2") {
    if (!Number.isFinite(p.chi2Factor) || p.chi2Factor <= 1.0) {
      throw new Error(`chi2Factor must be strictly > 1.0, got ${p.chi2Factor}`);
    }
  }
  if (p.regularization === "lcurve") {
    if (!(p.lcurveMaxSlope > 0)) {
      throw new Error(`lcurveMaxSlope must be > 0, got ${p.lcurveMaxSlope}`);
    }
  }
  if (!Number.isFinite(p.maskThresholdPct) || p.maskThresholdPct < 0 || p.maskThresholdPct >= 100) {
    throw new Error(`maskThresholdPct must be in [0, 100), got ${p.maskThresholdPct}`);
  }

  return { ...p, echoTimesMs };
}

/**
 * Convert raw B1+ map value into refocusing flip angle alpha (degrees) without clamping at 180 deg.
 * Returns NaN if out of physical range or non-finite.
 */
export function b1ValueToAlphaDeg(rawVal, b1Units) {
  if (!Number.isFinite(rawVal)) {
    return Number.NaN;
  }
  let alphaDeg;
  if (b1Units === "relative") {
    if (rawVal <= 0 || rawVal >= 2) return Number.NaN;
    alphaDeg = 180 * rawVal;
  } else if (b1Units === "degrees") {
    if (rawVal <= 0 || rawVal >= 360) return Number.NaN;
    alphaDeg = rawVal;
  } else if (b1Units === "percent") {
    if (rawVal <= 0 || rawVal >= 200) return Number.NaN;
    alphaDeg = 1.8 * rawVal;
  } else {
    return Number.NaN;
  }
  return alphaDeg > 0 && alphaDeg < 360 ? alphaDeg : Number.NaN;
}

/**
 * Partition a non-negative T2 spectrum into small-pool (myelin) and medium-pool (IE)
 * fractions and geometric mean T2 values, matching DECAES.T2partSEcorr.
 */
export function partitionT2Spectrum(dist, t2GridMs, logT2Grid, spRange, mpRange, sigWeights) {
  let sumAll = 0;
  let dotAll = 0;
  for (let j = 0; j < dist.length; j += 1) {
    const dj = dist[j];
    sumAll += dj;
    dotAll += dj * logT2Grid[j];
  }

  let sumSp = 0;
  let dotSp = 0;
  for (let j = spRange.start; j <= spRange.end; j += 1) {
    const dj = dist[j];
    sumSp += dj;
    dotSp += dj * logT2Grid[j];
  }

  let sumMp = 0;
  let dotMp = 0;
  for (let j = mpRange.start; j <= mpRange.end; j += 1) {
    const dj = dist[j];
    sumMp += dj;
    dotMp += dj * logT2Grid[j];
  }

  let sfr = Number.NaN;
  let mfr = Number.NaN;
  let ggm = Number.NaN;
  if (sumAll > 0) {
    if (sigWeights) {
      let weighted = 0;
      for (let j = 0; j < dist.length; j += 1) {
        weighted += dist[j] * sigWeights[j];
      }
      sfr = weighted / sumAll;
    } else {
      sfr = sumSp / sumAll;
    }
    mfr = sumMp / sumAll;
    ggm = Math.exp(dotAll / sumAll);
  }

  const sgm = sumSp > 0 ? Math.exp(dotSp / sumSp) : Number.NaN;
  const mgm = sumMp > 0 ? Math.exp(dotMp / sumMp) : Number.NaN;

  return {
    sumAll,
    sfr,
    mfr,
    sgm,
    mgm,
    ggm,
  };
}

function findInclusiveRange(grid, minVal, maxVal) {
  let start = -1;
  let end = -1;
  for (let i = 0; i < grid.length; i += 1) {
    if (grid[i] >= minVal && grid[i] <= maxVal) {
      if (start < 0) start = i;
      end = i;
    }
  }
  return start >= 0 ? { start, end } : { start: 1, end: 0 };
}

/**
 * Evaluate unregularized NNLS loss at precomputed angle index `k` using fast Gram solver
 * with automatic Householder QR fallback.
 */
function evalGridAngleLoss(table, k, bNorm, gram, scratchX) {
  const A = table.bases[k];
  const G = table.grams[k];
  gram.load(A, bNorm, G);
  gram.refreshGram(A);
  const resSq = gram.solve(A, bNorm, 0);
  if (Number.isFinite(resSq)) {
    return {
      resSq,
      activeIndices: gram.P.slice(0, gram.np),
      nPassive: gram.np,
      usedQr: false,
    };
  }
  const qr = nnlsSolve(A, table.etl, table.nT2, bNorm, 0);
  gram.setActive(A, qr.activeIndices, qr.nPassive);
  scratchX.set(qr.x);
  return {
    resSq: qr.resNormSq,
    activeIndices: qr.activeIndices,
    nPassive: qr.nPassive,
    usedQr: true,
    qrResult: qr,
  };
}

/**
 * Find optimal refocusing flip angle alpha in [minRefAngleDeg, 180] using the precomputed
 * angle table (coarse 15-node sweep covering both endpoints -> local-minima discrete golden
 * search -> single 3-point parabolic off-grid polish with exact EPG). Ties break toward larger alpha.
 */
function optimizeFlipAngle(bNorm, table, params, t2GridMs, gram, epgWork, scratchBasis, scratchX) {
  const { count, anglesDeg, etl, nT2 } = table;

  // Coarse grid indices: up to 15 evenly spaced indices (matching DECAES nRefAnglesMin = 15),
  // guaranteed to include both endpoints 0 (minRefAngleDeg) and count - 1 (180 deg).
  const nCoarse = Math.min(15, count);
  const coarseIdx = new Int32Array(nCoarse);
  for (let i = 0; i < nCoarse; i += 1) {
    coarseIdx[i] = i === nCoarse - 1 ? count - 1 : Math.round((i * (count - 1)) / (nCoarse - 1));
  }

  // Per-voxel memoized grid evaluations
  const gridLoss = new Float64Array(count).fill(Number.NaN);
  const evalAtIdx = (idx) => {
    const cached = gridLoss[idx];
    if (!Number.isNaN(cached)) {
      return cached;
    }
    const res = evalGridAngleLoss(table, idx, bNorm, gram, scratchX);
    gridLoss[idx] = res.resSq;
    return res.resSq;
  };

  // Cold-start active set for this voxel (avoid cross-voxel coupling across ties)
  gram.np = 0;
  gram.inP.fill(0);

  // Evaluate coarse nodes
  const coarseLosses = new Float64Array(nCoarse);
  let minCoarseLoss = Number.POSITIVE_INFINITY;
  for (let i = 0; i < nCoarse; i += 1) {
    const loss = evalAtIdx(coarseIdx[i]);
    coarseLosses[i] = loss;
    if (loss < minCoarseLoss) {
      minCoarseLoss = loss;
    }
  }

  // Identify every local minimum on the coarse grid (including endpoints) within 15% of best loss
  const candidateBasins = [];
  const lossCutoff = minCoarseLoss * 1.15 + 1e-12;
  for (let i = 0; i < nCoarse; i += 1) {
    const li = coarseLosses[i];
    const leftOk = i === 0 || li <= coarseLosses[i - 1];
    const rightOk = i === nCoarse - 1 || li <= coarseLosses[i + 1];
    if (leftOk && rightOk && li <= lossCutoff) {
      const lo = i > 0 ? coarseIdx[i - 1] : 0;
      const hi = i < nCoarse - 1 ? coarseIdx[i + 1] : count - 1;
      candidateBasins.push([lo, hi]);
    }
  }
  if (candidateBasins.length === 0) {
    candidateBasins.push([0, count - 1]);
  }

  // Discrete golden-section / exhaustive refinement over each candidate basin on the fine table
  let bestIdx = coarseIdx[nCoarse - 1];
  let bestLoss = coarseLosses[nCoarse - 1];
  for (let i = 0; i < nCoarse; i += 1) {
    const li = coarseLosses[i];
    const idx = coarseIdx[i];
    if (li < bestLoss || (li === bestLoss && idx > bestIdx)) {
      bestLoss = li;
      bestIdx = idx;
    }
  }

  for (let b = 0; b < candidateBasins.length; b += 1) {
    let lo = candidateBasins[b][0];
    let hi = candidateBasins[b][1];
    while (hi - lo > 4) {
      const m1 = lo + Math.floor((hi - lo) * BRENT_ALPHA);
      const m2 = hi - Math.floor((hi - lo) * BRENT_ALPHA);
      const f1 = evalAtIdx(m1);
      const f2 = evalAtIdx(m2);
      if (f1 < f2) {
        hi = m2;
      } else {
        lo = m1;
      }
    }
    for (let k = lo; k <= hi; k += 1) {
      const fk = evalAtIdx(k);
      if (fk < bestLoss || (fk === bestLoss && k > bestIdx)) {
        bestLoss = fk;
        bestIdx = k;
      }
    }
  }

  // Continuous off-grid parabolic polish within the winning cell [bestIdx-1, bestIdx+1].
  // Fits one 3-point quadratic through the winning fine-grid triple and verifies against true EPG
  // (a faster alternative to DECAES's 500-node cubic-Hermite/Newton polish, median diff ~0.003 deg).
  let bestAlphaDeg = anglesDeg[bestIdx];
  let bestOnGrid = true;
  let bestBasis = table.bases[bestIdx];
  let bestGfull = table.grams[bestIdx];

  if (bestIdx > 0 && bestIdx < count - 1) {
    const aL = anglesDeg[bestIdx - 1];
    const aM = anglesDeg[bestIdx];
    const aR = anglesDeg[bestIdx + 1];
    const fL = evalAtIdx(bestIdx - 1);
    const fM = bestLoss;
    const fR = evalAtIdx(bestIdx + 1);
    const denom = fL - 2 * fM + fR;
    if (denom > 0 && Number.isFinite(denom)) {
      const h = aM - aL;
      const offset = (0.5 * h * (fL - fR)) / denom;
      const alphaCand = aM + offset;
      if (alphaCand > aL + 1e-4 && alphaCand < aR - 1e-4 && Math.abs(offset) > 1e-3) {
        buildEpgBasisInto(
          scratchBasis,
          etl,
          alphaCand,
          params.echoSpacingMs,
          t2GridMs,
          params.t1Ms,
          params.refConAngleDeg,
          epgWork,
        );
        gram.load(scratchBasis, bNorm, null);
        gram.refreshGram(scratchBasis);
        let candLoss = gram.solve(scratchBasis, bNorm, 0);
        if (!Number.isFinite(candLoss)) {
          candLoss = nnlsSolve(scratchBasis, etl, nT2, bNorm, 0).resNormSq;
        }
        if (candLoss < bestLoss || (candLoss === bestLoss && alphaCand > bestAlphaDeg)) {
          bestAlphaDeg = alphaCand;
          bestLoss = candLoss;
          bestOnGrid = false;
          bestBasis = scratchBasis;
          bestGfull = null;
        }
      }
    }
  } else if (count >= 3) {
    // Endpoint cell polish: check 3-point parabolic interior minimum if curvature is convex
    const isLeft = bestIdx === 0;
    const i0 = isLeft ? 0 : count - 3;
    const a0 = anglesDeg[i0];
    const a1 = anglesDeg[i0 + 1];
    const a2 = anglesDeg[i0 + 2];
    const f0 = evalAtIdx(i0);
    const f1 = evalAtIdx(i0 + 1);
    const f2 = evalAtIdx(i0 + 2);
    const denom = f0 - 2 * f1 + f2;
    if (denom > 0 && Number.isFinite(denom)) {
      const h = a1 - a0;
      const alphaCand = a1 + (0.5 * h * (f0 - f2)) / denom;
      const loEnd = isLeft ? a0 : a1;
      const hiEnd = isLeft ? a1 : a2;
      if (alphaCand > loEnd + 1e-4 && alphaCand < hiEnd - 1e-4) {
        buildEpgBasisInto(
          scratchBasis,
          etl,
          alphaCand,
          params.echoSpacingMs,
          t2GridMs,
          params.t1Ms,
          params.refConAngleDeg,
          epgWork,
        );
        gram.load(scratchBasis, bNorm, null);
        gram.refreshGram(scratchBasis);
        let candLoss = gram.solve(scratchBasis, bNorm, 0);
        if (!Number.isFinite(candLoss)) {
          candLoss = nnlsSolve(scratchBasis, etl, nT2, bNorm, 0).resNormSq;
        }
        if (candLoss < bestLoss || (candLoss === bestLoss && alphaCand > bestAlphaDeg)) {
          bestAlphaDeg = alphaCand;
          bestLoss = candLoss;
          bestOnGrid = false;
          bestBasis = scratchBasis;
          bestGfull = null;
        }
      }
    }
  }

  // Exact QR unregularized solve at winning alpha (warm-started from Gram active set)
  const unreg = nnlsSolve(bestBasis, etl, nT2, bNorm, 0, {
    seedActive: gram.P,
    seedCount: gram.np,
  });
  return {
    alphaDeg: bestAlphaDeg,
    basis: bestBasis,
    Gfull: bestOnGrid ? bestGfull : null,
    unreg,
  };
}

/**
 * Fit a single multi-echo voxel signal vector (length nTE).
 * Can be called standalone in tests or via runMyelinWaterAnalysis with shared precomputed workspaces.
 */
export function fitVoxelMwi(signal, rawParams, shared = null) {
  const nTE = signal.length;
  const params = shared ? shared.params : validateMyelinWaterParams(rawParams, nTE, {
    hasB1Map: rawParams?.b1Value !== undefined && rawParams?.b1Value !== null,
  });

  // Check finiteness and positive signal maximum
  let maxSignal = 0;
  for (let i = 0; i < nTE; i += 1) {
    const v = signal[i];
    if (!Number.isFinite(v)) {
      return { valid: false, reason: "non_finite_signal" };
    }
    if (v > maxSignal) {
      maxSignal = v;
    }
  }
  if (!(maxSignal > 0)) {
    return { valid: false, reason: "non_positive_signal" };
  }

  const t2GridMs = shared ? shared.t2GridMs : logspaceT2Grid(params.t2MinMs, params.t2MaxMs, params.nT2);
  const logT2Grid = shared ? shared.logT2Grid : Float64Array.from(t2GridMs, (v) => Math.log(v));
  const spRange = shared ? shared.spRange : findInclusiveRange(t2GridMs, params.spMinMs, params.spMaxMs);
  const mpRange = shared ? shared.mpRange : findInclusiveRange(t2GridMs, params.mpMinMs, params.mpMaxMs);
  const sigWeights = shared
    ? shared.sigWeights
    : sigmoidWeights(t2GridMs, params.spMaxMs, params.sigmoidWidthMs);

  const nT2 = t2GridMs.length;
  const bNorm = shared ? shared.bNorm : new Float64Array(nTE);
  for (let i = 0; i < nTE; i += 1) {
    bNorm[i] = signal[i] / maxSignal;
  }

  const gram = shared ? shared.gram : new NNLSGramWorkspace(nTE, nT2);
  const epgWork = shared ? shared.epgWork : createEpgWorkspace(nTE);
  const scratchBasis = shared ? shared.scratchBasis : new Float64Array(nTE * nT2);
  const scratchX = shared ? shared.scratchX : new Float64Array(nT2);

  let basis;
  let Gfull = null;
  let alphaDeg = Number.NaN;
  let unreg = null;

  if (params.model === "exponential") {
    basis = shared ? shared.fixedBasis : buildExponentialBasis(params.echoTimesMs, t2GridMs);
    Gfull = shared ? shared.fixedGram : computeGramMatrix(basis, nTE, nT2);
  } else if (params.flipAngleMode === "fixed") {
    alphaDeg = params.fixedFlipAngleDeg;
    basis =
      shared && shared.fixedBasis
        ? shared.fixedBasis
        : buildEpgBasisInto(
            scratchBasis,
            nTE,
            alphaDeg,
            params.echoSpacingMs,
            t2GridMs,
            params.t1Ms,
            params.refConAngleDeg,
            epgWork,
          );
    Gfull = shared ? shared.fixedGram : computeGramMatrix(basis, nTE, nT2);
  } else if (params.flipAngleMode === "b1map") {
    const rawB1 = shared ? shared.b1Value : rawParams?.b1Value;
    alphaDeg = b1ValueToAlphaDeg(rawB1, params.b1Units);
    if (!Number.isFinite(alphaDeg)) {
      return { valid: false, reason: "out_of_range_b1" };
    }
    basis = buildEpgBasisInto(
      scratchBasis,
      nTE,
      alphaDeg,
      params.echoSpacingMs,
      t2GridMs,
      params.t1Ms,
      params.refConAngleDeg,
      epgWork,
    );
    Gfull = null;
  } else {
    const table =
      shared && shared.angleTable
        ? shared.angleTable
        : buildEpgAngleTable({
            etl: nTE,
            echoSpacingMs: params.echoSpacingMs,
            t2GridMs,
            t1Ms: params.t1Ms,
            refConAngleDeg: params.refConAngleDeg,
            minRefAngleDeg: params.minRefAngleDeg,
            maxRefAngleDeg: 180,
            nRefAngles: params.nRefAngles,
          });
    const opt = optimizeFlipAngle(bNorm, table, params, t2GridMs, gram, epgWork, scratchBasis, scratchX);
    alphaDeg = opt.alphaDeg;
    basis = opt.basis;
    Gfull = opt.Gfull;
    unreg = opt.unreg;
  }

  if (!unreg) {
    unreg = nnlsSolve(basis, nTE, nT2, bNorm, 0);
  }

  let regResult;
  if (params.regularization === "none") {
    regResult = {
      x: unreg.x,
      mu: 0,
      chi2: 1,
      resNormSq: unreg.resNormSq,
      unbracketed: false,
      converged: unreg.converged !== false,
    };
  } else if (params.regularization === "chi2") {
    regResult = lsqnonnegChi2(basis, nTE, nT2, bNorm, params.chi2Factor, {
      gram,
      Gfull,
      seedUnreg: unreg,
    });
  } else {
    regResult = lsqnonnegLcurve(basis, nTE, nT2, bNorm, {
      maxSlope: params.lcurveMaxSlope,
      gram,
      Gfull,
      seedUnreg: unreg,
    });
  }
  if (regResult.converged === false) {
    return { valid: false, reason: "nnls_non_converged" };
  }

  // Rescale spectrum to original signal scale (matching DECAES save_results!)
  const dist = new Float64Array(nT2);
  let sumDist = 0;
  for (let j = 0; j < nT2; j += 1) {
    const v = regResult.x[j] * maxSignal;
    if (!Number.isFinite(v) || Math.abs(v) > FLOAT32_MAX) {
      return { valid: false, reason: "non_finite_spectrum" };
    }
    dist[j] = v;
    sumDist += v;
  }
  if (!(sumDist > 0) || !Number.isFinite(sumDist)) {
    return { valid: false, reason: "empty_spectrum" };
  }

  // Compute fitted curve, residuals, sample SD (nTE - 1), SNR, and FNR
  const fitted = new Float64Array(nTE);
  const residuals = new Float64Array(nTE);
  let resMean = 0;
  let resSumSq = 0;
  for (let i = 0; i < nTE; i += 1) {
    let pred = 0;
    for (let j = 0; j < nT2; j += 1) {
      const dj = dist[j];
      if (dj !== 0) {
        pred += basis[j * nTE + i] * dj;
      }
    }
    fitted[i] = pred;
    const r = pred - signal[i];
    residuals[i] = r;
    resMean += r;
    resSumSq += r * r;
  }
  resMean /= nTE;
  let varSum = 0;
  for (let i = 0; i < nTE; i += 1) {
    const d = residuals[i] - resMean;
    varSum += d * d;
  }
  const sigmaRes = Math.sqrt(varSum / (nTE - 1));
  const rmsRes = Math.sqrt(resSumSq / (nTE - 1));
  // Note: exact fit yields sigmaRes === 0 -> snr === Infinity, fnr === Infinity.
  // Per Astra B2, exact fits are VALID and MUST NOT invalidate valid_mask!
  const snr = sigmaRes > 0 ? maxSignal / sigmaRes : Number.POSITIVE_INFINITY;
  const fnr = rmsRes > 0 ? sumDist / rmsRes : Number.POSITIVE_INFINITY;

  const parts = partitionT2Spectrum(dist, t2GridMs, logT2Grid, spRange, mpRange, sigWeights);
  if (!Number.isFinite(parts.sfr) || !Number.isFinite(parts.mfr)) {
    return { valid: false, reason: "non_finite_partition" };
  }

  return {
    valid: true,
    mwfPct: parts.sfr * 100,
    ieFractionPct: parts.mfr * 100,
    mwGmT2Ms: parts.sgm, // NaN when small pool is empty
    ieGmT2Ms: parts.mgm, // NaN when medium pool is empty
    overallGmT2Ms: parts.ggm,
    alphaDeg,
    snr,
    fnr,
    mu: regResult.mu,
    chi2: regResult.chi2,
    unbracketedChi2: Boolean(regResult.unbracketed),
    resNorm: Math.sqrt(resSumSq),
    dist,
    fitted,
    maxSignal,
    sumDist,
    dataResNormSq: computeDataResidualSq(basis, nTE, nT2, signal, dist),
  };
}

function summarizeValues(values) {
  if (values.length === 0) {
    return { count: 0, median: Number.NaN, q25: Number.NaN, q75: Number.NaN, mean: Number.NaN };
  }
  const sorted = Float64Array.from(values).sort();
  const n = sorted.length;
  const quantile = (q) => {
    const pos = q * (n - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? sorted[lo] : sorted[lo] + (pos - lo) * (sorted[hi] - sorted[lo]);
  };
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    sum += sorted[i];
  }
  return {
    count: n,
    median: quantile(0.5),
    q25: quantile(0.25),
    q75: quantile(0.75),
    mean: sum / n,
  };
}

/**
 * Run full 4D volume Myelin Water Imaging analysis.
 *
 * @param {{
 *   volumes: ArrayLike<ArrayLike<number>>, // nTE flat 3D arrays of length nVoxels
 *   nVoxels: number,
 *   mask?: ArrayLike<number> | null,       // optional binary mask (length nVoxels)
 *   b1Map?: ArrayLike<number> | null,      // optional B1+ map (required in epg+b1map mode)
 *   params?: Partial<typeof DEFAULT_MWI_PARAMS>,
 *   onProgress?: (fraction: number, detail?: string) => void,
 *   isCancelled?: () => boolean,
 * }} input
 */
export function runMyelinWaterAnalysis({
  volumes,
  nVoxels,
  mask = null,
  b1Map = null,
  params: rawParams = {},
  onProgress = null,
  isCancelled = null,
}) {
  if (!volumes || volumes.length < 4) {
    throw new Error(`Expected at least 4 echo volumes, got ${volumes ? volumes.length : 0}`);
  }
  const nTE = volumes.length;
  for (let t = 0; t < nTE; t += 1) {
    if (!volumes[t] || volumes[t].length !== nVoxels) {
      throw new Error(`Echo volume ${t} length mismatch: expected ${nVoxels}`);
    }
  }
  if (mask && mask.length !== nVoxels) {
    throw new Error(`Mask length (${mask.length}) does not match volume size (${nVoxels})`);
  }
  if (b1Map && b1Map.length !== nVoxels) {
    throw new Error(`B1+ map length (${b1Map.length}) does not match volume size (${nVoxels})`);
  }

  const params = validateMyelinWaterParams(rawParams, nTE, { hasB1Map: Boolean(b1Map) });

  // Determine voxel eligibility mask
  let firstEchoMax = 0;
  const firstEcho = volumes[0];
  for (let i = 0; i < nVoxels; i += 1) {
    const v = firstEcho[i];
    if (Number.isFinite(v) && v > firstEchoMax) {
      firstEchoMax = v;
    }
  }
  const signalThreshold = mask ? 0 : (params.maskThresholdPct / 100) * firstEchoMax;

  const eligibleIndices = [];
  for (let i = 0; i < nVoxels; i += 1) {
    if (mask) {
      if (!(mask[i] > 0)) continue;
      if (!(Number.isFinite(firstEcho[i]) && firstEcho[i] > 0)) continue;
    } else {
      if (!(Number.isFinite(firstEcho[i]) && firstEcho[i] > signalThreshold)) continue;
    }
    eligibleIndices.push(i);
  }

  const t2GridMs = logspaceT2Grid(params.t2MinMs, params.t2MaxMs, params.nT2);
  const logT2Grid = Float64Array.from(t2GridMs, (v) => Math.log(v));
  const spRange = findInclusiveRange(t2GridMs, params.spMinMs, params.spMaxMs);
  const mpRange = findInclusiveRange(t2GridMs, params.mpMinMs, params.mpMaxMs);
  const sigWeights = sigmoidWeights(t2GridMs, params.spMaxMs, params.sigmoidWidthMs);
  const nT2 = t2GridMs.length;

  // Precompute shared basis / angle table once per run
  let fixedBasis = null;
  let fixedGram = null;
  let angleTable = null;
  if (params.model === "exponential") {
    fixedBasis = buildExponentialBasis(params.echoTimesMs, t2GridMs);
    fixedGram = computeGramMatrix(fixedBasis, nTE, nT2);
  } else if (params.flipAngleMode === "fixed") {
    fixedBasis = new Float64Array(nTE * nT2);
    buildEpgBasisInto(
      fixedBasis,
      nTE,
      params.fixedFlipAngleDeg,
      params.echoSpacingMs,
      t2GridMs,
      params.t1Ms,
      params.refConAngleDeg,
    );
    fixedGram = computeGramMatrix(fixedBasis, nTE, nT2);
  } else if (params.flipAngleMode === "optimize") {
    angleTable = buildEpgAngleTable({
      etl: nTE,
      echoSpacingMs: params.echoSpacingMs,
      t2GridMs,
      t1Ms: params.t1Ms,
      refConAngleDeg: params.refConAngleDeg,
      minRefAngleDeg: params.minRefAngleDeg,
      maxRefAngleDeg: 180,
      nRefAngles: params.nRefAngles,
    });
  }

  // Output arrays
  const mwfPctMap = new Float32Array(nVoxels);
  const ieFractionPctMap = new Float32Array(nVoxels);
  const mwGmT2MsMap = new Float32Array(nVoxels);
  const ieGmT2MsMap = new Float32Array(nVoxels);
  const alphaDegMap = params.model === "epg" ? new Float32Array(nVoxels) : null;
  const snrMap = new Float32Array(nVoxels);
  const fnrMap = new Float32Array(nVoxels);
  const chi2Map = new Float32Array(nVoxels);
  const muMap = new Float32Array(nVoxels);
  const validMask = new Uint8Array(nVoxels);
  const mwPoolMask = new Uint8Array(nVoxels);
  const iePoolMask = new Uint8Array(nVoxels);
  const finiteSnrMask = new Uint8Array(nVoxels);
  const finiteFnrMask = new Uint8Array(nVoxels);

  const shared = {
    params,
    t2GridMs,
    logT2Grid,
    spRange,
    mpRange,
    sigWeights,
    fixedBasis,
    fixedGram,
    angleTable,
    bNorm: new Float64Array(nTE),
    gram: new NNLSGramWorkspace(nTE, nT2),
    epgWork: createEpgWorkspace(nTE),
    scratchBasis: new Float64Array(nTE * nT2),
    scratchX: new Float64Array(nT2),
    b1Value: Number.NaN,
  };

  const signal = new Float64Array(nTE);
  const meanSpectrum = new Float64Array(nT2);

  const mwfVals = [];
  const ieFracVals = [];
  const mwGmT2Vals = [];
  const ieGmT2Vals = [];
  const alphaVals = [];
  const snrVals = [];
  const fnrVals = [];
  const chi2Vals = [];

  let validVoxels = 0;
  let exactFitCount = 0;
  let atMinRefAngleCount = 0;
  let at180Count = 0;
  let outOfRangeB1Count = 0;
  let nonConvergedCount = 0;
  let unbracketedChi2Count = 0;
  let lcurveZeroMuCount = 0;

  // Track representative voxel near median signal for decay-curve QC display
  let repVoxelIndex = -1;
  let repObserved = null;
  let repFitted = null;
  let repAlphaDeg = Number.NaN;
  let repMwfPct = Number.NaN;
  let bestRepScore = -1;

  const totalEligible = eligibleIndices.length;
  const progressStep = Math.max(1, Math.floor(totalEligible / 40));

  for (let k = 0; k < totalEligible; k += 1) {
    if (isCancelled && k % 64 === 0 && isCancelled()) {
      const err = new Error("Myelin water analysis cancelled");
      err.name = "AbortError";
      throw err;
    }

    const idx = eligibleIndices[k];
    for (let t = 0; t < nTE; t += 1) {
      signal[t] = volumes[t][idx];
    }
    if (b1Map) {
      shared.b1Value = b1Map[idx];
    }

    const fit = fitVoxelMwi(signal, params, shared);
    if (!fit.valid) {
      if (fit.reason === "out_of_range_b1") {
        outOfRangeB1Count += 1;
      } else if (fit.reason === "nnls_non_converged") {
        nonConvergedCount += 1;
      }
      continue;
    }

    validVoxels += 1;
    validMask[idx] = 1;
    mwfPctMap[idx] = fit.mwfPct;
    ieFractionPctMap[idx] = fit.ieFractionPct;
    chi2Map[idx] = Number.isFinite(fit.chi2) && fit.chi2 <= FLOAT32_MAX ? fit.chi2 : 0;
    muMap[idx] = Number.isFinite(fit.mu) && fit.mu <= FLOAT32_MAX ? fit.mu : 0;

    mwfVals.push(fit.mwfPct);
    ieFracVals.push(fit.ieFractionPct);
    if (Number.isFinite(fit.chi2)) {
      chi2Vals.push(fit.chi2);
    }

    if (Number.isFinite(fit.mwGmT2Ms)) {
      mwGmT2MsMap[idx] = fit.mwGmT2Ms;
      mwPoolMask[idx] = 1;
      mwGmT2Vals.push(fit.mwGmT2Ms);
    }
    if (Number.isFinite(fit.ieGmT2Ms)) {
      ieGmT2MsMap[idx] = fit.ieGmT2Ms;
      iePoolMask[idx] = 1;
      ieGmT2Vals.push(fit.ieGmT2Ms);
    }
    if (alphaDegMap && Number.isFinite(fit.alphaDeg)) {
      alphaDegMap[idx] = fit.alphaDeg;
      alphaVals.push(fit.alphaDeg);
      if (params.flipAngleMode === "optimize") {
        if (Math.abs(fit.alphaDeg - params.minRefAngleDeg) <= 1e-6) {
          atMinRefAngleCount += 1;
        }
        if (Math.abs(fit.alphaDeg - 180) <= 1e-6) {
          at180Count += 1;
        }
      }
    }
    if (Number.isFinite(fit.snr) && fit.snr <= FLOAT32_MAX) {
      snrMap[idx] = fit.snr;
      finiteSnrMask[idx] = 1;
      snrVals.push(fit.snr);
    } else if (!Number.isFinite(fit.snr)) {
      exactFitCount += 1;
    }
    if (Number.isFinite(fit.fnr) && fit.fnr <= FLOAT32_MAX) {
      fnrMap[idx] = fit.fnr;
      finiteFnrMask[idx] = 1;
      fnrVals.push(fit.fnr);
    }

    if (fit.unbracketedChi2) {
      unbracketedChi2Count += 1;
    }
    if (params.regularization === "lcurve" && fit.mu === 0) {
      lcurveZeroMuCount += 1;
    }

    // Accumulate area-normalized T2 distribution across valid voxels
    const invSum = 1 / fit.sumDist;
    for (let j = 0; j < nT2; j += 1) {
      meanSpectrum[j] += fit.dist[j] * invSum;
    }

    // Pick a representative high-SNR voxel with both myelin and IE water present for QC curve
    const repScore =
      (Number.isFinite(fit.mwGmT2Ms) && Number.isFinite(fit.ieGmT2Ms) ? 1000 : 0) +
      (Number.isFinite(fit.snr) ? Math.min(fit.snr, 500) : 500) +
      Math.min(fit.mwfPct, 25);
    if (repScore > bestRepScore) {
      bestRepScore = repScore;
      repVoxelIndex = idx;
      repObserved = Float64Array.from(signal);
      repFitted = Float64Array.from(fit.fitted);
      repAlphaDeg = fit.alphaDeg;
      repMwfPct = fit.mwfPct;
    }

    if (onProgress && (k + 1) % progressStep === 0) {
      onProgress((k + 1) / totalEligible);
    }
  }

  if (validVoxels > 0) {
    for (let j = 0; j < nT2; j += 1) {
      meanSpectrum[j] /= validVoxels;
    }
  }

  if (onProgress) {
    onProgress(1);
  }

  return {
    params,
    t2GridMs,
    meanSpectrum,
    maps: {
      mwf_pct: mwfPctMap,
      ie_fraction_pct: ieFractionPctMap,
      mw_gmt2_ms: mwGmT2MsMap,
      ie_gmt2_ms: ieGmT2MsMap,
      ...(alphaDegMap ? { alpha_deg: alphaDegMap } : {}),
      snr: snrMap,
      fnr: fnrMap,
      chi2_ratio: chi2Map,
      mu: muMap,
      valid_mask: validMask,
    },
    masks: {
      valid: validMask,
      mwPool: mwPoolMask,
      iePool: iePoolMask,
      finiteSnr: finiteSnrMask,
      finiteFnr: finiteFnrMask,
    },
    counts: {
      totalVoxels: nVoxels,
      eligibleVoxels: totalEligible,
      validVoxels,
      mwPoolPresentCount: mwGmT2Vals.length,
      iePoolPresentCount: ieGmT2Vals.length,
      finiteSnrCount: snrVals.length,
      finiteFnrCount: fnrVals.length,
      exactFitCount,
      atMinRefAngleCount,
      at180Count,
      outOfRangeB1Count,
      nonConvergedCount,
      unbracketedChi2Count,
      lcurveZeroMuCount,
    },
    signalThreshold,
    firstEchoMax,
    summary: {
      mwf_pct: summarizeValues(mwfVals),
      ie_fraction_pct: summarizeValues(ieFracVals),
      mw_gmt2_ms: summarizeValues(mwGmT2Vals),
      ie_gmt2_ms: summarizeValues(ieGmT2Vals),
      ...(alphaDegMap ? { alpha_deg: summarizeValues(alphaVals) } : {}),
      snr: summarizeValues(snrVals),
      fnr: summarizeValues(fnrVals),
      chi2_ratio: summarizeValues(chi2Vals),
    },
    sampleDecay:
      repVoxelIndex >= 0
        ? {
            voxelIndex: repVoxelIndex,
            echoTimesMs: params.echoTimesMs,
            observed: repObserved,
            fitted: repFitted,
            alphaDeg: repAlphaDeg,
            mwfPct: repMwfPct,
          }
        : null,
  };
}
