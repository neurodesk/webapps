// Pure helpers for per-vertex overlay values: multi-map frame slicing,
// finite extents, and robust display windows.

/**
 * Check that a flat overlay array holds one or more whole maps for `vertexCount`
 * vertices, returning the map count.
 *
 * @param {number} valueCount
 * @param {number} vertexCount
 * @param {string} [subject]
 * @returns {number} whole number of maps (>= 1)
 */
export function validateOverlayLength(valueCount, vertexCount, subject = 'overlay') {
  if (!Number.isInteger(vertexCount) || vertexCount <= 0) {
    throw new Error('surface has no vertices');
  }
  if (!Number.isInteger(valueCount) || valueCount <= 0 || valueCount % vertexCount !== 0) {
    throw new Error(
      `${subject} has ${valueCount} values but the surface has ` +
      `${vertexCount} vertices — it belongs to a different mesh`
    );
  }
  return valueCount / vertexCount;
}

/**
 * Extract one map (0-based `frameIndex`) from a flat multi-map overlay array.
 *
 * @param {Float32Array|ArrayLike<number>} allValues length frameCount * vertexCount
 * @param {number} vertexCount
 * @param {number} [frameIndex]
 * @returns {Float32Array}
 */
export function extractOverlayFrame(allValues, vertexCount, frameIndex = 0) {
  const frameCount = validateOverlayLength(allValues?.length ?? 0, vertexCount);
  const clamped = Math.min(Math.max(0, Math.trunc(frameIndex)), frameCount - 1);
  const start = clamped * vertexCount;
  const end = start + vertexCount;
  if (allValues instanceof Float32Array) {
    return Float32Array.from(allValues.subarray(start, end));
  }
  const out = new Float32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) {
    out[i] = allValues[start + i];
  }
  return out;
}

/**
 * Finite min and max of a value array, ignoring NaN and Infinity.
 * Falls back to { min: 0, max: 1 } when no value is finite.
 *
 * @param {ArrayLike<number>} values
 * @returns {{min: number, max: number}}
 */
export function finiteRange(values) {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < (values?.length || 0); i++) {
    const value = values[i];
    if (!Number.isFinite(value)) continue;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  if (min > max) return { min: 0, max: 1 };
  return { min, max };
}

/**
 * 2nd-98th percentile, so a handful of outliers cannot flatten the display.
 * Sampled rather than fully sorted: 20k samples is plenty to place a percentile
 * and keeps this well under a millisecond on a 160k-vertex overlay.
 *
 * @param {ArrayLike<number>} values
 * @param {number} [lowPercentile]
 * @param {number} [highPercentile]
 * @returns {{low: number, high: number}}
 */
export function robustRange(values, lowPercentile = 0.02, highPercentile = 0.98) {
  const total = values?.length || 0;
  if (!total) return { low: 0, high: 1 };

  const stride = Math.max(1, Math.floor(total / 20000));
  const sample = [];
  for (let i = 0; i < total; i += stride) {
    const value = values[i];
    if (Number.isFinite(value)) sample.push(value);
  }
  if (!sample.length) return { low: 0, high: 1 };
  sample.sort((a, b) => a - b);

  const low = sample[Math.floor(lowPercentile * (sample.length - 1))];
  const high = sample[Math.floor(highPercentile * (sample.length - 1))];
  // A constant overlay would give a zero-width window and render as one colour.
  return high > low ? { low, high } : { low, high: low + 1e-6 };
}
