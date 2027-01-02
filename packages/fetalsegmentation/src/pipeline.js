/**
 * End-to-end SVRTK BOUNTI 3D fetal brain segmentation pipeline.
 *
 * Pure JS + injected model runner (`runModel(modelMeta, async (inferPatch) => ...)`),
 * so it runs identically inside the browser Web Worker (WebGPU/WASM) and Node.js
 * parity tests.
 */
import { LR_FLIP_LABEL_MAP } from './labels.js';
import {
  cOrderToNiftiOrder,
  flipXAxisCOrder,
  maskAndCropWithBet,
  prepareForMonai,
  preprocessToStandardSpace,
  resampleLabels,
} from './preprocess.js';
import { computeBountiVolumetry } from './volumetry.js';

export class FetalSegmentationInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FetalSegmentationInputError';
    this.code = 'INVALID_INPUT';
  }
}

function hasPositiveVoxel(arr) {
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] > 0) return true;
  }
  return false;
}

function assertFiniteLogits(logits, stageLabel) {
  for (let i = 0; i < logits.length; i++) {
    if (!Number.isFinite(logits[i])) {
      throw new Error(`${stageLabel} inference produced non-finite logits.`);
    }
  }
}

/**
 * Extract tight foreground crop from a 256^3 C-order [X, Y, Z] tensor, rounded up
 * to multiples of 16 (required by 4-stage stride-2 3D U-Net / AttentionUnet) with
 * an 8-voxel safety margin, preserving exact 256-scale physical voxel spacing.
 */
export function extractTightForegroundCropCOrder(tensorData, dims, affine, { margin = 8 } = {}) {
  const [nx, ny, nz] = dims;
  const yz = ny * nz;
  let x1 = nx, x2 = -1;
  let y1 = ny, y2 = -1;
  let z1 = nz, z2 = -1;

  for (let x = 0; x < nx; x++) {
    const xOff = x * yz;
    for (let y = 0; y < ny; y++) {
      const yOff = xOff + y * nz;
      for (let z = 0; z < nz; z++) {
        if (tensorData[yOff + z] > 0) {
          if (x < x1) x1 = x;
          if (x > x2) x2 = x;
          if (y < y1) y1 = y;
          if (y > y2) y2 = y;
          if (z < z1) z1 = z;
          if (z > z2) z2 = z;
        }
      }
    }
  }

  if (x2 < x1 || y2 < y1 || z2 < z1) {
    return {
      data: tensorData,
      dims: [...dims],
      affine: affine.map((r) => [...r]),
      starts: [0, 0, 0],
    };
  }

  const starts = [0, 0, 0];
  const sizes = [nx, ny, nz];
  const bounds = [[x1, x2, nx], [y1, y2, ny], [z1, z2, nz]];
  for (let ax = 0; ax < 3; ax++) {
    const [lo, hi, limit] = bounds[ax];
    const span = hi - lo + 1;
    const sz = Math.min(limit, Math.max(16, Math.ceil((span + margin) / 16) * 16));
    const mid = Math.floor((lo + hi) / 2);
    const start = Math.max(0, Math.min(limit - sz, mid - Math.floor(sz / 2)));
    starts[ax] = start;
    sizes[ax] = sz;
  }

  const [sx, sy, sz] = starts;
  const [cx, cy, cz] = sizes;
  const out = new Float32Array(cx * cy * cz);
  const outYz = cy * cz;
  for (let x = 0; x < cx; x++) {
    const srcX = (sx + x) * yz;
    const dstX = x * outYz;
    for (let y = 0; y < cy; y++) {
      const srcOff = srcX + (sy + y) * nz + sz;
      const dstOff = dstX + y * cz;
      out.set(tensorData.subarray(srcOff, srcOff + cz), dstOff);
    }
  }

  const subAffine = affine.map((r) => [...r]);
  for (let r = 0; r < 3; r++) {
    subAffine[r][3] =
      affine[r][0] * sx +
      affine[r][1] * sy +
      affine[r][2] * sz +
      affine[r][3];
  }

  return { data: out, dims: [cx, cy, cz], affine: subAffine, starts };
}

/**
 * Compute overlapping patch start coordinates along one axis so every voxel is
 * covered and adjacent patches overlap by at least 35%.
 */
export function computeAxisPatchPlan(length, requestedPatch) {
  const effPatch = Math.min(length, Math.max(16, Math.floor(requestedPatch / 16) * 16));
  if (length <= effPatch) {
    return { patchLen: effPatch, starts: [0] };
  }
  const maxStep = Math.max(16, Math.floor(effPatch * 0.65));
  const count = Math.max(2, Math.ceil((length - effPatch) / maxStep) + 1);
  const starts = [];
  for (let i = 0; i < count; i++) {
    const pos = Math.round((i * (length - effPatch)) / (count - 1));
    if (!starts.length || starts[starts.length - 1] !== pos) {
      starts.push(pos);
    }
  }
  return { patchLen: effPatch, starts };
}

