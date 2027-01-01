// Full Rapidtide hemodynamic time-lag / sLFO cross-correlation mapping and
// GLM lag-shifted physiological denoising pipeline. Pure ESM, zero DOM dependencies.

import { fft, PreparedCorrelator } from "./fft.js";
import { corrNormalize, detrend, NoncausalFilter, stdNormalize } from "./filter.js";
import { doResample } from "./resample.js";
import { computeEpiMask, gaussianSmooth4D, sanitizeFiniteBold } from "./mask.js";
import { despeckleLagMap, fitSimilarityPeak } from "./fit.js";
import { computeLagHistogram, refineProbeRegressor } from "./refine.js";
import { regressOutSLFO } from "./denoise.js";

export const DEFAULT_OPTIONS = Object.freeze({
  trSec: null,
  filterBand: "lfo", // 'lfo' (0.01-0.15 Hz), 'lfo_legacy', 'lfo_tight', 'vlf', 'resp', 'arb', 'None'
  lowerPassHz: 0.01,
  upperPassHz: 0.15,
  filterType: "trapezoidal",
  lagMinSec: -15.0,
  lagMaxSec: 15.0,
  passes: 3,
  corrWeighting: "phat", // 'phat', 'None', 'liang', 'eckart', 'regressor'
  windowFunc: "hamming", // 'hamming', 'hann', 'blackmanharris', 'None'
  peakFitType: "gauss", // 'gauss', 'quad', 'fastquad'
  detrendOrder: 3,
  oversampFactor: -1, // -1 => auto max(ceil(tr/0.5), 1)
  spatialSigmaMm: -1, // -1 => auto mean(pixdim)/2, 0 => disabled
  despecklePasses: 2,
  despeckleThreshSec: 5.0,
  refineType: "pca", // 'pca', 'weighted_average', 'unweighted_average'
  refinePreNorm: "var", // 'var', 'std', 'mean', 'None'
  refineWeighting: "None", // 'None', 'R', 'R2'
  refineOffset: true,
  ampThresh: 0.25,
  lagMinThreshSec: 0.25,
  lagMaxThreshSec: 3.0,
  bipolar: false,
  doDenoise: true,
  externalRegressor: null, // optional Float64Array / number[] (1 value per TR)
  userMask: null, // optional 3D mask array (length nx*ny*nz)
});

/** Compute single-sided FFT power spectrum of a 1D signal. */
export function computePowerSpectrum(signal, fs) {
  const n = signal.length;
  const re = Float64Array.from(signal);
  const im = new Float64Array(n);
  fft(re, im, false);
  const half = Math.floor(n / 2) + 1;
  const freqs = new Float64Array(half);
  const power = new Float64Array(half);
  const scale = 1 / (n * n);
  for (let k = 0; k < half; k += 1) {
    freqs[k] = (k * fs) / n;
    const isNyquist = n % 2 === 0 && k === half - 1;
    const factor = k > 0 && !isNyquist ? 2 : 1;
    power[k] = (re[k] * re[k] + im[k] * im[k]) * scale * factor;
  }
  return { freqs, power };
}

