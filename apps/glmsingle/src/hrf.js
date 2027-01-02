// Canonical HRF and 20-HRF library generation using Fritsch-Carlson PCHIP interpolation.
// Matches cvnlab/GLMsingle v1.2.0 (glmsingle/hrf/gethrf.py & utils/alt_round.py).

import { BASIC_HRF, HRF_GRID_DT, HRF_LIBRARY_RAW } from './hrf-library-data.js';

/**
 * MATLAB-compatible round-half-away-from-zero (glmsingle/utils/alt_round.py).
 */
export function altRound(x) {
  if (!Number.isFinite(x) || x === 0) return 0;
  const s = x < 0 ? -1 : 1;
  return s * Math.ceil(Math.floor(Math.abs(x) * 2) / 2);
}

/**
 * Full 1D discrete convolution matching numpy.convolve(a, b, mode='full').
 */
export function convolveFull(a, b) {
  const na = a.length;
  const nb = b.length;
  const out = new Float64Array(na + nb - 1);
  for (let i = 0; i < na; i++) {
    const ai = a[i];
    if (ai === 0) continue;
    for (let j = 0; j < nb; j++) {
      out[i + j] += ai * b[j];
    }
  }
  return out;
}

/**
 * Fritsch-Carlson monotone piecewise cubic Hermite interpolation (PCHIP),
 * matching scipy.interpolate.PchipInterpolator for strictly increasing knots x.
 */
export function pchipInterpolate(x, y, xQuery, { extrapolate = true } = {}) {
  const n = x.length;
  if (n < 2) {
    throw new Error('PCHIP requires at least 2 points.');
  }
  const hk = new Float64Array(n - 1);
  const mk = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    hk[i] = x[i + 1] - x[i];
    mk[i] = (y[i + 1] - y[i]) / hk[i];
  }

  const d = new Float64Array(n);
  if (n === 2) {
    d[0] = mk[0];
    d[1] = mk[0];
  } else {
    // Interior derivatives: weighted harmonic mean when slopes share sign.
    for (let i = 1; i < n - 1; i++) {
      const m0 = mk[i - 1];
      const m1 = mk[i];
      if (m0 === 0 || m1 === 0 || (m0 > 0) !== (m1 > 0)) {
        d[i] = 0;
      } else {
        const w1 = 2 * hk[i] + hk[i - 1];
        const w2 = hk[i] + 2 * hk[i - 1];
        d[i] = (w1 + w2) / (w1 / m0 + w2 / m1);
      }
    }
    // Endpoint derivatives (scipy._edge_case).
    d[0] = pchipEdgeSlope(hk[0], hk[1], mk[0], mk[1]);
    d[n - 1] = pchipEdgeSlope(hk[n - 2], hk[n - 3], mk[n - 2], mk[n - 3]);
  }

  const out = new Float64Array(xQuery.length);
  const xFirst = x[0];
  const xLast = x[n - 1];

  for (let q = 0; q < xQuery.length; q++) {
    const xq = xQuery[q];
    if (!extrapolate && (xq < xFirst || xq > xLast)) {
      out[q] = Number.NaN;
      continue;
    }
    // Binary search for interval [x[k], x[k+1]]
    let k;
    if (xq <= xFirst) {
      k = 0;
    } else if (xq >= xLast) {
      k = n - 2;
    } else {
      let lo = 0;
      let hi = n - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (x[mid] <= xq) lo = mid;
        else hi = mid;
      }
      k = lo;
    }

    const h = hk[k];
    const t = (xq - x[k]) / h;
    const t2 = t * t;
    const t3 = t2 * t;
    const h00 = 2 * t3 - 3 * t2 + 1;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;
    out[q] = h00 * y[k] + h10 * h * d[k] + h01 * y[k + 1] + h11 * h * d[k + 1];
  }

  return out;
}

function pchipEdgeSlope(h0, h1, m0, m1) {
  let d = ((2 * h0 + h1) * m0 - h0 * m1) / (h0 + h1);
  if (Math.sign(d) !== Math.sign(m0)) {
    d = 0;
  } else if (Math.sign(m0) !== Math.sign(m1) && Math.abs(d) > Math.abs(3 * m0)) {
    d = 3 * m0;
  }
  return d;
}

function arange(start, stop, step) {
  const n = Math.max(0, Math.ceil((stop - start) / step));
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = start + i * step;
  }
  return out;
}

function normalizePeak(arr) {
  let mx = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] > mx) mx = arr[i];
  }
  const out = new Float32Array(arr.length);
  if (!(mx > 0) || !Number.isFinite(mx)) return out;
  for (let i = 0; i < arr.length; i++) {
    out[i] = arr[i] / mx;
  }
  return out;
}

/**
 * Generate GLMsingle canonical HRF for stimulus duration `duration` (s) and `tr` (s).
 * Matches glmsingle.hrf.gethrf.getcanonicalhrf(duration, tr).
 */
export function getCanonicalHrf(duration, tr) {
  const dur = duration === 0 ? HRF_GRID_DT : duration;
  const boxLen = Math.max(1, altRound(dur / HRF_GRID_DT));
  const box = new Float64Array(boxLen);
  box.fill(1);
  const conv = convolveFull(BASIC_HRF, box);
  const xOrig = new Float64Array(conv.length);
  for (let i = 0; i < conv.length; i++) xOrig[i] = i * HRF_GRID_DT;
  const sampler = arange(0, (conv.length - 1) * HRF_GRID_DT, tr);
  const resampled = pchipInterpolate(xOrig, conv, sampler);
  return normalizePeak(resampled);
}

/**
 * Generate the official GLMsingle 20-HRF library for stimulus duration `duration` (s) and `tr` (s).
 * Returns an array of 20 Float32Arrays, each individually peak-normalized to 1.0
 * (matching GLM_single.fit's getcanonicalhrflibrary + normalisemax(..., 0)).
 */
export function getCanonicalHrfLibrary(duration, tr) {
  const dur = duration === 0 ? HRF_GRID_DT : duration;
  const boxLen = Math.max(1, altRound(dur / HRF_GRID_DT));
  const box = new Float64Array(boxLen);
  box.fill(1);

  const convLen = HRF_LIBRARY_RAW[0].length + boxLen - 1;
  const xOrig = new Float64Array(convLen);
  for (let i = 0; i < convLen; i++) xOrig[i] = i * HRF_GRID_DT;
  const stop = Math.ceil(convLen * HRF_GRID_DT);
  const sampler = arange(0, stop, tr);

  const hrfs = new Array(HRF_LIBRARY_RAW.length);
  for (let h = 0; h < HRF_LIBRARY_RAW.length; h++) {
    const conv = convolveFull(HRF_LIBRARY_RAW[h], box);
    const resampled = pchipInterpolate(xOrig, conv, sampler);
    hrfs[h] = normalizePeak(resampled);
  }
  return hrfs;
}
