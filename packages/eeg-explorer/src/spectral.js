// Welch Power Spectral Density (matching scipy.signal.welch with periodic Hann window,
// constant per-segment detrend, and density scaling in µV²/Hz), fractional-boundary exact
// trapezoidal band integration, interior-peak IAF with prominence validation + independent CoG,
// spectral edge frequency SEF95, and STFT spectrogram.
// Reuses the shared radix-2 + Bluestein FFT from @neurodesk/webapp-components/fft.

import { fft1d } from '@neurodesk/webapp-components/fft';

export const CANONICAL_BANDS = Object.freeze([
  { id: 'delta', label: 'Delta', rangeHz: [1.0, 4.0] },
  { id: 'theta', label: 'Theta', rangeHz: [4.0, 8.0] },
  { id: 'alpha', label: 'Alpha', rangeHz: [8.0, 13.0] },
  { id: 'beta', label: 'Beta', rangeHz: [13.0, 30.0] },
  { id: 'gamma', label: 'Gamma', rangeHz: [30.0, 45.0] },
]);

export const TOTAL_POWER_RANGE_HZ = Object.freeze([1.0, 45.0]);

/**
 * Periodic Hann window matching scipy.signal.get_window('hann', n, fftbins=True).
 */
export function periodicHannWindow(n) {
  const w = new Float64Array(n);
  if (n <= 1) {
    if (n === 1) w[0] = 1;
    return w;
  }
  const c = (2 * Math.PI) / n;
  for (let i = 0; i < n; i++) {
    w[i] = 0.5 - 0.5 * Math.cos(c * i);
  }
  return w;
}

/**
 * Compute one-sided Welch PSD matching:
 *   scipy.signal.welch(x, fs=fs, window='hann', nperseg=nperseg, noverlap=noverlap,
 *                      detrend='constant', scaling='density', return_onesided=True)
 */
export function welchPsd(signal, fs, { nperseg = null, noverlap = null } = {}) {
  const n = signal.length;
  if (n < 4) {
    throw new Error(`Signal is too short (${n} samples) for Welch PSD.`);
  }
  const segLen = Math.max(4, Math.min(n, nperseg ?? Math.round(fs * 2)));
  const ovLen = Math.max(0, Math.min(segLen - 1, noverlap ?? Math.floor(segLen / 2)));
  const step = segLen - ovLen;

  const win = periodicHannWindow(segLen);
  let winPower = 0;
  for (let i = 0; i < segLen; i++) winPower += win[i] * win[i];

  const nFreqs = Math.floor(segLen / 2) + 1;
  const freqsHz = new Float64Array(nFreqs);
  const df = fs / segLen;
  for (let k = 0; k < nFreqs; k++) freqsHz[k] = k * df;

  const accum = new Float64Array(nFreqs);
  const re = new Float64Array(segLen);
  const im = new Float64Array(segLen);

  let nSegments = 0;
  for (let start = 0; start + segLen <= n; start += step) {
    let mean = 0;
    for (let i = 0; i < segLen; i++) mean += signal[start + i];
    mean /= segLen;

    for (let i = 0; i < segLen; i++) {
      re[i] = (signal[start + i] - mean) * win[i];
      im[i] = 0;
    }

    fft1d(re, im, false);

    for (let k = 0; k < nFreqs; k++) {
      accum[k] += re[k] * re[k] + im[k] * im[k];
    }
    nSegments++;
  }

  const psd = new Float64Array(nFreqs);
  const scale = 1.0 / (fs * winPower * nSegments);
  const evenN = segLen % 2 === 0;
  for (let k = 0; k < nFreqs; k++) {
    const isInterior = k > 0 && (!evenN || k < nFreqs - 1);
    psd[k] = accum[k] * scale * (isInterior ? 2.0 : 1.0);
  }

  return { freqsHz, psd, nperseg: segLen, noverlap: ovLen, nSegments, dfHz: df };
}

/**
 * Linearly interpolate PSD(f) on a uniformly or monotonically increasing frequency grid.
 */
