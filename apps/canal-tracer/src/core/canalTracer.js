// Pure 3D mandibular canal tracing, orthogonal radial lumen diameter profiling,
// optional root-apex 3D Euclidean clearance, binary mask rasterization,
// watertight binary STL generation, and NIfTI-1 mask encoding.
import {
  cross3,
  dist3,
  dot3,
  encodeNiftiGz,
  norm3,
  resampleArchSpline3d,
  sampleVolumeWorld,
  scale3,
  sub3,
  traceTubularCenterline,
  tubeToBinaryStl,
  voxelToWorld,
  worldToVoxel,
} from "@neurodesk/dental-core/volume3d";
import { APP, DEFAULTS } from "../config.js";

const MIN_DIAMETER_MM = 0.8;
const MAX_DIAMETER_MM = 8.0;
const NOMINAL_DISPLAY_RADIUS_MM = 1.5;
const DEFAULT_SEARCH_MARGIN_MM = 14.0;
const RADIAL_RAYS = 16;
const RADIAL_MAX_MM = 4.5;
const RADIAL_STEP_MM = 0.2;
const WALL_CONTRAST_MIN_GREY = 200;

function checkAbort(signal) {
  if (signal && signal.aborted) {
    const err = new Error("Operation cancelled");
    err.name = "AbortError";
    throw err;
  }
}

function isPoint3(pt) {
  return Array.isArray(pt) && pt.length === 3 && pt.every(Number.isFinite);
}

function round3(val) {
  return Number.isFinite(val) ? Number(val.toFixed(3)) : null;
}

function roundPoint3(pt) {
  return [round3(pt[0]), round3(pt[1]), round3(pt[2])];
}

