// GlioMODA inference: nnU-Net 2.5.2's predict_from_files around a patch runner. Pure: no DOM and
// no ONNX Runtime import (the runner is injected).
//
// nnU-Net reads a NIfTI volume as a C-order (z, y, x) array, which is the NIfTI voxel buffer as it
// is (x fastest), and every GlioMODA plan has transpose_forward [0, 1, 2] and 1 mm spacing. On the
// 240 x 240 x 155 atlas grid nnU-Net neither reorients nor resamples, so neither do we.

import { cropBox, nonzeroBoundingBox } from '@neurodesk/image-ops/geometry';
import { f16round } from '@neurodesk/onnx-inference/float16';
import { checkLogits } from '@neurodesk/onnx-inference/activations';
import { normalizeInMask } from '@neurodesk/onnx-inference/normalize';
import {
  nonzeroMask,
  windowStarts as windowStartsCore,
  windows as windowsCore,
  gaussianWeights as gaussianWeightsCore,
  mirrorCombinations,
  flipChannelTile3D as flip,
  padCenteredChannels as padCentered,
} from '@neurodesk/onnx-inference/sliding-window';

export { f16round, nonzeroMask, mirrorCombinations, flip, checkLogits };

export const MODALITIES = Object.freeze(['t1c', 't2f', 't1n', 't2w']);
export const SEQUENCE_PRESETS = Object.freeze([
  'auto',
  't1c',
  't1c-t2f',
  't1c-t1n',
  't1c-t2w',
  't1c-t1n-t2w',
  't1c-t2f-t1n-t2w',
]);
export const ATLAS_DIMS = Object.freeze([240, 240, 155]);
export const STEP = 0.5;

export function validateSequencesOption(sequences = 'auto') {
  if (!SEQUENCE_PRESETS.includes(sequences)) {
    throw new Error(`Invalid --sequences value "${sequences}". Expected one of: ${SEQUENCE_PRESETS.join(', ')}.`);
  }
  return sequences;
}

export function assertRequestedSequences(roles, sequences = 'auto') {
  const mode = validateSequencesOption(sequences);
  if (mode === 'auto') return mode;
  const expected = mode.split('-');
  const supplied = new Set(roles);
  const missing = expected.filter((role) => !supplied.has(role));
  const surplus = roles.filter((role) => !expected.includes(role));
  if (missing.length || surplus.length) {
    const details = [];
    if (missing.length) details.push(`missing: ${missing.join(', ')}`);
    if (surplus.length) details.push(`surplus: ${surplus.join(', ')}`);
    throw new Error(
      `--sequences ${mode} requires exactly [${expected.join(', ')}], got [${MODALITIES.filter((m) => supplied.has(m)).join(', ') || 'none'}] (${details.join('; ')}).`,
    );
  }
  return mode;
}

const product = (shape) => shape[0] * shape[1] * shape[2];

// f16round is imported and re-exported from @neurodesk/onnx-inference/float16 above.

// The atlas grid is the model's only input contract, so a file off it is refused by name.
export function checkAtlasGrid(role, volume) {
  const dims = volume.dims.join(' × ');
  if (volume.dims.some((n, a) => n !== ATLAS_DIMS[a])) {
    throw new Error(`The ${role.toUpperCase()} image is ${dims} voxels. GlioMODA needs skull-stripped images on the BraTS/SRI24 atlas grid, 240 × 240 × 155 at 1 mm.`);
  }
  const a = volume.affine;
  if (!a || a.length !== 4 || a.some((row) => row.length !== 4 || Array.from(row).some((value) => !Number.isFinite(value)))) {
    throw new Error(`The ${role.toUpperCase()} image has an invalid spatial transform.`);
  }
  const determinant = a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1])
    - a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0])
    + a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]);
  if (Math.abs(determinant) < 1e-6) throw new Error(`The ${role.toUpperCase()} image has a degenerate spatial transform.`);
  const spacing = [0, 1, 2].map((a) => Math.hypot(volume.affine[0][a], volume.affine[1][a], volume.affine[2][a]));
  if (spacing.some((s) => Math.abs(s - 1) > 1e-3)) {
    throw new Error(`The ${role.toUpperCase()} image has ${spacing.map((s) => s.toFixed(2)).join(' × ')} mm voxels. GlioMODA needs the 1 mm BraTS/SRI24 atlas grid.`);
  }
}

// The model folder name for the supplied sequences, in GlioMODA's order (t1c, t2f, t1n, t2w).
export function modeFor(roles) {
  const mode = MODALITIES.filter((m) => roles.includes(m)).join('-');
  if (!mode) throw new Error('Add at least one of T1c, FLAIR, T1 or T2.');
  return mode;
}

export function boundingBox(mask, shape) {
  const box = nonzeroBoundingBox(mask, shape);
  if (!box) throw new Error('Every input image is empty.');
  return box;
}

export function crop(data, shape, box, Type = Float32Array) {
  return cropBox(data, shape, box, Type);
}

// ZScoreNormalization with use_mask_for_norm, in float32 as nnU-Net computes it.
export function normalize(image, inside) {
  return normalizeInMask(image, inside, { float32: true, minStd: 1e-8 });
}

