// Longitudinal FLAIR ARIA-E positive change detection, chronic WMH exclusion,
// site merging by physical surface distance, and native-space morphometry.
//
// All 3D volumes use NIfTI Fortran linear order: x + nx * (y + ny * z).

import {
  applyAffinePoint,
  invertAffine4,
  labelComponents26,
  voxelSpacingMm,
  voxelVolumeMl,
} from '@neurodesk/tumour-report/preprocess';
import {
  axialAxisIndex,
  exactMaxDiameter3dMm,
  exactMinSurfaceDistanceMm,
} from '@neurodesk/tumour-report/morphometry';
import {
  dilateMask3d,
  erodeMask3d,
  gaussianSmooth3d,
  matchIntensityLandmarksRobust,
  quantileSorted,
  robustMaskStats,
} from './normalise.js';

export const DEFAULT_ARIA_E_OPTIONS = Object.freeze({
  zThreshold: 2.5,
  followupMarginSd: 0.5,
  smoothSigmaMm: 1.2,
  minComponentMl: 0.1,
  mergeGapMm: 4.0,
  enlargingGrowthRatio: 0.25,
  wmhDilateIterations: 1,
});

function throughPlaneAxisIndex(spacing, affine = null) {
  const minSp = Math.min(spacing[0], spacing[1], spacing[2]);
  const maxSp = Math.max(spacing[0], spacing[1], spacing[2]);
  if (maxSp > minSp * 1.05) {
    let axis = 0;
    for (let i = 1; i < 3; i++) {
      if (spacing[i] > spacing[axis]) axis = i;
    }
    return axis;
  }
  return affine ? axialAxisIndex(affine) : 2;
}

/**
 * Angle in degrees between the follow-up and rigidly-aligned baseline slice-plane normals.
 * `fixedToMovingMatrix` is the Greedy 4x4 RAS matrix mapping follow-up -> baseline.
 */
export function computeSlicePlaneAngleDeg(fixedAffine, movingAffine, fixedToMovingMatrix = null) {
  const fixedSpacing = voxelSpacingMm(fixedAffine);
  const movingSpacing = voxelSpacingMm(movingAffine);
  const fAxis = throughPlaneAxisIndex(fixedSpacing, fixedAffine);
  const mAxis = throughPlaneAxisIndex(movingSpacing, movingAffine);

  const normalize = (v) => {
    const len = Math.hypot(v[0], v[1], v[2]);
    return len > 1e-12 ? [v[0] / len, v[1] / len, v[2] / len] : [0, 0, 1];
  };

  const nFixed = normalize([fixedAffine[0][fAxis], fixedAffine[1][fAxis], fixedAffine[2][fAxis]]);
  let nMoving = normalize([movingAffine[0][mAxis], movingAffine[1][mAxis], movingAffine[2][mAxis]]);

  if (fixedToMovingMatrix) {
    const movingToFixed = invertAffine4(fixedToMovingMatrix);
    nMoving = normalize([
      movingToFixed[0][0] * nMoving[0] + movingToFixed[0][1] * nMoving[1] + movingToFixed[0][2] * nMoving[2],
      movingToFixed[1][0] * nMoving[0] + movingToFixed[1][1] * nMoving[1] + movingToFixed[1][2] * nMoving[2],
      movingToFixed[2][0] * nMoving[0] + movingToFixed[2][1] * nMoving[1] + movingToFixed[2][2] * nMoving[2],
    ]);
  }

  const cosTheta = Math.min(1, Math.max(0, Math.abs(
    nFixed[0] * nMoving[0] + nFixed[1] * nMoving[1] + nFixed[2] * nMoving[2],
  )));
  return Number((Math.acos(cosTheta) * (180 / Math.PI)).toFixed(2));
}

function boundaryPointsMm(voxels, mask, dims, affine) {
  const [nx, ny, nz] = dims;
  const slice = nx * ny;
  const pts = [];
  for (let i = 0; i < voxels.length; i++) {
    const [x, y, z] = voxels[i];
    const idx = x + nx * (y + ny * z);
    const onEdge =
      x === 0 || x === nx - 1 || !mask[idx - 1] || !mask[idx + 1]
      || y === 0 || y === ny - 1 || !mask[idx - nx] || !mask[idx + nx]
      || z === 0 || z === nz - 1 || !mask[idx - slice] || !mask[idx + slice];
    if (onEdge) pts.push(applyAffinePoint(affine, x, y, z));
  }
  if (!pts.length && voxels.length) {
    const [x, y, z] = voxels[0];
    pts.push(applyAffinePoint(affine, x, y, z));
  }
  return pts;
}

