// Core scientific engine for CBCT TMJ Joint Space analysis:
// - Corrected oblique sagittal (perpendicular to condylar long axis) and
//   oblique coronal (parallel to condylar long axis) reslicing
// - Automatic condylar head geometric center refinement within ±3 mm of user seed
// - Superior fossa zenith (SF) tangent/vertical joint-space construction approximating
//   Ikeda & Kawamura (2009) and Ikeda, Kawamura & Ikeda (2011) (AJS, SJS, PJS, MJS, CJS, LJS)
// - Condylar mediolateral width and anteroposterior depth measurement
// - Pullinger & Hollender (1986) condylar concentricity (linear % and exploratory ln(PJS/AJS))
// - Bilateral right-left joint-space asymmetry

import {
  add3,
  dist3,
  dot3,
  extractObliqueSlice,
  norm3,
  sampleVolumeWorld,
  scale3,
  sub3,
  voxelToWorld,
} from "@neurodesk/dental-core/volume3d";
import {
  APP,
  IKEDA_NORMS,
  IKEDA_NORM_CAVEAT,
  JOINT_SPACE_KEYS,
  PULLINGER_BAND_NOTE,
} from "../config.js";

const SQRT1_2 = Math.SQRT1_2;
const OBLIQUE_SLICE_SIZE_PX = 104;
const OBLIQUE_STEP_MM = 0.35;
const RAY_STEP_MM = 0.12;
const RAY_MAX_DIST_MM = 22.0;
const MAX_CENTER_REFINE_MM = 3.0;

/**
 * Compute patient-space bounding box [minMm, maxMm] across all 8 volume corners.
 */
export function computeVolumeBoundsMm(volume) {
  const [nx, ny, nz] = volume.dims;
  const corners = [
    voxelToWorld(volume.affine, 0, 0, 0),
    voxelToWorld(volume.affine, nx - 1, 0, 0),
    voxelToWorld(volume.affine, 0, ny - 1, 0),
    voxelToWorld(volume.affine, 0, 0, nz - 1),
    voxelToWorld(volume.affine, nx - 1, ny - 1, 0),
    voxelToWorld(volume.affine, nx - 1, 0, nz - 1),
    voxelToWorld(volume.affine, 0, ny - 1, nz - 1),
    voxelToWorld(volume.affine, nx - 1, ny - 1, nz - 1),
  ];
  const minMm = [Infinity, Infinity, Infinity];
  const maxMm = [-Infinity, -Infinity, -Infinity];
  for (const c of corners) {
    for (let a = 0; a < 3; a++) {
      if (c[a] < minMm[a]) minMm[a] = c[a];
      if (c[a] > maxMm[a]) maxMm[a] = c[a];
    }
  }
  return {
    minMm,
    maxMm,
    midMm: [
      (minMm[0] + maxMm[0]) * 0.5,
      (minMm[1] + maxMm[1]) * 0.5,
      (minMm[2] + maxMm[2]) * 0.5,
    ],
  };
}

/**
 * Build the orthonormal local condylar coordinate frame in patient-space RAS mm:
 * - mediolateralAxis (eU): along condylar horizontal long axis at horizontalAngleDeg
 * - anteroposteriorAxis (eV): perpendicular to eU in axial plane (+eV = anterior)
 * - superiorAxis (eZ): [0, 0, 1] (+eZ = superior)
 * - medialAxis / lateralAxis: signed ±eU determined strictly from selected anatomical side in RAS
 *   (right condyle -> medial is -X [-1, 0, 0]; left condyle -> medial is +X [+1, 0, 0]),
 *   never toward the volume bounding-box x-center (which flips on limited-FOV single-joint crops).
 */
export function computeCondylarFrame(centerMm, horizontalAngleDeg, side) {
  const rad = (horizontalAngleDeg * Math.PI) / 180;
  const ca = Math.cos(rad);
  const sa = Math.sin(rad);
  const mediolateralAxis = [ca, sa, 0];
  const anteroposteriorAxis = [-sa, ca, 0];
  const superiorAxis = [0, 0, 1];

  const rasMedial = side === "right" ? [-1, 0, 0] : [1, 0, 0];
  const medialSign = dot3(mediolateralAxis, rasMedial) >= 0 ? 1 : -1;

  const medialAxis = scale3(mediolateralAxis, medialSign);
  const lateralAxis = scale3(mediolateralAxis, -medialSign);

  return {
    centerMm: [centerMm[0], centerMm[1], centerMm[2]],
    horizontalAngleDeg,
    side,
    mediolateralAxis,
    anteroposteriorAxis,
    superiorAxis,
    medialSign,
    medialAxis,
    lateralAxis,
  };
}

/**
 * Extract corrected oblique sagittal (perpendicular to condylar long axis)
 * and oblique coronal (parallel to condylar long axis) slices.
 */
export function extractTmjObliqueSlices(
  volume,
  {
    centerMm,
    horizontalAngleDeg,
    side = "right",
    sliceSizePx = OBLIQUE_SLICE_SIZE_PX,
    stepMm = OBLIQUE_STEP_MM,
  },
) {
  const frame = computeCondylarFrame(centerMm, horizontalAngleDeg, side);
  const inferiorAxis = [0, 0, -1];

  const sagittal = extractObliqueSlice(volume, {
    centerMm: frame.centerMm,
    uAxisMm: frame.anteroposteriorAxis,
    vAxisMm: inferiorAxis,
    nAxisMm: frame.mediolateralAxis,
    widthPx: sliceSizePx,
    heightPx: sliceSizePx,
    stepMm,
  });

  const coronal = extractObliqueSlice(volume, {
    centerMm: frame.centerMm,
    uAxisMm: frame.mediolateralAxis,
    vAxisMm: inferiorAxis,
    nAxisMm: frame.anteroposteriorAxis,
    widthPx: sliceSizePx,
    heightPx: sliceSizePx,
    stepMm,
  });

  return { frame, sagittal, coronal };
}

/**
 * Project a 3D patient-space point onto an oblique slice's 2D (col, row) coordinates.
 */
