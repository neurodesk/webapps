// Pure-JS Float64 1D and 3D FFT/IFFT supporting arbitrary lengths (radix-2 + Bluestein chirp-Z).
// Used for exact 3D Discrete Laplacian phase unwrapping matching qMRLab/SciPy to <= 1e-13.

function isPowerOfTwo(n) {
  return n > 0 && (n & (n - 1)) === 0;
}

function nextPowerOfTwo(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

function fftRadix2(re, im, inverse) {
  const n = re.length;
  // Bit-reversal permutation
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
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
    const ang = (sign * 2 * Math.PI) / len;
    const wStepRe = Math.cos(ang);
    const wStepIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j += 1) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nwRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nwRe;
      }
    }
  }
  if (inverse) {
    const inv = 1 / n;
    for (let i = 0; i < n; i += 1) {
      re[i] *= inv;
      im[i] *= inv;
    }
  }
}

const bluesteinCache = new Map();

function getBluesteinPlan(n) {
  let plan = bluesteinCache.get(n);
  if (plan) return plan;
  const m = nextPowerOfTwo(2 * n - 1);
  const cosTable = new Float64Array(n);
  const sinTable = new Float64Array(n);
  for (let k = 0; k < n; k += 1) {
    // Reduce k^2 mod 2n for numerical accuracy on large n
    const k2 = (k * k) % (2 * n);
    const angle = (Math.PI * k2) / n;
    cosTable[k] = Math.cos(angle);
    sinTable[k] = Math.sin(angle);
  }
  // Precompute FFT of chirp b[k] = exp(+i * pi * k^2 / n) for forward FFT
  const bReFwd = new Float64Array(m);
  const bImFwd = new Float64Array(m);
  bReFwd[0] = 1;
  bImFwd[0] = 0;
  for (let k = 1; k < n; k += 1) {
    bReFwd[k] = cosTable[k];
    bImFwd[k] = sinTable[k];
    bReFwd[m - k] = cosTable[k];
    bImFwd[m - k] = sinTable[k];
  }
  fftRadix2(bReFwd, bImFwd, false);

  // Precompute FFT of chirp b_inv[k] = exp(-i * pi * k^2 / n) for inverse FFT
  const bReInv = new Float64Array(m);
  const bImInv = new Float64Array(m);
  bReInv[0] = 1;
  bImInv[0] = 0;
  for (let k = 1; k < n; k += 1) {
    bReInv[k] = cosTable[k];
    bImInv[k] = -sinTable[k];
    bReInv[m - k] = cosTable[k];
    bImInv[m - k] = -sinTable[k];
  }
  fftRadix2(bReInv, bImInv, false);

  plan = { n, m, cosTable, sinTable, bReFwd, bImFwd, bReInv, bImInv };
  bluesteinCache.set(n, plan);
  return plan;
}

function fftBluestein(re, im, inverse, scratch) {
  const n = re.length;
  const { m, cosTable, sinTable, bReFwd, bImFwd, bReInv, bImInv } = getBluesteinPlan(n);
  const aRe = scratch.aRe.subarray(0, m);
  const aIm = scratch.aIm.subarray(0, m);
  aRe.fill(0);
  aIm.fill(0);
  const bRe = inverse ? bReInv : bReFwd;
  const bIm = inverse ? bImInv : bImFwd;

  if (inverse) {
    for (let k = 0; k < n; k += 1) {
      const c = cosTable[k];
      const s = sinTable[k];
      // Multiply by exp(+i * pi * k^2 / n)
      aRe[k] = re[k] * c - im[k] * s;
      aIm[k] = re[k] * s + im[k] * c;
    }
  } else {
    for (let k = 0; k < n; k += 1) {
      const c = cosTable[k];
      const s = sinTable[k];
      // Multiply by exp(-i * pi * k^2 / n)
      aRe[k] = re[k] * c + im[k] * s;
      aIm[k] = im[k] * c - re[k] * s;
    }
  }

  fftRadix2(aRe, aIm, false);
  for (let k = 0; k < m; k += 1) {
    const ar = aRe[k];
    const ai = aIm[k];
    aRe[k] = ar * bRe[k] - ai * bIm[k];
    aIm[k] = ar * bIm[k] + ai * bRe[k];
  }
  fftRadix2(aRe, aIm, true);

  const scale = inverse ? 1 / n : 1;
  if (inverse) {
    for (let k = 0; k < n; k += 1) {
      const c = cosTable[k];
      const s = sinTable[k];
      re[k] = (aRe[k] * c - aIm[k] * s) * scale;
      im[k] = (aRe[k] * s + aIm[k] * c) * scale;
    }
  } else {
    for (let k = 0; k < n; k += 1) {
      const c = cosTable[k];
      const s = sinTable[k];
      re[k] = (aRe[k] * c + aIm[k] * s) * scale;
      im[k] = (aIm[k] * c - aRe[k] * s) * scale;
    }
  }
}

