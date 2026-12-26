// Per-channel EEG quality control computed strictly in the order:
//   1) Raw digital flatline runs (contiguous identical digital codes in seconds, avoiding false
//      positives from normal slow-wave quantization at high sampling rates) and sustained rail clipping.
//   2) Raw pre-filter, pre-notch line-noise power spectral density ratio (bandwidth-normalized).
//   3) Filtered (pre-CAR) RMS, peak-to-peak, and robust log-RMS MAD outlier detection (with a MAD
//      floor so clean homogeneous caps never produce inflated z-scores).

import { meanBandDensity, welchPsd } from './spectral.js';

export const FLATLINE_MIN_RUN_SEC = 1.0;
// Require sustained flat runs to cover at least 5% of the analyzed window before failing a channel,
// so a brief glitch or unshared tail drop in a multi-minute/hour recording does not fail an electrode.
export const FLATLINE_MIN_FRACTION = 0.05;
export const FLATLINE_MIN_RMS_UV = 0.5;
export const CLIPPING_MIN_RUN_SAMPLES = 5;
export const CLIPPING_MAX_FRACTION = 0.01;
export const NOISY_MAX_RMS_UV = 150.0;
export const NOISY_MAD_Z_THRESHOLD = 4.0;
export const LOG_RMS_MAD_FLOOR = 0.15;

/**
 * Inspect raw digital sample codes before filtering for sustained flatline runs and rail clipping.
 */
export function computeRawDigitalQc(rawDigital, channelMeta, fs) {
  const n = rawDigital.length;
  if (n === 0) {
    return {
      longestFlatRunSec: 0,
      longestFlatStartSec: 0,
      longestFlatEndSec: 0,
      flatRunFraction: 0,
      railClippedFraction: 0,
    };
  }

  const minFlatSamples = Math.ceil(FLATLINE_MIN_RUN_SEC * fs);
  let maxFlatRun = 1;
  let maxFlatStart = 0;
  let curFlatRun = 1;
  let curFlatStart = 0;
  let flatRunSamples = 0;
  for (let i = 1; i < n; i++) {
    if (rawDigital[i] === rawDigital[i - 1]) {
      curFlatRun++;
      if (curFlatRun > maxFlatRun) {
        maxFlatRun = curFlatRun;
        maxFlatStart = curFlatStart;
      }
    } else {
      if (curFlatRun >= minFlatSamples) flatRunSamples += curFlatRun;
      curFlatRun = 1;
      curFlatStart = i;
    }
  }
  if (curFlatRun >= minFlatSamples) flatRunSamples += curFlatRun;
  const longestFlatRunSec = maxFlatRun / fs;
  const longestFlatStartSec = maxFlatStart / fs;
  const longestFlatEndSec = (maxFlatStart + maxFlatRun) / fs;
  const flatRunFraction = flatRunSamples / n;

  // Count sustained rail runs (>= CLIPPING_MIN_RUN_SAMPLES consecutive samples pinned at digMin or digMax).
  // Isolated single samples hitting digMin/digMax occur normally in per-channel-rescaled EDF files and are NOT clipping.
  const { digMin, digMax } = channelMeta;
  let clippedSamples = 0;
  let runLen = 0;
  let runVal = null;
  for (let i = 0; i < n; i++) {
    const v = rawDigital[i];
    if (v === digMin || v === digMax) {
      if (v === runVal) {
        runLen++;
      } else {
        if (runLen >= CLIPPING_MIN_RUN_SAMPLES) clippedSamples += runLen;
        runVal = v;
        runLen = 1;
      }
    } else {
      if (runLen >= CLIPPING_MIN_RUN_SAMPLES) clippedSamples += runLen;
      runVal = null;
      runLen = 0;
    }
  }
  if (runLen >= CLIPPING_MIN_RUN_SAMPLES) clippedSamples += runLen;

  return {
    longestFlatRunSec,
    longestFlatStartSec,
    longestFlatEndSec,
    flatRunFraction,
    railClippedFraction: clippedSamples / n,
  };
}

/**
 * Compute bandwidth-normalized pre-filter, pre-notch line-noise PSD ratio around targetHz:
 *   mean PSD in [f0 - 1, f0 + 1] Hz / mean PSD in ([f0 - 5, f0 - 2] U [f0 + 2, f0 + 5]) Hz.
 */
export function computeRawLineNoiseRatio(rawSignalUv, fs, targetHz) {
  const nyq = 0.5 * fs;
  if (!(targetHz > 5) || targetHz + 5 >= nyq || rawSignalUv.length < Math.round(fs * 2)) {
    return null;
  }
  const nperseg = Math.min(rawSignalUv.length, Math.round(fs * 2));
  const { freqsHz, psd } = welchPsd(rawSignalUv, fs, { nperseg, noverlap: Math.floor(nperseg / 2) });
  const sig = meanBandDensity(freqsHz, psd, targetHz - 1, targetHz + 1);
  const flLo = meanBandDensity(freqsHz, psd, targetHz - 5, targetHz - 2);
  const flHi = meanBandDensity(freqsHz, psd, targetHz + 2, targetHz + 5);
  if (sig === null || flLo === null || flHi === null) return null;
  const flank = 0.5 * (flLo + flHi);
  return flank > 1e-18 ? sig / flank : null;
}

