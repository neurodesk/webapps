/**
 * Robust display-window estimation for Degibbs viewer contrast.
 *
 * Delegates percentile sampling to `@neurodesk/webapp-components/volume` and
 * applies the same 2nd–98th percentile window to both loaded input and
 * Gibbs-unringed float32 output so before/after contrast stays comparable
 * rather than letting raw header maxima dim the displayed brain.
 */

import { sampleOrderStats } from "@neurodesk/webapp-components/volume";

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

  const stats = sampleOrderStats(data, { lowPct, highPct });
  if (!stats.finiteCount || stats.constant || !Number.isFinite(stats.low) || !Number.isFinite(stats.high) || stats.high <= stats.low) {
    return null;
  }

  return [stats.low, stats.high];
}
