// Core resting-state HRF estimation and blind BOLD deconvolution engine.
// Ported from BIDS-Apps/rsHRF v1.8.0 (Wu et al., 2013, 2021),
// MIT License, Copyright (c) 2018 International Neuroinformatics Coordinating Facility.
// Uses @neurodesk/webapp-components/fft for arbitrary-length FFTs.

import { fft1d } from '@neurodesk/webapp-components/fft';

export const ESTIMATION_METHODS = Object.freeze([
  'canon2dd',
  'gamma',
  'sFIR',
  'FIR',
  'fourier',
  'hanning',
]);

export const DEFAULT_PARAMS = Object.freeze({
  estimation: 'canon2dd',
  TR: 2.0,
  passbandLow: 0.01,
  passbandHigh: 0.08,
  passbandDeconvLow: 0.0,
  passbandDeconvHigh: Number.POSITIVE_INFINITY,
  thr: 1.0,
  T: 3,
  T0: 1,
  TD_DD: 2,
  AR_lag: 1,
  order: 3,
  len: 24,
  minOnsetSearch: 4,
  maxOnsetSearch: 8,
  localK: null,
  wiener: false,
  deconvMode: 'rest',
  deconvMaxIter: 50,
  deconvTol: 1e-4,
});

// Lanczos approximation for ln(Gamma(z)), accurate to ~1e-15 for z > 0.
const LANCZOS_G = 7;
const LANCZOS_C = [
  0.99999999999980993,
  676.5203681218851,
  -1259.1392167224028,
  771.32342877765313,
  -176.61502916214059,
  12.507343278686905,
  -0.13857109526572012,
  9.9843695780195716e-6,
  1.5056327351493116e-7,
];

export function gammaln(z) {
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - gammaln(1 - z);
  }
  const zm1 = z - 1;
  let x = LANCZOS_C[0];
  for (let i = 1; i < LANCZOS_C.length; i++) {
    x += LANCZOS_C[i] / (zm1 + i);
  }
  const t = zm1 + LANCZOS_G + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm1 + 0.5) * Math.log(t) - t + Math.log(x);
}

// Modified Bessel function of the first kind I0(x) for Kaiser window.
function besselI0(x) {
  let sum = 1.0;
  let term = 1.0;
  const halfX = x * 0.5;
  const halfX2 = halfX * halfX;
  for (let k = 1; k <= 32; k++) {
    term *= halfX2 / (k * k);
    sum += term;
    if (term < 1e-16 * sum) break;
  }
  return sum;
}

// Compute scipy.signal.resample_poly(x, 1, down) with Kaiser beta=5.0.
export function buildResamplePolyFilter(down, beta = 5.0) {
  const halfLen = 10 * down;
  const nTaps = 2 * halfLen + 1;
  const h = new Float64Array(nTaps);
  const fc = 1.0 / down; // Nyquist-normalized cutoff
  const denom = besselI0(beta);
  let sum = 0;
  for (let i = 0; i < nTaps; i++) {
    const m = i - halfLen;
    const sinc = m === 0 ? 1.0 : Math.sin(Math.PI * fc * m) / (Math.PI * fc * m);
    const ratio = m / halfLen;
    const w = besselI0(beta * Math.sqrt(Math.max(0, 1 - ratio * ratio))) / denom;
    const val = fc * sinc * w;
    h[i] = val;
    sum += val;
  }
  if (sum !== 0) {
    for (let i = 0; i < nTaps; i++) h[i] /= sum;
  }
  return { h, halfLen, down };
}

export function resamplePolyDown(x, down, prebuilt = null) {
  if (down <= 1) return Float64Array.from(x);
  const { h, halfLen } = prebuilt ?? buildResamplePolyFilter(down);
  const n = x.length;
  const nOut = Math.ceil(n / down);
  const out = new Float64Array(nOut);
  const nTaps = h.length;
  for (let j = 0; j < nOut; j++) {
    const center = j * down;
    let acc = 0;
    const kMin = Math.max(0, center - halfLen);
    const kMax = Math.min(n - 1, center + halfLen);
    for (let k = kMin; k <= kMax; k++) {
      // h is symmetric: h[halfLen + center - k] === h[halfLen + k - center]
      const tap = halfLen + center - k;
      if (tap >= 0 && tap < nTaps) acc += h[tap] * x[k];
    }
    out[j] = acc;
  }
  return out;
}

// SPM canonical HRF: difference of two gamma PDFs (spm_hrf in rsHRF/spm_dep/spm.py).
function spmGpdf(x, h, l) {
  if (!(x > 0)) return 0;
  const val = Math.exp(h * Math.log(l) + (h - 1) * Math.log(x) - l * x - gammaln(h));
  return Number.isFinite(val) ? val : 0;
}

export function spmHrf(rt, params = null, fMRI_T = 16) {
  const p = [6, 16, 1, 1, 6, 0, 32];
  if (params) {
    for (let i = 0; i < Math.min(params.length, p.length); i++) p[i] = params[i];
  }
  const dt = rt / fMRI_T;
  const uLen = Math.trunc(p[6] / dt + 1);
  const shift = p[5] / dt;
  const h1 = p[0] / p[2];
  const l1 = dt / p[2];
  const h2 = p[1] / p[3];
  const l2 = dt / p[3];
  const outLen = Math.trunc(p[6] / rt) + 1;
  const hrf = new Float64Array(outLen);
  let sum = 0;
  for (let i = 0; i < outLen; i++) {
    const idx = i * fMRI_T;
    if (idx < uLen) {
      const u = idx - shift;
      const val = spmGpdf(u, h1, l1) - spmGpdf(u, h2, l2) / p[4];
      hrf[i] = Number.isFinite(val) ? val : 0;
      sum += hrf[i];
    }
  }
  if (sum !== 0) {
    for (let i = 0; i < outLen; i++) hrf[i] /= sum;
  }
  return hrf;
}

// Classical Gram-Schmidt orthogonalization matching spm_orth(X, OPT='pad') (unnormalized).
// Input/output: array of column Float64Arrays.
export function spmOrth(cols) {
  const k = cols.length;
  if (k === 0) return [];
  const n = cols[0].length;
  const Y = [Float64Array.from(cols[0])];
  const normsSq = [dotVec(Y[0], Y[0])];
  for (let i = 1; i < k; i++) {
    const xi = cols[i];
    const yi = Float64Array.from(xi);
    for (let j = 0; j < i; j++) {
      const denom = normsSq[j];
      if (denom > 0) {
        const coeff = dotVec(xi, Y[j]) / denom;
        const yj = Y[j];
        for (let r = 0; r < n; r++) yi[r] -= coeff * yj[r];
      }
    }
    Y.push(yi);
    normsSq.push(dotVec(yi, yi));
  }
  return Y;
}

