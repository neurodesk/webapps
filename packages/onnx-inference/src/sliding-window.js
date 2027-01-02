// Unified 3D/2D sliding-window ONNX inference engines, Gaussian blending maps,
// mirror test-time augmentation, and nnU-Net window/tile helpers.
import {
  connectedComponents3D,
  removeSmallComponents,
  keepLargestComponent,
} from '@neurodesk/image-ops/connected-components';
import { fillHoles3D } from '@neurodesk/image-ops/morphology';
import { roundHalfEven } from '@neurodesk/math-fit/stats';
import { f16round } from './float16.js';
import {
  sigmoid,
  sigmoidChannels,
  softmaxChannels,
  argmaxLabelsFromChannels,
  splitLabelsByClassMap,
} from './activations.js';
import { zScoreNormalize } from './normalize.js';

export const TTA_AXES = [[0], [1], [2], [0, 1], [0, 2], [1, 2], [0, 1, 2]];

// ---------------------------------------------------------------------------
// Lineage A: NIfTI-order volumes -> C-order patch sliding-window engine
// (used by calmar, spinalcordtoolbox, and compatible 3D binary/region/multiclass runners)
// ---------------------------------------------------------------------------

export function zeroPadToPatchMultiple(data, dims, patchSize, paddingMode = 'multiple') {
  const [nx, ny, nz] = dims;
  const [px, py, pz] = Array.isArray(patchSize) ? patchSize : [patchSize, patchSize, patchSize];
  if (!['multiple', 'minimum'].includes(paddingMode)) {
    throw new Error(`Unknown inference padding mode: ${paddingMode}`);
  }
  const pad = (d, p) => (paddingMode === 'minimum'
    ? Math.max(d, p)
    : d > p && d % p !== 0 ? Math.ceil(d / p) * p : d < p ? p : d);
  const nnx = pad(nx, px);
  const nny = pad(ny, py);
  const nnz = pad(nz, pz);
  if (nnx === nx && nny === ny && nnz === nz) {
    return { data, dims: [nx, ny, nz] };
  }
  const result = new Float32Array(nnx * nny * nnz);
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        result[x + y * nnx + z * nnx * nny] = data[x + y * nx + z * nx * ny];
      }
    }
  }
  return { data: result, dims: [nnx, nny, nnz] };
}

export function centerPadToPatchSize(data, dims, patchSize) {
  const [nx, ny, nz] = dims;
  const [px, py, pz] = Array.isArray(patchSize) ? patchSize : [patchSize, patchSize, patchSize];
  const newDims = [Math.max(nx, px), Math.max(ny, py), Math.max(nz, pz)];
  const padBelow = newDims.map((dim, index) => Math.floor((dim - dims[index]) / 2));
  const padAbove = newDims.map((dim, index) => dim - dims[index] - padBelow[index]);
  if (newDims[0] === nx && newDims[1] === ny && newDims[2] === nz) {
    return { data, dims: [nx, ny, nz], padBelow, padAbove };
  }
  const [nnx, nny] = newDims;
  const result = new Float32Array(newDims[0] * newDims[1] * newDims[2]);
  const [ox, oy, oz] = padBelow;
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      const srcOff = z * nx * ny + y * nx;
      const dstOff = (z + oz) * nnx * nny + (y + oy) * nnx + ox;
      result.set(data.subarray(srcOff, srcOff + nx), dstOff);
    }
  }
  return { data: result, dims: newDims, padBelow, padAbove };
}

export function unpadVolume(data, dims, tgtDims, OutputCtor = Uint8Array) {
  const [nx, ny] = dims;
  const [tnx, tny, tnz] = tgtDims;
  const result = new OutputCtor(tnx * tny * tnz);
  for (let z = 0; z < tnz; z += 1) {
    for (let y = 0; y < tny; y += 1) {
      for (let x = 0; x < tnx; x += 1) {
        result[x + y * tnx + z * tnx * tny] = data[x + y * nx + z * nx * ny];
      }
    }
  }
  return result;
}

export function unpadVolumeFromOffset(data, dims, tgtDims, padBelow, OutputCtor = Uint8Array) {
  const [nx, ny] = dims;
  const [tnx, tny, tnz] = tgtDims;
  const [ox, oy, oz] = padBelow || [0, 0, 0];
  const result = new OutputCtor(tnx * tny * tnz);
  for (let z = 0; z < tnz; z += 1) {
    for (let y = 0; y < tny; y += 1) {
      const srcOff = (z + oz) * nx * ny + (y + oy) * nx + ox;
      const dstOff = z * tnx * tny + y * tnx;
      result.set(data.subarray(srcOff, srcOff + tnx), dstOff);
    }
  }
  return result;
}

/** 2D Gaussian weight map indexed as `y * width + x`. */
export function computeGaussianWeightMap2D(height, width, sigma = Math.min(height, width) / 8) {
  const weights = new Float32Array(height * width);
  const cy = (height - 1) / 2;
  const cx = (width - 1) / 2;
  const denom = 2 * sigma * sigma;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      weights[y * width + x] = Math.exp(-((y - cy) ** 2 + (x - cx) ** 2) / denom);
    }
  }
  return weights;
}

/** 3D Gaussian weight map indexed in C-order `i0 * dim1 * dim2 + i1 * dim2 + i2`. */
export function computeGaussianWeightMap3D(dim0, dim1, dim2, sigma) {
  const s = sigma || Math.min(dim0, dim1, dim2) / 8;
  const weights = new Float32Array(dim0 * dim1 * dim2);
  const c0 = (dim0 - 1) / 2;
  const c1 = (dim1 - 1) / 2;
  const c2 = (dim2 - 1) / 2;
  const s2 = 2 * s * s;
  for (let i0 = 0; i0 < dim0; i0 += 1) {
    const d0 = i0 - c0;
    for (let i1 = 0; i1 < dim1; i1 += 1) {
      const d1 = i1 - c1;
      for (let i2 = 0; i2 < dim2; i2 += 1) {
        const d2 = i2 - c2;
        weights[i0 * dim1 * dim2 + i1 * dim2 + i2] = Math.exp(-(d0 * d0 + d1 * d1 + d2 * d2) / s2);
      }
    }
  }
  return weights;
}

