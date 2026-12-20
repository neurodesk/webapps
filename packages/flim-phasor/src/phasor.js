/**
 * Harmonic phasor transform for time-domain TCSPC FLIM decay stacks.
 *
 * Matches phasorpy.phasor.phasor_from_signal(signal, axis=0, harmonic=[1, 2]):
 *   g_h = sum_k y_k cos(2*pi*h*k/N) / sum_k y_k
 *   s_h = sum_k y_k sin(2*pi*h*k/N) / sum_k y_k
 */

export function angularFrequencyRadPerNs(frequencyMhz, harmonic = 1) {
  if (!Number.isFinite(frequencyMhz) || frequencyMhz <= 0) {
    throw new Error(`Laser repetition frequency must be positive (got ${frequencyMhz}).`);
  }
  if (!Number.isInteger(harmonic) || harmonic < 1) {
    throw new Error(`Harmonic must be a positive integer (got ${harmonic}).`);
  }
  return 2 * Math.PI * harmonic * frequencyMhz * 1e-3;
}

export function phasorFromLifetime(tauNs, frequencyMhz, harmonic = 1) {
  if (!Number.isFinite(tauNs) || tauNs < 0) {
    return { g: Number.NaN, s: Number.NaN };
  }
  const omega = angularFrequencyRadPerNs(frequencyMhz, harmonic);
  const wt = omega * tauNs;
  const denom = 1 + wt * wt;
  return { g: 1 / denom, s: wt / denom };
}

export function phasorFromSignal1D(bins, harmonic = 1) {
  const n = bins?.length ?? 0;
  if (n < 4) {
    throw new Error(`TCSPC decay requires at least 4 time bins (got ${n}).`);
  }
  if (!Number.isInteger(harmonic) || harmonic < 1 || 2 * harmonic >= n) {
    throw new Error(`Harmonic ${harmonic} is invalid for ${n} time bins (require 2*h < N).`);
  }
  let sum = 0;
  let re = 0;
  let im = 0;
  const factor = (2 * Math.PI * harmonic) / n;
  for (let k = 0; k < n; k++) {
    const v = Number(bins[k]);
    if (!Number.isFinite(v) || v < 0) {
      throw new Error(`TCSPC bin ${k} contains an invalid count (${v}). Counts must be finite and non-negative.`);
    }
    sum += v;
    const angle = factor * k;
    re += v * Math.cos(angle);
    im += v * Math.sin(angle);
  }
  if (sum <= 0) {
    return { sum: 0, mean: 0, g: Number.NaN, s: Number.NaN };
  }
  return { sum, mean: sum / n, g: re / sum, s: im / sum };
}

