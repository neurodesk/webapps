// Fast 1D FFT (radix-2 Cooley-Tukey + Bluestein for arbitrary lengths) and
// Rapidtide-compatible FFT cross-correlation with optional GCC weighting
// (None, phat, liang, eckart, regressor). Pure ESM, zero DOM dependencies.

const TWO_PI = 2 * Math.PI;

/** Smallest power of two >= n. */
export function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/**
 * Smallest 5-smooth length >= n (matches scipy.fft.next_fast_len behavior for small primes).
 * When padlen > 0, preserves parity with thelen so symmetric padding is exact.
 */
export function optFftLen(thelen, padlen = 0) {
  const is5Smooth = (k) => {
    let x = k;
    while (x % 2 === 0) x /= 2;
    while (x % 3 === 0) x /= 3;
    while (x % 5 === 0) x /= 5;
    return x === 1;
  };
  let target = thelen + 2 * padlen;
  if (padlen === 0) {
    while (!is5Smooth(target)) target += 1;
    return target;
  }
  while (!is5Smooth(target) || (target - thelen) % 2 !== 0) {
    target += 1;
  }
  return target;
}

const twiddleCache = new Map();

function getRadix2Twiddles(n) {
  let entry = twiddleCache.get(n);
  if (entry) return entry;
  const half = n >> 1;
  const cos = new Float64Array(half);
  const sin = new Float64Array(half);
  for (let k = 0; k < half; k += 1) {
    const angle = (-TWO_PI * k) / n;
    cos[k] = Math.cos(angle);
    sin[k] = Math.sin(angle);
  }
  const bitrev = new Uint32Array(n);
  const bits = Math.round(Math.log2(n));
  for (let i = 0; i < n; i += 1) {
    let x = i;
    let r = 0;
    for (let b = 0; b < bits; b += 1) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    bitrev[i] = r;
  }
  entry = { cos, sin, bitrev };
  if (twiddleCache.size < 32) twiddleCache.set(n, entry);
  return entry;
}

/**
 * In-place radix-2 complex FFT (n must be a power of 2).
 * Forward: X[k] = sum_j x[j] * exp(-2*pi*i*j*k/n)
 * Inverse (inverse=true): x[j] = (1/n) * sum_k X[k] * exp(+2*pi*i*j*k/n)
 */
export function fftRadix2(re, im, inverse = false) {
  const n = re.length;
  if (n <= 1) return;
  const { cos, sin, bitrev } = getRadix2Twiddles(n);

  for (let i = 0; i < n; i += 1) {
    const j = bitrev[i];
    if (j > i) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  const sign = inverse ? -1 : 1;
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let i = 0; i < n; i += size) {
      for (let j = 0; j < half; j += 1) {
        const idx = j * step;
        const wr = cos[idx];
        const wi = sign * sin[idx];
        const k = i + j;
        const l = k + half;
        const tr = wr * re[l] - wi * im[l];
        const ti = wr * im[l] + wi * re[l];
        re[l] = re[k] - tr;
        im[l] = im[k] - ti;
        re[k] += tr;
        im[k] += ti;
      }
    }
  }

  if (inverse) {
    const invN = 1 / n;
    for (let i = 0; i < n; i += 1) {
      re[i] *= invN;
      im[i] *= invN;
    }
  }
}

const bluesteinCache = new Map();

function getBluesteinPlan(n) {
  let plan = bluesteinCache.get(n);
  if (plan) return plan;
  const m = nextPow2(2 * n - 1);
  const cosTable = new Float64Array(n);
  const sinTable = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const angle = (Math.PI * ((i * i) % (2 * n))) / n;
    cosTable[i] = Math.cos(angle);
    sinTable[i] = Math.sin(angle);
  }
  const bRe = new Float64Array(m);
  const bIm = new Float64Array(m);
  bRe[0] = cosTable[0];
  bIm[0] = sinTable[0];
  for (let i = 1; i < n; i += 1) {
    bRe[i] = cosTable[i];
    bIm[i] = sinTable[i];
    bRe[m - i] = cosTable[i];
    bIm[m - i] = sinTable[i];
  }
  fftRadix2(bRe, bIm, false);
  plan = { m, cosTable, sinTable, bRe, bIm };
  if (bluesteinCache.size < 64) bluesteinCache.set(n, plan);
  return plan;
}

