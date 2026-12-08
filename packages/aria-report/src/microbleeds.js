// SHIVA-CMB v5 preprocessing, inference orchestration (injected runner), 26-CC
// microhemorrhage extraction, >10 mm macrohemorrhage flagging, and longitudinal
// baseline-to-follow-up microbleed correspondence matching.
//
// Upstream preprocessing contract (pboutinaud/SHiVAi src/shivai/utils/preprocessing.py):
//   1. Reorient to canonical RAS and resample to 1 x 1 x 1 mm isotropic.
//   2. Crop a 160 x 214 x 176 box centered on the brain-mask center of mass
//      (with top-of-brain Z safety margin = 5 voxels).
//   3. Clamp negative values to 0, divide by 99th percentile inside brain mask,
//      clamp to 1.3, then divide by 1.3 into [0, 1].
//   4. Tensor layout: [1, 160, 214, 176, 1] float32 (C-order x, y, z).
//   5. Reverse-crop to 1 mm RAS, resample back to native grid, average folds.

import {
  applyAffinePoint,
  labelComponents26,
  resampleFromTo,
  resampleToOutput,
} from '@neurodesk/tumour-report/preprocess';
import { measureVoxelGroup } from './longitudinal.js';
import { quantileSorted } from './normalise.js';

export const SHIVA_CMB_DIMS = Object.freeze([160, 214, 176]);
export const SHIVA_CMB_SAFETY_MARGIN = 5;
export const DEFAULT_CMB_OPTIONS = Object.freeze({
  threshold: 0.5,
  minVoxels: 3,
  macrohemorrhageMm: 10.0,
  matchRadiusMm: 5.0,
  ambiguousRadiusMm: 8.0,
});

/**
 * Prepare a native 3D susceptibility volume (T2*-GRE or SWI magnitude) and optional
 * brain mask into the exact SHIVA-CMB v5 [1, 160, 214, 176, 1] float32 tensor.
 */
