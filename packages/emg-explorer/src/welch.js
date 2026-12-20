/**
 * Welch PSD estimation (periodic Hann window, constant detrend, 50% overlap,
 * one-sided density scaling) matching scipy.signal.welch, plus trapezoidal
 * band spectral metrics (MNF, MDF, total band power) and mains noise ratio.
 */

import { fft, floorPowerOfTwo } from './fft.js';

/**
 * Choose adaptive power-of-2 Welch nperseg (~0.5 s clamped to [64, 4096] and <= segment length).
 */
export function chooseWelchNperseg(fs, segmentLength) {
  if (segmentLength < 16) {
    return 0;
  }
  const maxPow2 = floorPowerOfTwo(segmentLength);
  const target = Math.max(64, Math.min(4096, 2 ** Math.round(Math.log2(Math.max(16, 0.5 * fs)))));
  return Math.min(target, maxPow2);
}

/**
 * Compute one-sided Welch power spectral density matching scipy.signal.welch(
 *   x, fs=fs, window='hann', nperseg=nperseg, noverlap=noverlap, detrend='constant', scaling='density'
 * ).
 */
export function welchPsd(x, fs, options = {}) {
  const n = x.length;
  const nperseg = options.nperseg ?? chooseWelchNperseg(fs, n);
  if (!Number.isInteger(nperseg) || nperseg < 16 || nperseg > n) {
    throw new Error(`Invalid Welch nperseg ${nperseg} for signal length ${n}`);
  }
  const noverlap = options.noverlap ?? Math.floor(nperseg / 2);
  const step = nperseg - noverlap;
  if (step < 1) {
    throw new Error(`Invalid Welch step ${step}`);
  }

  // Periodic Hann window matching scipy.signal.get_window('hann', nperseg, fftbins=True)
  const win = new Float64Array(nperseg);
  let winSqSum = 0;
  for (let k = 0; k < nperseg; k += 1) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * k) / nperseg);
    win[k] = w;
    winSqSum += w * w;
  }

  const nFreqs = Math.floor(nperseg / 2) + 1;
  const psd = new Float64Array(nFreqs);
  const re = new Float64Array(nperseg);
  const im = new Float64Array(nperseg);

  let segCount = 0;
  for (let start = 0; start + nperseg <= n; start += step) {
    let mean = 0;
    for (let k = 0; k < nperseg; k += 1) {
      mean += x[start + k];
    }
    mean /= nperseg;

    for (let k = 0; k < nperseg; k += 1) {
      re[k] = (x[start + k] - mean) * win[k];
      im[k] = 0;
    }

    fft(re, im, false);

    for (let k = 0; k < nFreqs; k += 1) {
      psd[k] += re[k] * re[k] + im[k] * im[k];
    }
    segCount += 1;
  }

  const scale = 1 / (fs * winSqSum * segCount);
  const isEven = nperseg % 2 === 0;
  for (let k = 0; k < nFreqs; k += 1) {
    const factor = k === 0 || (isEven && k === nFreqs - 1) ? 1 : 2;
    psd[k] *= scale * factor;
  }

  const freqs = new Float64Array(nFreqs);
  const df = fs / nperseg;
  for (let k = 0; k < nFreqs; k += 1) {
    freqs[k] = k * df;
  }
  return { freqs, psd, nperseg, noverlap, segments: segCount };
}

/**
 * Compute inclusive in-band [lowHz, highHz] total power, Mean Frequency (MNF),
 * and Median Frequency (MDF) using trapezoidal integration & linear interpolation.
 */
export function computeBandSpectralMetrics(freqs, psd, lowHz, highHz) {
  const fb = [];
  const pb = [];
  for (let i = 0; i < freqs.length; i += 1) {
    if (freqs[i] >= lowHz && freqs[i] <= highHz) {
      fb.push(freqs[i]);
      pb.push(psd[i]);
    }
  }
  if (fb.length < 2) {
    return { mdfHz: null, mnfHz: null, totalPower: 0, binCount: fb.length };
  }

  const cum = new Float64Array(fb.length);
  let weightedNum = 0;
  for (let i = 1; i < fb.length; i += 1) {
    const df = fb[i] - fb[i - 1];
    const area = 0.5 * (pb[i - 1] + pb[i]) * df;
    cum[i] = cum[i - 1] + area;
    weightedNum += 0.5 * (fb[i - 1] * pb[i - 1] + fb[i] * pb[i]) * df;
  }

  const totalPower = cum[fb.length - 1];
  if (!(totalPower > 0) || !Number.isFinite(totalPower)) {
    return { mdfHz: null, mnfHz: null, totalPower: 0, binCount: fb.length };
  }

  const mnfHz = weightedNum / totalPower;
  const half = 0.5 * totalPower;

  let mdfHz = fb[fb.length - 1];
  for (let i = 1; i < fb.length; i += 1) {
    if (cum[i] >= half) {
      const segArea = cum[i] - cum[i - 1];
      const frac = segArea > 0 ? (half - cum[i - 1]) / segArea : 0;
      mdfHz = fb[i - 1] + frac * (fb[i] - fb[i - 1]);
      break;
    }
  }

  return { mdfHz, mnfHz, totalPower, binCount: fb.length };
}

/**
 * Ratio of narrowband power-line peak [f0-1, f0+1] Hz to median adjacent flanking power
 * [f0-5, f0-2] U [f0+2, f0+5] Hz on the DC-removed raw signal.
 */
export function computeLineNoiseRatio(xDc, fs, f0) {
  if (!(fs > 2 * (f0 + 6)) || xDc.length < 64) {
    return null;
  }
  const nperseg = Math.min(4096, floorPowerOfTwo(xDc.length));
  if (nperseg < 64) {
    return null;
  }
  const { freqs, psd } = welchPsd(xDc, fs, { nperseg, noverlap: Math.floor(nperseg / 2) });
  let peak = -Infinity;
  const flanks = [];
  for (let i = 0; i < freqs.length; i += 1) {
    const f = freqs[i];
    if (f >= f0 - 1 && f <= f0 + 1) {
      if (psd[i] > peak) {
        peak = psd[i];
      }
    } else if ((f >= f0 - 5 && f <= f0 - 2) || (f >= f0 + 2 && f <= f0 + 5)) {
      flanks.push(psd[i]);
    }
  }
  if (flanks.length === 0 || !Number.isFinite(peak)) {
    return null;
  }
  flanks.sort((a, b) => a - b);
  const mid = Math.floor(flanks.length / 2);
  const median = flanks.length % 2 === 1 ? flanks[mid] : 0.5 * (flanks[mid - 1] + flanks[mid]);
  if (!(median > 0)) {
    return null;
  }
  return peak / median;
}