/**
 * Compute maximum in-plane axial diameter across all axial slices occupied by `voxels`
 * using physical RAS coordinates of slice-boundary points.
 */
function maxAxialDiameterMm(voxels, affine) {
  if (!voxels.length) return 0;
  const ax = axialAxisIndex(affine);
  const bySlice = new Map();
  for (let i = 0; i < voxels.length; i++) {
    const v = voxels[i];
    const key = v[ax];
    let list = bySlice.get(key);
    if (!list) {
      list = [];
      bySlice.set(key, list);
    }
    list.push(v);
  }
  let best = 0;
  for (const list of bySlice.values()) {
    // Subsample to extreme/perimeter voxels on slice if large
    const pts = list.map(([x, y, z]) => applyAffinePoint(affine, x, y, z));
    const d = exactMaxDiameter3dMm(pts);
    if (d > best) best = d;
  }
  return best;
}

/**
 * Measure physical morphometry (volume, centroid, 3D diameter, axial diameter, bounding box)
 * of a set of voxel coordinates on a native NIfTI grid.
 */
export function measureVoxelGroup(voxels, binaryMask, dims, affine) {
  const voxVolMl = voxelVolumeMl(affine);
  const volumeMl = voxels.length * voxVolMl;
  let sx = 0;
  let sy = 0;
  let sz = 0;
  for (let i = 0; i < voxels.length; i++) {
    sx += voxels[i][0];
    sy += voxels[i][1];
    sz += voxels[i][2];
  }
  const n = Math.max(1, voxels.length);
  const centroidIjk = [sx / n, sy / n, sz / n];
  const centroidMm = applyAffinePoint(affine, centroidIjk[0], centroidIjk[1], centroidIjk[2]);
  const surfPts = boundaryPointsMm(voxels, binaryMask, dims, affine);
  const spacing = voxelSpacingMm(affine);
  const singleVoxelSpan = Math.max(...spacing);
  const raw3d = surfPts.length >= 2 ? exactMaxDiameter3dMm(surfPts) : singleVoxelSpan;
  const maxDiameter3dMm = Math.max(raw3d, singleVoxelSpan);
  const axialLongMm = Math.max(maxAxialDiameterMm(voxels, affine), Math.min(...spacing));
  return {
    voxels: voxels.length,
    volumeMl: Number(volumeMl.toFixed(4)),
    maxDiameter3dMm: Number(maxDiameter3dMm.toFixed(2)),
    axialLongMm: Number(axialLongMm.toFixed(2)),
    centroidIjk: centroidIjk.map((v) => Number(v.toFixed(2))),
    centroidMm: centroidMm.map((v) => Number(v.toFixed(2))),
    surfacePointsMm: surfPts,
  };
}

/**
 * Detect longitudinal ARIA-E candidate sites from follow-up FLAIR and rigidly registered
 * baseline FLAIR on the follow-up grid.
 *
 * Steps:
 * 1. Build joint valid coverage mask (intersection of dilated brain mask and positive voxels).
 * 2. Lightly smooth follow-up and baseline to match reslicing blur and reduce scanner noise.
 * 3. Match baseline intensities onto follow-up via piecewise-linear interior landmarks [10..90%].
 * 4. Compute positive difference map D = followup - matchedBaseline, scaled by robust SD of D
 *    inside the joint mask (change Z-map).
 * 5. Threshold D_z > zThreshold AND followup > median + followupMarginSd * robustSd.
 * 6. Extract 26-connected components >= minComponentMl.
 * 7. If baseline WMH mask is supplied (from FLAMeS), classify components overlapping dilated
 *    baseline WMH: drop stable chronic WMH; retain truly new or enlarging (> enlargingGrowthRatio)
 *    foci.
 * 8. Merge components whose physical surface distance is <= mergeGapMm into ARIA-E sites.
 */
