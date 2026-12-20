// SPDX-License-Identifier: Apache-2.0
// The array steps of the Synb0-DisCo port (synb0/pipeline.js) that are not a registration, a
// resampling or the network: the white-matter scaling that stands in for FreeSurfer's
// mri_normalize, the network's padding, axis order and intensity scaling (Synb0-DisCo v3.1
// src/inference.py), fslmaths -s, and the mask overlap of the registration check. Volumes are
// x-fastest, as the NIfTI reader returns them.
import { percentileSorted, roundHalfEven } from '../syn/numerics.js';

/** mri_normalize's white-matter target, which Synb0-DisCo's T1 scaling (/150) expects. */
export const WM_TARGET = 110;
/** The network's grid: Synb0-DisCo's 2.5 mm MNI atlas (77 x 91 x 77), padded to 80 x 96 x 80. */
export const ATLAS_DIMS = Object.freeze([77, 91, 77]);
/** inference.py's np.pad widths per axis, [before, after]. */
export const PAD = Object.freeze([[2, 1], [3, 2], [2, 1]]);
export const PADDED_DIMS = Object.freeze(ATLAS_DIMS.map((n, a) => n + PAD[a][0] + PAD[a][1]));
/** inference.py divides the T1 by 150 before mapping it to [-1, 1]. */
export const T1_SCALE = 150;

/** SciPy's sampled Gaussian kernel (truncate 4, radius int(4 sigma + 0.5)), normalised. */
export function gaussianKernel(sigma) {
  const radius = Math.trunc(4 * sigma + 0.5);
  const kernel = new Float64Array(2 * radius + 1);
  let sum = 0;
  for (let k = -radius; k <= radius; k++) {
    const value = Math.exp(-0.5 * (k / sigma) ** 2);
    kernel[k + radius] = value;
    sum += value;
  }
  return kernel.map((value) => value / sum);
}

/** scipy.ndimage.gaussian_filter1d with mode 'reflect' (d c b a | a b c d | d c b a). */
export function gaussianFilter1d(values, sigma) {
  const kernel = gaussianKernel(sigma);
  const radius = (kernel.length - 1) / 2;
  const n = values.length;
  const reflect = (i) => {
    const period = 2 * n;
    const j = ((i % period) + period) % period;
    return j < n ? j : period - 1 - j;
  };
  return Float64Array.from(values, (_, i) => {
    let sum = 0;
    for (let k = -radius; k <= radius; k++) sum += kernel[k + radius] * values[reflect(i + k)];
    return sum;
  });
}

/**
 * fslmaths -s sigma as scipy.ndimage.gaussian_filter(mode='constant') does it: a separable
 * Gaussian of `sigma` mm with zeros outside the image.
 */
export function gaussianSmooth(data, dims, voxelSizes, sigma) {
  let out = Float64Array.from(data);
  if (!(sigma > 0)) return out;
  const strides = [1, dims[0], dims[0] * dims[1]];
  for (let axis = 0; axis < 3; axis++) {
    const kernel = gaussianKernel(sigma / voxelSizes[axis]);
    const radius = (kernel.length - 1) / 2;
    const n = dims[axis];
    const stride = strides[axis];
    const next = new Float64Array(out.length);
    const line = new Float64Array(n);
    for (let start = 0; start < out.length; start++) {
      // The first voxel of each line along `axis`.
      if (Math.floor(start / stride) % n !== 0) continue;
      for (let i = 0; i < n; i++) line[i] = out[start + i * stride];
      for (let i = 0; i < n; i++) {
        let sum = 0;
        const lo = Math.max(-radius, -i);
        const hi = Math.min(radius, n - 1 - i);
        for (let k = lo; k <= hi; k++) sum += kernel[k + radius] * line[i + k];
        next[start + i * stride] = sum;
      }
    }
    out = next;
  }
  return out;
}

/**
 * numpy.histogram(values, bins, range=[lo, hi]): equal bins, the last one closed, values
 * outside the range left out.
 */
export function histogram(values, bins, lo, hi) {
  const counts = new Float64Array(bins);
  const width = (hi - lo) / bins;
  for (const value of values) {
    if (value < lo || value > hi) continue;
    counts[value === hi ? bins - 1 : Math.min(bins - 1, Math.floor((value - lo) / width))]++;
  }
  return { counts, edges: Float64Array.from({ length: bins + 1 }, (_, i) => lo + i * width) };
}

/**
 * The white-matter intensity of a bias-corrected T1w inside its brain mask: the brightest peak of
 * the brain's histogram (256 bins up to the 99.5th percentile, voxels below the 1st percentile
 * left out, smoothed by a Gaussian of 2 bins) that is at least 30 % as high as the highest. White
 * matter is the brightest tissue of a T1w; grey matter's peak is often the higher one.
 */
