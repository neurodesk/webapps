/**
 * TractSeg 2D multi-view U-Net inference engine (WebGPU / WASM / Node ORT).
 *
 * Matches `tractseg.python_api.run_tractseg` and `TractSeg` CLI:
 *   1. Flip spatial axes to match MNI affine diagonal signs
 *   2. Replace NaN/Inf with 0 and crop to nonzero bounding box
 *   3. Pad to cube & nearest-neighbor scale to 144^3
 *   4. Run 2D DeepSup U-Net along x, y, z orientations (or y-only in single-orientation mode)
 *      with per-slice global zero-mean unit-variance normalization (eps=1e-7)
 *   5. Mean-fuse probability maps across orientations into a unified Uint16 accumulator
 *      (scale=60000, precision ~1.7e-5) so binary mask decisions are invariant to `returnProbs`
 *   6. Stream channel-by-channel: bundle-specific postprocessing (CA, FX_left, FX_right)
 *      or thresholding, direct inverse scale + unpad + MNI unflip into the target grid,
 *      and 6-connected small-blob removal (<= blobSizeThr, keeping largest component)
 */
import { BUNDLES_72, ENDINGS_144 } from './bundles.js';
import { computeVoxelVolumeMm3 } from './nifti.js';
import {
  createInverseCubeMapper,
  cropToNonzero,
  extractNormalizedSliceBatch,
  flipVolume4D,
  getFlipAxesToMatchMni,
  padAndScaleToCube,
  sanitizePeaks,
} from './preprocess.js';
import { bundleSpecificPostprocessChannel, removeSmallBlobs3D } from './postprocess.js';

export const TRACTSEG_INPUT_SIZE = 144;
export const MAX_WORKING_SET_BYTES = Math.round(1.8 * 1024 * 1024 * 1024);

/**
 * Validate TractSeg inference parameters (shared by UI, automation, and public JS API).
 */
export function validateTractSegOptions(options = {}) {
  const task = options.task ?? 'tract_segmentation';
  if (task !== 'tract_segmentation' && task !== 'endings_segmentation') {
    throw new Error(`Unsupported TractSeg task "${task}". Expected "tract_segmentation" or "endings_segmentation".`);
  }
  const threshold = options.threshold ?? 0.5;
  if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0.05 || threshold > 0.95) {
    throw new Error(`Invalid threshold (${threshold}): must be a finite number between 0.05 and 0.95.`);
  }
  const blobSizeThr = options.blobSizeThr ?? 25;
  if (typeof blobSizeThr !== 'number' || !Number.isInteger(blobSizeThr) || blobSizeThr < 0 || blobSizeThr > 500) {
    throw new Error(`Invalid min blob size (${blobSizeThr}): must be an integer between 0 and 500.`);
  }
  const batchSize = options.batchSize ?? 4;
  if (typeof batchSize !== 'number' || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > TRACTSEG_INPUT_SIZE) {
    throw new Error(`Invalid batchSize (${batchSize}): must be an integer between 1 and ${TRACTSEG_INPUT_SIZE}.`);
  }
  return {
    task,
    singleOrientation: Boolean(options.singleOrientation ?? false),
    threshold,
    bundleSpecificPostprocessing:
      options.bundleSpecificPostprocessing !== undefined
        ? Boolean(options.bundleSpecificPostprocessing)
        : task === 'tract_segmentation',
    postprocess:
      options.postprocess !== undefined ? Boolean(options.postprocess) : task === 'tract_segmentation',
    blobSizeThr,
    returnProbs: Boolean(options.returnProbs ?? false),
    batchSize,
    maxMemoryBytes: options.maxMemoryBytes ?? MAX_WORKING_SET_BYTES,
  };
}

/**
 * Estimate peak working-set memory in bytes before allocating large 4D arrays.
 */