/** 3D Gaussian weight map indexed in Fortran/NIfTI order `x + y * d0 + z * d0 * d1`. */
export function computeGaussianWeightMap3DFortran(d0, d1, d2, sigma = Math.min(d0, d1, d2) / 8) {
  const weights = new Float32Array(d0 * d1 * d2);
  const c0 = (d0 - 1) / 2;
  const c1 = (d1 - 1) / 2;
  const c2 = (d2 - 1) / 2;
  const denom = 2 * sigma * sigma;
  for (let z = 0; z < d2; z += 1) {
    for (let y = 0; y < d1; y += 1) {
      for (let x = 0; x < d0; x += 1) {
        weights[x + y * d0 + z * d0 * d1] = Math.exp(-((x - c0) ** 2 + (y - c1) ** 2 + (z - c2) ** 2) / denom);
      }
    }
  }
  return weights;
}

/** Per-axis scaled 3D Gaussian weight map in C-order (`sigma_a = dim_a * sigmaScale`). */
export function computeScaledGaussianWeightMap3D(dim0, dim1, dim2, sigmaScale) {
  const scale = sigmaScale > 0 ? sigmaScale : 0.125;
  const dims = [dim0, dim1, dim2];
  const centers = dims.map((dim) => (dim - 1) / 2);
  const denominators = dims.map((dim) => 2 * (dim * scale) * (dim * scale));
  const weights = new Float32Array(dim0 * dim1 * dim2);
  for (let i0 = 0; i0 < dim0; i0 += 1) {
    const e0 = ((i0 - centers[0]) * (i0 - centers[0])) / denominators[0];
    for (let i1 = 0; i1 < dim1; i1 += 1) {
      const e1 = ((i1 - centers[1]) * (i1 - centers[1])) / denominators[1];
      for (let i2 = 0; i2 < dim2; i2 += 1) {
        const e2 = ((i2 - centers[2]) * (i2 - centers[2])) / denominators[2];
        weights[i0 * dim1 * dim2 + i1 * dim2 + i2] = Math.exp(-(e0 + e1 + e2));
      }
    }
  }
  return weights;
}

export function computeTilePositions2D(height, width, patchHeight, patchWidth, overlap = 0) {
  const stepY = Math.max(1, Math.round(patchHeight * (1 - overlap)));
  const stepX = Math.max(1, Math.round(patchWidth * (1 - overlap)));
  const positions = [];
  const seen = new Set();
  const countY = Math.max(1, Math.ceil((height - patchHeight) / stepY) + 1);
  const countX = Math.max(1, Math.ceil((width - patchWidth) / stepX) + 1);
  for (let iy = 0; iy < countY; iy += 1) {
    const y = Math.max(0, Math.min(iy * stepY, height - patchHeight));
    for (let ix = 0; ix < countX; ix += 1) {
      const x = Math.max(0, Math.min(ix * stepX, width - patchWidth));
      const key = `${x},${y}`;
      if (!seen.has(key)) {
        seen.add(key);
        positions.push({ x, y });
      }
    }
  }
  return positions;
}

export function computePatchPositions3D(volumeDims, patchDims, overlap = 0) {
  const positions = [];
  const seen = new Set();
  const steps = patchDims.map((p) => Math.max(1, Math.round(p * (1 - overlap))));
  const counts = volumeDims.map((vd, i) => {
    if (vd <= patchDims[i]) return 1;
    return Math.max(1, Math.ceil((vd - patchDims[i]) / steps[i]) + 1);
  });
  for (let iz = 0; iz < counts[2]; iz += 1) {
    let z = iz * steps[2];
    if (z + patchDims[2] > volumeDims[2]) z = Math.max(0, volumeDims[2] - patchDims[2]);
    for (let iy = 0; iy < counts[1]; iy += 1) {
      let y = iy * steps[1];
      if (y + patchDims[1] > volumeDims[1]) y = Math.max(0, volumeDims[1] - patchDims[1]);
      for (let ix = 0; ix < counts[0]; ix += 1) {
        let x = ix * steps[0];
        if (x + patchDims[0] > volumeDims[0]) x = Math.max(0, volumeDims[0] - patchDims[0]);
        const key = `${x},${y},${z}`;
        if (!seen.has(key)) {
          seen.add(key);
          positions.push([x, y, z]);
        }
      }
    }
  }
  return positions;
}

/** Extract a 3D patch from a NIfTI-order volume into a C-order patch `[p0, p1, p2]`. */
export function extractPatch3D(volume, volumeDims, position, patchDims) {
  const [v0, v1, v2] = volumeDims;
  const [p0, p1, p2] = patchDims;
  const [o0, o1, o2] = position;
  const patch = new Float32Array(p0 * p1 * p2);
  for (let i0 = 0; i0 < p0; i0 += 1) {
    const g0 = o0 + i0;
    if (g0 < 0 || g0 >= v0) continue;
    for (let i1 = 0; i1 < p1; i1 += 1) {
      const g1 = o1 + i1;
      if (g1 < 0 || g1 >= v1) continue;
      for (let i2 = 0; i2 < p2; i2 += 1) {
        const g2 = o2 + i2;
        if (g2 < 0 || g2 >= v2) continue;
        patch[i0 * p1 * p2 + i1 * p2 + i2] = volume[g0 + g1 * v0 + g2 * v0 * v1];
      }
    }
  }
  return patch;
}

/** Extract a 3D patch keeping Fortran/NIfTI order (`x + y * px + z * px * py`). */
export function extractPatch3DFortran(volume, volumeDims, position, patchDims) {
  const [px, py, pz] = patchDims;
  const [ox, oy, oz] = position;
  const [vx, vy] = volumeDims;
  const patch = new Float32Array(px * py * pz);
  for (let z = 0; z < pz; z += 1) {
    for (let y = 0; y < py; y += 1) {
      const source = (oz + z) * vx * vy + (oy + y) * vx + ox;
      const target = z * px * py + y * px;
      patch.set(volume.subarray(source, source + px), target);
    }
  }
  return patch;
}

