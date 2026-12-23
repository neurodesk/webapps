const MAX_WINDOW_SAMPLES = 65536;
const SLICE_SAMPLE_TARGET = 4096;

/**
 * Robust 1st-99th percentile display bounds over finite non-zero values.
 * Uses deterministic reservoir sampling so sparse foregrounds never collapse
 * to [0, 0] and extreme outliers never crush tissue contrast.
 */
export function robustDisplayWindow(values) {
  const length = values?.length ?? 0;
  if (!length) return { min: 0, max: 1 };

  let rawMin = Infinity;
  let rawMax = -Infinity;
  let hasZero = false;
  let nonZeroCount = 0;
  const reservoir = new Float64Array(Math.min(length, MAX_WINDOW_SAMPLES));
  let rng = 0x9e3779b9;

  for (let i = 0; i < length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    if (v < rawMin) rawMin = v;
    if (v > rawMax) rawMax = v;
    if (v === 0) {
      hasZero = true;
      continue;
    }
    if (nonZeroCount < MAX_WINDOW_SAMPLES) {
      reservoir[nonZeroCount] = v;
    } else {
      rng ^= rng << 13;
      rng ^= rng >>> 17;
      rng ^= rng << 5;
      const j = (rng >>> 0) % (nonZeroCount + 1);
      if (j < MAX_WINDOW_SAMPLES) reservoir[j] = v;
    }
    nonZeroCount++;
  }

  if (nonZeroCount === 0) return { min: 0, max: 1 };

  const sampleCount = Math.min(nonZeroCount, MAX_WINDOW_SAMPLES);
  const sample = reservoir.subarray(0, sampleCount);
  sample.sort();

  let lo = sample[Math.floor((sampleCount - 1) * 0.01)];
  let hi = sample[Math.floor((sampleCount - 1) * 0.99)];

  if (hasZero && lo > 0 && (lo <= hi * 0.5 || hi <= lo)) lo = 0;
  else if (hasZero && hi < 0 && (hi >= lo * 0.5 || hi <= lo)) hi = 0;

  if (hi <= lo) {
    lo = Math.min(lo, rawMin);
    hi = Math.max(hi, rawMax);
  }
  return hi > lo ? { min: lo, max: hi } : { min: lo, max: lo + 1 };
}

/**
 * Choose an informative initial slice index for 3D slice previews.
 * Continuous volumes apply noise thresholding and a Gaussian centrality prior
 * so mid-volume anatomy beats noisy edge or wider neck/shoulder slices while
 * still landing on off-center slices when the middle is empty. Discrete label
 * maps use a gentle centrality tie-breaker so sparse localized lesions open on
 * their peak slice.
 */
export function bestNonEmptySlice(dims, data, { labels = false, win = null } = {}) {
  const [width, height] = dims;
  const depth = dims[2] ?? 1;
  if (depth <= 1) return 0;
  const plane = width * height;
  if (plane < 1 || !data?.length) return 0;

  const mid = Math.floor(depth / 2);
  const half = Math.max(1, depth / 2);
  const step = plane <= SLICE_SAMPLE_TARGET ? 1 : Math.max(1, Math.floor(Math.sqrt(plane / SLICE_SAMPLE_TARGET)));

  const scorePass = (isForeground, weightForD, sampleStep) => {
    let best = mid;
    let bestScore = 0;
    let maxFg = 0;
    for (let z = 0; z < depth; z++) {
      const off = z * plane;
      let fg = 0;
      if (sampleStep === 1) {
        for (let i = 0; i < plane; i++) {
          if (isForeground(data[off + i])) fg++;
        }
      } else {
        for (let y = 0; y < height; y += sampleStep) {
          const row = off + y * width;
          for (let x = 0; x < width; x += sampleStep) {
            if (isForeground(data[row + x])) fg++;
          }
        }
      }
      if (fg > maxFg) maxFg = fg;
      if (fg === 0) continue;
      const d = (z - mid) / half;
      const score = fg * weightForD(d);
      if (score > bestScore || (score === bestScore && Math.abs(z - mid) < Math.abs(best - mid))) {
        bestScore = score;
        best = z;
      }
    }
    return { best, maxFg };
  };

  const isNonZero = (v) => Number.isFinite(v) && v !== 0;

  if (labels) {
    const labelWeight = (d) => 1 - 0.1 * d * d;
    const primary = scorePass(isNonZero, labelWeight, step);
    if (primary.maxFg > 0) return primary.best;
    if (step > 1) {
      const exact = scorePass(isNonZero, labelWeight, 1);
      if (exact.maxFg > 0) return exact.best;
    }
    return mid;
  }

  const w = win ?? robustDisplayWindow(data);
  const lo = w.min;
  const hi = w.max;
  let signedZeroBg = false;
  if (lo < 0 && hi > 0) {
    let finiteCount = 0;
    let zeroCount = 0;
    const total = Math.min(data.length, plane * depth);
    const zeroStride = Math.max(1, Math.floor(total / 16384));
    for (let i = 0; i < total; i += zeroStride) {
      const v = data[i];
      if (!Number.isFinite(v)) continue;
      finiteCount++;
      if (v === 0) zeroCount++;
    }
    signedZeroBg = finiteCount > 0 && zeroCount / finiteCount > 0.25;
  }

  const scalarWeight = (d) => Math.exp(-2 * d * d);
  const predicate = signedZeroBg
    ? (() => {
        const thresh = 0.05 * Math.max(Math.abs(lo), Math.abs(hi));
        return (v) => Number.isFinite(v) && Math.abs(v) > thresh;
      })()
    : (() => {
        const thresh = lo + 0.1 * (hi - lo);
        return (v) => Number.isFinite(v) && v > thresh;
      })();

  const primary = scorePass(predicate, scalarWeight, step);
  if (primary.maxFg > 0) return primary.best;

  const fallback = scorePass(isNonZero, scalarWeight, step);
  if (fallback.maxFg > 0) return fallback.best;
  if (step > 1) {
    const exact = scorePass(isNonZero, scalarWeight, 1);
    if (exact.maxFg > 0) return exact.best;
  }
  return mid;
}
