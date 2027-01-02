// FLAMeS inference around a patch runner. Pure: no DOM, no ONNX Runtime import (sessions are injected).
//
// Arrays use nnU-Net's axis order. nnU-Net reads a NIfTI volume as a C-order (z, y, x) array
// and then applies the FLAMeS plans' transpose_forward [2, 0, 1], so the network sees (x, z, y):
// the 1 mm target spacing and the 112-voxel patch side run along x. It never reorients, so
// neither do we.

import { cropBox } from '@neurodesk/image-ops/geometry';
import { anisotropicAxis, resampleAnisotropic } from '@neurodesk/image-ops/resample';
import { checkLogits } from '@neurodesk/onnx-inference/activations';
import { normalizeInMask } from '@neurodesk/onnx-inference/normalize';
import {
  windowStarts as windowStartsCore,
  windows as windowsCore,
  gaussianWeights as gaussianWeightsCore,
} from '@neurodesk/onnx-inference/sliding-window';

export { anisotropicAxis, checkLogits };

export const PLAN = Object.freeze({
  patch: Object.freeze([112, 128, 160]),
  spacing: Object.freeze([1, 0.9, 0.9]),
  step: 0.5,
});

const product = (shape) => shape[0] * shape[1] * shape[2];

export function networkGrid(volume) {
  const [nx, ny, nz] = volume.dims;
  const [sx, sy, sz] = [0, 1, 2].map((axis) => Math.hypot(volume.affine[0][axis], volume.affine[1][axis], volume.affine[2][axis]));
  return { shape: [nx, nz, ny], spacing: [sx, sz, sy] };
}

// NIfTI voxel order (x fastest) to the network's C-order (x, z, y), and back.
export function toNetworkOrder(data, dims) {
  const [nx, ny, nz] = dims;
  const out = new data.constructor(data.length);
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) out[(x * nz + z) * ny + y] = data[(z * ny + y) * nx + x];
    }
  }
  return out;
}

export function fromNetworkOrder(data, dims) {
  const [nx, ny, nz] = dims;
  const out = new data.constructor(data.length);
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) out[(z * ny + y) * nx + x] = data[(x * nz + z) * ny + y];
    }
  }
  return out;
}

// Bounding box of the brain mask, as nnU-Net's crop_to_nonzero.
export function brainBox(mask, shape) {
  const lo = [...shape];
  const hi = [-1, -1, -1];
  let i = 0;
  for (let z = 0; z < shape[0]; z++) {
    for (let y = 0; y < shape[1]; y++) {
      for (let x = 0; x < shape[2]; x++, i++) {
        if (!mask[i]) continue;
        const c = [z, y, x];
        for (let a = 0; a < 3; a++) {
          lo[a] = Math.min(lo[a], c[a]);
          hi[a] = Math.max(hi[a], c[a] + 1);
        }
      }
    }
  }
  if (hi[0] < 0) throw new Error('The brain mask is empty.');
  return { lo, hi, shape: hi.map((h, a) => h - lo[a]) };
}

export function cropVolume(data, shape, box) {
  return cropBox(data, shape, box, Float32Array);
}

// Z-score inside the brain, zero outside: nnU-Net's ZScoreNormalization with use_mask_for_norm.
export function normalizeInBrain(image, inside) {
  return normalizeInMask(image, inside, { float32: false, minStd: 1e-8 });
}

export function targetShape(shape, spacing, target = PLAN.spacing) {
  return shape.map((n, a) => Math.round(n * spacing[a] / target[a]));
}

// order 3 for images, 1 for probabilities, as nnU-Net's plans for FLAMeS.
export function resample(data, shape, newShape, spacing, newSpacing, order) {
  return resampleAnisotropic(data, shape, newShape, spacing, newSpacing, order);
}

// Sliding-window origins along one axis, as nnU-Net's compute_steps_for_sliding_window.
export function windowStarts(size, patch, step = PLAN.step) {
  return windowStartsCore(size, patch, step, { round: Math.round });
}