function dotVec(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

// Build basis function matrix (array of K columns, each Float64Array of length L).
export function getBasisFunctions(para) {
  const dt = para.dt;
  const len = para.len;
  const est = para.estimation;
  let cols;

  if (est === 'canon2dd') {
    const p = [6, 16, 1, 1, 6, 0, len];
    const bf0 = spmHrf(dt, p, para.T);
    cols = [bf0];
    if (para.TD_DD >= 1) {
      const p1 = p.slice();
      p1[5] += 1;
      const shifted = spmHrf(dt, p1, para.T);
      const d1 = new Float64Array(bf0.length);
      for (let i = 0; i < bf0.length; i++) d1[i] = (bf0[i] - shifted[i]) / 1;
      cols.push(d1);
      if (para.TD_DD === 2) {
        const p2 = p.slice();
        p2[2] += 0.01;
        const disp = spmHrf(dt, p2, para.T);
        const d2 = new Float64Array(bf0.length);
        for (let i = 0; i < bf0.length; i++) d2[i] = (bf0[i] - disp[i]) / 0.01;
        cols.push(d2);
      }
    }
  } else if (est === 'gamma') {
    const nPts = Math.ceil((len + 0.01) / dt);
    const order = para.order;
    cols = [];
    for (let k = 0; k < order; k++) {
      const a = 2 ** (k + 2);
      const logGammaA = gammaln(a);
      const col = new Float64Array(nPts);
      for (let i = 0; i < nPts; i++) {
        const u = i * dt;
        if (u > 0) {
          col[i] = Math.exp((a - 1) * Math.log(u) - u - logGammaA);
        }
      }
      cols.push(col);
    }
  } else if (est === 'fourier' || est === 'hanning') {
    const nPts = Math.ceil((len + 0.01) / dt);
    const pst = new Float64Array(nPts);
    const maxPst = (nPts - 1) * dt;
    for (let i = 0; i < nPts; i++) pst[i] = maxPst > 0 ? (i * dt) / maxPst : 0;
    const g = new Float64Array(nPts);
    if (est === 'hanning') {
      for (let i = 0; i < nPts; i++) g[i] = 0.5 * (1 - Math.cos(2 * Math.PI * pst[i]));
    } else {
      g.fill(1);
    }
    const order = para.order;
    cols = [g];
    for (let m = 1; m <= order; m++) {
      const sCol = new Float64Array(nPts);
      for (let i = 0; i < nPts; i++) sCol[i] = g[i] * Math.sin(2 * Math.PI * m * pst[i]);
      cols.push(sCol);
    }
    for (let m = 1; m <= order; m++) {
      const cCol = new Float64Array(nPts);
      for (let i = 0; i < nPts; i++) cCol[i] = g[i] * Math.cos(2 * Math.PI * m * pst[i]);
      cols.push(cCol);
    }
  } else {
    throw new Error(`Unsupported basis estimation method: ${est}`);
  }

  return spmOrth(cols);
}

// Column-wise z-score (ddof=1) on voxel-major flat buffer [v * nobs + t].
export function zscoreSeries(src, dst) {
  const n = src.length;
  let sum = 0;
  for (let t = 0; t < n; t++) sum += src[t];
  const mean = sum / n;
  let sq = 0;
  for (let t = 0; t < n; t++) {
    const d = src[t] - mean;
    sq += d * d;
  }
  const sd = n > 1 ? Math.sqrt(sq / (n - 1)) : 0;
  if (!(sd > 0) || !Number.isFinite(sd)) {
    dst.fill(0);
    return;
  }
  const inv = 1 / sd;
  for (let t = 0; t < n; t++) {
    const val = (src[t] - mean) * inv;
    dst[t] = Number.isFinite(val) ? val : 0;
  }
}

// Precompute exact N×N linear operator for reflection-padded ideal band-pass filter (for N <= 256).
// Applying this matrix + mean(x) is mathematically identical to restIdealFilterSeries to ~1e-15.
function buildIdealFilterMatrix(n, tr, lowHz, highHz) {
  if (lowHz <= 0 && !Number.isFinite(highHz)) return null;
  if (n > 256) return null;
  const m = 2 * n;
  const lowBin = lowHz * (tr * m);
  const highBin = highHz * (tr * m);
  // Frequency response H[k] = 1 inside passband, 0 outside.
  // Impulse response h[d] = (1/m) * sum_k H[k] cos(2*pi*k*d/m) (real symmetric).
  const hRe = new Float64Array(m);
  const hIm = new Float64Array(m);
  for (let k = 0; k < m; k++) {
    const f = k <= m - k ? k : m - k;
    hRe[k] = f < lowBin || f >= highBin ? 0 : 1;
  }
  fft1d(hRe, hIm, true);
  const invM = 1 / m;
  for (let k = 0; k < m; k++) hRe[k] *= invM;

  // Reflection-padded input places x[s] at indices s and (2n - 1 - s).
  const F = new Float64Array(n * n);
  for (let t = 0; t < n; t++) {
    const rowOff = t * n;
    for (let s = 0; s < n; s++) {
      let d1 = t - s;
      if (d1 < 0) d1 += m;
      let d2 = t - (m - 1 - s);
      if (d2 < 0) d2 += m;
      F[rowOff + s] = hRe[d1] + hRe[d2];
    }
  }
  return F;
}

function applyIdealFilterMatrix(src, dst, F) {
  const n = src.length;
  let mean = 0;
  for (let s = 0; s < n; s++) mean += src[s];
  mean /= n;
  for (let t = 0; t < n; t++) {
    const rowOff = t * n;
    let acc = mean;
    for (let s = 0; s < n; s++) acc += F[rowOff + s] * src[s];
    dst[t] = acc;
  }
}

// Ideal FFT band-pass filter with reflection padding (rest_IdealFilter / conn_filter).
export function restIdealFilterSeries(src, dst, tr, lowHz, highHz, scratchRe, scratchIm, filterMatrix = null) {
  const n = src.length;
  // Fast path: full passband [0, Infinity] leaves signal unchanged.
  if (lowHz <= 0 && !Number.isFinite(highHz)) {
    dst.set(src);
    return;
  }
  if (filterMatrix) {
    applyIdealFilterMatrix(src, dst, filterMatrix);
    return;
  }
  const m = 2 * n;
  let mean = 0;
  for (let t = 0; t < n; t++) {
    const v = src[t];
    mean += v;
    scratchRe[t] = v;
    scratchRe[m - 1 - t] = v;
  }
  mean /= n;
  scratchIm.fill(0);

  fft1d(scratchRe, scratchIm, false);
  const lowBin = lowHz * (tr * m);
  const highBin = highHz * (tr * m);
  for (let k = 0; k < m; k++) {
    const f = k <= m - k ? k : m - k;
    if (f < lowBin || f >= highBin) {
      scratchRe[k] = 0;
      scratchIm[k] = 0;
    }
  }
  fft1d(scratchRe, scratchIm, true);
  const invM = 1 / m;
  for (let t = 0; t < n; t++) {
    dst[t] = scratchRe[t] * invM + mean;
  }
}

// Point-process pseudo-event detection (BOLD_event_vector in hrf_estimation.py).
// Returns Int32Array of 0-based event timepoint indices.
export function detectBoldEvents(dat, thr, k, temporalMask = null, zBuf = null) {
  const n = dat.length;
  const z = zBuf ?? new Float64Array(n);
  if (!temporalMask || temporalMask.length === 0) {
    let sum = 0;
    for (let t = 0; t < n; t++) {
      const v = Number.isFinite(dat[t]) ? dat[t] : 0;
      z[t] = v;
      sum += v;
    }
    const mean = sum / n;
    let sq = 0;
    for (let t = 0; t < n; t++) {
      const d = z[t] - mean;
      sq += d * d;
    }
    const sd = n > 1 ? Math.sqrt(sq / (n - 1)) : 0;
    if (sd > 0) {
      const inv = 1 / sd;
      for (let t = 0; t < n; t++) z[t] = (z[t] - mean) * inv;
    } else {
      z.fill(0);
    }
    const events = [];
    for (let idx = k; idx < n - k; idx++) {
      const val = z[idx];
      if (!(val > thr)) continue;
      let isPeak = true;
      for (let j = idx - k; j < idx; j++) {
        if (!(z[j] < val)) {
          isPeak = false;
          break;
        }
      }
      if (!isPeak) continue;
      for (let j = idx + 1; j <= idx + k; j++) {
        if (!(val > z[j])) {
          isPeak = false;
          break;
        }
      }
      if (isPeak) events.push(idx);
    }
    return Int32Array.from(events);
  }

  // With temporal mask: ddof=0 over kept points, matching rsHRF.
  let sum = 0;
  let count = 0;
  for (let t = 0; t < n; t++) {
    const v = Number.isFinite(dat[t]) ? dat[t] : 0;
    z[t] = v;
    if (temporalMask[t]) {
      sum += v;
      count++;
    }
  }
  const mean = count > 0 ? sum / count : 0;
  let sq = 0;
  for (let t = 0; t < n; t++) {
    if (temporalMask[t]) {
      const d = z[t] - mean;
      sq += d * d;
    }
  }
  let sd = count > 0 ? Math.sqrt(sq / count) : 1;
  if (sd === 0) sd = 1;
  const inv = 1 / sd;
  for (let t = 0; t < n; t++) z[t] = (z[t] - mean) * inv;

  const events = [];
  for (let idx = k; idx < n - k; idx++) {
    if (!temporalMask[idx]) continue;
    const val = z[idx];
    if (!(val > thr)) continue;
    let isPeak = true;
    for (let j = idx - k; j < idx; j++) {
      if (!(z[j] < val)) {
        isPeak = false;
        break;
      }
    }
    if (!isPeak) continue;
    for (let j = idx + 1; j <= idx + k; j++) {
      if (!(val > z[j])) {
        isPeak = false;
        break;
      }
    }
    if (isPeak) events.push(idx);
  }
  return Int32Array.from(events);
}

// Machine epsilon spacing (np.spacing(x)).
function spacing(x) {
  const ax = Math.abs(x);
  if (ax === 0) return Number.MIN_VALUE;
  const exp = Math.floor(Math.log2(ax));
  return 2 ** (exp - 52);
}

// Householder QR with column pivoting (rank-revealing), matching scipy.linalg.qr(X, pivoting=True)
// and regress(y, X) in rsHRF/sFIR/smooth_fir.py.
// X is column-major [col * n + row], y has length n. Writes solution into outBeta (length p).
export function regressQR(y, X, n, p, outBeta, workR, workY, colNorms, perm) {
  workR.set(X.subarray(0, n * p));
  workY.set(y.subarray(0, n));
  for (let j = 0; j < p; j++) {
    perm[j] = j;
    let normSq = 0;
    const off = j * n;
    for (let i = 0; i < n; i++) {
      const v = workR[off + i];
      normSq += v * v;
    }
    colNorms[j] = normSq;
  }

  const m = Math.min(n, p);
  for (let k = 0; k < m; k++) {
    // Pivot: select column >= k with maximum remaining norm^2.
    let bestCol = k;
    let bestNorm = colNorms[k];
    for (let j = k + 1; j < p; j++) {
      if (colNorms[j] > bestNorm) {
        bestNorm = colNorms[j];
        bestCol = j;
      }
    }
    if (bestCol !== k) {
      const tmpPerm = perm[k];
      perm[k] = perm[bestCol];
      perm[bestCol] = tmpPerm;
      const tmpNorm = colNorms[k];
      colNorms[k] = colNorms[bestCol];
      colNorms[bestCol] = tmpNorm;
      const offA = k * n;
      const offB = bestCol * n;
      for (let i = 0; i < n; i++) {
        const tmp = workR[offA + i];
        workR[offA + i] = workR[offB + i];
        workR[offB + i] = tmp;
      }
    }

    const offK = k * n;
    let normSq = 0;
    for (let i = k; i < n; i++) {
      const v = workR[offK + i];
      normSq += v * v;
    }
    const norm = Math.sqrt(normSq);
    if (norm === 0) continue;

    const x0 = workR[offK + k];
    const alpha = x0 >= 0 ? -norm : norm;
    const v0 = x0 - alpha;
    // Store Householder vector implicitly: v[k] = 1, v[i] = workR[offK + i] / v0
    const invV0 = 1 / v0;
    let vNormSq = 1;
    workR[offK + k] = alpha;
    for (let i = k + 1; i < n; i++) {
      const vi = workR[offK + i] * invV0;
      workR[offK + i] = vi;
      vNormSq += vi * vi;
    }
    const tau = 2 / vNormSq;

    // Apply Householder reflector to remaining columns j = k+1 .. p-1.
    for (let j = k + 1; j < p; j++) {
      const offJ = j * n;
      let dot = workR[offJ + k];
      for (let i = k + 1; i < n; i++) dot += workR[offK + i] * workR[offJ + i];
      const scale = tau * dot;
      workR[offJ + k] -= scale;
      for (let i = k + 1; i < n; i++) workR[offJ + i] -= scale * workR[offK + i];
      // Update column norm^2 safely from remaining entries.
      let remSq = 0;
      for (let i = k + 1; i < n; i++) {
        const val = workR[offJ + i];
        remSq += val * val;
      }
      colNorms[j] = remSq;
    }

    // Apply reflector to y.
    let dotY = workY[k];
    for (let i = k + 1; i < n; i++) dotY += workR[offK + i] * workY[i];
    const scaleY = tau * dotY;
    workY[k] -= scaleY;
    for (let i = k + 1; i < n; i++) workY[i] -= scaleY * workR[offK + i];
  }

  // Determine numerical rank matching rsHRF regress().
  const r00 = m > 0 ? Math.abs(workR[0]) : 0;
  let rank = 0;
  if (m === 1) {
    rank = r00 > 0 ? 1 : 0;
  } else if (m > 1) {
    const tol = Math.abs(Math.max(n, p) * spacing(r00));
    for (let k = 0; k < m; k++) {
      if (Math.abs(workR[k * n + k]) > tol) rank++;
    }
  }

  // Back-substitution on top-left rank × rank upper-triangular R.
  outBeta.fill(0);
  for (let i = rank - 1; i >= 0; i--) {
    let sum = workY[i];
    for (let j = i + 1; j < rank; j++) {
      sum -= workR[j * n + i] * workY[j];
    }
    const diag = workR[i * n + i];
    workY[i] = diag !== 0 ? sum / diag : 0;
  }
  for (let i = 0; i < rank; i++) {
    outBeta[perm[i]] = workY[i];
  }
}

// Dense Gaussian elimination with partial pivoting for small p×p linear system A * x = b.
// Modifies A (row-major p×p) and b (length p) in place; returns true on success.
function solveDenseLinear(A, b, p, outX) {
  for (let k = 0; k < p; k++) {
    let pivotRow = k;
    let pivotMax = Math.abs(A[k * p + k]);
    for (let i = k + 1; i < p; i++) {
      const val = Math.abs(A[i * p + k]);
      if (val > pivotMax) {
        pivotMax = val;
        pivotRow = i;
      }
    }
    if (pivotMax < 1e-13) return false;
    if (pivotRow !== k) {
      for (let j = k; j < p; j++) {
        const tmp = A[k * p + j];
        A[k * p + j] = A[pivotRow * p + j];
        A[pivotRow * p + j] = tmp;
      }
      const tmpB = b[k];
      b[k] = b[pivotRow];
      b[pivotRow] = tmpB;
    }
    const diag = A[k * p + k];
    for (let i = k + 1; i < p; i++) {
      const factor = A[i * p + k] / diag;
      if (factor === 0) continue;
      for (let j = k + 1; j < p; j++) {
        A[i * p + j] -= factor * A[k * p + j];
      }
      b[i] -= factor * b[k];
    }
  }
  for (let i = p - 1; i >= 0; i--) {
    let sum = b[i];
    for (let j = i + 1; j < p; j++) sum -= A[i * p + j] * outX[j];
    const val = sum / A[i * p + i];
    if (!Number.isFinite(val)) return false;
    outX[i] = val;
  }
  return true;
}

// One-sided Jacobi SVD minimum-norm least-squares solver for A * x ≈ b.
// A is column-major [col * m + row] (m >= n), b length m; writes solution to outX (length n).
// Matches scipy.linalg.lstsq (LAPACK gelsd rcond = max(m, n) * eps * s_max).
export function lstsqMinNorm(A, b, m, n, outX) {
  // Work on a copy of A columns (becomes U * S) and V = I_n.
  const U = Float64Array.from(A.subarray(0, m * n));
  const V = new Float64Array(n * n);
  for (let j = 0; j < n; j++) V[j * n + j] = 1;

  const maxSweeps = 40;
  for (let sweep = 0; sweep < maxSweeps; sweep++) {
    let converged = true;
    for (let p = 0; p < n - 1; p++) {
      const offP = p * m;
      for (let q = p + 1; q < n; q++) {
        const offQ = q * m;
        let alpha = 0;
        let beta = 0;
        let gamma = 0;
        for (let i = 0; i < m; i++) {
          const up = U[offP + i];
          const uq = U[offQ + i];
          alpha += up * up;
          beta += uq * uq;
          gamma += up * uq;
        }
        if (Math.abs(gamma) <= 1e-15 * Math.sqrt(alpha * beta)) continue;
        converged = false;
        const zeta = (beta - alpha) / (2 * gamma);
        const t = Math.sign(zeta || 1) / (Math.abs(zeta) + Math.sqrt(1 + zeta * zeta));
        const c = 1 / Math.sqrt(1 + t * t);
        const s = c * t;

        for (let i = 0; i < m; i++) {
          const up = U[offP + i];
          const uq = U[offQ + i];
          U[offP + i] = c * up - s * uq;
          U[offQ + i] = s * up + c * uq;
        }
        const vOffP = p * n;
        const vOffQ = q * n;
        for (let i = 0; i < n; i++) {
          const vp = V[vOffP + i];
          const vq = V[vOffQ + i];
          V[vOffP + i] = c * vp - s * vq;
          V[vOffQ + i] = s * vp + c * vq;
        }
      }
    }
    if (converged) break;
  }

  const sigma = new Float64Array(n);
  let sMax = 0;
  for (let j = 0; j < n; j++) {
    const off = j * m;
    let sq = 0;
    for (let i = 0; i < m; i++) sq += U[off + i] * U[off + i];
    const s = Math.sqrt(sq);
    sigma[j] = s;
    if (s > sMax) sMax = s;
  }

  outX.fill(0);
  if (!(sMax > 0)) return;
  const tol = Math.max(m, n) * Number.EPSILON * sMax;
  const coeff = new Float64Array(n);
  for (let j = 0; j < n; j++) {
    const s = sigma[j];
    if (s > tol) {
      const off = j * m;
      let utb = 0;
      for (let i = 0; i < m; i++) utb += U[off + i] * b[i];
      // U[:, j] has norm s, so u_j^T b / s = (U[:, j]^T b) / s^2.
      coeff[j] = utb / (s * s);
    }
  }
  for (let j = 0; j < n; j++) {
    const cj = coeff[j];
    if (cj === 0) continue;
    const vOff = j * n;
    for (let i = 0; i < n; i++) outX[i] += V[vOff + i] * cj;
  }
}

// Invert a small symmetric positive-definite matrix R (p×p row-major) via Gauss-Jordan.
function invertMatrix(R, p) {
  const aug = new Float64Array(p * 2 * p);
  for (let i = 0; i < p; i++) {
    for (let j = 0; j < p; j++) aug[i * 2 * p + j] = R[i * p + j];
    aug[i * 2 * p + p + i] = 1;
  }
  const w = 2 * p;
  for (let k = 0; k < p; k++) {
    let pivotRow = k;
    let pivotMax = Math.abs(aug[k * w + k]);
    for (let i = k + 1; i < p; i++) {
      const val = Math.abs(aug[i * w + k]);
      if (val > pivotMax) {
        pivotMax = val;
        pivotRow = i;
      }
    }
    if (pivotRow !== k) {
      for (let j = 0; j < w; j++) {
        const tmp = aug[k * w + j];
        aug[k * w + j] = aug[pivotRow * w + j];
        aug[pivotRow * w + j] = tmp;
      }
    }
    const diag = aug[k * w + k];
    for (let j = 0; j < w; j++) aug[k * w + j] /= diag;
    for (let i = 0; i < p; i++) {
      if (i === k) continue;
      const f = aug[i * w + k];
      if (f === 0) continue;
      for (let j = 0; j < w; j++) aug[i * w + j] -= f * aug[k * w + j];
    }
  }
  const inv = new Float64Array(p * p);
  for (let i = 0; i < p; i++) {
    for (let j = 0; j < p; j++) inv[i * p + j] = aug[i * w + p + j];
  }
  return inv;
}

// Build Goutte sFIR smoothing penalty matrix sMRI ((nn+1) × (nn+1) row-major).
export function buildSfIRSmoothingPrior(nn, tr) {
  const fwhm = 7;
  const nh = nn - 1;
  const sMRI = new Float64Array((nn + 1) * (nn + 1));
  if (nh <= 0) return sMRI;
  const h = Math.sqrt(1.0 / (fwhm / tr));
  const v = 0.1;
  const R = new Float64Array(nh * nh);
  for (let i = 0; i < nh; i++) {
    for (let j = 0; j < nh; j++) {
      const d = i - j;
      R[i * nh + j] = v * Math.exp((-h * 0.5) * d * d);
    }
  }
  const RI = invertMatrix(R, nh);
  const stride = nn + 1;
  for (let i = 0; i < nh; i++) {
    for (let j = 0; j < nh; j++) {
      sMRI[i * stride + j] = RI[i * nh + j];
    }
  }
  return sMRI;
}

function sampleVariance(arr, len) {
  if (len <= 1) return 0;
  let sum = 0;
  for (let i = 0; i < len; i++) sum += arr[i];
  const mean = sum / len;
  let sq = 0;
  for (let i = 0; i < len; i++) {
    const d = arr[i] - mean;
    sq += d * d;
  }
  return sq / (len - 1);
}

// Reusable scratch workspace for glsco + regressQR (zero per-voxel allocations).
function createGlscoWorkspace(n, p, arLag) {
  const pMax = Math.max(p, arLag, 1);
  return {
    workR: new Float64Array(n * pMax),
    workY: new Float64Array(n),
    colNorms: new Float64Array(pMax),
    perm: new Int32Array(pMax),
    resid: new Float64Array(n),
    betaPrev: new Float64Array(p),
    xAr: new Float64Array(n * Math.max(arLag, 1)),
    yAr: new Float64Array(n),
    arPara: new Float64Array(Math.max(arLag, 1)),
    xMain: new Float64Array(n * p),
    yMain: new Float64Array(n),
    xtx: new Float64Array(p * p),
    xtxCopy: new Float64Array(p * p),
    xty: new Float64Array(p),
    xtyCopy: new Float64Array(p),
  };
}

function solveNormalWithPrior(X, y, n, p, sMRI, outBeta, ws) {
  const { xtx, xtxCopy, xty, xtyCopy } = ws;
  for (let a = 0; a < p; a++) {
    const offA = a * n;
    let sy = 0;
    for (let i = 0; i < n; i++) sy += X[offA + i] * y[i];
    xty[a] = sy;
    xtyCopy[a] = sy;
    for (let b = a; b < p; b++) {
      const offB = b * n;
      let s = 0;
      for (let i = 0; i < n; i++) s += X[offA + i] * X[offB + i];
      const val = s + sMRI[a * p + b];
      xtx[a * p + b] = val;
      xtx[b * p + a] = val;
      xtxCopy[a * p + b] = val;
      xtxCopy[b * p + a] = val;
    }
  }
  if (!solveDenseLinear(xtx, xty, p, outBeta)) {
    // Match rsHRF smooth_fir.py: apply minimum-norm lstsq to the original regularized (X^T X + sMRI) system!
    // xtxCopy is symmetric, so row-major === column-major.
    lstsqMinNorm(xtxCopy, xtyCopy, p, p, outBeta);
  }
}

// Fast Cholesky solver for SPD p×p normal equations A*x = b (A row-major, overwritten with L).
// Returns false if poorly conditioned so caller falls back to rank-revealing QR.
function solveCholesky(A, b, p, outX) {
  let maxDiag = 0;
  for (let i = 0; i < p; i++) {
    const d = A[i * p + i];
    if (d > maxDiag) maxDiag = d;
  }
  if (!(maxDiag > 0)) return false;
  const tol = maxDiag * 1e-11;

  for (let i = 0; i < p; i++) {
    const rowI = i * p;
    for (let j = 0; j < i; j++) {
      const rowJ = j * p;
      let sum = A[rowI + j];
      for (let k = 0; k < j; k++) sum -= A[rowI + k] * A[rowJ + k];
      A[rowI + j] = sum / A[rowJ + j];
    }
    let diag = A[rowI + i];
    for (let k = 0; k < i; k++) {
      const v = A[rowI + k];
      diag -= v * v;
    }
    if (!(diag > tol)) return false;
    A[rowI + i] = Math.sqrt(diag);
  }

  for (let i = 0; i < p; i++) {
    const rowI = i * p;
    let sum = b[i];
    for (let k = 0; k < i; k++) sum -= A[rowI + k] * outX[k];
    outX[i] = sum / A[rowI + i];
  }
  for (let i = p - 1; i >= 0; i--) {
    let sum = outX[i];
    for (let k = i + 1; k < p; k++) sum -= A[k * p + i] * outX[k];
    outX[i] = sum / A[i * p + i];
  }
  return true;
}

function solveOlsFast(X, y, n, p, outBeta, ws, minNormOnSingular = false) {
  // For wider designs (e.g. Fourier/Hanning 8+ cols) or higher conditioning sensitivity,
  // use direct QR (matching scipy.linalg.qr(..., pivoting=True)) or SVD lstsq.
  if (p > 5) {
    if (minNormOnSingular) {
      lstsqMinNorm(X, y, n, p, outBeta);
    } else {
      regressQR(y, X, n, p, outBeta, ws.workR, ws.workY, ws.colNorms, ws.perm);
    }
    return;
  }
  const { xtx, xty } = ws;
  for (let a = 0; a < p; a++) {
    const offA = a * n;
    let sy = 0;
    for (let i = 0; i < n; i++) sy += X[offA + i] * y[i];
    xty[a] = sy;
    for (let b = 0; b <= a; b++) {
      const offB = b * n;
      let s = 0;
      for (let i = 0; i < n; i++) s += X[offA + i] * X[offB + i];
      xtx[a * p + b] = s;
      xtx[b * p + a] = s;
    }
  }
  if (!solveCholesky(xtx, xty, p, outBeta)) {
    if (minNormOnSingular) {
      lstsqMinNorm(X, y, n, p, outBeta);
    } else {
      regressQR(y, X, n, p, outBeta, ws.workR, ws.workY, ws.colNorms, ws.perm);
    }
  }
}

// Cochrane-Orcutt iterated AR(p) feasible GLS matching glsco() in rsHRF/sFIR/smooth_fir.py.
// X is column-major [col * n + row], y length n. Writes coefficients into outBeta, returns resVar.
export function glsco(X, y, n, p, sMRI, arLag, maxIter, outBeta, ws, useLstsqAr0 = false) {
  if (!sMRI) {
    solveOlsFast(X, y, n, p, outBeta, ws, useLstsqAr0 && arLag <= 0);
  } else {
    solveNormalWithPrior(X, y, n, p, sMRI, outBeta, ws);
  }

  const resid = ws.resid;
  for (let i = 0; i < n; i++) {
    let pred = 0;
    for (let j = 0; j < p; j++) pred += X[j * n + i] * outBeta[j];
    resid[i] = y[i] - pred;
  }

  if (arLag <= 0) {
    return sampleVariance(resid, n);
  }

  let maxAbsBeta = 0;
  for (let j = 0; j < p; j++) {
    const a = Math.abs(outBeta[j]);
    if (a > maxAbsBeta) maxAbsBeta = a;
  }
  const maxTol = Math.min(1e-6, maxAbsBeta / 1000);
  const nAr = n - 2 * arLag;
  const nMain = n - arLag;
  if (nAr <= 0 || nMain <= 0) {
    return sampleVariance(resid, n);
  }

  for (let iter = 0; iter < maxIter; iter++) {
    ws.betaPrev.set(outBeta);
    if (arLag === 1) {
      let num = 0;
      let den = 0;
      for (let i = 0; i < nAr; i++) {
        const r0 = resid[i];
        num += r0 * resid[i + 1];
        den += r0 * r0;
      }
      const phi = den > 0 ? num / den : 0;
      for (let j = 0; j < p; j++) {
        const srcOff = j * n;
        const dstOff = j * nMain;
        for (let i = 0; i < nMain; i++) {
          ws.xMain[dstOff + i] = X[srcOff + 1 + i] - phi * X[srcOff + i];
        }
      }
      for (let i = 0; i < nMain; i++) {
        ws.yMain[i] = y[1 + i] - phi * y[i];
      }
    } else {
      for (let m = 0; m < arLag; m++) {
        const colOff = m * nAr;
        const rStart = arLag - m - 1;
        for (let i = 0; i < nAr; i++) ws.xAr[colOff + i] = resid[rStart + i];
      }
      for (let i = 0; i < nAr; i++) ws.yAr[i] = resid[arLag + i];
      regressQR(ws.yAr, ws.xAr, nAr, arLag, ws.arPara, ws.workR, ws.workY, ws.colNorms, ws.perm);

      for (let j = 0; j < p; j++) {
        const srcOff = j * n;
        const dstOff = j * nMain;
        for (let i = 0; i < nMain; i++) {
          let val = X[srcOff + arLag + i];
          for (let m = 0; m < arLag; m++) {
            val -= ws.arPara[m] * X[srcOff + arLag - m - 1 + i];
          }
          ws.xMain[dstOff + i] = val;
        }
      }
      for (let i = 0; i < nMain; i++) {
        let val = y[arLag + i];
        for (let m = 0; m < arLag; m++) {
          val -= ws.arPara[m] * y[arLag - m - 1 + i];
        }
        ws.yMain[i] = val;
      }
    }

    if (!sMRI) {
      solveOlsFast(ws.xMain, ws.yMain, nMain, p, outBeta, ws);
    } else {
      solveNormalWithPrior(ws.xMain, ws.yMain, nMain, p, sMRI, outBeta, ws);
    }

    for (let i = 0; i < nMain; i++) {
      let pred = 0;
      for (let j = 0; j < p; j++) pred += X[j * n + arLag + i] * outBeta[j];
      resid[i] = y[arLag + i] - pred;
    }

    let maxDiff = 0;
    for (let j = 0; j < p; j++) {
      const d = Math.abs(outBeta[j] - ws.betaPrev[j]);
      if (d > maxDiff) maxDiff = d;
    }
    if (maxDiff < maxTol) break;
  }

  return sampleVariance(resid, nMain);
}

// Knee point finder matching rsHRF/processing/knee.py (knee_pt + knee_pt_helper).
export function kneePt(y) {
  const n = y.length;
  if (n === 0) return -1;
  if (n < 3) {
    let minIdx = 0;
    for (let i = 1; i < n; i++) {
      if (y[i] < y[minIdx]) minIdx = i;
    }
    return minIdx;
  }

  const mfwd = new Float64Array(n);
  const bfwd = new Float64Array(n);
  let sxy = 0;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  for (let i = 0; i < n; i++) {
    const xi = i + 1;
    const yi = y[i];
    sxy += xi * yi;
    sx += xi;
    sy += yi;
    sxx += xi * xi;
    const cnt = i + 1;
    const det = cnt * sxx - sx * sx;
    mfwd[i] = det !== 0 ? (cnt * sxy - sx * sy) / det : Number.NaN;
    bfwd[i] = det !== 0 ? -((sx * sxy - sxx * sy) / det) : Number.NaN;
  }

  const mbck = new Float64Array(n);
  const bbck = new Float64Array(n);
  sxy = 0;
  sx = 0;
  sy = 0;
  sxx = 0;
  for (let k = 0; k < n; k++) {
    const idx = n - 1 - k;
    const xi = idx + 1;
    const yi = y[idx];
    sxy += xi * yi;
    sx += xi;
    sy += yi;
    sxx += xi * xi;
    const cnt = k + 1;
    const det = cnt * sxx - sx * sx;
    mbck[idx] = det !== 0 ? (cnt * sxy - sx * sy) / det : Number.NaN;
    bbck[idx] = det !== 0 ? -((sx * sxy - sxx * sy) / det) : Number.NaN;
  }

  let bestLoc = 0;
  let bestErr = Number.POSITIVE_INFINITY;
  for (let breakpt = 1; breakpt < n - 1; breakpt++) {
    let err = 0;
    const mf = mfwd[breakpt];
    const bf = bfwd[breakpt];
    for (let i = 0; i <= breakpt; i++) {
      err += Math.abs(mf * (i + 1) + bf - y[i]);
    }
    const mb = mbck[breakpt];
    const bb = bbck[breakpt];
    for (let i = breakpt; i < n; i++) {
      err += Math.abs(mb * (i + 1) + bb - y[i]);
    }
    if (err < bestErr) {
      bestErr = err;
      bestLoc = breakpt;
    }
  }

  // Fallback to argmin when knee error exceeds 50% of dynamic range.
  // Use a 1e-11 relative tie tolerance (matching O(max_tol^2) for glsco's 1e-6 beta convergence)
  // so mathematically degenerate Fourier microtime lag pairs prefer the first tied lag consistently
  // rather than flipping on floating-point rounding order.
  let minIdx = 0;
  let minVal = y[0];
  let maxVal = y[0];
  for (let i = 1; i < n; i++) {
    if (y[i] < minVal - 1e-11 * Math.max(1, Math.abs(minVal))) {
      minVal = y[i];
      minIdx = i;
    }
    if (y[i] > maxVal) maxVal = y[i];
  }
  const range = Math.abs(maxVal - minVal);
  const ratio = range > 0 ? Math.abs(y[bestLoc] - y[minIdx]) / range : Number.NaN;
  return ratio > 0.5 ? minIdx : bestLoc;
}

// Extract HRF shape parameters [height, timeToPeak, fwhm] matching rsHRF/parameters.py.
export function getHrfParameters(hdrf, dt) {
  const len = hdrf.length;
  let anyNonZero = false;
  for (let i = 0; i < len; i++) {
    if (hdrf[i] !== 0) {
      anyNonZero = true;
      break;
    }
  }
  if (!anyNonZero) return [0, 0, 0];

  const n = Math.trunc(len * 0.8);
  let p = 0;
  let maxAbs = -1;
  for (let i = 0; i < n; i++) {
    const a = Math.abs(hdrf[i]);
    if (a > maxAbs) {
      maxAbs = a;
      p = i;
    }
  }
  let h = hdrf[p];

  const v = new Int8Array(len);
  const halfH = h * 0.5;
  if (h > 0) {
    for (let i = 0; i < len; i++) v[i] = hdrf[i] >= halfH ? 1 : 0;
  } else {
    for (let i = 0; i < len; i++) v[i] = hdrf[i] <= halfH ? 1 : 0;
  }

  let b = 0;
  let minDiff = Number.POSITIVE_INFINITY;
  for (let i = 0; i < len - 1; i++) {
    const d = v[i + 1] - v[i];
    if (d < minDiff) {
      minDiff = d;
      b = i;
    }
  }
  let w = 0;
  for (let i = 0; i <= b; i++) w += v[i];

  let cnt = p - 1;
  while (cnt > 0 && Math.abs(hdrf[cnt + 1] - hdrf[cnt]) < 0.001) {
    h = hdrf[cnt];
    p = cnt;
    cnt--;
  }

  return [h, (p + 1) * dt, w * dt];
}

// Default Fourier Wiener deconvolution matching fourD_rsHRF.py (wiener=False).
export function wienerDeconvFourier(sig, hrf, scratch) {
  const n = sig.length;
  const { hRe, hIm, mRe, mIm } = scratch;
  hRe.fill(0);
  hIm.fill(0);
  const hLen = Math.min(hrf.length, n);
  for (let i = 0; i < hLen; i++) hRe[i] = hrf[i];
  for (let i = 0; i < n; i++) {
    mRe[i] = sig[i];
    mIm[i] = 0;
  }

  fft1d(hRe, hIm, false);
  fft1d(mRe, mIm, false);

  let meanPower = 0;
  for (let k = 0; k < n; k++) {
    meanPower += hRe[k] * hRe[k] + hIm[k] * hIm[k];
  }
  const reg = 0.1 * (meanPower / n);

  for (let k = 0; k < n; k++) {
    const hr = hRe[k];
    const hi = hIm[k];
    const mr = mRe[k];
    const mi = mIm[k];
    const denom = hr * hr + hi * hi + reg;
    if (denom === 0) {
      mRe[k] = 0;
      mIm[k] = 0;
    } else {
      // conj(H) * M / denom = (hr - i hi)(mr + i mi) / denom
      mRe[k] = (hr * mr + hi * mi) / denom;
      mIm[k] = (hr * mi - hi * mr) / denom;
    }
  }
  fft1d(mRe, mIm, true);
  const out = new Float64Array(n);
  const invN = 1 / n;
  for (let i = 0; i < n; i++) out[i] = mRe[i] * invN;
  return out;
}

// 1-level db2 DWT detail coefficients with PyWavelets 'symmetric' half-point boundary extension.
const DB2_DEC_HI = [
  -0.48296291314453416,
  0.8365163037378079,
  -0.2241438680420134,
  -0.12940952255126037,
];

function symIndex(idx, n) {
  // PyWavelets half-point symmetric extension: ... x[1], x[0], x[0], x[1], ..., x[n-1], x[n-1], x[n-2] ...
  if (n <= 1) return 0;
  let k = idx;
  while (k < 0 || k >= n) {
    if (k < 0) k = -k - 1;
    if (k >= n) k = 2 * n - 1 - k;
  }
  return k;
}

function db2MadNoise(x) {
  const n = x.length;
  const nDetail = Math.floor((n + 3) / 2);
  const absDetail = new Float64Array(nDetail);
  for (let i = 0; i < nDetail; i++) {
    // Left pad is F-2 = 2, so extended index offset is 2*i + 3 - m - 2 = 2*i + 1 - m.
    const base = 2 * i + 1;
    const val =
      DB2_DEC_HI[0] * x[symIndex(base, n)] +
      DB2_DEC_HI[1] * x[symIndex(base - 1, n)] +
      DB2_DEC_HI[2] * x[symIndex(base - 2, n)] +
      DB2_DEC_HI[3] * x[symIndex(base - 3, n)];
    absDetail[i] = Math.abs(val);
  }
  absDetail.sort();
  const mid = nDetail >> 1;
  const med = nDetail % 2 === 1 ? absDetail[mid] : 0.5 * (absDetail[mid - 1] + absDetail[mid]);
  return med / 0.6745;
}

// Linear convolution matching scipy.signal.convolve(a, b, mode='same').
function convolveSame(a, b, out) {
  const na = a.length;
  const nb = b.length;
  const start = Math.floor((nb - 1) / 2);
  for (let i = 0; i < na; i++) {
    const fullIdx = i + start;
    const jMin = Math.max(0, fullIdx - (na - 1));
    const jMax = Math.min(nb - 1, fullIdx);
    let acc = 0;
    for (let j = jMin; j <= jMax; j++) {
      acc += a[fullIdx - j] * b[j];
    }
    out[i] = acc;
  }
}

// NumPy-compatible round-half-to-even (banker's rounding) for iterative Wiener smoothing width.
export function roundHalfToEven(x) {
  if (!Number.isFinite(x)) return x;
  const f = Math.floor(x);
  const diff = x - f;
  if (diff > 0.5) return f + 1;
  if (diff < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

// Iterative Wiener deconvolution matching rsHRF/iterative_wiener_deconv.py (Wu 2025-09).
export function iterativeWienerDeconv(yIn, hIn, opts, scratch) {
  const n = yIn.length;
  const tr = opts.TR ?? 1.0;
  const maxIter = opts.deconvMaxIter ?? 50;
  const tol = opts.deconvTol ?? 1e-4;
  const mode = (opts.deconvMode ?? 'rest').toLowerCase();

  let mean = 0;
  let finiteCount = 0;
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(yIn[i])) {
      mean += yIn[i];
      finiteCount++;
    }
  }
  mean = finiteCount > 0 ? mean / finiteCount : 0;

  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) y[i] = yIn[i] - mean;

  const h = new Float64Array(n);
  const nh = Math.min(hIn.length, n);
  for (let i = 0; i < nh; i++) h[i] = hIn[i];

  const fs = 1.0 / tr;
  const nyquist = fs * 0.5;
  let smooth;
  let lowPass;
  if (mode === 'task') {
    smooth = Math.max(roundHalfToEven(2.0 / tr), 2);
    lowPass = Math.min(0.35, 0.9 * nyquist);
  } else {
    smooth = Math.max(roundHalfToEven(4.0 / tr), 3);
    lowPass = Math.min(0.2, 0.8 * nyquist);
  }

  let gaussKernel = null;
  if (smooth > 1) {
    gaussKernel = new Float64Array(smooth);
    const stdVal = (smooth - 1) / 5.0;
    const mid = (smooth - 1) * 0.5;
    let gSum = 0;
    for (let i = 0; i < smooth; i++) {
      const d = (i - mid) / stdVal;
      const gVal = Math.exp(-0.5 * d * d);
      gaussKernel[i] = gVal;
      gSum += gVal;
    }
    for (let i = 0; i < smooth; i++) gaussKernel[i] /= gSum;
  }

  const { hRe, hIm, mRe, mIm } = scratch;
  const Hre = new Float64Array(n);
  const Him = new Float64Array(n);
  const Yre = new Float64Array(n);
  const Yim = new Float64Array(n);
  Hre.set(h);
  Yre.set(y);
  fft1d(Hre, Him, false);
  fft1d(Yre, Yim, false);

  const H2 = new Float64Array(n);
  const Pxx = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    H2[k] = Hre[k] * Hre[k] + Him[k] * Him[k];
    Pxx[k] = Yre[k] * Yre[k] + Yim[k] * Yim[k];
  }

  let xhat = Float64Array.from(y);
  const xhatNew = new Float64Array(n);
  const smoothed = new Float64Array(n);
  const convBuf = new Float64Array(n);
  const residual = new Float64Array(n);
  const PxxNew = new Float64Array(n);

  let sigma = db2MadNoise(y);
  let nf = sigma * sigma * n;
  const invN = 1 / n;

  for (let iter = 0; iter < maxIter; iter++) {
    for (let k = 0; k < n; k++) {
      const pxx = Pxx[k];
      const h2 = H2[k];
      const denom1 = h2 * pxx + nf;
      let mMag2 = 0;
      let pxxy = 0;
      if (denom1 !== 0) {
        const hr = Hre[k];
        const hi = Him[k];
        const yr = Yre[k];
        const yi = Yim[k];
        const scale = pxx / denom1;
        const mr = (hr * yr + hi * yi) * scale;
        const mi = (hr * yi - hi * yr) * scale;
        mMag2 = mr * mr + mi * mi;
        pxxy = (pxx * nf) / denom1;
      }
      const pxxN = pxxy + mMag2;
      PxxNew[k] = pxxN;

      const denom2 = h2 * pxxN + nf;
      if (denom2 !== 0) {
        const wScale = pxxN / denom2;
        const hr = Hre[k];
        const hi = Him[k];
        const yr = Yre[k];
        const yi = Yim[k];
        mRe[k] = (hr * yr + hi * yi) * wScale;
        mIm[k] = (hr * yi - hi * yr) * wScale;
      } else {
        mRe[k] = 0;
        mIm[k] = 0;
      }
    }

    fft1d(mRe, mIm, true);
    for (let i = 0; i < n; i++) xhatNew[i] = mRe[i] * invN;

    if (gaussKernel) {
      convolveSame(xhatNew, gaussKernel, smoothed);
      xhatNew.set(smoothed);
    }

    if (lowPass < nyquist) {
      hRe.set(xhatNew);
      hIm.fill(0);
      fft1d(hRe, hIm, false);
      for (let k = 0; k < n; k++) {
        if ((k / n) * fs > lowPass) {
          hRe[k] = 0;
          hIm[k] = 0;
        }
      }
      fft1d(hRe, hIm, true);
      for (let i = 0; i < n; i++) xhatNew[i] = hRe[i] * invN;
    }

    convolveSame(xhatNew, h, convBuf);
    for (let i = 0; i < n; i++) residual[i] = y[i] - convBuf[i];
    sigma = db2MadNoise(residual);
    nf = sigma * sigma * n;

    let diffSq = 0;
    let normSq = 0;
    for (let i = 0; i < n; i++) {
      const d = xhatNew[i] - xhat[i];
      diffSq += d * d;
      normSq += xhat[i] * xhat[i];
    }
    xhat.set(xhatNew);
    Pxx.set(PxxNew);
    if (normSq > 0 && Math.sqrt(diffSq) / Math.sqrt(normSq) < tol) {
      break;
    }
  }

  return xhat;
}