function interpPsd(freqsHz, psd, f) {
  const n = freqsHz.length;
  if (f <= freqsHz[0]) return psd[0];
  if (f >= freqsHz[n - 1]) return psd[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (freqsHz[mid] <= f) lo = mid;
    else hi = mid;
  }
  const t = (f - freqsHz[lo]) / (freqsHz[hi] - freqsHz[lo]);
  return psd[lo] + t * (psd[hi] - psd[lo]);
}

/**
 * Exact trapezoidal integral of piecewise-linear PSD(f) over [fLo, fHi], linearly interpolating
 * fractional endpoints so adjacent sub-bands always sum to 100% of the total band regardless of df.
 */
export function integrateBandExact(freqsHz, psd, fLo, fHi) {
  const fMin = freqsHz[0];
  const fMax = freqsHz[freqsHz.length - 1];
  const a = Math.max(fMin, fLo);
  const b = Math.min(fMax, fHi);
  if (!(b > a)) return null;

  const xs = [a];
  const ys = [interpPsd(freqsHz, psd, a)];
  for (let i = 0; i < freqsHz.length; i++) {
    const f = freqsHz[i];
    if (f > a && f < b) {
      xs.push(f);
      ys.push(psd[i]);
    }
  }
  xs.push(b);
  ys.push(interpPsd(freqsHz, psd, b));

  let area = 0;
  for (let i = 1; i < xs.length; i++) {
    area += 0.5 * (ys[i - 1] + ys[i]) * (xs[i] - xs[i - 1]);
  }
  return area;
}

/**
 * Compute mean PSD density (µV²/Hz) over [fLo, fHi] = integral / (b - a).
 */
export function meanBandDensity(freqsHz, psd, fLo, fHi) {
  const fMin = freqsHz[0];
  const fMax = freqsHz[freqsHz.length - 1];
  const a = Math.max(fMin, fLo);
  const b = Math.min(fMax, fHi);
  if (!(b > a)) return null;
  const area = integrateBandExact(freqsHz, psd, a, b);
  return area === null ? null : area / (b - a);
}

/**
 * Compute canonical band powers (absolute µV² and relative %), interior-peak IAF (with prominence
 * test so boundary-pinned or flat 1/f spectra return null instead of a spurious edge frequency),
 * independent alpha Center of Gravity (CoG), alpha/theta ratio, and SEF95.
 */
export const POWER_FLOOR_UV2 = 1e-12;

/**
 * Exact integral of f * P(f) over [loHz, hiHz] assuming P(f) is piecewise linear between bins.
 */
function integrateFirstMomentExact(freqsHz, psd, loHz, hiHz) {
  const n = freqsHz.length;
  if (n < 2 || hiHz <= loHz || loHz > freqsHz[n - 1] || hiHz < freqsHz[0]) return null;
  const a = Math.max(loHz, freqsHz[0]);
  const b = Math.min(hiHz, freqsHz[n - 1]);
  if (b <= a) return 0;

  const xs = [a];
  const ys = [interpPsd(freqsHz, psd, a)];
  for (let i = 0; i < n; i++) {
    const f = freqsHz[i];
    if (f > a && f < b) {
      xs.push(f);
      ys.push(psd[i]);
    }
  }
  xs.push(b);
  ys.push(interpPsd(freqsHz, psd, b));

  let moment = 0;
  for (let i = 1; i < xs.length; i++) {
    const f0 = xs[i - 1];
    const f1 = xs[i];
    const p0 = ys[i - 1];
    const p1 = ys[i];
    moment += ((f1 - f0) / 6) * (p0 * (2 * f0 + f1) + p1 * (f0 + 2 * f1));
  }
  return moment;
}

