/**
 * Robust display-window calculation for N4 viewer contrast.
 *
 * Delegates percentile sampling to `@neurodesk/webapp-components/volume` so
 * outside-mask N4 bias-extrapolation spikes cannot inflate NiiVue's automatic
 * contrast window and darken the corrected brain, without altering saved voxels.
 */

import { sampleOrderStats } from "@neurodesk/webapp-components/volume";

/** Return the first 3D volume (frame 0) of a 3D or 4D flattened buffer. */
export function firstFrame(data, dims) {
  const voxels = dims[0] * dims[1] * dims[2];
  if (voxels <= 0 || data.length <= voxels) return data;
  return typeof data.subarray === "function" ? data.subarray(0, voxels) : data.slice(0, voxels);
}

/**
 * Compute robust `[calMin, calMax]` viewer bounds for a 3D volume.
 *
 * When a binary `mask` is supplied, upper bounds are estimated strictly from
 * finite voxels inside the mask so outside-mask bias-field blowups are ignored.
 * Returns `null` when the input is empty, non-finite, or constant.
 */
export function robustWindow(
  data,
  { mask = null, lowPct = 0.02, highPct = 0.98, anchorBackground = true } = {},
) {
  if (!data || typeof data.length !== "number" || data.length === 0) return null;
  if (!(lowPct >= 0 && highPct <= 1 && lowPct < highPct)) {
    throw new RangeError(`Invalid percentile bounds: [${lowPct}, ${highPct}]`);
  }

  const useMask = Boolean(mask && mask.length === data.length);
  if (!useMask) {
    const stats = sampleOrderStats(data, { lowPct, highPct });
    if (!stats.finiteCount || stats.constant || stats.high <= stats.low) return null;
    return [stats.low, stats.high];
  }

  let maskedCount = 0;
  let totalPos = 0;
  let totalNonPos = 0;
  for (let i = 0; i < data.length; i += 1) {
    const value = data[i];
    if (!Number.isFinite(value)) continue;
    if (value > 0) totalPos += 1;
    else totalNonPos += 1;
    if (mask[i]) maskedCount += 1;
  }
  if (maskedCount === 0) {
    return robustWindow(data, { lowPct, highPct, anchorBackground });
  }

  const maskedValues = new Float64Array(maskedCount);
  let offset = 0;
  for (let i = 0; i < data.length; i += 1) {
    const value = data[i];
    if (!Number.isFinite(value) || !mask[i]) continue;
    maskedValues[offset] = value;
    offset += 1;
  }

  const maskedStats = sampleOrderStats(maskedValues, { lowPct, highPct });
  if (!maskedStats.finiteCount) return null;

  let calMin = maskedStats.low;
  const calMax = maskedStats.high;

  if (anchorBackground && maskedStats.max > 0) {
    if (totalNonPos >= Math.max(1, Math.round(totalPos * lowPct))) {
      calMin = Math.min(calMin, 0);
    } else {
      const fullStats = sampleOrderStats(data, { lowPct, highPct });
      if (fullStats.finiteCount && fullStats.low < calMin) {
        calMin = fullStats.low;
      }
    }
  }

  if (!Number.isFinite(calMin) || !Number.isFinite(calMax) || calMax <= calMin) {
    if (maskedStats.max > maskedStats.min) return [maskedStats.min, maskedStats.max];
    const fullStats = sampleOrderStats(data, { lowPct, highPct });
    return fullStats.finiteCount && !fullStats.constant ? [fullStats.min, fullStats.max] : null;
  }

  return [calMin, calMax];
}