export function windows(shape, patch = PLAN.patch) {
  return windowsCore(shape, patch, PLAN.step, { round: Math.round });
}

// nnU-Net's Gaussian importance map: sigma is an eighth of the patch, peak at the centre.
export function gaussianWeights(patch = PLAN.patch) {
  return gaussianWeightsCore(patch);
}

function padCentered(image, shape, minimum) {
  const padded = shape.map((n, a) => Math.max(n, minimum[a]));
  const before = padded.map((n, a) => Math.floor((n - shape[a]) / 2));
  if (padded.every((n, a) => n === shape[a])) return { image, shape, before };
  const out = new Float32Array(product(padded));
  for (let z = 0; z < shape[0]; z++) {
    for (let y = 0; y < shape[1]; y++) {
      const src = (z * shape[1] + y) * shape[2];
      const dst = ((z + before[0]) * padded[1] + y + before[1]) * padded[2] + before[2];
      out.set(image.subarray(src, src + shape[2]), dst);
    }
  }
  return { image: out, shape: padded, before };
}

// Runs the network over overlapping patches and returns the lesion probability on the
// brain-cropped input grid. `runPatch(tile, fold)` resolves to logits [2, ...patch]. Folds run
// one after another, so a caller holds one model at a time; their logits are averaged, as in nnU-Net.
export async function predictLesions({ image, shape, runPatch, folds = 1, onPatch = () => {}, signal }) {
  const patch = PLAN.patch;
  const padded = padCentered(image, shape, patch);
  const weights = gaussianWeights(patch);
  const origins = windows(padded.shape);
  const sum = new Float32Array(product(padded.shape));
  const weight = new Float32Array(sum.length);
  const tile = new Float32Array(product(patch));
  const voxels = product(patch);
  const passes = [];
  for (let fold = 0; fold < folds; fold++) {
    for (const origin of origins) passes.push([fold, origin]);
  }
  for (const [n, [fold, [z0, y0, x0]]] of passes.entries()) {
    signal?.throwIfAborted();
    let t = 0;
    for (let z = 0; z < patch[0]; z++) {
      for (let y = 0; y < patch[1]; y++) {
        const start = ((z0 + z) * padded.shape[1] + y0 + y) * padded.shape[2] + x0;
        tile.set(padded.image.subarray(start, start + patch[2]), t);
        t += patch[2];
      }
    }
    const logits = await runPatch(tile, fold);
    signal?.throwIfAborted();
    checkLogits(logits);
    t = 0;
    for (let z = 0; z < patch[0]; z++) {
      for (let y = 0; y < patch[1]; y++) {
        const row = ((z0 + z) * padded.shape[1] + y0 + y) * padded.shape[2] + x0;
        for (let x = 0; x < patch[2]; x++, t++) {
          // Averaging logits then taking a two-class softmax needs only their difference.
          sum[row + x] += (logits[voxels + t] - logits[t]) * weights[t];
          weight[row + x] += weights[t];
        }
      }
    }
    onPatch(n + 1, passes.length);
  }
  const probability = new Float32Array(product(shape));
  let o = 0;
  for (let z = 0; z < shape[0]; z++) {
    for (let y = 0; y < shape[1]; y++) {
      const row = ((z + padded.before[0]) * padded.shape[1] + y + padded.before[1]) * padded.shape[2] + padded.before[2];
      for (let x = 0; x < shape[2]; x++, o++) probability[o] = 1 / (1 + Math.exp(-sum[row + x] / weight[row + x]));
    }
  }
  return probability;
}

