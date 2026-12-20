/**
 * Exact digital IIR filter design and zero-phase filtering matching SciPy:
 * - butter(order, cutoff, btype='lowpass' | 'bandpass', fs=fs, output='sos')
 * - sosfilt_zi / sosfilt / sosfiltfilt (odd reflection, padlen = 3 * ntaps)
 * - iirnotch(f0, Q, fs=fs) + filtfilt (odd reflection, padlen = 9)
 */

function cAdd(a, b) {
  return { r: a.r + b.r, i: a.i + b.i };
}

function cSub(a, b) {
  return { r: a.r - b.r, i: a.i - b.i };
}

function cMul(a, b) {
  return { r: a.r * b.r - a.i * b.i, i: a.r * b.i + a.i * b.r };
}

function cDiv(a, b) {
  const denom = b.r * b.r + b.i * b.i;
  return {
    r: (a.r * b.r + a.i * b.i) / denom,
    i: (a.i * b.r - a.r * b.i) / denom,
  };
}

function cScale(a, s) {
  return { r: a.r * s, i: a.i * s };
}

function cAbs(a) {
  return Math.hypot(a.r, a.i);
}

function cSqrt(a) {
  const mag = Math.hypot(a.r, a.i);
  const re = Math.sqrt(Math.max(0, (mag + a.r) / 2));
  const im = Math.sqrt(Math.max(0, (mag - a.r) / 2));
  return { r: re, i: a.i < 0 ? -im : im };
}

function butterPrototypePoles(order) {
  const poles = [];
  for (let k = 0; k < order; k += 1) {
    const theta = (Math.PI * (2 * k + 1)) / (2 * order) + Math.PI / 2;
    poles.push({ r: Math.cos(theta), i: Math.sin(theta) });
  }
  return poles;
}

function bilinearZpk(zeros, poles, gain, fsAnalog) {
  const fs2 = 2 * fsAnalog;
  const degree = poles.length - zeros.length;
  const zOut = [];
  const pOut = [];

  for (const z of zeros) {
    zOut.push(cDiv(cAdd({ r: fs2, i: 0 }, z), cSub({ r: fs2, i: 0 }, z)));
  }
  for (let i = 0; i < degree; i += 1) {
    zOut.push({ r: -1, i: 0 });
  }
  for (const p of poles) {
    pOut.push(cDiv(cAdd({ r: fs2, i: 0 }, p), cSub({ r: fs2, i: 0 }, p)));
  }

  let numProd = { r: 1, i: 0 };
  for (const z of zeros) {
    numProd = cMul(numProd, cSub({ r: fs2, i: 0 }, z));
  }
  let denProd = { r: 1, i: 0 };
  for (const p of poles) {
    denProd = cMul(denProd, cSub({ r: fs2, i: 0 }, p));
  }
  const kOut = gain * cDiv(numProd, denProd).r;
  return { zeros: zOut, poles: pOut, gain: kOut };
}

function groupComplexPairs(roots) {
  const remaining = roots.map((v) => ({ r: v.r, i: v.i }));
  const pairs = [];
  const reals = [];

  while (remaining.length > 0) {
    const item = remaining.shift();
    if (Math.abs(item.i) < 1e-12) {
      reals.push({ r: item.r, i: 0 });
      continue;
    }
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let j = 0; j < remaining.length; j += 1) {
      const cand = remaining[j];
      const dist = Math.hypot(cand.r - item.r, cand.i + item.i);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = j;
      }
    }
    const conj = remaining.splice(bestIdx, 1)[0];
    pairs.push([item, conj]);
  }
  return { pairs, reals };
}

function polyFromPair(r1, r2) {
  // (1 - r1 z^-1)(1 - r2 z^-1) = 1 - (r1+r2) z^-1 + r1*r2 z^-2
  const sum = cAdd(r1, r2);
  const prod = cMul(r1, r2);
  return [1, -sum.r, prod.r];
}

/**
 * Convert ZPK to cascaded second-order sections matching SciPy's nearest-unit-circle ordering.
 */