export function flipPatch3D(data, dims, axes) {
  const [p0, p1, p2] = dims;
  const flip0 = axes.includes(0);
  const flip1 = axes.includes(1);
  const flip2 = axes.includes(2);
  const result = new Float32Array(data.length);
  for (let i0 = 0; i0 < p0; i0 += 1) {
    const s0 = flip0 ? p0 - 1 - i0 : i0;
    for (let i1 = 0; i1 < p1; i1 += 1) {
      const s1 = flip1 ? p1 - 1 - i1 : i1;
      for (let i2 = 0; i2 < p2; i2 += 1) {
        const s2 = flip2 ? p2 - 1 - i2 : i2;
        result[i0 * p1 * p2 + i1 * p2 + i2] = data[s0 * p1 * p2 + s1 * p2 + s2];
      }
    }
  }
  return result;
}

/** Accumulate a C-order patch back into a NIfTI-order accumulator volume. */
export function accumulatePatch3D(probAccum, weightAccum, volumeDims, position, output, weights, patchDims, updateWeights = true) {
  const [v0, v1, v2] = volumeDims;
  const [p0, p1, p2] = patchDims;
  const [o0, o1, o2] = position;
  for (let i0 = 0; i0 < p0; i0 += 1) {
    const g0 = o0 + i0;
    if (g0 < 0 || g0 >= v0) continue;
    for (let i1 = 0; i1 < p1; i1 += 1) {
      const g1 = o1 + i1;
      if (g1 < 0 || g1 >= v1) continue;
      for (let i2 = 0; i2 < p2; i2 += 1) {
        const g2 = o2 + i2;
        if (g2 < 0 || g2 >= v2) continue;
        const patchIdx = i0 * p1 * p2 + i1 * p2 + i2;
        const globalIdx = g0 + g1 * v0 + g2 * v0 * v1;
        const w = weights[patchIdx];
        probAccum[globalIdx] += output[patchIdx] * w;
        if (updateWeights) weightAccum[globalIdx] += w;
      }
    }
  }
}

/** Accumulate a Fortran/NIfTI-order patch back into a NIfTI-order accumulator volume. */
export function accumulatePatch3DFortran(accum, weightsAccum, volumeDims, position, output, weights, patchDims) {
  const [px, py, pz] = patchDims;
  const [ox, oy, oz] = position;
  const [vx, vy] = volumeDims;
  for (let z = 0; z < pz; z += 1) {
    for (let y = 0; y < py; y += 1) {
      for (let x = 0; x < px; x += 1) {
        const patchIndex = x + y * px + z * px * py;
        const volumeIndex = (ox + x) + (oy + y) * vx + (oz + z) * vx * vy;
        const weight = weights[patchIndex];
        accum[volumeIndex] += output[patchIndex] * weight;
        weightsAccum[volumeIndex] += weight;
      }
    }
  }
}

export function flipChannelMajorPatch3D(data, dims, channelCount, axes) {
  const patchVoxels = dims[0] * dims[1] * dims[2];
  if (patchVoxels * channelCount !== data.length) {
    throw new Error(`Channel-major patch length ${data.length} does not match ${channelCount} channels x ${patchVoxels} voxels`);
  }
  const result = new Float32Array(data.length);
  for (let c = 0; c < channelCount; c += 1) {
    const start = c * patchVoxels;
    const flipped = flipPatch3D(data.subarray(start, start + patchVoxels), dims, axes);
    result.set(flipped, start);
  }
  return result;
}

export function accumulateChannelMajorPatch3D(channelAccums, weightAccum, volumeDims, position, probabilities, weights, patchDims) {
  const channelCount = channelAccums.length;
  const patchVoxels = patchDims[0] * patchDims[1] * patchDims[2];
  if (probabilities.length !== channelCount * patchVoxels) {
    throw new Error(`Expected ${channelCount * patchVoxels} probabilities, got ${probabilities.length}`);
  }
  for (let c = 0; c < channelCount; c += 1) {
    const start = c * patchVoxels;
    accumulatePatch3D(
      channelAccums[c],
      weightAccum,
      volumeDims,
      position,
      probabilities.subarray(start, start + patchVoxels),
      weights,
      patchDims,
      c === 0,
    );
  }
}

export function summarizeChannelMajorPatch(logits, probabilities, patch, patchVoxels, channelCount, threshold, pos) {
  const channels = [];
  let inMin = Infinity;
  let inMax = -Infinity;
  let inMean = 0;
  for (let i = 0; i < patchVoxels; i += 1) {
    if (patch[i] < inMin) inMin = patch[i];
    if (patch[i] > inMax) inMax = patch[i];
    inMean += patch[i];
  }
  inMean /= patchVoxels;
  for (let c = 0; c < channelCount; c += 1) {
    const start = c * patchVoxels;
    let pMin = Infinity;
    let pMax = -Infinity;
    let pMean = 0;
    let pAbove = 0;
    let oMin = Infinity;
    let oMax = -Infinity;
    for (let i = 0; i < patchVoxels; i += 1) {
      const p = probabilities[start + i];
      const o = logits[start + i];
      if (p < pMin) pMin = p;
      if (p > pMax) pMax = p;
      if (o < oMin) oMin = o;
      if (o > oMax) oMax = o;
      pMean += p;
      if (p >= threshold) pAbove += 1;
    }
    channels.push({ channel: c, oMin, oMax, pMin, pMax, pMean: pMean / patchVoxels, pAbove });
  }
  return { pos, inMin, inMax, inMean, channels };
}

