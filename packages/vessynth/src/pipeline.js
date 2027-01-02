// Pure-JS VesSynth preprocessing, reflect-padded patch extraction, per-patch quantile
// normalization, sine patch weighting, sliding-window accumulation, and thresholding.
// Mirrors upstream chiara-mauri/VesSynth (commit 1f02f40b6d25ec062d730812073152e5f23dfc8f).

export const DEFAULT_PATCH_SIZE = 64;
export const DEFAULT_STEP_SIZE = 32;
export const DEFAULT_THRESHOLD = 0.3;
export const MAX_VOXELS = 64_000_000;
export const SUPPORTED_PATCH_SIZES = Object.freeze([64, 96, 128]);

const QUANTILE_TARGET_SAMPLES = 20000;
const QUANTILE_PMIN = 0.01;
const QUANTILE_PMAX = 0.99;
const WEIGHT_MIN_SCALE = 0.5;

/**
 * Validate patch size and step size against the 5-level VesSynth SegNet UNet constraints.
 * Every patch dimension must be >= 32 (2^5) and divisible by 16 (2^4), and stepSize must
 * divide patchSize evenly so sliding-window overlap redundancy is uniform across voxels.
 */
export function validatePatchConfig(patchSize = DEFAULT_PATCH_SIZE, stepSize = DEFAULT_STEP_SIZE) {
  if (!Number.isInteger(patchSize) || patchSize < 32 || patchSize % 16 !== 0) {
    throw new RangeError(`patchSize must be an integer >= 32 and divisible by 16 (got ${patchSize}).`);
  }
  if (!Number.isInteger(stepSize) || stepSize < 1 || patchSize % stepSize !== 0) {
    throw new RangeError(`stepSize must be a positive integer dividing patchSize (${patchSize}); got ${stepSize}.`);
  }
  return {
    patchSize,
    stepSize,
    redundancy: (patchSize / stepSize) ** 3,
  };
}

/**
 * Build the 1D lookup map from reflect-padded volume index `u` in `[0, base + 2 * patchSize)`
 * to original voxel index in `[0, origSize)`, or `-1` where upstream's initial zero-padding
 * applies (`origSize <= patchSize` -> zero-padded to `patchSize + 1` before reflect padding).
 * Exact mathematical match to `RealVolume.pad_volume` in `VesSynth/test_fun.py`.
 */
export function buildAxisReflectMap(origSize, patchSize) {
  if (!Number.isInteger(origSize) || origSize < 1) {
    throw new RangeError(`Invalid axis length ${origSize}.`);
  }
  const baseSize = origSize <= patchSize ? patchSize + 1 : origSize;
  const paddedSize = baseSize + 2 * patchSize;
  const map = new Int32Array(paddedSize);
  const maxBase = baseSize - 1;
  for (let u = 0; u < paddedSize; u++) {
    const i = u - patchSize;
    let src;
    if (i < 0) src = -i;
    else if (i >= baseSize) src = 2 * maxBase - i;
    else src = i;
    map[u] = src < origSize ? src : -1;
  }
  return { origSize, baseSize, paddedSize, map };
}

/**
 * Plan sliding-window patch coordinates matching `predictSingleImage.patch_coords` in
 * `VesSynth/test_fun.py`, filtering out patches that do not intersect the unpadded
 * original region `[patchSize, patchSize + origSize)` (zero mathematical difference).
 */
export function planPatches(dimsXYZ, patchSize = DEFAULT_PATCH_SIZE, stepSize = DEFAULT_STEP_SIZE) {
  validatePatchConfig(patchSize, stepSize);
  if (!Array.isArray(dimsXYZ) || dimsXYZ.length !== 3 || dimsXYZ.some((d) => !Number.isInteger(d) || d < 1)) {
    throw new RangeError(`Expected 3 positive integer dimensions, got ${JSON.stringify(dimsXYZ)}.`);
  }

  const axisCoords = dimsXYZ.map((origSize) => {
    const baseSize = origSize <= patchSize ? patchSize + 1 : origSize;
    const paddedSize = baseSize + 2 * patchSize;
    const validStart = patchSize;
    const validEnd = patchSize + origSize;
    const coords = [];
    for (let start = stepSize; start < paddedSize - patchSize; start += stepSize) {
      const end = start + patchSize;
      if (end > validStart && start < validEnd) {
        coords.push(start);
      }
    }
    return coords;
  });

  const patches = [];
  for (const x of axisCoords[0]) {
    for (const y of axisCoords[1]) {
      for (const z of axisCoords[2]) {
        patches.push([x, y, z]);
      }
    }
  }
  return patches;
}

