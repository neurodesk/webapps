import { spacingFromAffine, voxelToWorld } from '@neurodesk/dental-core';
import { APP, DENTAL_CLASSES, MODEL, validateDentalSegOptions } from '../config.js';

export const MAX_RESAMPLED_VOXELS = 32_000_000;

function round(v, dp = 2) {
  if (!Number.isFinite(v)) return null;
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

// IEEE-754 float16 <-> float32 LUT for compact 6-class 3D logit accumulation in browser RAM
const f32Buf = new Float32Array(1);
const u32Buf = new Uint32Array(f32Buf.buffer);
const F16_TO_F32 = new Float32Array(65536);
for (let h = 0; h < 65536; h++) {
  const s = (h & 0x8000) >> 15;
  const e = (h & 0x7c00) >> 10;
  const m = h & 0x03ff;
  let val;
  if (e === 0) val = (s ? -1 : 1) * (m / 1024) * 2 ** -14;
  else if (e === 31) val = m ? NaN : (s ? -Infinity : Infinity);
  else val = (s ? -1 : 1) * (1 + m / 1024) * 2 ** (e - 15);
  F16_TO_F32[h] = val;
}

export function f32ToF16(value) {
  f32Buf[0] = value;
  const bits = u32Buf[0];
  const sign = (bits >>> 16) & 0x8000;
  const exp = (bits >>> 23) & 0xff;
  const frac = bits & 0x007fffff;
  if (exp === 0xff) return sign | 0x7c00 | (frac ? ((frac >>> 13) | 1) : 0);
  let hExp = exp - 127 + 15;
  if (hExp >= 31) return sign | 0x7c00;
  if (hExp <= 0) {
    if (hExp < -10) return sign;
    const mant = 0x00800000 | frac;
    const shift = 14 - hExp;
    const half = 1 << (shift - 1);
    const mask = (1 << shift) - 1;
    let q = mant >>> shift;
    const rem = mant & mask;
    if (rem > half || (rem === half && (q & 1))) q += 1;
    return sign | q;
  }
  let q = frac >>> 13;
  const rem = frac & 0x1fff;
  if (rem > 0x1000 || (rem === 0x1000 && (q & 1))) q += 1;
  if (q === 0x0400) {
    q = 0;
    hExp += 1;
    if (hExp >= 31) return sign | 0x7c00;
  }
  return sign | (hExp << 10) | q;
}

export function f16ToF32(bits) {
  return F16_TO_F32[bits];
}

/**
 * Compute closest canonical RAS orientation mapping from flat 16-element row-major affine.
 * Returns { invPerm, flip, identity } where outAxis r (0=R, 1=A, 2=S) reads from input axis invPerm[r].
 */
export function computeCanonicalRasOrientation(affine) {
  const sp = spacingFromAffine(affine).map((s) => (s > 1e-9 ? s : 1));
  const cols = [0, 1, 2].map((c) => [
    affine[c] / sp[c],
    affine[4 + c] / sp[c],
    affine[8 + c] / sp[c],
  ]);

  const usedRows = new Set();
  const invPerm = [0, 1, 2];
  const flip = [false, false, false];
  // Assign columns in descending order of dominant component magnitude
  const colOrder = [0, 1, 2].sort(
    (a, b) => Math.max(...cols[b].map(Math.abs)) - Math.max(...cols[a].map(Math.abs)),
  );
  for (const c of colOrder) {
    let bestRow = -1;
    let bestAbs = -1;
    for (let r = 0; r < 3; r++) {
      if (usedRows.has(r)) continue;
      const a = Math.abs(cols[c][r]);
      if (a > bestAbs) {
        bestAbs = a;
        bestRow = r;
      }
    }
    usedRows.add(bestRow);
    invPerm[bestRow] = c;
    flip[bestRow] = cols[c][bestRow] < 0;
  }
  const identity = invPerm[0] === 0 && invPerm[1] === 1 && invPerm[2] === 2 && !flip[0] && !flip[1] && !flip[2];
  return { invPerm, flip, identity };
}

/**
 * Reorient NIfTI x-fastest buffer [nx, ny, nz] to canonical RAS [nR, nA, nS] (x=R fastest)
 * and return reoriented Float32Array + dims + spacing.
 */
export function reorientToCanonicalRas(vol) {
  const { invPerm, flip, identity } = computeCanonicalRasOrientation(vol.affine);
  const inSp = spacingFromAffine(vol.affine);
  const inDims = vol.dims;
  const rasDims = [inDims[invPerm[0]], inDims[invPerm[1]], inDims[invPerm[2]]];
  const rasSpacing = [inSp[invPerm[0]], inSp[invPerm[1]], inSp[invPerm[2]]];

  if (identity) {
    return {
      data: Float32Array.from(vol.data),
      dims: rasDims,
      spacing: rasSpacing,
      orient: { invPerm, flip, identity },
    };
  }

  const [nx, ny] = inDims;
  const inXy = nx * ny;
  const [nR, nA, nS] = rasDims;
  const out = new Float32Array(nR * nA * nS);
  const idxIn = [0, 0, 0];

  let dst = 0;
  for (let s = 0; s < nS; s++) {
    idxIn[invPerm[2]] = flip[2] ? (nS - 1 - s) : s;
    for (let a = 0; a < nA; a++) {
      idxIn[invPerm[1]] = flip[1] ? (nA - 1 - a) : a;
      for (let r = 0; r < nR; r++) {
        idxIn[invPerm[0]] = flip[0] ? (nR - 1 - r) : r;
        out[dst++] = vol.data[idxIn[0] + idxIn[1] * nx + idxIn[2] * inXy];
      }
    }
  }
  return { data: out, dims: rasDims, spacing: rasSpacing, orient: { invPerm, flip, identity } };
}

/**
 * Restore canonical RAS Uint8Array [nR, nA, nS] back to original NIfTI x-fastest layout [nx, ny, nz].
 */
export function restoreFromCanonicalRas(rasLabels, rasDims, origDims, orient) {
  if (orient.identity) return rasLabels;
  const { invPerm, flip } = orient;
  const [nx, ny, nz] = origDims;
  const inXy = nx * ny;
  const [nR, nA, nS] = rasDims;
  const out = new Uint8Array(nx * ny * nz);
  const idxIn = [0, 0, 0];

  let src = 0;
  for (let s = 0; s < nS; s++) {
    idxIn[invPerm[2]] = flip[2] ? (nS - 1 - s) : s;
    for (let a = 0; a < nA; a++) {
      idxIn[invPerm[1]] = flip[1] ? (nA - 1 - a) : a;
      for (let r = 0; r < nR; r++) {
        idxIn[invPerm[0]] = flip[0] ? (nR - 1 - r) : r;
        out[idxIn[0] + idxIn[1] * nx + idxIn[2] * inXy] = rasLabels[src++];
      }
    }
  }
  return out;
}

/**
 * Convert canonical RAS (x=R fastest: index = r + a*nR + s*nR*nA) into DentalSegmentator
 * nnU-Net transpose_forward [1, 0, 2] C-order [A, S, R] (R fastest: index = r + s*nR + a*nS*nR).
 */
export function rasToModelOrder(rasData, rasDims) {
  const [nR, nA, nS] = rasDims;
  const out = new Float32Array(nA * nS * nR);
  const rasXy = nR * nA;
  const modSr = nS * nR;
  for (let a = 0; a < nA; a++) {
    const modAOff = a * modSr;
    const rasAOff = a * nR;
    for (let s = 0; s < nS; s++) {
      const dstOff = modAOff + s * nR;
      const srcOff = s * rasXy + rasAOff;
      out.set(rasData.subarray(srcOff, srcOff + nR), dstOff);
    }
  }
  return { data: out, shape: [nA, nS, nR] };
}

/**
 * Inverse of rasToModelOrder: C-order [A, S, R] -> canonical RAS [nR, nA, nS] (R fastest).
 */
export function modelOrderToRas(modelLabels, modelShape) {
  const [nA, nS, nR] = modelShape;
  const out = new Uint8Array(nR * nA * nS);
  const rasXy = nR * nA;
  const modSr = nS * nR;
  for (let a = 0; a < nA; a++) {
    const modAOff = a * modSr;
    const rasAOff = a * nR;
    for (let s = 0; s < nS; s++) {
      const srcOff = modAOff + s * nR;
      const dstOff = s * rasXy + rasAOff;
      out.set(modelLabels.subarray(srcOff, srcOff + nR), dstOff);
    }
  }
  return out;
}

/**
 * Trilinear zoom resampling for C-order 3D Float32Array [D, H, W] matching scipy.ndimage.zoom(order=1).
 */
export function resampleTrilinear3d(src, inShape, outShape) {
  const [d0, h0, w0] = inShape;
  const [d1, h1, w1] = outShape;
  if (d0 === d1 && h0 === h1 && w0 === w1) return new Float32Array(src);
  const out = new Float32Array(d1 * h1 * w1);

  const scaleD = d1 > 1 ? (d0 - 1) / (d1 - 1) : 0;
  const scaleH = h1 > 1 ? (h0 - 1) / (h1 - 1) : 0;
  const scaleW = w1 > 1 ? (w0 - 1) / (w1 - 1) : 0;
  const hw0 = h0 * w0;

  const xi0 = new Int32Array(w1);
  const xi1 = new Int32Array(w1);
  const wx1 = new Float32Array(w1);
  for (let x = 0; x < w1; x++) {
    const fx = x * scaleW;
    const i0 = Math.floor(fx);
    xi0[x] = i0;
    xi1[x] = Math.min(w0 - 1, i0 + 1);
    wx1[x] = fx - i0;
  }

  let dst = 0;
  for (let z = 0; z < d1; z++) {
    const fz = z * scaleD;
    const z0 = Math.floor(fz);
    const z1 = Math.min(d0 - 1, z0 + 1);
    const wz1 = fz - z0;
    const wz0 = 1 - wz1;
    const z0Off = z0 * hw0;
    const z1Off = z1 * hw0;

    for (let y = 0; y < h1; y++) {
      const fy = y * scaleH;
      const y0 = Math.floor(fy);
      const y1 = Math.min(h0 - 1, y0 + 1);
      const wy1 = fy - y0;
      const wy0 = 1 - wy1;
      const r00 = z0Off + y0 * w0;
      const r01 = z0Off + y1 * w0;
      const r10 = z1Off + y0 * w0;
      const r11 = z1Off + y1 * w0;

      for (let x = 0; x < w1; x++) {
        const x0 = xi0[x];
        const x1 = xi1[x];
        const f1 = wx1[x];
        const f0 = 1 - f1;
        const c00 = src[r00 + x0] * f0 + src[r00 + x1] * f1;
        const c01 = src[r01 + x0] * f0 + src[r01 + x1] * f1;
        const c10 = src[r10 + x0] * f0 + src[r10 + x1] * f1;
        const c11 = src[r11 + x0] * f0 + src[r11 + x1] * f1;
        const c0 = c00 * wy0 + c01 * wy1;
        const c1 = c10 * wy0 + c11 * wy1;
        out[dst++] = c0 * wz0 + c1 * wz1;
      }
    }
  }
  return out;
}

/**
 * Nearest-neighbor resampling for C-order 3D Uint8Array labels [D, H, W].
 */
export function resampleNearestLabels3d(src, inShape, outShape) {
  const [d0, h0, w0] = inShape;
  const [d1, h1, w1] = outShape;
  if (d0 === d1 && h0 === h1 && w0 === w1) return new Uint8Array(src);
  const out = new Uint8Array(d1 * h1 * w1);

  const scaleD = d1 > 1 ? (d0 - 1) / (d1 - 1) : 0;
  const scaleH = h1 > 1 ? (h0 - 1) / (h1 - 1) : 0;
  const scaleW = w1 > 1 ? (w0 - 1) / (w1 - 1) : 0;
  const hw0 = h0 * w0;
  const xMap = new Int32Array(w1);
  for (let x = 0; x < w1; x++) xMap[x] = Math.min(w0 - 1, Math.round(x * scaleW));

  let dst = 0;
  for (let z = 0; z < d1; z++) {
    const z0 = Math.min(d0 - 1, Math.round(z * scaleD)) * hw0;
    for (let y = 0; y < h1; y++) {
      const row = z0 + Math.min(h0 - 1, Math.round(y * scaleH)) * w0;
      for (let x = 0; x < w1; x++) {
        out[dst++] = src[row + xMap[x]];
      }
    }
  }
  return out;
}

export function normalizeCtVolumeInPlace(data, ctIntensity = MODEL.ctIntensity) {
  const lo = ctIntensity.percentile_00_5;
  const hi = ctIntensity.percentile_99_5;
  const mean = ctIntensity.mean;
  const invStd = 1.0 / Math.max(1e-8, ctIntensity.std);
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    const clipped = v < lo ? lo : v > hi ? hi : v;
    data[i] = (clipped - mean) * invStd;
  }
  return data;
}