export function buildOrthoFrame(tangent, prevU = null) {
  const tLen = Math.hypot(tangent[0], tangent[1], tangent[2]);
  const t = tLen > 1e-9 ? [tangent[0] / tLen, tangent[1] / tLen, tangent[2] / tLen] : [0, 1, 0];
  let u;
  if (!prevU) {
    const ref = Math.abs(t[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    u = norm3(cross3(t, ref));
  } else {
    const proj = dot3(prevU, t);
    u = norm3(sub3(prevU, scale3(t, proj)));
    if (Math.hypot(u[0], u[1], u[2]) < 1e-6) {
      const ref = Math.abs(t[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
      u = norm3(cross3(t, ref));
    }
  }
  const v = norm3(cross3(t, u));
  return { t, u, v };
}

/**
 * Recenter an interior centerline point within its orthogonal cross-sectional plane
 * onto the dark-lumen centroid so curved minimal-path shortcuts stay centered inside the canal.
 */
function recenterLumenPoint(vol, ptMm, u, v, targetIntensity, maxRadius = 2.4, maxShift = 1.6) {
  let wSum = 0;
  let duSum = 0;
  let dvSum = 0;
  const step = 0.4;
  for (let du = -maxRadius; du <= maxRadius + 1e-6; du += step) {
    for (let dv = -maxRadius; dv <= maxRadius + 1e-6; dv += step) {
      const r = Math.hypot(du, dv);
      if (r > maxRadius) continue;
      const val = sampleVolumeWorld(
        vol,
        ptMm[0] + u[0] * du + v[0] * dv,
        ptMm[1] + u[1] * du + v[1] * dv,
        ptMm[2] + u[2] * du + v[2] * dv,
      );
      const diff = (val - targetIntensity) / 180;
      const w = Math.exp(-0.5 * diff * diff) * Math.exp(-0.5 * (r / 2.0) * (r / 2.0));
      wSum += w;
      duSum += du * w;
      dvSum += dv * w;
    }
  }
  if (wSum < 1e-4) return ptMm;
  let sDu = duSum / wSum;
  let sDv = dvSum / wSum;
  const shift = Math.hypot(sDu, sDv);
  if (shift > maxShift) {
    sDu = (sDu / shift) * maxShift;
    sDv = (sDv / shift) * maxShift;
  }
  return [
    ptMm[0] + u[0] * sDu + v[0] * sDv,
    ptMm[1] + u[1] * sDu + v[1] * sDv,
    ptMm[2] + u[2] * sDu + v[2] * sDv,
  ];
}

/**
 * Estimate orthogonal canal lumen diameter (mm) around `ptMm` by sampling radial rays
 * and locating the half-maximum lumen-to-cortical-wall intensity crossing.
 */
export function estimateRadialDiameter(vol, ptMm, u, v, targetIntensity = DEFAULTS.targetIntensity) {
  const centerVal = sampleVolumeWorld(vol, ptMm[0], ptMm[1], ptMm[2]);
  const lumenVal = Math.min(centerVal, targetIntensity + 80);
  const steps = Math.round(RADIAL_MAX_MM / RADIAL_STEP_MM);
  const radii = [];
  let strongWalls = 0;

  for (let a = 0; a < RADIAL_RAYS; a++) {
    const ang = (2 * Math.PI * a) / RADIAL_RAYS;
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    const dir = [
      u[0] * ca + v[0] * sa,
      u[1] * ca + v[1] * sa,
      u[2] * ca + v[2] * sa,
    ];

    let peakVal = -Infinity;
    let peakIdx = 0;
    const vals = new Float32Array(steps + 1);
    for (let s = 0; s <= steps; s++) {
      const r = s * RADIAL_STEP_MM;
      const val = sampleVolumeWorld(
        vol,
        ptMm[0] + dir[0] * r,
        ptMm[1] + dir[1] * r,
        ptMm[2] + dir[2] * r,
      );
      vals[s] = val;
      if (r >= 0.6 && val > peakVal) {
        peakVal = val;
        peakIdx = s;
      }
    }

    const contrast = peakVal - lumenVal;
    if (contrast >= WALL_CONTRAST_MIN_GREY && peakIdx > 0) {
      strongWalls++;
      const halfMax = lumenVal + 0.5 * contrast;
      let crossR = peakIdx * RADIAL_STEP_MM;
      for (let s = 1; s <= peakIdx; s++) {
        if (vals[s] >= halfMax) {
          const v0 = vals[s - 1];
          const v1 = vals[s];
          const frac = v1 > v0 ? (halfMax - v0) / (v1 - v0) : 0;
          crossR = (s - 1 + Math.max(0, Math.min(1, frac))) * RADIAL_STEP_MM;
          break;
        }
      }
      radii.push(crossR);
    }
  }

  if (radii.length < 4) {
    return {
      diameterMm: null,
      radiusMm: null,
      quality: "weak-wall-contrast",
      wallRays: strongWalls,
      lumenGreyValue: centerVal,
    };
  }

  radii.sort((a, b) => a - b);
  const mid = Math.floor(radii.length / 2);
  const medianRadius =
    radii.length % 2 === 1 ? radii[mid] : 0.5 * (radii[mid - 1] + radii[mid]);
  const diameterMm = Math.max(MIN_DIAMETER_MM, Math.min(MAX_DIAMETER_MM, medianRadius * 2));
  const quality = strongWalls >= Math.ceil(RADIAL_RAYS * 0.5) ? "good" : "partial-wall-contrast";

  return {
    diameterMm,
    radiusMm: diameterMm * 0.5,
    quality,
    wallRays: strongWalls,
    lumenGreyValue: centerVal,
  };
}

/**
 * Resolve per-station display/mesh radii without fabricating measured diameter statistics:
 * - If at least one station is measured, interpolate unmeasured stations strictly from measured neighbors.
 * - If zero stations have measurable walls, use a clearly flagged nominal 1.5 mm display radius ONLY for visualization.
 */
export function resolveDisplayRadii(profile) {
  const measuredIndices = [];
  for (let i = 0; i < profile.length; i++) {
    if (profile[i].radiusMm !== null && Number.isFinite(profile[i].radiusMm)) {
      measuredIndices.push(i);
    }
  }
  if (measuredIndices.length === 0) {
    return {
      radiiMm: profile.map(() => NOMINAL_DISPLAY_RADIUS_MM),
      usedNominalDisplayRadius: true,
    };
  }

  const radiiMm = new Array(profile.length);
  let ptr = 0;
  for (let i = 0; i < profile.length; i++) {
    if (profile[i].radiusMm !== null && Number.isFinite(profile[i].radiusMm)) {
      radiiMm[i] = profile[i].radiusMm;
      continue;
    }
    while (ptr < measuredIndices.length && measuredIndices[ptr] < i) {
      ptr++;
    }
    const prevIdx = ptr > 0 ? measuredIndices[ptr - 1] : null;
    const nextIdx = ptr < measuredIndices.length ? measuredIndices[ptr] : null;
    if (prevIdx !== null && nextIdx !== null) {
      const a = profile[prevIdx];
      const b = profile[nextIdx];
      const span = b.arcMm - a.arcMm;
      const frac = span > 1e-9 ? (profile[i].arcMm - a.arcMm) / span : (i - prevIdx) / (nextIdx - prevIdx);
      radiiMm[i] = a.radiusMm + (b.radiusMm - a.radiusMm) * Math.max(0, Math.min(1, frac));
    } else if (prevIdx !== null) {
      radiiMm[i] = profile[prevIdx].radiusMm;
    } else {
      radiiMm[i] = profile[nextIdx].radiusMm;
    }
  }
  return { radiiMm, usedNominalDisplayRadius: false };
}

function pointToSegment3(p, a, b) {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const abz = b[2] - a[2];
  const apx = p[0] - a[0];
  const apy = p[1] - a[1];
  const apz = p[2] - a[2];
  const ab2 = abx * abx + aby * aby + abz * abz;
  const t = ab2 < 1e-12 ? 0 : Math.max(0, Math.min(1, (apx * abx + apy * aby + apz * abz) / ab2));
  const closest = [a[0] + abx * t, a[1] + aby * t, a[2] + abz * t];
  return {
    dist: Math.hypot(p[0] - closest[0], p[1] - closest[1], p[2] - closest[2]),
    t,
    closest,
  };
}

/**
 * Compute exact 3D Euclidean clearance from a user-placed root apex landmark to the traced canal.
 * Wall clearance is computed strictly when local cortical wall radius was measured; otherwise
 * wall-clearance claims are withheld (`null`) and only centerline-to-apex distance is reported.
 */
export function computeRootApexClearance(profile, rootApexMm) {
  if (!isPoint3(rootApexMm) || !Array.isArray(profile) || profile.length < 2) {
    return null;
  }
  let bestDist = Infinity;
  let bestClosest = profile[0].pointMm;
  let bestArcMm = profile[0].arcMm;
  let bestRadiusMm = null;

  for (let i = 0; i < profile.length - 1; i++) {
    const a = profile[i];
    const b = profile[i + 1];
    const hit = pointToSegment3(rootApexMm, a.pointMm, b.pointMm);
    if (hit.dist < bestDist) {
      bestDist = hit.dist;
      bestClosest = hit.closest;
      bestArcMm = a.arcMm + (b.arcMm - a.arcMm) * hit.t;
      const aHasRadius = a.radiusMm !== null && Number.isFinite(a.radiusMm);
      const bHasRadius = b.radiusMm !== null && Number.isFinite(b.radiusMm);
      if (aHasRadius && bHasRadius) {
        bestRadiusMm = a.radiusMm + (b.radiusMm - a.radiusMm) * hit.t;
      } else if (hit.t <= 1e-6 && aHasRadius) {
        bestRadiusMm = a.radiusMm;
      } else if (hit.t >= 1 - 1e-6 && bHasRadius) {
        bestRadiusMm = b.radiusMm;
      } else {
        bestRadiusMm = null;
      }
    }
  }

  if (bestRadiusMm === null) {
    return {
      rootApexMm: roundPoint3(rootApexMm),
      closestCenterlineMm: roundPoint3(bestClosest),
      closestArcMm: round3(bestArcMm),
      centerlineDistanceMm: round3(bestDist),
      wallClearanceMm: null,
      localDiameterMm: null,
      proximityFlag: "wall-unmeasured",
    };
  }

  const wallClearanceMm = Math.max(0, bestDist - bestRadiusMm);
  let proximityFlag = "adequate-clearance";
  if (wallClearanceMm <= 0.5) {
    proximityFlag = "close-contact";
  } else if (wallClearanceMm < 2.0) {
    proximityFlag = "narrow-clearance";
  }

  return {
    rootApexMm: roundPoint3(rootApexMm),
    closestCenterlineMm: roundPoint3(bestClosest),
    closestArcMm: round3(bestArcMm),
    centerlineDistanceMm: round3(bestDist),
    wallClearanceMm: round3(wallClearanceMm),
    localDiameterMm: round3(bestRadiusMm * 2),
    proximityFlag,
  };
}

/**
 * Rasterize a 3D binary canal label mask in the volume's exact voxel grid using patient-space mm radii.
 */
export function rasterizeCanalMask(vol, profile, signal = null, radiiMm = null) {
  checkAbort(signal);
  const [nx, ny, nz] = vol.dims;
  const xy = nx * ny;
  const mask = new Uint8Array(nx * ny * nz);
  const maxSpacing = Math.max(vol.spacing[0], vol.spacing[1], vol.spacing[2]);
  let voxelCount = 0;

  for (let s = 0; s < profile.length - 1; s++) {
    if ((s & 7) === 0) checkAbort(signal);
    const a = profile[s];
    const b = profile[s + 1];
    const rA = radiiMm ? radiiMm[s] : (a.radiusMm ?? NOMINAL_DISPLAY_RADIUS_MM);
    const rB = radiiMm ? radiiMm[s + 1] : (b.radiusMm ?? NOMINAL_DISPLAY_RADIUS_MM);
    const pad = Math.max(rA, rB) + maxSpacing;

    const minX = Math.min(a.pointMm[0], b.pointMm[0]) - pad;
    const maxX = Math.max(a.pointMm[0], b.pointMm[0]) + pad;
    const minY = Math.min(a.pointMm[1], b.pointMm[1]) - pad;
    const maxY = Math.max(a.pointMm[1], b.pointMm[1]) + pad;
    const minZ = Math.min(a.pointMm[2], b.pointMm[2]) - pad;
    const maxZ = Math.max(a.pointMm[2], b.pointMm[2]) + pad;

    let iMin = nx - 1;
    let iMax = 0;
    let jMin = ny - 1;
    let jMax = 0;
    let kMin = nz - 1;
    let kMax = 0;
    for (const cx of [minX, maxX]) {
      for (const cy of [minY, maxY]) {
        for (const cz of [minZ, maxZ]) {
          const [fi, fj, fk] = worldToVoxel(vol.invAffine, cx, cy, cz);
          if (fi < iMin) iMin = fi;
          if (fi > iMax) iMax = fi;
          if (fj < jMin) jMin = fj;
          if (fj > jMax) jMax = fj;
          if (fk < kMin) kMin = fk;
          if (fk > kMax) kMax = fk;
        }
      }
    }

    const i0 = Math.max(0, Math.floor(iMin));
    const i1 = Math.min(nx - 1, Math.ceil(iMax));
    const j0 = Math.max(0, Math.floor(jMin));
    const j1 = Math.min(ny - 1, Math.ceil(jMax));
    const k0 = Math.max(0, Math.floor(kMin));
    const k1 = Math.min(nz - 1, Math.ceil(kMax));

    for (let k = k0; k <= k1; k++) {
      for (let j = j0; j <= j1; j++) {
        const rowBase = k * xy + j * nx;
        for (let i = i0; i <= i1; i++) {
          const idx = rowBase + i;
          if (mask[idx]) continue;
          const worldPt = voxelToWorld(vol.affine, i, j, k);
          const hit = pointToSegment3(worldPt, a.pointMm, b.pointMm);
          const localRadius = rA + (rB - rA) * hit.t;
          if (hit.dist <= localRadius) {
            mask[idx] = 1;
            voxelCount++;
          }
        }
      }
    }
  }

  return {
    mask,
    voxelCount,
    volumeMm3: round3(voxelCount * vol.voxelVolumeMm3),
  };
}

function assertSeedInVolume(vol, ptMm, label) {
  if (!isPoint3(ptMm)) {
    throw new Error(`Missing or invalid ${label} seed coordinates.`);
  }
  const [fi, fj, fk] = worldToVoxel(vol.invAffine, ptMm[0], ptMm[1], ptMm[2]);
  const [nx, ny, nz] = vol.dims;
  const margin = 1.5;
  if (
    fi < -margin ||
    fi > nx - 1 + margin ||
    fj < -margin ||
    fj > ny - 1 + margin ||
    fk < -margin ||
    fk > nz - 1 + margin
  ) {
    throw new Error(
      `${label} seed [${ptMm.map((v) => v.toFixed(1)).join(", ")}] mm lies outside the loaded CBCT volume bounds.`,
    );
  }
  return [fi, fj, fk];
}

/**
 * Full 3D mandibular canal tracing pipeline:
 * 1. Validate user-placed (or verified phantom) foramen seeds.
 * 2. Minimal-path tubular centerline tracing + lumen recentering + 1 mm arc-length resampling.
 * 3. Orthogonal radial half-maximum lumen diameter profiling.
 * 4. Optional 3D Euclidean root-apex clearance.
 * 5. Watertight capped binary STL and 3D binary NIfTI-1 (.nii.gz) mask export.
 */
export async function traceMandibularCanal(
  vol,
  {
    side = DEFAULTS.side,
    startMm,
    endMm,
    rootApexMm = null,
    targetIntensity = DEFAULTS.targetIntensity,
    stepMm = DEFAULTS.stepMm,
    marginMm = DEFAULT_SEARCH_MARGIN_MM,
    maxExpanded = undefined,
    signal = null,
    onProgress = null,
  } = {},
) {
  checkAbort(signal);
  if (!vol || !vol.dims || !vol.affine || !vol.invAffine || !vol.data) {
    throw new Error("A decoded 3D CBCT volume is required before tracing.");
  }
  if (!isPoint3(startMm) || !isPoint3(endMm)) {
    throw new Error(
      "Place both Mandibular Foramen (start) and Mental Foramen (end) seeds before tracing.",
    );
  }

  const startVox = assertSeedInVolume(vol, startMm, "Mandibular Foramen (start)");
  const endVox = assertSeedInVolume(vol, endMm, "Mental Foramen (end)");
  if (rootApexMm !== null && rootApexMm !== undefined) {
    assertSeedInVolume(vol, rootApexMm, "Root Apex");
  }

  const chordLengthMm = dist3(startMm, endMm);
  if (chordLengthMm < 2.0) {
    throw new Error(
      "Mandibular Foramen and Mental Foramen seeds must be at least 2.0 mm apart.",
    );
  }

  onProgress?.(0.15, "Tracing minimal-path tubular centerline…");
  const traceOptions = {
    targetIntensity,
    marginMm,
    signal,
  };
  if (Number.isFinite(maxExpanded)) {
    traceOptions.maxExpanded = maxExpanded;
  }
  const traced = traceTubularCenterline(vol, startVox, endVox, traceOptions);
  checkAbort(signal);

  if (!traced.reachedTarget) {
    const spacingLabel = vol.spacing.map((s) => s.toFixed(2)).join("×");
    throw new Error(
      `Could not trace a continuous canal path between the placed seeds within the search budget (${traced.expandedVoxels.toLocaleString()} / ${(traced.maxExpanded ?? traced.expandedVoxels).toLocaleString()} voxels at ${spacingLabel} mm spacing); verify both foramen seeds and target CBCT grey value.`,
    );
  }

  const rawPts = traced.pointsMm.map((p) => [...p]);
  if (rawPts.length >= 2) {
    rawPts[0] = [...startMm];
    rawPts[rawPts.length - 1] = [...endMm];
  }

  onProgress?.(0.4, "Recentering centerline inside canal lumen…");
  let prevFrameU = null;
  const recentered = rawPts.map((pt, idx) => {
    if (idx === 0 || idx === rawPts.length - 1) return pt;
    const tangent = norm3(sub3(rawPts[idx + 1], rawPts[idx - 1]));
    const { u, v } = buildOrthoFrame(tangent, prevFrameU);
    prevFrameU = u;
    return recenterLumenPoint(vol, pt, u, v, targetIntensity);
  });

  // Gentle single smoothing pass while pinning start and end foramen seeds.
  const smoothed = recentered.map((pt, idx) => {
    if (idx === 0 || idx === recentered.length - 1) return pt;
    const a = recentered[idx - 1];
    const c = recentered[idx + 1];
    return [
      0.25 * a[0] + 0.5 * pt[0] + 0.25 * c[0],
      0.25 * a[1] + 0.5 * pt[1] + 0.25 * c[1],
      0.25 * a[2] + 0.5 * pt[2] + 0.25 * c[2],
    ];
  });

  const { samples, totalLengthMm } = resampleArchSpline3d(smoothed, stepMm);
  checkAbort(signal);

  onProgress?.(0.58, "Profiling orthogonal canal diameter at 1 mm intervals…");
  let profilePrevU = null;
  const profile = [];
  let minDiameterMm = Infinity;
  let maxDiameterMm = -Infinity;
  let sumDiameterMm = 0;
  let measuredStationCount = 0;
  let unmeasuredStationCount = 0;
  let goodQualitySamples = 0;
  let lowestZMm = Infinity;
  let lowestZPointMm = samples[0].point;
  let lowestZArcMm = 0;

  for (let i = 0; i < samples.length; i++) {
    if ((i & 7) === 0) checkAbort(signal);
    const s = samples[i];
    const { u, v } = buildOrthoFrame(s.tangent, profilePrevU);
    profilePrevU = u;
    const est = estimateRadialDiameter(vol, s.point, u, v, targetIntensity);
    if (est.diameterMm !== null && Number.isFinite(est.diameterMm)) {
      measuredStationCount++;
      if (est.diameterMm < minDiameterMm) minDiameterMm = est.diameterMm;
      if (est.diameterMm > maxDiameterMm) maxDiameterMm = est.diameterMm;
      sumDiameterMm += est.diameterMm;
    } else {
      unmeasuredStationCount++;
    }
    if (est.quality === "good") goodQualitySamples++;
    if (s.point[2] < lowestZMm) {
      lowestZMm = s.point[2];
      lowestZPointMm = s.point;
      lowestZArcMm = s.arcMm;
    }
    profile.push({
      index: i,
      arcMm: round3(s.arcMm),
      pointMm: roundPoint3(s.point),
      diameterMm: est.diameterMm !== null ? round3(est.diameterMm) : null,
      radiusMm: est.radiusMm !== null ? round3(est.radiusMm) : null,
      lumenGreyValue: Math.round(est.lumenGreyValue),
      wallRays: est.wallRays,
      quality: est.quality,
    });
  }

  const hasMeasuredDiameter = measuredStationCount > 0;
  const meanDiameterMm = hasMeasuredDiameter ? sumDiameterMm / measuredStationCount : null;
  const { radiiMm: displayRadiiMm, usedNominalDisplayRadius } = resolveDisplayRadii(profile);
  const rootApex = rootApexMm ? computeRootApexClearance(profile, rootApexMm) : null;

  onProgress?.(0.74, "Rasterizing 3D binary canal mask…");
  const { mask, voxelCount, volumeMm3 } = rasterizeCanalMask(
    vol,
    profile,
    signal,
    displayRadiiMm,
  );
  checkAbort(signal);

  onProgress?.(0.84, "Generating watertight binary STL mesh…");
  const pointsForMesh = profile.map((p) => p.pointMm);
  const { stlBytes, triangleCount } = tubeToBinaryStl(pointsForMesh, displayRadiiMm, {
    radialSegments: 16,
    headerText: `Neurodesk Mandibular Canal (${side}, RAS mm)`,
  });
  checkAbort(signal);

  onProgress?.(0.92, "Encoding 3D binary NIfTI mask (.nii.gz)…");
  const maskNiftiGzBytes = await encodeNiftiGz({
    dims: vol.dims,
    affine: vol.affine,
    data: mask,
    datatype: "UINT8",
    descrip: `Mandibular Canal Mask (${side}, ${APP.version})`,
  });
  checkAbort(signal);

  const warnings = [...(vol.warnings || [])];
  if (measuredStationCount === 0) {
    warnings.push(
      `Cortical wall contrast was insufficient (<${WALL_CONTRAST_MIN_GREY} CBCT grey-value delta) at all ${profile.length} stations; canal diameter statistics and wall-clearance claims are withheld, and a nominal ${NOMINAL_DISPLAY_RADIUS_MM.toFixed(1)} mm display tube radius is used for visualization only.`,
    );
  } else if (unmeasuredStationCount > 0) {
    warnings.push(
      `${unmeasuredStationCount} of ${profile.length} centerline stations had insufficient cortical wall contrast (<${WALL_CONTRAST_MIN_GREY} CBCT grey-value delta) and were excluded from diameter statistics (display tube radius interpolated from measured neighbors).`,
    );
  }

  const summary = {
    side,
    lengthMm: round3(totalLengthMm),
    chordLengthMm: round3(chordLengthMm),
    tortuosity: round3(totalLengthMm / Math.max(1e-6, chordLengthMm)),
    minDiameterMm: hasMeasuredDiameter ? round3(minDiameterMm) : null,
    meanDiameterMm: hasMeasuredDiameter ? round3(meanDiameterMm) : null,
    maxDiameterMm: hasMeasuredDiameter ? round3(maxDiameterMm) : null,
    lowestZMm: round3(lowestZMm),
    lowestZPointMm: roundPoint3(lowestZPointMm),
    lowestZArcMm: round3(lowestZArcMm),
    sampleCount: profile.length,
    measuredStationCount,
    unmeasuredStationCount,
    goodQualitySamples,
    weakWallSamples: unmeasuredStationCount,
    nominalDisplayRadiusMm: usedNominalDisplayRadius ? NOMINAL_DISPLAY_RADIUS_MM : null,
    expandedVoxels: traced.expandedVoxels,
    maskVoxelCount: voxelCount,
    maskVolumeMm3: volumeMm3,
    stlTriangleCount: triangleCount,
    coordinateSystem: "scanner-RAS-mm",
    intensityScale: "relative-cbct-grey-value",
    rootApex,
  };

  return {
    disclaimer: APP.disclaimer,
    side,
    targetIntensity,
    stepMm,
    seeds: {
      startMm: roundPoint3(startMm),
      endMm: roundPoint3(endMm),
      rootApexMm: rootApexMm ? roundPoint3(rootApexMm) : null,
    },
    summary,
    profile,
    warnings,
    mask,
    stlBytes,
    maskNiftiGzBytes,
  };
}
