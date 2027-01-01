// Zero-phase noncausal frequency-domain filtering (trapezoidal / brickwall),
// polynomial detrending, windowing, and correlation normalization matching
// rapidtide.filter and rapidtide.miscmath. Pure ESM, zero DOM dependencies.

import { fft, nextPow2, optFftLen } from "./fft.js";

const TWO_PI = 2 * Math.PI;

/**
 * Standard physiological filter bands matching rapidtide.filter.getfilterbandfreqs.
 */
export function getFilterBandFreqs(band, transitionFrac = 0.05) {
  let lowerpass;
  let upperpass;
  let lowerstop;
  let upperstop;
  switch (band) {
    case "vlf":
      lowerpass = 0.0;
      upperpass = 0.009;
      lowerstop = 0.0;
      upperstop = upperpass * (1 + transitionFrac);
      break;
    case "lfo":
      lowerpass = 0.01;
      upperpass = 0.15;
      lowerstop = lowerpass * (1 - transitionFrac);
      upperstop = upperpass * (1 + transitionFrac);
      break;
    case "lfo_legacy":
      lowerpass = 0.01;
      upperpass = 0.15;
      lowerstop = 0.009;
      upperstop = 0.2;
      break;
    case "lfo_tight":
      lowerpass = 0.01;
      upperpass = 0.10;
      lowerstop = lowerpass * (1 - transitionFrac);
      upperstop = upperpass * (1 + transitionFrac);
      break;
    case "resp":
      lowerpass = 0.2;
      upperpass = 0.5;
      lowerstop = lowerpass * (1 - transitionFrac);
      upperstop = upperpass * (1 + transitionFrac);
      break;
    case "cardiac":
      lowerpass = 0.66;
      upperpass = 3.0;
      lowerstop = lowerpass * (1 - transitionFrac);
      upperstop = upperpass * (1 + transitionFrac);
      break;
    case "None":
      lowerpass = 0.0;
      upperpass = 1e20;
      lowerstop = 0.0;
      upperstop = 1e20;
      break;
    default:
      throw new Error(`Unknown filter band: ${band}`);
  }
  return { lowerstop, lowerpass, upperpass, upperstop };
}

/**
 * Pad a 1D vector on both ends (supports symmetric padlen or asymmetric padLeft/padRight
 * so odd lengths can still hit fast radix-2 FFT sizes without Bluestein overhead).
 */
export function padVec(data, padLeft = 20, padtype = "reflect", padRight = padLeft) {
  const n = data.length;
  const pL = Math.min(Math.max(0, padLeft), n);
  const pR = Math.min(Math.max(0, padRight), n);
  if (pL === 0 && pR === 0) return Float64Array.from(data);
  const out = new Float64Array(n + pL + pR);

  if (padtype === "reflect") {
    for (let i = 0; i < pL; i += 1) {
      out[i] = data[pL - 1 - i];
    }
    for (let i = 0; i < n; i += 1) {
      out[pL + i] = data[i];
    }
    for (let i = 0; i < pR; i += 1) {
      out[pL + n + i] = data[n - 1 - i];
    }
  } else if (padtype === "zero") {
    for (let i = 0; i < n; i += 1) out[pL + i] = data[i];
  } else if (padtype === "constant") {
    const first = data[0];
    const last = data[n - 1];
    for (let i = 0; i < pL; i += 1) out[i] = first;
    for (let i = 0; i < n; i += 1) out[pL + i] = data[i];
    for (let i = 0; i < pR; i += 1) out[pL + n + i] = last;
  } else if (padtype === "cyclic") {
    for (let i = 0; i < pL; i += 1) out[i] = data[n - pL + i];
    for (let i = 0; i < n; i += 1) out[pL + i] = data[i];
    for (let i = 0; i < pR; i += 1) out[pL + n + i] = data[i];
  } else {
    throw new Error(`Unsupported padtype: ${padtype}`);
  }
  return out;
}