function buildGaussianWeights3D(pd, ph, pw) {
  const gd = new Float32Array(pd);
  const gh = new Float32Array(ph);
  const gw = new Float32Array(pw);
  const cd = (pd - 1) / 2;
  const ch = (ph - 1) / 2;
  const cw = (pw - 1) / 2;
  const sd = pd / 4;
  const sh = ph / 4;
  const sw = pw / 4;
  for (let i = 0; i < pd; i++) gd[i] = Math.exp(-0.5 * ((i - cd) / sd) ** 2);
  for (let i = 0; i < ph; i++) gh[i] = Math.exp(-0.5 * ((i - ch) / sh) ** 2);
  for (let i = 0; i < pw; i++) gw[i] = Math.exp(-0.5 * ((i - cw) / sw) ** 2);

  const w = new Float32Array(pd * ph * pw);
  const hw = ph * pw;
  for (let x = 0; x < pd; x++) {
    const wx = gd[x];
    const xOff = x * hw;
    for (let y = 0; y < ph; y++) {
      const wxy = wx * gh[y];
      const yOff = xOff + y * pw;
      for (let z = 0; z < pw; z++) {
        w[yOff + z] = wxy * gw[z];
      }
    }
  }
  return w;
}

/**
 * Run Gaussian-weighted 3D sliding-window inference over a C-order [X, Y, Z] volume
 * and accumulate normalized logits directly into `accumLogits` (`[C, X, Y, Z]`)
 * with optional X-flip + paired L/R channel unswapping (`flipX = true`).
 */
export async function accumulateSlidingWindowPass({
  volData,
  volDims,
  numClasses,
  patchSize,
  accumLogits,
  passWeight,
  flipX = false,
  inferPatch,
  onPatch,
  signal,
}) {
  const [nx, ny, nz] = volDims;
  const yz = ny * nz;
  const volSize = nx * yz;

  const workVol = flipX ? flipXAxisCOrder(volData, nx, ny, nz) : volData;
  const planX = computeAxisPatchPlan(nx, patchSize[0]);
  const planY = computeAxisPatchPlan(ny, patchSize[1]);
  const planZ = computeAxisPatchPlan(nz, patchSize[2]);
  const pd = planX.patchLen;
  const ph = planY.patchLen;
  const pw = planZ.patchLen;
  const pYz = ph * pw;
  const pSize = pd * pYz;

  const weights = buildGaussianWeights3D(pd, ph, pw);
  const totalPatches = planX.starts.length * planY.starts.length * planZ.starts.length;
  const patchBuf = new Float32Array(pSize);

  // When only 1 patch covers the whole volume, skip weight-sum buffer entirely
  const singlePatch = totalPatches === 1 && pd === nx && ph === ny && pw === nz;
  const wSum = singlePatch ? null : new Float32Array(volSize);
  const passLogits = singlePatch ? null : new Float32Array(numClasses * volSize);

  let patchIdx = 0;
  for (const sx of planX.starts) {
    for (const sy of planY.starts) {
      for (const sz of planZ.starts) {
        signal?.throwIfAborted();
        if (!singlePatch) {
          for (let x = 0; x < pd; x++) {
            const srcX = (sx + x) * yz;
            const dstX = x * pYz;
            for (let y = 0; y < ph; y++) {
              const srcOff = srcX + (sy + y) * nz + sz;
              patchBuf.set(workVol.subarray(srcOff, srcOff + pw), dstX + y * pw);
            }
          }
        }
        const logits = await inferPatch(singlePatch ? workVol : patchBuf, [pd, ph, pw]);
        assertFiniteLogits(logits, 'BOUNTI');
        patchIdx += 1;
        onPatch?.(patchIdx, totalPatches);

        if (singlePatch) {
          for (let outC = 0; outC < numClasses; outC++) {
            const srcC = flipX ? (LR_FLIP_LABEL_MAP[outC] ?? outC) : outC;
            const srcBase = srcC * volSize;
            const dstBase = outC * volSize;
            if (flipX) {
              for (let x = 0; x < nx; x++) {
                const srcXOff = srcBase + (nx - 1 - x) * yz;
                const dstXOff = dstBase + x * yz;
                for (let k = 0; k < yz; k++) {
                  accumLogits[dstXOff + k] += logits[srcXOff + k] * passWeight;
                }
              }
            } else {
              for (let k = 0; k < volSize; k++) {
                accumLogits[dstBase + k] += logits[srcBase + k] * passWeight;
              }
            }
          }
        } else {
          // Accumulate weighted patch into passLogits & wSum
          for (let x = 0; x < pd; x++) {
            const dstX = (sx + x) * yz;
            const pX = x * pYz;
            for (let y = 0; y < ph; y++) {
              const dstOff = dstX + (sy + y) * nz + sz;
              const pOff = pX + y * pw;
              for (let z = 0; z < pw; z++) {
                wSum[dstOff + z] += weights[pOff + z];
              }
            }
          }
          for (let c = 0; c < numClasses; c++) {
            const srcCBase = c * pSize;
            const dstCBase = c * volSize;
            for (let x = 0; x < pd; x++) {
              const dstX = dstCBase + (sx + x) * yz;
              const pX = x * pYz;
              for (let y = 0; y < ph; y++) {
                const dstOff = dstX + (sy + y) * nz + sz;
                const pOff = pX + y * pw;
                const srcOff = srcCBase + pOff;
                for (let z = 0; z < pw; z++) {
                  passLogits[dstOff + z] += logits[srcOff + z] * weights[pOff + z];
                }
              }
            }
          }
        }
      }
    }
  }

  if (!singlePatch) {
    // Normalize by Gaussian weight sum and add to accumLogits (unflipping X + swapping L/R if flipX)
    for (let outC = 0; outC < numClasses; outC++) {
      const srcC = flipX ? (LR_FLIP_LABEL_MAP[outC] ?? outC) : outC;
      const srcBase = srcC * volSize;
      const dstBase = outC * volSize;
      if (flipX) {
        for (let x = 0; x < nx; x++) {
          const srcX = (nx - 1 - x) * yz;
          const dstX = x * yz;
          for (let k = 0; k < yz; k++) {
            const w = wSum[srcX + k];
            if (w > 1e-8) {
              accumLogits[dstBase + dstX + k] += (passLogits[srcBase + srcX + k] / w) * passWeight;
            }
          }
        }
      } else {
        for (let k = 0; k < volSize; k++) {
          const w = wSum[k];
          if (w > 1e-8) {
            accumLogits[dstBase + k] += (passLogits[srcBase + k] / w) * passWeight;
          }
        }
      }
    }
  }

  return totalPatches;
}

