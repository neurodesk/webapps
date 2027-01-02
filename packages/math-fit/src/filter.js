// Zero-phase Butterworth IIR filter design (exact zpk -> Second-Order Sections in Float64),
// IIR notch section design, steady-state initial conditions (sosfilt_zi / biquadZi), and
// odd-symmetric padded sosfiltfilt matching scipy.signal.

function cAdd(a, b) { return [a[0] + b[0], a[1] + b[1]]; }
function cSub(a, b) { return [a[0] - b[0], a[1] - b[1]]; }
function cMul(a, b) { return [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]]; }
function cDiv(a, b) {
  const d = b[0] * b[0] + b[1] * b[1];
  return [(a[0] * b[0] + a[1] * b[1]) / d, (a[1] * b[0] - a[0] * b[1]) / d];
}
function cSqrt(a) {
  const r = Math.hypot(a[0], a[1]);
  const re = Math.sqrt(0.5 * (r + a[0]));
  const im = Math.sqrt(0.5 * Math.max(0, r - a[0]));
  return [re, a[1] < 0 ? -im : im];
}
function cAbs(a) { return Math.hypot(a[0], a[1]); }

function buttap(order) {
  const poles = [];
  for (let k = 1; k <= order; k += 1) {
    const angle = (Math.PI * (2 * k + order - 1)) / (2 * order);
    poles.push([Math.cos(angle), Math.sin(angle)]);
  }
  return { zeros: [], poles, gain: 1.0 };
}

function lp2lpZpk(zpk, wo) {
  const degree = zpk.poles.length - zpk.zeros.length;
  return {
    zeros: zpk.zeros.map((z) => [z[0] * wo, z[1] * wo]),
    poles: zpk.poles.map((p) => [p[0] * wo, p[1] * wo]),
    gain: zpk.gain * Math.pow(wo, degree),
  };
}

function lp2hpZpk(zpk, wo) {
  const degree = zpk.poles.length - zpk.zeros.length;
  const zeros = zpk.zeros.map((z) => cDiv([wo, 0], z));
  for (let i = 0; i < degree; i += 1) zeros.push([0, 0]);
  const poles = zpk.poles.map((p) => cDiv([wo, 0], p));

  let prodZ = [1, 0];
  for (const z of zpk.zeros) prodZ = cMul(prodZ, [-z[0], -z[1]]);
  let prodP = [1, 0];
  for (const p of zpk.poles) prodP = cMul(prodP, [-p[0], -p[1]]);
  return { zeros, poles, gain: zpk.gain * cDiv(prodZ, prodP)[0] };
}

function lp2bpZpk(zpk, wo, bw) {
  const degree = zpk.poles.length - zpk.zeros.length;
  const halfBw = 0.5 * bw;
  const wo2 = wo * wo;
  const zeros = [];
  const poles = [];

  for (const z of zpk.zeros) {
    const zLp = [z[0] * halfBw, z[1] * halfBw];
    const disc = cSqrt(cSub(cMul(zLp, zLp), [wo2, 0]));
    zeros.push(cAdd(zLp, disc), cSub(zLp, disc));
  }
  for (let i = 0; i < degree; i += 1) zeros.push([0, 0]);

  for (const p of zpk.poles) {
    const pLp = [p[0] * halfBw, p[1] * halfBw];
    const disc = cSqrt(cSub(cMul(pLp, pLp), [wo2, 0]));
    poles.push(cAdd(pLp, disc), cSub(pLp, disc));
  }

  return { zeros, poles, gain: zpk.gain * Math.pow(bw, degree) };
}

function bilinearZpk(zpk, fs) {
  const fs2 = 2.0 * fs;
  const degree = zpk.poles.length - zpk.zeros.length;
  const zeros = zpk.zeros.map((z) => cDiv([fs2 + z[0], z[1]], [fs2 - z[0], -z[1]]));
  for (let i = 0; i < degree; i += 1) zeros.push([-1, 0]);
  const poles = zpk.poles.map((p) => cDiv([fs2 + p[0], p[1]], [fs2 - p[0], -p[1]]));

  let prodNum = [1, 0];
  for (const z of zpk.zeros) prodNum = cMul(prodNum, [fs2 - z[0], -z[1]]);
  let prodDen = [1, 0];
  for (const p of zpk.poles) prodDen = cMul(prodDen, [fs2 - p[0], -p[1]]);
  return { zeros, poles, gain: zpk.gain * cDiv(prodNum, prodDen)[0] };
}