export function estimateTractSegMemoryBytes({ dims, task = 'tract_segmentation', returnProbs = false }) {
  const [nx, ny, nz] = dims;
  const nxyz = nx * ny * nz;
  const nClasses = task === 'endings_segmentation' ? ENDINGS_144.length : BUNDLES_72.length;
  const s3 = TRACTSEG_INPUT_SIZE ** 3;
  // Uint16 144^3 accumulator + final binary4d (+ NIfTI serialization copy)
  // + optional float32 probs4d (+ NIfTI serialization copy) + input/sanitized peaks + 144^3 peaks cube + per-channel scratch
  const accumBytes = s3 * nClasses * 2;
  const binaryBytes = nxyz * nClasses;
  const probsBytes = returnProbs ? nxyz * nClasses * 4 : 0;
  const inputPeaksBytes = nxyz * 9 * 4 * 2; // input + sanitized/flipped working copy
  const serializationHeadroomBytes = binaryBytes + probsBytes; // uncompressed NIfTI packaging buffer in worker
  const peaksCubeBytes = s3 * 9 * 4;
  const scratchBytes = s3 * 4 + nxyz * 6;
  return {
    totalBytes:
      accumBytes +
      binaryBytes +
      probsBytes +
      inputPeaksBytes +
      serializationHeadroomBytes +
      peaksCubeBytes +
      scratchBytes,
    accumBytes,
    binaryBytes,
    probsBytes,
    inputPeaksBytes,
    serializationHeadroomBytes,
    nClasses,
  };
}

/**
 * Scatter ONNX output batch `(B, nClasses, 144, 144)` into 3D Uint16 accumulator `(nClasses, 144, 144, 144)`.
 */
function accumulateSliceBatch(accum, outputData, nClasses, size, axis, startSlice, batchSize, scale) {
  const s2 = size * size;
  const s3 = s2 * size;
  const outSliceStride = nClasses * s2;

  for (let b = 0; b < batchSize; b++) {
    const sIdx = startSlice + b;
    const bOff = b * outSliceStride;
    for (let c = 0; c < nClasses; c++) {
      const dstC = c * s3;
      const srcC = bOff + c * s2;
      if (axis === 0) {
        for (let y = 0; y < size; y++) {
          const srcY = srcC + y * size;
          const dstBase = dstC + y * size + sIdx;
          for (let z = 0; z < size; z++) {
            accum[dstBase + z * s2] += Math.round(outputData[srcY + z] * scale);
          }
        }
      } else if (axis === 1) {
        const dstY = dstC + sIdx * size;
        for (let x = 0; x < size; x++) {
          const srcX = srcC + x * size;
          const dstBase = dstY + x;
          for (let z = 0; z < size; z++) {
            accum[dstBase + z * s2] += Math.round(outputData[srcX + z] * scale);
          }
        }
      } else {
        const dstZ = dstC + sIdx * s2;
        for (let x = 0; x < size; x++) {
          const srcX = srcC + x * size;
          for (let y = 0; y < size; y++) {
            accum[dstZ + y * size + x] += Math.round(outputData[srcX + y] * scale);
          }
        }
      }
    }
  }
}

/**
 * Run TractSeg 2D multi-view inference on a 4D peaks volume `[nx, ny, nz, 9]`.
 */