/**
 * In-place arbitrary-length complex FFT (uses radix-2 directly for powers of 2,
 * Bluestein's chirp-z algorithm otherwise).
 */
export function fft(re, im, inverse = false) {
  const n = re.length;
  if (n <= 1) return;
  if ((n & (n - 1)) === 0) {
    fftRadix2(re, im, inverse);
    return;
  }

  if (inverse) {
    for (let i = 0; i < n; i += 1) im[i] = -im[i];
  }

  const { m, cosTable, sinTable, bRe, bIm } = getBluesteinPlan(n);
  const aRe = new Float64Array(m);
  const aIm = new Float64Array(m);
  for (let i = 0; i < n; i += 1) {
    const c = cosTable[i];
    const s = sinTable[i];
    aRe[i] = re[i] * c + im[i] * s;
    aIm[i] = -re[i] * s + im[i] * c;
  }
  fftRadix2(aRe, aIm, false);
  for (let i = 0; i < m; i += 1) {
    const ar = aRe[i];
    const ai = aIm[i];
    const br = bRe[i];
    const bi = bIm[i];
    aRe[i] = ar * br - ai * bi;
    aIm[i] = ar * bi + ai * br;
  }
  fftRadix2(aRe, aIm, true);

  for (let i = 0; i < n; i += 1) {
    const c = cosTable[i];
    const s = sinTable[i];
    re[i] = aRe[i] * c + aIm[i] * s;
    im[i] = -aRe[i] * s + aIm[i] * c;
  }

  if (inverse) {
    const invN = 1 / n;
    for (let i = 0; i < n; i += 1) {
      re[i] *= invN;
      im[i] = -im[i] * invN;
    }
  }
}

/**
 * Compute Generalized Cross-Correlation (GCC) spectral product, matching
 * rapidtide.correlate.gccproduct.
 */
function applyGccWeighting(
  f1Re,
  f1Im,
  f2Re,
  f2Im,
  outRe,
  outIm,
  denom,
  weighting,
  threshfrac = 0.1,
) {
  const n = f1Re.length;
  if (weighting === "None") {
    for (let i = 0; i < n; i += 1) {
      outRe[i] = f1Re[i] * f2Re[i] - f1Im[i] * f2Im[i];
      outIm[i] = f1Re[i] * f2Im[i] + f1Im[i] * f2Re[i];
    }
    return;
  }

  let maxDenom = 0;
  for (let i = 0; i < n; i += 1) {
    const pr = f1Re[i] * f2Re[i] - f1Im[i] * f2Im[i];
    const pi = f1Re[i] * f2Im[i] + f1Im[i] * f2Re[i];
    outRe[i] = pr;
    outIm[i] = pi;
    let d = 0;
    if (weighting === "phat") {
      d = Math.sqrt(pr * pr + pi * pi);
    } else if (weighting === "liang") {
      const m1 = Math.sqrt(f1Re[i] * f1Re[i] + f1Im[i] * f1Im[i]);
      const m2 = Math.sqrt(f2Re[i] * f2Re[i] + f2Im[i] * f2Im[i]);
      const s = m1 + m2;
      d = s * s;
    } else if (weighting === "eckart") {
      d =
        Math.sqrt(f1Re[i] * f1Re[i] + f1Im[i] * f1Im[i]) *
        Math.sqrt(f2Re[i] * f2Re[i] + f2Im[i] * f2Im[i]);
    } else if (weighting === "regressor") {
      d = f2Re[i] * f2Re[i] + f2Im[i] * f2Im[i];
    } else {
      throw new Error(`Unsupported correlation weighting: ${weighting}`);
    }
    denom[i] = d;
    if (d > maxDenom) maxDenom = d;
  }

  const thresh = maxDenom * threshfrac;
  if (thresh <= 0) {
    outRe.fill(0);
    outIm.fill(0);
    return;
  }

  for (let i = 0; i < n; i += 1) {
    const d = denom[i];
    if (d > thresh) {
      const inv = 1 / d;
      outRe[i] *= inv;
      outIm[i] *= inv;
    } else {
      outRe[i] = 0;
      outIm[i] = 0;
    }
  }
}

/**
 * Reusable FFT cross-correlator precomputed for a fixed reference timecourse.
 * Matches rapidtide.correlate.fastcorrelate + convolve_weighted_fft numerically.
 */
