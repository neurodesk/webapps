// TotalSegmentator v2 inference pipeline (nnU-Net v2 PlainConvUNet).
// Pure ES module: no DOM, no ONNX Runtime import (sessions / patch runners are injected).
//
// NIfTI voxel buffers store x fastest: index = (z * ny + y) * nx + x, which is identically
// C-order [nz, ny, nx]. Every TotalSegmentator v2 model exported here has transpose_forward
// [0, 1, 2], so C-order [D=nz, H=ny, W=nx] with spacing [sz, sy, sx] matches plans.json directly.

import {
  spacingFromAffine as voxelSpacing,
  canonicalOrientation,
  asClosestCanonical,
  undoCanonical,
} from '@neurodesk/nifti-io/affine';
import { nonzeroBoundingBox, cropBox, uncropBox } from '@neurodesk/image-ops/geometry';
import { resampleZoom } from '@neurodesk/image-ops/resample';
import { keepLargestComponent6 as keepLargestComponent } from '@neurodesk/image-ops/connected-components';
import { roundHalfEven } from '@neurodesk/math-fit/stats';
import { F16_TO_F32, f32ToF16, f16ToF32 } from '@neurodesk/onnx-inference/float16';
import { normalizeCT, zScoreNormalize } from '@neurodesk/onnx-inference/normalize';
import {
  windowStarts as windowStartsCore,
  windows as windowsCore,
  gaussianWeights as gaussianWeightsCore,
} from '@neurodesk/onnx-inference/sliding-window';
import { CT_PART_LUTS, MR_PART_LUTS } from './labels.js';

export const STEP = 0.5;
export const MAX_INPUT_VOXELS = 512 * 1024 * 1024;
export const MAX_RESAMPLED_VOXELS = 128 * 1024 * 1024;
export const MAX_ACCUM_ELEMENTS = 512_000_000;

const product = (shape) => shape[0] * shape[1] * shape[2];

export {
  f32ToF16,
  f16ToF32,
  roundHalfEven,
  voxelSpacing,
  canonicalOrientation,
  asClosestCanonical,
  undoCanonical,
  resampleZoom,
  normalizeCT,
  nonzeroBoundingBox,
  cropBox,
  uncropBox,
  keepLargestComponent,
};

export function targetShapeForSpacing(shape, currentSpacing, targetSpacing) {
  return shape.map((n, a) => Math.max(1, roundHalfEven(n * (currentSpacing[a] / targetSpacing[a]))));
}

export function normalizeZScore(data) {
  return zScoreNormalize(data, { minStd: 1e-8 });
}

export function normalizeForModel(data, model) {
  if (model.normalization === 'CTNormalization') return normalizeCT(data, model.ct_intensity);
  return normalizeZScore(data);
}

export function windowStarts(size, patch, step = STEP) {
  return windowStartsCore(size, patch, step);
}

export function windows(shape, patch, step = STEP) {
  return windowsCore(shape, patch, step);
}