export function preprocessShivaCmb(volume, brainMask = null) {
  const ras1mm = resampleToOutput(volume, [1, 1, 1], 1);
  const [rx, ry, rz] = ras1mm.dims;
  const rSlice = rx * ry;

  let mask1mm = null;
  if (brainMask) {
    const maskVol = { data: Float32Array.from(brainMask, (v) => (v ? 1 : 0)), dims: volume.dims, affine: volume.affine };
    const resampledMask = resampleFromTo(maskVol, ras1mm.dims, ras1mm.affine, 0);
    mask1mm = new Uint8Array(resampledMask.data.length);
    for (let i = 0; i < mask1mm.length; i++) mask1mm[i] = resampledMask.data[i] >= 0.5 ? 1 : 0;
  }

  // Center of mass of brain mask (or image center if no mask)
  let cdg = [Math.ceil(rx / 2), Math.ceil(ry / 2), Math.ceil(rz / 2)];
  let topMaskZ = -1;
  if (mask1mm) {
    let sx = 0;
    let sy = 0;
    let sz = 0;
    let count = 0;
    for (let z = 0; z < rz; z++) {
      const zOff = z * rSlice;
      for (let y = 0; y < ry; y++) {
        const yOff = zOff + y * rx;
        for (let x = 0; x < rx; x++) {
          if (mask1mm[yOff + x]) {
            sx += x;
            sy += y;
            sz += z;
            count++;
            if (z > topMaskZ) topMaskZ = z;
          }
        }
      }
    }
    if (count > 0) {
      cdg = [Math.ceil(sx / count), Math.ceil(sy / count), Math.ceil(sz / count)];
    }
  }

  const [dx, dy, dz] = SHIVA_CMB_DIMS;
  const half = [dx >> 1, dy >> 1, dz >> 1];
  const bbox1 = [cdg[0] - half[0], cdg[1] - half[1], cdg[2] - half[2]];
  const bbox2 = [cdg[0] + half[0], cdg[1] + half[1], cdg[2] + half[2]];

  const b2zClamped = Math.min(rz, bbox2[2]);
  if (topMaskZ >= 0 && b2zClamped <= topMaskZ) {
    const delta = topMaskZ - b2zClamped + SHIVA_CMB_SAFETY_MARGIN;
    bbox1[2] += delta;
    bbox2[2] += delta;
    cdg[2] += delta;
  }

  // Copy cropped volume into C-order [x, y, z] tensor (matching nibabel + Keras NHWC [1, X, Y, Z, 1])
  const tensor = new Float32Array(dx * dy * dz);
  const cropMask = mask1mm ? new Uint8Array(dx * dy * dz) : null;
  const valsForP99 = [];

  const xStart = Math.max(0, bbox1[0]);
  const xEnd = Math.min(rx, bbox2[0]);
  const yStart = Math.max(0, bbox1[1]);
  const yEnd = Math.min(ry, bbox2[1]);
  const zStart = Math.max(0, bbox1[2]);
  const zEnd = Math.min(rz, bbox2[2]);

  for (let x = xStart; x < xEnd; x++) {
    const ox = x - bbox1[0];
    for (let y = yStart; y < yEnd; y++) {
      const oy = y - bbox1[1];
      for (let z = zStart; z < zEnd; z++) {
        const oz = z - bbox1[2];
        const srcIdx = x + rx * (y + ry * z);
        const dstIdx = (ox * dy + oy) * dz + oz;
        let v = ras1mm.data[srcIdx];
        if (!Number.isFinite(v) || v < 0) v = 0;
        tensor[dstIdx] = v;
        if (cropMask) {
          const inMask = mask1mm[srcIdx];
          cropMask[dstIdx] = inMask;
          if (inMask) valsForP99.push(v);
        } else if (v > 0) {
          valsForP99.push(v);
        }
      }
    }
  }

  valsForP99.sort((a, b) => a - b);
  const p99 = quantileSorted(valsForP99, 0.99);
  if (p99 > 0) {
    const invP99 = 1 / p99;
    const inv13 = 1 / 1.3;
    for (let i = 0; i < tensor.length; i++) {
      let scaled = tensor[i] * invP99;
      if (scaled > 1.3) scaled = 1.3;
      tensor[i] = scaled * inv13;
    }
  }

  return {
    tensor,
    shape: [1, dx, dy, dz, 1],
    ras1mm,
    bbox1,
    bbox2,
    p99,
  };
}

/**
 * Reverse-crop a SHIVA-CMB [160, 214, 176] C-order probability map back to the
 * 1 mm RAS grid, then resample linearly back onto the original native voxel grid.
 */
export function postprocessShivaCmb(probCOrder, prep, nativeVolume) {
  const [dx, dy, dz] = SHIVA_CMB_DIMS;
  const { ras1mm, bbox1, bbox2 } = prep;
  const [rx, ry, rz] = ras1mm.dims;
  const prob1mm = new Float32Array(rx * ry * rz);

  const xStart = Math.max(0, bbox1[0]);
  const xEnd = Math.min(rx, bbox2[0]);
  const yStart = Math.max(0, bbox1[1]);
  const yEnd = Math.min(ry, bbox2[1]);
  const zStart = Math.max(0, bbox1[2]);
  const zEnd = Math.min(rz, bbox2[2]);

  for (let x = xStart; x < xEnd; x++) {
    const ox = x - bbox1[0];
    for (let y = yStart; y < yEnd; y++) {
      const oy = y - bbox1[1];
      for (let z = zStart; z < zEnd; z++) {
        const oz = z - bbox1[2];
        const dstIdx = x + rx * (y + ry * z);
        const srcIdx = (ox * dy + oy) * dz + oz;
        prob1mm[dstIdx] = probCOrder[srcIdx];
      }
    }
  }

  const nativeProb = resampleFromTo(
    { data: prob1mm, dims: ras1mm.dims, affine: ras1mm.affine },
    nativeVolume.dims,
    nativeVolume.affine,
    1,
  );
  return nativeProb.data;
}

/**
 * Run SHIVA-CMB fold inference via caller-injected `runFold(foldIndex, tensor, shape)`
 * so the package remains pure and testable offline without ONNX Runtime.
 */