export function whiteMatterPeak(data, mask) {
  const brain = Float64Array.from(data.filter((_, i) => mask[i] > 0)).sort();
  if (brain.length < 100) throw new Error('The T1w brain mask holds too few voxels to find the white matter.');
  const floor = percentileSorted(brain, 1);
  const kept = brain.filter((value) => value > floor);
  const top = percentileSorted(kept, 99.5);
  if (!(top > 0)) throw new Error('The T1w brain has no positive intensities.');
  const { counts, edges } = histogram(kept, 256, 0, top);
  const smooth = gaussianFilter1d(counts, 2);
  const highest = Math.max(...smooth);
  let peak = -1;
  for (let i = 1; i < smooth.length - 1; i++) {
    if (smooth[i] >= smooth[i - 1] && smooth[i] > smooth[i + 1] && smooth[i] >= 0.3 * highest) peak = i;
  }
  if (peak < 0) throw new Error('The T1w brain histogram has no peak to take as white matter.');
  return 0.5 * (edges[peak] + edges[peak + 1]);
}

/** mri_normalize's output as Synb0-DisCo uses it: white matter at 110, rounded to uint8. */
export function normalizeT1(data, mask) {
  const peak = whiteMatterPeak(data, mask);
  const scale = WM_TARGET / peak;
  const out = Uint8Array.from(data, (value) => Math.min(255, Math.max(0, roundHalfEven(value * scale))));
  return { data: out, peak, scale };
}

/**
 * numpy.percentile of the volume padded with zeros to `padded` values: the padding counts, as in
 * inference.py.
 */
export function paddedPercentile(data, q, padded = PADDED_DIMS[0] * PADDED_DIMS[1] * PADDED_DIMS[2]) {
  const sorted = Float64Array.from(data).sort();
  const zeros = new Float64Array(padded - data.length);
  const all = new Float64Array(padded);
  // Merge the zeros in: values below zero first, then the zeros, then the rest.
  let negative = 0;
  while (negative < sorted.length && sorted[negative] < 0) negative++;
  all.set(sorted.subarray(0, negative), 0);
  all.set(zeros, negative);
  all.set(sorted.subarray(negative), negative + zeros.length);
  return percentileSorted(all, q);
}

/**
 * The network input of inference.py: both atlas-grid volumes padded to 80 x 96 x 80, in torch
 * order (1, 2, z, x, y), the b0 divided by its 99th percentile and the T1 by 150, each mapped to
 * [-1, 1]. Returns { input: Float32Array, shape, b0Scale }.
 */
export function networkInput(b0, t1) {
  const [nx, ny, nz] = ATLAS_DIMS;
  const [px, py, pz] = PADDED_DIMS;
  if (b0.length !== nx * ny * nz || t1.length !== b0.length) throw new Error(`The network inputs must be on the ${ATLAS_DIMS.join(' x ')} atlas grid.`);
  const b0Scale = paddedPercentile(b0, 99);
  if (!(b0Scale > 0)) throw new Error('The b0 on the atlas grid is empty: check the registrations.');
  const channel = px * py * pz;
  const input = new Float32Array(2 * channel);
  // Padding is 0 before scaling, so -1 after.
  input.fill(-1);
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const i = x + nx * (y + ny * z);
        const t = (y + PAD[1][0]) + py * ((x + PAD[0][0]) + px * (z + PAD[2][0]));
        input[t] = (b0[i] / b0Scale) * 2 - 1;
        input[channel + t] = (t1[i] / T1_SCALE) * 2 - 1;
      }
    }
  }
  return { input, shape: [1, 2, pz, px, py], b0Scale };
}

/** One fold's output (1, 1, z, x, y) back on the atlas grid, x-fastest, in b0 intensities. */
export function networkOutput(output, b0Scale) {
  const [nx, ny, nz] = ATLAS_DIMS;
  const [px, py, pz] = PADDED_DIMS;
  if (output.length !== px * py * pz) throw new Error(`A fold returned ${output.length} values, not ${px * py * pz}.`);
  const out = new Float64Array(nx * ny * nz);
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const t = (y + PAD[1][0]) + py * ((x + PAD[0][0]) + px * (z + PAD[2][0]));
        out[x + nx * (y + ny * z)] = ((output[t] + 1) / 2) * b0Scale;
      }
    }
  }
  return out;
}

/** The Dice overlap of two binary volumes (> 0). */
export function dice(a, b) {
  let both = 0;
  let total = 0;
  for (let i = 0; i < a.length; i++) {
    const p = a[i] > 0;
    const q = b[i] > 0;
    if (p && q) both++;
    total += p + q;
  }
  return total ? (2 * both) / total : 0;
}
