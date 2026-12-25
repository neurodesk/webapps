// Pure quantitative multi-echo spin-echo T2 relaxometry (unweighted log-linear least squares).
// Matches apps/t2-mapping/src/analyze.js arithmetic identically.

export function parseEchoTimes(raw) {
  if (Array.isArray(raw)) {
    const nums = raw.map(Number);
    if (nums.length < 2 || nums.some((t, i) => !Number.isFinite(t) || t <= 0 || (i > 0 && t <= nums[i - 1]))) {
      throw new Error('Provide at least two positive, strictly increasing echo times (ms).');
    }
    return nums;
  }
  const text = String(raw ?? '').trim();
  if (!text) {
    throw new Error('Echo times list is empty.');
  }
  const nums = text.split(/[,;\s]+/).map(Number);
  if (nums.length < 2 || nums.some((t, i) => !Number.isFinite(t) || t <= 0 || (i > 0 && t <= nums[i - 1]))) {
    throw new Error(`Invalid echo times "${raw}": provide at least two positive, strictly increasing numbers in ms.`);
  }
  return nums;
}

export function moments(values) {
  let n = 0;
  let mean = 0;
  let m2 = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const x of values) {
    if (!Number.isFinite(x)) continue;
    n += 1;
    const delta = x - mean;
    mean += delta / n;
    m2 += delta * (x - mean);
    if (x < min) min = x;
    if (x > max) max = x;
  }
  if (n === 0) return { n: 0, mean: 0, sd: 0, min: 0, max: 0 };
  return {
    n,
    mean,
    sd: n > 1 ? Math.sqrt(m2 / (n - 1)) : 0,
    min,
    max,
  };
}

function medianAndIqr(values) {
  if (!values.length) return { median: 0, iqr: 0 };
  const sorted = Float64Array.from(values).sort();
  const q = (p) => {
    const pos = p * (sorted.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? sorted[lo] : sorted[lo] + (pos - lo) * (sorted[hi] - sorted[lo]);
  };
  const q25 = q(0.25);
  const median = q(0.5);
  const q75 = q(0.75);
  return { median, iqr: q75 - q25 };
}

export function fitEchoes({ data, frames }, times, floor = 0, minR2 = 0, maxT2 = Infinity) {
  const n = frames;
  if (n < 2 || times.length !== n || times.some((t, i) => !Number.isFinite(t) || t <= 0 || (i > 0 && t <= times[i - 1]))) {
    throw new Error('Provide one positive, strictly increasing echo time per frame (at least two).');
  }
  const meanTime = moments(times).mean;
  const centered = times.map((t) => t - meanTime);
  const ss = centered.reduce((sum, x) => sum + x * x, 0);
  const count = data.length / n;
  const t2 = new Float32Array(count);
  const s0 = new Float32Array(count);
  const fit = new Float32Array(count);
  const valid = new Uint8Array(count);
  let aboveCeiling = 0;

  voxels: for (let i = 0; i < count; i += 1) {
    let mean = 0;
    let covariance = 0;
    let variance = 0;
    for (let k = 0; k < n; k += 1) {
      const signal = data[k * count + i];
      if (!(signal > floor)) continue voxels;
      const log = Math.log(signal);
      const diff = log - mean;
      mean += diff / (k + 1);
      variance += diff * (log - mean);
      covariance += centered[k] * log;
    }
    if (covariance >= 0 || variance <= 0) continue;
    const r2 = Math.min(1, (covariance ** 2) / (ss * variance));
    if (r2 < minR2) continue;
    const decay = -covariance / ss;
    const initial = Math.fround(Math.exp(mean + decay * meanTime));
    const estT2 = Math.fround(1 / decay);
    if (!Number.isFinite(initial) || !Number.isFinite(estT2)) continue;
    if (estT2 > maxT2) {
      aboveCeiling += 1;
      continue;
    }
    t2[i] = estT2;
    s0[i] = initial;
    fit[i] = r2;
    valid[i] = 1;
  }

  return { t2, s0, fit, valid, aboveCeiling };
}

export function analyzeT2Mapping({ data, dims, frames, timesMs, floor = 0, minR2 = 0, maxT2Ms = null }) {
  const times = parseEchoTimes(timesMs);
  if (times.length !== frames) {
    throw new Error(`Echo count mismatch: volume has ${frames} frames but ${times.length} echo times were provided.`);
  }
  const lastTe = times[times.length - 1];
  const maxT2 = maxT2Ms ?? 10 * lastTe;
  const { t2, s0, fit, valid, aboveCeiling } = fitEchoes({ data, frames }, times, floor, minR2, maxT2);
  const validT2 = [];
  for (let i = 0; i < t2.length; i += 1) {
    if (valid[i] && t2[i] > 0) validT2.push(t2[i]);
  }
  const stats = moments(validT2);
  const { median, iqr } = medianAndIqr(validT2);
  const warnings = [];
  if (lastTe < 1) {
    warnings.push(
      `Largest echo time is ${lastTe} ms (< 1 ms); verify that echo times are in milliseconds and not seconds.`,
    );
  }
  if (aboveCeiling > 0) {
    const ceilingNote = maxT2Ms == null ? ' (10× last echo time)' : '';
    warnings.push(
      `Excluded ${aboveCeiling} voxel(s) with unbounded T2 above ${maxT2.toFixed(1)} ms${ceilingNote}.`,
    );
  }
  return {
    dims,
    timesMs: times,
    maps: { t2, s0, fit, valid },
    summary: {
      validVoxels: stats.n,
      excludedVoxels: t2.length - stats.n,
      medianT2Ms: median,
      iqrT2Ms: iqr,
      meanT2Ms: stats.mean,
      sdT2Ms: stats.sd,
      minT2Ms: stats.min,
      maxT2Ms: stats.max,
    },
    warnings,
  };
}
