// Quantitative image & segmentation evaluation metrics: Dice, Jaccard, PSNR, and 95th-percentile Hausdorff distance.
import { computeSquaredEdt3D } from './edt.js';

/** Binary or label-specific Sørensen–Dice similarity coefficient in [0, 1]. */
export function dice(a, b, label = null) {
  if (a.length !== b.length) throw new Error('Masks must have equal length.');
  let inter = 0;
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const inA = label === null ? Boolean(a[i]) : a[i] === label;
    const inB = label === null ? Boolean(b[i]) : b[i] === label;
    if (inA) sumA += 1;
    if (inB) sumB += 1;
    if (inA && inB) inter += 1;
  }
  if (sumA + sumB === 0) return 1;
  return (2 * inter) / (sumA + sumB);
}

/** Binary or label-specific Jaccard index (IoU) in [0, 1]. */
export function jaccard(a, b, label = null) {
  if (a.length !== b.length) throw new Error('Masks must have equal length.');
  let inter = 0;
  let union = 0;
  for (let i = 0; i < a.length; i += 1) {
    const inA = label === null ? Boolean(a[i]) : a[i] === label;
    const inB = label === null ? Boolean(b[i]) : b[i] === label;
    if (inA || inB) union += 1;
    if (inA && inB) inter += 1;
  }
  if (union === 0) return 1;
  return inter / union;
}

/** Peak signal-to-noise ratio (dB) between two scalar arrays. */
export function psnr(a, b, dataRange = null) {
  if (a.length !== b.length) throw new Error('Arrays must have equal length.');
  if (!a.length) return Number.NaN;
  let mse = 0;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < a.length; i += 1) {
    const diff = a[i] - b[i];
    mse += diff * diff;
    if (dataRange === null) {
      if (a[i] < min) min = a[i];
      if (a[i] > max) max = a[i];
    }
  }
  mse /= a.length;
  if (mse === 0) return Infinity;
  const range = dataRange ?? (max - min);
  if (!(range > 0)) return Number.NaN;
  return 10 * Math.log10((range * range) / mse);
}

function surfaceMask6(mask, dims) {
  const [nx, ny, nz] = dims;
  const slice = nx * ny;
  const surface = new Uint8Array(mask.length);
  for (let z = 0; z < nz; z += 1) {
    const zOff = z * slice;
    for (let y = 0; y < ny; y += 1) {
      const row = zOff + y * nx;
      for (let x = 0; x < nx; x += 1) {
        const idx = row + x;
        if (!mask[idx]) continue;
        if (
          x === 0 || x === nx - 1
          || y === 0 || y === ny - 1
          || z === 0 || z === nz - 1
          || !mask[idx - 1] || !mask[idx + 1]
          || !mask[idx - nx] || !mask[idx + nx]
          || !mask[idx - slice] || !mask[idx + slice]
        ) {
          surface[idx] = 1;
        }
      }
    }
  }
  return surface;
}

/**
 * Symmetric 95th-percentile Hausdorff distance (HD95, in physical spacing units)
 * between two 3D binary masks using exact 3D anisotropic EDT.
 */
export function hausdorffDistance95(maskA, maskB, dims, spacing = [1, 1, 1], percentile = 0.95) {
  const surfA = surfaceMask6(maskA, dims);
  const surfB = surfaceMask6(maskB, dims);
  let countA = 0;
  let countB = 0;
  for (let i = 0; i < surfA.length; i += 1) {
    if (surfA[i]) countA += 1;
    if (surfB[i]) countB += 1;
  }
  if (countA === 0 && countB === 0) return 0;
  if (countA === 0 || countB === 0) return Infinity;

  const distToB = computeSquaredEdt3D(surfB, dims, spacing, { seedIsZero: true });
  const distToA = computeSquaredEdt3D(surfA, dims, spacing, { seedIsZero: true });
  const distances = new Float64Array(countA + countB);
  let cursor = 0;
  for (let i = 0; i < surfA.length; i += 1) {
    if (surfA[i]) { distances[cursor] = Math.sqrt(distToB[i]); cursor += 1; }
    if (surfB[i]) { distances[cursor] = Math.sqrt(distToA[i]); cursor += 1; }
  }
  distances.sort();
  const pos = Math.min(1, Math.max(0, percentile)) * (distances.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(distances.length - 1, lo + 1);
  const frac = pos - lo;
  return distances[lo] * (1 - frac) + distances[hi] * frac;
}
