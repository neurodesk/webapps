/**
 * Surface EMG amplitude envelopes:
 * - Centered moving RMS (prefix-sum O(N), edge-clamped without zero-padding attenuation)
 * - Full-wave rectified zero-phase Butterworth lowpass (SENIAM / ARV linear envelope)
 * - Analytic Hilbert envelope |hilbert(x)|
 * Plus optional normalization (physical units, % peak, or % user MVC).
 */

import { computeHilbertEnvelope } from './fft.js';
import { designButterworthLowpass, sosfiltfilt } from './filters.js';

/**
 * Centered moving RMS over window [max(0, i - floor(W/2)), min(N, i + W - floor(W/2))).
 * For even W, the window includes floor(W/2) samples before i and W/2 samples from i onward.
 * @param {Float64Array} x
 * @param {number} windowSamples
 * @returns {Float64Array}
 */
export function computeMovingRms(x, windowSamples) {
  const n = x.length;
  const win = Math.max(1, Math.round(windowSamples));
  const half = Math.floor(win / 2);
  const right = win - half;

  const prefixSq = new Float64Array(n + 1);
  for (let i = 0; i < n; i += 1) {
    prefixSq[i + 1] = prefixSq[i] + x[i] * x[i];
  }

  const out = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const a = i - half > 0 ? i - half : 0;
    const b = i + right < n ? i + right : n;
    const meanSq = Math.max(0, (prefixSq[b] - prefixSq[a]) / (b - a));
    out[i] = Math.sqrt(meanSq);
  }
  return out;
}

/**
 * Full-wave rectified zero-phase Butterworth lowpass linear envelope, clamped >= 0.
 */
export function computeRectifiedLowpass(x, fs, cutoffHz, order = 4) {
  const n = x.length;
  const rect = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    rect[i] = Math.abs(x[i]);
  }
  const sos = designButterworthLowpass(order, cutoffHz, fs);
  const lp = sosfiltfilt(sos, rect);
  for (let i = 0; i < n; i += 1) {
    if (lp[i] < 0) {
      lp[i] = 0;
    }
  }
  return lp;
}

export { computeHilbertEnvelope };

/**
 * Normalize an amplitude envelope according to normalizationMode:
 * - 'physical': unchanged (µV or a.u.)
 * - 'peak': 100 * env / max(env) (% peak); returns zeros if peak === 0
 * - 'mvc': 100 * env / mvcAmplitude (% MVC); requires finite mvcAmplitude > 0
 */
export function normalizeEnvelope(env, mode = 'physical', mvcAmplitude = null, physicalUnit = 'µV') {
  if (mode === 'physical') {
    return { values: env, unit: physicalUnit, scaleFactor: 1 };
  }
  const n = env.length;
  if (mode === 'peak') {
    let peak = 0;
    for (let i = 0; i < n; i += 1) {
      if (env[i] > peak) {
        peak = env[i];
      }
    }
    const out = new Float64Array(n);
    if (peak > 0) {
      const inv = 100 / peak;
      for (let i = 0; i < n; i += 1) {
        out[i] = env[i] * inv;
      }
      return { values: out, unit: '% peak', scaleFactor: inv };
    }
    return { values: out, unit: '% peak', scaleFactor: 0 };
  }
  if (mode === 'mvc') {
    if (!Number.isFinite(mvcAmplitude) || mvcAmplitude <= 0) {
      throw new Error('MVC normalization requires a positive finite MVC reference amplitude');
    }
    const out = new Float64Array(n);
    const inv = 100 / mvcAmplitude;
    for (let i = 0; i < n; i += 1) {
      out[i] = env[i] * inv;
    }
    return { values: out, unit: '% MVC', scaleFactor: inv };
  }
  throw new Error(`Unsupported normalization mode "${mode}"`);
}