export function detectLongitudinalAriaE({
  followupVolume,
  registeredBaselineData,
  baselineCoverageData = null,
  slicePlaneAngleDeg = 0,
  brainMask,
  baselineWmhMask = null,
  followupWmhMask = null,
  options = {},
}) {
  const cfg = { ...DEFAULT_ARIA_E_OPTIONS, ...options };
  const { dims, affine, data: fuData } = followupVolume;
  const spacing = voxelSpacingMm(affine);
  const n = fuData.length;

  // Require full baseline FOV support (no partial-FOV zero fill) when coverage is supplied,
  // eroded by 1 voxel so smoothing never bleeds out-of-FOV zeros into the comparison mask.
  let fullCovMask = null;
  let interiorCovMask = null;
  if (baselineCoverageData && baselineCoverageData.length === n) {
    fullCovMask = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      if (baselineCoverageData[i] >= 0.999) fullCovMask[i] = 1;
    }
    interiorCovMask = erodeMask3d(fullCovMask, dims, 1);
  }

  // Preserve a 2-voxel cortical/sulcal margin around the brain mask so sulcal effusions are not clipped
  const analysisMask = brainMask ? dilateMask3d(brainMask, dims, 2) : null;
  const jointMask = new Uint8Array(n);
  let jointCount = 0;
  let followupValidCount = 0;
  for (let i = 0; i < n; i++) {
    const fuInside = (!analysisMask || analysisMask[i]) && fuData[i] > 0;
    if (fuInside) {
      followupValidCount++;
      const blCovered = !interiorCovMask || interiorCovMask[i] === 1;
      if (blCovered && registeredBaselineData[i] > 0) {
        jointMask[i] = 1;
        jointCount++;
      }
    }
  }
  const brainOverlapFraction = followupValidCount > 0 ? jointCount / followupValidCount : 0;
  if (jointCount < 100 || brainOverlapFraction < 0.5) {
    const incomparableReason = jointCount < 100
      ? `Insufficient baseline-to-follow-up FLAIR overlap (${jointCount} joint voxels).`
      : `Low baseline-to-follow-up FLAIR brain coverage (${(brainOverlapFraction * 100).toFixed(0)}% overlap; expected >= 50%).`;
    return {
      comparable: false,
      incomparableReason,
      sites: [],
      siteLabelMask: new Uint8Array(n),
      changeZMap: new Float32Array(n),
      stats: {
        jointVoxels: jointCount,
        brainOverlapFraction: Number(brainOverlapFraction.toFixed(3)),
        comparable: false,
        diffSd: 0,
        followupMedian: 0,
        slicePlaneAngleDeg,
      },
    };
  }

  // Match through-plane smoothing on thick-slice acquisitions so resliced baseline and
  // native follow-up share a comparable point-spread function without blurring small lesions away.
  const axisSigmas = spacing.map((s) => Math.max(cfg.smoothSigmaMm, 0.4 * s));
  const fuSmooth = gaussianSmooth3d(fuData, dims, spacing, axisSigmas);

  // Normalized Gaussian smoothing of baseline inside fullCovMask prevents out-of-FOV zeros
  // from depressing baseline intensities near slice-stack edges.
  let blSmooth;
  if (fullCovMask) {
    const maskedBl = new Float32Array(n);
    const covFloat = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      if (fullCovMask[i]) {
        maskedBl[i] = registeredBaselineData[i];
        covFloat[i] = 1;
      }
    }
    const blNum = gaussianSmooth3d(maskedBl, dims, spacing, axisSigmas);
    const blDen = gaussianSmooth3d(covFloat, dims, spacing, axisSigmas);
    blSmooth = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      blSmooth[i] = blDen[i] > 0.25 ? blNum[i] / blDen[i] : 0;
    }
  } else {
    blSmooth = gaussianSmooth3d(registeredBaselineData, dims, spacing, axisSigmas);
  }

  const { data: blMatched } = matchIntensityLandmarksRobust(blSmooth, fuSmooth, jointMask);

  const rawDiff = new Float32Array(n);
  const absDiffVals = [];
  const negDiffVals = [];
  for (let i = 0; i < n; i++) {
    if (!jointMask[i]) continue;
    const d = fuSmooth[i] - blMatched[i];
    rawDiff[i] = d;
    absDiffVals.push(Math.abs(d));
    if (d < 0) negDiffVals.push(-d);
  }
  absDiffVals.sort((a, b) => a - b);
  negDiffVals.sort((a, b) => a - b);
  const madDiff = absDiffVals[Math.floor(absDiffVals.length * 0.5)] || 0;
  // Negative-tail 95th percentile / 1.6449 estimates inter-visit registration/reslicing/bias spread
  // without being inflated by true positive ARIA-E increases.
  const negTailSd = negDiffVals.length >= 32 ? quantileSorted(negDiffVals, 0.95) / 1.6449 : 0;
  const fuStats = robustMaskStats(fuSmooth, jointMask);
  // Floor diffSd at 15% of follow-up robust SD so synthetic noiseless pairs never divide by ~0
  const diffSd = Math.max(1.4826 * madDiff, negTailSd, fuStats.robustSd * 0.15, 1e-5);

  const [nx, ny, nz] = dims;
  const slice = nx * ny;
  const sliceAxis = throughPlaneAxisIndex(spacing, affine);
  const strides = [1, nx, slice];
  const [uAxis, vAxis] = [0, 1, 2].filter((a) => a !== sliceAxis);
  const uStride = strides[uAxis];
  const vStride = strides[vAxis];
  const sliceStride = strides[sliceAxis];
  const uDim = dims[uAxis];
  const vDim = dims[vAxis];
  const sliceDim = dims[sliceAxis];
  const oblique = slicePlaneAngleDeg >= 2;
  // Baseline-only local gradient attenuation models sub-voxel rigid registration / oblique reslicing
  // uncertainty at sharp anatomical boundaries without subtracting blMax or penalizing new follow-up lesions.
  const edgeScale = oblique ? 0.65 : 0.50;

  const changeZMap = new Float32Array(n);
  const candidateMask = new Uint8Array(n);
  const fuMinIntensity = fuStats.median + cfg.followupMarginSd * fuStats.robustSd;

  for (let z = 0; z < nz; z++) {
    const zBase = z * slice;
    for (let y = 0; y < ny; y++) {
      const yBase = zBase + y * nx;
      for (let x = 0; x < nx; x++) {
        const i = yBase + x;
        if (!jointMask[i]) continue;
        const d = rawDiff[i];
        if (d <= 0) {
          changeZMap[i] = d / diffSd;
          continue;
        }

        // In-plane 3x3 baseline half-range follows the image slice plane (the two axes other than
        // through-plane), never hardcoded array X/Y, so storage orientation does not alter detection.
        const uCoord = uAxis === 0 ? x : uAxis === 1 ? y : z;
        const vCoord = vAxis === 0 ? x : vAxis === 1 ? y : z;
        const sCoord = sliceAxis === 0 ? x : sliceAxis === 1 ? y : z;
        let blMaxPlane = blMatched[i];
        let blMinPlane = blMatched[i];
        const du0 = uCoord > 0 ? -1 : 0;
        const du1 = uCoord < uDim - 1 ? 1 : 0;
        const dv0 = vCoord > 0 ? -1 : 0;
        const dv1 = vCoord < vDim - 1 ? 1 : 0;
        for (let dv = dv0; dv <= dv1; dv++) {
          const vOff = i + dv * vStride;
          for (let du = du0; du <= du1; du++) {
            const nb = vOff + du * uStride;
            if (!jointMask[nb]) continue;
            const bv = blMatched[nb];
            if (bv > blMaxPlane) blMaxPlane = bv;
            if (bv < blMinPlane) blMinPlane = bv;
          }
        }
        const blRangePlane = 0.5 * (blMaxPlane - blMinPlane);

        // Through-plane baseline half-range captures oblique thick-slice partial-volume mismatch
        // strictly from baseline anatomy so thin-slice follow-up lesions never attenuate themselves.
        const bPrev = sCoord > 0 && jointMask[i - sliceStride] ? blMatched[i - sliceStride] : blMatched[i];
        const bNext = sCoord < sliceDim - 1 && jointMask[i + sliceStride] ? blMatched[i + sliceStride] : blMatched[i];
        const blRangeThrough = 0.5 * (Math.max(blMatched[i], bPrev, bNext) - Math.min(blMatched[i], bPrev, bNext));

        const localNoise = Math.hypot(diffSd, edgeScale * blRangePlane, edgeScale * blRangeThrough);
        const zScore = d / localNoise;
        changeZMap[i] = zScore;
        if (zScore > cfg.zThreshold && fuSmooth[i] > fuMinIntensity) {
          candidateMask[i] = 1;
        }
      }
    }
  }

  const { labels, count } = labelComponents26(candidateMask, dims);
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

  const dilatedBlWmh = baselineWmhMask
    ? dilateMask3d(baselineWmhMask, dims, cfg.wmhDilateIterations)
    : null;
  const voxVolMl = voxelVolumeMl(affine);
  const keptComponents = [];

  for (let lbl = 1; lbl <= count; lbl++) {
    const voxels = compVoxels[lbl];
    const volMl = voxels.length * voxVolMl;
    if (volMl < cfg.minComponentMl) continue;

    let overlapBlWmh = 0;
    let overlapFuWmh = 0;
    let maxZ = 0;
    for (let i = 0; i < voxels.length; i++) {
      const [x, y, z] = voxels[i];
      const idx = x + nx * (y + ny * z);
      if (dilatedBlWmh && dilatedBlWmh[idx]) overlapBlWmh++;
      if (followupWmhMask && followupWmhMask[idx]) overlapFuWmh++;
      if (changeZMap[idx] > maxZ) maxZ = changeZMap[idx];
    }

    const overlapFrac = overlapBlWmh / voxels.length;
    let changeClass = 'new';
    if (dilatedBlWmh && overlapFrac > 0.65) {
      // Mostly inside dilated chronic baseline WMH: keep only if a substantial fraction of the
      // change component extends outside the baseline WMH mask or change Z-score is very strong.
      const outsideWmhRatio = overlapBlWmh > 0 ? (voxels.length - overlapBlWmh) / overlapBlWmh : 0;
      if (outsideWmhRatio < cfg.enlargingGrowthRatio && maxZ < cfg.zThreshold * 1.8) {
        continue;
      }
      changeClass = 'enlarging';
    } else if (dilatedBlWmh && overlapFrac > 0.15) {
      changeClass = 'enlarging';
    }

    const surfPts = boundaryPointsMm(voxels, candidateMask, dims, affine);
    keptComponents.push({
      lbl,
      voxels,
      changeClass,
      maxZ: Number(maxZ.toFixed(2)),
      overlapsFlamesWmh: overlapFuWmh > 0,
      surfacePointsMm: surfPts,
    });
  }

  // Union-Find to merge components whose physical surface distance <= mergeGapMm
  const m = keptComponents.length;
  const parent = Array.from({ length: m }, (_, i) => i);
  const find = (a) => (parent[a] === a ? a : (parent[a] = find(parent[a])));
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  for (let i = 0; i < m; i++) {
    for (let j = i + 1; j < m; j++) {
      const dist = exactMinSurfaceDistanceMm(
        keptComponents[i].surfacePointsMm,
        keptComponents[j].surfacePointsMm,
      );
      if (dist <= cfg.mergeGapMm) union(i, j);
    }
  }

  const groups = new Map();
  for (let i = 0; i < m; i++) {
    const root = find(i);
    let g = groups.get(root);
    if (!g) {
      g = [];
      groups.set(root, g);
    }
    g.push(keptComponents[i]);
  }

  const sortedGroups = [...groups.values()].sort(
    (a, b) =>
      b.reduce((s, c) => s + c.voxels.length, 0) - a.reduce((s, c) => s + c.voxels.length, 0),
  );
  const useInt16 = sortedGroups.length > 255;
  const maxLabel = useInt16 ? 32767 : 255;
  const siteLabelMask = useInt16 ? new Int16Array(n) : new Uint8Array(n);
  const sites = [];

  sortedGroups.forEach((group, idx) => {
    const id = idx + 1;
    const mergedVoxels = [];
    let maxZ = 0;
    let hasNew = false;
    let overlapsWmh = false;
    const siteBinary = new Uint8Array(n);
    for (const comp of group) {
      if (comp.changeClass === 'new') hasNew = true;
      if (comp.overlapsFlamesWmh) overlapsWmh = true;
      if (comp.maxZ > maxZ) maxZ = comp.maxZ;
      for (const [x, y, z] of comp.voxels) {
        mergedVoxels.push([x, y, z]);
        const vIdx = x + nx * (y + ny * z);
        siteBinary[vIdx] = 1;
        siteLabelMask[vIdx] = Math.min(maxLabel, id);
      }
    }
    const metrics = measureVoxelGroup(mergedVoxels, siteBinary, dims, affine);
    sites.push({
      id: `E${id}`,
      numericId: id,
      type: 'aria-e',
      source: 'longitudinal-flair',
      reviewStatus: 'accepted',
      longitudinalStatus: hasNew ? 'new' : 'enlarging',
      severeMorphology: 'not_assessed',
      overrideDiameterCm: null,
      voxels: metrics.voxels,
      volumeMl: metrics.volumeMl,
      maxDiameter3dMm: metrics.maxDiameter3dMm,
      axialLongMm: metrics.axialLongMm,
      centroidIjk: metrics.centroidIjk,
      centroidMm: metrics.centroidMm,
      peakChangeZ: maxZ,
      overlapsFlamesWmh: overlapsWmh,
      componentCount: group.length,
      location: null,
    });
  });

  return {
    comparable: true,
    incomparableReason: null,
    sites,
    siteLabelMask,
    changeZMap,
    stats: {
      jointVoxels: jointCount,
      brainOverlapFraction: Number(brainOverlapFraction.toFixed(3)),
      comparable: true,
      diffSd: Number(diffSd.toFixed(3)),
      followupMedian: Number(fuStats.median.toFixed(2)),
      followupRobustSd: Number(fuStats.robustSd.toFixed(2)),
      slicePlaneAngleDeg,
    },
  };
}