// Resolve and strictly validate the full parameter set (matching CLI.py + safety limits).
export function resolveParams(rawParams = {}, nobs = null) {
  const p = { ...DEFAULT_PARAMS, ...rawParams };
  if (!ESTIMATION_METHODS.includes(p.estimation)) {
    throw new Error(`Unsupported estimation method: ${p.estimation}`);
  }
  if (!Number.isFinite(p.TR) || p.TR < 0.05 || p.TR > 30) {
    throw new Error('TR must be between 0.05 s and 30 s.');
  }
  if (!Number.isFinite(p.thr) || p.thr <= 0 || p.thr > 10) {
    throw new Error('Event threshold must be greater than 0 (up to 10 SD).');
  }
  if (!Number.isFinite(p.len) || p.len < 4 || p.len > 60) {
    throw new Error('HRF duration must be between 4 s and 60 s.');
  }
  if (!Number.isFinite(p.minOnsetSearch) || !Number.isFinite(p.maxOnsetSearch) || p.minOnsetSearch < 0 || p.maxOnsetSearch < p.minOnsetSearch || p.maxOnsetSearch > 30) {
    throw new Error('Onset search window must satisfy 0 <= min <= max <= 30 s.');
  }
  if (!Number.isFinite(p.passbandLow) || p.passbandLow < 0) {
    throw new Error('Passband high-pass cutoff must be finite and >= 0 Hz.');
  }
  if (Number.isNaN(p.passbandHigh) || p.passbandHigh <= p.passbandLow) {
    throw new Error('Passband low-pass cutoff must exceed high-pass cutoff.');
  }
  const nyquist = 0.5 / p.TR;
  if (p.passbandLow >= nyquist) {
    throw new Error(`Passband high-pass (${p.passbandLow} Hz) must be below Nyquist (${nyquist.toFixed(3)} Hz).`);
  }
  if (Number.isFinite(p.passbandHigh) && p.passbandHigh > nyquist + 1e-12) {
    throw new Error(`Passband low-pass (${p.passbandHigh} Hz) must not exceed Nyquist (${nyquist.toFixed(3)} Hz).`);
  }
  if (!Number.isInteger(p.AR_lag) || p.AR_lag < 0 || p.AR_lag > 5) {
    throw new Error('AR lag must be an integer between 0 and 5.');
  }
  if (!Number.isInteger(p.T) || p.T < 1 || p.T > 16) {
    throw new Error('Microtime resolution T must be an integer between 1 and 16.');
  }
  if (!Number.isInteger(p.T0) || p.T0 < 1 || p.T0 > p.T) {
    throw new Error('Reference microtime bin T0 must be an integer between 1 and T.');
  }
  if (!Number.isInteger(p.order) || p.order < 1 || p.order > 8) {
    throw new Error('Basis order must be an integer between 1 and 8.');
  }
  if (!Number.isInteger(p.TD_DD) || p.TD_DD < 0 || p.TD_DD > 2) {
    throw new Error('Canonical derivative setting (TD_DD) must be 0, 1, or 2.');
  }
  if (p.localK != null && (!Number.isInteger(p.localK) || p.localK < 1 || p.localK > 10)) {
    throw new Error('Local peak width localK must be an integer between 1 and 10.');
  }
  if (!Number.isInteger(p.deconvMaxIter) || p.deconvMaxIter < 1 || p.deconvMaxIter > 500) {
    throw new Error('Deconvolution max iterations must be an integer between 1 and 500.');
  }
  if (!Number.isFinite(p.deconvTol) || p.deconvTol <= 0) {
    throw new Error('Deconvolution convergence tolerance must be positive.');
  }
  if (p.deconvMode !== 'rest' && p.deconvMode !== 'task') {
    throw new Error(`Unsupported deconvolution preset: ${p.deconvMode}`);
  }

  const isFir = p.estimation === 'sFIR' || p.estimation === 'FIR';
  if (isFir) {
    const nn = Math.floor(p.len / p.TR);
    if (nn < 2) {
      throw new Error(`FIR/sFIR requires at least 2 time bins (HRF length ${p.len} s / TR ${p.TR} s = ${nn}). Increase HRF length or decrease TR.`);
    }
  }

  const T = isFir ? 1 : p.T;
  const T0 = isFir ? 1 : p.T0;
  const dt = p.TR / T;
  const lagStart = Math.trunc(p.minOnsetSearch / dt);
  const lagEnd = Math.trunc(p.maxOnsetSearch / dt);
  const lag = [];
  for (let l = lagStart; l <= lagEnd; l++) lag.push(l);
  if (lag.length === 0) lag.push(lagStart);

  const localK = p.localK == null ? (p.TR <= 2 ? 1 : 2) : p.localK;

  if (nobs != null) {
    const nBasisEst = isFir
      ? Math.floor(p.len / p.TR)
      : p.estimation === 'canon2dd'
        ? p.TD_DD + 1
        : p.estimation === 'gamma'
          ? p.order
          : 2 * p.order + 1;
    const minObsAr = 2 * p.AR_lag + nBasisEst + 2;
    if (nobs < minObsAr) {
      throw new Error(`Too few timepoints (${nobs}) for ${p.estimation} with AR(${p.AR_lag}); at least ${minObsAr} volumes are required.`);
    }
    const hrfTrLen = Math.floor(p.len / p.TR) + (isFir ? 0 : 1);
    if (nobs < hrfTrLen) {
      throw new Error(`Time-series length (${nobs} volumes, ${(nobs * p.TR).toFixed(1)} s) is shorter than the HRF kernel (${p.len} s). Reduce HRF length or use a longer run.`);
    }
    if (p.passbandLow > 0 || Number.isFinite(p.passbandHigh)) {
      const m = 2 * nobs;
      const lowBin = p.passbandLow * (p.TR * m);
      const highBin = p.passbandHigh * (p.TR * m);
      let keptBins = 0;
      // Exclude k = 0 (DC bin) so a DC-only passband cannot pass validation.
      for (let k = 1; k < m; k++) {
        const f = k <= m - k ? k : m - k;
        if (f >= lowBin && f < highBin) keptBins++;
      }
      if (keptBins === 0) {
        throw new Error(`Passband [${p.passbandLow}, ${p.passbandHigh}] Hz keeps zero non-DC frequency bins for ${nobs} volumes at TR ${p.TR} s.`);
      }
    }
  }

  return {
    ...p,
    T,
    T0,
    dt,
    lag: Int32Array.from(lag),
    localK,
    isFir,
  };
}