export function computeBandMetrics(freqsHz, psd, { highpassHz = 0, lowpassHz = 0 } = {}) {
  const nyq = freqsHz[freqsHz.length - 1];
  const totalLo = TOTAL_POWER_RANGE_HZ[0];
  const totalHi = Math.min(TOTAL_POWER_RANGE_HZ[1], nyq);
  const totalPowerUv2 = integrateBandExact(freqsHz, psd, totalLo, totalHi);
  const hasSignalPower = totalPowerUv2 !== null && totalPowerUv2 > POWER_FLOOR_UV2;

  const bands = {};
  const clippedBands = [];

  for (const band of CANONICAL_BANDS) {
    const [bLo, bHi] = band.rangeHz;
    const effHi = Math.min(bHi, nyq);
    if (effHi < bHi - 1e-6 || (lowpassHz > 0 && lowpassHz < bHi) || (highpassHz > 0 && highpassHz > bLo)) {
      clippedBands.push(band.id);
    }
    const absUv2 = effHi > bLo ? integrateBandExact(freqsHz, psd, bLo, effHi) : null;
    const relPct = absUv2 !== null && hasSignalPower ? (100 * absUv2) / totalPowerUv2 : null;
    const powerDb = absUv2 !== null && absUv2 > POWER_FLOOR_UV2 ? 10 * Math.log10(absUv2) : null;
    bands[band.id] = { absUv2, relPct, powerDb, integratedRangeHz: effHi > bLo ? [bLo, effHi] : null };
  }

  // Individual Alpha Frequency (IAF):
  // 1) Peak IAF requires a strict interior local maximum in (8, 13) Hz whose power exceeds the
  //    higher of the two alpha band edges [P(8), P(13)] by at least 1.25x (prominence guard
  //    preventing flat 1/f tails or band-edge argmax at 8/13 Hz from masquerading as an alpha peak).
  // 2) CoG is computed independently as exact piecewise-linear ∫ f*P(f) df / ∫ P(f) df over [8, 13] Hz.
  let iafPeakHz = null;
  let iafCogHz = null;

  if (nyq >= 13.0 && hasSignalPower) {
    const p8 = interpPsd(freqsHz, psd, 8.0);
    const p13 = interpPsd(freqsHz, psd, 13.0);
    const edgeFloor = Math.max(p8, p13);

    // Search interior discrete bins strictly inside (8, 13) Hz
    let bestK = -1;
    let bestVal = -Infinity;
    for (let k = 1; k < freqsHz.length - 1; k++) {
      const f = freqsHz[k];
      if (f <= 8.0 || f >= 13.0) continue;
      const v = psd[k];
      if (v > psd[k - 1] && v >= psd[k + 1] && v > bestVal) {
        bestVal = v;
        bestK = k;
      }
    }

    if (bestK >= 0 && bestVal >= 1.25 * edgeFloor && bestVal > POWER_FLOOR_UV2) {
      // Parabolic interpolation on log-PSD around bestK for sub-bin peak frequency
      const yL = Math.log(Math.max(psd[bestK - 1], 1e-30));
      const yC = Math.log(Math.max(psd[bestK], 1e-30));
      const yR = Math.log(Math.max(psd[bestK + 1], 1e-30));
      const denom = yL - 2 * yC + yR;
      const delta = denom < -1e-12 ? (0.5 * (yL - yR)) / denom : 0;
      const df = freqsHz[bestK] - freqsHz[bestK - 1];
      iafPeakHz = Math.max(8.0, Math.min(13.0, freqsHz[bestK] + Math.max(-0.5, Math.min(0.5, delta)) * df));
    }

    // Center of Gravity over [8, 13] Hz using exact piecewise-linear first moment of P(f)
    const alphaArea = bands.alpha.absUv2;
    if (alphaArea !== null && alphaArea > POWER_FLOOR_UV2) {
      const moment = integrateFirstMomentExact(freqsHz, psd, 8.0, 13.0);
      if (moment !== null) iafCogHz = moment / alphaArea;
    }
  }

  // Alpha / Theta ratio
  const alphaThetaRatio =
    hasSignalPower &&
    bands.alpha.absUv2 !== null &&
    bands.theta.absUv2 !== null &&
    bands.theta.absUv2 > POWER_FLOOR_UV2
      ? bands.alpha.absUv2 / bands.theta.absUv2
      : null;

  // Spectral Edge Frequency 95% (SEF95) over [1, min(45, nyq)] Hz via exact inversion of the
  // cumulative piecewise-linear PSD integral (cancellation-free Citardauq root).
  let sef95Hz = null;
  if (hasSignalPower) {
    const target = 0.95 * totalPowerUv2;
    const xs = [totalLo];
    const ys = [interpPsd(freqsHz, psd, totalLo)];
    for (let i = 0; i < freqsHz.length; i++) {
      const f = freqsHz[i];
      if (f > totalLo && f < totalHi) {
        xs.push(f);
        ys.push(psd[i]);
      }
    }
    xs.push(totalHi);
    ys.push(interpPsd(freqsHz, psd, totalHi));

    let cum = 0;
    for (let i = 1; i < xs.length; i++) {
      const df = xs[i] - xs[i - 1];
      const p0 = ys[i - 1];
      const p1 = ys[i];
      const segArea = 0.5 * (p0 + p1) * df;
      if (cum + segArea >= target) {
        const rem = Math.max(0, target - cum);
        if (segArea <= 0 || rem === 0) {
          sef95Hz = xs[i - 1];
        } else {
          const slope = (p1 - p0) / df;
          const disc = Math.max(0, p0 * p0 + 2 * slope * rem);
          const denom = p0 + Math.sqrt(disc);
          const dt = denom > 0 ? Math.min(df, (2 * rem) / denom) : 0;
          sef95Hz = xs[i - 1] + dt;
        }
        break;
      }
      cum += segArea;
    }
    if (sef95Hz === null) sef95Hz = totalHi;
  }

  return {
    totalPowerUv2,
    totalRangeHz: [totalLo, totalHi],
    bands,
    clippedBands,
    iafPeakHz,
    iafCogHz,
    alphaThetaRatio,
    sef95Hz,
  };
}

