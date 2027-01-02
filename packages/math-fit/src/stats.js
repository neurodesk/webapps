// Descriptive statistics, linear-interpolation quantiles, histograms, and numpy round-half-to-even.

/** NumPy / IEEE-754 round-half-to-even (used by scipy/nnU-Net shape and stride rounding). */
export function roundHalfEven(value) {
  const floor = Math.floor(value);
  const fraction = value - floor;
  if (fraction !== 0.5) return Math.round(value);
  return floor % 2 === 0 ? floor : floor + 1;
}

/** Linear-interpolation quantile `q in [0, 1]` on an already-sorted numeric array. */
export function quantileSorted(sorted, q) {
  const n = sorted.length;
  if (n === 0) return Number.NaN;
  if (n === 1) return sorted[0];
  const clamped = Math.min(1, Math.max(0, q));
  const pos = clamped * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(n - 1, Math.ceil(pos));
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (pos - lo) * (sorted[hi] - sorted[lo]);
}

/** Linear-interpolation quantile `q in [0, 1]` over finite values of an array. */
export function quantile(values, q) {
  const finite = [];
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (Number.isFinite(v)) finite.push(v);
  }
  if (!finite.length) return Number.NaN;
  finite.sort((a, b) => a - b);
  return quantileSorted(finite, q);
}

/** Exact median over finite values of an array. */
export function median(values) {
  return quantile(values, 0.5);
}

/** Linear-interpolation percentile `p in [0, 100]` over finite values (matching NumPy/MATLAB prctile). */
export function percentileFinite(values, p) {
  return quantile(values, p / 100);
}

/**
 * Summarize numeric values with count, median, IQR, quartiles, mean, and sample standard deviation.
 */
export function summarizeValues(values) {
  if (!values || !values.length) {
    return { count: 0, median: Number.NaN, iqr: Number.NaN, p25: Number.NaN, p75: Number.NaN, p5: Number.NaN, p95: Number.NaN, mean: Number.NaN, sd: Number.NaN };
  }
  const sorted = Float64Array.from(values);
  sorted.sort();
  const n = sorted.length;
  const p5 = quantileSorted(sorted, 0.05);
  const p25 = quantileSorted(sorted, 0.25);
  const med = quantileSorted(sorted, 0.5);
  const p75 = quantileSorted(sorted, 0.75);
  const p95 = quantileSorted(sorted, 0.95);
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += sorted[i];
  const mean = sum / n;
  let ss = 0;
  for (let i = 0; i < n; i += 1) {
    const d = sorted[i] - mean;
    ss += d * d;
  }
  const sd = n > 1 ? Math.sqrt(ss / (n - 1)) : 0;
  return { count: n, median: med, iqr: p75 - p25, p25, p75, p5, p95, mean, sd };
}

/** Build a fixed-bin histogram trimmed at the upper quantile (default p99) with formatted bin center labels. */
export function buildHistogram(values, numBins = 24, { upperQuantile = 0.99, decimals = 1 } = {}) {
  if (!values || !values.length) {
    return { labels: [], counts: [] };
  }
  const sorted = Float64Array.from(values);
  sorted.sort();
  const lo = sorted[0];
  const hi = quantileSorted(sorted, upperQuantile);
  const maxEdge = hi > lo ? hi : sorted[sorted.length - 1];
  if (!(maxEdge > lo)) {
    return { labels: [lo.toFixed(decimals)], counts: [sorted.length] };
  }
  const width = (maxEdge - lo) / numBins;
  const counts = new Array(numBins).fill(0);
  for (let i = 0; i < sorted.length; i += 1) {
    const v = sorted[i];
    if (v > maxEdge) continue;
    const b = Math.min(numBins - 1, Math.max(0, Math.floor((v - lo) / width)));
    counts[b] += 1;
  }
  const labels = [];
  for (let b = 0; b < numBins; b += 1) {
    labels.push((lo + (b + 0.5) * width).toFixed(decimals));
  }
  return { labels, counts };
}