export async function runTractSegInference({
  peaksData,
  dims,
  affine,
  xyztUnits = 2,
  session,
  Tensor,
  options = {},
  signal = null,
  onProgress = null,
}) {
  const opts = validateTractSegOptions(options);
  const {
    task,
    singleOrientation,
    threshold,
    bundleSpecificPostprocessing: doBundlePost,
    postprocess,
    blobSizeThr,
    returnProbs,
    batchSize,
    maxMemoryBytes,
  } = opts;

  const names = task === 'endings_segmentation' ? ENDINGS_144 : BUNDLES_72;
  const nClasses = names.length;
  const [nx, ny, nz, nc] = dims;
  if (!Number.isInteger(nx) || !Number.isInteger(ny) || !Number.isInteger(nz) || nx < 1 || ny < 1 || nz < 1) {
    throw new Error(`Invalid peaks spatial dimensions: [${nx}, ${ny}, ${nz}].`);
  }
  if (nc !== 9) {
    throw new Error(`TractSeg expects 9-channel CSD peaks [x, y, z, 9], got ${nc} channels.`);
  }

  const mem = estimateTractSegMemoryBytes({ dims, task, returnProbs });
  if (Number.isFinite(maxMemoryBytes) && mem.totalBytes > maxMemoryBytes) {
    const reqGib = (mem.totalBytes / 1024 ** 3).toFixed(2);
    const limGib = (maxMemoryBytes / 1024 ** 3).toFixed(2);
    const hint = returnProbs
      ? 'Disable "Export 4D probability map" or crop/resample the volume.'
      : 'Crop or resample the input volume to a smaller grid.';
    throw new Error(
      `Volume ${nx}×${ny}×${nz} (${nClasses} classes${returnProbs ? ', 4D probabilities enabled' : ''}) requires ~${reqGib} GiB working memory, exceeding the ${limGib} GiB browser limit. ${hint}`,
    );
  }

  const voxelVolMm3 = computeVoxelVolumeMm3(affine, xyztUnits);

  signal?.throwIfAborted();
  onProgress?.({ fraction: 0.02, message: 'Preprocessing peaks volume…' });

  // 1. Reorient to MNI diagonal signs (matching TractSeg CLI)
  const flipAxes = getFlipAxesToMatchMni(affine);
  let data = sanitizePeaks(peaksData);
  if (flipAxes.length > 0) {
    data = flipVolume4D(data, dims, flipAxes);
  }

  // 2. Crop to nonzero bounding box & pad+scale to 144^3
  const cropped = cropToNonzero(data, dims);
  data = null;
  const { data: cube, transformation } = padAndScaleToCube(cropped.data, cropped.dims, TRACTSEG_INPUT_SIZE);
  const size = TRACTSEG_INPUT_SIZE;
  const s3 = size * size * size;

  // 3. Unified Uint16 multi-view probability accumulator (60000 total scale, ~1.7e-5 precision)
  //    Used identically for bundles (430 MB) and endings (860 MB), whether or not returnProbs is set,
  //    so binary segmentation masks never change when toggling probability export.
  const axes = singleOrientation ? [1] : [0, 1, 2]; // TractSeg single_orientation uses 'y' (axis 1)
  const numDirs = axes.length;
  const perAxisScale = Math.floor(60000 / numDirs);
  const totalProbScale = perAxisScale * numDirs;
  const accum = new Uint16Array(s3 * nClasses);

  const inputName = session.inputNames?.[0] || 'input';
  const outputName = session.outputNames?.[0] || 'probs';
  const axisNames = ['sagittal (X)', 'coronal (Y)', 'axial (Z)'];
  const totalSlices = numDirs * size;
  let completedSlices = 0;

  const sliceElems = 9 * size * size;
  let zeroSliceOutput = null;

  async function getZeroSliceOutput() {
    if (zeroSliceOutput) return zeroSliceOutput;
    const zeroTensor = new Tensor('float32', new Float32Array(sliceElems), [1, 9, size, size]);
    const res = await session.run({ [inputName]: zeroTensor });
    const outT = res[outputName] || Object.values(res)[0];
    zeroSliceOutput = new Float32Array(outT.data);
    if (typeof outT.dispose === 'function') outT.dispose();
    if (typeof zeroTensor.dispose === 'function') zeroTensor.dispose();
    return zeroSliceOutput;
  }

  function isSliceAllZero(axis, sIdx) {
    const s2 = size * size;
    if (axis === 0) {
      for (let c = 0; c < 9; c++) {
        const cBase = c * s3 + sIdx;
        for (let z = 0; z < size; z++) {
          const zBase = cBase + z * s2;
          for (let y = 0; y < size; y++) {
            if (cube[zBase + y * size] !== 0) return false;
          }
        }
      }
      return true;
    }
    if (axis === 1) {
      for (let c = 0; c < 9; c++) {
        const cBase = c * s3 + sIdx * size;
        for (let z = 0; z < size; z++) {
          const zBase = cBase + z * s2;
          for (let x = 0; x < size; x++) {
            if (cube[zBase + x] !== 0) return false;
          }
        }
      }
      return true;
    }
    for (let c = 0; c < 9; c++) {
      const base = c * s3 + sIdx * s2;
      for (let i = 0; i < s2; i++) {
        if (cube[base + i] !== 0) return false;
      }
    }
    return true;
  }

  for (let dIdx = 0; dIdx < numDirs; dIdx++) {
    const axis = axes[dIdx];
    const nonZeroSlices = [];
    for (let s = 0; s < size; s++) {
      if (isSliceAllZero(axis, s)) {
        signal?.throwIfAborted();
        const zOut = await getZeroSliceOutput();
        accumulateSliceBatch(accum, zOut, nClasses, size, axis, s, 1, perAxisScale);
        completedSlices++;
      } else {
        nonZeroSlices.push(s);
      }
    }

    for (let idx = 0; idx < nonZeroSlices.length; idx += batchSize) {
      signal?.throwIfAborted();
      const curBatch = Math.min(batchSize, nonZeroSlices.length - idx);
      const inputArr = new Float32Array(curBatch * sliceElems);
      for (let b = 0; b < curBatch; b++) {
        const single = extractNormalizedSliceBatch(cube, size, 9, axis, nonZeroSlices[idx + b], 1);
        inputArr.set(single, b * sliceElems);
      }
      const tensor = new Tensor('float32', inputArr, [curBatch, 9, size, size]);
      const feeds = { [inputName]: tensor };
      const results = await session.run(feeds);
      const outTensor = results[outputName] || Object.values(results)[0];
      const outData = outTensor.data;

      const outSliceStride = nClasses * size * size;
      for (let b = 0; b < curBatch; b++) {
        const sIdx = nonZeroSlices[idx + b];
        const sliceOut = outData.subarray(b * outSliceStride, (b + 1) * outSliceStride);
        accumulateSliceBatch(accum, sliceOut, nClasses, size, axis, sIdx, 1, perAxisScale);
      }

      if (typeof outTensor.dispose === 'function') outTensor.dispose();
      if (typeof tensor.dispose === 'function') tensor.dispose();

      completedSlices += curBatch;
      const frac = 0.05 + 0.85 * (completedSlices / totalSlices);
      onProgress?.({
        fraction: frac,
        message: `Segmenting ${axisNames[axis]} (${dIdx + 1}/${numDirs}) — ${completedSlices}/${totalSlices} slices`,
      });
    }
  }

  signal?.throwIfAborted();
  onProgress?.({ fraction: 0.92, message: 'Postprocessing tract masks…' });

  // 4-7. Stream per-channel binarization, direct inverse scale + unpad + MNI unflip,
  //      and small-blob removal without allocating full 4D intermediate volumes.
  const cubeDims = [size, size, size, nClasses];
  const mapper = createInverseCubeMapper(cubeDims, transformation, cropped.bbox, [nx, ny, nz], flipAxes);
  const nxyz = nx * ny * nz;
  const finalBinary = new Uint8Array(nxyz * nClasses);
  const probs4d = returnProbs ? new Float32Array(nxyz * nClasses) : null;
  const invProbScale = 1 / totalProbScale;
  const thrRaw = threshold * totalProbScale;

  const cubeMaskScratch = new Uint8Array(s3);
  const origChannelScratch = new Uint8Array(nxyz);
  const combinedLabels = new Uint8Array(nxyz);
  const bundleStats = [];
  let totalSegmentedVoxels = 0;
  let detectedCount = 0;

  const needFlipAfterClean = flipAxes.length > 0;
  const flipX = flipAxes.includes('x');
  const flipY = flipAxes.includes('y');
  const flipZ = flipAxes.includes('z');
  const nxy = nx * ny;

  for (let c = 0; c < nClasses; c++) {
    const accumOff = c * s3;
    const channelAccum = accum.subarray(accumOff, accumOff + s3);
    const dstOff = c * nxyz;

    if (probs4d) {
      mapper.mapChannelToOriginal(channelAccum, probs4d, dstOff, invProbScale, true);
    }

    if (task === 'tract_segmentation' && doBundlePost) {
      bundleSpecificPostprocessChannel(channelAccum, size, size, size, names[c], {
        threshold,
        probScale: totalProbScale,
        outMask: cubeMaskScratch,
      });
    } else {
      for (let i = 0; i < s3; i++) {
        // TractSeg mean_fusion uses >= threshold when bundle_specific_postprocessing is off
        cubeMaskScratch[i] = channelAccum[i] >= thrRaw ? 1 : 0;
      }
    }

    // Map 144^3 binary channel to native grid (unflipped first if small-blob cleanup runs,
    // though 6-connected topology is flip-invariant so mapping directly with flip is identical!)
    if (task === 'tract_segmentation' && postprocess) {
      origChannelScratch.fill(0);
      mapper.mapChannelToOriginal(cubeMaskScratch, origChannelScratch, 0, 1, false);
      const cleaned = removeSmallBlobs3D(origChannelScratch, nx, ny, nz, blobSizeThr);
      if (needFlipAfterClean) {
        for (let z = 0; z < nz; z++) {
          const sz = flipZ ? nz - 1 - z : z;
          const dZ = dstOff + z * nxy;
          const sZ = sz * nxy;
          for (let y = 0; y < ny; y++) {
            const sy = flipY ? ny - 1 - y : y;
            const dY = dZ + y * nx;
            const sY = sZ + sy * nx;
            if (flipX) {
              for (let x = 0; x < nx; x++) finalBinary[dY + x] = cleaned[sY + (nx - 1 - x)];
            } else {
              finalBinary.set(cleaned.subarray(sY, sY + nx), dY);
            }
          }
        }
      } else {
        finalBinary.set(cleaned, dstOff);
      }
    } else {
      mapper.mapChannelToOriginal(cubeMaskScratch, finalBinary, dstOff, 1, true);
    }

    let voxels = 0;
    for (let i = 0; i < nxyz; i++) {
      if (finalBinary[dstOff + i]) {
        voxels++;
        if (combinedLabels[i] === 0 || (task === 'tract_segmentation' && names[c] !== 'CC')) {
          if (c < 255) combinedLabels[i] = c + 1;
        }
      }
    }
    if (voxels > 0) detectedCount++;
    totalSegmentedVoxels += voxels;
    bundleStats.push({
      index: c,
      name: names[c],
      voxels,
      volumeMm3: Number((voxels * voxelVolMm3).toFixed(2)),
      volumeMl: Number(((voxels * voxelVolMm3) / 1000).toFixed(3)),
    });
  }

  onProgress?.({ fraction: 1, message: 'Segmentation complete' });

  return {
    task,
    names,
    dims: [nx, ny, nz, nClasses],
    affine,
    xyztUnits,
    voxelVolMm3,
    flipAxes,
    bbox: cropped.bbox,
    accumulatorMode: 'uint16-scale-60000',
    binary4d: finalBinary,
    probs4d,
    combinedLabels,
    bundleStats,
    detectedCount,
    totalSegmentedVoxels,
  };
}