async function runChannelLoop({
  currentData,
  currentDims,
  patchDims,
  channelCount,
  overlap,
  testTimeAugmentation,
  gaussianWeights,
  activate,
  thresholdForStats,
  runPatch,
  onProgress,
  onPatchStats,
}) {
  const [p0, p1, p2] = patchDims;
  const positions = computePatchPositions3D(currentDims, patchDims, overlap);
  const totalPatches = positions.length;
  const totalVoxels = currentDims[0] * currentDims[1] * currentDims[2];
  const channelAccums = Array.from({ length: channelCount }, () => new Float32Array(totalVoxels));
  const weightAccum = new Float32Array(totalVoxels);
  const patchVoxels = p0 * p1 * p2;
  const ttaStepsPerPatch = testTimeAugmentation ? (TTA_AXES.length + 1) : 1;
  const totalSteps = totalPatches * ttaStepsPerPatch;
  let stepsDone = 0;
  onProgress(0, totalSteps, `Running inference: ${totalPatches} patch${totalPatches > 1 ? 'es' : ''}${testTimeAugmentation ? ' x8 TTA' : ''}...`);

  for (let pi = 0; pi < totalPatches; pi += 1) {
    const pos = positions[pi];
    const patch = extractPatch3D(currentData, currentDims, pos, patchDims);
    const logits = await runPatch(patch, patchDims);
    let probabilities = activate(logits, channelCount);
    stepsDone += 1;
    onProgress(stepsDone, totalSteps, testTimeAugmentation
      ? `Patch ${pi + 1}/${totalPatches} TTA 1/${ttaStepsPerPatch}`
      : `Patch ${pi + 1}/${totalPatches}`);

    if (testTimeAugmentation) {
      const probabilitySum = new Float32Array(probabilities);
      let ttaIdx = 1;
      for (const axes of TTA_AXES) {
        const flippedPatch = flipPatch3D(patch, patchDims, axes);
        const ttaLogits = await runPatch(flippedPatch, patchDims);
        const ttaProbs = activate(ttaLogits, channelCount);
        const unflipped = flipChannelMajorPatch3D(ttaProbs, patchDims, channelCount, axes);
        for (let i = 0; i < probabilitySum.length; i += 1) probabilitySum[i] += unflipped[i];
        ttaIdx += 1;
        stepsDone += 1;
        onProgress(stepsDone, totalSteps, `Patch ${pi + 1}/${totalPatches} TTA ${ttaIdx}/${ttaStepsPerPatch}`);
      }
      probabilities = probabilitySum;
      const ttaCount = TTA_AXES.length + 1;
      for (let i = 0; i < probabilities.length; i += 1) probabilities[i] /= ttaCount;
    }

    if (pi < 5) {
      onPatchStats(pi, summarizeChannelMajorPatch(logits, probabilities, patch, patchVoxels, channelCount, thresholdForStats, pos));
    }
    accumulateChannelMajorPatch3D(channelAccums, weightAccum, currentDims, pos, probabilities, gaussianWeights, patchDims);
  }
  return { channelAccums, weightAccum, totalPatches, totalVoxels };
}

export async function runInferencePipeline(input, runPatch, options = {}) {
  const overlap = options.overlap != null ? options.overlap : 0;
  const threshold = options.threshold != null ? options.threshold : 0.5;
  const minComponentSize = options.minComponentSize != null ? options.minComponentSize : 10;
  const keepLargestComponentEnabled = !!options.keepLargestComponent;
  const testTimeAugmentation = !!options.testTimeAugmentation;
  const normalizeInput = options.normalizeInput !== false;
  const onLog = options.onLog || (() => {});
  const onProgress = options.onProgress || (() => {});
  const onPatchStats = options.onPatchStats || (() => {});

  let currentData = input.data;
  let currentDims = [...input.dims];
  const [p0, p1, p2] = input.patchSize;
  const patchDims = [p0, p1, p2];

  if (normalizeInput) {
    onLog('Z-score normalizing (all voxels)...');
    currentData = zScoreNormalize(currentData);
  }

  const prePadDims = [...currentDims];
  const padded = zeroPadToPatchMultiple(currentData, currentDims, patchDims, options.paddingMode);
  if (padded.dims[0] !== currentDims[0] || padded.dims[1] !== currentDims[1] || padded.dims[2] !== currentDims[2]) {
    onLog(`Padded: ${currentDims.join('x')} -> ${padded.dims.join('x')} (zero-pad)`);
    currentData = padded.data;
    currentDims = padded.dims;
  }
  const processingDims = [...currentDims];

  const gaussianWeights = computeGaussianWeightMap3D(p0, p1, p2, 8);
  const positions = computePatchPositions3D(currentDims, patchDims, overlap);
  const totalPatches = positions.length;
  onLog(`Starting 3D inference: ${totalPatches} patches (${p0}x${p1}x${p2}), overlap=${overlap}, TTA=${testTimeAugmentation ? 'on' : 'off'}`);

  const totalVoxels = currentDims[0] * currentDims[1] * currentDims[2];
  const probAccum = new Float32Array(totalVoxels);
  const weightAccum = new Float32Array(totalVoxels);
  const patchVoxels = p0 * p1 * p2;
  const ttaStepsPerPatch = testTimeAugmentation ? (TTA_AXES.length + 1) : 1;
  const totalSteps = totalPatches * ttaStepsPerPatch;
  let stepsDone = 0;
  onProgress(0, totalSteps, `Running inference: ${totalPatches} patch${totalPatches > 1 ? 'es' : ''}${testTimeAugmentation ? ' x8 TTA' : ''}...`);

  for (let pi = 0; pi < totalPatches; pi += 1) {
    const pos = positions[pi];
    const patch = extractPatch3D(currentData, currentDims, pos, patchDims);
    const logits = await runPatch(patch, patchDims);
    let probabilities = sigmoid(logits);
    stepsDone += 1;
    onProgress(stepsDone, totalSteps, testTimeAugmentation
      ? `Patch ${pi + 1}/${totalPatches} TTA 1/${ttaStepsPerPatch}`
      : `Patch ${pi + 1}/${totalPatches}`);

    if (testTimeAugmentation) {
      const probabilitySum = new Float32Array(probabilities);
      let ttaIdx = 1;
      for (const axes of TTA_AXES) {
        const flippedPatch = flipPatch3D(patch, patchDims, axes);
        const ttaLogits = await runPatch(flippedPatch, patchDims);
        const ttaProbs = sigmoid(ttaLogits);
        const unflipped = flipPatch3D(ttaProbs, patchDims, axes);
        for (let i = 0; i < patchVoxels; i += 1) probabilitySum[i] += unflipped[i];
        ttaIdx += 1;
        stepsDone += 1;
        onProgress(stepsDone, totalSteps, `Patch ${pi + 1}/${totalPatches} TTA ${ttaIdx}/${ttaStepsPerPatch}`);
      }
      probabilities = probabilitySum;
      const ttaCount = TTA_AXES.length + 1;
      for (let i = 0; i < patchVoxels; i += 1) probabilities[i] /= ttaCount;
    }

    if (pi < 5) {
      let pMin = Infinity;
      let pMax = -Infinity;
      let pMean = 0;
      let pAbove = 0;
      let inMin = Infinity;
      let inMax = -Infinity;
      let inMean = 0;
      let oMin = Infinity;
      let oMax = -Infinity;
      for (let i = 0; i < patchVoxels; i += 1) {
        if (probabilities[i] < pMin) pMin = probabilities[i];
        if (probabilities[i] > pMax) pMax = probabilities[i];
        pMean += probabilities[i];
        if (probabilities[i] >= threshold) pAbove += 1;
        if (logits[i] < oMin) oMin = logits[i];
        if (logits[i] > oMax) oMax = logits[i];
        if (patch[i] < inMin) inMin = patch[i];
        if (patch[i] > inMax) inMax = patch[i];
        inMean += patch[i];
      }
      onPatchStats(pi, {
        pos,
        inMin,
        inMax,
        inMean: inMean / patchVoxels,
        oMin,
        oMax,
        pMin,
        pMax,
        pMean: pMean / patchVoxels,
        pAbove,
      });
    }
    accumulatePatch3D(probAccum, weightAccum, currentDims, pos, probabilities, gaussianWeights, patchDims);
  }

  let probMin = Infinity;
  let probMax = -Infinity;
  let probSum = 0;
  let probAboveThresh = 0;
  for (let i = 0; i < totalVoxels; i += 1) {
    const p = weightAccum[i] > 0 ? probAccum[i] / weightAccum[i] : 0;
    if (p < probMin) probMin = p;
    if (p > probMax) probMax = p;
    probSum += p;
    if (p >= threshold) probAboveThresh += 1;
  }
  const probStats = { min: probMin, max: probMax, mean: probSum / totalVoxels, voxelsAboveThreshold: probAboveThresh };
  onLog(`Prob map (padded ${currentDims.join('x')}): range=[${probMin.toFixed(4)},${probMax.toFixed(4)}], mean=${(probSum / totalVoxels).toFixed(6)}, voxels>=${threshold}=${probAboveThresh}`);

  const binaryMask = new Uint8Array(totalVoxels);
  for (let i = 0; i < totalVoxels; i += 1) {
    if (weightAccum[i] > 0 && probAccum[i] / weightAccum[i] >= threshold) binaryMask[i] = 1;
  }

  let outputLabels = binaryMask;
  if (prePadDims[0] !== processingDims[0] || prePadDims[1] !== processingDims[1] || prePadDims[2] !== processingDims[2]) {
    outputLabels = unpadVolume(outputLabels, processingDims, prePadDims, Uint8Array);
  }
  const preCleanupLabels = outputLabels;

  if (keepLargestComponentEnabled) {
    onLog('Keeping largest connected component...');
    outputLabels = keepLargestComponent(outputLabels, prePadDims);
  }
  if (minComponentSize > 1) {
    onLog(`Removing components smaller than ${minComponentSize} voxels...`);
    outputLabels = removeSmallComponents(outputLabels, prePadDims, minComponentSize);
  }

  let finalVoxels = 0;
  for (let i = 0; i < outputLabels.length; i += 1) {
    if (outputLabels[i] > 0) finalVoxels += 1;
  }
  onLog(`Output: ${finalVoxels} foreground voxels`);
  return { labels: outputLabels, preCleanupLabels, dims: prePadDims, probStats };
}