export function computeSlidingSteps(volLen, patchLen, stepSize) {
  if (volLen <= patchLen) return [0];
  const targetStep = Math.max(1, Math.round(patchLen * stepSize));
  const numSteps = Math.ceil((volLen - patchLen) / targetStep) + 1;
  const actualStep = (volLen - patchLen) / (numSteps - 1);
  const starts = [];
  for (let i = 0; i < numSteps; i++) {
    starts.push(Math.min(volLen - patchLen, Math.round(i * actualStep)));
  }
  return starts;
}

export function buildGaussianImportance3d(patchShape) {
  const [pd, ph, pw] = patchShape;
  const cd = (pd - 1) * 0.5;
  const ch = (ph - 1) * 0.5;
  const cw = (pw - 1) * 0.5;
  const sd = pd / 8;
  const sh = ph / 8;
  const sw = pw / 8;

  const gd = new Float32Array(pd);
  const gh = new Float32Array(ph);
  const gw = new Float32Array(pw);
  for (let i = 0; i < pd; i++) gd[i] = Math.exp(-0.5 * ((i - cd) / sd) ** 2);
  for (let i = 0; i < ph; i++) gh[i] = Math.exp(-0.5 * ((i - ch) / sh) ** 2);
  for (let i = 0; i < pw; i++) gw[i] = Math.exp(-0.5 * ((i - cw) / sw) ** 2);

  const kernel = new Float32Array(pd * ph * pw);
  let idx = 0;
  for (let z = 0; z < pd; z++) {
    const vz = gd[z];
    for (let y = 0; y < ph; y++) {
      const vzy = vz * gh[y];
      for (let x = 0; x < pw; x++) {
        kernel[idx++] = Math.max(1e-4, vzy * gw[x]);
      }
    }
  }
  return kernel;
}