// Estimate HRF and deconvolved BOLD for an active-voxel matrix.
// `seriesByVoxel` is an array or flat Float64Array of shape [nActive * nobs] (each voxel contiguous in time).
export function runRsHrfMatrix({
  seriesByVoxel,
  nobs,
  nActive,
  params: rawParams,
  temporalMask = null,
  onProgress = null,
  signal = null,
}) {
  const para = resolveParams(rawParams, nobs);
  if (temporalMask && temporalMask.length > 0 && temporalMask.length !== nobs) {
    throw new Error(`Temporal mask length (${temporalMask.length}) does not match timepoints (${nobs}).`);
  }

  const isFir = para.isFir;
  const bf = isFir ? null : getBasisFunctions(para);
  const nBasis = isFir ? Math.floor(para.len / para.TR) : bf.length;
  const hrfLen = isFir ? nBasis : bf[0].length;
  const nCols = nBasis + 1; // basis or FIR taps + intercept
  const sMRI = para.estimation === 'sFIR' ? buildSfIRSmoothingPrior(nBasis, para.TR) : null;
  const resampleFilter = para.T > 1 ? buildResamplePolyFilter(para.T) : null;
  const hrfTrLen = para.T > 1 ? Math.ceil(hrfLen / para.T) : hrfLen;

  const height = new Float32Array(nActive);
  const timeToPeak = new Float32Array(nActive);
  const fwhm = new Float32Array(nActive);
  const eventCount = new Float32Array(nActive);
  const bestLags = new Int32Array(nActive);
  const hrfCurves = new Float32Array(nActive * hrfLen);
  const hrfTrCurves = new Float32Array(nActive * hrfTrLen);
  const boldFiltered = new Float32Array(nActive * nobs);
  const boldDeconv = new Float32Array(nActive * nobs);
  const eventsByVoxel = new Array(nActive);

  // Reusable per-voxel scratch buffers (zero GC pressure inside the voxel loop).
  const zRaw = new Float64Array(nobs);
  const sigFiltered = new Float64Array(nobs);
  const sigDeconv = new Float64Array(nobs);
  const filterRe = new Float64Array(2 * nobs);
  const filterIm = new Float64Array(2 * nobs);
  const eventZBuf = new Float64Array(nobs);
  const deconvScratch = {
    hRe: new Float64Array(nobs),
    hIm: new Float64Array(nobs),
    mRe: new Float64Array(nobs),
    mIm: new Float64Array(nobs),
  };

  const nLag = para.lag.length;
  const X = new Float64Array(nobs * nCols);
  const erm = new Float64Array(nLag);
  const betaByLag = new Float64Array(nLag * nCols);
  const betaTmp = new Float64Array(nCols);
  const hrfTmp = new Float64Array(hrfLen);
  const ws = createGlscoWorkspace(nobs, nCols, para.AR_lag);

  const T = para.T;
  const T0Minus1 = para.T0 - 1;
  const maxMicro = nobs * T;
  const progressStep = Math.max(1, Math.floor(nActive / 100));
  const filterMatMain = buildIdealFilterMatrix(nobs, para.TR, para.passbandLow, para.passbandHigh);
  const filterMatDeconv = buildIdealFilterMatrix(nobs, para.TR, para.passbandDeconvLow, para.passbandDeconvHigh);

  for (let v = 0; v < nActive; v++) {
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');

    const rawSlice = seriesByVoxel.subarray(v * nobs, (v + 1) * nobs);
    zscoreSeries(rawSlice, zRaw);
    // Match fourD_rsHRF.py where rest_IdealFilter mutates bold_sig in place:
    // passband_deconvolve is applied first, then passband is applied in place to the same array.
    restIdealFilterSeries(zRaw, sigDeconv, para.TR, para.passbandDeconvLow, para.passbandDeconvHigh, filterRe, filterIm, filterMatDeconv);
    restIdealFilterSeries(sigDeconv, sigFiltered, para.TR, para.passbandLow, para.passbandHigh, filterRe, filterIm, filterMatMain);
    sigDeconv.set(sigFiltered);

    const events = detectBoldEvents(sigFiltered, para.thr, para.localK, temporalMask, eventZBuf);
    eventsByVoxel[v] = events;
    eventCount[v] = events.length;

    if (isFir) {
      // FIR / sFIR estimation across onset lags.
      for (let li = 0; li < nLag; li++) {
        const lagVal = para.lag[li];
        let hasShifted = false;
        X.fill(0);
        // Set intercept column (last column).
        X.fill(1, nBasis * nobs, (nBasis + 1) * nobs);
        for (let ei = 0; ei < events.length; ei++) {
          const r = events[ei] - lagVal;
          if (r >= 0) {
            hasShifted = true;
            // Toeplitz structure: X[row, col] = design[row - col] for row >= col.
            const maxCol = Math.min(nBasis, nobs - r);
            for (let c = 0; c < maxCol; c++) {
              X[c * nobs + r + c] = 1;
            }
          }
        }
        if (!hasShifted) {
          erm[li] = Number.POSITIVE_INFINITY;
          betaByLag.fill(0, li * nCols, (li + 1) * nCols);
        } else {
          const useLstsqAr0 = para.estimation === 'FIR';
          const resVar = glsco(X, sigFiltered, nobs, nCols, sMRI, para.AR_lag, 20, betaTmp, ws, useLstsqAr0);
          erm[li] = resVar;
          betaByLag.set(betaTmp, li * nCols);
        }
      }
      if (events.length === 0) {
        bestLags[v] = -1;
        hrfTmp.fill(0);
      } else {
        let idx = kneePt(erm);
        if (idx === nLag - 1 && nLag > 1) idx -= 1;
        const chosen = nLag > 1 ? idx + 1 : 0;
        bestLags[v] = para.lag[chosen];
        const bOff = chosen * nCols;
        for (let i = 0; i < hrfLen; i++) hrfTmp[i] = betaByLag[bOff + i];
      }
    } else {
      if (events.length === 0) {
        bestLags[v] = -1;
        hrfTmp.fill(0);
      } else {
        // Basis set estimation (canon2dd / gamma / fourier / hanning) via sparse event convolution.
        for (let li = 0; li < nLag; li++) {
          const lagVal = para.lag[li];
          X.fill(0);
          X.fill(1, nBasis * nobs, (nBasis + 1) * nobs);

          // Microtime shifted event positions: mPos = eventIdx * T - lagVal (if >= 0).
          // Sampling at acquisition times t * T + T0Minus1 => bf index = (t * T + T0Minus1) - mPos.
          for (let ei = 0; ei < events.length; ei++) {
            const mPos = events[ei] * T - lagVal;
            if (mPos < 0 || mPos >= maxMicro) continue;
            const tMin = Math.max(0, Math.ceil((mPos - T0Minus1) / T));
            const tMax = Math.min(nobs - 1, Math.floor((mPos + hrfLen - 1 - T0Minus1) / T));
            for (let t = tMin; t <= tMax; t++) {
              const bIdx = t * T + T0Minus1 - mPos;
              for (let pIdx = 0; pIdx < nBasis; pIdx++) {
                X[pIdx * nobs + t] += bf[pIdx][bIdx];
              }
            }
          }

          const resVar = glsco(X, sigFiltered, nobs, nCols, null, para.AR_lag, 20, betaTmp, ws);
          erm[li] = resVar;
          betaByLag.set(betaTmp, li * nCols);
        }

        let idx = kneePt(erm);
        if (idx === nLag - 1 && nLag > 1) idx -= 1;
        const chosen = nLag > 1 ? idx + 1 : 0;
        bestLags[v] = para.lag[chosen];
        const bOff = chosen * nCols;

        hrfTmp.fill(0);
        for (let pIdx = 0; pIdx < nBasis; pIdx++) {
          const coeff = betaByLag[bOff + pIdx];
          const col = bf[pIdx];
          for (let i = 0; i < hrfLen; i++) hrfTmp[i] += coeff * col[i];
        }
      }
    }

    const [hVal, t2pVal, fwhmVal] = getHrfParameters(hrfTmp, para.dt);
    height[v] = hVal;
    timeToPeak[v] = t2pVal;
    fwhm[v] = fwhmVal;
    hrfCurves.set(hrfTmp, v * hrfLen);

    const hrfTr = para.T > 1 ? resamplePolyDown(hrfTmp, para.T, resampleFilter) : hrfTmp;
    hrfTrCurves.set(hrfTr, v * hrfTrLen);

    const deconv = para.wiener
      ? iterativeWienerDeconv(sigDeconv, hrfTr, para, deconvScratch)
      : wienerDeconvFourier(sigDeconv, hrfTr, deconvScratch);

    const tOff = v * nobs;
    for (let t = 0; t < nobs; t++) {
      boldFiltered[tOff + t] = sigFiltered[t];
      boldDeconv[tOff + t] = deconv[t];
    }

    if (onProgress && (v % progressStep === 0 || v === nActive - 1)) {
      onProgress((v + 1) / nActive, v + 1, nActive);
    }
  }

  return {
    params: para,
    nobs,
    nActive,
    hrfLen,
    hrfTrLen,
    height,
    timeToPeak,
    fwhm,
    eventCount,
    bestLags,
    hrfCurves,
    hrfTrCurves,
    boldFiltered,
    boldDeconv,
    eventsByVoxel,
  };
}