export function unpadVec(data, padLeft, padRight = padLeft) {
  if (padLeft <= 0 && padRight <= 0) return Float64Array.from(data);
  return data.subarray(padLeft, data.length - padRight).slice();
}

/** Low-pass frequency-domain transfer function (Hermitian-symmetric trapezoidal or brickwall). */
export function getLpTransferFunc(fs, length, upperpass, upperstop = null, type = "trapezoidal") {
  const tf = new Float64Array(length);
  const uStop = type === "trapezoidal" ? (upperstop == null ? upperpass * 1.05 : upperstop) : upperpass;
  const half = Math.floor(length / 2);
  const df = fs / length;

  for (let k = 0; k <= half; k += 1) {
    const f = k * df;
    let gain;
    if (type === "brickwall" || uStop <= upperpass) {
      gain = f <= upperpass ? 1.0 : 0.0;
    } else if (f <= upperpass) {
      gain = 1.0;
    } else if (f >= uStop) {
      gain = 0.0;
    } else {
      gain = (uStop - f) / (uStop - upperpass);
    }
    tf[k] = gain;
    if (k > 0) {
      const mirror = length - k;
      if (mirror !== k) tf[mirror] = gain;
    }
  }
  return tf;
}

/** High-pass frequency-domain transfer function (1 - LP). */
export function getHpTransferFunc(fs, length, lowerstop, lowerpass, type = "trapezoidal") {
  const lp =
    type === "trapezoidal"
      ? getLpTransferFunc(fs, length, lowerstop, lowerpass, type)
      : getLpTransferFunc(fs, length, lowerpass, null, type);
  const hp = new Float64Array(length);
  for (let i = 0; i < length; i += 1) hp[i] = 1.0 - lp[i];
  return hp;
}

/**
 * Zero-phase noncausal bandpass / lowpass / highpass FFT filter.
 * Matches rapidtide.filter.NoncausalFilter with transferfunc='trapezoidal'|'brickwall'.
 */
export class NoncausalFilter {
  constructor({
    filtertype = "lfo",
    transitionFrac = 0.05,
    transferfunc = "trapezoidal",
    lowerpass = null,
    upperpass = null,
    lowerstop = null,
    upperstop = null,
    correctfreq = true,
    padtime = 30.0,
    padtype = "reflect",
  } = {}) {
    this.filtertype = filtertype;
    this.transitionFrac = transitionFrac;
    this.transferfunc = transferfunc;
    this.correctfreq = correctfreq;
    this.padtime = padtime;
    this.padtype = padtype;
    this._planCache = new Map();

    if (filtertype === "arb") {
      const lp = lowerpass ?? 0.01;
      const up = upperpass ?? 0.15;
      if (!Number.isFinite(lp) || !Number.isFinite(up) || lp < 0 || up <= 0 || lp >= up) {
        throw new Error(`Invalid custom filter passband [${lp}, ${up}] Hz.`);
      }
      this.lowerpass = lp;
      this.upperpass = up;
      this.lowerstop = lowerstop ?? this.lowerpass * (1 - transitionFrac);
      this.upperstop = upperstop ?? this.upperpass * (1 + transitionFrac);
    } else {
      const freqs = getFilterBandFreqs(filtertype, transitionFrac);
      this.lowerstop = freqs.lowerstop;
      this.lowerpass = freqs.lowerpass;
      this.upperpass = freqs.upperpass;
      this.upperstop = freqs.upperstop;
    }
  }