export function fft1d(re, im, inverse = false) {
  const n = re.length;
  if (n <= 1) return;
  if (isPowerOfTwo(n)) {
    fftRadix2(re, im, inverse);
    return;
  }
  const m = nextPowerOfTwo(2 * n - 1);
  fftBluestein(re, im, inverse, { aRe: new Float64Array(m), aIm: new Float64Array(m) });
}

/**
 * In-place 3D FFT/IFFT over an array stored in x-fastest order: idx = x + nx * (y + ny * z).
 */
export function fft3d(re, im, nx, ny, nz, inverse = false) {
  const maxDim = Math.max(nx, ny, nz);
  const maxM = nextPowerOfTwo(2 * maxDim - 1);
  const scratch = { aRe: new Float64Array(maxM), aIm: new Float64Array(maxM) };
  const transform1d = (r, i) => {
    const n = r.length;
    if (n <= 1) return;
    if (isPowerOfTwo(n)) fftRadix2(r, i, inverse);
    else fftBluestein(r, i, inverse, scratch);
  };

  // Axis X (stride 1)
  if (nx > 1) {
    const bufRe = new Float64Array(nx);
    const bufIm = new Float64Array(nx);
    const nRows = ny * nz;
    for (let row = 0; row < nRows; row += 1) {
      const base = row * nx;
      for (let x = 0; x < nx; x += 1) {
        bufRe[x] = re[base + x];
        bufIm[x] = im[base + x];
      }
      transform1d(bufRe, bufIm);
      for (let x = 0; x < nx; x += 1) {
        re[base + x] = bufRe[x];
        im[base + x] = bufIm[x];
      }
    }
  }

  // Axis Y (stride nx)
  if (ny > 1) {
    const bufRe = new Float64Array(ny);
    const bufIm = new Float64Array(ny);
    const plane = nx * ny;
    for (let z = 0; z < nz; z += 1) {
      const zOff = z * plane;
      for (let x = 0; x < nx; x += 1) {
        for (let y = 0; y < ny; y += 1) {
          const idx = zOff + y * nx + x;
          bufRe[y] = re[idx];
          bufIm[y] = im[idx];
        }
        transform1d(bufRe, bufIm);
        for (let y = 0; y < ny; y += 1) {
          const idx = zOff + y * nx + x;
          re[idx] = bufRe[y];
          im[idx] = bufIm[y];
        }
      }
    }
  }

  // Axis Z (stride nx * ny)
  if (nz > 1) {
    const bufRe = new Float64Array(nz);
    const bufIm = new Float64Array(nz);
    const plane = nx * ny;
    for (let p = 0; p < plane; p += 1) {
      for (let z = 0; z < nz; z += 1) {
        const idx = z * plane + p;
        bufRe[z] = re[idx];
        bufIm[z] = im[idx];
      }
      transform1d(bufRe, bufIm);
      for (let z = 0; z < nz; z += 1) {
        const idx = z * plane + p;
        re[idx] = bufRe[z];
        im[idx] = bufIm[z];
      }
    }
  }
}