/** Summarize an array of finite values inside a boolean/uint8 mask. */
function summarizeMasked(values, mask) {
  const vals = [];
  for (let i = 0; i < values.length; i += 1) {
    if (!mask[i]) continue;
    const v = values[i];
    if (Number.isFinite(v)) vals.push(v);
  }
  if (!vals.length) {
    return { count: 0, mean: 0, std: 0, median: 0, iqr: 0, min: 0, max: 0 };
  }
  vals.sort((a, b) => a - b);
  const n = vals.length;
  let mean = 0;
  for (let i = 0; i < n; i += 1) mean += vals[i];
  mean /= n;
  let ss = 0;
  for (let i = 0; i < n; i += 1) {
    const d = vals[i] - mean;
    ss += d * d;
  }
  const q = (p) => {
    const pos = p * (n - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? vals[lo] : vals[lo] + (pos - lo) * (vals[hi] - vals[lo]);
  };
  return {
    count: n,
    mean,
    std: Math.sqrt(ss / n),
    median: q(0.5),
    iqr: q(0.75) - q(0.25),
    min: vals[0],
    max: vals[n - 1],
  };
}

/**
 * Run Rapidtide hemodynamic lag mapping and optional sLFO GLM denoising.
 *
 * @param {Float32Array|Float64Array} boldData - 4D BOLD volume in frame-major layout (t * nVox + v).
 * @param {[number, number, number, number]} dims - [nx, ny, nz, nt].
 * @param {[number, number, number]} pixDims - voxel sizes in mm [dx, dy, dz].
 * @param {Partial<typeof DEFAULT_OPTIONS>} userOptions - pipeline parameters.
 * @param {(info: { fraction: number, message: string }) => void} [onProgress] - progress callback.
 */
export function runRapidtide(boldData, dims, pixDims, userOptions = {}, onProgress = null) {
  const opts = { ...DEFAULT_OPTIONS, ...userOptions };
  const [nx, ny, nz, nt] = dims;
  const nVox = nx * ny * nz;
  if (!Number.isInteger(nt) || nt < 16) {
    throw new Error(`Rapidtide requires a 4D BOLD series with at least 16 volumes (got ${nt}).`);
  }
  if (boldData.length !== nVox * nt) {
    throw new Error(`BOLD data length (${boldData.length}) does not match dims ${dims.join("×")}.`);
  }

  const trSec = Number(opts.trSec);
  if (!Number.isFinite(trSec) || trSec <= 0) {
    throw new Error(`Invalid repetition time TR (${opts.trSec} s). Provide a positive TR in seconds.`);
  }
  const fmriFreq = 1.0 / trSec;
  const passes = Math.max(1, Math.min(10, Math.round(Number(opts.passes) || 3)));
  const oversampFactor =
    opts.oversampFactor > 0 ? Math.round(opts.oversampFactor) : Math.max(Math.ceil(trSec / 0.5), 1);
  const oversampTr = trSec / oversampFactor;
  const oversampFreq = 1.0 / oversampTr;
  const osLen = (nt - 1) * oversampFactor + 1;

  const maxAllowedLag = Math.max(oversampTr * 2, ((nt - 1) * trSec) / 2.0 - trSec);
  const reqLagMin = Number(opts.lagMinSec);
  const reqLagMax = Number(opts.lagMaxSec);
  if (!Number.isFinite(reqLagMin) || !Number.isFinite(reqLagMax) || reqLagMin >= reqLagMax) {
    throw new Error(`Lag search range [${opts.lagMinSec}, ${opts.lagMaxSec}] s is invalid.`);
  }
  const lagMin = Math.max(-maxAllowedLag, reqLagMin);
  const lagMax = Math.min(maxAllowedLag, reqLagMax);
  if (lagMax - lagMin < 2 * oversampTr - 1e-9) {
    throw new Error(
      `Lag search range [${lagMin.toFixed(2)}, ${lagMax.toFixed(2)}] s is too narrow for ${nt} volumes at TR=${trSec} s (minimum width ${(2 * oversampTr).toFixed(2)} s).`,
    );
  }

  // Validate requested temporal filter band against native sampling rate & duration before heavy work
  const prefilter = new NoncausalFilter({
    filtertype: opts.filterBand,
    transferfunc: opts.filterType,
    lowerpass: opts.lowerPassHz,
    upperpass: opts.upperPassHz,
    correctfreq: true,
    padtime: Math.min(30.0, (nt * trSec) / 2.0),
    padtype: "reflect",
  });
  const effectiveBand = prefilter.validateForSampling(fmriFreq, nt, oversampFreq, osLen);

  // Validate external probe regressor upfront so mismatches never silently fall back or truncate
  let validatedExternalReg = null;
  if (opts.externalRegressor != null) {
    const ext = opts.externalRegressor;
    if (ext.length !== nt) {
      throw new Error(
        `External probe regressor has ${ext.length} samples, but the 4D BOLD series has ${nt} volumes.`,
      );
    }
    validatedExternalReg = new Float64Array(nt);
    let minVal = Infinity;
    let maxVal = -Infinity;
    for (let t = 0; t < nt; t += 1) {
      const v = Number(ext[t]);
      if (!Number.isFinite(v)) {
        throw new Error(`External probe regressor contains a non-finite value at sample ${t + 1}.`);
      }
      validatedExternalReg[t] = v;
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
    const extMaxAbs = Math.max(Math.abs(minVal), Math.abs(maxVal));
    if (!(maxVal - minVal > 0) || maxVal - minVal < 1e-12 * extMaxAbs) {
      throw new Error("External probe regressor is constant (zero variance).");
    }
  }

  const report = (fraction, message) => {
    if (typeof onProgress === "function") onProgress({ fraction, message });
  };

  // Step 1: Finite-data sanitization + optional 3D Gaussian spatial smoothing
  report(0.04, "Applying 3D spatial filter & building brain mask…");
  const { data: finiteBold, finiteMask } = sanitizeFiniteBold(boldData, nVox, nt);
  const { data: smoothedBold, sigmaMm: appliedSigmaMm } = gaussianSmooth4D(
    finiteBold,
    dims,
    pixDims,
    Number(opts.spatialSigmaMm),
  );

  // Step 2: Brain mask (auto EPI mask or user-supplied mask), restricted to finite voxels
  const { mask: brainMask, meanVol } = computeEpiMask(smoothedBold, dims, {
    userMask: opts.userMask,
  });
  for (let v = 0; v < nVox; v += 1) {
    if (!finiteMask[v]) brainMask[v] = 0;
  }

  const validVoxels = [];
  for (let v = 0; v < nVox; v += 1) {
    if (brainMask[v]) validVoxels.push(v);
  }
  if (validVoxels.length < 10) {
    throw new Error(
      `Only ${validVoxels.length} valid finite brain voxels found. Check the 4D BOLD image or brain mask.`,
    );
  }
  const nValid = validVoxels.length;

  // Step 3: Build time axes
  const initialX = new Float64Array(nt);
  for (let t = 0; t < nt; t += 1) initialX[t] = t * trSec;

  const osX = new Float64Array(osLen);
  for (let i = 0; i < osLen; i += 1) osX[i] = i * oversampTr;

  // Extract voxel-major timecourses for valid brain voxels (used in correlation & refinement)
  report(0.1, `Extracting ${nValid.toLocaleString()} brain voxel timecourses…`);
  const fmriValid = new Array(nValid);
  const preppedVoxelTcs = new Array(nValid);
  for (let i = 0; i < nValid; i += 1) {
    const vox = validVoxels[i];
    const tc = new Float64Array(nt);
    for (let t = 0; t < nt; t += 1) tc[t] = smoothedBold[t * nVox + vox];
    fmriValid[i] = tc;

    // Pre-resample and filter/normalize voxel timecourses once (unchanged across passes!)
    const osTc = oversampFactor > 1 ? doResample(initialX, tc, osX) : tc;
    const filtOs = prefilter.apply(oversampFreq, osTc);
    preppedVoxelTcs[i] = corrNormalize(filtOs, opts.detrendOrder, opts.windowFunc);
  }

  // Step 4: Initial probe regressor (global mean signal or validated external regressor)
  report(0.18, "Computing initial sLFO probe regressor…");
  let initialRawReg = new Float64Array(nt);
  let regressorSource = "global_mean";
  if (validatedExternalReg) {
    regressorSource = "external";
    initialRawReg.set(validatedExternalReg);
  } else if (opts.userMask) {
    // Restrict initial probe to user-supplied brain mask
    for (let i = 0; i < nValid; i += 1) {
      const tc = fmriValid[i];
      for (let t = 0; t < nt; t += 1) initialRawReg[t] += tc[t];
    }
    const invN = 1 / nValid;
    for (let t = 0; t < nt; t += 1) initialRawReg[t] *= invN;
  } else {
    // Match Rapidtide's default initregressor_mask (finite whole-volume global mean after spatial filter)
    let finiteVoxCount = 0;
    for (let v = 0; v < nVox; v += 1) finiteVoxCount += finiteMask[v];
    const invN = finiteVoxCount > 0 ? 1 / finiteVoxCount : 1 / nVox;
    for (let t = 0; t < nt; t += 1) {
      const base = t * nVox;
      let sum = 0;
      for (let v = 0; v < nVox; v += 1) {
        if (finiteMask[v]) sum += smoothedBold[base + v];
      }
      initialRawReg[t] = sum * invN;
    }
  }

  // Measure raw probe scale relative to signal amplitude (without an absolute floor that
  // would reject valid low-amplitude probes like 1e-8-scaled signals, while still rejecting
  // pure polynomial trends whose post-detrend residual is ~1e-15 of the raw scale).
  let rawMin = Infinity;
  let rawMax = -Infinity;
  let rawMaxAbs = 0;
  for (let t = 0; t < nt; t += 1) {
    const v = initialRawReg[t];
    if (v < rawMin) rawMin = v;
    if (v > rawMax) rawMax = v;
    const av = Math.abs(v);
    if (av > rawMaxAbs) rawMaxAbs = av;
  }
  const rawRange = rawMax - rawMin;
  if (!(rawRange > 0) || !Number.isFinite(rawRange)) {
    throw new Error("Initial probe regressor is constant (zero variance).");
  }
  const rawScale = Math.max(rawRange, rawMaxAbs);

  const initFilteredRaw = prefilter.apply(fmriFreq, initialRawReg);
  const initPostDetrend =
    opts.detrendOrder > 0 ? detrend(initFilteredRaw, opts.detrendOrder, true) : Float64Array.from(initFilteredRaw);

  let detMin = Infinity;
  let detMax = -Infinity;
  let detSqSum = 0;
  for (let t = 0; t < nt; t += 1) {
    const v = initPostDetrend[t];
    if (!Number.isFinite(v)) {
      throw new Error("Initial probe regressor became non-finite after temporal filtering.");
    }
    if (v < detMin) detMin = v;
    if (v > detMax) detMax = v;
    detSqSum += v * v;
  }
  const detRange = detMax - detMin;
  const detRms = Math.sqrt(detSqSum / nt);
  if (detRange < 1e-7 * rawScale || detRms < 1e-8 * rawScale) {
    throw new Error(
      "Initial probe regressor has negligible variance after filtering and detrending (check for a linear trend or out-of-band signal).",
    );
  }

  const initFiltered = stdNormalize(initFilteredRaw);
  let resampNonOsRef = stdNormalize(initPostDetrend);
  let resampOsRef =
    oversampFactor > 1 ? doResample(initialX, resampNonOsRef, osX) : Float64Array.from(resampNonOsRef);
  if (opts.detrendOrder > 0) {
    resampOsRef = detrend(resampOsRef, opts.detrendOrder, true);
  }
  let previousNormReg = Float64Array.from(resampNonOsRef);

  // Full correlation lag axis and trimmed window [lagMin, lagMax]
  const fullCorrLen = 2 * osLen - 1;
  const originIdx = Math.floor(fullCorrLen / 2);
  const lagMinPts = Math.min(originIdx - 1, Math.ceil(Math.abs(lagMin) * oversampFreq) + 2);
  const lagMaxPts = Math.min(
    fullCorrLen - originIdx - 2,
    Math.ceil(Math.abs(lagMax) * oversampFreq) + 2,
  );
  const trimStart = Math.max(0, originIdx - lagMinPts);
  const trimEnd = Math.min(fullCorrLen, originIdx + lagMaxPts + 1);
  const trimmedLen = trimEnd - trimStart;
  const trimmedCorrAxis = new Float64Array(trimmedLen);
  for (let i = 0; i < trimmedLen; i += 1) {
    trimmedCorrAxis[i] = (trimStart + i - originIdx) * oversampTr;
  }

  // Per-voxel outputs for valid brain voxels
  const lagTimes = new Float64Array(nValid);
  const lagStrengths = new Float64Array(nValid);
  const lagSigma = new Float64Array(nValid);
  const fitMask = new Uint8Array(nValid);
  const failReason = new Uint32Array(nValid);
  const corrOut = opts.despecklePasses > 0 ? new Array(nValid) : null;

  const passRegressors = [
    {
      pass: 0,
      label: "Initial probe",
      values: Float64Array.from(stdNormalize(resampNonOsRef)),
      mse: null,
      offsetTime: 0,
      refineVoxels: nValid,
    },
  ];
  const passHistory = [];

  // Always preserve the exact probe regressor & time axis used to estimate the final pass's lags
  let activeProbeX = initialX;
  let activeProbeReg = Float64Array.from(stdNormalize(resampNonOsRef));
  let totalOffsetTime = 0;

  const fitterOptions = {
    lagMin,
    lagMax,
    absMinSigma: 0.05,
    absMaxSigma: 1000.0,
    bipolar: opts.bipolar,
    lthreshval: 0.0,
    uthreshval: 1.0,
    enforcethresh: true,
    zeroOutBadFit: true,
    searchFrac: 0.5,
    peakFitType: opts.peakFitType,
  };

  // Step 5: Iterative multi-pass cross-correlation, peak fitting, despeckling & regressor refinement
  let finalFittedCount = 0;
  for (let pass = 1; pass <= passes; pass += 1) {
    const passBase = 0.2 + ((pass - 1) / passes) * 0.62;
    const passSpan = 0.62 / passes;

    report(passBase, `Pass ${pass}/${passes}: FFT cross-correlation (${opts.corrWeighting})…`);
    const prepRef = corrNormalize(
      prefilter.apply(oversampFreq, resampOsRef),
      opts.detrendOrder,
      opts.windowFunc,
    );
    const correlator = new PreparedCorrelator(prepRef, {
      weighting: opts.corrWeighting,
      zeropadding: -1,
    });

    let fittedCount = 0;
    for (let i = 0; i < nValid; i += 1) {
      const fullCorr = correlator.correlate(preppedVoxelTcs[i]);
      const trimmed = fullCorr.subarray(trimStart, trimEnd);
      if (corrOut) corrOut[i] = trimmed.slice();

      const fit = fitSimilarityPeak(trimmedCorrAxis, trimmed, fitterOptions);
      lagTimes[i] = fit.maxLag;
      lagStrengths[i] = fit.maxVal;
      lagSigma[i] = fit.maxSigma;
      fitMask[i] = fit.maskVal;
      failReason[i] = fit.failReason;
      if (fit.maskVal) fittedCount += 1;
    }

    // Optional 3D median despeckling
    let despeckledVoxels = 0;
    if (opts.despecklePasses > 0 && corrOut) {
      report(
        passBase + passSpan * 0.65,
        `Pass ${pass}/${passes}: despeckling lag map (${opts.despecklePasses} subpasses)…`,
      );
      const desp = despeckleLagMap(
        lagTimes,
        lagStrengths,
        lagSigma,
        fitMask,
        failReason,
        corrOut,
        trimmedCorrAxis,
        [nx, ny, nz],
        validVoxels,
        fitterOptions,
        { passes: opts.despecklePasses, thresh: opts.despeckleThreshSec },
      );
      despeckledVoxels = desp.despeckledVoxels;
      fittedCount = 0;
      for (let i = 0; i < nValid; i += 1) fittedCount += fitMask[i];
    }
    finalFittedCount = fittedCount;

    // Refine probe regressor ONLY between passes (never after the final pass, so activeProbeReg
    // always matches the exact lag reference used by GLM denoising, matching Rapidtide default).
    let refineResult = null;
    if (pass < passes) {
      report(passBase + passSpan * 0.82, `Pass ${pass}/${passes}: refining sLFO regressor…`);
      refineResult = refineProbeRegressor({
        fmriValid,
        nTimepoints: nt,
        fmriTr: trSec,
        initialX,
        osX,
        lagTimes,
        lagStrengths,
        lagSigma,
        fitMask,
        prefilter,
        previousNormRegressor: previousNormReg,
        options: {
          detrendOrder: opts.detrendOrder,
          refineOffset: opts.refineOffset,
          ampThresh: opts.ampThresh,
          lagMinThresh: opts.lagMinThreshSec,
          lagMaxThresh: opts.lagMaxThreshSec,
          bipolar: opts.bipolar,
          refinePreNorm: opts.refinePreNorm,
          refineWeighting: opts.refineWeighting,
          refineType: opts.refineType,
        },
      });
      if (refineResult.ok) {
        totalOffsetTime += refineResult.offsetTime;
        activeProbeX = refineResult.paddedX;
        activeProbeReg = refineResult.paddedNorm;
        resampNonOsRef = refineResult.refinedNonOs;
        resampOsRef = refineResult.refinedOs;
        previousNormReg = refineResult.normFiltered;
        passRegressors.push({
          pass,
          label: `Pass ${pass} refined`,
          values: Float64Array.from(refineResult.normFiltered),
          mse: refineResult.mse,
          offsetTime: refineResult.offsetTime,
          refineVoxels: refineResult.numInMask,
        });
      }
    }

    const passStats = summarizeMasked(lagTimes, fitMask);
    const corrStats = summarizeMasked(lagStrengths, fitMask);
    passHistory.push({
      pass,
      fittedVoxels: fittedCount,
      fittedPct: (100 * fittedCount) / nValid,
      despeckledVoxels,
      medianLagSec: passStats.median,
      iqrLagSec: passStats.iqr,
      medianCorr: corrStats.median,
      refineVoxels: refineResult?.numInMask ?? 0,
      regressorMse: refineResult?.mse ?? null,
      offsetTimeSec: refineResult?.offsetTime ?? 0,
    });
  }

  if (finalFittedCount === 0) {
    throw new Error(
      "Rapidtide could not fit any brain voxels with the current filter band, probe regressor, and lag bounds.",
    );
  }

  // Scatter valid-voxel arrays back to full 3D NIfTI grids
  const maxTimeMap = new Float32Array(nVox);
  const maxCorrMap = new Float32Array(nVox);
  const maxWidthMap = new Float32Array(nVox);
  const corrR2Map = new Float32Array(nVox);
  const fitMaskMap = new Uint8Array(nVox);

  for (let i = 0; i < nValid; i += 1) {
    const vox = validVoxels[i];
    fitMaskMap[vox] = fitMask[i];
    if (fitMask[i]) {
      maxTimeMap[vox] = lagTimes[i];
      maxCorrMap[vox] = lagStrengths[i];
      maxWidthMap[vox] = lagSigma[i];
      corrR2Map[vox] = lagStrengths[i] * lagStrengths[i];
    }
  }

  // Step 6: Optional GLM lag-shifted physiological denoising using the exact final-pass probe.
  // Pass original boldData so excluded/unfitted voxels preserve their original samples verbatim.
  let denoiseResult = null;
  if (opts.doDenoise) {
    report(0.86, "Running GLM lag-shifted sLFO physiological denoising…");
    denoiseResult = regressOutSLFO({
      boldData,
      dims,
      validVoxels,
      initialX,
      lagTimes,
      fitMask,
      regressorTimeAxis: activeProbeX,
      regressorValues: activeProbeReg,
    });
  }

  // Step 7: Diagnostics — lag histogram & power spectra
  report(0.95, "Computing lag histogram & regressor diagnostics…");
  const fittedLags = [];
  for (let i = 0; i < nValid; i += 1) {
    if (fitMask[i]) fittedLags.push(lagTimes[i]);
  }
  const lagHistogram = computeLagHistogram(fittedLags, 61, {
    minVal: lagMin,
    maxVal: lagMax,
    pickLeft: true,
    peakThresh: 0.33,
  });

  const finalRegTrace = passRegressors[passRegressors.length - 1].values;
  const initialRegTrace = passRegressors[0].values;
  const initialSpectrum = computePowerSpectrum(initialRegTrace, fmriFreq);
  const finalSpectrum = computePowerSpectrum(finalRegTrace, fmriFreq);

  const r2Map = denoiseResult ? denoiseResult.glmR2 : corrR2Map;
  const lagSummary = summarizeMasked(maxTimeMap, fitMaskMap);
  const corrSummary = summarizeMasked(maxCorrMap, fitMaskMap);
  const widthSummary = summarizeMasked(maxWidthMap, fitMaskMap);
  const r2Summary = summarizeMasked(r2Map, fitMaskMap);

  report(1.0, "Rapidtide analysis complete");

  return {
    maps: {
      meanBold: meanVol,
      brainMask,
      fitMask: fitMaskMap,
      maxTime: maxTimeMap,
      maxCorr: maxCorrMap,
      maxWidth: maxWidthMap,
      r2: r2Map,
      corrR2: corrR2Map,
      fitCoeff: denoiseResult?.fitCoeff ?? null,
    },
    denoisedBold: denoiseResult?.denoisedBold ?? null,
    diagnostics: {
      timeSec: initialX,
      passRegressors,
      passHistory,
      lagHistogram,
      initialSpectrum,
      finalSpectrum,
      noiseRemoved: denoiseResult?.noiseRemoved ?? null,
    },
    summary: {
      dims,
      pixDims,
      trSec,
      oversampFactor,
      oversampTr,
      appliedSigmaMm,
      filterBand: opts.filterBand,
      lowerPassHz: effectiveBand.lowerpass,
      upperPassHz: effectiveBand.upperpass,
      lagRangeSec: [lagMin, lagMax],
      passes,
      corrWeighting: opts.corrWeighting,
      peakFitType: opts.peakFitType,
      refineType: opts.refineType,
      regressorSource,
      totalVoxels: nVox,
      brainVoxels: nValid,
      fittedVoxels: lagSummary.count,
      fittedPct: (100 * lagSummary.count) / nValid,
      totalOffsetTimeSec: totalOffsetTime,
      lag: lagSummary,
      corr: corrSummary,
      width: widthSummary,
      r2: r2Summary,
      peakLagSec: lagHistogram.peakLag,
      denoised: Boolean(denoiseResult),
      varianceExplainedPct: denoiseResult?.varianceExplainedPct ?? null,
    },
  };
}
