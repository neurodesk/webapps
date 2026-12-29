export function quantile(sorted, fraction) {
  if (!sorted.length) return null;
  const p = fraction * (sorted.length - 1);
  const a = Math.floor(p);
  return sorted[a] + (p - a) * (sorted[Math.ceil(p)] - sorted[a]);
}

export function moments(values) {
  let n = 0;
  let mean = 0;
  let m2 = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const x of values) {
    ++n;
    const diff = x - mean;
    mean += diff / n;
    m2 += diff * (x - mean);
    min = Math.min(x, min);
    max = Math.max(x, max);
  }
  if (!n) throw new Error("No eligible samples. Check inputs and thresholds.");
  return { n, mean, sd: Math.sqrt(m2 / n), sampleSd: n > 1 ? Math.sqrt(m2 / (n - 1)) : null, min, max };
}

export function correlation(x, y) {
  let sx = 0;
  let sy = 0;
  let mxx = 0;
  let myy = 0;
  let mxy = 0;
  if (x.length !== y.length) throw new Error("Signal lengths differ.");
  for (let i = 0; i < x.length; i++) {
    const dx = x[i] - sx;
    const dy = y[i] - sy;
    sx += dx / (i + 1);
    sy += dy / (i + 1);
    mxx += dx * (x[i] - sx);
    myy += dy * (y[i] - sy);
    mxy += dx * (y[i] - sy);
  }
  if (mxx <= 0 || myy <= 0) return null;
  return Math.max(-1, Math.min(1, mxy / Math.sqrt(mxx * myy)));
}

export function binIndex(value, min, max, bins) {
  return max === min ? 0 : Math.min(bins - 1, Math.floor(((value - min) * bins) / (max - min)));
}