export function worldToObliqueSlicePx(slice, worldMm) {
  const delta = sub3(worldMm, slice.centerMm);
  const halfW = (slice.width - 1) * 0.5;
  const halfH = (slice.height - 1) * 0.5;
  return {
    col: halfW + dot3(delta, slice.uAxisMm) / slice.stepMm,
    row: halfH + dot3(delta, slice.vAxisMm) / slice.stepMm,
  };
}

/**
 * Unproject a 2D (col, row) coordinate on an oblique slice back to 3D patient-space mm.
 */
export function obliqueSlicePxToWorld(slice, col, row) {
  const halfW = (slice.width - 1) * 0.5;
  const halfH = (slice.height - 1) * 0.5;
  const du = (col - halfW) * slice.stepMm;
  const dv = (row - halfH) * slice.stepMm;
  return add3(
    slice.centerMm,
    add3(scale3(slice.uAxisMm, du), scale3(slice.vAxisMm, dv)),
  );
}

function interpolateCrossingT(t0, v0, t1, v1, threshold) {
  const denom = v1 - v0;
  if (Math.abs(denom) < 1e-9) return (t0 + t1) * 0.5;
  const frac = Math.max(0, Math.min(1, (threshold - v0) / denom));
  return t0 + frac * (t1 - t0);
}

/**
 * Cast a directional ray from the condyle head center through the condylar cortex
 * across the radiolucent joint space to the glenoid fossa cortical roof.
 */
export function castJointSpaceRay(
  volume,
  originMm,
  dirMm,
  boneThreshold,
  {
    stepMm = RAY_STEP_MM,
    maxDistMm = RAY_MAX_DIST_MM,
    minCondyleExitMm = 1.2,
    maxCondyleExitMm = 13.5,
    maxFossaEntryMm = 20.5,
    minBoneRunMm = 0.35,
    minFossaThicknessMm = 0.45,
    minGapMm = 0.2,
    maxGapMm = 12.0,
  } = {},
) {
  const dir = norm3(dirMm);
  const count = Math.floor(maxDistMm / stepMm) + 1;
  const ts = new Float32Array(count);
  const vals = new Float32Array(count);

  for (let i = 0; i < count; i++) {
    const t = i * stepMm;
    ts[i] = t;
    vals[i] = sampleVolumeWorld(
      volume,
      originMm[0] + dir[0] * t,
      originMm[1] + dir[1] * t,
      originMm[2] + dir[2] * t,
      -1000,
    );
  }

  // Segment the 1D ray into alternating bone (>= threshold) and non-bone (< threshold) runs.
  const runs = [];
  let runStartIdx = 0;
  let runStartT = 0;
  let runIsBone = vals[0] >= boneThreshold;
  let runMin = vals[0];
  let runMax = vals[0];

  for (let i = 1; i < count; i++) {
    const isBone = vals[i] >= boneThreshold;
    if (isBone !== runIsBone) {
      const crossT = interpolateCrossingT(ts[i - 1], vals[i - 1], ts[i], vals[i], boneThreshold);
      runs.push({
        isBone: runIsBone,
        startT: runStartT,
        endT: crossT,
        widthMm: crossT - runStartT,
        minHu: runMin,
        maxHu: runMax,
        startIdx: runStartIdx,
        endIdx: i - 1,
      });
      runStartIdx = i;
      runStartT = crossT;
      runIsBone = isBone;
      runMin = vals[i];
      runMax = vals[i];
    } else {
      if (vals[i] < runMin) runMin = vals[i];
      if (vals[i] > runMax) runMax = vals[i];
    }
  }
  runs.push({
    isBone: runIsBone,
    startT: runStartT,
    endT: ts[count - 1],
    widthMm: ts[count - 1] - runStartT,
    minHu: runMin,
    maxHu: runMax,
    startIdx: runStartIdx,
    endIdx: count - 1,
  });

  // Evaluate candidate soft-tissue gaps bounded between condyle bone and glenoid fossa cortex.
  const candidates = [];
  for (let r = 1; r < runs.length - 1; r++) {
    const gap = runs[r];
    if (gap.isBone) continue;
    if (gap.widthMm < minGapMm || gap.widthMm > maxGapMm) continue;
    if (gap.startT < minCondyleExitMm || gap.startT > maxCondyleExitMm) continue;
    if (gap.endT > maxFossaEntryMm) continue;

    // Require preceding condyle cortical bone and following glenoid fossa cortical bone.
    const prevBone = runs[r - 1];
    const nextBone = runs[r + 1];
    if (!prevBone.isBone || !nextBone.isBone) continue;
    if (prevBone.widthMm < minBoneRunMm && prevBone.startT > 0.05) continue;
    if (nextBone.widthMm < minFossaThicknessMm) continue;

    candidates.push({
      condyleT: gap.startT,
      fossaT: gap.endT,
      distanceMm: gap.endT - gap.startT,
      minGapHu: gap.minHu,
      peakCondyleHu: prevBone.maxHu,
      peakFossaHu: nextBone.maxHu,
    });
  }

  if (candidates.length === 0) {
    return {
      distanceMm: null,
      condylePointMm: null,
      fossaPointMm: null,
      condyleT: null,
      fossaT: null,
      minGapHu: null,
      peakCondyleHu: null,
      peakFossaHu: null,
      source: "raycast",
      warning: "No bounded condyle-to-fossa joint space detected along ray at current bone threshold.",
    };
  }

  // Pick the deepest radiolucent soft-tissue gap (excludes shallow internal trabecular dips).
  candidates.sort((a, b) => {
    const huDiff = a.minGapHu - b.minGapHu;
    if (Math.abs(huDiff) > 40) return huDiff;
    return a.condyleT - b.condyleT;
  });
  const best = candidates[0];

  return {
    distanceMm: best.distanceMm,
    condylePointMm: add3(originMm, scale3(dir, best.condyleT)),
    fossaPointMm: add3(originMm, scale3(dir, best.fossaT)),
    condyleT: best.condyleT,
    fossaT: best.fossaT,
    minGapHu: best.minGapHu,
    peakCondyleHu: best.peakCondyleHu,
    peakFossaHu: best.peakFossaHu,
    source: "raycast",
    warning: null,
  };
}

/**
 * Cast a ray from condyle center outward to locate the outer condylar cortical boundary.
 */