/**
 * Build the 3D separable sine patch weight tensor matching `predictSingleImage.__init__`:
 *   half_filter_1d = linspace(0.5, pi/2, patch_size // 2).sin()
 *   filter_1d = concat([half_filter_1d, half_filter_1d.flip(0)])
 *   weight[x, y, z] = filter_1d[x] * filter_1d[y] * filter_1d[z]
 */
export function buildSinePatchWeights(patchSize) {
  const half = patchSize / 2;
  const filter1d = new Float32Array(patchSize);
  for (let i = 0; i < half; i++) {
    const t = half > 1 ? WEIGHT_MIN_SCALE + ((Math.PI / 2 - WEIGHT_MIN_SCALE) * i) / (half - 1) : Math.PI / 2;
    const w = Math.sin(t);
    filter1d[i] = w;
    filter1d[patchSize - 1 - i] = w;
  }
  const weights = new Float32Array(patchSize * patchSize * patchSize);
  let idx = 0;
  for (let x = 0; x < patchSize; x++) {
    const wx = filter1d[x];
    for (let y = 0; y < patchSize; y++) {
      const wxy = wx * filter1d[y];
      for (let z = 0; z < patchSize; z++) {
        weights[idx++] = wxy * filter1d[z];
      }
    }
  }
  return weights;
}

function linearQuantile(sorted, q) {
  const n = sorted.length;
  if (n === 0) return 0;
  if (n === 1) return sorted[0];
  const pos = q * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (pos - lo) * (sorted[hi] - sorted[lo]);
}

/**
 * In-place deterministic equivalent of `cornucopia.QuantileTransform(pmin=0.01, pmax=0.99,
 * vmin=0, vmax=1, clip=False)` applied to a single patch when `patch.sum() != 0`.
 * Computes the 1st and 99th percentiles on non-zero finite voxels using a coprime stride
 * (keeping roughly 20,000–39,999 samples when more than 20,000 non-zero voxels exist)
 * and maps `[pmin, pmax] -> [0, 1]` without clipping.
 *
 * Returns `true` if the patch has non-degenerate dynamic range (`p99 - p01 > 1e-12`) and
 * was normalized, or `false` if the patch is all-zero or constant/degenerate.
 *
 * Deliberate difference from upstream: constant non-zero patches divide by `p99 - p01 = 0`
 * (yielding NaN in upstream), while all-zero patches bypass `QuantileTransform` in upstream
 * and feed raw zeros into the U-Net (which predicts non-zero false positives, e.g. 57,935
 * voxels > 0.3 for TOF on a 64^3 zero patch). Returning `false` skips both cases so empty,
 * zero-padded, or filled-background regions contribute zero vessel probability.
 */
export function quantileNormalizePatchInPlace(patch) {
  let sum = 0;
  let nonZeroCount = 0;
  for (let i = 0; i < patch.length; i++) {
    const v = patch[i];
    if (v !== 0 && Number.isFinite(v)) {
      sum += v;
      nonZeroCount++;
    }
  }
  if (nonZeroCount === 0 || sum === 0) return false;

  let stride = Math.max(1, Math.floor(nonZeroCount / QUANTILE_TARGET_SAMPLES));
  while (stride > 1 && (stride % 2 === 0 || stride % 3 === 0 || stride % 5 === 0)) {
    stride += 1;
  }

  const samples = new Float32Array(Math.ceil(nonZeroCount / stride));
  let seen = 0;
  let k = 0;
  for (let i = 0; i < patch.length; i++) {
    const v = patch[i];
    if (v !== 0 && Number.isFinite(v)) {
      if (seen % stride === 0) samples[k++] = v;
      seen++;
    }
  }
  const view = k === samples.length ? samples : samples.subarray(0, k);
  view.sort();

  const pmin = linearQuantile(view, QUANTILE_PMIN);
  const pmax = linearQuantile(view, QUANTILE_PMAX);
  const span = pmax - pmin;
  if (!Number.isFinite(span) || span <= 1e-12) {
    return false;
  }
  const slope = 1 / span;
  const offset = -pmin * slope;
  for (let i = 0; i < patch.length; i++) {
    patch[i] = patch[i] * slope + offset;
  }
  return true;
}

/**
 * Extract a `[1, 1, P, P, P]` C-order `(X, Y, Z)` patch from NIfTI flat `(x + y*nx + z*nx*ny)`
 * volume data using precomputed reflect-padding maps (exact match to nibabel + PyTorch slicing).
 */