/**
 * Argmax across class axis 0 of a C-order [C, X, Y, Z] Float32Array logits tensor.
 */
export function argmaxLogitsCOrder(logits, numClasses, volSize) {
  const out = new Uint8Array(volSize);
  for (let i = 0; i < volSize; i++) {
    let bestC = 0;
    let bestV = logits[i];
    for (let c = 1; c < numClasses; c++) {
      const v = logits[c * volSize + i];
      if (v > bestV) {
        bestV = v;
        bestC = c;
      }
    }
    out[i] = bestC;
  }
  return out;
}

/**
 * Run the complete SVRTK BOUNTI fetal brain segmentation pipeline.
 */
export async function segmentFetalBrain({
  volume,
  plan,
  gaWeeks = null,
  betGridDim = 128,
  bountiGridDim = 256,
  runModel,
  onProgress,
  signal,
}) {
  signal?.throwIfAborted();
  onProgress?.({ stage: 'preprocess', value: 0.04, message: 'Preprocessing to SVRTK standard LAS 0.6 mm space…' });
  const stdVol = preprocessToStandardSpace(volume.data, volume.dims, volume.affine);
  if (!hasPositiveVoxel(stdVol.data)) {
    throw new FetalSegmentationInputError('Input scan contains no positive foreground voxels. Verify the file is a valid 3D T2w fetal brain MRI.');
  }

  let betMaskOrig = null;
  let bountiSource = stdVol;

  if (plan.useBet && plan.betModel) {
    signal?.throwIfAborted();
    onProgress?.({ stage: 'bet-prep', value: 0.08, message: `Preparing ${betGridDim}³ volume for fetal brain extraction (BET)…` });
    const betPrep = prepareForMonai(stdVol.data, stdVol.dims, stdVol.affine, betGridDim);
    const betVolSize = betGridDim * betGridDim * betGridDim;

    const betLogits = await runModel(plan.betModel, async (inferPatch) => {
      onProgress?.({ stage: 'bet-infer', value: 0.14, message: 'Running fetal brain extraction (BET)…' });
      return inferPatch(betPrep.tensorData, [betGridDim, betGridDim, betGridDim]);
    });
    signal?.throwIfAborted();
    assertFiniteLogits(betLogits, 'BET');

    const betCLabels = new Uint8Array(betVolSize);
    for (let i = 0; i < betVolSize; i++) {
      betCLabels[i] = betLogits[betVolSize + i] > betLogits[i] ? 1 : 0;
    }
    const betNifti = cOrderToNiftiOrder(betCLabels, betPrep.dims);
    onProgress?.({ stage: 'bet-post', value: 0.24, message: 'Extracting largest brain component and cropping…' });

    const { maskedCropped, betMaskOnStd } = maskAndCropWithBet(stdVol, betNifti, betPrep.dims, betPrep.affine);
    betMaskOrig = resampleLabels(betMaskOnStd, stdVol.dims, stdVol.affine, volume.dims, volume.affine);

    let betVoxels = 0;
    for (let i = 0; i < betMaskOrig.length; i++) betVoxels += betMaskOrig[i];
    if (betVoxels === 0) {
      throw new FetalSegmentationInputError('Fetal brain extraction found no foreground brain voxels. Verify the input is a 3D T2w fetal brain scan.');
    }
    bountiSource = maskedCropped;

    if (plan.protocol === 'bet') {
      const betVolumeMm3 = betVoxels * volume.voxelVolumeMm3;
      onProgress?.({ stage: 'done', value: 1, message: 'Fetal brain extraction complete.' });
      return {
        protocol: 'bet',
        labels: betMaskOrig,
        betMask: betMaskOrig,
        dims: volume.dims,
        affine: volume.affine,
        betVoxels,
        betVolumeMl: Number((betVolumeMm3 / 1000).toFixed(4)),
        volumetry: null,
        cropDims: stdVol.dims,
        totalPatches: 1,
      };
    }
  }

  // Stage 2: BOUNTI 19-label tissue parcellation at 256-scale
  if (!hasPositiveVoxel(bountiSource.data)) {
    throw new FetalSegmentationInputError('No positive foreground voxels remain for BOUNTI segmentation.');
  }
  signal?.throwIfAborted();
  onProgress?.({ stage: 'bounti-prep', value: 0.28, message: 'Resampling masked brain to 256-scale grid…' });
  const bountiPrep = prepareForMonai(bountiSource.data, bountiSource.dims, bountiSource.affine, bountiGridDim);
  const cropped = extractTightForegroundCropCOrder(bountiPrep.tensorData, bountiPrep.dims, bountiPrep.affine);
  const [cx, cy, cz] = cropped.dims;
  const subVolSize = cx * cy * cz;
  const numClasses = 20;

  const accumLogits = new Float32Array(numClasses * subVolSize);
  const passes = [];
  for (const model of plan.bountiModels) {
    passes.push({ model, flipX: false });
    if (plan.lrFlipTta) passes.push({ model, flipX: true });
  }
  const passWeight = 1 / passes.length;

  let completedPasses = 0;
  let totalPatchesRun = 0;

  // Group passes by model so each ONNX session is created and released only once!
  for (const model of plan.bountiModels) {
    const modelPasses = passes.filter((p) => p.model.id === model.id);
    await runModel(model, async (inferPatch) => {
      for (const pass of modelPasses) {
        signal?.throwIfAborted();
        const passBase = 0.30 + (0.64 * completedPasses) / passes.length;
        const passSpan = 0.64 / passes.length;
        const passTag = `AttentionUNet${pass.flipX ? ' (L/R flip)' : ''}`;
        const nPatches = await accumulateSlidingWindowPass({
          volData: cropped.data,
          volDims: cropped.dims,
          numClasses,
          patchSize: plan.patchSize,
          accumLogits,
          passWeight,
          flipX: pass.flipX,
          inferPatch,
          onPatch: (patchIdx, totalPatches) => {
            const frac = patchIdx / Math.max(1, totalPatches);
            onProgress?.({
              stage: 'bounti-infer',
              value: passBase + passSpan * frac,
              message: `BOUNTI ${passTag} · patch ${patchIdx}/${totalPatches}…`,
            });
          },
          signal,
        });
        totalPatchesRun += nPatches;
        completedPasses += 1;
      }
    });
  }

  signal?.throwIfAborted();
  onProgress?.({ stage: 'bounti-post', value: 0.95, message: 'Transforming 19 tissue labels back to original scan space…' });
  const cLabels = argmaxLogitsCOrder(accumLogits, numClasses, subVolSize);
  const niftiLabels = cOrderToNiftiOrder(cLabels, cropped.dims);
  const labelsOrig = resampleLabels(niftiLabels, cropped.dims, cropped.affine, volume.dims, volume.affine);

  const volumetry = computeBountiVolumetry({
    labels: labelsOrig,
    imageData: volume.data,
    affine: volume.affine,
    voxelVolumeMm3: volume.voxelVolumeMm3,
    gaWeeks,
  });
  if (volumetry.detectedCount === 0) {
    throw new FetalSegmentationInputError('BOUNTI segmentation detected no fetal brain tissue (0/19 structures). Verify the input is a 3D T2w fetal brain scan.');
  }

  onProgress?.({ stage: 'done', value: 1, message: 'BOUNTI segmentation complete.' });
  return {
    protocol: plan.protocol,
    labels: labelsOrig,
    betMask: betMaskOrig,
    dims: volume.dims,
    affine: volume.affine,
    volumetry,
    cropDims: cropped.dims,
    totalPatches: totalPatchesRun,
  };
}