  /**
   * Validate this filter against both the native acquisition sampling rate/duration
   * and the oversampled correlation grid, rejecting bands wholly above Nyquist, below
   * the fundamental frequency, or lacking >= 2 active discrete positive frequency bins.
   */
  validateForSampling(nativeFs, nativeLen, oversampFs = nativeFs, osLen = nativeLen) {
    if (this.filtertype === "None") {
      return { lowerpass: 0, upperpass: 0.5 * nativeFs, lowerstop: 0, upperstop: 0.5 * nativeFs };
    }
    const nyquist = 0.5 * nativeFs;
    const lowestFreq = (2.0 * nativeFs) / nativeLen;

    if (this.lowerpass > 0 && this.lowerpass >= nyquist) {
      throw new Error(
        `Filter band "${this.filtertype}" (low cutoff ${this.lowerpass.toFixed(4)} Hz) cannot be represented at Nyquist ${nyquist.toFixed(4)} Hz (TR ${(1 / nativeFs).toFixed(2)} s).`,
      );
    }
    if (this.upperpass > 0 && this.upperpass <= lowestFreq) {
      throw new Error(
        `Filter band "${this.filtertype}" (high cutoff ${this.upperpass.toFixed(4)} Hz) is below the minimum resolvable frequency ${lowestFreq.toFixed(4)} Hz for ${nativeLen} volumes at TR ${(1 / nativeFs).toFixed(2)} s.`,
      );
    }

    const plan = this.getPlan(nativeFs, nativeLen);
    if (plan.lowerpass > 0 && plan.upperpass > 0 && plan.lowerpass >= plan.upperpass) {
      throw new Error(
        `Filter band "${this.filtertype}" collapses to an empty passband [${plan.lowerpass.toFixed(4)}, ${plan.upperpass.toFixed(4)}] Hz for this scan.`,
      );
    }

    // Verify discrete frequency-bin support at native, native-padded, and oversampled-padded resolutions
    const nativeDf = nativeFs / nativeLen;
    const nativeHalf = Math.floor(nativeLen / 2);
    let nativeBinsInBand = 0;
    for (let k = 1; k <= nativeHalf; k += 1) {
      const f = k * nativeDf;
      if (f >= plan.lowerstop && f <= plan.upperstop) nativeBinsInBand += 1;
    }
    const countActiveBins = (p) => {
      const half = Math.floor(p.fftLen / 2);
      let active = 0;
      for (let k = 1; k <= half; k += 1) {
        if (p.tf[k] >= 0.5) active += 1;
      }
      return active;
    };
    const activeNativePadded = countActiveBins(plan);
    const activeOversampPadded =
      oversampFs !== nativeFs || osLen !== nativeLen
        ? countActiveBins(this.getPlan(oversampFs, osLen))
        : activeNativePadded;

    if (nativeBinsInBand < 1 || activeNativePadded < 2 || activeOversampPadded < 2) {
      throw new Error(
        `Filter band "${this.filtertype}" [${plan.lowerpass.toFixed(4)}, ${plan.upperpass.toFixed(4)}] Hz has insufficient discrete frequency-bin support for ${nativeLen} volumes at TR ${(1 / nativeFs).toFixed(2)} s.`,
      );
    }
    return {
      lowerstop: plan.lowerstop,
      lowerpass: plan.lowerpass,
      upperpass: plan.upperpass,
      upperstop: plan.upperstop,
    };
  }