function findCondyleSurfaceT(volume, originMm, dirMm, boneThreshold, maxDistMm = 16.0) {
  const dir = norm3(dirMm);
  const count = Math.floor(maxDistMm / RAY_STEP_MM) + 1;
  const ts = new Float32Array(count);
  const vals = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const t = i * RAY_STEP_MM;
    ts[i] = t;
    vals[i] = sampleVolumeWorld(
      volume,
      originMm[0] + dir[0] * t,
      originMm[1] + dir[1] * t,
      originMm[2] + dir[2] * t,
      -1000,
    );
  }

  // Build bone / non-bone runs to find the outer cortical exit into soft tissue.
  const runs = [];
  let startT = 0;
  let isBone = vals[0] >= boneThreshold;
  let minHu = vals[0];
  let maxHu = vals[0];
  for (let i = 1; i < count; i++) {
    const b = vals[i] >= boneThreshold;
    if (b !== isBone) {
      const crossT = interpolateCrossingT(ts[i - 1], vals[i - 1], ts[i], vals[i], boneThreshold);
      runs.push({ isBone, startT, endT: crossT, widthMm: crossT - startT, minHu, maxHu });
      startT = crossT;
      isBone = b;
      minHu = vals[i];
      maxHu = vals[i];
    } else {
      if (vals[i] < minHu) minHu = vals[i];
      if (vals[i] > maxHu) maxHu = vals[i];
    }
  }
  runs.push({ isBone, startT, endT: ts[count - 1], widthMm: ts[count - 1] - startT, minHu, maxHu });

  const deepSoftTissueCutoff = Math.min(boneThreshold * 0.6, 220);
  let fallbackT = null;
  for (let r = 1; r < runs.length; r++) {
    const gap = runs[r];
    const prevBone = runs[r - 1];
    if (gap.isBone || !prevBone.isBone) continue;
    if (gap.startT < 1.2) continue;
    if (prevBone.widthMm < 0.35 && prevBone.startT > 0.05) continue;
    if (gap.minHu <= deepSoftTissueCutoff && gap.widthMm >= 0.35) {
      return gap.startT;
    }
    if (fallbackT === null && gap.widthMm >= 0.5) {
      fallbackT = gap.startT;
    }
  }
  return fallbackT;
}

/**
 * Measure condylar head mediolateral width (mm) and anteroposterior depth (mm).
 */
export function measureCondyleExtents(volume, frame, boneThreshold) {
  const origin = frame.centerMm;
  const tMed = findCondyleSurfaceT(volume, origin, frame.medialAxis, boneThreshold, 16.0);
  const tLat = findCondyleSurfaceT(volume, origin, frame.lateralAxis, boneThreshold, 16.0);
  const tAnt = findCondyleSurfaceT(volume, origin, frame.anteroposteriorAxis, boneThreshold, 12.0);
  const tPost = findCondyleSurfaceT(
    volume,
    origin,
    scale3(frame.anteroposteriorAxis, -1),
    boneThreshold,
    12.0,
  );

  return {
    mediolateralWidthMm:
      Number.isFinite(tMed) && Number.isFinite(tLat) ? tMed + tLat : null,
    anteroposteriorDepthMm:
      Number.isFinite(tAnt) && Number.isFinite(tPost) ? tAnt + tPost : null,
    medialPoleMm: Number.isFinite(tMed) ? add3(origin, scale3(frame.medialAxis, tMed)) : null,
    lateralPoleMm: Number.isFinite(tLat) ? add3(origin, scale3(frame.lateralAxis, tLat)) : null,
    anteriorPoleMm: Number.isFinite(tAnt)
      ? add3(origin, scale3(frame.anteroposteriorAxis, tAnt))
      : null,
    posteriorPoleMm: Number.isFinite(tPost)
      ? add3(origin, scale3(frame.anteroposteriorAxis, -tPost))
      : null,
  };
}

/**
 * Compute Pullinger & Hollender (1986) condylar concentricity:
 * - Linear ratio: ((PJS - AJS) / (PJS + AJS)) * 100 (%)
 * - Log ratio: ln(PJS / AJS) (zero = concentric)
 * Classic Pullinger & Hollender (1986) reference bands:
 *   -12% to +12% concentric, > +12% anterior position, < -12% posterior position.
 */
export function computePullingerConcentricity(ajsMm, pjsMm) {
  if (
    !Number.isFinite(ajsMm) ||
    !Number.isFinite(pjsMm) ||
    ajsMm <= 0 ||
    pjsMm <= 0
  ) {
    return {
      linearRatioPct: null,
      logRatio: null,
      category: "indeterminate",
      bandLabel: "Unavailable (requires positive AJS and PJS)",
      bandReference: PULLINGER_BAND_NOTE,
    };
  }

  const linearRatioPct = ((pjsMm - ajsMm) / (pjsMm + ajsMm)) * 100;
  const logRatio = Math.log(pjsMm / ajsMm);

  let category;
  let bandLabel;
  if (linearRatioPct > 12) {
    category = "anterior";
    bandLabel = "Anterior position (Pullinger & Hollender 1986 reference band: > +12%)";
  } else if (linearRatioPct < -12) {
    category = "posterior";
    bandLabel = "Posterior position (Pullinger & Hollender 1986 reference band: < −12%)";
  } else {
    category = "concentric";
    bandLabel = "Concentric (Pullinger & Hollender 1986 reference band: −12% to +12%)";
  }

  return {
    linearRatioPct,
    logRatio,
    category,
    bandLabel,
    bandReference: PULLINGER_BAND_NOTE,
  };
}

function classifyNormStatus(value, mean, sd) {
  if (!Number.isFinite(value) || !Number.isFinite(mean) || !Number.isFinite(sd) || sd <= 0) {
    return { zScore: null, status: "unavailable" };
  }
  const zScore = (value - mean) / sd;
  let status = "within-1sd";
  if (zScore > 2) status = "above-2sd";
  else if (zScore < -2) status = "below-2sd";
  else if (Math.abs(zScore) > 1) status = "within-2sd";
  return { zScore, status };
}

