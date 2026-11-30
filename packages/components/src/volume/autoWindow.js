const MAX_SORT_SAMPLES = 65536;
const INV_2_32 = 1 / 4294967296;

/**
 * Compute exact min/max and bounded percentile statistics in a single pass over `img`,
 * immune to extreme outliers, 3D/4D grid-stride aliasing, and sparse foreground ties.
 * Uses deterministic uniform reservoir sampling (Vitter Algorithm L, up to 65,536 finite values).
 */
export function sampleOrderStats(img, { lowPct = 0.02, highPct = 0.998 } = {}) {
  if (!img?.length) {
    return { low: 0, high: 1, min: 0, max: 1, finiteCount: 0, constant: false };
  }

  const capacity = Math.min(img.length, MAX_SORT_SAMPLES);
  const samples = new Float64Array(capacity);
  let min = Infinity;
  let max = -Infinity;
  let finiteCount = 0;
  let count = 0;
  let prng = 0x9e3779b9;
  const nextUniform = () => {
    prng ^= prng << 13;
    prng ^= prng >>> 17;
    prng ^= prng << 5;
    return (prng >>> 0) * INV_2_32;
  };
  const nextSkip = (weight) => Math.floor(Math.log(nextUniform()) / Math.log(1 - Math.min(weight, 1 - 1e-12)));
  let w = 0;
  let skip = -1;

  for (let i = 0; i < img.length; i++) {
    const value = img[i];
    if (!Number.isFinite(value)) continue;
    finiteCount++;
    if (value < min) min = value;
    if (value > max) max = value;
    if (count < capacity) {
      samples[count++] = value;
      if (count === capacity) {
        w = Math.exp(Math.log(nextUniform()) / capacity);
        skip = nextSkip(w);
      }
    } else if (skip > 0) {
      skip--;
    } else {
      samples[Math.floor(nextUniform() * capacity)] = value;
      w *= Math.exp(Math.log(nextUniform()) / capacity);
      skip = nextSkip(w);
    }
  }

  if (!finiteCount || !Number.isFinite(min) || !Number.isFinite(max)) {
    return { low: 0, high: 1, min: 0, max: 1, finiteCount: 0, constant: false };
  }
  if (max <= min) {
    return { low: min, high: min, min, max: min, finiteCount, constant: true };
  }

  const view = count === samples.length ? samples : samples.subarray(0, count);
  view.sort();

  const lowIndex = count >= 3
    ? Math.min(count - 1, Math.max(0, Math.ceil((count - 1) * lowPct)))
    : 0;
  const highIndex = count >= 3
    ? Math.min(count - 1, Math.max(0, Math.floor((count - 1) * highPct)))
    : count - 1;
  let low = view[lowIndex];
  let high = view[highIndex];

  // When a dominant background value ties both percentiles (e.g. >98% zeros plus sparse
  // foreground and a hot pixel), take symmetric percentiles over the non-background values
  // while anchoring the background side so sparse foregrounds remain visible without outlier blowup.
  if (!Number.isFinite(low) || !Number.isFinite(high) || high <= low) {
    const bg = low;
    let firstBg = 0;
    while (firstBg < count && view[firstBg] < bg) firstBg++;
    let afterBg = firstBg;
    while (afterBg < count && view[afterBg] === bg) afterBg++;
    const nonBgCount = firstBg + (count - afterBg);
    if (nonBgCount > 0) {
      const nonBgAt = (idx) => (idx < firstBg ? view[idx] : view[afterBg + (idx - firstBg)]);
      const nbLowIdx = nonBgCount >= 3
        ? Math.min(nonBgCount - 1, Math.max(0, Math.ceil((nonBgCount - 1) * lowPct)))
        : 0;
      const nbHighIdx = nonBgCount >= 3
        ? Math.min(nonBgCount - 1, Math.max(0, Math.floor((nonBgCount - 1) * highPct)))
        : nonBgCount - 1;
      const lo = Math.min(nbLowIdx, nbHighIdx);
      const hi = Math.max(nbLowIdx, nbHighIdx);
      low = Math.min(bg, nonBgAt(lo));
      high = Math.max(bg, nonBgAt(hi));
    }
  }

  if (!Number.isFinite(low) || !Number.isFinite(high) || high <= low) {
    return { low: min, high: max, min, max, finiteCount, constant: false };
  }
  return { low, high, min, max, finiteCount, constant: false };
}

/** Compute a percentile display window over finite values, immune to extreme outliers. */
export function computeAutoWindow(img, options) {
  const stats = sampleOrderStats(img, options);
  if (!stats.finiteCount) return { low: 0, high: 1, min: 0, max: 1 };
  if (stats.constant) return { low: stats.min, high: stats.min + 1, min: stats.min, max: stats.min + 1 };
  return { low: stats.low, high: stats.high, min: stats.min, max: stats.max };
}