export async function segmentMicrobleeds({
  volume,
  brainMask = null,
  foldCount = 1,
  runFold,
  onProgress = () => {},
}) {
  if (typeof runFold !== 'function') throw new Error('segmentMicrobleeds requires a runFold callback.');
  const prep = preprocessShivaCmb(volume, brainMask);
  const acc = new Float32Array(prep.tensor.length);
  for (let f = 0; f < foldCount; f++) {
    onProgress(f, foldCount);
    const foldOut = await runFold(f, prep.tensor, prep.shape);
    for (let i = 0; i < acc.length; i++) acc[i] += foldOut[i];
  }
  const inv = 1 / Math.max(1, foldCount);
  for (let i = 0; i < acc.length; i++) acc[i] *= inv;
  const probMap = postprocessShivaCmb(acc, prep, volume);
  return { probMap, prep };
}

/**
 * Extract 26-connected microhemorrhage candidates from a native probability map (or binary mask).
 */
export function extractMicrobleedFindings({
  probMap,
  dims,
  affine,
  brainMask = null,
  options = {},
  visit = 'followup',
  source = 'shiva-cmb-v5',
}) {
  const cfg = { ...DEFAULT_CMB_OPTIONS, ...options };
  const n = probMap.length;
  const binary = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (brainMask && !brainMask[i]) continue;
    if (probMap[i] >= cfg.threshold) binary[i] = 1;
  }

  const { labels, count } = labelComponents26(binary, dims);
  const [nx, ny] = dims;
  const slice = nx * ny;
  const compVoxels = Array.from({ length: count + 1 }, () => []);
  for (let idx = 0; idx < n; idx++) {
    const lbl = labels[idx];
    if (lbl === 0) continue;
    const z = Math.floor(idx / slice);
    const rem = idx - z * slice;
    const y = Math.floor(rem / nx);
    const x = rem - y * nx;
    compVoxels[lbl].push([x, y, z]);
  }

  const items = [];
  for (let lbl = 1; lbl <= count; lbl++) {
    const voxels = compVoxels[lbl];
    if (voxels.length < cfg.minVoxels) continue;
    let peakProb = 0;
    let sumProb = 0;
    for (let i = 0; i < voxels.length; i++) {
      const [x, y, z] = voxels[i];
      const p = probMap[x + nx * (y + ny * z)];
      if (p > peakProb) peakProb = p;
      sumProb += p;
    }
    const metrics = measureVoxelGroup(voxels, binary, dims, affine);
    items.push({
      voxels,
      metrics,
      peakProb: Number(peakProb.toFixed(4)),
      meanProb: Number((sumProb / voxels.length).toFixed(4)),
    });
  }
  items.sort((a, b) => b.peakProb - a.peakProb || b.metrics.volumeMl - a.metrics.volumeMl);

  const useInt16 = items.length > 255;
  const maxLabel = useInt16 ? 32767 : 255;
  const labelMask = useInt16 ? new Int16Array(n) : new Uint8Array(n);
  const prefix = visit === 'baseline' ? 'B-H' : 'H';
  const findings = items.map((item, idx) => {
    const id = idx + 1;
    for (const [x, y, z] of item.voxels) {
      labelMask[x + nx * (y + ny * z)] = Math.min(maxLabel, id);
    }
    const possibleMacrohemorrhage = item.metrics.maxDiameter3dMm > cfg.macrohemorrhageMm;
    return {
      id: `${prefix}${id}`,
      numericId: id,
      type: 'aria-h-microhemorrhage',
      visit,
      source,
      reviewStatus: 'accepted',
      longitudinalStatus: visit === 'baseline' ? 'baseline' : 'undetermined',
      matchedBaselineId: null,
      matchDistanceMm: null,
      possibleMacrohemorrhage,
      voxels: item.metrics.voxels,
      volumeMl: item.metrics.volumeMl,
      maxDiameter3dMm: item.metrics.maxDiameter3dMm,
      axialLongMm: item.metrics.axialLongMm,
      centroidIjk: item.metrics.centroidIjk,
      centroidMm: item.metrics.centroidMm,
      peakProbability: item.peakProb,
      meanProbability: item.meanProb,
      location: null,
    };
  });

  return { findings, labelMask };
}