export async function runRegionInferencePipeline(input, runPatch, options = {}) {
  const overlap = options.overlap != null ? options.overlap : 0;
  const threshold = options.threshold != null ? options.threshold : 0.5;
  const minComponentSize = options.minComponentSize != null ? options.minComponentSize : 10;
  const testTimeAugmentation = !!options.testTimeAugmentation;
  const normalizeInput = options.normalizeInput !== false;
  const channelCount = Number(options.channelCount || options.channels || 1);
  const regionConfigs = (options.regions && options.regions.length > 0)
    ? options.regions
    : Array.from({ length: channelCount }, (_, channel) => ({ name: `channel_${channel}`, stage: `channel_${channel}`, channel }));
  const onLog = options.onLog || (() => {});
  const onProgress = options.onProgress || (() => {});
  const onPatchStats = options.onPatchStats || (() => {});

  let currentData = input.data;
  let currentDims = [...input.dims];
  const [p0, p1, p2] = input.patchSize;
  const patchDims = [p0, p1, p2];

  if (normalizeInput) {
    onLog('Z-score normalizing (all voxels)...');
    currentData = zScoreNormalize(currentData);
  }

  const prePadDims = [...currentDims];
  const paddingMode = options.paddingMode || 'end-multiple';
  const padded = paddingMode === 'center-min-patch'
    ? centerPadToPatchSize(currentData, currentDims, patchDims)
    : zeroPadToPatchMultiple(currentData, currentDims, patchDims);
  if (padded.dims[0] !== currentDims[0] || padded.dims[1] !== currentDims[1] || padded.dims[2] !== currentDims[2]) {
    const padDetail = paddingMode === 'center-min-patch' && padded.padBelow
      ? `center zero-pad, below=${padded.padBelow.join('x')}, above=${padded.padAbove.join('x')}`
      : 'zero-pad';
    onLog(`Padded: ${currentDims.join('x')} -> ${padded.dims.join('x')} (${padDetail})`);
    currentData = padded.data;
    currentDims = padded.dims;
  }
  const processingDims = [...currentDims];

  const gaussianWeights = options.gaussianSigmaScale > 0
    ? computeScaledGaussianWeightMap3D(p0, p1, p2, options.gaussianSigmaScale)
    : computeGaussianWeightMap3D(p0, p1, p2, 8);
  const { channelAccums, weightAccum, totalPatches, totalVoxels } = await runChannelLoop({
    currentData,
    currentDims,
    patchDims,
    channelCount,
    overlap,
    testTimeAugmentation,
    gaussianWeights,
    activate: sigmoidChannels,
    thresholdForStats: threshold,
    runPatch,
    onProgress,
    onPatchStats,
  });
  onLog(`Starting region inference: ${totalPatches} patches (${p0}x${p1}x${p2}), channels=${channelCount}, overlap=${overlap}, TTA=${testTimeAugmentation ? 'on' : 'off'}`);

  const channelProbStats = [];
  for (let c = 0; c < channelCount; c += 1) {
    let probMin = Infinity;
    let probMax = -Infinity;
    let probSum = 0;
    let probAboveThresh = 0;
    for (let i = 0; i < totalVoxels; i += 1) {
      const p = weightAccum[i] > 0 ? channelAccums[c][i] / weightAccum[i] : 0;
      if (p < probMin) probMin = p;
      if (p > probMax) probMax = p;
      probSum += p;
      if (p >= threshold) probAboveThresh += 1;
    }
    const stats = { channel: c, min: probMin, max: probMax, mean: probSum / totalVoxels, voxelsAboveThreshold: probAboveThresh };
    channelProbStats.push(stats);
    onLog(`Region channel ${c} prob map (padded ${currentDims.join('x')}): range=[${probMin.toFixed(4)},${probMax.toFixed(4)}], mean=${stats.mean.toFixed(6)}, voxels>=${threshold}=${probAboveThresh}`);
  }

  const regions = [];
  for (const region of regionConfigs) {
    const channel = Number(region.channel ?? 0);
    if (channel < 0 || channel >= channelCount) {
      throw new Error(`Region "${region.name || region.stage}" references channel ${channel}, but channelCount=${channelCount}`);
    }
    const regionThreshold = region.threshold != null ? Number(region.threshold) : threshold;
    const regionMinComponentSize = region.minComponentSize != null ? Number(region.minComponentSize) : minComponentSize;
    const binaryMask = new Uint8Array(totalVoxels);
    for (let i = 0; i < totalVoxels; i += 1) {
      if (weightAccum[i] > 0 && channelAccums[channel][i] / weightAccum[i] >= regionThreshold) binaryMask[i] = 1;
    }

    let outputLabels = binaryMask;
    if (prePadDims[0] !== processingDims[0] || prePadDims[1] !== processingDims[1] || prePadDims[2] !== processingDims[2]) {
      outputLabels = paddingMode === 'center-min-patch' && padded.padBelow
        ? unpadVolumeFromOffset(outputLabels, processingDims, prePadDims, padded.padBelow, Uint8Array)
        : unpadVolume(outputLabels, processingDims, prePadDims, Uint8Array);
    }
    const preCleanupLabels = outputLabels;
    if (regionMinComponentSize > 1) {
      onLog(`Removing ${region.stage || region.name || `channel_${channel}`} components smaller than ${regionMinComponentSize} voxels...`);
      outputLabels = removeSmallComponents(outputLabels, prePadDims, regionMinComponentSize);
    }

    let finalVoxels = 0;
    for (let i = 0; i < outputLabels.length; i += 1) {
      if (outputLabels[i] > 0) finalVoxels += 1;
    }
    onLog(`${region.stage || region.name || `channel_${channel}`} output: ${finalVoxels} foreground voxels`);
    regions.push({
      ...region,
      channel,
      labels: outputLabels,
      preCleanupLabels,
      dims: prePadDims,
      probStats: channelProbStats[channel],
      threshold: regionThreshold,
    });
  }
  return { regions, dims: prePadDims, probStats: channelProbStats };
}