function zpk2sos(zeros, poles, gain) {
  const pGrouped = groupComplexPairs(poles);
  const zGrouped = groupComplexPairs(zeros);

  // Build pole sections (pairs of conjugate poles or pairs of real poles)
  const poleSections = [];
  for (const [p1, p2] of pGrouped.pairs) {
    poleSections.push({ roots: [p1, p2], distToUnit: Math.abs(1 - cAbs(p1)) });
  }
  pGrouped.reals.sort((a, b) => Math.abs(1 - Math.abs(a.r)) - Math.abs(1 - Math.abs(b.r)));
  for (let i = 0; i < pGrouped.reals.length; i += 2) {
    const p1 = pGrouped.reals[i];
    const p2 = pGrouped.reals[i + 1] ?? { r: 0, i: 0 };
    poleSections.push({
      roots: [p1, p2],
      distToUnit: Math.min(Math.abs(1 - Math.abs(p1.r)), Math.abs(1 - Math.abs(p2.r))),
    });
  }

  // Sort poles from farthest from unit circle (first) to closest to unit circle (last), matching SciPy
  poleSections.sort((a, b) => b.distToUnit - a.distToUnit);

  const zeroPool = [
    ...zGrouped.pairs.map(([z1, z2]) => ({ isPair: true, roots: [z1, z2] })),
    ...zGrouped.reals.map((z) => ({ isPair: false, roots: [z] })),
  ];

  // Pair zeros with poles working from closest-to-unit-circle pole backward (SciPy zpk2sos 'nearest')
  const sos = new Array(poleSections.length);
  for (let idx = poleSections.length - 1; idx >= 0; idx -= 1) {
    const pSec = poleSections[idx];
    const pRef = pSec.roots[0];
    const a = polyFromPair(pSec.roots[0], pSec.roots[1]);

    // Pick closest zero pair or two closest real zeros
    let zRoots;
    let bestPairIdx = -1;
    let bestPairDist = Infinity;
    for (let j = 0; j < zeroPool.length; j += 1) {
      if (zeroPool[j].isPair) {
        const d = Math.min(
          cAbs(cSub(pRef, zeroPool[j].roots[0])),
          cAbs(cSub(pRef, zeroPool[j].roots[1])),
        );
        if (d < bestPairDist) {
          bestPairDist = d;
          bestPairIdx = j;
        }
      }
    }

    const realIndices = [];
    for (let j = 0; j < zeroPool.length; j += 1) {
      if (!zeroPool[j].isPair) {
        realIndices.push(j);
      }
    }

    if (bestPairIdx >= 0 && (realIndices.length < 2 || bestPairDist <= Math.min(
      ...realIndices.map((j) => cAbs(cSub(pRef, zeroPool[j].roots[0]))),
    ))) {
      zRoots = zeroPool.splice(bestPairIdx, 1)[0].roots;
    } else if (realIndices.length >= 2) {
      realIndices.sort(
        (ja, jb) =>
          cAbs(cSub(pRef, zeroPool[ja].roots[0])) - cAbs(cSub(pRef, zeroPool[jb].roots[0])),
      );
      const pick = [realIndices[0], realIndices[1]].sort((aIdx, bIdx) => bIdx - aIdx);
      const z2 = zeroPool.splice(pick[0], 1)[0].roots[0];
      const z1 = zeroPool.splice(pick[1], 1)[0].roots[0];
      zRoots = [z1, z2];
    } else if (bestPairIdx >= 0) {
      zRoots = zeroPool.splice(bestPairIdx, 1)[0].roots;
    } else if (realIndices.length === 1) {
      const z1 = zeroPool.splice(realIndices[0], 1)[0].roots[0];
      zRoots = [z1, { r: 0, i: 0 }];
    } else {
      zRoots = [{ r: 0, i: 0 }, { r: 0, i: 0 }];
    }

    const b = polyFromPair(zRoots[0], zRoots[1]);
    sos[idx] = [b[0], b[1], b[2], a[0], a[1], a[2]];
  }

  // Apply overall gain to the first section
  sos[0][0] *= gain;
  sos[0][1] *= gain;
  sos[0][2] *= gain;
  return sos;
}

/**
 * Design a digital Butterworth lowpass filter in SOS form matching scipy.signal.butter.
 */
