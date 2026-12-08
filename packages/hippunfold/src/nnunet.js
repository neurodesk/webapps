/**
 * nnU-Net v1 3D sliding-window inference engine matching HippUnfold v2.4.1
 * (`Task101_hcp1200_T1w`, `Task102_hcp1200_T2w`, `Task203_synthseg`).
 */

export const NNUNET_PATCH_SIZE = Object.freeze([112, 224, 96]); // [D, H, W] = [nz, ny, nx]
export const NNUNET_NUM_CLASSES = 9;

export function preprocessNonZeroZScore(niftiData, dimsXyz) {
  const [nx, ny, nz] = dimsXyz;
  const D = nz;
  const H = ny;
  const W = nx;

  let zMin = D, zMax = -1;
  let yMin = H, yMax = -1;
  let xMin = W, xMax = -1;

  for (let z = 0; z < D; z++) {
    const zOff = z * H * W;
    for (let y = 0; y < H; y++) {
      const yOff = zOff + y * W;
      for (let x = 0; x < W; x++) {
        const v = niftiData[yOff + x];
        if (v !== 0 && Number.isFinite(v)) {
          if (z < zMin) zMin = z;
          if (z > zMax) zMax = z;
          if (y < yMin) yMin = y;
          if (y > yMax) yMax = y;
          if (x < xMin) xMin = x;
          if (x > xMax) xMax = x;
        }
      }
    }
  }

  if (zMax < zMin) {
    throw new Error('Input cropped volume is completely empty (all zeros).');
  }

  const cD = zMax - zMin + 1;
  const cH = yMax - yMin + 1;
  const cW = xMax - xMin + 1;
  const nCrop = cD * cH * cW;
  const cropped = new Float32Array(nCrop);

  let sum = 0;
  let idx = 0;
  for (let z = zMin; z <= zMax; z++) {
    const zOff = z * H * W;
    for (let y = yMin; y <= yMax; y++) {
      const yOff = zOff + y * W;
      for (let x = xMin; x <= xMax; x++) {
        const v = niftiData[yOff + x];
        const safe = Number.isFinite(v) ? v : 0;
        cropped[idx++] = safe;
        sum += safe;
      }
    }
  }

  const mean = sum / nCrop;
  let varSum = 0;
  for (let i = 0; i < nCrop; i++) {
    const d = cropped[i] - mean;
    varSum += d * d;
  }
  const std = Math.sqrt(varSum / nCrop);
  const invStd = 1 / (std + 1e-8);
  for (let i = 0; i < nCrop; i++) {
    cropped[i] = (cropped[i] - mean) * invStd;
  }

  return {
    cropped,
    cropDims: [cD, cH, cW],
    bbox: [
      [zMin, zMax + 1],
      [yMin, yMax + 1],
      [xMin, xMax + 1],
    ],
    origDims: [D, H, W],
  };
}

export function computeSlidingWindowSteps(imageSize, patchSize, stepSize = 0.5) {
  const steps = [];
  for (let dim = 0; dim < 3; dim++) {
    const targetStep = patchSize[dim] * stepSize;
    const maxStart = Math.max(0, imageSize[dim] - patchSize[dim]);
    if (maxStart === 0) {
      steps.push([0]);
      continue;
    }
    const numSteps = Math.ceil(maxStart / targetStep) + 1;
    const actualStep = numSteps > 1 ? maxStart / (numSteps - 1) : 0;
    const axisSteps = [];
    for (let i = 0; i < numSteps; i++) {
      axisSteps.push(Math.round(i * actualStep));
    }
    steps.push(axisSteps);
  }
  return steps;
}

export function buildGaussianWeights(patchSize = NNUNET_PATCH_SIZE) {
  const [pD, pH, pW] = patchSize;
  // Match nnU-Net v1.6.6 `_get_gaussian`: centered at integer `patch_size // 2`,
  // sigma = len / 8, normalized by max, and only exact zeros replaced by the smallest positive weight.
  const g1d = (len) => {
    const sigma = len / 8;
    const center = Math.floor(len / 2);
    const arr = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const d = (i - center) / sigma;
      arr[i] = Math.exp(-0.5 * d * d);
    }
    return arr;
  };
  const gd = g1d(pD);
  const gh = g1d(pH);
  const gw = g1d(pW);
  const out = new Float32Array(pD * pH * pW);
  let maxVal = 0;
  let idx = 0;
  for (let z = 0; z < pD; z++) {
    const gz = gd[z];
    for (let y = 0; y < pH; y++) {
      const gzy = gz * gh[y];
      for (let x = 0; x < pW; x++) {
        const v = gzy * gw[x];
        out[idx++] = v;
        if (v > maxVal) maxVal = v;
      }
    }
  }
  const invMax = maxVal > 0 ? 1 / maxVal : 1;
  let minPositive = Infinity;
  for (let i = 0; i < out.length; i++) {
    const v = out[i] * invMax;
    out[i] = v;
    if (v > 0 && v < minPositive) minPositive = v;
  }
  const zeroReplacement = Number.isFinite(minPositive) ? minPositive : 1e-6;
  for (let i = 0; i < out.length; i++) {
    if (out[i] === 0) out[i] = zeroReplacement;
  }
  return out;
}