export async function runMulticlassInferencePipeline(input, runPatch, options = {}) {
  const overlap = options.overlap != null ? options.overlap : 0;
  const testTimeAugmentation = !!options.testTimeAugmentation;
  const normalizeInput = options.normalizeInput !== false;
  const channelCount = Number(options.channelCount || options.channels || 1);
  const classLabels = Array.isArray(options.classLabels)
    ? options.classLabels
    : Array.from({ length: channelCount }, (_, i) => i);
  const onLog = options.onLog || (() => {});
  const onProgress = options.onProgress || (() => {});
  const onPatchStats = options.onPatchStats || (() => {});

  let currentData = input.data;
  let currentDims = [...input.dims];
  const [p0, p1, p2] = input.patchSize;
  const patchDims = [p0, p1, p2];

  if (normalizeInput) {
    onLog('Z-score normalizing (all voxels)...');
    currentData = zScoreNormalize(currentData);
  }

  const prePadDims = [...currentDims];
  const padded = zeroPadToPatchMultiple(currentData, currentDims, patchDims);
  if (padded.dims[0] !== currentDims[0] || padded.dims[1] !== currentDims[1] || padded.dims[2] !== currentDims[2]) {
    onLog(`Padded: ${currentDims.join('x')} -> ${padded.dims.join('x')} (zero-pad)`);
    currentData = padded.data;
    currentDims = padded.dims;
  }
  const processingDims = [...currentDims];

  const gaussianWeights = computeGaussianWeightMap3D(p0, p1, p2, 8);
  const { channelAccums, weightAccum, totalPatches, totalVoxels } = await runChannelLoop({
    currentData,
    currentDims,
    patchDims,
    channelCount,
    overlap,
    testTimeAugmentation,
    gaussianWeights,
    activate: softmaxChannels,
    thresholdForStats: 0.5,
    runPatch,
    onProgress,
    onPatchStats,
  });
  onLog(`Starting multiclass inference: ${totalPatches} patches (${p0}x${p1}x${p2}), channels=${channelCount}, overlap=${overlap}, TTA=${testTimeAugmentation ? 'on' : 'off'}`);

  const probabilities = new Float32Array(channelCount * totalVoxels);
  const channelProbStats = [];
  for (let c = 0; c < channelCount; c += 1) {
    let probMin = Infinity;
    let probMax = -Infinity;
    let probSum = 0;
    const channelOffset = c * totalVoxels;
    for (let i = 0; i < totalVoxels; i += 1) {
      const p = weightAccum[i] > 0 ? channelAccums[c][i] / weightAccum[i] : 0;
      probabilities[channelOffset + i] = p;
      if (p < probMin) probMin = p;
      if (p > probMax) probMax = p;
      probSum += p;
    }
    const stats = { channel: c, min: probMin, max: probMax, mean: probSum / totalVoxels };
    channelProbStats.push(stats);
    onLog(`Class channel ${c} prob map (padded ${currentDims.join('x')}): range=[${probMin.toFixed(4)},${probMax.toFixed(4)}], mean=${stats.mean.toFixed(6)}`);
  }

  let outputLabels = argmaxLabelsFromChannels(probabilities, channelCount, classLabels);
  if (prePadDims[0] !== processingDims[0] || prePadDims[1] !== processingDims[1] || prePadDims[2] !== processingDims[2]) {
    outputLabels = unpadVolume(outputLabels, processingDims, prePadDims, Uint8Array);
  }

  let finalVoxels = 0;
  for (let i = 0; i < outputLabels.length; i += 1) {
    if (outputLabels[i] > 0) finalVoxels += 1;
  }
  onLog(`Multiclass output: ${finalVoxels} foreground voxels`);
  return { labels: outputLabels, dims: prePadDims, probStats: channelProbStats };
}

