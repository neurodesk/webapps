// Complex FFT on split real/imaginary Float64Arrays, in 1D and N-D:
// iterative radix-2 Cooley-Tukey for powers of two, Bluestein's chirp-z transform
// for arbitrary lengths, plus analytic Hilbert envelope.
//
// Scaling convention:
// - `fft1d` and `fftn`: forward uses e^{-2*pi*i*k*n/N}; inverse is UNSCALED (matching @neurodesk/webapp-components/fft).
// - `fft` and `fftRadix2`: inverse IS SCALED by 1/N (matching scipy.fft / emg-explorer).

const plans = new Map();

export function isPowerOfTwo(n) {
  return n > 0 && (n & (n - 1)) === 0;
}

export function nextPowerOfTwo(n) {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

export function floorPowerOfTwo(n) {
  if (n < 1) return 0;
  let p = 1;
  while (p * 2 <= n) p *= 2;
  return p;
}

function radix2Plan(n) {
  const bits = Math.log2(n);
  const reverse = new Uint32Array(n);
  for (let i = 0; i < n; i += 1) {
    let r = 0;
    for (let b = 0; b < bits; b += 1) r |= ((i >> b) & 1) << (bits - 1 - b);
    reverse[i] = r;
  }
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i += 1) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = Math.sin((2 * Math.PI * i) / n);
  }
  return { kind: 'radix2', n, reverse, cos, sin };
}

function radix2(plan, re, im, inverse) {
  const { n, reverse, cos, sin } = plan;
  for (let i = 0; i < n; i += 1) {
    const j = reverse[i];
    if (j > i) {
      let t = re[i];
      re[i] = re[j];
      re[j] = t;
      t = im[i];
      im[i] = im[j];
      im[j] = t;
    }
  }
  const sign = inverse ? 1 : -1;
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < half; k += 1) {
        const wr = cos[k * step];
        const wi = sign * sin[k * step];
        const a = start + k;
        const b = a + half;
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
}

function bluesteinPlan(n) {
  let m = 1;
  while (m < 2 * n - 1) m <<= 1;
  const inner = radix2Plan(m);
  const chirpRe = new Float64Array(n);
  const chirpIm = new Float64Array(n);
  for (let k = 0; k < n; k += 1) {
    const angle = (Math.PI * ((k * k) % (2 * n))) / n;
    chirpRe[k] = Math.cos(angle);
    chirpIm[k] = Math.sin(angle);
  }
  const kernelRe = new Float64Array(m);
  const kernelIm = new Float64Array(m);
  kernelRe[0] = chirpRe[0];
  kernelIm[0] = chirpIm[0];
  for (let k = 1; k < n; k += 1) {
    kernelRe[k] = kernelRe[m - k] = chirpRe[k];
    kernelIm[k] = kernelIm[m - k] = chirpIm[k];
  }
  radix2(inner, kernelRe, kernelIm, false);
  return {
    kind: 'bluestein',
    n,
    m,
    inner,
    chirpRe,
    chirpIm,
    kernelRe,
    kernelIm,
    workRe: new Float64Array(m),
    workIm: new Float64Array(m),
  };
}

function bluestein(plan, re, im, inverse) {
  const { n, m, inner, chirpRe, chirpIm, kernelRe, kernelIm, workRe, workIm } = plan;
  const sign = inverse ? -1 : 1;
  workRe.fill(0);
  workIm.fill(0);
  for (let k = 0; k < n; k += 1) {
    const cr = chirpRe[k];
    const ci = -sign * chirpIm[k];
    workRe[k] = re[k] * cr - im[k] * ci;
    workIm[k] = re[k] * ci + im[k] * cr;
  }
  radix2(inner, workRe, workIm, false);
  for (let k = 0; k < m; k += 1) {
    const kr = kernelRe[k];
    const ki = sign * kernelIm[k];
    const r = workRe[k] * kr - workIm[k] * ki;
    workIm[k] = workRe[k] * ki + workIm[k] * kr;
    workRe[k] = r;
  }
  radix2(inner, workRe, workIm, true);
  for (let k = 0; k < n; k += 1) {
    const r = workRe[k] / m;
    const i = workIm[k] / m;
    const cr = chirpRe[k];
    const ci = -sign * chirpIm[k];
    re[k] = r * cr - i * ci;
    im[k] = r * ci + i * cr;
  }
}

function getPlan(n) {
  let entry = plans.get(n);
  if (!entry) {
    entry = isPowerOfTwo(n) ? radix2Plan(n) : bluesteinPlan(n);
    plans.set(n, entry);
  }
  return entry;
}

/** In-place 1D complex FFT of `re`/`im` (length n). Inverse is UNSCALED. */
export function fft1d(re, im, inverse = false) {
  if (re.length <= 1) return;
  const p = getPlan(re.length);
  if (p.kind === 'radix2') radix2(p, re, im, inverse);
  else bluestein(p, re, im, inverse);
}

/** In-place N-D complex FFT of `shape` (first axis fastest). Inverse is UNSCALED. */
export function fftn(re, im, shape, inverse = false) {
  const total = shape.reduce((a, b) => a * b, 1);
  if (re.length !== total || im.length !== total) throw new Error('FFT buffers do not match the shape.');
  let stride = 1;
  for (const n of shape) {
    if (n > 1 && stride === 1) {
      for (let start = 0; start < total; start += n) {
        fft1d(re.subarray(start, start + n), im.subarray(start, start + n), inverse);
      }
    } else if (n > 1) {
      const lineRe = new Float64Array(n);
      const lineIm = new Float64Array(n);
      const block = stride * n;
      for (let base = 0; base < total; base += block) {
        for (let offset = 0; offset < stride; offset += 1) {
          const start = base + offset;
          for (let k = 0; k < n; k += 1) {
            lineRe[k] = re[start + k * stride];
            lineIm[k] = im[start + k * stride];
          }
          fft1d(lineRe, lineIm, inverse);
          for (let k = 0; k < n; k += 1) {
            re[start + k * stride] = lineRe[k];
            im[start + k * stride] = lineIm[k];
          }
        }
      }
    }
    stride *= n;
  }
}

/** In-place power-of-2 1D complex FFT with `1/n` inverse scaling. */
export function fftRadix2(re, im, inverse = false) {
  const n = re.length;
  if (n <= 1) return;
  if (!isPowerOfTwo(n)) throw new Error(`fftRadix2 requires power-of-2 length, got ${n}`);
  radix2(getPlan(n), re, im, inverse);
  if (inverse) {
    for (let i = 0; i < n; i += 1) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

/** In-place arbitrary-length 1D complex FFT with `1/n` inverse scaling (scipy.fft convention). */
export function fft(re, im, inverse = false) {
  const n = re.length;
  if (n <= 1) return;
  fft1d(re, im, inverse);
  if (inverse) {
    for (let i = 0; i < n; i += 1) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

/** Analytic Hilbert envelope |hilbert(x)| matching scipy.signal.hilbert for arbitrary N. */
export function computeHilbertEnvelope(x) {
  const n = x.length;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  re.set(x);

  fft(re, im, false);
  const half = n % 2 === 0 ? n / 2 : (n + 1) / 2;
  for (let k = 1; k < half; k += 1) {
    re[k] *= 2;
    im[k] *= 2;
  }
  for (let k = n % 2 === 0 ? half + 1 : half; k < n; k += 1) {
    re[k] = 0;
    im[k] = 0;
  }
  fft(re, im, true);

  const env = new Float64Array(n);
  for (let i = 0; i < n; i += 1) env[i] = Math.hypot(re[i], im[i]);
  return env;
}