  getPlan(fs, dataLen) {
    const key = `${fs.toFixed(6)}_${dataLen}`;
    let plan = this._planCache.get(key);
    if (plan) return plan;

    const nyquist = 0.5 * fs;
    const lowestFreq = (2.0 * fs) / dataLen;

    let lp = this.lowerpass;
    let ls = this.lowerstop;
    let up = this.upperpass;
    let us = this.upperstop;

    if (up >= nyquist) {
      if (this.correctfreq) up = nyquist;
      else throw new Error(`Filter upperpass ${up} exceeds Nyquist ${nyquist}`);
    }
    if (us > nyquist) {
      if (this.correctfreq) us = nyquist;
      else throw new Error(`Filter upperstop ${us} exceeds Nyquist ${nyquist}`);
    }
    if (lp > 0 && lp < lowestFreq) {
      if (this.correctfreq) lp = lowestFreq;
      else throw new Error(`Filter lowerpass ${lp} is below minimum frequency ${lowestFreq}`);
    }
    if (ls > 0 && ls < lowestFreq) {
      if (this.correctfreq) ls = lowestFreq;
      else throw new Error(`Filter lowerstop ${ls} is below minimum frequency ${lowestFreq}`);
    }
    if (lp > 0 && up > 0 && lp >= up) {
      throw new Error(
        `Filter band "${this.filtertype}" is invalid for sampling rate ${fs.toFixed(3)} Hz and length ${dataLen}: clamped passband [${lp.toFixed(4)}, ${up.toFixed(4)}] Hz is empty.`,
      );
    }

    let rawPadLen = this.padtime < 0 ? Math.floor(dataLen / 2) : Math.floor(this.padtime * fs);
    rawPadLen = Math.min(rawPadLen, dataLen);
    // Prefer radix-2 FFT length (allowing 1-sample asymmetric pad for odd lengths) for 10x faster FFT.
    const pow2Len = nextPow2(dataLen + 2 * rawPadLen);
    let fftLen;
    let padLeft;
    let padRight;
    if (Math.ceil((pow2Len - dataLen) / 2) <= dataLen) {
      fftLen = pow2Len;
      padLeft = Math.floor((pow2Len - dataLen) / 2);
      padRight = pow2Len - dataLen - padLeft;
    } else {
      fftLen = optFftLen(dataLen, rawPadLen);
      padLeft = Math.floor((fftLen - dataLen) / 2);
      padRight = fftLen - dataLen - padLeft;
      if (padRight > dataLen) {
        padLeft = dataLen;
        padRight = dataLen;
        fftLen = dataLen + 2 * dataLen;
      }
    }

    let tf;
    if (lp <= 0) {
      tf = getLpTransferFunc(fs, fftLen, up, us, this.transferfunc);
    } else if (up >= nyquist || up <= 0) {
      tf = getHpTransferFunc(fs, fftLen, ls, lp, this.transferfunc);
    } else {
      const lptf = getLpTransferFunc(fs, fftLen, up, us, this.transferfunc);
      const hptf = getHpTransferFunc(fs, fftLen, ls, lp, this.transferfunc);
      tf = new Float64Array(fftLen);
      for (let i = 0; i < fftLen; i += 1) tf[i] = lptf[i] * hptf[i];
    }

    plan = {
      fftLen,
      padLeft,
      padRight,
      tf,
      lowerstop: ls,
      lowerpass: lp,
      upperpass: up,
      upperstop: us,
      re: new Float64Array(fftLen),
      im: new Float64Array(fftLen),
    };
    this._planCache.set(key, plan);
    return plan;
  }

  apply(fs, data) {
    if (this.filtertype === "None") return Float64Array.from(data);
    const plan = this.getPlan(fs, data.length);
    const padded = padVec(data, plan.padLeft, this.padtype, plan.padRight);
    const { re, im, tf, fftLen, padLeft, padRight } = plan;
    re.set(padded);
    im.fill(0);
    fft(re, im, false);
    for (let i = 0; i < fftLen; i += 1) {
      re[i] *= tf[i];
      im[i] *= tf[i];
    }
    fft(re, im, true);
    return unpadVec(re, padLeft, padRight);
  }
}

/**
 * Window functions matching scipy.signal.windows / rapidtide.filter.windowfunction.
 */
