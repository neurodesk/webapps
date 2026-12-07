// Transparent cortical-shell hypointensity candidate detector for ARIA-H superficial
// siderosis (cSS) on T2*-GRE / SWI magnitude MRI.
//
// IMPORTANT: No pretrained open-source deep learning model exists for superficial siderosis.
// Candidates generated here are strictly tagged `reviewStatus: 'candidate'` and NEVER enter
// the ARIA-H superficial siderosis grade unless explicitly confirmed by a radiologist/reviewer.
// In longitudinal mode, subtracting the registered baseline scan removes persistent cortical veins.

import {
  applyAffinePoint,
  labelComponents26,
  voxelSpacingMm,
} from '@neurodesk/tumour-report/preprocess';
import { measureVoxelGroup } from './longitudinal.js';
import {
  dilateMask3d,
  gaussianSmooth3d,
  interiorDistanceTransformMm,
  matchIntensityLandmarks,
  robustMaskStats,
} from './normalise.js';

export const DEFAULT_CSS_OPTIONS = Object.freeze({
  shellMinMm: 0.5,
  shellMaxMm: 4.5,
  relativeDropThreshold: 0.35,
  longitudinalDropZ: 2.2,
  minLengthMm: 6.0,
  minVoxels: 8,
  minElongationRatio: 1.6,
});

/**
 * Compute principal axis elongation ratio (sqrt(lambda1 / lambda2)) of a 3D point cloud
 * via power-iteration / Jacobi 3x3 symmetric eigendecomposition.
 */
function elongationRatio3d(pointsMm) {
  const n = pointsMm.length;
  if (n < 3) return 1;
  let mx = 0;
  let my = 0;
  let mz = 0;
  for (let i = 0; i < n; i++) {
    mx += pointsMm[i][0];
    my += pointsMm[i][1];
    mz += pointsMm[i][2];
  }
  mx /= n;
  my /= n;
  mz /= n;
  let cxx = 0;
  let cxy = 0;
  let cxz = 0;
  let cyy = 0;
  let cyz = 0;
  let czz = 0;
  for (let i = 0; i < n; i++) {
    const dx = pointsMm[i][0] - mx;
    const dy = pointsMm[i][1] - my;
    const dz = pointsMm[i][2] - mz;
    cxx += dx * dx;
    cxy += dx * dy;
    cxz += dx * dz;
    cyy += dy * dy;
    cyz += dy * dz;
    czz += dz * dz;
  }
  const A = [
    [cxx / n, cxy / n, cxz / n],
    [cxy / n, cyy / n, cyz / n],
    [cxz / n, cyz / n, czz / n],
  ];
  // Cyclic Jacobi on 3x3 symmetric covariance matrix
  for (let sweep = 0; sweep < 16; sweep++) {
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      const apq = A[p][q];
      if (Math.abs(apq) < 1e-12) continue;
      const tau = (A[q][q] - A[p][p]) / (2 * apq);
      const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
      const c = 1 / Math.sqrt(1 + t * t);
      const s = t * c;
      const app = A[p][p];
      const aqq = A[q][q];
      A[p][p] = app - t * apq;
      A[q][q] = aqq + t * apq;
      A[p][q] = 0;
      A[q][p] = 0;
      const r = 3 - p - q;
      const apr = A[p][r];
      const aqr = A[q][r];
      A[p][r] = c * apr - s * aqr;
      A[r][p] = A[p][r];
      A[q][r] = s * apr + c * aqr;
      A[r][q] = A[q][r];
    }
  }
  const eigs = [Math.max(0, A[0][0]), Math.max(0, A[1][1]), Math.max(0, A[2][2])].sort((a, b) => b - a);
  if (eigs[1] < 1e-6) return eigs[0] > 0 ? 5.0 : 1.0;
  return Math.sqrt(eigs[0] / eigs[1]);
}

/**
 * Detect curvilinear cortical-surface hypointensity candidates on follow-up T2*-GRE/SWI.
 *
 * When `registeredBaselineData` is provided (longitudinal mode), only voxels that became
 * newly hypointense relative to the matched baseline are retained, eliminating persistent
 * cortical veins.
 */
