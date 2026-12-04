const MAX_SORT_SAMPLES = 65536;
const INV_2_32 = 1 / 4294967296;
const CHUNK_BLOCK = 16384;
const DEFAULT_BUDGET_MS = 8;

function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function defaultYieldTask() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function createOrderStatsScanner(img) {
  const capacity = Math.min(img.length, MAX_SORT_SAMPLES);
  const samples = new Float64Array(capacity);
  let min = Infinity;
  let max = -Infinity;
  let finiteCount = 0;
  let count = 0;
  let index = 0;
  let prng = 0x9e3779b9;
  let w = 0;
  let skip = -1;

  const nextUniform = () => {
    prng ^= prng << 13;
    prng ^= prng >>> 17;
    prng ^= prng << 5;
    return (prng >>> 0) * INV_2_32;
  };
  const nextSkip = (weight) => Math.floor(Math.log(nextUniform()) / Math.log(1 - Math.min(weight, 1 - 1e-12)));

  return {
    get index() { return index; },
    scanTo(end) {
      const limit = Math.min(end, img.length);
      for (let i = index; i < limit; i++) {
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
      index = limit;
    },
    finalize(lowPct, highPct) {
      if (!finiteCount || !Number.isFinite(min) || !Number.isFinite(max)) {
        return { low: 0, high: 1, min: 0, max: 1, finiteCount: 0, constant: false };
      }
      if (max <= min) {
        return { low: min, high: min, min, max: min, finiteCount, constant: true };
      }

      const view = count === samples.length ? samples : samples.subarray(0, count);
      view.sort();

      const symmetric = Math.abs((lowPct + highPct) - 1) < 1e-12;
      const percentileIndices = (n) => {
        if (n < 3) return [0, n - 1];
        const lo = Math.min(n - 1, Math.max(0, Math.ceil((n - 1) * lowPct)));
        const hi = symmetric
          ? Math.min(n - 1, Math.max(0, (n - 1) - lo))
          : Math.min(n - 1, Math.max(0, Math.floor((n - 1) * highPct)));
        return [Math.min(lo, hi), Math.max(lo, hi)];
      };

      const [lowIndex, highIndex] = percentileIndices(count);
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
          const [lo, hi] = percentileIndices(nonBgCount);
          low = Math.min(bg, nonBgAt(lo));
          high = Math.max(bg, nonBgAt(hi));
        }
      }

      if (!Number.isFinite(low) || !Number.isFinite(high) || high <= low) {
        return { low: min, high: max, min, max, finiteCount, constant: false };
      }
      return { low, high, min, max, finiteCount, constant: false };
    },
  };
}

/**
 * Compute exact min/max and bounded percentile statistics in a single pass over `img`,
 * immune to extreme outliers, 3D/4D grid-stride aliasing, and sparse foreground ties.
 * Uses deterministic uniform reservoir sampling (Vitter Algorithm L, up to 65,536 finite values).
 */
export function sampleOrderStats(img, { lowPct = 0.02, highPct = 0.998 } = {}) {
  if (!img?.length) {
    return { low: 0, high: 1, min: 0, max: 1, finiteCount: 0, constant: false };
  }
  const scanner = createOrderStatsScanner(img);
  scanner.scanTo(img.length);
  return scanner.finalize(lowPct, highPct);
}

/**
 * Time-sliced asynchronous counterpart to `sampleOrderStats`, yielding every `budgetMs`
 * (~8ms default) across the voxel scan and once before the final 65,536-sample sort so
 * large 3D/4D volumes refine contrast statistics without blocking the main thread.
 * Returns `null` if aborted via `signal`; produces results bit-for-bit identical to `sampleOrderStats`.
 */
export async function sampleOrderStatsAsync(
  img,
  { lowPct = 0.02, highPct = 0.998, budgetMs = DEFAULT_BUDGET_MS, signal, yieldTask = defaultYieldTask } = {},
) {
  if (signal?.aborted) return null;
  if (!img?.length) {
    return { low: 0, high: 1, min: 0, max: 1, finiteCount: 0, constant: false };
  }
  if (img.length <= MAX_SORT_SAMPLES) {
    return sampleOrderStats(img, { lowPct, highPct });
  }
  const safeBudget = Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : DEFAULT_BUDGET_MS;
  const scanner = createOrderStatsScanner(img);
  while (scanner.index < img.length) {
    if (signal?.aborted) return null;
    const chunkStart = nowMs();
    do {
      scanner.scanTo(scanner.index + CHUNK_BLOCK);
    } while (scanner.index < img.length && (nowMs() - chunkStart) < safeBudget);
    await yieldTask();
    if (signal?.aborted) return null;
  }
  return scanner.finalize(lowPct, highPct);
}

/** Compute a percentile display window over finite values, immune to extreme outliers. */
export function computeAutoWindow(img, options) {
  const stats = sampleOrderStats(img, options);
  if (!stats.finiteCount) return { low: 0, high: 1, min: 0, max: 1 };
  if (stats.constant) return { low: stats.min, high: stats.min + 1, min: stats.min, max: stats.min + 1 };
  return { low: stats.low, high: stats.high, min: stats.min, max: stats.max };
}