export function windowFunction(length, type = "hamming") {
  const w = new Float64Array(length);
  if (type === "None" || length <= 1) {
    w.fill(1.0);
    return w;
  }
  const denom = length - 1;
  if (type === "hamming") {
    for (let i = 0; i < length; i += 1) {
      w[i] = 0.54 - 0.46 * Math.cos((TWO_PI * i) / denom);
    }
  } else if (type === "hann") {
    for (let i = 0; i < length; i += 1) {
      w[i] = 0.5 * (1 - Math.cos((TWO_PI * i) / denom));
    }
  } else if (type === "blackmanharris") {
    for (let i = 0; i < length; i += 1) {
      const a = (TWO_PI * i) / denom;
      w[i] =
        0.35875 -
        0.48829 * Math.cos(a) +
        0.14128 * Math.cos(2 * a) -
        0.01168 * Math.cos(3 * a);
    }
  } else {
    throw new Error(`Unsupported window function: ${type}`);
  }
  return w;
}

/**
 * Solve small symmetric positive-definite / general linear system A x = b via
 * Gaussian elimination with partial pivoting.
 */
function solveSmallSystem(A, b) {
  const n = b.length;
  const M = Array.from({ length: n }, (_, i) => Float64Array.from(A[i]));
  const rhs = Float64Array.from(b);
  for (let col = 0; col < n; col += 1) {
    let pivotRow = col;
    let pivotVal = Math.abs(M[col][col]);
    for (let row = col + 1; row < n; row += 1) {
      const v = Math.abs(M[row][col]);
      if (v > pivotVal) {
        pivotVal = v;
        pivotRow = row;
      }
    }
    if (pivotVal < 1e-15) return new Float64Array(n);
    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
      const tr = rhs[col];
      rhs[col] = rhs[pivotRow];
      rhs[pivotRow] = tr;
    }
    const diag = M[col][col];
    for (let row = col + 1; row < n; row += 1) {
      const factor = M[row][col] / diag;
      for (let j = col; j < n; j += 1) M[row][j] -= factor * M[col][j];
      rhs[row] -= factor * rhs[col];
    }
  }
  const x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i -= 1) {
    let sum = rhs[i];
    for (let j = i + 1; j < n; j += 1) sum -= M[i][j] * x[j];
    x[i] = sum / M[i][i];
  }
  return x;
}

const detrendBasisCache = new Map();

function getDetrendBasis(n, order) {
  const key = `${n}_${order}`;
  let basis = detrendBasisCache.get(key);
  if (basis) return basis;

  // Orthonormalize polynomial basis on [-1, 1] using modified Gram-Schmidt
  // so polynomial projection is numerically exact and O(n * order) per voxel!
  const cols = order + 1;
  const Q = [];
  const half = n / 2;
  const scale = n > 1 ? 1 / half : 1;
  for (let p = 0; p < cols; p += 1) {
    const v = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
      const t = (i - half) * scale;
      v[i] = p === 0 ? 1 : t ** p;
    }
    for (let j = 0; j < p; j += 1) {
      const qj = Q[j];
      let dot = 0;
      for (let i = 0; i < n; i += 1) dot += v[i] * qj[i];
      for (let i = 0; i < n; i += 1) v[i] -= dot * qj[i];
    }
    let norm = 0;
    for (let i = 0; i < n; i += 1) norm += v[i] * v[i];
    norm = Math.sqrt(norm);
    if (norm > 0) {
      const inv = 1 / norm;
      for (let i = 0; i < n; i += 1) v[i] *= inv;
    }
    Q.push(v);
  }
  basis = Q;
  if (detrendBasisCache.size < 64) detrendBasisCache.set(key, basis);
  return basis;
}

/**
 * Polynomial detrend matching rapidtide.fit.detrend(data, order, demean).
 */