/**
 * Extract single-timepoint FLAIR hyperintensity regions (e.g. from FLAMeS or imported mask).
 * Marked `reviewStatus: 'candidate'` and `chronicity: 'undetermined'` so they NEVER enter
 * automatic ARIA-E grading until explicitly confirmed by a reviewer.
 */
export function extractSingleTimepointFlairFindings(mask, dims, affine, { minComponentMl = 0.05, source = 'flames-wmh' } = {}) {
  const { labels, count } = labelComponents26(mask, dims);
  const [nx, ny] = dims;
  const slice = nx * ny;
  const compVoxels = Array.from({ length: count + 1 }, () => []);
  for (let idx = 0; idx < mask.length; idx++) {
    const lbl = labels[idx];
    if (lbl === 0) continue;
    const z = Math.floor(idx / slice);
    const rem = idx - z * slice;
    const y = Math.floor(rem / nx);
    const x = rem - y * nx;
    compVoxels[lbl].push([x, y, z]);
  }

  const voxVolMl = voxelVolumeMl(affine);
  const candidates = [];
  for (let lbl = 1; lbl <= count; lbl++) {
    const voxels = compVoxels[lbl];
    if (voxels.length * voxVolMl < minComponentMl) continue;
    const metrics = measureVoxelGroup(voxels, mask, dims, affine);
    candidates.push({
      voxels,
      metrics,
    });
  }
  candidates.sort((a, b) => b.metrics.volumeMl - a.metrics.volumeMl);

  const useInt16 = candidates.length > 255;
  const maxLabel = useInt16 ? 32767 : 255;
  const labelMask = useInt16 ? new Int16Array(mask.length) : new Uint8Array(mask.length);
  const sites = candidates.map((item, idx) => {
    const id = idx + 1;
    for (const [x, y, z] of item.voxels) {
      labelMask[x + nx * (y + ny * z)] = Math.min(maxLabel, id);
    }
    return {
      id: `E${id}`,
      numericId: id,
      type: 'aria-e',
      source,
      reviewStatus: 'candidate',
      longitudinalStatus: 'undetermined',
      severeMorphology: 'not_assessed',
      overrideDiameterCm: null,
      voxels: item.metrics.voxels,
      volumeMl: item.metrics.volumeMl,
      maxDiameter3dMm: item.metrics.maxDiameter3dMm,
      axialLongMm: item.metrics.axialLongMm,
      centroidIjk: item.metrics.centroidIjk,
      centroidMm: item.metrics.centroidMm,
      peakChangeZ: null,
      overlapsFlamesWmh: source === 'flames-wmh',
      componentCount: 1,
      location: null,
    };
  });

  return { sites, siteLabelMask: labelMask };
}