/**
 * Full nnU-Net v2 DentalSegmentator 3D pipeline (pure JS, patchRunner injected).
 */
export async function runDentalSegmentatorPipeline(vol, patchRunner, options = {}) {
  const opts = validateDentalSegOptions(options);
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const patchShape = options.patchShape || MODEL.patch;
  const targetSpacing = options.targetSpacing || MODEL.spacing;
  const numClasses = options.numClasses || MODEL.numClasses;
  const ctIntensity = options.ctIntensity || MODEL.ctIntensity;

  if (onProgress) onProgress(5, 'Reorienting CBCT volume to canonical RAS...');
  const ras = reorientToCanonicalRas(vol);
  const mod = rasToModelOrder(ras.data, ras.dims);
  // Model axis order is [A, S, R], matching ras.spacing [sR, sA, sS] -> [sA, sS, sR]
  const modSpacing = [ras.spacing[1], ras.spacing[2], ras.spacing[0]];

  const resShape = [
    Math.max(1, Math.round((mod.shape[0] * modSpacing[0]) / targetSpacing[0])),
    Math.max(1, Math.round((mod.shape[1] * modSpacing[1]) / targetSpacing[1])),
    Math.max(1, Math.round((mod.shape[2] * modSpacing[2]) / targetSpacing[2])),
  ];
  const resVoxels = resShape[0] * resShape[1] * resShape[2];
  if (resVoxels > MAX_RESAMPLED_VOXELS) {
    throw new Error(
      `Resampled volume (${resShape.join('×')} = ${(resVoxels / 1e6).toFixed(1)}M voxels) exceeds browser memory cap (${MAX_RESAMPLED_VOXELS / 1e6}M). Crop FOV around jaws first.`,
    );
  }

  if (onProgress) onProgress(12, `Resampling to model spacing (${resShape.join('×')} vox)...`);
  const resampled = resampleTrilinear3d(mod.data, mod.shape, resShape);
  normalizeCtVolumeInPlace(resampled, ctIntensity);

  // Symmetric pad if any axis is smaller than patch size
  const [pd, ph, pw] = patchShape;
  const padShape = [Math.max(resShape[0], pd), Math.max(resShape[1], ph), Math.max(resShape[2], pw)];
  const padOff = [
    Math.floor((padShape[0] - resShape[0]) / 2),
    Math.floor((padShape[1] - resShape[1]) / 2),
    Math.floor((padShape[2] - resShape[2]) / 2),
  ];
  const bgNorm = (ctIntensity.percentile_00_5 - ctIntensity.mean) / Math.max(1e-8, ctIntensity.std);
  let workVol = resampled;
  if (padShape[0] !== resShape[0] || padShape[1] !== resShape[1] || padShape[2] !== resShape[2]) {
    workVol = new Float32Array(padShape[0] * padShape[1] * padShape[2]).fill(bgNorm);
    const rHW = resShape[1] * resShape[2];
    const pHW = padShape[1] * padShape[2];
    for (let z = 0; z < resShape[0]; z++) {
      for (let y = 0; y < resShape[1]; y++) {
        const srcOff = z * rHW + y * resShape[2];
        const dstOff = (z + padOff[0]) * pHW + (y + padOff[1]) * padShape[2] + padOff[2];
        workVol.set(resampled.subarray(srcOff, srcOff + resShape[2]), dstOff);
      }
    }
  }

  const startsD = computeSlidingSteps(padShape[0], pd, opts.stepSize);
  const startsH = computeSlidingSteps(padShape[1], ph, opts.stepSize);
  const startsW = computeSlidingSteps(padShape[2], pw, opts.stepSize);
  const totalPatches = startsD.length * startsH.length * startsW.length;

  const gaussian = buildGaussianImportance3d(patchShape);
  const padVoxels = padShape[0] * padShape[1] * padShape[2];
  const accumF16 = new Uint16Array(numClasses * padVoxels);
  const weightMap = new Float32Array(padVoxels);
  const patchBuf = new Float32Array(pd * ph * pw);
  const pHW = padShape[1] * padShape[2];
  const patchPlane = ph * pw;
  const patchVox = pd * ph * pw;

  let patchIdx = 0;
  for (const sz of startsD) {
    for (const sy of startsH) {
      for (const sx of startsW) {
        patchIdx += 1;
        const pct = 18 + Math.round((72 * (patchIdx - 1)) / totalPatches);
        if (onProgress) onProgress(pct, `Running DentalSegmentator patch ${patchIdx} / ${totalPatches}...`);

        // Extract patch [pd, ph, pw]
        for (let z = 0; z < pd; z++) {
          const srcZ = (sz + z) * pHW;
          const dstZ = z * patchPlane;
          for (let y = 0; y < ph; y++) {
            const srcOff = srcZ + (sy + y) * padShape[2] + sx;
            patchBuf.set(workVol.subarray(srcOff, srcOff + pw), dstZ + y * pw);
          }
        }

        const logits = await patchRunner(patchBuf, patchShape);
        if (!logits || logits.length < numClasses * patchVox) {
          throw new Error(`Patch runner returned invalid logits length (${logits?.length ?? 0}).`);
        }

        // Accumulate Gaussian-weighted logits into compact float16 buffers
        for (let z = 0; z < pd; z++) {
          const dstZ = (sz + z) * pHW;
          const pZ = z * patchPlane;
          for (let y = 0; y < ph; y++) {
            const dstRow = dstZ + (sy + y) * padShape[2] + sx;
            const pRow = pZ + y * pw;
            for (let x = 0; x < pw; x++) {
              const pOff = pRow + x;
              const dOff = dstRow + x;
              const gw = gaussian[pOff];
              weightMap[dOff] += gw;
              for (let c = 0; c < numClasses; c++) {
                const aIdx = c * padVoxels + dOff;
                const prev = f16ToF32(accumF16[aIdx]);
                accumF16[aIdx] = f32ToF16(prev + logits[c * patchVox + pOff] * gw);
              }
            }
          }
        }
      }
    }
  }

  if (onProgress) onProgress(92, 'Reconstructing 5-class label volume in original CBCT grid...');
  // Argmax over unpadded region directly (weightMap cancels across classes for each voxel!)
  const resLabels = new Uint8Array(resVoxels);
  const rHW = resShape[1] * resShape[2];
  for (let z = 0; z < resShape[0]; z++) {
    for (let y = 0; y < resShape[1]; y++) {
      const pRow = (z + padOff[0]) * pHW + (y + padOff[1]) * padShape[2] + padOff[2];
      const rRow = z * rHW + y * resShape[2];
      for (let x = 0; x < resShape[2]; x++) {
        const dOff = pRow + x;
        let bestCls = 0;
        let bestVal = -Infinity;
        for (let c = 0; c < numClasses; c++) {
          const v = f16ToF32(accumF16[c * padVoxels + dOff]);
          if (v > bestVal) {
            bestVal = v;
            bestCls = c;
          }
        }
        resLabels[rRow + x] = bestCls;
      }
    }
  }

  const modLabels = resampleNearestLabels3d(resLabels, resShape, mod.shape);
  const rasLabels = modelOrderToRas(modLabels, mod.shape);
  const origLabels = restoreFromCanonicalRas(rasLabels, ras.dims, vol.dims, ras.orient);

  const summary = summarizeDentalSegmentation(origLabels, vol);
  if (onProgress) onProgress(100, 'DentalSegmentator 3D segmentation complete.');

  return {
    app: APP,
    model: {
      id: MODEL.id,
      filename: MODEL.filename,
      sha256: MODEL.sha256,
      license: MODEL.license,
      patch: [...patchShape],
      spacing: [...targetSpacing],
    },
    options: opts,
    patchCount: totalPatches,
    resampledShape: resShape,
    labels: origLabels,
    ...summary,
  };
}