// FLAIR volume + brain mask → lesion probability on the input grid.
export async function segmentFlair({ volume, brainMask, runPatch, folds, onPatch, signal }) {
  const { shape, spacing } = networkGrid(volume);
  const data = toNetworkOrder(volume.data, volume.dims);
  const mask = toNetworkOrder(Uint8Array.from(brainMask), volume.dims);
  const box = brainBox(mask, shape);
  const inside = new Uint8Array(cropVolume(Float32Array.from(mask), shape, box));
  const image = normalizeInBrain(cropVolume(data, shape, box), inside);
  const resampledShape = targetShape(box.shape, spacing);
  const resampled = resample(image, box.shape, resampledShape, spacing, PLAN.spacing, 3);
  const predicted = await predictLesions({ image: resampled, shape: resampledShape, runPatch, folds, onPatch, signal });
  const cropped = resample(predicted, resampledShape, box.shape, PLAN.spacing, spacing, 1);
  const probability = new Float32Array(product(shape));
  let o = 0;
  for (let a = box.lo[0]; a < box.hi[0]; a++) {
    for (let b = box.lo[1]; b < box.hi[1]; b++) {
      probability.set(cropped.subarray(o, o + box.shape[2]), (a * shape[1] + b) * shape[2] + box.lo[2]);
      o += box.shape[2];
    }
  }
  return {
    probability: fromNetworkOrder(probability, volume.dims),
    windows: windows(resampledShape.map((n, a) => Math.max(n, PLAN.patch[a]))).length,
    resampledShape,
  };
}

// The brain mask of an image that is already skull-stripped.
export function nonzeroMask(volume) {
  const { data } = volume;
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data[i] !== 0 ? 1 : 0;
  return out;
}

// Inputs up to this size are read; finer ones are downsampled straight away (toNetworkResolution).
export const MAX_INPUT_VOXELS = 512 * 1024 * 1024;

// The NIfTI grid with every axis finer than the network's spacing coarsened to it, or null when
// no axis is. Voxel edges stay aligned, as skimage.transform.resize keeps them.
export function networkResolutionGrid(volume) {
  const { shape, spacing } = networkGrid(volume);
  const target = targetShape(shape, spacing);
  const reduced = [0, 1, 2].map((a) => Math.min(shape[a], target[a]));
  if (reduced.every((n, a) => n === shape[a])) return null;
  const [nx, nz, ny] = reduced;
  const dims = [nx, ny, nz];
  const scale = dims.map((n, a) => volume.dims[a] / n);
  const affine = volume.affine.map((row, r) => {
    if (r === 3) return [...row];
    const origin = row[3] + [0, 1, 2].reduce((sum, a) => sum + row[a] * (scale[a] - 1) / 2, 0);
    return [row[0] * scale[0], row[1] * scale[1], row[2] * scale[2], origin];
  });
  return { dims, affine };
}

// A FLAIR finer than FLAMeS's 1 x 0.9 x 0.9 mm grid is resampled to it before brain extraction,
// so SynthStrip, inference and the outputs all run at the resolution the network was trained on.
// segmentFlair's own resampling then has nothing left to do. A nonzero brain mask is taken on the
// input grid and resampled linearly, as the cubic spline rings into the zero background.
export function toNetworkResolution(volume, { skullStripped = false } = {}) {
  const brainMask = skullStripped ? nonzeroMask(volume) : null;
  const grid = networkResolutionGrid(volume);
  if (!grid) return { volume, brainMask, resampledFrom: null };
  const shape = [...volume.dims].reverse();
  const newShape = [...grid.dims].reverse();
  const spacing = (affine) => [2, 1, 0].map((a) => Math.hypot(affine[0][a], affine[1][a], affine[2][a]));
  const resampleTo = (data, order) => resample(data, shape, newShape, spacing(volume.affine), spacing(grid.affine), order);
  return {
    volume: { data: resampleTo(volume.data, 3), ...grid },
    brainMask: brainMask && threshold(resampleTo(brainMask, 1)),
    resampledFrom: volume.dims,
  };
}