export class PreparedCorrelator {
  constructor(refTc, { weighting = "phat", zeropadding = -1, threshfrac = 0.1 } = {}) {
    this.len = refTc.length;
    this.outLen = 2 * this.len - 1;
    this.weighting = weighting;
    this.threshfrac = threshfrac;

    let newLen = this.len;
    let startPt = 0;
    if (zeropadding < 0) {
      newLen = optFftLen(this.len * 2, 0);
      startPt = newLen - this.len;
    } else if (zeropadding > 0) {
      newLen = this.len + zeropadding;
      startPt = zeropadding;
    }
    this.newLen = newLen;
    this.startPt = startPt;
    this.convSize = 2 * newLen - 1;
    this.fsize = nextPow2(this.convSize);
    this.inOffset = startPt > 0 && newLen !== optFftLen(this.len * 2, 0) ? newLen - this.len : 0;

    // Prepare reversed padded reference (padded2[::-1])
    this.refRe = new Float64Array(this.fsize);
    this.refIm = new Float64Array(this.fsize);
    for (let i = 0; i < this.len; i += 1) {
      this.refRe[newLen - 1 - i] = refTc[i];
    }
    fftRadix2(this.refRe, this.refIm, false);

    // Scratch buffers reused across voxels
    this.inRe = new Float64Array(this.fsize);
    this.inIm = new Float64Array(this.fsize);
    this.prodRe = new Float64Array(this.fsize);
    this.prodIm = new Float64Array(this.fsize);
    this.origRe = new Float64Array(this.fsize);
    this.origIm = new Float64Array(this.fsize);
    this.denom = new Float64Array(this.fsize);
  }

  /**
   * Compute full linear cross-correlation of `testTc` against the prepared `refTc`.
   * Length is `2 * len - 1`, centered at index `len - 1` (lag 0).
   */
  correlate(testTc) {
    const {
      len,
      startPt,
      outLen,
      convSize,
      fsize,
      inOffset,
      weighting,
      threshfrac,
      refRe,
      refIm,
      inRe,
      inIm,
      prodRe,
      prodIm,
      origRe,
      origIm,
      denom,
    } = this;

    inRe.fill(0);
    inIm.fill(0);
    for (let i = 0; i < len; i += 1) {
      inRe[inOffset + i] = testTc[i];
    }
    fftRadix2(inRe, inIm, false);

    if (weighting === "None") {
      for (let i = 0; i < fsize; i += 1) {
        prodRe[i] = inRe[i] * refRe[i] - inIm[i] * refIm[i];
        prodIm[i] = inRe[i] * refIm[i] + inIm[i] * refRe[i];
      }
      fftRadix2(prodRe, prodIm, true);
      const out = new Float64Array(outLen);
      for (let i = 0; i < outLen; i += 1) {
        out[i] = prodRe[startPt + i];
      }
      return out;
    }

    // Weighted GCC: scale weighted correlation to preserve max(|unweighted|)
    for (let i = 0; i < fsize; i += 1) {
      origRe[i] = inRe[i] * refRe[i] - inIm[i] * refIm[i];
      origIm[i] = inRe[i] * refIm[i] + inIm[i] * refRe[i];
    }
    fftRadix2(origRe, origIm, true);
    let origMax = 0;
    for (let i = 0; i < convSize; i += 1) {
      const a = Math.abs(origRe[i]);
      if (a > origMax) origMax = a;
    }

    applyGccWeighting(inRe, inIm, refRe, refIm, prodRe, prodIm, denom, weighting, threshfrac);
    fftRadix2(prodRe, prodIm, true);

    let weightedMax = 0;
    for (let i = 0; i < convSize; i += 1) {
      const a = Math.abs(prodRe[i]);
      if (a > weightedMax) weightedMax = a;
    }
    const scale = weightedMax > 0 ? origMax / weightedMax : 0;

    const out = new Float64Array(outLen);
    for (let i = 0; i < outLen; i += 1) {
      out[i] = prodRe[startPt + i] * scale;
    }
    return out;
  }
}

/** Convenience single-shot cross-correlation. */
export function fastCorrelate(testTc, refTc, options = {}) {
  return new PreparedCorrelator(refTc, options).correlate(testTc);
}