export function windowStarts(size, patch, step = STEP) {
  return windowStartsCore(size, patch, step);
}

export function windows(shape, patch) {
  return windowsCore(shape, patch, STEP);
}

export function gaussianWeights(patch) {
  return gaussianWeightsCore(patch, { f16Scale: 10 });
}

// predict_sliding_window_return_logits: Gaussian-weighted overlapping patches, each the mean of
// the plain and mirrored passes, accumulated in float16 as nnU-Net does. `image` is
// [channels, ...shape]; `runPatch(tile)` resolves to logits [regions, ...patch]. Returns the
// averaged logits [regions, ...shape].
export async function predictLogits({ image, channels, shape, patch, regions, mirrorAxes = [], runPatch, onPatch = () => {}, signal }) {
  const padded = padCentered(image, channels, shape, patch);
  const weights = gaussianWeights(patch);
  const origins = windows(padded.shape, patch);
  const flips = [[], ...mirrorCombinations(mirrorAxes)];
  const voxels = product(patch);
  const total = product(padded.shape);
  const sum = new Float32Array(regions * total);
  const count = new Float32Array(total);
  const tile = new Float32Array(channels * voxels);
  const passes = origins.length * flips.length;
  let done = 0;
  for (const [z0, y0, x0] of origins) {
    for (let c = 0; c < channels; c++) {
      let t = c * voxels;
      for (let z = 0; z < patch[0]; z++) {
        for (let y = 0; y < patch[1]; y++) {
          const start = ((c * padded.shape[0] + z0 + z) * padded.shape[1] + y0 + y) * padded.shape[2] + x0;
          tile.set(padded.image.subarray(start, start + patch[2]), t);
          t += patch[2];
        }
      }
    }
    let prediction = null;
    for (const axes of flips) {
      signal?.throwIfAborted();
      const logits = await runPatch(flip(tile, channels, patch, axes));
      signal?.throwIfAborted();
      checkLogits(logits);
      const restored = flip(logits, regions, patch, axes);
      if (prediction) {
        for (let i = 0; i < prediction.length; i++) prediction[i] += restored[i];
      } else {
        prediction = Float32Array.from(restored);
      }
      onPatch(++done, passes);
    }
    for (let r = 0; r < regions; r++) {
      let t = 0;
      for (let z = 0; z < patch[0]; z++) {
        for (let y = 0; y < patch[1]; y++) {
          const row = ((z0 + z) * padded.shape[1] + y0 + y) * padded.shape[2] + x0;
          for (let x = 0; x < patch[2]; x++, t++) {
            const value = Math.fround(Math.fround(prediction[r * voxels + t] / flips.length) * weights[t]);
            sum[r * total + row + x] = f16round(sum[r * total + row + x] + value);
          }
        }
      }
    }
    let t = 0;
    for (let z = 0; z < patch[0]; z++) {
      for (let y = 0; y < patch[1]; y++) {
        const row = ((z0 + z) * padded.shape[1] + y0 + y) * padded.shape[2] + x0;
        for (let x = 0; x < patch[2]; x++, t++) count[row + x] = f16round(count[row + x] + weights[t]);
      }
    }
  }
  const out = new Float32Array(regions * product(shape));
  let o = 0;
  for (let r = 0; r < regions; r++) {
    for (let z = 0; z < shape[0]; z++) {
      for (let y = 0; y < shape[1]; y++) {
        const row = ((z + padded.before[0]) * padded.shape[1] + y + padded.before[1]) * padded.shape[2] + padded.before[2];
        for (let x = 0; x < shape[2]; x++, o++) out[o] = f16round(sum[r * total + row + x] / count[row + x]);
      }
    }
  }
  return { logits: out, windows: origins.length, passes };
}

// Sigmoid per region and label assignment in regions_class_order, later regions overwriting
// earlier ones: whole tumour gives 2, tumour core 1, enhancing tumour 3.
export function regionLabels(logits, voxels, classOrder) {
  const labels = new Uint8Array(voxels);
  for (const [r, label] of classOrder.entries()) {
    for (let i = 0; i < voxels; i++) {
      if (Math.fround(1 / (1 + Math.exp(-logits[r * voxels + i]))) > 0.5) labels[i] = label;
    }
  }
  return labels;
}

// Threshold pre-computed (or back-projected) per-region probability maps in regions_class_order.
export function thresholdRegionProbabilities(probChannels, classOrder) {
  if (!Array.isArray(classOrder) || !classOrder.length) {
    throw new Error('regions_class_order must be a non-empty array.');
  }
  const voxels = probChannels[0]?.length ?? 0;
  const labels = new Uint8Array(voxels);
  for (const [r, label] of classOrder.entries()) {
    const channel = probChannels[r];
    for (let i = 0; i < voxels; i++) {
      if (channel[i] > 0.5) labels[i] = label;
    }
  }
  return labels;
}