export function detectSiderosisCandidates({
  followupVolume,
  brainMask,
  registeredBaselineData = null,
  microbleedMask = null,
  options = {},
}) {
  const cfg = { ...DEFAULT_CSS_OPTIONS, ...options };
  const { dims, affine, data: fuData } = followupVolume;
  const n = fuData.length;
  if (!brainMask) {
    return { candidates: [], labelMask: new Uint8Array(n), comparable: false };
  }

  const spacing = voxelSpacingMm(affine);
  const distMm = interiorDistanceTransformMm(brainMask, dims, spacing);
  const shellMask = new Uint8Array(n);
  let shellCount = 0;
  for (let i = 0; i < n; i++) {
    if (distMm[i] >= cfg.shellMinMm && distMm[i] <= cfg.shellMaxMm && fuData[i] > 0) {
      shellMask[i] = 1;
      shellCount++;
    }
  }
  if (shellCount < 64) {
    return { candidates: [], labelMask: new Uint8Array(n), comparable: false };
  }

  const excludedCmb = microbleedMask ? dilateMask3d(microbleedMask, dims, 1) : null;
  const candidateBinary = new Uint8Array(n);
  const longitudinal = Boolean(registeredBaselineData);

  if (longitudinal) {
    const fuSmooth = gaussianSmooth3d(fuData, dims, spacing, 0.8);
    const blSmooth = gaussianSmooth3d(registeredBaselineData, dims, spacing, 0.8);
    const jointMask = new Uint8Array(n);
    let jointShellCount = 0;
    for (let i = 0; i < n; i++) {
      if (brainMask[i] && fuData[i] > 0 && registeredBaselineData[i] > 0) {
        jointMask[i] = 1;
        if (shellMask[i]) jointShellCount++;
      }
    }
    if (jointShellCount < 64) {
      return { candidates: [], labelMask: new Uint8Array(n), comparable: false };
    }
    const { data: blMatched } = matchIntensityLandmarks(blSmooth, fuSmooth, jointMask);
    const shellStats = robustMaskStats(fuSmooth, shellMask);
    const absDiffs = [];
    const dropMap = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      if (!shellMask[i] || !jointMask[i]) continue;
      const drop = blMatched[i] - fuSmooth[i];
      dropMap[i] = drop;
      absDiffs.push(Math.abs(drop));
    }
    absDiffs.sort((a, b) => a - b);
    const mad = absDiffs[Math.floor(absDiffs.length * 0.5)] || 0;
    const dropSd = Math.max(1.4826 * mad, shellStats.robustSd * 0.2, 1e-5);

    for (let i = 0; i < n; i++) {
      if (!shellMask[i] || !jointMask[i]) continue;
      if (excludedCmb && excludedCmb[i]) continue;
      const zDrop = dropMap[i] / dropSd;
      const relDrop = blMatched[i] > 0 ? dropMap[i] / blMatched[i] : 0;
      if (zDrop >= cfg.longitudinalDropZ && relDrop >= cfg.relativeDropThreshold) {
        candidateBinary[i] = 1;
      }
    }
  } else {
    const shellStats = robustMaskStats(fuData, shellMask);
    const cutoff = shellStats.median * (1 - cfg.relativeDropThreshold);
    for (let i = 0; i < n; i++) {
      if (!shellMask[i]) continue;
      if (excludedCmb && excludedCmb[i]) continue;
      if (fuData[i] < cutoff) candidateBinary[i] = 1;
    }
  }

  const { labels, count } = labelComponents26(candidateBinary, dims);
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

  const kept = [];
  for (let lbl = 1; lbl <= count; lbl++) {
    const voxels = compVoxels[lbl];
    if (voxels.length < cfg.minVoxels) continue;
    const metrics = measureVoxelGroup(voxels, candidateBinary, dims, affine);
    if (metrics.maxDiameter3dMm < cfg.minLengthMm) continue;
    const ptsMm = voxels.map(([x, y, z]) => applyAffinePoint(affine, x, y, z));
    const elongation = elongationRatio3d(ptsMm);
    if (elongation < cfg.minElongationRatio) continue;
    kept.push({
      voxels,
      metrics,
      elongation: Number(elongation.toFixed(2)),
    });
  }
  kept.sort((a, b) => b.metrics.maxDiameter3dMm - a.metrics.maxDiameter3dMm);

  const useInt16 = kept.length > 255;
  const maxLabel = useInt16 ? 32767 : 255;
  const labelMask = useInt16 ? new Int16Array(n) : new Uint8Array(n);
  const candidates = kept.map((item, idx) => {
    const id = idx + 1;
    for (const [x, y, z] of item.voxels) {
      labelMask[x + nx * (y + ny * z)] = Math.min(maxLabel, id);
    }
    return {
      id: `S${id}`,
      numericId: id,
      type: 'aria-h-siderosis',
      source: longitudinal ? 'cortical-shell-longitudinal' : 'cortical-shell-single',
      reviewStatus: 'candidate',
      longitudinalStatus: longitudinal ? 'incident' : 'undetermined',
      confidenceNote: longitudinal
        ? 'New cortical-surface hypointensity vs baseline; confirm superficial siderosis vs artifact'
        : 'Low confidence: single-timepoint scan, cortical veins not excluded',
      voxels: item.metrics.voxels,
      volumeMl: item.metrics.volumeMl,
      maxDiameter3dMm: item.metrics.maxDiameter3dMm,
      axialLongMm: item.metrics.axialLongMm,
      elongation: item.elongation,
      centroidIjk: item.metrics.centroidIjk,
      centroidMm: item.metrics.centroidMm,
      location: null,
    };
  });

  return { candidates, labelMask, comparable: true };
}