function groupRoots(roots) {
  const reals = [];
  const pairs = [];
  const used = new Uint8Array(roots.length);
  for (let i = 0; i < roots.length; i += 1) {
    if (used[i]) continue;
    const r = roots[i];
    if (Math.abs(r[1]) < 1e-10) {
      reals.push(r[0]);
      used[i] = 1;
    } else {
      let bestJ = -1;
      let bestDist = Infinity;
      for (let j = i + 1; j < roots.length; j += 1) {
        if (used[j]) continue;
        const d = Math.hypot(roots[j][0] - r[0], roots[j][1] + r[1]);
        if (d < bestDist) {
          bestDist = d;
          bestJ = j;
        }
      }
      if (bestJ >= 0) {
        used[i] = 1;
        used[bestJ] = 1;
        pairs.push([0.5 * (r[0] + roots[bestJ][0]), Math.abs(r[1])]);
      } else {
        used[i] = 1;
        reals.push(r[0]);
      }
    }
  }
  return { reals, pairs };
}

function zpk2sos(zpk) {
  const pGroups = groupRoots(zpk.poles);
  const zGroups = groupRoots(zpk.zeros);

  const poleSections = [];
  pGroups.reals.sort((a, b) => Math.abs(1 - Math.abs(b)) - Math.abs(1 - Math.abs(a)));
  for (let i = 0; i < pGroups.reals.length; i += 2) {
    const r1 = pGroups.reals[i];
    if (i + 1 < pGroups.reals.length) {
      const r2 = pGroups.reals[i + 1];
      poleSections.push({ kind: 'real2', root: [r1, 0], a1: -(r1 + r2), a2: r1 * r2 });
    } else {
      poleSections.push({ kind: 'real1', root: [r1, 0], a1: -r1, a2: 0 });
    }
  }
  pGroups.pairs.sort((a, b) => Math.abs(1 - cAbs(b)) - Math.abs(1 - cAbs(a)));
  for (const p of pGroups.pairs) {
    poleSections.push({ kind: 'pair', root: p, a1: -2 * p[0], a2: p[0] * p[0] + p[1] * p[1] });
  }

  const availZeroPairs = [...zGroups.pairs];
  const availZeroReals = [...zGroups.reals];
  const sos = new Array(poleSections.length);

  for (let idx = poleSections.length - 1; idx >= 0; idx -= 1) {
    const ps = poleSections[idx];
    const b0 = 1;
    let b1 = 0;
    let b2 = 0;

    if (ps.kind === 'real1') {
      if (availZeroReals.length > 0) {
        let best = 0;
        let bestD = Infinity;
        for (let i = 0; i < availZeroReals.length; i += 1) {
          const d = Math.abs(availZeroReals[i] - ps.root[0]);
          if (d < bestD) { bestD = d; best = i; }
        }
        const z1 = availZeroReals.splice(best, 1)[0];
        b1 = -z1;
        b2 = 0;
      }
    } else if (availZeroPairs.length > 0) {
      let best = 0;
      let bestD = Infinity;
      for (let i = 0; i < availZeroPairs.length; i += 1) {
        const d = Math.hypot(availZeroPairs[i][0] - ps.root[0], availZeroPairs[i][1] - ps.root[1]);
        if (d < bestD) { bestD = d; best = i; }
      }
      const zp = availZeroPairs.splice(best, 1)[0];
      b1 = -2 * zp[0];
      b2 = zp[0] * zp[0] + zp[1] * zp[1];
    } else if (availZeroReals.length >= 2) {
      const pickNearest = () => {
        let best = 0;
        let bestD = Infinity;
        for (let i = 0; i < availZeroReals.length; i += 1) {
          const d = Math.hypot(availZeroReals[i] - ps.root[0], ps.root[1]);
          if (d < bestD) { bestD = d; best = i; }
        }
        return availZeroReals.splice(best, 1)[0];
      };
      const z1 = pickNearest();
      const z2 = pickNearest();
      b1 = -(z1 + z2);
      b2 = z1 * z2;
    } else if (availZeroReals.length === 1) {
      b1 = -availZeroReals.pop();
      b2 = 0;
    }

    sos[idx] = Float64Array.from([b0, b1, b2, 1, ps.a1, ps.a2]);
  }

  if (sos.length > 0) {
    sos[0][0] *= zpk.gain;
    sos[0][1] *= zpk.gain;
    sos[0][2] *= zpk.gain;
  }

  return sos;
}

