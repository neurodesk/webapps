/**
 * Robust display-window calculation for N4 viewer contrast.
 *
 * Computes percentile display bounds `[calMin, calMax]` without altering saved
 * voxel intensities, so outside-mask N4 bias-extrapolation spikes cannot inflate
 * NiiVue's automatic contrast window and darken the corrected brain.
 */

const MAX_RESERVOIR_SAMPLES = 65536;
const INV_2_32 = 1 / 4294967296;

function createReservoir(capacity) {
  const samples = new Float64Array(capacity);
  let seen = 0;
  let count = 0;
  let state = 0x9e3779b9;

  const nextUniform = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) * INV_2_32;
  };

  return {
    get count() {
      return count;
    },
    add(value) {
      seen += 1;
      if (count < capacity) {
        samples[count] = value;
        count += 1;
        return;
      }
      const slot = Math.floor(nextUniform() * seen);
      if (slot < capacity) samples[slot] = value;
    },
    sorted() {
      const view = count === samples.length ? samples : samples.subarray(0, count);
      view.sort();
      return view;
    },
  };
}

function percentile(sorted, fraction) {
  if (sorted.length === 1) return sorted[0];
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * fraction)));
  return sorted[index];
}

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
  const cap = Math.min(data.length, MAX_RESERVOIR_SAMPLES);
  const posSamples = createReservoir(cap);
  const allSamples = createReservoir(cap);
  const backgroundPosSamples = useMask && anchorBackground ? createReservoir(cap) : null;

  let totalFinite = 0;
  let totalPos = 0;
  let totalNonPos = 0;
  let allMin = Infinity;
  let allMax = -Infinity;

  for (let i = 0; i < data.length; i += 1) {
    const value = data[i];
    if (!Number.isFinite(value)) continue;
    totalFinite += 1;
    if (value < allMin) allMin = value;
    if (value > allMax) allMax = value;
    if (value > 0) {
      totalPos += 1;
      backgroundPosSamples?.add(value);
    } else {
      totalNonPos += 1;
    }
    if (useMask && !mask[i]) continue;
    allSamples.add(value);
    if (value > 0) posSamples.add(value);
  }

  if (totalFinite === 0 || allMax <= allMin) return null;

  const pool = posSamples.count > 0 ? posSamples : allSamples;
  const values = pool.sorted();
  if (values.length === 0) {
    return useMask ? robustWindow(data, { lowPct, highPct, anchorBackground }) : null;
  }

  let calMin = percentile(values, lowPct);
  const calMax = percentile(values, highPct);

  if (anchorBackground && posSamples.count > 0) {
    if (totalNonPos >= Math.max(1, Math.round(totalPos * lowPct))) {
      calMin = 0;
    } else if (backgroundPosSamples && backgroundPosSamples.count > 0) {
      const backgroundLow = percentile(backgroundPosSamples.sorted(), lowPct);
      if (backgroundLow < calMin) calMin = backgroundLow;
    }
  }

  if (!Number.isFinite(calMin) || !Number.isFinite(calMax) || calMax <= calMin) {
    const poolMin = values[0];
    const poolMax = values[values.length - 1];
    if (poolMax > poolMin) return [poolMin, poolMax];
    if (allMax > allMin) return [allMin, allMax];
    return null;
  }

  return [calMin, calMax];
}