/**
 * Build a 3D binary or multi-label overlay mask for a subset of selected bundle indices.
 */
export function buildSubsetLabelVolume(binary4d, dims, selectedIndices) {
  const [nx, ny, nz] = dims;
  const nxyz = nx * ny * nz;
  const out = new Uint8Array(nxyz);
  for (const idx of selectedIndices) {
    const cOff = idx * nxyz;
    const labelVal = (idx % 254) + 1;
    for (let i = 0; i < nxyz; i++) {
      if (binary4d[cOff + i]) out[i] = labelVal;
    }
  }
  return out;
}

/**
 * Compute per-voxel maximum peak norm (3D anatomical background volume from 9-ch peaks).
 */
export function computePeakNormVolume(peaksData, dims) {
  const [nx, ny, nz] = dims;
  const nxyz = nx * ny * nz;
  const norm = new Float32Array(nxyz);
  for (let i = 0; i < nxyz; i++) {
    const px = peaksData[i];
    const py = peaksData[nxyz + i];
    const pz = peaksData[2 * nxyz + i];
    const v = Math.hypot(px, py, pz);
    norm[i] = Number.isFinite(v) ? v : 0;
  }
  return norm;
}

/**
 * Format per-bundle volumetric summary as TSV.
 */
export function formatBundleStatsTsv(bundleStats) {
  const lines = ['bundle\tvoxels\tvolume_mm3\tvolume_ml'];
  for (const row of bundleStats) {
    lines.push(`${row.name}\t${row.voxels}\t${row.volumeMm3.toFixed(2)}\t${row.volumeMl.toFixed(3)}`);
  }
  return `${lines.join('\n')}\n`;
}