// Load one verified graph after the previous fold's session has released its memory.
export async function runFolds({ volume, brainMask, folds, loadModel, createSession, Tensor, onPatch, signal }) {
  if (!Number.isSafeInteger(folds) || folds < 1) throw new Error('A positive fold count is required.');
  if (typeof loadModel !== 'function') throw new Error('A lazy model loader is required.');
  let session = null;
  let loaded = -1;
  const release = async () => {
    const previous = session;
    session = null;
    await previous?.release();
  };
  const open = async (fold) => {
    if (fold === loaded) return;
    await release();
    signal?.throwIfAborted();
    const bytes = await loadModel(fold);
    signal?.throwIfAborted();
    session = await createSession(bytes);
    signal?.throwIfAborted();
    loaded = fold;
  };
  try {
    signal?.throwIfAborted();
    return await segmentFlair({
      volume,
      brainMask,
      folds,
      runPatch: async (tile, fold) => {
        await open(fold);
        const input = new Tensor('float32', tile, [1, 1, ...PLAN.patch]);
        let outputs;
        try {
          outputs = await session.run({ [session.inputNames[0]]: input });
          return await outputs[session.outputNames[0]].getData();
        } finally {
          input.dispose();
          for (const output of Object.values(outputs || {})) output.dispose();
        }
      },
      onPatch,
      signal,
    });
  } finally {
    await release();
  }
}

export function threshold(probability, cutoff = 0.5) {
  const out = new Uint8Array(probability.length);
  for (let i = 0; i < probability.length; i++) out[i] = probability[i] > cutoff ? 1 : 0;
  return out;
}

// 26-connected lesions with voxel counts and centroids (voxel coordinates, x fastest).
export function labelLesions(mask, dims) {
  const [nx, ny, nz] = dims;
  const labels = new Int32Array(mask.length);
  const queue = new Int32Array(mask.length);
  const lesions = [];
  for (let seed = 0; seed < mask.length; seed++) {
    if (!mask[seed] || labels[seed]) continue;
    const id = lesions.length + 1;
    let head = 0;
    let tail = 0;
    let sx = 0;
    let sy = 0;
    let sz = 0;
    queue[tail++] = seed;
    labels[seed] = id;
    while (head < tail) {
      const i = queue[head++];
      const x = i % nx;
      const y = Math.floor(i / nx) % ny;
      const z = Math.floor(i / (nx * ny));
      sx += x;
      sy += y;
      sz += z;
      for (let dz = -1; dz <= 1; dz++) {
        const zz = z + dz;
        if (zz < 0 || zz >= nz) continue;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= ny) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= nx) continue;
            const j = (zz * ny + yy) * nx + xx;
            if (mask[j] && !labels[j]) {
              labels[j] = id;
              queue[tail++] = j;
            }
          }
        }
      }
    }
    lesions.push({ id, voxels: tail, centroid: [sx / tail, sy / tail, sz / tail] });
  }
  return { labels, lesions };
}

export function voxelVolumeMl(affine) {
  const [a, b, c] = [0, 1, 2].map((col) => [0, 1, 2].map((row) => affine[row][col]));
  const det = a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
  return Math.abs(det) / 1000;
}

export function lesionTable(lesions, affine) {
  const ml = voxelVolumeMl(affine);
  const world = ([x, y, z]) => [0, 1, 2].map((r) => affine[r][0] * x + affine[r][1] * y + affine[r][2] * z + affine[r][3]);
  const rows = lesions
    .map((lesion) => ({ ...lesion, ml: lesion.voxels * ml, world: world(lesion.centroid) }))
    .sort((p, q) => q.voxels - p.voxels);
  const lines = ['lesion\tvoxels\tvolume_ml\tx_mm\ty_mm\tz_mm'];
  for (const [n, r] of rows.entries()) {
    lines.push([n + 1, r.voxels, r.ml.toFixed(4), ...r.world.map((v) => v.toFixed(1))].join('\t'));
  }
  return { rows, tsv: `${lines.join('\n')}\n`, totalMl: rows.reduce((s, r) => s + r.ml, 0) };
}