export function padToMinPatch(data, dims, patchSize = NNUNET_PATCH_SIZE) {
  const [D, H, W] = dims;
  const [pD, pH, pW] = patchSize;
  const padD = Math.max(0, pD - D);
  const padH = Math.max(0, pH - H);
  const padW = Math.max(0, pW - W);
  if (padD === 0 && padH === 0 && padW === 0) {
    return {
      padded: data,
      paddedDims: [D, H, W],
      padBefore: [0, 0, 0],
    };
  }
  // Match nnU-Net v1.6.6 `pad_nd_image(mode='constant', constant_values=0)` after z-score normalization.
  const bD = Math.floor(padD / 2);
  const bH = Math.floor(padH / 2);
  const bW = Math.floor(padW / 2);
  const nD = D + padD;
  const nH = H + padH;
  const nW = W + padW;
  const out = new Float32Array(nD * nH * nW);
  for (let z = 0; z < D; z++) {
    const dzOff = (z + bD) * nH * nW;
    const szOff = z * H * W;
    for (let y = 0; y < H; y++) {
      const srcStart = szOff + y * W;
      const dstStart = dzOff + (y + bH) * nW + bW;
      out.set(data.subarray(srcStart, srcStart + W), dstStart);
    }
  }
  return {
    padded: out,
    paddedDims: [nD, nH, nW],
    padBefore: [bD, bH, bW],
  };
}

