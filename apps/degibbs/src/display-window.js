/**
 * Robust display-window estimation for Degibbs viewer contrast.
 *
 * Keeps before/after float32 Gibbs-unringing previews comparable in NiiVue by
 * computing 2nd–98th percentile foreground display bounds rather than letting
 * `createNiftiFromData`'s raw header maximum dim the displayed brain.
 */

const SAMPLE_CAP = 65536;
const INV_2_32 = 1 / 4294967296;

function createSampler(limit) {
  const buffer = new Float64Array(limit);
  let seen = 0;
  let count = 0;
  let seed = 0x85ebca6b;

  const uniform = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) * INV_2_32;
  };

  return {
    get count() {
      return count;
    },
    push(value) {
      seen += 1;
      if (count < limit) {
        buffer[count] = value;
        count += 1;
        return;
      }
      const index = Math.floor(uniform() * seen);
      if (index < limit) buffer[index] = value;
    },
    toSorted() {
      const slice = count === buffer.length ? buffer : buffer.subarray(0, count);
      slice.sort();
      return slice;
    },
  };
}

function quantile(sorted, fraction) {
  if (sorted.length === 1) return sorted[0];
  const position = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * fraction)));
  return sorted[position];
}

/** Extract the first 3D frame from a flattened 3D or 4D volume buffer. */
export function volumeFrameSlice(data, dims) {
  const frameVoxels = dims[0] * dims[1] * dims[2];
  if (frameVoxels <= 0 || data.length <= frameVoxels) return data;
  return typeof data.subarray === "function" ? data.subarray(0, frameVoxels) : data.slice(0, frameVoxels);
}

/**
 * Compute outlier-resistant `[calMin, calMax]` contrast bounds for viewer display.
 * Does not modify any voxel values in `data`.
 */
export function computeDisplayWindow(data, { lowPct = 0.02, highPct = 0.98 } = {}) {
  if (!data || typeof data.length !== "number" || data.length === 0) return null;
  if (!(lowPct >= 0 && highPct <= 1 && lowPct < highPct)) {
    throw new RangeError(`Invalid display percentiles: [${lowPct}, ${highPct}]`);
  }

  const limit = Math.min(data.length, SAMPLE_CAP);
  const positive = createSampler(limit);
  const finite = createSampler(limit);
  let finiteCount = 0;
  let positiveCount = 0;
  let nonPositiveCount = 0;
  let min = Infinity;
  let max = -Infinity;

  for (let i = 0; i < data.length; i += 1) {
    const value = data[i];
    if (!Number.isFinite(value)) continue;
    finiteCount += 1;
    if (value < min) min = value;
    if (value > max) max = value;
    finite.push(value);
    if (value > 0) {
      positiveCount += 1;
      positive.push(value);
    } else {
      nonPositiveCount += 1;
    }
  }

  if (finiteCount === 0 || max <= min) return null;

  const sorted = positive.count > 0 ? positive.toSorted() : finite.toSorted();
  let calMin = quantile(sorted, lowPct);
  const calMax = quantile(sorted, highPct);

  if (positive.count > 0 && nonPositiveCount >= Math.max(1, Math.round(positiveCount * lowPct))) {
    calMin = 0;
  }

  if (!Number.isFinite(calMin) || !Number.isFinite(calMax) || calMax <= calMin) {
    const lo = sorted[0];
    const hi = sorted[sorted.length - 1];
    if (hi > lo) return [lo, hi];
    return max > min ? [min, max] : null;
  }

  return [calMin, calMax];
}