/**
 * Match follow-up microhemorrhage candidates against baseline candidates in follow-up
 * physical RAS coordinates using greedy nearest-neighbor one-to-one matching.
 *
 * `baselineToFollowupMatrix` (4x4 RAS matrix) maps baseline world mm -> follow-up world mm.
 * (Note: Greedy's matrix from fixed=followup, moving=baseline maps followup -> baseline,
 * so pass its inverse here!)
 */
export function matchLongitudinalMicrobleeds({
  followupFindings,
  baselineFindings,
  baselineToFollowupMatrix = null,
  matchRadiusMm = DEFAULT_CMB_OPTIONS.matchRadiusMm,
  ambiguousRadiusMm = DEFAULT_CMB_OPTIONS.ambiguousRadiusMm,
}) {
  // Exclude baseline macrohemorrhages (>10 mm) and rejected findings from matching
  // against follow-up microhemorrhages so a macrohemorrhage cannot mask a new microbleed.
  const eligibleBaseline = baselineFindings.filter(
    (bf) => bf && bf.reviewStatus !== 'rejected' && !bf.possibleMacrohemorrhage,
  );
  const transformedBaseline = eligibleBaseline.map((bf) => {
    const pt = baselineToFollowupMatrix
      ? applyAffinePoint(baselineToFollowupMatrix, bf.centroidMm[0], bf.centroidMm[1], bf.centroidMm[2])
      : bf.centroidMm;
    return { finding: bf, mappedMm: pt };
  });

  // Compute all pairwise distances within ambiguousRadiusMm and greedily assign closest 1-to-1 pairs
  const pairs = [];
  for (let fi = 0; fi < followupFindings.length; fi++) {
    if (followupFindings[fi]?.possibleMacrohemorrhage) continue;
    const fPt = followupFindings[fi].centroidMm;
    for (let bi = 0; bi < transformedBaseline.length; bi++) {
      const bPt = transformedBaseline[bi].mappedMm;
      const dist = Math.hypot(fPt[0] - bPt[0], fPt[1] - bPt[1], fPt[2] - bPt[2]);
      if (dist <= ambiguousRadiusMm) {
        pairs.push({ fi, bi, dist });
      }
    }
  }
  pairs.sort((a, b) => a.dist - b.dist);

  const matchedFu = new Map();
  const usedBl = new Set();
  for (const p of pairs) {
    if (p.dist > matchRadiusMm) continue;
    if (matchedFu.has(p.fi) || usedBl.has(p.bi)) continue;
    matchedFu.set(p.fi, { bi: p.bi, dist: p.dist, status: 'persistent' });
    usedBl.add(p.bi);
  }
  // Check remaining follow-up findings for ambiguous matches:
  // both borderline distances (matchRadiusMm < d <= ambiguousRadiusMm) AND contested
  // detections within matchRadiusMm of an already-matched baseline focus (possible split detection).
  for (const p of pairs) {
    if (matchedFu.has(p.fi)) continue;
    if (p.dist <= ambiguousRadiusMm) {
      matchedFu.set(p.fi, { bi: p.bi, dist: p.dist, status: 'ambiguous' });
    }
  }

  return followupFindings.map((ff, fi) => {
    if (ff?.possibleMacrohemorrhage) {
      return {
        ...ff,
        longitudinalStatus: 'undetermined',
        matchedBaselineId: null,
        matchDistanceMm: null,
      };
    }
    const match = matchedFu.get(fi);
    if (!match) {
      return {
        ...ff,
        longitudinalStatus: 'incident',
        matchedBaselineId: null,
        matchDistanceMm: null,
      };
    }
    return {
      ...ff,
      longitudinalStatus: match.status,
      matchedBaselineId: eligibleBaseline[match.bi].id,
      matchDistanceMm: Number(match.dist.toFixed(2)),
    };
  });
}