export async function runNnuNetInference({
  niftiData,
  dimsXyz,
  loadFoldModels,
  ort,
  executionProviders = ['webgpu', 'wasm'],
  stepSize = 0.5,
  signal,
  onProgress,
}) {
  const prep = preprocessNonZeroZScore(niftiData, dimsXyz);
  const { padded, paddedDims, padBefore } = padToMinPatch(prep.cropped, prep.cropDims, NNUNET_PATCH_SIZE);
  const [pD, pH, pW] = NNUNET_PATCH_SIZE;
  const [nD, nH, nW] = paddedDims;
  const steps = computeSlidingWindowSteps(paddedDims, NNUNET_PATCH_SIZE, stepSize);
  const gaussian = buildGaussianWeights(NNUNET_PATCH_SIZE);

  const patchCoords = [];
  for (const z0 of steps[0]) {
    for (const y0 of steps[1]) {
      for (const x0 of steps[2]) {
        patchCoords.push([z0, y0, x0]);
      }
    }
  }

  const nVoxPad = nD * nH * nW;
  const probAcc = new Float32Array(NNUNET_NUM_CLASSES * nVoxPad);
  let foldProb = null;
  const patchBuf = new Float32Array(pD * pH * pW);
  const exps = new Float32Array(NNUNET_NUM_CLASSES);
  const nPatchVox = pD * pH * pW;
  const foldCount = loadFoldModels.length;
  let remainingProviders = [...executionProviders];
  let activeProvider = remainingProviders[0] || 'wasm';

  for (let f = 0; f < foldCount; f++) {
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    const modelBytes = await loadFoldModels[f]();
    let foldDone = false;
    let lastErr = null;

    for (let epIdx = 0; epIdx < remainingProviders.length && !foldDone; epIdx++) {
      const ep = remainingProviders[epIdx];
      let session = null;
      const canFallback = epIdx + 1 < remainingProviders.length;
      let targetProb;
      if (canFallback) {
        if (!foldProb) foldProb = new Float32Array(NNUNET_NUM_CLASSES * nVoxPad);
        else foldProb.fill(0);
        targetProb = foldProb;
      } else {
        foldProb = null;
        targetProb = probAcc;
      }
      try {
        session = await ort.InferenceSession.create(modelBytes, {
          executionProviders: [ep],
        });
        activeProvider = ep;
        const inputName = session.inputNames[0];
        const outputName = session.outputNames[0];

        for (let pi = 0; pi < patchCoords.length; pi++) {
          if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
          const [z0, y0, x0] = patchCoords[pi];

          let dst = 0;
          for (let z = 0; z < pD; z++) {
            const zOff = (z0 + z) * nH * nW;
            for (let y = 0; y < pH; y++) {
              const srcStart = zOff + (y0 + y) * nW + x0;
              patchBuf.set(padded.subarray(srcStart, srcStart + pW), dst);
              dst += pW;
            }
          }

          let inputTensor = null;
          let outputs = null;
          try {
            inputTensor = new ort.Tensor('float32', patchBuf, [1, 1, pD, pH, pW]);
            outputs = await session.run({ [inputName]: inputTensor });
            const logits = outputs[outputName].data;

            for (let z = 0; z < pD; z++) {
              const gzOff = z * pH * pW;
              const ozOff = (z0 + z) * nH * nW;
              for (let y = 0; y < pH; y++) {
                const gyOff = gzOff + y * pW;
                const oyOff = ozOff + (y0 + y) * nW + x0;
                for (let x = 0; x < pW; x++) {
                  const pIdx = gyOff + x;
                  const oIdx = oyOff + x;
                  const w = gaussian[pIdx];

                  let maxL = -Infinity;
                  for (let c = 0; c < NNUNET_NUM_CLASSES; c++) {
                    const lv = logits[c * nPatchVox + pIdx];
                    if (lv > maxL) maxL = lv;
                  }
                  let expSum = 0;
                  for (let c = 0; c < NNUNET_NUM_CLASSES; c++) {
                    const ev = Math.exp(logits[c * nPatchVox + pIdx] - maxL);
                    exps[c] = ev;
                    expSum += ev;
                  }
                  const scale = w / (expSum || 1);
                  for (let c = 0; c < NNUNET_NUM_CLASSES; c++) {
                    targetProb[c * nVoxPad + oIdx] += exps[c] * scale;
                  }
                }
              }
            }
          } finally {
            if (outputs && typeof outputs[outputName]?.dispose === 'function') {
              outputs[outputName].dispose();
            }
            if (typeof inputTensor?.dispose === 'function') {
              inputTensor.dispose();
            }
          }

          onProgress?.({
            foldIndex: f,
            foldCount,
            patchIndex: pi + 1,
            patchCount: patchCoords.length,
          });
        }

        // Fold succeeded — merge scratch buffer if used and lock remaining providers
        if (canFallback) {
          for (let i = 0; i < probAcc.length; i++) {
            probAcc[i] += targetProb[i];
          }
        }
        remainingProviders = remainingProviders.slice(epIdx);
        if (remainingProviders.length <= 1) foldProb = null;
        foldDone = true;
      } catch (e) {
        if (e?.name === 'AbortError' || signal?.aborted) {
          throw e;
        }
        lastErr = e;
      } finally {
        if (session && typeof session.release === 'function') {
          try {
            await session.release();
          } catch {
            // Ignore cleanup failure so fallback providers can still run
          }
        }
      }
    }

    if (!foldDone) {
      throw new Error(`ONNX inference failed for fold ${f}: ${lastErr?.message || lastErr}`);
    }
  }

  const [D, H, W] = prep.origDims;
  const labels = new Uint8Array(D * H * W);
  const [[zMin, zMaxEx], [yMin, yMaxEx], [xMin, xMaxEx]] = prep.bbox;
  const [bD, bH, bW] = padBefore;

  for (let z = zMin; z < zMaxEx; z++) {
    const pz = z - zMin + bD;
    const ozOff = z * H * W;
    const pzOff = pz * nH * nW;
    for (let y = yMin; y < yMaxEx; y++) {
      const py = y - yMin + bH;
      const oyOff = ozOff + y * W;
      const pyOff = pzOff + py * nW;
      for (let x = xMin; x < xMaxEx; x++) {
        const px = x - xMin + bW;
        const pIdx = pyOff + px;
        let bestC = 0;
        let bestP = probAcc[pIdx];
        for (let c = 1; c < NNUNET_NUM_CLASSES; c++) {
          const p = probAcc[c * nVoxPad + pIdx];
          if (p > bestP) {
            bestP = p;
            bestC = c;
          }
        }
        labels[oyOff + x] = bestC;
      }
    }
  }

  return { labels, dimsXyz, provider: activeProvider };
}