export function designButterworthLowpass(order, cutHz, fs) {
  if (!Number.isInteger(order) || order < 1 || order > 8) {
    throw new Error(`Butterworth order must be an integer in [1, 8], got ${order}`);
  }
  const nyq = fs / 2;
  if (!(cutHz > 0 && cutHz < nyq)) {
    throw new Error(`Lowpass cutoff ${cutHz} Hz must lie strictly inside (0, ${nyq}) Hz`);
  }

  const fsAnalog = 2.0;
  const warped = 2 * fsAnalog * Math.tan((Math.PI * cutHz) / fs);
  const protoPoles = butterPrototypePoles(order);
  const scaledPoles = protoPoles.map((p) => cScale(p, warped));
  const gain = warped ** order;
  const digital = bilinearZpk([], scaledPoles, gain, fsAnalog);
  return zpk2sos(digital.zeros, digital.poles, digital.gain);
}

/**
 * Design a digital Butterworth bandpass filter in SOS form matching scipy.signal.butter.
 */
export function designButterworthBandpass(order, lowHz, highHz, fs) {
  if (!Number.isInteger(order) || order < 1 || order > 8) {
    throw new Error(`Butterworth order must be an integer in [1, 8], got ${order}`);
  }
  const nyq = fs / 2;
  if (!(lowHz > 0 && highHz > lowHz && highHz < nyq)) {
    throw new Error(
      `Bandpass cutoffs [${lowHz}, ${highHz}] Hz must satisfy 0 < low < high < Nyquist (${nyq} Hz)`,
    );
  }

  const fsAnalog = 2.0;
  const wLow = 2 * fsAnalog * Math.tan((Math.PI * lowHz) / fs);
  const wHigh = 2 * fsAnalog * Math.tan((Math.PI * highHz) / fs);
  const bw = wHigh - wLow;
  const w0 = Math.sqrt(wLow * wHigh);

  const protoPoles = butterPrototypePoles(order);
  const zeros = [];
  for (let i = 0; i < order; i += 1) {
    zeros.push({ r: 0, i: 0 });
  }
  const poles = [];
  for (const p of protoPoles) {
    const pHalf = cScale(p, bw / 2);
    const disc = cSqrt(cSub(cMul(pHalf, pHalf), { r: w0 * w0, i: 0 }));
    poles.push(cAdd(pHalf, disc));
    poles.push(cSub(pHalf, disc));
  }
  const gain = bw ** order;
  const digital = bilinearZpk(zeros, poles, gain, fsAnalog);
  return zpk2sos(digital.zeros, digital.poles, digital.gain);
}

/**
 * Exact closed-form 2nd-order IIR notch filter matching scipy.signal.iirnotch.
 */
export function designIirNotch(f0, Q, fs) {
  const nyq = fs / 2;
  if (!(f0 > 0 && f0 < nyq)) {
    throw new Error(`Notch frequency ${f0} Hz must lie strictly inside (0, ${nyq}) Hz`);
  }
  if (!(Q > 0)) {
    throw new Error(`Notch quality factor Q must be positive, got ${Q}`);
  }
  const w0 = f0 / nyq;
  const bw = w0 / Q;
  const beta = Math.tan((bw * Math.PI) / 2);
  const gain = 1 / (1 + beta);
  const cosW0 = Math.cos(w0 * Math.PI);
  const b = [gain, -2 * gain * cosW0, gain];
  const a = [1, -2 * gain * cosW0, 2 * gain - 1];
  return { b, a };
}

/**
 * Steady-state step-response initial conditions for a 2nd-order section (Transposed Direct Form II),
 * matching scipy.signal.lfilter_zi([b0, b1, b2], [1, a1, a2]).
 */
export function biquadZi(b, a) {
  const b0 = b[0] / a[0];
  const b1 = b[1] / a[0];
  const b2 = b[2] / a[0];
  const a1 = a[1] / a[0];
  const a2 = a[2] / a[0];
  const denom = 1 + a1 + a2;
  const z0 = (b1 + b2 - b0 * (a1 + a2)) / denom;
  const z1 = (b2 - b0 * a2 + a2 * (b0 - b1 - b2) + a1 * (b2 - b0 * a2)) / denom;
  // Verify exact solution to (I - A) z = [b1 - a1*b0, b2 - a2*b0]:
  // z0 + a1*z0 - z1 = b1 - a1*b0
  // a2*z0 + z1 = b2 - a2*b0
  // Adding both: (1 + a1 + a2)*z0 = b1 + b2 - b0*(a1 + a2) => z0 above;
  // Then z1 = b2 - a2*b0 - a2*z0
  const z1Exact = b2 - a2 * b0 - a2 * z0;
  return [z0, Number.isFinite(z1Exact) ? z1Exact : z1];
}