function isPointInsideBounds(pointMm, bounds, marginMm = 2.0) {
  return (
    pointMm[0] >= bounds.minMm[0] - marginMm &&
    pointMm[0] <= bounds.maxMm[0] + marginMm &&
    pointMm[1] >= bounds.minMm[1] - marginMm &&
    pointMm[1] <= bounds.maxMm[1] + marginMm &&
    pointMm[2] >= bounds.minMm[2] - marginMm &&
    pointMm[2] <= bounds.maxMm[2] + marginMm
  );
}

function localToWorld(originMm, eU, eV, eZ, du, dv, dz) {
  return add3(
    originMm,
    add3(scale3(eU, du), add3(scale3(eV, dv), scale3(eZ, dz))),
  );
}

function computeCondylePlaneCentroid(chords) {
  if (chords.length < 4) return null;

  // Locate the widest bulbous level of the condylar head in d in [2.0, 9.5] mm below superior pole.
  let peakIdx = -1;
  let peakWidth = -Infinity;
  for (let i = 0; i < chords.length; i++) {
    const c = chords[i];
    if (c.d >= 2.0 && c.d <= 9.5 && c.width > peakWidth) {
      peakWidth = c.width;
      peakIdx = i;
    }
  }
  if (peakIdx < 0) return null;

  let dEq = chords[peakIdx].d;
  if (peakIdx > 0 && peakIdx < chords.length - 1) {
    const w0 = chords[peakIdx - 1].width;
    const w1 = chords[peakIdx].width;
    const w2 = chords[peakIdx + 1].width;
    const denom = w0 - 2 * w1 + w2;
    if (denom < -1e-6) {
      const step = chords[peakIdx + 1].d - chords[peakIdx].d;
      const offset = Math.max(-0.5, Math.min(0.5, (0.5 * (w0 - w2)) / denom));
      dEq = chords[peakIdx].d + offset * step;
    }
  }

  // Integrate the segmented condylar head cross-section from superior pole down to symmetric
  // head bottom (stopping early if width flares inferiorly into the ramus).
  const dMax = Math.min(12.5, Math.max(dEq + 2.5, 2 * dEq - 0.5));
  let sumW = 0;
  let sumMid = 0;
  let sumZ = 0;
  let minWidthBelowEq = peakWidth;
  let used = 0;

  for (const c of chords) {
    if (c.d > dMax) break;
    if (c.d > dEq + 1.5) {
      if (c.width > minWidthBelowEq * 1.15) break;
      if (c.width < minWidthBelowEq) minWidthBelowEq = c.width;
    }
    sumW += c.width;
    sumMid += c.width * c.mid;
    sumZ += c.width * c.z;
    used++;
  }

  if (used < 4 || sumW <= 1e-6) return null;
  return {
    midCentroid: sumMid / sumW,
    zCentroid: sumZ / sumW,
    dEq,
  };
}

/**
 * Refine the user-clicked condylar head seed to the geometric centroid of the
 * thresholded/segmented condyle cross-section in the oblique sagittal and coronal planes
 * (clamped within ±3 mm of the clicked seed; falls back to seed if bone contour cannot be localized).
 */