export function detrend(data, order = 3, demean = true) {
  const n = data.length;
  const out = Float64Array.from(data);
  if (order <= 0) {
    if (demean) {
      let mean = 0;
      for (let i = 0; i < n; i += 1) mean += out[i];
      mean /= n;
      for (let i = 0; i < n; i += 1) out[i] -= mean;
    }
    return out;
  }

  const effectiveOrder = Math.min(order, n - 1);
  if (demean) {
    // Orthogonal projection onto polynomial basis 0..order removes constant + all terms
    const Q = getDetrendBasis(n, effectiveOrder);
    for (let p = 0; p < Q.length; p += 1) {
      const qp = Q[p];
      let dot = 0;
      for (let i = 0; i < n; i += 1) dot += out[i] * qp[i];
      for (let i = 0; i < n; i += 1) out[i] -= dot * qp[i];
    }
    return out;
  }

  // demean=false: keep constant term (order 0) from polynomial fit
  const cols = effectiveOrder + 1;
  const half = n / 2;
  const scale = n > 1 ? 1 / half : 1;
  const A = Array.from({ length: cols }, () => new Float64Array(cols));
  const b = new Float64Array(cols);
  for (let i = 0; i < n; i += 1) {
    const t = (i - half) * scale;
    const powers = new Float64Array(cols);
    powers[0] = 1;
    for (let p = 1; p < cols; p += 1) powers[p] = powers[p - 1] * t;
    for (let r = 0; r < cols; r += 1) {
      b[r] += powers[r] * out[i];
      for (let c = 0; c < cols; c += 1) A[r][c] += powers[r] * powers[c];
    }
  }
  const coefs = solveSmallSystem(A, b);
  for (let i = 0; i < n; i += 1) {
    const t = (i - half) * scale;
    let trend = 0;
    let tp = t;
    for (let p = 1; p < cols; p += 1) {
      trend += coefs[p] * tp;
      tp *= t;
    }
    out[i] -= trend;
  }
  return out;
}

/** Z-score normalize (population std, matches numpy/rapidtide stdnormalize). */
export function stdNormalize(vector) {
  const n = vector.length;
  const out = new Float64Array(n);
  if (n === 0) return out;
  let mean = 0;
  for (let i = 0; i < n; i += 1) mean += vector[i];
  mean /= n;
  let ss = 0;
  for (let i = 0; i < n; i += 1) {
    const d = vector[i] - mean;
    out[i] = d;
    ss += d * d;
  }
  const std = Math.sqrt(ss / n);
  if (std > 0) {
    const inv = 1 / std;
    for (let i = 0; i < n; i += 1) out[i] *= inv;
  }
  return out;
}

/** Variance normalize (matches rapidtide.miscmath.varnormalize). */
export function varNormalize(vector) {
  const n = vector.length;
  const out = new Float64Array(n);
  if (n === 0) return out;
  let mean = 0;
  for (let i = 0; i < n; i += 1) mean += vector[i];
  mean /= n;
  let ss = 0;
  for (let i = 0; i < n; i += 1) {
    const d = vector[i] - mean;
    out[i] = d;
    ss += d * d;
  }
  const variance = ss / n;
  if (variance > 0) {
    const inv = 1 / variance;
    for (let i = 0; i < n; i += 1) out[i] *= inv;
  }
  return out;
}

const windowCache = new Map();

function getCachedWindow(length, type) {
  const key = `${length}_${type}`;
  let w = windowCache.get(key);
  if (!w) {
    w = windowFunction(length, type);
    if (windowCache.size < 32) windowCache.set(key, w);
  }
  return w;
}

/**
 * Correlation normalization matching rapidtide.miscmath.corrnormalize:
 * detrend -> stdnormalize -> window -> stdnormalize / sqrt(N).
 */
export function corrNormalize(data, detrendOrder = 3, windowFunc = "hamming") {
  const n = data.length;
  const detrended = detrendOrder > 0 ? detrend(data, detrendOrder, true) : data;
  const normed = stdNormalize(detrended);
  if (windowFunc && windowFunc !== "None") {
    const w = getCachedWindow(n, windowFunc);
    for (let i = 0; i < n; i += 1) normed[i] *= w[i];
  }
  const final = stdNormalize(normed);
  const invSqrtN = 1 / Math.sqrt(n);
  for (let i = 0; i < n; i += 1) final[i] *= invSqrtN;
  return final;
}