export function extractPatch(niftiData, dimsXYZ, axisMaps, originXYZ, patchSize, outPatch = null) {
  const [nx, ny] = dimsXYZ;
  const plane = nx * ny;
  const [ox, oy, oz] = originXYZ;
  const xMap = axisMaps[0].map;
  const yMap = axisMaps[1].map;
  const zMap = axisMaps[2].map;
  const patch = outPatch || new Float32Array(patchSize * patchSize * patchSize);

  let dst = 0;
  for (let px = 0; px < patchSize; px++) {
    const sx = xMap[ox + px];
    if (sx < 0) {
      patch.fill(0, dst, dst + patchSize * patchSize);
      dst += patchSize * patchSize;
      continue;
    }
    for (let py = 0; py < patchSize; py++) {
      const sy = yMap[oy + py];
      if (sy < 0) {
        patch.fill(0, dst, dst + patchSize);
        dst += patchSize;
        continue;
      }
      const xyOff = sx + sy * nx;
      for (let pz = 0; pz < patchSize; pz++) {
        const sz = zMap[oz + pz];
        patch[dst++] = sz < 0 ? 0 : niftiData[xyOff + sz * plane];
      }
    }
  }
  return patch;
}

/**
 * Validate model patch prediction length and finiteness so corrupt GPU/runtime output
 * throws immediately and can trigger CPU fallback instead of producing an empty mask.
 */
export function validatePatchOutput(predPatch, expectedLength) {
  if (!predPatch || predPatch.length !== expectedLength) {
    throw new Error(`Model returned ${predPatch?.length ?? 0} values; expected ${expectedLength}.`);
  }
  for (let i = 0; i < expectedLength; i++) {
    if (!Number.isFinite(predPatch[i])) {
      throw new Error(`Model produced non-finite probability value (${predPatch[i]}) at voxel index ${i}.`);
    }
  }
}

/**
 * Accumulate one C-order `(X, Y, Z)` predicted probability patch into the unpadded NIfTI-order
 * output volume, applying optional sine patch weights and skipping padded border voxels.
 */
export function accumulatePatch(predPatch, weights, originXYZ, patchSize, dstProb, dimsXYZ) {
  const [nx, ny, nz] = dimsXYZ;
  const plane = nx * ny;
  const [ox, oy, oz] = originXYZ;

  const pxStart = Math.max(0, patchSize - ox);
  const pxEnd = Math.min(patchSize, patchSize + nx - ox);
  const pyStart = Math.max(0, patchSize - oy);
  const pyEnd = Math.min(patchSize, patchSize + ny - oy);
  const pzStart = Math.max(0, patchSize - oz);
  const pzEnd = Math.min(patchSize, patchSize + nz - oz);

  const pPlane = patchSize * patchSize;
  for (let px = pxStart; px < pxEnd; px++) {
    const vx = ox + px - patchSize;
    const pXOff = px * pPlane;
    for (let py = pyStart; py < pyEnd; py++) {
      const vy = oy + py - patchSize;
      const pXYOff = pXOff + py * patchSize;
      const dstXYOff = vx + vy * nx;
      if (weights) {
        for (let pz = pzStart; pz < pzEnd; pz++) {
          const vz = oz + pz - patchSize;
          const pIdx = pXYOff + pz;
          dstProb[dstXYOff + vz * plane] += predPatch[pIdx] * weights[pIdx];
        }
      } else {
        for (let pz = pzStart; pz < pzEnd; pz++) {
          const vz = oz + pz - patchSize;
          dstProb[dstXYOff + vz * plane] += predPatch[pXYOff + pz];
        }
      }
    }
  }
}

/** Apply an optional binary ROI mask (zeroing probabilities where `mask[i] === 0`). */
export function applyBinaryMask(probabilities, maskData) {
  if (!maskData) return probabilities;
  if (maskData.length !== probabilities.length) {
    throw new Error(`Mask voxel count (${maskData.length}) does not match volume voxel count (${probabilities.length}).`);
  }
  const out = new Float32Array(probabilities);
  for (let i = 0; i < out.length; i++) {
    if (maskData[i] === 0) out[i] = 0;
  }
  return out;
}

/** Threshold continuous vessel probabilities into a binary uint8 mask (`prob > threshold`). */
export function thresholdProbabilities(probabilities, threshold = DEFAULT_THRESHOLD) {
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new RangeError(`Threshold must be between 0 and 1 (got ${threshold}).`);
  }
  const binary = new Uint8Array(probabilities.length);
  for (let i = 0; i < probabilities.length; i++) {
    binary[i] = probabilities[i] > threshold ? 1 : 0;
  }
  return binary;
}

/**
 * End-to-end VesSynth 3D sliding-window vessel segmentation over an injected ONNX runner.
 * `runModel(patchFloat32, [1, 1, P, P, P])` -> Promise<Float32Array> `[1, 1, P, P, P]`.
 */