/**
 * Compute one-sided STFT spectrogram (density in µV²/Hz and dB) for a single channel,
 * matching scipy.signal.spectrogram(x, fs, window='hann', nperseg, noverlap, detrend='constant',
 * scaling='density', mode='psd').
 */
export function computeSpectrogram(
  signal,
  fs,
  { windowSec = 2.0, maxFreqHz = 50.0, maxFrames = 200, startTimeSec = 0 } = {},
) {
  const n = signal.length;
  const segLen = Math.max(16, Math.min(n, Math.round(fs * windowSec)));
  const minStep = Math.max(1, Math.floor(segLen * 0.25)); // up to 75% overlap
  const capStep = n > segLen ? Math.ceil((n - segLen) / Math.max(1, maxFrames - 1)) : segLen;
  const step = Math.max(minStep, capStep);

  const win = periodicHannWindow(segLen);
  let winPower = 0;
  for (let i = 0; i < segLen; i++) winPower += win[i] * win[i];

  const fullNFreqs = Math.floor(segLen / 2) + 1;
  const df = fs / segLen;
  const maxBin = Math.min(fullNFreqs - 1, Math.ceil(Math.min(maxFreqHz, 0.5 * fs) / df));
  const nFreqs = maxBin + 1;
  const freqsHz = new Float64Array(nFreqs);
  for (let k = 0; k < nFreqs; k++) freqsHz[k] = k * df;

  const starts = [];
  for (let s = 0; s + segLen <= n; s += step) starts.push(s);
  const nTimes = starts.length;
  const timesSec = new Float64Array(nTimes);
  const powerUv2Hz = new Float32Array(nFreqs * nTimes);
  const powerDb = new Float32Array(nFreqs * nTimes);

  const re = new Float64Array(segLen);
  const im = new Float64Array(segLen);
  const scale = 1.0 / (fs * winPower);
  const evenN = segLen % 2 === 0;

  for (let t = 0; t < nTimes; t++) {
    const s0 = starts[t];
    timesSec[t] = startTimeSec + (s0 + 0.5 * segLen) / fs;

    let mean = 0;
    for (let i = 0; i < segLen; i++) mean += signal[s0 + i];
    mean /= segLen;

    for (let i = 0; i < segLen; i++) {
      re[i] = (signal[s0 + i] - mean) * win[i];
      im[i] = 0;
    }

    fft1d(re, im, false);

    for (let k = 0; k < nFreqs; k++) {
      const isInterior = k > 0 && (!evenN || k < fullNFreqs - 1);
      const p = (re[k] * re[k] + im[k] * im[k]) * scale * (isInterior ? 2.0 : 1.0);
      const idx = k * nTimes + t;
      powerUv2Hz[idx] = p;
      powerDb[idx] = 10 * Math.log10(Math.max(p, 1e-12));
    }
  }

  return { timesSec, freqsHz, powerUv2Hz, powerDb, nFreqs, nTimes, nperseg: segLen, step };
}
