/**
 * Exact double-precision FFT (radix-2 Cooley-Tukey + Bluestein arbitrary length)
 * and analytic Hilbert envelope matching scipy.fft / scipy.signal.hilbert.
 */

export function isPowerOfTwo(n) {
  return n > 0 && (n & (n - 1)) === 0;
}

export function nextPowerOfTwo(n) {
  let p = 1;
  while (p < n) {
    p <<= 1;
  }
  return p;
}

export function floorPowerOfTwo(n) {
  if (n < 1) {
    return 0;
  }
  let p = 1;
  while ((p << 1) <= n) {
    p <<= 1;
  }
  return p;
}

/**
 * In-place radix-2 Cooley-Tukey FFT.
 * @param {Float64Array} re
 * @param {Float64Array} im
 * @param {boolean} inverse
 */
export function fftRadix2(re, im, inverse = false) {
  const n = re.length;
  if (n <= 1) {
    return;
  }
  if (!isPowerOfTwo(n)) {
    throw new Error(`fftRadix2 requires power-of-2 length, got ${n}`);
  }

  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) {
      j ^= bit;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (sign * 2 * Math.PI) / len;
    const wLenR = Math.cos(angle);
    const wLenI = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let wr = 1;
      let wi = 0;
      for (let j = 0; j < half; j += 1) {
        const uR = re[i + j];
        const uI = im[i + j];
        const vR = re[i + j + half] * wr - im[i + j + half] * wi;
        const vI = re[i + j + half] * wi + im[i + j + half] * wr;
        re[i + j] = uR + vR;
        im[i + j] = uI + vI;
        re[i + j + half] = uR - vR;
        im[i + j + half] = uI - vI;
        const nextR = wr * wLenR - wi * wLenI;
        wi = wr * wLenI + wi * wLenR;
        wr = nextR;
      }
    }
  }

  if (inverse) {
    for (let i = 0; i < n; i += 1) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

/**
 * Arbitrary-length FFT via Bluestein's chirp-z algorithm (exact radix-2 delegation when n = 2^k).
 * Modifies re and im in place.
 * @param {Float64Array} re
 * @param {Float64Array} im
 * @param {boolean} inverse
 */
export function fft(re, im, inverse = false) {
  const n = re.length;
  if (n <= 1) {
    return;
  }
  if (isPowerOfTwo(n)) {
    fftRadix2(re, im, inverse);
    return;
  }

  const m = nextPowerOfTwo(2 * n - 1);
  const cosTable = new Float64Array(n);
  const sinTable = new Float64Array(n);
  const sign = inverse ? 1 : -1;
  for (let k = 0; k < n; k += 1) {
    // Reduce k*k mod 2*n in exact integer arithmetic to preserve full trig precision for large n
    const k2mod = (k * k) % (2 * n);
    const angle = (sign * Math.PI * k2mod) / n;
    cosTable[k] = Math.cos(angle);
    sinTable[k] = Math.sin(angle);
  }

  const aR = new Float64Array(m);
  const aI = new Float64Array(m);
  for (let k = 0; k < n; k += 1) {
    aR[k] = re[k] * cosTable[k] - im[k] * sinTable[k];
    aI[k] = re[k] * sinTable[k] + im[k] * cosTable[k];
  }

  const bR = new Float64Array(m);
  const bI = new Float64Array(m);
  bR[0] = cosTable[0];
  bI[0] = -sinTable[0];
  for (let k = 1; k < n; k += 1) {
    bR[k] = cosTable[k];
    bI[k] = -sinTable[k];
    bR[m - k] = cosTable[k];
    bI[m - k] = -sinTable[k];
  }

  fftRadix2(aR, aI, false);
  fftRadix2(bR, bI, false);

  for (let k = 0; k < m; k += 1) {
    const tr = aR[k] * bR[k] - aI[k] * bI[k];
    const ti = aR[k] * bI[k] + aI[k] * bR[k];
    aR[k] = tr;
    aI[k] = ti;
  }

  fftRadix2(aR, aI, true);

  const scale = inverse ? 1 / n : 1;
  for (let k = 0; k < n; k += 1) {
    const outR = aR[k] * cosTable[k] - aI[k] * sinTable[k];
    const outI = aR[k] * sinTable[k] + aI[k] * cosTable[k];
    re[k] = outR * scale;
    im[k] = outI * scale;
  }
}

/**
 * Analytic Hilbert envelope |hilbert(x)| matching scipy.signal.hilbert for arbitrary N.
 * @param {Float64Array} x
 * @returns {Float64Array}
 */
export function computeHilbertEnvelope(x) {
  const n = x.length;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  re.set(x);

  fft(re, im, false);

  if (n % 2 === 0) {
    const half = n / 2;
    for (let k = 1; k < half; k += 1) {
      re[k] *= 2;
      im[k] *= 2;
    }
    for (let k = half + 1; k < n; k += 1) {
      re[k] = 0;
      im[k] = 0;
    }
  } else {
    const half = (n + 1) / 2;
    for (let k = 1; k < half; k += 1) {
      re[k] *= 2;
      im[k] *= 2;
    }
    for (let k = half; k < n; k += 1) {
      re[k] = 0;
      im[k] = 0;
    }
  }

  fft(re, im, true);

  const env = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    env[i] = Math.hypot(re[i], im[i]);
  }
  return env;
}