export function summarizeDentalSegmentation(labels, vol) {
  const [nx, ny, nz] = vol.dims;
  const xy = nx * ny;
  const stats = DENTAL_CLASSES.map((cls) => ({
    id: cls.id,
    key: cls.key,
    name: cls.name,
    hex: cls.hex,
    voxelCount: 0,
    sx: 0,
    sy: 0,
    sz: 0,
    minX: Infinity,
    maxX: -Infinity,
    minY: Infinity,
    maxY: -Infinity,
    minZ: Infinity,
    maxZ: -Infinity,
  }));

  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      const row = k * xy + j * nx;
      for (let i = 0; i < nx; i++) {
        const lbl = labels[row + i];
        if (lbl < 1 || lbl > stats.length) continue;
        const st = stats[lbl - 1];
        const w = voxelToWorld(vol.affine, i, j, k);
        st.voxelCount += 1;
        st.sx += w[0];
        st.sy += w[1];
        st.sz += w[2];
        if (w[0] < st.minX) st.minX = w[0];
        if (w[0] > st.maxX) st.maxX = w[0];
        if (w[1] < st.minY) st.minY = w[1];
        if (w[1] > st.maxY) st.maxY = w[1];
        if (w[2] < st.minZ) st.minZ = w[2];
        if (w[2] > st.maxZ) st.maxZ = w[2];
      }
    }
  }

  const warnings = [];
  const structures = stats.map((st) => {
    const volMm3 = st.voxelCount * vol.voxelVolumeMm3;
    const present = st.voxelCount > 0;
    return {
      id: st.id,
      key: st.key,
      name: st.name,
      hex: st.hex,
      present,
      voxelCount: st.voxelCount,
      volumeMm3: round(volMm3, 1),
      volumeCm3: round(volMm3 / 1000, 2),
      centroidRasMm: present
        ? [round(st.sx / st.voxelCount, 1), round(st.sy / st.voxelCount, 1), round(st.sz / st.voxelCount, 1)]
        : null,
      extentsMm: present
        ? [round(st.maxX - st.minX, 1), round(st.maxY - st.minY, 1), round(st.maxZ - st.minZ, 1)]
        : null,
    };
  });

  const detectedClasses = structures.filter((s) => s.present).length;
  if (detectedClasses === 0) {
    warnings.push('No dento-maxillo-facial structures were detected. Confirm the input is a CT/CBCT calibrated near Hounsfield Units (HU).');
  }
  const upperTeeth = structures.find((s) => s.id === 3);
  const lowerTeeth = structures.find((s) => s.id === 4);
  if (upperTeeth?.present && lowerTeeth?.present && upperTeeth.centroidRasMm[2] < lowerTeeth.centroidRasMm[2]) {
    warnings.push('Upper Teeth centroid lies inferior to Lower Teeth in RAS Z — verify the input NIfTI affine orientation.');
  }

  return {
    detectedClasses,
    structures,
    warnings,
  };
}