/** Design a digital Butterworth filter as Float64 Second-Order Sections (`[b0, b1, b2, 1, a1, a2]`). */
export function designButterworthSos({ order = 4, highpassHz = 0, lowpassHz = 0, fs }) {
  if (!Number.isInteger(order) || order < 1 || order > 8) {
    throw new Error(`Filter order must be an integer between 1 and 8 (got ${order}).`);
  }
  if (!Number.isFinite(fs) || !(fs > 0)) {
    throw new Error(`Sampling rate must be finite and positive (got ${fs}).`);
  }
  const nyq = 0.5 * fs;
  const hasHp = Number.isFinite(highpassHz) && highpassHz > 0;
  const hasLp = Number.isFinite(lowpassHz) && lowpassHz > 0;
  if (!hasHp && !hasLp) return [];

  if (hasHp && highpassHz >= nyq) {
    throw new Error(`High-pass cutoff (${highpassHz} Hz) must be below Nyquist (${nyq} Hz).`);
  }
  if (hasLp && lowpassHz >= nyq) {
    throw new Error(`Low-pass cutoff (${lowpassHz} Hz) must be below Nyquist (${nyq} Hz).`);
  }
  if (hasHp && hasLp && highpassHz >= lowpassHz) {
    throw new Error(`High-pass cutoff (${highpassHz} Hz) must be strictly less than low-pass cutoff (${lowpassHz} Hz).`);
  }

  const proto = buttap(order);
  const fs2 = 2.0 * fs;
  let analog;
  if (hasHp && hasLp) {
    const wLo = fs2 * Math.tan((Math.PI * highpassHz) / fs);
    const wHi = fs2 * Math.tan((Math.PI * lowpassHz) / fs);
    analog = lp2bpZpk(proto, Math.sqrt(wLo * wHi), wHi - wLo);
  } else if (hasLp) {
    analog = lp2lpZpk(proto, fs2 * Math.tan((Math.PI * lowpassHz) / fs));
  } else {
    analog = lp2hpZpk(proto, fs2 * Math.tan((Math.PI * highpassHz) / fs));
  }

  return zpk2sos(bilinearZpk(analog, fs));
}

export function designButterworthLowpass(order, cutHz, fs) {
  if (!Number.isInteger(order) || order < 1 || order > 8) {
    throw new Error(`Butterworth order must be an integer in [1, 8], got ${order}`);
  }
  const nyq = fs / 2;
  if (!(cutHz > 0 && cutHz < nyq)) {
    throw new Error(`Lowpass cutoff ${cutHz} Hz must lie strictly inside (0, ${nyq}) Hz`);
  }
  return designButterworthSos({ order, lowpassHz: cutHz, fs });
}

export function designButterworthBandpass(order, lowHz, highHz, fs) {
  if (!Number.isInteger(order) || order < 1 || order > 8) {
    throw new Error(`Butterworth order must be an integer in [1, 8], got ${order}`);
  }
  const nyq = fs / 2;
  if (!(lowHz > 0 && highHz > lowHz && highHz < nyq)) {
    throw new Error(`Bandpass cutoffs [${lowHz}, ${highHz}] Hz must satisfy 0 < low < high < Nyquist (${nyq} Hz)`);
  }
  return designButterworthSos({ order, highpassHz: lowHz, lowpassHz: highHz, fs });
}

export function designNotchSection(f0Hz, qFactor, fs) {
  const nyq = 0.5 * fs;
  if (!(f0Hz > 0) || !(f0Hz < nyq)) {
    throw new Error(`Notch frequency (${f0Hz} Hz) must be strictly between 0 and Nyquist (${nyq} Hz).`);
  }
  if (!(qFactor > 0)) {
    throw new Error(`Notch quality factor Q must be positive, got ${qFactor}`);
  }
  const w0 = (2 * Math.PI * f0Hz) / fs;
  const beta = Math.tan(w0 / (2 * qFactor));
  const g = 1 / (1 + beta);
  const cosW0 = Math.cos(w0);
  return Float64Array.from([g, -2 * g * cosW0, g, 1, -2 * g * cosW0, 2 * g - 1]);
}

export function designIirNotch(f0, Q, fs) {
  const sec = designNotchSection(f0, Q, fs);
  return { b: [sec[0], sec[1], sec[2]], a: [sec[3], sec[4], sec[5]] };
}

export function biquadZi(b, a) {
  const b0 = b[0] / a[0];
  const b1 = b[1] / a[0];
  const b2 = b[2] / a[0];
  const a1 = a[1] / a[0];
  const a2 = a[2] / a[0];
  const denom = 1 + a1 + a2;
  const z0 = (b1 + b2 - b0 * (a1 + a2)) / denom;
  const z1 = b2 - a2 * b0 - a2 * z0;
  return [z0, z1];
}