// Parse a single delimited row with RFC-4180 quote support (preserving empty fields).
function parseDelimitedRow(line, delimiter) {
  if (delimiter === 'whitespace') {
    return line.trim().split(/\s+/);
  }
  const fields = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"' && cur.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      fields.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (inQuotes) throw new Error('Unterminated quoted field in time-series file.');
  fields.push(cur.trim());
  return fields;
}

// Parse TSV / CSV / whitespace-delimited ROI time-series text.
// Preserves empty fields, rejects ragged widths and missing numeric cells,
// and detects constant columns directly via min === max (immune to float drift).
export function parseTimeSeriesText(text) {
  const splitLines = text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n');

  let startLine = 0;
  while (
    startLine < splitLines.length &&
    (splitLines[startLine] === '' || splitLines[startLine].trimStart().startsWith('#'))
  ) {
    startLine++;
  }
  let endLine = splitLines.length;
  while (endLine > startLine && splitLines[endLine - 1] === '') {
    endLine--;
  }

  const rawLines = [];
  for (let i = startLine; i < endLine; i++) {
    if (splitLines[i].trimStart().startsWith('#')) continue;
    rawLines.push(splitLines[i]);
  }

  if (rawLines.length < 4) {
    throw new Error('Time-series file must contain at least 4 timepoints.');
  }

  const firstLine = rawLines[0];
  let delimiter = 'whitespace';
  if (firstLine.includes('\t')) delimiter = '\t';
  else if (firstLine.includes(',')) delimiter = ',';

  const firstTokens = parseDelimitedRow(firstLine, delimiter);
  const firstNonEmpty = firstTokens.filter((tok) => tok !== '');
  if (firstNonEmpty.length === 0) {
    throw new Error('Time-series file first row is empty.');
  }
  const firstHasEmpty = firstNonEmpty.length < firstTokens.length;
  const firstAllNonEmptyNumeric = firstNonEmpty.every((tok) => Number.isFinite(Number(tok)));
  if (firstAllNonEmptyNumeric && firstHasEmpty) {
    throw new Error('Missing value in row 1 of numeric time-series file.');
  }
  const firstRowNumeric = firstAllNonEmptyNumeric && !firstHasEmpty;

  let labels;
  let dataStart;
  if (firstRowNumeric) {
    labels = firstTokens.map((_, i) => `ROI_${i + 1}`);
    dataStart = 0;
  } else {
    labels = firstTokens.map((tok, i) => (tok.length > 0 ? tok : `ROI_${i + 1}`));
    dataStart = 1;
  }

  const nCols = labels.length;
  const nobs = rawLines.length - dataStart;
  if (nCols === 0 || nobs < 4) {
    throw new Error('Time-series table must have at least 1 numeric column and 4 rows.');
  }

  const seriesByCol = new Float64Array(nCols * nobs);
  for (let t = 0; t < nobs; t++) {
    const tokens = parseDelimitedRow(rawLines[dataStart + t], delimiter);
    if (tokens.length !== nCols) {
      throw new Error(`Row ${t + 1} has ${tokens.length} columns; expected ${nCols}.`);
    }
    for (let c = 0; c < nCols; c++) {
      const tok = tokens[c];
      if (tok === '') {
        throw new Error(`Missing value at row ${t + 1}, column ${c + 1} (${labels[c]}).`);
      }
      const val = Number(tok);
      if (!Number.isFinite(val)) {
        throw new Error(`Non-numeric value "${tok}" at row ${t + 1}, column ${c + 1}.`);
      }
      seriesByCol[c * nobs + t] = val;
    }
  }

  // Detect constant columns directly (min === max) so repeated values like 0.1 are never misclassified.
  const activeCols = [];
  for (let c = 0; c < nCols; c++) {
    const off = c * nobs;
    let minVal = seriesByCol[off];
    let maxVal = minVal;
    for (let t = 1; t < nobs; t++) {
      const v = seriesByCol[off + t];
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
    if (maxVal > minVal) activeCols.push(c);
  }

  if (activeCols.length === 0) {
    throw new Error('All columns in the time-series file are constant.');
  }

  return {
    labels,
    nobs,
    nCols,
    seriesByCol,
    activeCols: Int32Array.from(activeCols),
  };
}

// Parse a temporal mask text (0s and 1s separated by whitespace, commas, or semicolons).
export function parseTemporalMaskText(text) {
  const mask = [];
  for (const ch of text) {
    if (ch === '0') mask.push(0);
    else if (ch === '1') mask.push(1);
    else if (!/\s|,|;/.test(ch)) {
      throw new Error(`Invalid character "${ch}" in temporal mask; expected 0s and 1s.`);
    }
  }
  return Uint8Array.from(mask);
}

// Summarize finite positive/nonzero distribution for reporting.
export function summarizeArray(arr) {
  let count = 0;
  let sum = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  const vals = [];
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (!Number.isFinite(v)) continue;
    count++;
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
    vals.push(v);
  }
  if (count === 0) return { count: 0, mean: 0, median: 0, sd: 0, min: 0, max: 0 };
  const mean = sum / count;
  let sq = 0;
  for (let i = 0; i < count; i++) {
    const d = vals[i] - mean;
    sq += d * d;
  }
  const sd = count > 1 ? Math.sqrt(sq / (count - 1)) : 0;
  vals.sort((a, b) => a - b);
  const mid = count >> 1;
  const median = count % 2 === 1 ? vals[mid] : 0.5 * (vals[mid - 1] + vals[mid]);
  return { count, mean, median, sd, min, max };
}