export function refineCondylarHeadCenter(
  volume,
  seedCenterMm,
  frame,
  boneThreshold,
  bounds = computeVolumeBoundsMm(volume),
) {
  const eU = frame.mediolateralAxis;
  const eV = frame.anteroposteriorAxis;
  const eZ = frame.superiorAxis;

  // Preliminary horizontal recentering at seedZ so upward probe stays inside the condylar head.
  const tAnt0 = findCondyleSurfaceT(volume, seedCenterMm, eV, boneThreshold, 12.0);
  const tPost0 = findCondyleSurfaceT(volume, seedCenterMm, scale3(eV, -1), boneThreshold, 12.0);
  const v0 =
    Number.isFinite(tAnt0) && Number.isFinite(tPost0)
      ? Math.max(-4.0, Math.min(4.0, 0.5 * (tAnt0 - tPost0)))
      : 0;

  const baseMidV = localToWorld(seedCenterMm, eU, eV, eZ, 0, v0, 0);
  const tPosU0 = findCondyleSurfaceT(volume, baseMidV, eU, boneThreshold, 16.0);
  const tNegU0 = findCondyleSurfaceT(volume, baseMidV, scale3(eU, -1), boneThreshold, 16.0);
  const u0 =
    Number.isFinite(tPosU0) && Number.isFinite(tNegU0)
      ? Math.max(-4.0, Math.min(4.0, 0.5 * (tPosU0 - tNegU0)))
      : 0;

  // Locate the condyle's superior cortical pole (anchored to anatomy, not seedZ).
  // Start probes 2.5 mm below seedZ so rays always start inside the condylar head even for high clicks.
  const probeDropMm = 2.5;
  const probeOffsets = [
    [0, 0],
    [0, -1.5],
    [0, 1.5],
    [-2.0, 0],
    [2.0, 0],
  ];
  let zSup = -Infinity;
  for (const [du, dv] of probeOffsets) {
    const startPt = localToWorld(seedCenterMm, eU, eV, eZ, u0 + du, v0 + dv, -probeDropMm);
    const tSup = findCondyleSurfaceT(volume, startPt, eZ, boneThreshold, 14.0);
    if (!Number.isFinite(tSup)) continue;
    const zHit = startPt[2] + tSup;
    if (zHit > seedCenterMm[2] - 1.0 && zHit < seedCenterMm[2] + 12.0 && zHit > zSup) {
      zSup = zHit;
    }
  }

  if (!Number.isFinite(zSup)) {
    return { centerMm: [...seedCenterMm], refined: false, shiftMm: 0 };
  }

  const extractChordsAt = (uBase, vBase, axis, maxDistMm, minWidthMm, maxWidthMm) => {
    const chords = [];
    const negAxis = scale3(axis, -1);
    for (let d = 0.5; d <= 13.0 + 1e-6; d += 0.5) {
      const z = zSup - d;
      const origin = localToWorld(
        seedCenterMm,
        eU,
        eV,
        eZ,
        uBase,
        vBase,
        z - seedCenterMm[2],
      );
      const tPos = findCondyleSurfaceT(volume, origin, axis, boneThreshold, maxDistMm);
      const tNeg = findCondyleSurfaceT(volume, origin, negAxis, boneThreshold, maxDistMm);
      if (!Number.isFinite(tPos) || !Number.isFinite(tNeg)) continue;
      const width = tPos + tNeg;
      if (width < minWidthMm || width > maxWidthMm) continue;
      chords.push({ d, z, width, mid: 0.5 * (tPos - tNeg) });
    }
    return chords;
  };

  // Re-anchor horizontal center near the mid-condyle level (fixed relative to zSup,
  // independent of seedZ) and re-verify zSup so vertical click shifts converge identically.
  const midProbeOrigin = localToWorld(
    seedCenterMm,
    eU,
    eV,
    eZ,
    u0,
    v0,
    zSup - 5.5 - seedCenterMm[2],
  );
  const tAnt1 = findCondyleSurfaceT(volume, midProbeOrigin, eV, boneThreshold, 12.0);
  const tPost1 = findCondyleSurfaceT(volume, midProbeOrigin, scale3(eV, -1), boneThreshold, 12.0);
  const v1 =
    Number.isFinite(tAnt1) && Number.isFinite(tPost1)
      ? Math.max(-4.0, Math.min(4.0, v0 + 0.5 * (tAnt1 - tPost1)))
      : v0;
  const midProbeV = localToWorld(
    seedCenterMm,
    eU,
    eV,
    eZ,
    u0,
    v1,
    zSup - 5.5 - seedCenterMm[2],
  );
  const tPosU1 = findCondyleSurfaceT(volume, midProbeV, eU, boneThreshold, 16.0);
  const tNegU1 = findCondyleSurfaceT(volume, midProbeV, scale3(eU, -1), boneThreshold, 16.0);
  const u1 =
    Number.isFinite(tPosU1) && Number.isFinite(tNegU1)
      ? Math.max(-4.0, Math.min(4.0, u0 + 0.5 * (tPosU1 - tNegU1)))
      : u0;

  let zSupRefined = -Infinity;
  for (const [du, dv] of probeOffsets) {
    const startPt = localToWorld(
      seedCenterMm,
      eU,
      eV,
      eZ,
      u1 + du,
      v1 + dv,
      zSup - 5.5 - seedCenterMm[2],
    );
    const tSup = findCondyleSurfaceT(volume, startPt, eZ, boneThreshold, 14.0);
    if (!Number.isFinite(tSup)) continue;
    const zHit = startPt[2] + tSup;
    if (zHit > seedCenterMm[2] - 1.0 && zHit < seedCenterMm[2] + 12.0 && zHit > zSupRefined) {
      zSupRefined = zHit;
    }
  }
  if (Number.isFinite(zSupRefined)) {
    zSup = zSupRefined;
  }

  const sagChords = extractChordsAt(u1, v1, eV, 12.0, 2.0, 20.0);
  const corChords = extractChordsAt(u1, v1, eU, 16.0, 3.0, 30.0);
  const sagCentroid = computeCondylePlaneCentroid(sagChords);
  const corCentroid = computeCondylePlaneCentroid(corChords);

  if (!sagCentroid && !corCentroid) {
    return { centerMm: [...seedCenterMm], refined: false, shiftMm: 0 };
  }

  const duRef = corCentroid ? u1 + corCentroid.midCentroid : u1;
  const dvRef = sagCentroid ? v1 + sagCentroid.midCentroid : v1;
  const zRef =
    sagCentroid && corCentroid
      ? 0.5 * (sagCentroid.zCentroid + corCentroid.zCentroid)
      : sagCentroid
        ? sagCentroid.zCentroid
        : corCentroid.zCentroid;

  const candidateMm = localToWorld(
    seedCenterMm,
    eU,
    eV,
    eZ,
    duRef,
    dvRef,
    zRef - seedCenterMm[2],
  );

  let delta = sub3(candidateMm, seedCenterMm);
  let shiftMm = Math.hypot(delta[0], delta[1], delta[2]);
  if (shiftMm > MAX_CENTER_REFINE_MM) {
    delta = scale3(delta, MAX_CENTER_REFINE_MM / shiftMm);
    shiftMm = MAX_CENTER_REFINE_MM;
  }
  const refinedMm = add3(seedCenterMm, delta);
  if (!isPointInsideBounds(refinedMm, bounds)) {
    return { centerMm: [...seedCenterMm], refined: false, shiftMm: 0 };
  }

  return { centerMm: refinedMm, refined: true, shiftMm };
}

/**
 * Measure Ikeda & Kawamura (2009) / Ikeda, Kawamura & Ikeda (2011) joint spaces in an oblique plane:
 * - Locate the superior glenoid fossa zenith (SF) along vertical (+Z) rays above the refined condyle.
 * - Measure central superior joint space (SJS / CJS) vertically (90°) at SF.
 * - Trace the upper condylar cortical contour, construct tangent lines from SF to the positive
 *   (anterior / medial) and negative (posterior / lateral) condyle slopes, and cast outward
 *   perpendicular rays to the glenoid fossa roof (falling back to 45° rays from refined center).
 */