export function buildBinaryMaskForStlClass(labels, stlClass) {
  if (!labels || stlClass === 'none') return null;
  const wanted = new Set();
  if (stlClass === 'teeth') {
    wanted.add(3);
    wanted.add(4);
  } else {
    const found = DENTAL_CLASSES.find((c) => c.key === stlClass);
    if (found) wanted.add(found.id);
  }
  if (!wanted.size) return null;
  const mask = new Uint8Array(labels.length);
  let count = 0;
  for (let i = 0; i < labels.length; i++) {
    if (wanted.has(labels[i])) {
      mask[i] = 1;
      count += 1;
    }
  }
  return count > 0 ? mask : null;
}

export function buildDentalSegReportJson(result, provenance = {}) {
  const { labels: _l, ...serializable } = result;
  return JSON.stringify(
    {
      ...serializable,
      generatedAt: new Date().toISOString(),
      researchOnly: true,
      disclaimer: 'Research and educational 3D dental CT/CBCT segmentation only — not a cleared clinical diagnostic device.',
      provenance,
    },
    null,
    2,
  );
}

export function buildDentalSegCsv(result) {
  const rows = [
    ['# Research & educational use only — not a medical device.'],
    ['class_id', 'key', 'structure', 'voxel_count', 'volume_mm3', 'volume_cm3', 'centroid_r_mm', 'centroid_a_mm', 'centroid_s_mm'],
  ];
  for (const s of result.structures) {
    rows.push([
      s.id,
      s.key,
      `"${s.name}"`,
      s.voxelCount,
      s.volumeMm3,
      s.volumeCm3,
      s.centroidRasMm ? s.centroidRasMm[0] : '',
      s.centroidRasMm ? s.centroidRasMm[1] : '',
      s.centroidRasMm ? s.centroidRasMm[2] : '',
    ]);
  }
  return `${rows.map((r) => r.join(',')).join('\n')}\n`;
}