function medianOf(arr) {
  if (!arr.length) return null;
  const s = Float64Array.from(arr).sort();
  const mid = s.length >> 1;
  return s.length & 1 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
}

/**
 * Evaluate channel QC across all EEG channels BEFORE re-referencing so a bad channel cannot
 * contaminate CAR and CAR cannot create spurious outliers on clean frontopolar channels.
 */
export function evaluateChannelQc({
  rawDigitalList,
  rawPhysicalList,
  filteredList,
  channelMetas,
  fs,
  lineFreqHz = 50,
  windowStartSec = 0,
}) {
  const nCh = filteredList.length;
  const preliminary = new Array(nCh);
  const logRmsPool = [];

  for (let c = 0; c < nCh; c++) {
    const rawQc = computeRawDigitalQc(rawDigitalList[c], channelMetas[c], fs);
    const sig = filteredList[c];
    const n = sig.length;

    let mean = 0;
    let minV = Infinity;
    let maxV = -Infinity;
    let hasNonFinite = false;
    for (let i = 0; i < n; i++) {
      const v = sig[i];
      if (!Number.isFinite(v)) {
        hasNonFinite = true;
        break;
      }
      mean += v;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }

    let rmsUv = NaN;
    let peakToPeakUv = NaN;
    if (!hasNonFinite && n > 0) {
      mean /= n;
      let sumSq = 0;
      for (let i = 0; i < n; i++) {
        const d = sig[i] - mean;
        sumSq += d * d;
      }
      rmsUv = Math.sqrt(sumSq / n);
      peakToPeakUv = maxV - minV;
      if (!Number.isFinite(rmsUv) || !Number.isFinite(peakToPeakUv)) {
        hasNonFinite = true;
      }
    }

    const targetLine = lineFreqHz > 0 ? lineFreqHz : 50;
    const lineNoiseRatio = hasNonFinite ? null : computeRawLineNoiseRatio(rawPhysicalList[c], fs, targetLine);

    const isFlatByRun =
      rawQc.longestFlatRunSec >= FLATLINE_MIN_RUN_SEC && rawQc.flatRunFraction >= FLATLINE_MIN_FRACTION;
    const isFlatByRms = rmsUv < FLATLINE_MIN_RMS_UV;
    const isFlat = !hasNonFinite && (isFlatByRun || isFlatByRms);
    const isClipped = rawQc.railClippedFraction > CLIPPING_MAX_FRACTION;
    if (!hasNonFinite && !isFlat && rmsUv > 0) logRmsPool.push(Math.log10(rmsUv));

    preliminary[c] = {
      rmsUv: hasNonFinite ? null : rmsUv,
      peakToPeakUv: hasNonFinite ? null : peakToPeakUv,
      longestFlatRunSec: rawQc.longestFlatRunSec,
      flatRunFraction: rawQc.flatRunFraction,
      longestFlatIntervalSec:
        rawQc.longestFlatRunSec >= FLATLINE_MIN_RUN_SEC
          ? [windowStartSec + rawQc.longestFlatStartSec, windowStartSec + rawQc.longestFlatEndSec]
          : null,
      railClippedFraction: rawQc.railClippedFraction,
      lineNoiseRatio,
      lineNoiseTargetHz: targetLine,
      isNonFinite: hasNonFinite,
      isFlat,
      isClipped,
    };
  }

  const medLogRms = medianOf(logRmsPool);
  const madRaw =
    medLogRms !== null ? medianOf(logRmsPool.map((v) => Math.abs(v - medLogRms))) : 0;
  const madScaled = Math.max(LOG_RMS_MAD_FLOOR, 1.4826 * (madRaw ?? 0));

  return preliminary.map((q) => {
    const robustZ =
      !q.isNonFinite && medLogRms !== null && q.rmsUv > 0
        ? (Math.log10(q.rmsUv) - medLogRms) / madScaled
        : null;
    const isNoisy =
      !q.isNonFinite &&
      (q.rmsUv > NOISY_MAX_RMS_UV || (robustZ !== null && robustZ > NOISY_MAD_Z_THRESHOLD));

    const flags = [];
    if (q.isNonFinite) flags.push('non_finite');
    if (q.isFlat) flags.push('flat');
    if (q.isClipped) flags.push('clipped');
    if (isNoisy) flags.push('noisy');

    return {
      ...q,
      robustLogRmsZ: robustZ,
      isNoisy,
      status: flags.length === 0 ? 'good' : 'bad',
      flags,
    };
  });
}