function measurePlaneJointSpacesIkeda(volume, frame, horizAxis, boneThreshold, fallbackDirs) {
  const center = frame.centerMm;
  const upAxis = frame.superiorAxis;

  // 1. Scan vertical rays across [-4, +4] mm to locate the superior fossa zenith (SF).
  const stations = [];
  for (let h = -4.0; h <= 4.0 + 1e-6; h += 0.25) {
    const origin = add3(center, scale3(horizAxis, h));
    const ray = castJointSpaceRay(volume, origin, upAxis, boneThreshold);
    if (!ray.fossaPointMm || !ray.condylePointMm || !Number.isFinite(ray.distanceMm)) continue;
    stations.push({
      h,
      ray,
      zFossa: dot3(sub3(ray.fossaPointMm, center), upAxis),
    });
  }

  let sfStation = null;
  if (stations.length >= 3) {
    const smoothScores = stations.map((s, i) => {
      const prev = i > 0 && s.h - stations[i - 1].h <= 0.51 ? stations[i - 1] : s;
      const next =
        i < stations.length - 1 && stations[i + 1].h - s.h <= 0.51 ? stations[i + 1] : s;
      return 0.25 * prev.zFossa + 0.5 * s.zFossa + 0.25 * next.zFossa;
    });
    let bestIdx = 0;
    for (let i = 1; i < smoothScores.length; i++) {
      if (smoothScores[i] > smoothScores[bestIdx]) bestIdx = i;
    }
    sfStation = stations[bestIdx];

    // Sub-step parabolic refinement of SF horizontal position to avoid bin-snapping jitter.
    if (
      bestIdx > 0 &&
      bestIdx < stations.length - 1 &&
      stations[bestIdx].h - stations[bestIdx - 1].h <= 0.51 &&
      stations[bestIdx + 1].h - stations[bestIdx].h <= 0.51
    ) {
      const y0 = smoothScores[bestIdx - 1];
      const y1 = smoothScores[bestIdx];
      const y2 = smoothScores[bestIdx + 1];
      const denom = y0 - 2 * y1 + y2;
      if (denom < -1e-6) {
        const step = stations[bestIdx + 1].h - stations[bestIdx].h;
        const frac = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom));
        const refinedH = stations[bestIdx].h + frac * step;
        const refinedOrigin = add3(center, scale3(horizAxis, refinedH));
        const refinedRay = castJointSpaceRay(volume, refinedOrigin, upAxis, boneThreshold);
        if (
          refinedRay.fossaPointMm &&
          refinedRay.condylePointMm &&
          Number.isFinite(refinedRay.distanceMm)
        ) {
          sfStation = {
            h: refinedH,
            ray: refinedRay,
            zFossa: dot3(sub3(refinedRay.fossaPointMm, center), upAxis),
          };
        }
      }
    }
  } else if (stations.length > 0) {
    sfStation = stations.reduce((best, s) => (s.zFossa > best.zFossa ? s : best), stations[0]);
  }

  const centerMeasurement = sfStation
    ? { ...sfStation.ray, source: "zenith-vertical" }
    : castJointSpaceRay(volume, center, fallbackDirs.center, boneThreshold);

  // 2. Trace the upper condylar cortical contour and find tangent lines from SF.
  let posMeasurement = null;
  let negMeasurement = null;

  if (sfStation) {
    const sfH = sfStation.h;
    const sfZ = sfStation.zFossa;

    const rawRadii = [];
    const anglesRad = [];
    for (let deg = 5; deg <= 175; deg += 1.5) {
      const rad = (deg * Math.PI) / 180;
      const dir = add3(scale3(horizAxis, Math.cos(rad)), scale3(upAxis, Math.sin(rad)));
      anglesRad.push(rad);
      rawRadii.push(findCondyleSurfaceT(volume, center, dir, boneThreshold, 15.0));
    }

    const contour = [];
    for (let i = 0; i < rawRadii.length; i++) {
      const r = rawRadii[i];
      if (!Number.isFinite(r)) continue;
      let sum = 0;
      let wSum = 0;
      const weights = [1, 4, 6, 4, 1];
      for (let k = -2; k <= 2; k++) {
        const idx = i + k;
        if (idx >= 0 && idx < rawRadii.length && Number.isFinite(rawRadii[idx])) {
          const w = weights[k + 2];
          sum += rawRadii[idx] * w;
          wSum += w;
        }
      }
      const rSmooth = wSum > 0 ? sum / wSum : r;
      contour.push({
        h: rSmooth * Math.cos(anglesRad[i]),
        z: rSmooth * Math.sin(anglesRad[i]),
      });
    }

    const measureTangent = (sign) => {
      const candidates = [];
      for (const pt of contour) {
        const dhAbs = sign * (pt.h - sfH);
        const dz = pt.z - sfZ;
        if (dhAbs <= 0.75 || pt.z <= 0 || dz >= -0.4) continue;
        candidates.push({ pt, elev: Math.atan2(dz, dhAbs) });
      }
      if (candidates.length === 0) return null;

      let bestIdx = 0;
      for (let i = 1; i < candidates.length; i++) {
        if (candidates[i].elev > candidates[bestIdx].elev) bestIdx = i;
      }

      // Smoothly interpolate tangent point around discrete angle peak.
      let hT = candidates[bestIdx].pt.h;
      let zT = candidates[bestIdx].pt.z;
      if (bestIdx > 0 && bestIdx < candidates.length - 1) {
        const e0 = candidates[bestIdx - 1].elev;
        const e1 = candidates[bestIdx].elev;
        const e2 = candidates[bestIdx + 1].elev;
        const denom = e0 - 2 * e1 + e2;
        if (denom < -1e-7) {
          const frac = Math.max(-0.5, Math.min(0.5, (0.5 * (e0 - e2)) / denom));
          const neighbor = frac >= 0 ? candidates[bestIdx + 1].pt : candidates[bestIdx - 1].pt;
          const a = Math.abs(frac);
          hT = hT * (1 - a) + neighbor.h * a;
          zT = zT * (1 - a) + neighbor.z * a;
        }
      }

      const dhAbs = sign * (hT - sfH);
      const dz = zT - sfZ; // negative
      const len = Math.hypot(dhAbs, dz);
      if (len < 1e-6) return null;

      // Outward unit normal to tangent vector (SF -> tangent point), pointing supero-outward.
      const nHoriz = sign * (-dz / len);
      const nUp = dhAbs / len;
      const perpDir = add3(scale3(horizAxis, nHoriz), scale3(upAxis, nUp));
      const tangentWorldMm = add3(
        center,
        add3(scale3(horizAxis, hT), scale3(upAxis, zT)),
      );
      const rayStartMm = add3(tangentWorldMm, scale3(perpDir, -2.0));
      const ray = castJointSpaceRay(volume, rayStartMm, perpDir, boneThreshold, {
        minCondyleExitMm: 0.6,
        maxCondyleExitMm: 4.5,
        maxFossaEntryMm: 14.0,
      });
      return ray.distanceMm !== null ? { ...ray, source: "zenith-tangent" } : null;
    };

    posMeasurement = measureTangent(1);
    negMeasurement = measureTangent(-1);
  }

  return {
    sfPointMm: sfStation ? sfStation.ray.fossaPointMm : null,
    center: centerMeasurement,
    pos: posMeasurement ?? castJointSpaceRay(volume, center, fallbackDirs.pos, boneThreshold),
    neg: negMeasurement ?? castJointSpaceRay(volume, center, fallbackDirs.neg, boneThreshold),
  };
}