export async function runSigmoidLabelInferencePipeline(input, runPatch, options = {}) {
  const overlap = options.overlap != null ? options.overlap : 0;
  const threshold = options.threshold != null ? options.threshold : 0.5;
  const testTimeAugmentation = !!options.testTimeAugmentation;
  const normalizeInput = options.normalizeInput !== false;
  const channelCount = Number(options.channelCount || options.channels || 1);
  const classLabels = Array.isArray(options.classLabels)
    ? options.classLabels
    : Array.from({ length: channelCount }, (_, i) => i + 1);
  const labelPriority = Array.isArray(options.labelPriority) && options.labelPriority.length > 0
    ? options.labelPriority
    : null;
  const onLog = options.onLog || (() => {});
  const onProgress = options.onProgress || (() => {});
  const onPatchStats = options.onPatchStats || (() => {});

  let currentData = input.data;
  let currentDims = [...input.dims];
  const [p0, p1, p2] = input.patchSize;
  const patchDims = [p0, p1, p2];

  if (normalizeInput) {
    onLog('Z-score normalizing (all voxels)...');
    currentData = zScoreNormalize(currentData);
  }

  const prePadDims = [...currentDims];
  const paddingMode = options.paddingMode || 'end-multiple';
  const padded = paddingMode === 'center-min-patch'
    ? centerPadToPatchSize(currentData, currentDims, patchDims)
    : zeroPadToPatchMultiple(currentData, currentDims, patchDims);
  if (padded.dims[0] !== currentDims[0] || padded.dims[1] !== currentDims[1] || padded.dims[2] !== currentDims[2]) {
    const padDetail = paddingMode === 'center-min-patch' && padded.padBelow
      ? `center zero-pad, below=${padded.padBelow.join('x')}, above=${padded.padAbove.join('x')}`
      : 'zero-pad';
    onLog(`Padded: ${currentDims.join('x')} -> ${padded.dims.join('x')} (${padDetail})`);
    currentData = padded.data;
    currentDims = padded.dims;
  }
  const processingDims = [...currentDims];

  const gaussianWeights = computeGaussianWeightMap3D(p0, p1, p2, 8);
  const { channelAccums, weightAccum, totalPatches, totalVoxels } = await runChannelLoop({
    currentData,
    currentDims,
    patchDims,
    channelCount,
    overlap,
    testTimeAugmentation,
    gaussianWeights,
    activate: sigmoidChannels,
    thresholdForStats: threshold,
    runPatch,
    onProgress,
    onPatchStats,
  });
  onLog(`Starting sigmoid-label inference: ${totalPatches} patches (${p0}x${p1}x${p2}), channels=${channelCount}, overlap=${overlap}, TTA=${testTimeAugmentation ? 'on' : 'off'}`);

  const channelProbStats = [];
  for (let c = 0; c < channelCount; c += 1) {
    let probMin = Infinity;
    let probMax = -Infinity;
    let probSum = 0;
    let probAboveThresh = 0;
    for (let i = 0; i < totalVoxels; i += 1) {
      const p = weightAccum[i] > 0 ? channelAccums[c][i] / weightAccum[i] : 0;
      if (p < probMin) probMin = p;
      if (p > probMax) probMax = p;
      probSum += p;
      if (p >= threshold) probAboveThresh += 1;
    }
    const stats = { channel: c, label: classLabels[c], min: probMin, max: probMax, mean: probSum / totalVoxels, voxelsAboveThreshold: probAboveThresh };
    channelProbStats.push(stats);
    onLog(`Sigmoid label ${classLabels[c]} channel ${c} prob map (padded ${currentDims.join('x')}): range=[${probMin.toFixed(4)},${probMax.toFixed(4)}], mean=${stats.mean.toFixed(6)}, voxels>=${threshold}=${probAboveThresh}`);
  }

  const outputLabels = new Uint8Array(totalVoxels);
  if (labelPriority) {
    const channelByLabel = new Map(classLabels.map((label, channel) => [label, channel]));
    for (const label of labelPriority) {
      const channel = channelByLabel.get(label);
      if (channel == null) continue;
      const channelData = channelAccums[channel];
      for (let i = 0; i < totalVoxels; i += 1) {
        if (weightAccum[i] > 0 && channelData[i] / weightAccum[i] > threshold) outputLabels[i] = label;
      }
    }
  } else {
    for (let i = 0; i < totalVoxels; i += 1) {
      let bestChannel = -1;
      let bestProb = threshold;
      for (let c = 0; c < channelCount; c += 1) {
        const p = weightAccum[i] > 0 ? channelAccums[c][i] / weightAccum[i] : 0;
        if (p >= bestProb) {
          bestProb = p;
          bestChannel = c;
        }
      }
      if (bestChannel >= 0) outputLabels[i] = classLabels[bestChannel] == null ? bestChannel + 1 : classLabels[bestChannel];
    }
  }

  let labels = outputLabels;
  if (prePadDims[0] !== processingDims[0] || prePadDims[1] !== processingDims[1] || prePadDims[2] !== processingDims[2]) {
    labels = paddingMode === 'center-min-patch' && padded.padBelow
      ? unpadVolumeFromOffset(labels, processingDims, prePadDims, padded.padBelow, Uint8Array)
      : unpadVolume(labels, processingDims, prePadDims, Uint8Array);
  }

  let finalVoxels = 0;
  for (let i = 0; i < labels.length; i += 1) {
    if (labels[i] > 0) finalVoxels += 1;
  }
  onLog(`Sigmoid-label output: ${finalVoxels} foreground voxels`);
  return { labels, dims: prePadDims, probStats: channelProbStats };
}

// ---------------------------------------------------------------------------
// Lineage B: nnU-Net v2 sliding-window & mirror-TTA primitives
// (used by totalsegmentator, gliomoda, white-matter-lesions, seedseg, hippunfold)
// ---------------------------------------------------------------------------