// Atlas-grid volumes keyed by role → BraTS labels on the same grid. `model` is a manifest entry:
// its channels, patch, mirror axes and region order.
export async function segmentGlioma({ volumes, model, runPatch, mirror = true, onPatch, signal, returnProbabilities = false }) {
  const roles = model.channels;
  for (const role of roles) {
    if (!volumes[role]) throw new Error(`The ${model.id} model needs a ${role.toUpperCase()} image.`);
    checkAtlasGrid(role, volumes[role]);
  }
  const reference = volumes[roles[0]].affine;
  for (const role of roles.slice(1)) {
    // NIfTI float32 header rounding is tolerated; displaced or reoriented grids are not.
    if (volumes[role].affine.some((row, i) => Array.from(row).some((value, j) => Math.abs(value - reference[i][j]) > 1e-5))) {
      throw new Error(`The ${role.toUpperCase()} image is not aligned with ${roles[0].toUpperCase()}. Register all sequences to the same atlas grid before segmentation.`);
    }
  }
  const dims = volumes[roles[0]].dims;
  const shape = [dims[2], dims[1], dims[0]];
  const mask = nonzeroMask(roles.map((role) => volumes[role].data), shape);
  const box = boundingBox(mask, shape);
  const inside = crop(mask, shape, box, Uint8Array);
  const voxels = product(box.shape);
  const image = new Float32Array(roles.length * voxels);
  for (const [c, role] of roles.entries()) image.set(normalize(crop(volumes[role].data, shape, box), inside), c * voxels);
  const regions = model.regions_class_order.length;
  const { logits, windows: count, passes } = await predictLogits({
    image,
    channels: roles.length,
    shape: box.shape,
    patch: model.patch,
    regions,
    mirrorAxes: mirror ? model.mirror_axes : [],
    runPatch,
    onPatch,
    signal,
  });
  const cropped = regionLabels(logits, voxels, model.regions_class_order);
  const fullVoxels = product(shape);
  const labels = new Uint8Array(fullVoxels);
  let o = 0;
  for (let z = box.lo[0]; z < box.hi[0]; z++) {
    for (let y = box.lo[1]; y < box.hi[1]; y++) {
      labels.set(cropped.subarray(o, o + box.shape[2]), (z * shape[1] + y) * shape[2] + box.lo[2]);
      o += box.shape[2];
    }
  }
  let probabilities = null;
  if (returnProbabilities) {
    probabilities = Array.from({ length: regions }, () => new Float32Array(fullVoxels));
    for (let r = 0; r < regions; r++) {
      const dst = probabilities[r];
      const base = r * voxels;
      let k = 0;
      for (let z = box.lo[0]; z < box.hi[0]; z++) {
        for (let y = box.lo[1]; y < box.hi[1]; y++) {
          const dstRow = (z * shape[1] + y) * shape[2] + box.lo[2];
          for (let x = 0; x < box.shape[2]; x++, k++) {
            dst[dstRow + x] = Math.fround(1 / (1 + Math.exp(-logits[base + k])));
          }
        }
      }
    }
  }
  return {
    labels,
    ...(probabilities ? { probabilities } : {}),
    dims,
    affine: volumes[roles[0]].affine,
    box,
    windows: count,
    passes,
  };
}

function preserveAtlasBypassAffine(affine, headerBytes) {
  if (!headerBytes || headerBytes.byteLength < 352) return affine;
  const dv = new DataView(headerBytes);
  const qformCode = dv.getInt16(252, true);
  const sformCode = dv.getInt16(254, true);
  if (sformCode > 0 || qformCode <= 0) return affine;
  const out = affine.map((row) => Array.from(row));
  for (let r = 0; r < 3; r++) {
    const raw = dv.getFloat32(268 + r * 4, true);
    if (out[r][3] === 0 && Object.is(raw, -0)) out[r][3] = -0;
  }
  return out;
}

/**
 * Shared post-inference step used by both Node CLI and browser worker so back-projection,
 * probability thresholding (`model.regions_class_order`), brain mask attachment and output
 * grid geometry cannot drift apart.
 */
export async function finalizeGlioModaSegmentation({
  seg,
  prep,
  model,
  backprojectProbabilities,
  signal,
}) {
  if (!prep.preprocessed) {
    return {
      labels: seg.labels,
      brainMask: null,
      dims: seg.dims,
      affine: preserveAtlasBypassAffine(seg.affine, prep.nativeCentre?.headerBytes ?? null),
      headerBytes: null,
      grid: null,
    };
  }
  if (!seg.probabilities || !seg.probabilities.length) {
    throw new Error('GlioMODA native back-projection requires atlas region probability channels.');
  }
  const nativeProbs = await backprojectProbabilities({
    channels: seg.probabilities,
    atlasDims: prep.atlasDims,
    atlasAffine: prep.atlasAffine,
    nativeCentreNii: prep.nativeCentreNii,
    centerToAtlasMatrix: prep.centerToAtlasMatrix,
    signal,
  });
  const labels = thresholdRegionProbabilities(nativeProbs, model.regions_class_order);
  return {
    labels,
    brainMask: prep.nativeBrainMask,
    dims: prep.nativeCentre.dims,
    affine: prep.nativeCentre.affine,
    headerBytes: prep.nativeCentre.headerBytes ?? null,
    grid: 'native',
  };
}