export async function segmentVessels({
  data,
  dimsXYZ,
  maskData = null,
  patchSize = DEFAULT_PATCH_SIZE,
  stepSize = DEFAULT_STEP_SIZE,
  threshold = DEFAULT_THRESHOLD,
  useWeights = true,
  runModel,
  onPatch = () => {},
  signal,
}) {
  if (!Array.isArray(dimsXYZ) || dimsXYZ.length !== 3 || dimsXYZ.some((d) => !Number.isInteger(d) || d < 4)) {
    throw new Error('Expected a 3D volume with at least 4 voxels along each axis.');
  }
  const totalVoxels = dimsXYZ[0] * dimsXYZ[1] * dimsXYZ[2];
  if (totalVoxels > MAX_VOXELS) {
    throw new Error(`Volume has ${totalVoxels.toLocaleString()} voxels, exceeding the browser limit of ${MAX_VOXELS.toLocaleString()} voxels.`);
  }
  if (!data || data.length !== totalVoxels) {
    throw new Error(`Volume buffer length (${data?.length ?? 0}) does not match dimensions ${dimsXYZ.join(' × ')}.`);
  }
  if (maskData && maskData.length !== totalVoxels) {
    throw new Error(`Mask voxel count (${maskData.length}) does not match volume dimensions ${dimsXYZ.join(' × ')}.`);
  }

  const { redundancy } = validatePatchConfig(patchSize, stepSize);
  signal?.throwIfAborted();

  // Sanitize non-finite voxels to 0 so quantiles and convolutions stay finite.
  let nonFiniteCount = 0;
  for (let i = 0; i < data.length; i++) {
    if (!Number.isFinite(data[i])) nonFiniteCount++;
  }
  if (nonFiniteCount === data.length) {
    throw new Error('Volume contains no finite voxel values.');
  }
  let cleanData = data;
  if (nonFiniteCount > 0) {
    cleanData = new Float32Array(data.length);
    for (let i = 0; i < data.length; i++) {
      cleanData[i] = Number.isFinite(data[i]) ? data[i] : 0;
    }
  }

  const axisMaps = dimsXYZ.map((d) => buildAxisReflectMap(d, patchSize));
  const patches = planPatches(dimsXYZ, patchSize, stepSize);
  // Only apply sine patch weights when patches overlap; on a 1x non-overlapping grid,
  // unnormalized sine weights attenuate patch corners down to 0.11x.
  const effectiveUseWeights = Boolean(useWeights && redundancy > 1);
  const weights = effectiveUseWeights ? buildSinePatchWeights(patchSize) : null;
  const probabilities = new Float32Array(totalVoxels);
  const patchLen = patchSize * patchSize * patchSize;
  const patchBuf = new Float32Array(patchLen);
  const shape = [1, 1, patchSize, patchSize, patchSize];
  let skippedConstantPatches = 0;

  for (let idx = 0; idx < patches.length; idx++) {
    signal?.throwIfAborted();
    extractPatch(cleanData, dimsXYZ, axisMaps, patches[idx], patchSize, patchBuf);
    const hasDynamicRange = quantileNormalizePatchInPlace(patchBuf);
    if (!hasDynamicRange) {
      // Empty or constant patch (p99 == p01): contributes 0 probability (no vessels).
      skippedConstantPatches++;
      onPatch(idx + 1, patches.length);
      continue;
    }
    const predPatch = await runModel(patchBuf, shape);
    signal?.throwIfAborted();
    validatePatchOutput(predPatch, patchLen);
    accumulatePatch(predPatch, weights, patches[idx], patchSize, probabilities, dimsXYZ);
    onPatch(idx + 1, patches.length);
  }

  const invRedundancy = 1 / redundancy;
  for (let i = 0; i < totalVoxels; i++) {
    let p = probabilities[i] * invRedundancy;
    if (p < 0) p = 0;
    else if (p > 1) p = 1;
    probabilities[i] = p;
  }

  let roiVoxels = null;
  if (maskData) {
    roiVoxels = 0;
    for (let i = 0; i < maskData.length; i++) {
      if (maskData[i] !== 0) roiVoxels++;
    }
  }
  const finalProbabilities = maskData ? applyBinaryMask(probabilities, maskData) : probabilities;
  const binaryMask = thresholdProbabilities(finalProbabilities, threshold);

  return {
    probabilities: finalProbabilities,
    binaryMask,
    dimsXYZ: [...dimsXYZ],
    patchSize,
    stepSize,
    redundancy,
    patches: patches.length,
    skippedConstantPatches,
    threshold,
    useWeights: effectiveUseWeights,
    nonFiniteReplaced: nonFiniteCount,
    roiVoxels,
  };
}
