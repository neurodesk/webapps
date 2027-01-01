// Iterative sLFO probe regressor refinement, global lag histogram & offset centering,
// and voxel-aligned PCA / weighted-average / unweighted-average refinement matching
// rapidtide.workflows.refineRegressor and rapidtide.refineRegressorFuncs.
// Pure ESM, zero DOM dependencies.

import { detrend, stdNormalize } from "./filter.js";
import { doResample, timeShift } from "./resample.js";

/**
 * Compute histogram of fitted lag times and extract peak lag (matching rapidtide.stats.gethistprops).
 * When `pickleft` is true, selects the leftmost histogram peak >= `peakthresh * maxCount`.
 */
export function computeLagHistogram(
  lags,
  nBins = 101,
  { minVal = null, maxVal = null, pickLeft = true, peakThresh = 0.33 } = {},
) {
  const valid = [];
  for (let i = 0; i < lags.length; i += 1) {
    if (Number.isFinite(lags[i])) valid.push(lags[i]);
  }
  if (valid.length === 0) {
    return {
      centers: new Float64Array(0),
      counts: new Uint32Array(0),
      peakLag: 0,
      median: 0,
      iqr: 0,
      p05: 0,
      p95: 0,
    };
  }
  valid.sort((a, b) => a - b);
  const quantile = (q) => {
    const pos = q * (valid.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? valid[lo] : valid[lo] + (pos - lo) * (valid[hi] - valid[lo]);
  };

  const lo = minVal ?? valid[0];
  const hi = maxVal ?? valid[valid.length - 1];
  const span = hi > lo ? hi - lo : 1;
  const binWidth = span / nBins;
  const counts = new Uint32Array(nBins);
  const centers = new Float64Array(nBins);
  for (let b = 0; b < nBins; b += 1) {
    centers[b] = lo + (b + 0.5) * binWidth;
  }
  for (let i = 0; i < valid.length; i += 1) {
    const b = Math.max(0, Math.min(nBins - 1, Math.floor(((valid[i] - lo) / span) * nBins)));
    counts[b] += 1;
  }

  let maxCount = 0;
  let maxBin = 0;
  for (let b = 0; b < nBins; b += 1) {
    if (counts[b] > maxCount) {
      maxCount = counts[b];
      maxBin = b;
    }
  }

  let peakBin = maxBin;
  if (pickLeft && maxCount > 0 && nBins > 4) {
    // Match rapidtide.stats.gethistprops pickleft scanning: find first peak exceeding
    // peakThresh * overallMax (excluding edge bins), stopping once count drops below 0.75 * peak.
    let overallMax = 0;
    for (let b = 1; b < nBins - 2; b += 1) {
      if (counts[b] > overallMax) overallMax = counts[b];
    }
    if (overallMax > 0) {
      let idx = 1;
      let best = 1;
      let started = false;
      while (idx < nBins - 3) {
        if (counts[idx] > peakThresh * overallMax) started = true;
        if (counts[idx] > counts[best]) best = idx;
        if (started && counts[idx] < 0.75 * counts[best]) break;
        idx += 1;
      }
      peakBin = counts[best] > 0 ? best : maxBin;
    } else {
      peakBin = maxBin;
    }
  }

  // Parabolic interpolation on peak bin for smooth peak lag estimate
  let peakLag = centers[peakBin];
  if (peakBin > 0 && peakBin < nBins - 1) {
    const cL = counts[peakBin - 1];
    const c0 = counts[peakBin];
    const cR = counts[peakBin + 1];
    const denom = 2 * (cL - 2 * c0 + cR);
    if (Math.abs(denom) > 1e-6) {
      const delta = Math.max(-0.5, Math.min(0.5, (cL - cR) / denom));
      peakLag = centers[peakBin] + delta * binWidth;
    }
  }

  return {
    centers,
    counts,
    peakLag,
    median: quantile(0.5),
    iqr: quantile(0.75) - quantile(0.25),
    p05: quantile(0.05),
    p95: quantile(0.95),
  };
}

/**
 * Select voxels eligible for regressor refinement (matching rapidtide.refineRegressorFuncs.makerefinemask).
 */
export function makeRefineMask(
  lagStrengths,
  lagTimes,
  lagSigma,
  fitMask,
  {
    offsetTime = 0.0,
    ampThresh = 0.3,
    lagMinThresh = 0.25,
    lagMaxThresh = 3.0,
    sigmaThresh = 100.0,
    bipolar = false,
  } = {},
) {
  const n = fitMask.length;
  const refineMask = new Uint8Array(n);

  // Determine effective amplitude threshold (negative means percentile, positive is absolute)
  let effAmpThresh = ampThresh;
  if (ampThresh < 0) {
    const fittedAmps = [];
    for (let i = 0; i < n; i += 1) {
      if (fitMask[i]) fittedAmps.push(bipolar ? Math.abs(lagStrengths[i]) : lagStrengths[i]);
    }
    fittedAmps.sort((a, b) => a - b);
    const pct = Math.max(0, Math.min(1, 1 + ampThresh));
    effAmpThresh = fittedAmps.length
      ? fittedAmps[Math.min(fittedAmps.length - 1, Math.floor(pct * fittedAmps.length))]
      : 0.2;
  }

  let count = 0;
  for (let i = 0; i < n; i += 1) {
    if (!fitMask[i]) continue;
    const amp = bipolar ? Math.abs(lagStrengths[i]) : lagStrengths[i];
    const relLag = Math.abs(lagTimes[i] - offsetTime);
    if (
      amp >= effAmpThresh &&
      relLag >= lagMinThresh &&
      relLag <= lagMaxThresh &&
      lagSigma[i] <= sigmaThresh
    ) {
      refineMask[i] = 1;
      count += 1;
    }
  }

  // Fallback if strict thresholds leave too few voxels (e.g. short runs or weak SNR)
  if (count < 20) {
    count = 0;
    refineMask.fill(0);
    for (let i = 0; i < n; i += 1) {
      if (!fitMask[i]) continue;
      const amp = bipolar ? Math.abs(lagStrengths[i]) : lagStrengths[i];
      const relLag = Math.abs(lagTimes[i] - offsetTime);
      if (amp >= Math.min(effAmpThresh, 0.15) && relLag <= Math.max(lagMaxThresh, 6.0)) {
        refineMask[i] = 1;
        count += 1;
      }
    }
  }
  if (count === 0) {
    for (let i = 0; i < n; i += 1) {
      if (fitMask[i]) {
        refineMask[i] = 1;
        count += 1;
      }
    }
  }

  return { refineMask, numInMask: count, effAmpThresh };
}

/**
 * Refine the sLFO probe regressor from lag-aligned voxel timecourses.
 * Matches rapidtide's refineRegressor:
 *  1. Optional offsetTime estimation from global lag histogram (pickLeft)
 *  2. makerefinemask (amp, lag window, width criteria)
 *  3. Per-voxel detrend + FFT timeshift by -(lagtime - offsettime) / fmriTr
 *  4. Prenormalization (var / std / mean / None) + weighting (None / R / R2)
 *  5. Combination via PCA (mean of variance-reduced reconstruction == mean across voxels),
 *     weighted_average, or unweighted_average
 *  6. Noncausal bandpass filter + stdnormalize + resample to oversampled grid.
 */
export function refineProbeRegressor({
  fmriValid,
  nTimepoints,
  fmriTr,
  initialX,
  osX,
  lagTimes,
  lagStrengths,
  lagSigma,
  fitMask,
  prefilter,
  previousNormRegressor,
  options,
}) {
  const {
    detrendOrder = 3,
    refineOffset = true,
    pickLeft = true,
    pickLeftThresh = 0.33,
    ampThresh = 0.3,
    lagMinThresh = 0.25,
    lagMaxThresh = 3.0,
    sigmaThresh = 100.0,
    bipolar = false,
    refinePreNorm = "var",
    refineWeighting = "None",
    refineType = "pca",
    padTrs = Math.min(30, Math.floor(nTimepoints / 2)),
  } = options;

  const fmriFreq = 1.0 / fmriTr;
  let offsetTime = 0.0;
  if (refineOffset) {
    const fittedLags = [];
    for (let i = 0; i < fitMask.length; i += 1) {
      if (fitMask[i]) fittedLags.push(lagTimes[i]);
    }
    if (fittedLags.length >= 10) {
      const hist = computeLagHistogram(fittedLags, 101, {
        pickLeft,
        peakThresh: pickLeftThresh,
      });
      offsetTime = hist.peakLag;
    }
  }

  const { refineMask, numInMask } = makeRefineMask(
    lagStrengths,
    lagTimes,
    lagSigma,
    fitMask,
    { offsetTime, ampThresh, lagMinThresh, lagMaxThresh, sigmaThresh, bipolar },
  );

  if (numInMask === 0) {
    return {
      ok: false,
      numInMask: 0,
      offsetTime,
      mse: 0,
      refinedNonOs: previousNormRegressor,
      refinedOs: doResample(initialX, previousNormRegressor, osX),
      paddedNorm: null,
    };
  }

  const actualPad = Math.min(padTrs, nTimepoints);
  const paddedLen = nTimepoints + 2 * actualPad;
  const sumTc = new Float64Array(paddedLen);
  const sumWeights = new Float64Array(paddedLen);
  let totalValid = 0;

  for (let v = 0; v < fitMask.length; v += 1) {
    if (!refineMask[v]) continue;
    const rawTc = fmriValid[v];
    const normTc = detrendOrder > 0 ? detrend(rawTc, detrendOrder, true) : Float64Array.from(rawTc);
    const shiftTr = -(-offsetTime + lagTimes[v]) / fmriTr;
    const { shifted, paddedShifted, paddedWeights } = timeShift(normTc, shiftTr, actualPad);

    // Compute prenorm divisor on the unpadded shifted timecourse (matching rapidtide.prenorm)
    let divisor = 1.0;
    if (refinePreNorm === "mean") {
      let s = 0;
      for (let t = 0; t < nTimepoints; t += 1) s += shifted[t];
      divisor = s / nTimepoints;
    } else if (refinePreNorm === "var" || refinePreNorm === "std") {
      let m = 0;
      for (let t = 0; t < nTimepoints; t += 1) m += shifted[t];
      m /= nTimepoints;
      let ss = 0;
      for (let t = 0; t < nTimepoints; t += 1) {
        const d = shifted[t] - m;
        ss += d * d;
      }
      const variance = ss / nTimepoints;
      divisor = refinePreNorm === "var" ? variance : Math.sqrt(variance);
    }

    const normFac = divisor !== 0 && Number.isFinite(divisor) ? 1.0 / divisor : 0.0;
    if (normFac === 0) continue;

    // Compute magnitude weight and polarity separately so bipolar anticorrelated voxels
    // are inverted exactly once regardless of refineWeighting ('None', 'R', 'R2').
    const r = lagStrengths[v];
    let magWeight;
    if (refineWeighting === "R") {
      magWeight = Math.abs(r);
    } else if (refineWeighting === "R2") {
      magWeight = r * r;
    } else {
      magWeight = 1.0;
    }
    const polarity = r < 0 ? -1.0 : 1.0;
    const scale = normFac * magWeight * polarity;
    if (!Number.isFinite(scale) || scale === 0) continue;

    if (refineType === "weighted_average") {
      for (let t = 0; t < paddedLen; t += 1) {
        // Apply identical window support to numerator and denominator to prevent divide-by-ringing
        const w = paddedWeights[t] > 0.5 ? Math.min(1.0, paddedWeights[t]) : 0.0;
        if (w > 0) {
          sumTc[t] += paddedShifted[t] * scale * w;
          sumWeights[t] += w;
        }
      }
    } else {
      for (let t = 0; t < paddedLen; t += 1) {
        sumTc[t] += paddedShifted[t] * scale;
        sumWeights[t] += paddedWeights[t];
      }
    }
    totalValid += 1;
  }

  if (totalValid === 0) {
    return {
      ok: false,
      numInMask: 0,
      offsetTime,
      mse: 0,
      refinedNonOs: previousNormRegressor,
      refinedOs: doResample(initialX, previousNormRegressor, osX),
      paddedNorm: null,
    };
  }

  const paddedOut = new Float64Array(paddedLen);
  if (refineType === "weighted_average") {
    const minSupport = Math.max(1.0, 0.2 * totalValid);
    const core = new Float64Array(nTimepoints);
    for (let t = 0; t < nTimepoints; t += 1) {
      const idx = actualPad + t;
      core[t] = sumWeights[idx] >= minSupport ? sumTc[idx] / sumWeights[idx] : 0;
    }
    // Fill core and reflect-pad wings cleanly where voxel support tapers off
    for (let t = 0; t < nTimepoints; t += 1) {
      paddedOut[actualPad + t] = core[t];
    }
    for (let i = 0; i < actualPad; i += 1) {
      const leftIdx = actualPad - 1 - i;
      const rightIdx = actualPad + nTimepoints + i;
      paddedOut[leftIdx] =
        sumWeights[leftIdx] >= minSupport
          ? sumTc[leftIdx] / sumWeights[leftIdx]
          : core[Math.min(nTimepoints - 1, i)];
      paddedOut[rightIdx] =
        sumWeights[rightIdx] >= minSupport
          ? sumTc[rightIdx] / sumWeights[rightIdx]
          : core[Math.max(0, nTimepoints - 1 - i)];
    }
  } else {
    // Both 'pca' (mean of centered PCA inverse_transform == exact mean across voxels)
    // and 'unweighted_average' produce the voxel average of prenormalized aligned timecourses.
    const invN = 1.0 / totalValid;
    for (let t = 0; t < paddedLen; t += 1) {
      paddedOut[t] = sumTc[t] * invN;
    }
  }

  // Reject degenerate non-finite or zero-variance refined probes before filtering
  let maxAbs = 0;
  for (let t = 0; t < paddedLen; t += 1) {
    const v = paddedOut[t];
    if (!Number.isFinite(v)) {
      return {
        ok: false,
        numInMask: totalValid,
        offsetTime,
        mse: 0,
        refinedNonOs: previousNormRegressor,
        refinedOs: doResample(initialX, previousNormRegressor, osX),
        paddedNorm: null,
      };
    }
    if (Math.abs(v) > maxAbs) maxAbs = Math.abs(v);
  }
  if (maxAbs < 1e-12) {
    return {
      ok: false,
      numInMask: totalValid,
      offsetTime,
      mse: 0,
      refinedNonOs: previousNormRegressor,
      refinedOs: doResample(initialX, previousNormRegressor, osX),
      paddedNorm: null,
    };
  }

  // Bandpass filter and std-normalize both padded and unpadded refined regressor
  const paddedNorm = stdNormalize(prefilter.apply(fmriFreq, paddedOut));
  const unpaddedOut = paddedOut.subarray(actualPad, actualPad + nTimepoints);
  const normUnfiltered = stdNormalize(unpaddedOut);
  const normFiltered = stdNormalize(prefilter.apply(fmriFreq, unpaddedOut));

  // Compute MSE vs previous pass regressor
  let mseVal = 0;
  for (let t = 0; t < nTimepoints; t += 1) {
    const d = normFiltered[t] - previousNormRegressor[t];
    mseVal += d * d;
  }
  mseVal /= nTimepoints;

  // Build padded time axis for spline resampling to initialX and osX
  const paddedX = new Float64Array(paddedLen);
  for (let i = 0; i < paddedLen; i += 1) {
    paddedX[i] = (i - actualPad) * fmriTr;
  }

  let resampNonOs = doResample(paddedX, paddedNorm, initialX, 0);
  let resampOs = doResample(paddedX, paddedNorm, osX, 0);
  if (detrendOrder > 0) {
    resampNonOs = detrend(resampNonOs, detrendOrder, true);
    resampOs = detrend(resampOs, detrendOrder, true);
  }

  return {
    ok: true,
    numInMask: totalValid,
    offsetTime,
    mse: mseVal,
    normUnfiltered,
    normFiltered,
    refinedNonOs: resampNonOs,
    refinedOs: resampOs,
    paddedX,
    paddedNorm,
  };
}