/**
 * Measure a single TMJ side (right or left): refined condylar center, oblique slices,
 * 6 Ikeda-Kawamura joint spaces, condylar dimensions, and Pullinger-Hollender concentricity.
 */
export function measureSingleTmj(
  volume,
  { side, centerMm, horizontalAngleDeg, boneThreshold, landmarkOverrides = null },
) {
  if (
    !Array.isArray(centerMm) ||
    centerMm.length !== 3 ||
    !centerMm.every(Number.isFinite)
  ) {
    throw new Error(
      `Missing ${side} condyle center coordinates. Place the ${side} condyle center on the Axial slice or supply ${side}CenterMmJson.`,
    );
  }
  const bounds = computeVolumeBoundsMm(volume);
  if (!isPointInsideBounds(centerMm, bounds)) {
    throw new Error(
      `${side.charAt(0).toUpperCase() + side.slice(1)} condyle center [${centerMm.map((v) => v.toFixed(1)).join(", ")}] mm lies outside the CBCT volume bounds.`,
    );
  }

  const seedCenterMm = [centerMm[0], centerMm[1], centerMm[2]];
  const initialFrame = computeCondylarFrame(seedCenterMm, horizontalAngleDeg, side);
  const refined = refineCondylarHeadCenter(
    volume,
    seedCenterMm,
    initialFrame,
    boneThreshold,
    bounds,
  );

  const { frame, sagittal, coronal } = extractTmjObliqueSlices(volume, {
    centerMm: refined.centerMm,
    horizontalAngleDeg,
    side,
  });

  // Fallback directional unit vectors (45° / 90°) from refined condylar center
  const sagFallbackDirs = {
    pos: add3(scale3(frame.anteroposteriorAxis, SQRT1_2), scale3(frame.superiorAxis, SQRT1_2)),
    center: frame.superiorAxis,
    neg: add3(scale3(frame.anteroposteriorAxis, -SQRT1_2), scale3(frame.superiorAxis, SQRT1_2)),
  };
  const corFallbackDirs = {
    pos: add3(scale3(frame.medialAxis, SQRT1_2), scale3(frame.superiorAxis, SQRT1_2)),
    center: frame.superiorAxis,
    neg: add3(scale3(frame.lateralAxis, SQRT1_2), scale3(frame.superiorAxis, SQRT1_2)),
  };

  const sagAuto = measurePlaneJointSpacesIkeda(
    volume,
    frame,
    frame.anteroposteriorAxis,
    boneThreshold,
    sagFallbackDirs,
  );
  const corAuto = measurePlaneJointSpacesIkeda(
    volume,
    frame,
    frame.medialAxis,
    boneThreshold,
    corFallbackDirs,
  );

  const autoSpecs = {
    ajs: { plane: "sagittal", slice: sagittal, auto: sagAuto.pos },
    sjs: { plane: "sagittal", slice: sagittal, auto: sagAuto.center },
    pjs: { plane: "sagittal", slice: sagittal, auto: sagAuto.neg },
    mjs: { plane: "coronal", slice: coronal, auto: corAuto.pos },
    cjs: { plane: "coronal", slice: coronal, auto: corAuto.center },
    ljs: { plane: "coronal", slice: coronal, auto: corAuto.neg },
  };

  const spaces = {};
  const warnings = [];

  for (const key of JOINT_SPACE_KEYS) {
    const spec = autoSpecs[key];
    const norm = IKEDA_NORMS[key];
    const override = landmarkOverrides?.[key];
    let measurement;

    if (
      override &&
      Array.isArray(override.condylePointMm) &&
      Array.isArray(override.fossaPointMm) &&
      override.condylePointMm.length === 3 &&
      override.fossaPointMm.length === 3 &&
      override.condylePointMm.every(Number.isFinite) &&
      override.fossaPointMm.every(Number.isFinite)
    ) {
      const distanceMm = dist3(override.condylePointMm, override.fossaPointMm);
      measurement = {
        distanceMm,
        condylePointMm: [...override.condylePointMm],
        fossaPointMm: [...override.fossaPointMm],
        source: "manual",
        warning: null,
      };
    } else {
      measurement = spec.auto;
      if (measurement.warning) {
        warnings.push(`${side.toUpperCase()} ${norm.shortLabel}: ${measurement.warning}`);
      }
    }

    const { zScore, status } = classifyNormStatus(measurement.distanceMm, norm.meanMm, norm.sdMm);
    const condylePx = measurement.condylePointMm
      ? worldToObliqueSlicePx(spec.slice, measurement.condylePointMm)
      : null;
    const fossaPx = measurement.fossaPointMm
      ? worldToObliqueSlicePx(spec.slice, measurement.fossaPointMm)
      : null;

    spaces[key] = {
      id: key,
      shortLabel: norm.shortLabel,
      label: norm.label,
      plane: norm.plane,
      angleNote: norm.angleNote,
      citation: norm.citation,
      distanceMm: measurement.distanceMm,
      normMeanMm: norm.meanMm,
      normSdMm: norm.sdMm,
      zScore,
      status,
      source: measurement.source,
      condylePointMm: measurement.condylePointMm,
      fossaPointMm: measurement.fossaPointMm,
      condylePx,
      fossaPx,
      minGapHu: measurement.minGapHu ?? null,
    };
  }

  const condyle = measureCondyleExtents(volume, frame, boneThreshold);
  const pullinger = computePullingerConcentricity(
    spaces.ajs.distanceMm,
    spaces.pjs.distanceMm,
  );

  return {
    side,
    centerMm: frame.centerMm,
    seedCenterMm,
    centerRefined: refined.refined,
    centerShiftMm: refined.shiftMm,
    horizontalAngleDeg,
    frame,
    spaces,
    condyle,
    pullinger,
    sagittal,
    coronal,
    warnings,
  };
}

/**
 * Compute right-left joint-space and concentricity asymmetry when both sides are measured.
 */