export function computeSosFiltZi(sos) {
  const nSections = sos.length;
  const zi = new Array(nSections);
  let scale = 1.0;

  for (let s = 0; s < nSections; s += 1) {
    const a0 = sos[s][3];
    const b0 = sos[s][0] / a0;
    const b1 = sos[s][1] / a0;
    const b2 = sos[s][2] / a0;
    const a1 = sos[s][4] / a0;
    const a2 = sos[s][5] / a0;

    if (
      !Number.isFinite(b0) || !Number.isFinite(b1) || !Number.isFinite(b2)
      || !Number.isFinite(a1) || !Number.isFinite(a2)
    ) {
      throw new Error('Filter design produced non-finite SOS coefficients.');
    }

    const denom = 1 + a1 + a2;
    if (!(Math.abs(denom) > 1e-12)) {
      throw new Error(
        'Filter design is numerically ill-conditioned (singular steady-state response). Increase the high-pass cutoff or reduce the filter order.',
      );
    }
    const yss = (b0 + b1 + b2) / denom;
    const z1 = b2 - a2 * yss;
    const z0 = b1 - a1 * yss + z1;
    const z0s = z0 * scale;
    const z1s = z1 * scale;

    if (!Number.isFinite(yss) || !Number.isFinite(z0s) || !Number.isFinite(z1s)) {
      throw new Error('Filter initial conditions overflowed. Increase the high-pass cutoff or reduce the filter order.');
    }

    zi[s] = Float64Array.from([z0s, z1s]);
    scale *= yss;
  }

  return zi;
}

export function sosfiltZi(sos) {
  return computeSosFiltZi(sos).map((z) => [z[0], z[1]]);
}

export function defaultSosPadlen(sos) {
  const nSections = sos.length;
  if (nSections === 0) return 0;
  let bZeros = 0;
  let aZeros = 0;
  for (let s = 0; s < nSections; s += 1) {
    if (sos[s][2] === 0) bZeros += 1;
    if (sos[s][5] === 0) aZeros += 1;
  }
  const nTaps = 2 * nSections + 1 - Math.min(bZeros, aZeros);
  return 3 * nTaps;
}

export function sosFilt(sos, x, ziScaled = null) {
  const n = x.length;
  let cur = Float64Array.from(x);
  for (let s = 0; s < sos.length; s += 1) {
    const a0 = sos[s][3];
    const b0 = sos[s][0] / a0;
    const b1 = sos[s][1] / a0;
    const b2 = sos[s][2] / a0;
    const a1 = sos[s][4] / a0;
    const a2 = sos[s][5] / a0;
    let z0 = ziScaled ? ziScaled[s][0] : 0;
    let z1 = ziScaled ? ziScaled[s][1] : 0;
    const next = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
      const xi = cur[i];
      const yi = b0 * xi + z0;
      z0 = b1 * xi - a1 * yi + z1;
      z1 = b2 * xi - a2 * yi;
      next[i] = yi;
    }
    cur = next;
  }
  return cur;
}

export function sosfilt(sos, x, ziScaled = null) {
  return sosFilt(sos, x, ziScaled);
}

export function sosFiltFilt(sos, x, opts = {}) {
  const n = x.length;
  if (!sos || sos.length === 0) return Float64Array.from(x);

  const padlen = typeof opts === 'number' ? opts : (opts?.padlen ?? null);
  const edge = padlen === null ? defaultSosPadlen(sos) : padlen;
  if (edge > 0 && n <= edge) {
    throw new Error(`Signal length (${n} samples) must exceed filter padding length (${edge} samples).`);
  }

  const paddedLen = n + 2 * edge;
  const padded = new Float64Array(paddedLen);
  const x0 = x[0];
  const xn = x[n - 1];
  for (let k = 0; k < edge; k += 1) padded[k] = 2 * x0 - x[edge - k];
  padded.set(x, edge);
  for (let k = 0; k < edge; k += 1) padded[edge + n + k] = 2 * xn - x[n - 2 - k];

  const zi = computeSosFiltZi(sos);
  const ziFwd = zi.map((z) => Float64Array.from([z[0] * padded[0], z[1] * padded[0]]));
  const fwd = sosFilt(sos, padded, ziFwd);

  const rev = new Float64Array(paddedLen);
  for (let i = 0; i < paddedLen; i += 1) rev[i] = fwd[paddedLen - 1 - i];

  const ziBwd = zi.map((z) => Float64Array.from([z[0] * rev[0], z[1] * rev[0]]));
  const bwd = sosFilt(sos, rev, ziBwd);

  const out = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const v = bwd[paddedLen - 1 - (edge + i)];
    if (!Number.isFinite(v)) {
      throw new Error(
        'Zero-phase filtering produced non-finite samples due to an ill-conditioned cutoff or filter order.',
      );
    }
    out[i] = v;
  }
  return out;
}

export function sosfiltfilt(sos, x, padlen = null) {
  return sosFiltFilt(sos, x, { padlen });
}

export function biquadFiltfilt(b, a, x) {
  const sos = [Float64Array.from([b[0], b[1], b[2], a[0], a[1], a[2]])];
  const ntaps = Math.max(b.length, a.length);
  return sosFiltFilt(sos, x, { padlen: 3 * ntaps });
}
