/**
 * Teager-Kaiser Energy Operator (TKEO) muscle activation burst onset/offset detection
 * adapted from Li, Zhou & Aruin (2007) and Solnik et al. (2010).
 */

import { designButterworthLowpass, sosfiltfilt } from './filters.js';
import { MAX_WINDOW_DROPOUT_FRAC } from './qc.js';
import { chooseWelchNperseg, computeBandSpectralMetrics, welchPsd } from './welch.js';

/**
 * Compute discrete TKEO Psi[n] = x[n]^2 - x[n-1]*x[n+1] (0 at endpoints),
 * rectify |Psi|, smooth with zero-phase 4th-order Butterworth lowpass, and clamp >= 0.
 */
export function computeTkeoEnvelope(conditioned, fs, smoothHz = 50, order = 4) {
  const n = conditioned.length;
  const absTkeo = new Float64Array(n);
  for (let i = 1; i < n - 1; i += 1) {
    absTkeo[i] = Math.abs(conditioned[i] * conditioned[i] - conditioned[i - 1] * conditioned[i + 1]);
  }
  const sos = designButterworthLowpass(order, smoothHz, fs);
  const smoothed = sosfiltfilt(sos, absTkeo);
  for (let i = 0; i < n; i += 1) {
    if (smoothed[i] < 0) {
      smoothed[i] = 0;
    }
  }
  return smoothed;
}

function hasDropoutInRange(dropoutMask, start, end) {
  for (let i = start; i < end; i += 1) {
    if (dropoutMask[i]) {
      return true;
    }
  }
  return false;
}

function dropoutFractionInRange(dropoutMask, start, end) {
  let count = 0;
  for (let i = start; i < end; i += 1) {
    count += dropoutMask[i];
  }
  return count / (end - start);
}

/**
 * Detect muscle activation bursts from TKEO envelope, excluding dropout-contaminated
 * segments and refusing to merge across wireless dropout runs.
 */
export function detectTkeoBursts(conditioned, envRms, dropoutInfo, baseline, fs, options = {}) {
  const n = conditioned.length;
  const smoothHz = options.tkeoSmoothHz ?? 50;
  const k = options.tkeoK ?? 10;
  const mergeGapMs = options.mergeGapMs ?? 150;
  const minBurstMs = options.minBurstMs ?? 200;
  const lowCutHz = options.lowCutHz ?? 20;
  const highCutHz = options.highCutHz ?? 450;
  const timeOriginSec = options.timeOriginSec ?? 0;

  const tkeoEnv = computeTkeoEnvelope(conditioned, fs, smoothHz, 4);

  if (baseline.status !== 'ok' || !(baseline.baselineRms > 0)) {
    return {
      tkeoEnv,
      baselineMean: null,
      baselineStd: null,
      threshold: null,
      bursts: [],
    };
  }

  // Baseline mean and sample standard deviation (ddof = 1)
  const bStart = baseline.startSample;
  const bEnd = baseline.endSample;
  const bCount = bEnd - bStart;
  let sum = 0;
  for (let i = bStart; i < bEnd; i += 1) {
    sum += tkeoEnv[i];
  }
  const mu0 = sum / bCount;
  let sumSqDiff = 0;
  for (let i = bStart; i < bEnd; i += 1) {
    const d = tkeoEnv[i] - mu0;
    sumSqDiff += d * d;
  }
  const sd0 = bCount > 1 ? Math.sqrt(sumSqDiff / (bCount - 1)) : 0;
  const threshold = mu0 + k * sd0;

  const dropoutMask = dropoutInfo.mask;
  const rawSegments = [];
  let inRun = false;
  let runStart = 0;
  for (let i = 0; i < n; i += 1) {
    const isActive = !dropoutMask[i] && tkeoEnv[i] > threshold;
    if (isActive && !inRun) {
      inRun = true;
      runStart = i;
    } else if (!isActive && inRun) {
      rawSegments.push([runStart, i]);
      inRun = false;
    }
  }
  if (inRun) {
    rawSegments.push([runStart, n]);
  }

  // Merge short gaps <= mergeGapMs, NEVER merging across a dropout run
  const mergeSamples = Math.round((mergeGapMs * fs) / 1000);
  const merged = [];
  for (let idx = 0; idx < rawSegments.length; idx += 1) {
    const [s, e] = rawSegments[idx];
    if (
      merged.length > 0 &&
      s - merged[merged.length - 1][1] <= mergeSamples &&
      !hasDropoutInRange(dropoutMask, merged[merged.length - 1][1], s)
    ) {
      merged[merged.length - 1][1] = e;
    } else {
      merged.push([s, e]);
    }
  }

  const minBurstSamples = Math.round((minBurstMs * fs) / 1000);
  const bursts = [];
  for (let idx = 0; idx < merged.length; idx += 1) {
    const [s, e] = merged[idx];
    const len = e - s;
    if (len < minBurstSamples) {
      continue;
    }
    if (dropoutFractionInRange(dropoutMask, s, e) > MAX_WINDOW_DROPOUT_FRAC) {
      continue;
    }
    let sqSum = 0;
    let peakRms = 0;
    let absTrap = 0;
    for (let i = s; i < e; i += 1) {
      const v = conditioned[i];
      sqSum += v * v;
      if (envRms[i] > peakRms) {
        peakRms = envRms[i];
      }
      if (i > s) {
        absTrap += 0.5 * (Math.abs(conditioned[i - 1]) + Math.abs(v));
      }
    }
    const meanRms = Math.sqrt(sqSum / len);
    if (meanRms < 2 * baseline.baselineRms) {
      continue;
    }
    const iEmg = absTrap / fs;

    let mdfHz = null;
    let mnfHz = null;
    if (len >= 64) {
      const nperseg = chooseWelchNperseg(fs, len);
      if (nperseg >= 16) {
        const sub = conditioned.subarray(s, e);
        const { freqs, psd } = welchPsd(sub, fs, { nperseg, noverlap: Math.floor(nperseg / 2) });
        const spec = computeBandSpectralMetrics(freqs, psd, lowCutHz, highCutHz);
        mdfHz = spec.mdfHz;
        mnfHz = spec.mnfHz;
      }
    }

    bursts.push({
      burstIndex: bursts.length + 1,
      onsetSample: s,
      offsetSample: e,
      onsetSec: timeOriginSec + s / fs,
      offsetSec: timeOriginSec + e / fs,
      durationSec: len / fs,
      meanRms,
      peakRms,
      iEmg,
      mdfHz,
      mnfHz,
    });
  }

  return {
    tkeoEnv,
    baselineMean: mu0,
    baselineStd: sd0,
    threshold,
    bursts,
  };
}