/**
 * Steady-state initial conditions for cascaded SOS, matching scipy.signal.sosfilt_zi.
 */
export function sosfiltZi(sos) {
  const zi = [];
  let scale = 1.0;
  for (let s = 0; s < sos.length; s += 1) {
    const [b0, b1, b2, a0, a1, a2] = sos[s];
    const [z0, z1] = biquadZi([b0, b1, b2], [a0, a1, a2]);
    zi.push([scale * z0, scale * z1]);
    scale *= (b0 + b1 + b2) / (a0 + a1 + a2);
  }
  return zi;
}

/**
 * Forward filter through cascaded second-order sections (Transposed Direct Form II).
 */
export function sosfilt(sos, x, ziScaled = null) {
  const n = x.length;
  const y = new Float64Array(n);
  y.set(x);

  for (let s = 0; s < sos.length; s += 1) {
    const [b0, b1, b2, a0, a1, a2] = sos[s];
    const nb0 = b0 / a0;
    const nb1 = b1 / a0;
    const nb2 = b2 / a0;
    const na1 = a1 / a0;
    const na2 = a2 / a0;
    let z0 = ziScaled ? ziScaled[s][0] : 0;
    let z1 = ziScaled ? ziScaled[s][1] : 0;

    for (let i = 0; i < n; i += 1) {
      const xi = y[i];
      const yi = nb0 * xi + z0;
      z0 = nb1 * xi - na1 * yi + z1;
      z1 = nb2 * xi - na2 * yi;
      y[i] = yi;
    }
  }
  return y;
}

function oddExtend(x, edge) {
  const n = x.length;
  if (edge === 0) {
    return Float64Array.from(x);
  }
  if (n <= edge) {
    throw new Error(`Input length ${n} must exceed filter padlen ${edge}`);
  }
  const out = new Float64Array(n + 2 * edge);
  const x0 = x[0];
  const xEnd = x[n - 1];
  for (let i = 0; i < edge; i += 1) {
    out[i] = 2 * x0 - x[edge - i];
  }
  out.set(x, edge);
  for (let i = 0; i < edge; i += 1) {
    out[edge + n + i] = 2 * xEnd - x[n - 2 - i];
  }
  return out;
}

function reverseInPlace(arr) {
  for (let i = 0, j = arr.length - 1; i < j; i += 1, j -= 1) {
    const t = arr[i];
    arr[i] = arr[j];
    arr[j] = t;
  }
  return arr;
}

/**
 * Zero-phase cascaded SOS filtering matching scipy.signal.sosfiltfilt(sos, x, padtype='odd').
 */
export function sosfiltfilt(sos, x, padlen = null) {
  let bZeros = 0;
  let aZeros = 0;
  for (let s = 0; s < sos.length; s += 1) {
    if (sos[s][2] === 0) {
      bZeros += 1;
    }
    if (sos[s][5] === 0) {
      aZeros += 1;
    }
  }
  const ntaps = 2 * sos.length + 1 - Math.min(bZeros, aZeros);
  const edge = padlen === null ? 3 * ntaps : padlen;
  const ext = oddExtend(x, edge);
  const baseZi = sosfiltZi(sos);

  const ziFwd = baseZi.map(([z0, z1]) => [z0 * ext[0], z1 * ext[0]]);
  const fwd = sosfilt(sos, ext, ziFwd);

  const lastVal = fwd[fwd.length - 1];
  reverseInPlace(fwd);
  const ziBwd = baseZi.map(([z0, z1]) => [z0 * lastVal, z1 * lastVal]);
  const bwd = sosfilt(sos, fwd, ziBwd);
  reverseInPlace(bwd);

  if (edge === 0) {
    return bwd;
  }
  return bwd.slice(edge, bwd.length - edge);
}

/**
 * Zero-phase biquad filtering matching scipy.signal.filtfilt(b, a, x, padtype='odd').
 */
export function biquadFiltfilt(b, a, x) {
  const sos = [[b[0], b[1], b[2], a[0], a[1], a[2]]];
  const ntaps = Math.max(b.length, a.length);
  return sosfiltfilt(sos, x, 3 * ntaps);
}
