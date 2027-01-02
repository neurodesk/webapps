// Intensity normalization primitives for MRI/CT deep-learning inference.

/**
 * Z-score normalize a 1D/3D typed array.
 * Supports whole-volume or nonzero-only normalization (`options.nonzeroOnly`),
 * custom minimum std (`options.minStd`), and optional float32 arithmetic matching nnU-Net.
 */
export function zScoreNormalize(data, options = {}) {
  const nonzeroOnly = options.nonzeroOnly ?? false;
  const minStd = options.minStd ?? 0;
  const useFloat32 = options.float32 ?? false;
  const n = data.length;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < n; i += 1) {
    const value = data[i];
    if (nonzeroOnly && value === 0) continue;
    sum += value;
    count += 1;
  }
  if (!count) return new Float32Array(n);
  const mean = useFloat32 ? Math.fround(sum / count) : sum / count;
  let sumSq = 0;
  for (let i = 0; i < n; i += 1) {
    const value = data[i];
    if (nonzeroOnly && value === 0) continue;
    const d = useFloat32 ? Math.fround(value - mean) : value - mean;
    sumSq += d * d;
  }
  const rawStd = Math.sqrt(sumSq / count);
  const std = minStd > 0
    ? (useFloat32 ? Math.fround(Math.max(rawStd, minStd)) : Math.max(rawStd, minStd))
    : (rawStd || 1);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    if (nonzeroOnly && data[i] === 0) continue;
    out[i] = useFloat32 ? Math.fround(data[i] - mean) / std : (data[i] - mean) / std;
  }
  return out;
}

/**
 * Z-score inside a boolean/binary mask, zero outside (nnU-Net `ZScoreNormalization`
 * with `use_mask_for_norm=True`).
 */
export function normalizeInMask(image, inside, { float32 = false, minStd = 1e-8 } = {}) {
  const len = image.length;
  let n = 0;
  let sum = 0;
  for (let i = 0; i < len; i += 1) {
    if (inside[i]) {
      n += 1;
      sum += image[i];
    }
  }
  const out = new Float32Array(len);
  if (n === 0) return out;
  const mean = float32 ? Math.fround(sum / n) : sum / n;
  let squares = 0;
  for (let i = 0; i < len; i += 1) {
    if (inside[i]) {
      const d = float32 ? Math.fround(image[i] - mean) : image[i] - mean;
      squares += d * d;
    }
  }
  const rawStd = Math.sqrt(squares / n);
  const std = float32 ? Math.fround(Math.max(rawStd, minStd)) : Math.max(rawStd, minStd);
  for (let i = 0; i < len; i += 1) {
    out[i] = inside[i]
      ? (float32 ? Math.fround(image[i] - mean) / std : (image[i] - mean) / std)
      : 0;
  }
  return out;
}

/**
 * nnU-Net `CTNormalization`: clamp intensities to `[percentile_00_5, percentile_99_5]`,
 * then normalize with `(x - mean) / max(std, 1e-8)`.
 */
export function normalizeCT(data, intensityProperties) {
  const lo = intensityProperties.percentile_00_5;
  const hi = intensityProperties.percentile_99_5;
  const mean = intensityProperties.mean;
  const std = Math.max(intensityProperties.std, 1e-8);
  const out = new Float32Array(data.length);
  for (let i = 0; i < data.length; i += 1) {
    let v = data[i];
    if (v < lo) v = lo;
    else if (v > hi) v = hi;
    out[i] = (v - mean) / std;
  }
  return out;
}

/** Shift minimum to 0, divide by the 99th percentile of positive voxels, and clip to `[0, 1]`. */
export function p99Normalize(data) {
  let min = Infinity;
  for (let i = 0; i < data.length; i += 1) {
    if (data[i] < min) min = data[i];
  }
  if (!Number.isFinite(min)) min = 0;
  const shifted = new Float32Array(data.length);
  let count = 0;
  for (let i = 0; i < data.length; i += 1) {
    shifted[i] = data[i] - min;
    if (shifted[i] > 0) count += 1;
  }
  let p99 = 0;
  if (count) {
    const nonzero = new Float32Array(count);
    let cursor = 0;
    for (let i = 0; i < shifted.length; i += 1) {
      if (shifted[i] > 0) nonzero[cursor++] = shifted[i];
    }
    nonzero.sort();
    p99 = nonzero[Math.floor(count * 0.99)];
  }
  const denom = p99 || 1;
  const out = new Float32Array(data.length);
  for (let i = 0; i < data.length; i += 1) out[i] = Math.min(1, Math.max(0, shifted[i] / denom));
  return { data: out, min, p99 };
}