export function phasorFromTcspcStack(data, bins, height, width, { harmonics = [1, 2] } = {}) {
  if (!Number.isInteger(bins) || bins < 4) {
    throw new Error(`TCSPC stack requires at least 4 temporal bins (got ${bins}).`);
  }
  if (!Number.isInteger(height) || height < 1 || !Number.isInteger(width) || width < 1) {
    throw new Error(`Invalid spatial dimensions (${height}x${width}).`);
  }
  const nPix = height * width;
  if (!data || data.length !== bins * nPix) {
    throw new Error(`Expected ${bins * nPix} samples for (${bins}, ${height}, ${width}) stack, got ${data?.length ?? 0}.`);
  }
  for (const h of harmonics) {
    if (!Number.isInteger(h) || h < 1 || 2 * h >= bins) {
      throw new Error(`Harmonic ${h} requires strictly more than ${2 * h} time bins (got ${bins}).`);
    }
  }

  const intensity = new Float64Array(nPix);
  const mean = new Float64Array(nPix);
  const cosTable = harmonics.map((h) => {
    const arr = new Float64Array(bins);
    const f = (2 * Math.PI * h) / bins;
    for (let k = 0; k < bins; k++) arr[k] = Math.cos(f * k);
    return arr;
  });
  const sinTable = harmonics.map((h) => {
    const arr = new Float64Array(bins);
    const f = (2 * Math.PI * h) / bins;
    for (let k = 0; k < bins; k++) arr[k] = Math.sin(f * k);
    return arr;
  });

  const reArrs = harmonics.map(() => new Float64Array(nPix));
  const imArrs = harmonics.map(() => new Float64Array(nPix));

  for (let k = 0; k < bins; k++) {
    const offset = k * nPix;
    for (let p = 0; p < nPix; p++) {
      const v = data[offset + p];
      if (!Number.isFinite(v) || v < 0) {
        throw new Error(`TCSPC stack contains negative or non-finite count (${v}) at bin ${k}, pixel ${p}.`);
      }
      intensity[p] += v;
    }
    for (let hi = 0; hi < harmonics.length; hi++) {
      const c = cosTable[hi][k];
      const s = sinTable[hi][k];
      const re = reArrs[hi];
      const im = imArrs[hi];
      for (let p = 0; p < nPix; p++) {
        const v = data[offset + p];
        if (v !== 0) {
          re[p] += v * c;
          im[p] += v * s;
        }
      }
    }
  }

  const invBins = 1 / bins;
  const harmonicMap = {};
  for (let hi = 0; hi < harmonics.length; hi++) {
    const g = reArrs[hi];
    const s = imArrs[hi];
    for (let p = 0; p < nPix; p++) {
      const tot = intensity[p];
      if (tot > 0) {
        const inv = 1 / tot;
        g[p] *= inv;
        s[p] *= inv;
      } else {
        g[p] = Number.NaN;
        s[p] = Number.NaN;
      }
    }
    harmonicMap[harmonics[hi]] = { g, s };
  }
  for (let p = 0; p < nPix; p++) {
    mean[p] = intensity[p] * invBins;
  }

  return { bins, height, width, intensity, mean, harmonics: harmonicMap };
}

export function sumReferenceDecay(data, bins, height, width) {
  const nPix = height * width;
  if (!data || data.length !== bins * nPix) {
    throw new Error(`Reference stack length mismatch (expected ${bins * nPix}, got ${data?.length ?? 0}).`);
  }
  const decay = new Float64Array(bins);
  for (let k = 0; k < bins; k++) {
    let sum = 0;
    const offset = k * nPix;
    for (let p = 0; p < nPix; p++) {
      const v = data[offset + p];
      if (!Number.isFinite(v) || v < 0) {
        throw new Error(`Reference stack contains invalid count (${v}) at bin ${k}, pixel ${p}.`);
      }
      sum += v;
    }
    decay[k] = sum;
  }
  return decay;
}

const STRICT_NONNEG_DECIMAL = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function looksLikeHeaderToken(token) {
  const t = token.trim();
  if (!t) return false;
  if (/^(?:nan|[+-]?inf(?:inity)?|0x[0-9a-f]+)$/i.test(t)) return false;
  return /[a-z]/i.test(t);
}

export function parseReferenceDecayCsv(text) {
  const lines = String(text ?? "")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  if (lines.length < 4) {
    throw new Error("Reference decay table must contain at least 4 numeric bin rows.");
  }
  const delim = lines[0].includes("\t") ? "\t" : lines[0].includes(";") ? ";" : ",";
  const values = [];
  for (let i = 0; i < lines.length; i++) {
    const parts = lines[i].split(delim).map((s) => s.trim());
    const cell = parts[parts.length - 1];
    if (i === 0 && looksLikeHeaderToken(cell)) {
      continue;
    }
    if (!cell || !STRICT_NONNEG_DECIMAL.test(cell)) {
      throw new Error(
        `Reference decay table row ${i + 1} has missing or invalid count "${cell}". Counts must be finite non-negative decimal numbers.`,
      );
    }
    const num = Number(cell);
    if (!Number.isFinite(num) || num < 0) {
      throw new Error(`Reference decay table row ${i + 1} has invalid count "${cell}".`);
    }
    values.push(num);
  }
  if (values.length < 4) {
    throw new Error(`Reference decay table parsed fewer than 4 numeric bins (got ${values.length}).`);
  }
  return Float64Array.from(values);
}