export function computeBilateralAsymmetry(rightResult, leftResult) {
  if (!rightResult || !leftResult) return null;
  const rows = [];

  for (const key of JOINT_SPACE_KEYS) {
    const rVal = rightResult.spaces[key]?.distanceMm;
    const lVal = leftResult.spaces[key]?.distanceMm;
    const valid = Number.isFinite(rVal) && Number.isFinite(lVal);
    const signedDiffMm = valid ? rVal - lVal : null;
    const absDiffMm = valid ? Math.abs(rVal - lVal) : null;
    const meanVal = valid ? (rVal + lVal) * 0.5 : null;
    const asymmetryPct = valid && meanVal > 1e-6 ? (absDiffMm / meanVal) * 100 : null;
    rows.push({
      id: key,
      label: IKEDA_NORMS[key].label,
      unit: "mm",
      rightValue: rVal,
      leftValue: lVal,
      signedDiff: signedDiffMm,
      absDiff: absDiffMm,
      asymmetryPct,
    });
  }

  const rWidth = rightResult.condyle.mediolateralWidthMm;
  const lWidth = leftResult.condyle.mediolateralWidthMm;
  const widthValid = Number.isFinite(rWidth) && Number.isFinite(lWidth);
  rows.push({
    id: "condyle_ml_width",
    label: "Condylar Mediolateral Width",
    unit: "mm",
    rightValue: rWidth,
    leftValue: lWidth,
    signedDiff: widthValid ? rWidth - lWidth : null,
    absDiff: widthValid ? Math.abs(rWidth - lWidth) : null,
    asymmetryPct:
      widthValid && (rWidth + lWidth) * 0.5 > 1e-6
        ? (Math.abs(rWidth - lWidth) / ((rWidth + lWidth) * 0.5)) * 100
        : null,
  });

  const rDepth = rightResult.condyle.anteroposteriorDepthMm;
  const lDepth = leftResult.condyle.anteroposteriorDepthMm;
  const depthValid = Number.isFinite(rDepth) && Number.isFinite(lDepth);
  rows.push({
    id: "condyle_ap_depth",
    label: "Condylar Anteroposterior Depth",
    unit: "mm",
    rightValue: rDepth,
    leftValue: lDepth,
    signedDiff: depthValid ? rDepth - lDepth : null,
    absDiff: depthValid ? Math.abs(rDepth - lDepth) : null,
    asymmetryPct:
      depthValid && (rDepth + lDepth) * 0.5 > 1e-6
        ? (Math.abs(rDepth - lDepth) / ((rDepth + lDepth) * 0.5)) * 100
        : null,
  });

  const rPull = rightResult.pullinger.linearRatioPct;
  const lPull = leftResult.pullinger.linearRatioPct;
  const pullValid = Number.isFinite(rPull) && Number.isFinite(lPull);
  rows.push({
    id: "pullinger_linear_pct",
    label: "Pullinger Linear Ratio",
    unit: "%",
    rightValue: rPull,
    leftValue: lPull,
    signedDiff: pullValid ? rPull - lPull : null,
    absDiff: pullValid ? Math.abs(rPull - lPull) : null,
    asymmetryPct: null,
  });

  return {
    rows,
    maxSpaceAbsDiffMm: rows
      .filter((r) => JOINT_SPACE_KEYS.includes(r.id) && Number.isFinite(r.absDiff))
      .reduce((best, r) => (r.absDiff > best ? r.absDiff : best), 0),
  };
}

/**
 * Full TMJ Joint Space analysis entry point (runs in Worker or Node unit tests).
 * Rejects missing condyle centers on any requested side rather than fabricating them.
 */
export function analyzeTmjSpace(volume, settings, { onProgress = null } = {}) {
  if (!volume || !volume.data || !volume.dims || !volume.affine) {
    throw new Error("A decoded 3D CBCT NIfTI volume is required for TMJ analysis.");
  }

  const sideMode = settings.side || "bilateral";
  const boneThreshold = settings.boneThreshold;
  const wantRight = sideMode === "bilateral" || sideMode === "right";
  const wantLeft = sideMode === "bilateral" || sideMode === "left";

  if (wantRight && !settings.rightCenterMm) {
    throw new Error(
      "Right condyle center is not set. Click the right condyle on the Axial slice or supply rightCenterMmJson before measuring.",
    );
  }
  if (wantLeft && !settings.leftCenterMm) {
    throw new Error(
      "Left condyle center is not set. Click the left condyle on the Axial slice or supply leftCenterMmJson before measuring.",
    );
  }

  const warnings = [...(volume.warnings ?? [])];
  let right = null;
  let left = null;

  if (wantRight) {
    onProgress?.(0.25, "Reslicing right TMJ oblique sagittal & coronal planes…");
    right = measureSingleTmj(volume, {
      side: "right",
      centerMm: settings.rightCenterMm,
      horizontalAngleDeg: settings.rightAngleDeg,
      boneThreshold,
      landmarkOverrides: settings.landmarkOverrides?.right ?? null,
    });
    warnings.push(...right.warnings);
  }

  if (wantLeft) {
    onProgress?.(0.65, "Reslicing left TMJ oblique sagittal & coronal planes…");
    left = measureSingleTmj(volume, {
      side: "left",
      centerMm: settings.leftCenterMm,
      horizontalAngleDeg: settings.leftAngleDeg,
      boneThreshold,
      landmarkOverrides: settings.landmarkOverrides?.left ?? null,
    });
    warnings.push(...left.warnings);
  }

  onProgress?.(0.9, "Computing Pullinger-Hollender concentricity and bilateral asymmetry…");
  const asymmetry = right && left ? computeBilateralAsymmetry(right, left) : null;

  if (right && left && right.centerMm[0] < left.centerMm[0]) {
    warnings.unshift(
      `Laterality warning: the right condyle center (RAS X = ${right.centerMm[0].toFixed(1)} mm) lies to the patient's left of the left condyle center (RAS X = ${left.centerMm[0].toFixed(1)} mm). Verify right/left placement against the axial L/R markers.`,
    );
  }

  return {
    sideMode,
    boneThreshold,
    right,
    left,
    asymmetry,
    warnings,
    normCaveat: IKEDA_NORM_CAVEAT,
    pullingerNote: PULLINGER_BAND_NOTE,
    disclaimer: APP.disclaimer,
  };
}