export function gaussianWeights(patch) {
  return gaussianWeightsCore(patch, { scale: 10 });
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

// Reject degenerate all-constant or NaN outputs from broken virtual WebGPU drivers.
export function checkLogits(logits) {
  const first = logits[0];
  let varies = false;
  for (let i = 0; i < logits.length; i++) {
    const value = logits[i];
    if (!Number.isFinite(value)) throw new Error('The network returned non-finite scores.');
    if (value !== first) varies = true;
  }
  if (!varies) throw new Error('The network returned the same score for every voxel.');
}

// Chooses the ring-buffer slab axis (0=Z, 1=Y, 2=X) that minimizes peak accumulator size.
export function bestSlabPlan(shape, patch, numClasses) {
  let best = null;
  for (let slabAxis = 0; slabAxis < 3; slabAxis++) {
    const ax1 = slabAxis === 0 ? 1 : 0;
    const ax2 = slabAxis === 2 ? 1 : 2;
    const slabDepth = Math.min(patch[slabAxis], shape[slabAxis]);
    const len1 = shape[ax1];
    const len2 = shape[ax2];
    const planeVoxels = len1 * len2;
    const slabVoxels = slabDepth * planeVoxels;
    const totalElems = numClasses * slabVoxels;
    if (!best || slabVoxels < best.slabVoxels) {
      best = { slabAxis, ax1, ax2, slabDepth, len1, len2, planeVoxels, slabVoxels, totalElems };
    }
  }
  return best;
}

const FULL_RES_WITH_FAST_MODELS = new Set([
  'total-ct-organs',
  'total-ct-vertebrae',
  'total-ct-cardiac',
  'total-ct-muscles',
  'total-ct-ribs',
  'total-mr-organs',
  'total-mr-muscles',
]);

function memoryLimitHint(model) {
  if (model?.id && FULL_RES_WITH_FAST_MODELS.has(model.id)) {
    return 'Use Fast (3 mm) mode, crop the scan, or run TotalSegmentator via the Standalone Neurodesk container.';
  }
  return 'Crop the scan to a smaller field of view or run TotalSegmentator via the Standalone Neurodesk container.';
}

// Runs one nnU-Net model over a normalized C-order [D, H, W] volume and returns Uint8Array argmax labels.
// Uses a ring-buffer slab along the axis that minimizes peak accumulator memory across Z, Y, and X.
export async function predictSingleModel({ image, shape, model, runPatch, onPatch = () => {}, signal, useHalf = null }) {
  const patch = model.patch;
  const numClasses = model.num_classes;
  const [sz, sy, sx] = shape;
  const padded = padCentered(image, shape, patch);
  const [bz, by, bx] = padded.before;
  const { slabAxis, ax1, ax2, slabDepth, len1, len2, planeVoxels, slabVoxels, totalElems } = bestSlabPlan(shape, patch, numClasses);
  if (totalElems > MAX_ACCUM_ELEMENTS) {
    throw new Error(
      `The resampled slab (${slabDepth} × ${len1} × ${len2} × ${numClasses} classes) exceeds browser memory limits. `
      + memoryLimitHint(model),
    );
  }

  const origins = [
    windowStarts(padded.shape[0], patch[0]),
    windowStarts(padded.shape[1], patch[1]),
    windowStarts(padded.shape[2], patch[2]),
  ];
  const totalWindows = origins[0].length * origins[1].length * origins[2].length;
  const weights = gaussianWeights(patch);
  const patchVoxels = product(patch);
  const tile = new Float32Array(patchVoxels);
  const halfBacked = useHalf ?? (totalElems > 16_000_000);
  if (halfBacked) {
    // Keep extreme 3D corner weights above float16 underflow (1e-4 of peak 10) so single-window
    // scan corners never collapse to 0 and tie with background class 0.
    for (let i = 0; i < weights.length; i++) if (weights[i] < 1e-3) weights[i] = 1e-3;
  }
  const sum = halfBacked ? new Uint16Array(totalElems) : new Float32Array(totalElems);
  const labels = new Uint8Array(sz * sy * sx);

  let flushed = 0;
  const flushUpTo = (limit) => {
    const end = Math.min(limit, shape[slabAxis]);
    for (let s = flushed; s < end; s++) {
      const slotOffset = (s % slabDepth) * planeVoxels;
      for (let i1 = 0; i1 < len1; i1++) {
        const rowPos = slotOffset + i1 * len2;
        for (let i2 = 0; i2 < len2; i2++) {
          const pos = rowPos + i2;
          let bestClass = 0;
          let bestVal = halfBacked ? F16_TO_F32[sum[pos]] : sum[pos];
          for (let c = 1; c < numClasses; c++) {
            const v = halfBacked ? F16_TO_F32[sum[c * slabVoxels + pos]] : sum[c * slabVoxels + pos];
            if (v > bestVal) {
              bestVal = v;
              bestClass = c;
            }
          }
          const outIdx = slabAxis === 0
            ? (s * sy + i1) * sx + i2
            : slabAxis === 1
              ? (i1 * sy + s) * sx + i2
              : (i1 * sy + i2) * sx + s;
          labels[outIdx] = bestClass;
        }
      }
      for (let c = 0; c < numClasses; c++) {
        const start = c * slabVoxels + slotOffset;
        sum.fill(0, start, start + planeVoxels);
      }
    }
    flushed = end;
  };

  let completed = 0;
  const before = padded.before;
  for (const o0 of origins[slabAxis]) {
    if (o0 > before[slabAxis]) flushUpTo(o0 - before[slabAxis]);
    for (const o1 of origins[ax1]) {
      for (const o2 of origins[ax2]) {
        signal?.throwIfAborted();
        const orig = [0, 0, 0];
        orig[slabAxis] = o0;
        orig[ax1] = o1;
        orig[ax2] = o2;
        const [z0, y0, x0] = orig;

        let t = 0;
        for (let z = 0; z < patch[0]; z++) {
          for (let y = 0; y < patch[1]; y++) {
            const start = ((z0 + z) * padded.shape[1] + y0 + y) * padded.shape[2] + x0;
            tile.set(padded.image.subarray(start, start + patch[2]), t);
            t += patch[2];
          }
        }
        const logits = await runPatch(tile, model);
        signal?.throwIfAborted();
        checkLogits(logits);

        const pzStart = Math.max(0, bz - z0);
        const pzEnd = Math.min(patch[0], bz + sz - z0);
        const pyStart = Math.max(0, by - y0);
        const pyEnd = Math.min(patch[1], by + sy - y0);
        const pxStart = Math.max(0, bx - x0);
        const pxEnd = Math.min(patch[2], bx + sx - x0);

        for (let c = 0; c < numClasses; c++) {
          const classDstBase = c * slabVoxels;
          const classSrcBase = c * patchVoxels;
          if (slabAxis === 0) {
            for (let pz = pzStart; pz < pzEnd; pz++) {
              const slotOffset = ((z0 + pz - bz) % slabDepth) * planeVoxels;
              const srcZ = pz * patch[1];
              for (let py = pyStart; py < pyEnd; py++) {
                const dstRow = classDstBase + slotOffset + (y0 + py - by) * sx + (x0 - bx);
                const srcRow = (srcZ + py) * patch[2];
                if (halfBacked) {
                  for (let px = pxStart; px < pxEnd; px++) {
                    const p = srcRow + px;
                    const dst = dstRow + px;
                    sum[dst] = f32ToF16(F16_TO_F32[sum[dst]] + logits[classSrcBase + p] * weights[p]);
                  }
                } else {
                  for (let px = pxStart; px < pxEnd; px++) {
                    const p = srcRow + px;
                    sum[dstRow + px] += logits[classSrcBase + p] * weights[p];
                  }
                }
              }
            }
          } else if (slabAxis === 1) {
            for (let pz = pzStart; pz < pzEnd; pz++) {
              const uzOffset = (z0 + pz - bz) * sx + (x0 - bx);
              const srcZ = pz * patch[1];
              for (let py = pyStart; py < pyEnd; py++) {
                const slotOffset = ((y0 + py - by) % slabDepth) * planeVoxels;
                const dstRow = classDstBase + slotOffset + uzOffset;
                const srcRow = (srcZ + py) * patch[2];
                if (halfBacked) {
                  for (let px = pxStart; px < pxEnd; px++) {
                    const p = srcRow + px;
                    const dst = dstRow + px;
                    sum[dst] = f32ToF16(F16_TO_F32[sum[dst]] + logits[classSrcBase + p] * weights[p]);
                  }
                } else {
                  for (let px = pxStart; px < pxEnd; px++) {
                    const p = srcRow + px;
                    sum[dstRow + px] += logits[classSrcBase + p] * weights[p];
                  }
                }
              }
            }
          } else {
            for (let pz = pzStart; pz < pzEnd; pz++) {
              const uzBase = classDstBase + (z0 + pz - bz) * sy;
              const srcZ = pz * patch[1];
              for (let py = pyStart; py < pyEnd; py++) {
                const dstBase = uzBase + (y0 + py - by);
                const srcRow = (srcZ + py) * patch[2];
                if (halfBacked) {
                  for (let px = pxStart; px < pxEnd; px++) {
                    const p = srcRow + px;
                    const dst = dstBase + ((x0 + px - bx) % slabDepth) * planeVoxels;
                    sum[dst] = f32ToF16(F16_TO_F32[sum[dst]] + logits[classSrcBase + p] * weights[p]);
                  }
                } else {
                  for (let px = pxStart; px < pxEnd; px++) {
                    const p = srcRow + px;
                    const dst = dstBase + ((x0 + px - bx) % slabDepth) * planeVoxels;
                    sum[dst] += logits[classSrcBase + p] * weights[p];
                  }
                }
              }
            }
          }
        }
        completed++;
        onPatch(completed, totalWindows);
      }
    }
  }

  flushUpTo(shape[slabAxis]);
  return { labels, windows: totalWindows, slabAxis };
}

// Predicts one model on a canonical RAS volume: resamples to model.spacing, crops to nonzero,
// normalizes, runs sliding-window inference, and returns labels on the resampled canonical grid.
async function predictCanonicalResampled({ canonical, targetShape, model, runModel, onPatch, signal }) {
  const canShape = [canonical.dims[2], canonical.dims[1], canonical.dims[0]];
  const resampled = resampleZoom(canonical.data, canShape, targetShape, 1);

  // nnU-Net DefaultPreprocessor crops zero borders before normalization and prediction.
  const nzBox = nonzeroBoundingBox(resampled, targetShape);
  if (!nzBox) {
    return { labels: new Uint8Array(product(targetShape)), windows: 0 };
  }
  const cropped = nzBox.shape.every((n, a) => n === targetShape[a])
    ? resampled
    : cropBox(resampled, targetShape, nzBox, Float32Array);
  const normalized = normalizeForModel(cropped, model);

  const predicted = await runModel(model, async (runPatch) => (
    predictSingleModel({
      image: normalized,
      shape: nzBox.shape,
      model,
      runPatch,
      onPatch,
      signal,
    })
  ));

  const labels = nzBox.shape.every((n, a) => n === targetShape[a])
    ? predicted.labels
    : uncropBox(predicted.labels, targetShape, nzBox, Uint8Array);

  return { labels, windows: predicted.windows };
}

// Part model IDs -> LUTs for multi-part tasks.
const PART_LUTS_BY_MODEL = Object.freeze({
  'total-ct-organs': CT_PART_LUTS.organs,
  'total-ct-vertebrae': CT_PART_LUTS.vertebrae,
  'total-ct-cardiac': CT_PART_LUTS.cardiac,
  'total-ct-muscles': CT_PART_LUTS.muscles,
  'total-ct-ribs': CT_PART_LUTS.ribs,
  'total-mr-organs': MR_PART_LUTS.organs,
  'total-mr-muscles': MR_PART_LUTS.muscles,
});

// Validates input geometry and bounds resampled / accumulator memory BEFORE allocating buffers or fetching models.
export function validatePlanMemory({ dims, affine, models, cropModel = null }) {
  if (!dims || dims.length !== 3 || dims.some((d) => !Number.isSafeInteger(d) || d <= 0)) {
    throw new Error('TotalSegmentator requires a valid 3D volume.');
  }
  if (!affine || affine.length !== 4 || affine.some((row) => !row || row.length !== 4 || row.some((v) => !Number.isFinite(v)))) {
    throw new Error('Input volume has a non-finite spatial affine.');
  }
  if (product(dims) > MAX_INPUT_VOXELS) {
    throw new Error(`Input volume (${dims.join(' × ')}) exceeds the 512M voxel limit.`);
  }
  const spacing = voxelSpacing(affine);
  if (spacing.some((s) => !Number.isFinite(s) || s <= 0)) {
    throw new Error('Input volume has invalid (zero or non-finite) voxel spacing.');
  }
  const { invPerm } = canonicalOrientation(affine);
  const canDims = [dims[invPerm[0]], dims[invPerm[1]], dims[invPerm[2]]];
  const canShape = [canDims[2], canDims[1], canDims[0]];
  const canSpacingZyx = [spacing[invPerm[2]], spacing[invPerm[1]], spacing[invPerm[0]]];

  const checkModelGrid = (model, label) => {
    const target = targetShapeForSpacing(canShape, canSpacingZyx, model.spacing);
    if (target.some((n) => !Number.isFinite(n) || n <= 0)) {
      throw new Error(`Invalid resampled grid for ${label}.`);
    }
    const voxels = product(target);
    if (voxels > MAX_RESAMPLED_VOXELS) {
      throw new Error(
        `The resampled volume (${target.join(' × ')} for ${label}) exceeds browser memory limits. `
        + memoryLimitHint(model),
      );
    }
    const slab = bestSlabPlan(target, model.patch, model.num_classes);
    if (slab.totalElems > MAX_ACCUM_ELEMENTS) {
      throw new Error(
        `The resampled slab (${slab.slabDepth} × ${slab.len1} × ${slab.len2} × ${model.num_classes} classes) exceeds browser memory limits. `
        + memoryLimitHint(model),
      );
    }
  };

  if (cropModel) {
    // Only check the crop model upfront; the cropped volume's shape is checked once the trunk box is known.
    checkModelGrid(cropModel, cropModel.id);
  } else {
    for (const model of models) checkModelGrid(model, model.id);
  }
}

// Runs a full TotalSegmentator task (single-model, multi-part, or body-cropped abdominal_muscles).
// `runModel(model, fn)` opens/caches the model's ONNX session, calls `fn(runPatch)`, and releases it.
export async function segmentVolume({
  volume,
  task,
  models,
  cropModel = null,
  runModel,
  onProgress = () => {},
  signal,
}) {
  if (!volume?.data || !volume?.dims || volume.dims.length !== 3) {
    throw new Error('TotalSegmentator requires a 3D NIfTI or DICOM volume.');
  }
  validatePlanMemory({ dims: volume.dims, affine: volume.affine, models, cropModel });

  let workingVolume = volume;
  let cropRegion = null;

  // Optional body_trunc crop (used by abdominal_muscles, matching TotalSegmentator).
  if (cropModel) {
    signal?.throwIfAborted();
    onProgress({ stage: 'crop', part: 0, totalParts: models.length + 1, patch: 0, totalPatches: 1, model: cropModel });
    const { volume: cropCan, orientation: cropOrnt } = asClosestCanonical(volume);
    const cropCanShape = [cropCan.dims[2], cropCan.dims[1], cropCan.dims[0]];
    const cropSpacing = voxelSpacing(cropCan.affine).reverse();
    const cropTarget = targetShapeForSpacing(cropCanShape, cropSpacing, cropModel.spacing);
    const cropPred = await predictCanonicalResampled({
      canonical: cropCan,
      targetShape: cropTarget,
      model: cropModel,
      runModel,
      onPatch: (patch, totalPatches) => onProgress({
        stage: 'crop',
        part: 1,
        totalParts: models.length + 1,
        patch,
        totalPatches,
        model: cropModel,
      }),
      signal,
    });
    const trunkLowRes = keepLargestComponent(cropPred.labels, cropTarget, 1);
    const trunkCan = resampleZoom(trunkLowRes, cropTarget, cropCanShape, 0);
    const trunkOrig = undoCanonical(trunkCan, cropCan.dims, volume.dims, cropOrnt);
    const origShape = [volume.dims[2], volume.dims[1], volume.dims[0]];
    const origSpacingZyx = voxelSpacing(volume.affine).reverse();
    const rawBox = nonzeroBoundingBox(trunkOrig, origShape);
    if (!rawBox) {
      return {
        labels: new Uint8Array(product(volume.dims)),
        dims: [...volume.dims],
        affine: volume.affine.map((row) => [...row]),
        windows: cropPred.windows,
        resampledShape: cropTarget,
      };
    }
    const addon = origSpacingZyx.map((s) => Math.trunc(5 / Math.max(s, 1e-6)));
    const lo = rawBox.lo.map((v, a) => Math.max(0, v - addon[a]));
    const hi = rawBox.hi.map((v, a) => Math.min(origShape[a], v + addon[a]));
    cropRegion = { lo, hi, shape: [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]] };
    const croppedData = cropBox(volume.data, origShape, cropRegion, Float32Array);
    const croppedDims = [cropRegion.shape[2], cropRegion.shape[1], cropRegion.shape[0]];
    const croppedAffine = volume.affine.map((row) => [...row]);
    const [bx, by, bz] = [cropRegion.lo[2], cropRegion.lo[1], cropRegion.lo[0]];
    for (let r = 0; r < 3; r++) {
      croppedAffine[r][3] = volume.affine[r][0] * bx + volume.affine[r][1] * by + volume.affine[r][2] * bz + volume.affine[r][3];
    }
    workingVolume = { data: croppedData, dims: croppedDims, affine: croppedAffine };
    validatePlanMemory({ dims: workingVolume.dims, affine: workingVolume.affine, models });
  }

  // Canonical RAS reorientation.
  const { volume: canonical, orientation } = asClosestCanonical(workingVolume);
  const canShape = [canonical.dims[2], canonical.dims[1], canonical.dims[0]];
  const canSpacingZyx = voxelSpacing(canonical.affine).reverse();
  const targetSpacing = models[0].spacing;
  const resampledShape = targetShapeForSpacing(canShape, canSpacingZyx, targetSpacing);
  const resampledVoxels = product(resampledShape);

  const combinedResampled = new Uint8Array(resampledVoxels);
  let totalWindows = 0;
  const totalParts = models.length + (cropModel ? 1 : 0);

  for (let partIdx = 0; partIdx < models.length; partIdx++) {
    signal?.throwIfAborted();
    const model = models[partIdx];
    const partNumber = partIdx + 1 + (cropModel ? 1 : 0);
    const pred = await predictCanonicalResampled({
      canonical,
      targetShape: resampledShape,
      model,
      runModel,
      onPatch: (patch, totalPatches) => onProgress({
        stage: 'predict',
        part: partNumber,
        totalParts,
        patch,
        totalPatches,
        model,
      }),
      signal,
    });
    totalWindows += pred.windows;

    const lut = PART_LUTS_BY_MODEL[model.id];
    if (lut) {
      for (let i = 0; i < resampledVoxels; i++) {
        const local = pred.labels[i];
        if (local !== 0) {
          const globalId = lut[local] ?? 0;
          if (globalId !== 0) combinedResampled[i] = globalId;
        }
      }
    } else {
      combinedResampled.set(pred.labels);
    }
  }

  // Upsample labels back to canonical input grid with nearest neighbor, then undo canonical RAS.
  const canonicalLabels = resampleZoom(combinedResampled, resampledShape, canShape, 0);
  let labels = undoCanonical(canonicalLabels, canonical.dims, workingVolume.dims, orientation);

  if (cropRegion) {
    const fullShape = [volume.dims[2], volume.dims[1], volume.dims[0]];
    labels = uncropBox(labels, fullShape, cropRegion, Uint8Array);
  }

  return {
    labels,
    dims: [...volume.dims],
    affine: volume.affine.map((row) => [...row]),
    task,
    windows: totalWindows,
    resampledShape,
  };
}