/** nnU-Net `compute_steps_for_sliding_window` along one axis. */
export function windowStarts(size, patch, step = 0.5, { round = roundHalfEven } = {}) {
  if (size <= patch) return [0];
  const count = Math.ceil((size - patch) / (patch * step)) + 1;
  if (count <= 1) return [0];
  const stride = (size - patch) / (count - 1);
  return Array.from({ length: count }, (_, i) => round(stride * i));
}

/** 3D sliding-window origins in `[z, y, x]` order matching nnU-Net. */
export function windows(shape, patch, step = 0.5, opts = {}) {
  const list = [];
  const zs = windowStarts(shape[0], patch[0], step, opts);
  const ys = windowStarts(shape[1], patch[1], step, opts);
  const xs = windowStarts(shape[2], patch[2], step, opts);
  for (const z of zs) {
    for (const y of ys) {
      for (const x of xs) list.push([z, y, x]);
    }
  }
  return list;
}

/**
 * nnU-Net centered 3D Gaussian importance map (`sigma_a = patch_a / 8`).
 * Pass `f16Scale: 10` for PyTorch/nnU-Net float16-quantized weights (corners clamped to min nonzero),
 * or `scale: 10` for float32 scaled weights with underflowed corners clamped to min nonzero.
 */
export function gaussianWeights(patch, { f16Scale = 0, scale = 1, sigmaScale = 1 / 8 } = {}) {
  const [d, h, w] = patch;
  const axis = (n) => Float64Array.from(
    { length: n },
    (_, i) => Math.exp(-((i - Math.floor(n / 2)) ** 2) / (2 * (n * sigmaScale) ** 2)),
  );
  const [gz, gy, gx] = patch.map(axis);
  const out = new Float32Array(d * h * w);
  let o = 0;
  if (f16Scale > 0) {
    let smallest = Infinity;
    for (let z = 0; z < d; z += 1) {
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1, o += 1) {
          out[o] = f16round(gz[z] * gy[y] * gx[x] * f16Scale);
          if (out[o] > 0 && out[o] < smallest) smallest = out[o];
        }
      }
    }
    for (let i = 0; i < out.length; i += 1) {
      if (out[i] === 0) out[i] = smallest;
    }
  } else if (scale !== 1) {
    let smallest = Infinity;
    for (let z = 0; z < d; z += 1) {
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1, o += 1) {
          const val = gz[z] * gy[y] * gx[x] * scale;
          out[o] = val;
          if (val > 0 && val < smallest) smallest = val;
        }
      }
    }
    for (let i = 0; i < out.length; i += 1) {
      if (out[i] === 0) out[i] = smallest;
    }
  } else {
    for (let z = 0; z < d; z += 1) {
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1, o += 1) {
          out[o] = gz[z] * gy[y] * gx[x];
        }
      }
    }
  }
  return out;
}

/** All non-empty subsets of `axes` in nnU-Net `_internal_maybe_mirror_and_predict` order. */
export function mirrorCombinations(axes) {
  const combos = [];
  for (let size = 1; size <= axes.length; size += 1) {
    const pick = (start, chosen) => {
      if (chosen.length === size) {
        combos.push(chosen);
        return;
      }
      for (let i = start; i < axes.length; i += 1) pick(i + 1, [...chosen, axes[i]]);
    };
    pick(0, []);
  }
  return combos;
}

/** Flip a C-order `[channels, D, H, W]` tile along spatial axes (`0=D, 1=H, 2=W`). */
export function flipChannelTile3D(tile, channels, patch, axes) {
  if (!axes.length) return tile;
  const [d, h, w] = patch;
  const fz = axes.includes(0);
  const fy = axes.includes(1);
  const fx = axes.includes(2);
  const out = new Float32Array(tile.length);
  const voxels = d * h * w;
  for (let c = 0; c < channels; c += 1) {
    const base = c * voxels;
    for (let z = 0; z < d; z += 1) {
      const sz = fz ? d - 1 - z : z;
      for (let y = 0; y < h; y += 1) {
        const sy = fy ? h - 1 - y : y;
        const src = base + (sz * h + sy) * w;
        const dst = base + (z * h + y) * w;
        if (fx) {
          for (let x = 0; x < w; x += 1) out[dst + x] = tile[src + w - 1 - x];
        } else {
          out.set(tile.subarray(src, src + w), dst);
        }
      }
    }
  }
  return out;
}

/**
 * Union of nonzero voxels across channels, with enclosed 6-connected holes filled
 * (matches nnU-Net `create_nonzero_mask`, C-order `shape = [nz, ny, nx]`).
 */
export function nonzeroMask(channels, shape) {
  const [nz, ny, nx] = shape;
  const n = nz * ny * nx;
  const mask = new Uint8Array(n);
  for (const data of channels) {
    for (let i = 0; i < n; i += 1) {
      if (data[i] !== 0) mask[i] = 1;
    }
  }
  // C-order [nz, ny, nx] is identical in memory to NIfTI [nx, ny, nz].
  return fillHoles3D(mask, [nx, ny, nz], Uint8Array);
}

/** Center-pad a C-order `[channels, D, H, W]` volume to at least `minimum` spatial shape. */
export function padCenteredChannels(image, channels, shape, minimum) {
  const padded = shape.map((n, a) => Math.max(n, minimum[a]));
  const before = padded.map((n, a) => Math.floor((n - shape[a]) / 2));
  if (padded.every((n, a) => n === shape[a])) return { image, shape, before };
  const out = new Float32Array(channels * padded[0] * padded[1] * padded[2]);
  for (let c = 0; c < channels; c += 1) {
    for (let z = 0; z < shape[0]; z += 1) {
      for (let y = 0; y < shape[1]; y += 1) {
        const src = ((c * shape[0] + z) * shape[1] + y) * shape[2];
        const dst = ((c * padded[0] + z + before[0]) * padded[1] + y + before[1]) * padded[2] + before[2];
        out.set(image.subarray(src, src + shape[2]), dst);
      }
    }
  }
  return { image: out, shape: padded, before };
}

export {
  zScoreNormalize,
  sigmoid,
  sigmoidChannels,
  softmaxChannels,
  argmaxLabelsFromChannels,
  splitLabelsByClassMap,
  connectedComponents3D,
  removeSmallComponents,
  keepLargestComponent,
};
