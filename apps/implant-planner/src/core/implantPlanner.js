// Pure 3D CBCT virtual dental implant planning engine.
// All measurements are computed in patient-space millimetres (mm) using the NIfTI affine.
// DOM-free so it runs identically in the Web Worker and Node unit tests.
import { describeTooth, formatTooth } from "@neurodesk/dental-core/notation";
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";
import {
  add3,
  cross3,
  dist3,
  dot3,
  extractObliqueSlice,
  extractOrthoSlice,
  norm3,
  sampleVolumeWorld,
  scale3,
  sub3,
  tubeToBinaryStl,
  voxelToWorld,
  worldToVoxel,
} from "@neurodesk/dental-core/volume3d";

export const SAFETY_MARGIN_ADEQUATE_MM = 2.0;
export const SAFETY_MARGIN_CAUTION_MM = 1.0;
export const MIN_BUCCAL_WALL_MM = 2.0;
export const MIN_LINGUAL_WALL_MM = 1.0;
export const RIDGE_WIDTH_MARGIN_MM = MIN_BUCCAL_WALL_MM + MIN_LINGUAL_WALL_MM;
export const MIN_DARK_LUMEN_GAP_MM = 1.5;
const AIR_GAP_THRESHOLD = -500;

export const CBCT_GREY_VALUE_NOTE =
  "CBCT grey values are relative, scanner-dependent intensity units and are not calibrated Hounsfield Units (Tyndall et al. 2012; Benavides et al. 2012).";

export const CLINICAL_CLEARANCE_NOTE =
  "Geometric CBCT distance to the marked superior canal wall / sinus floor point only (Greenstein & Tarnow 2006 >= 2.0 mm reference margin); not a surgical guide or clinical diagnosis.";

export const COORDINATE_FRAME_NOTE =
  "Vertical reference axis aligns with scanner ±Z (not an anatomical occlusal plane); exported binary STL coordinates are in scanner RAS mm.";

export function formatClearanceStatusLabel(status) {
  switch (status) {
    case "adequate":
      return ">= 2.0 mm wall clearance";
    case "caution":
      return "1.0–2.0 mm wall clearance";
    case "violation":
      return "< 1.0 mm wall clearance / contact";
    case "not-marked":
    default:
      return "Wall point not marked";
  }
}

const HISTOGRAM_EDGES = Object.freeze([-250, 0, 250, 500, 750, 1000, 1250, 1500, 1750]);

function roundVal(val, decimals = 3) {
  return Number.isFinite(val) ? Number(val.toFixed(decimals)) : null;
}

function isFinitePoint3(pt) {
  return (
    Array.isArray(pt) &&
    pt.length === 3 &&
    Number.isFinite(pt[0]) &&
    Number.isFinite(pt[1]) &&
    Number.isFinite(pt[2])
  );
}

function volumeWorldCenter(volume) {
  const [nx, ny, nz] = volume.dims;
  return voxelToWorld(volume.affine, (nx - 1) * 0.5, (ny - 1) * 0.5, (nz - 1) * 0.5);
}

function quantileSorted(sorted, q) {
  if (!sorted.length) return null;
  const pos = Math.max(0, Math.min(sorted.length - 1, q * (sorted.length - 1)));
  const lo = Math.floor(pos);
  const hi = Math.min(sorted.length - 1, lo + 1);
  const frac = pos - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

/**
 * Estimate the local anatomical ridge frame { buccalDir, mesialDir, apicalBase } at crestMm.
 * Uses local axial bone PCA around the crest so the cross-section sits strictly perpendicular
 * to the alveolar ridge, oriented outward away from the jaw arch interior.
 */
export function estimateLocalRidgeFrame(volume, crestMm, toothInfo, boneThreshold = 250) {
  const apicalBase = toothInfo.arch === "upper" ? [0, 0, 1] : [0, 0, -1];
  const worldCenter = volumeWorldCenter(volume);

  // Estimate arch interior centroid from bone voxels in an axial slice ~4 mm apical to crest.
  const refPoint = add3(crestMm, scale3(apicalBase, 4.0));
  const refVox = worldToVoxel(volume.invAffine, refPoint[0], refPoint[1], refPoint[2]);
  const [nx, ny, nz] = volume.dims;
  const kRef = Math.max(0, Math.min(nz - 1, Math.round(refVox[2])));
  const xy = nx * ny;
  let sumX = 0;
  let sumY = 0;
  let boneCount = 0;
  for (let j = 0; j < ny; j += 2) {
    const rowBase = kRef * xy + j * nx;
    for (let i = 0; i < nx; i += 2) {
      if (volume.data[rowBase + i] >= boneThreshold) {
        const w = voxelToWorld(volume.affine, i, j, kRef);
        sumX += w[0];
        sumY += w[1];
        boneCount++;
      }
    }
  }
  const archCenterMm =
    boneCount >= 20
      ? [sumX / boneCount, sumY / boneCount, refPoint[2]]
      : [worldCenter[0], worldCenter[1], refPoint[2]];

  // Local 2D bone PCA in a +/-10 mm axial window across depths 2, 4, 6 mm apical to crest.
  const pts = [];
  let mx = 0;
  let my = 0;
  const depths = [2, 4, 6];
  for (const depth of depths) {
    const zSample = crestMm[2] + apicalBase[2] * depth;
    for (let dy = -10; dy <= 10; dy += 1.0) {
      for (let dx = -10; dx <= 10; dx += 1.0) {
        if (dx * dx + dy * dy > 100) continue;
        const val = sampleVolumeWorld(volume, crestMm[0] + dx, crestMm[1] + dy, zSample, -1000);
        if (val >= boneThreshold) {
          pts.push([dx, dy]);
          mx += dx;
          my += dy;
        }
      }
    }
  }

  let bx = crestMm[0] - archCenterMm[0];
  let by = crestMm[1] - archCenterMm[1];
  let method = "radial-fallback";

  if (pts.length >= 15) {
    mx /= pts.length;
    my /= pts.length;
    let cxx = 0;
    let cxy = 0;
    let cyy = 0;
    for (let i = 0; i < pts.length; i++) {
      const dx = pts[i][0] - mx;
      const dy = pts[i][1] - my;
      cxx += dx * dx;
      cxy += dx * dy;
      cyy += dy * dy;
    }
    const tr = cxx + cyy;
    const disc = Math.sqrt(Math.max(0, (cxx - cyy) * (cxx - cyy) + 4 * cxy * cxy));
    const l1 = 0.5 * (tr + disc);
    const l2 = 0.5 * (tr - disc);
    if (l2 > 1e-4 && l1 / l2 >= 1.25) {
      // Major eigenvector (along ridge tangent)
      const angle = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
      const tx = Math.cos(angle);
      const ty = Math.sin(angle);
      // Perpendicular minor eigenvector (buccal-lingual normal)
      bx = -ty;
      by = tx;
      method = "local-bone-pca";
    }
  }

  const radialX = crestMm[0] - archCenterMm[0];
  const radialY = crestMm[1] - archCenterMm[1];
  const radialLen = Math.hypot(radialX, radialY);
  let bLen = Math.hypot(bx, by);
  if (bLen < 1e-6) {
    bx = toothInfo.side === "right" ? 1 : -1;
    by = 0;
    bLen = 1;
    method = "canonical-fallback";
  }
  bx /= bLen;
  by /= bLen;

  // Orient buccal vector outward from jaw arch interior (or by quadrant side if centered).
  if (radialLen >= 4.0) {
    if (bx * radialX + by * radialY < 0) {
      bx = -bx;
      by = -by;
    }
  } else {
    const expectedSignX = toothInfo.side === "right" ? 1 : -1;
    if (bx * expectedSignX < 0) {
      bx = -bx;
      by = -by;
    }
  }

  const buccalDir = norm3([bx, by, 0]);
  const mesialDir = norm3(cross3(apicalBase, buccalDir));

  return {
    buccalDir,
    mesialDir,
    apicalBase,
    archCenterMm,
    method,
  };
}

/**
 * Compute 3D virtual implant pose from crest entry, local ridge frame, and angulation/size parameters.
 */
export function computeImplantPose({
  crestMm,
  frame,
  diameterMm,
  lengthMm,
  taperRatio,
  buccolingualTiltDeg,
  mesiodistalTiltDeg,
  subcrestalDepthMm,
}) {
  const blRad = (buccolingualTiltDeg * Math.PI) / 180;
  const mdRad = (mesiodistalTiltDeg * Math.PI) / 180;

  const axis1 = add3(
    scale3(frame.apicalBase, Math.cos(blRad)),
    scale3(frame.buccalDir, Math.sin(blRad)),
  );
  const implantAxis = norm3(
    add3(scale3(axis1, Math.cos(mdRad)), scale3(frame.mesialDir, Math.sin(mdRad))),
  );
  const buccalPerp = norm3(
    sub3(frame.buccalDir, scale3(implantAxis, dot3(frame.buccalDir, implantAxis))),
  );
  const mesialPerp = norm3(cross3(implantAxis, buccalPerp));

  const platformMm = add3(crestMm, scale3(implantAxis, subcrestalDepthMm));
  const apexMm = add3(platformMm, scale3(implantAxis, lengthMm));
  const coronalRadiusMm = diameterMm * 0.5;
  const apicalRadiusMm = coronalRadiusMm * taperRatio;

  return {
    crestMm: [...crestMm],
    platformMm,
    apexMm,
    implantAxis,
    buccalPerp,
    mesialPerp,
    diameterMm,
    lengthMm,
    taperRatio,
    subcrestalDepthMm,
    buccolingualTiltDeg,
    mesiodistalTiltDeg,
    coronalRadiusMm,
    apicalRadiusMm,
  };
}

function closestPointOnSegment2d(pr, ps, ar, as, br, bs) {
  const dr = br - ar;
  const ds = bs - as;
  const len2 = dr * dr + ds * ds;
  const t = len2 < 1e-12 ? 0 : Math.max(0, Math.min(1, ((pr - ar) * dr + (ps - as) * ds) / len2));
  const cr = ar + dr * t;
  const cs = as + ds * t;
  return {
    dist: Math.hypot(pr - cr, ps - cs),
    r: cr,
    s: cs,
  };
}

/**
 * Exact 3D Euclidean distance from a 3D point (e.g. mandibular canal or sinus landmark)
 * to a solid tapered circular frustum (coronal cap r0 at platformMm, apical cap r1 at apexMm).
 */
export function pointToFrustumDistance(pointMm, platformMm, apexMm, coronalRadiusMm, apicalRadiusMm) {
  const axisVec = sub3(apexMm, platformMm);
  const lengthMm = Math.hypot(axisVec[0], axisVec[1], axisVec[2]);
  if (lengthMm < 1e-9) {
    const d = dist3(pointMm, platformMm);
    return {
      clearanceMm: Math.max(0, d - coronalRadiusMm),
      signedClearanceMm: d - coronalRadiusMm,
      intersects: d <= coronalRadiusMm,
      closestRegion: d <= coronalRadiusMm ? "interior" : "coronal-cap",
      closestImplantPointMm: [...platformMm],
      apexToHazardMm: d,
    };
  }
  const u = scale3(axisVec, 1 / lengthMm);
  const rel = sub3(pointMm, platformMm);
  const s = dot3(rel, u);
  const radVec = sub3(rel, scale3(u, s));
  const r = Math.hypot(radVec[0], radVec[1], radVec[2]);
  const radDir = r > 1e-9 ? scale3(radVec, 1 / r) : norm3(cross3(u, Math.abs(u[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]));

  const r0 = coronalRadiusMm;
  const r1 = apicalRadiusMm;
  const frac = Math.max(0, Math.min(1, s / lengthMm));
  const radiusAtS = r0 + (r1 - r0) * frac;
  const intersects = s >= 0 && s <= lengthMm && r <= radiusAtS;

  const candCoronal = closestPointOnSegment2d(r, s, 0, 0, r0, 0);
  const candApical = closestPointOnSegment2d(r, s, 0, lengthMm, r1, lengthMm);
  const candWall = closestPointOnSegment2d(r, s, r0, 0, r1, lengthMm);

  let best = candApical;
  let closestRegion = "apical-cap";
  if (candWall.dist < best.dist) {
    best = candWall;
    closestRegion = "lateral-wall";
  }
  if (candCoronal.dist < best.dist) {
    best = candCoronal;
    closestRegion = "coronal-cap";
  }

  const closestImplantPointMm = add3(
    add3(platformMm, scale3(u, best.s)),
    scale3(radDir, best.r),
  );
  const signedClearanceMm = intersects ? -best.dist : best.dist;

  return {
    clearanceMm: intersects ? 0 : best.dist,
    signedClearanceMm,
    intersects,
    closestRegion: intersects ? "interior" : closestRegion,
    closestImplantPointMm,
    apexToHazardMm: dist3(apexMm, pointMm),
  };
}

/**
 * Classify 3D wall clearance against Greenstein & Tarnow (2006) >= 2.0 mm reference margin.
 */
export function classifySafetyMargin(clearanceMm) {
  if (!Number.isFinite(clearanceMm)) return "not-marked";
  if (clearanceMm >= SAFETY_MARGIN_ADEQUATE_MM) return "adequate";
  if (clearanceMm >= SAFETY_MARGIN_CAUTION_MM) return "caution";
  return "violation";
}

/**
 * Measure the alveolar bone span along `dirMm` centered at `centerMm` (sub-step interpolated)
 * using the outermost buccal and lingual cortical borders within a +/-12 mm search band.
 * Spans enclosed low-density cancellous marrow (or interior canal lumen) between the buccal
 * and lingual cortices without bridging exterior air spaces (< -500).
 * Returns signed lingualEdgeMm (negative in -dirMm) and buccalEdgeMm (positive in +dirMm).
 */
export function measureBoneSpanAlongLine(volume, centerMm, dirMm, boneThreshold, maxScanMm = 12) {
  const step = 0.2;
  const count = Math.floor((2 * maxScanMm) / step) + 1;
  const ts = new Float32Array(count);
  const vals = new Float32Array(count);
  const isBone = new Uint8Array(count);
  const airCutoff = Math.min(AIR_GAP_THRESHOLD, boneThreshold - 300);

  for (let idx = 0; idx < count; idx++) {
    const t = -maxScanMm + idx * step;
    ts[idx] = t;
    const p = add3(centerMm, scale3(dirMm, t));
    const v = sampleVolumeWorld(volume, p[0], p[1], p[2], -1000);
    vals[idx] = v;
    isBone[idx] = v >= boneThreshold ? 1 : 0;
  }

  // Extract raw contiguous cortical/bone intervals
  const rawIntervals = [];
  let startIdx = -1;
  for (let idx = 0; idx < count; idx++) {
    if (isBone[idx] && startIdx === -1) {
      startIdx = idx;
    } else if (!isBone[idx] && startIdx !== -1) {
      rawIntervals.push([startIdx, idx - 1]);
      startIdx = -1;
    }
  }
  if (startIdx !== -1) {
    rawIntervals.push([startIdx, count - 1]);
  }
  if (!rawIntervals.length) {
    return { valid: false, lingualEdgeMm: 0, buccalEdgeMm: 0, widthMm: 0 };
  }

  // Span enclosed cancellous marrow (or internal lumen) between buccal and lingual cortices,
  // while refusing to bridge across exterior air spaces (vals < airCutoff).
  const merged = [rawIntervals[0]];
  for (let i = 1; i < rawIntervals.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = rawIntervals[i];
    let hasExteriorAir = false;
    for (let k = prev[1] + 1; k < curr[0]; k++) {
      if (vals[k] < airCutoff) {
        hasExteriorAir = true;
        break;
      }
    }
    if (!hasExteriorAir) {
      prev[1] = curr[1];
    } else {
      merged.push(curr);
    }
  }

  // Pick the bone interval containing t=0, or nearest to t=0 within 5 mm
  let chosen = null;
  let bestDist = Infinity;
  for (const seg of merged) {
    const tLo = ts[seg[0]];
    const tHi = ts[seg[1]];
    if (tLo <= 0 && tHi >= 0) {
      chosen = seg;
      bestDist = 0;
      break;
    }
    const d = Math.min(Math.abs(tLo), Math.abs(tHi));
    if (d < bestDist) {
      bestDist = d;
      chosen = seg;
    }
  }
  if (!chosen || bestDist > 5.0) {
    return { valid: false, lingualEdgeMm: 0, buccalEdgeMm: 0, widthMm: 0 };
  }

  // Sub-step linear interpolation at outer lingual and buccal cortical borders
  let lingualEdgeMm = ts[chosen[0]];
  if (chosen[0] > 0) {
    const vOut = vals[chosen[0] - 1];
    const vIn = vals[chosen[0]];
    const denom = vIn - vOut;
    if (Math.abs(denom) > 1e-6) {
      const frac = Math.max(0, Math.min(1, (boneThreshold - vOut) / denom));
      lingualEdgeMm = ts[chosen[0] - 1] + frac * step;
    }
  }

  let buccalEdgeMm = ts[chosen[1]];
  if (chosen[1] < count - 1) {
    const vIn = vals[chosen[1]];
    const vOut = vals[chosen[1] + 1];
    const denom = vIn - vOut;
    if (Math.abs(denom) > 1e-6) {
      const frac = Math.max(0, Math.min(1, (vIn - boneThreshold) / denom));
      buccalEdgeMm = ts[chosen[1]] + frac * step;
    }
  }

  return {
    valid: true,
    lingualEdgeMm,
    buccalEdgeMm,
    widthMm: Math.max(0, buccalEdgeMm - lingualEdgeMm),
  };
}

/**
 * Measure alveolar ridge widths at 1 mm, 3 mm, and 5 mm apical to crest,
 * and available ridge height along the implant axis.
 * Stops available ridge height at the first interior dark lumen (>= 1.5 mm dark gap,
 * such as the mandibular canal or maxillary sinus) or at the inferior cortical border,
 * while spanning enclosed low-density cancellous marrow between crest and basal cortices.
 */
export function measureRidgeDimensions(volume, crestMm, frame, implantAxis, boneThreshold = 250) {
  const levels = [1, 3, 5];
  const widthProfiles = [];
  for (const depthMm of levels) {
    const center = add3(crestMm, scale3(frame.apicalBase, depthMm));
    const span = measureBoneSpanAlongLine(volume, center, frame.buccalDir, boneThreshold);
    widthProfiles.push({
      depthMm,
      centerMm: center,
      lingualEdgeMm: span.lingualEdgeMm,
      buccalEdgeMm: span.buccalEdgeMm,
      widthMm: span.widthMm,
      valid: span.valid,
    });
  }

  // Available ridge height along implantAxis without bridging >= 1.5 mm dark lumens
  const step = 0.25;
  const sMin = -2.0;
  const sMax = 35.0;
  const nSteps = Math.floor((sMax - sMin) / step) + 1;
  const sVals = new Float32Array(nSteps);
  const intensities = new Float32Array(nSteps);
  const inBone = new Uint8Array(nSteps);
  const darkThreshold = Math.min(50, boneThreshold - 150);

  for (let i = 0; i < nSteps; i++) {
    const s = sMin + i * step;
    sVals[i] = s;
    const p = add3(crestMm, scale3(implantAxis, s));
    const v = sampleVolumeWorld(volume, p[0], p[1], p[2], -1000);
    intensities[i] = v;
    inBone[i] = v >= boneThreshold ? 1 : 0;
  }

  // Locate crest bone entry run near s = 0 (starting <= 4 mm and ending >= 0 mm)
  let crestRunStart = -1;
  let i = 0;
  while (i < nSteps) {
    if (inBone[i]) {
      const rStart = i;
      while (i + 1 < nSteps && inBone[i + 1]) i++;
      const rEnd = i;
      if (sVals[rEnd] >= 0 && sVals[rStart] <= 4.0) {
        crestRunStart = rStart;
        break;
      }
    }
    i++;
  }

  let ridgeHeightMm = 0;
  let stoppedAtInteriorLumen = false;

  if (crestRunStart !== -1) {
    let sStart = Math.max(0, sVals[crestRunStart]);
    if (crestRunStart > 0 && sVals[crestRunStart] > 0) {
      const vOut = intensities[crestRunStart - 1];
      const vIn = intensities[crestRunStart];
      if (Math.abs(vIn - vOut) > 1e-6) {
        const frac = Math.max(0, Math.min(1, (boneThreshold - vOut) / (vIn - vOut)));
        sStart = Math.max(0, sVals[crestRunStart - 1] + frac * step);
      }
    }

    const zeroIdx = Math.max(0, Math.round((0 - sMin) / step));
    const scanStart = Math.max(crestRunStart, zeroIdx);
    let lastBoneIdx = scanStart;
    let darkRunStart = -1;
    let stopIdx = nSteps;
    let stoppedAtDark = false;

    for (let idx = scanStart; idx < nSteps; idx++) {
      if (inBone[idx]) {
        lastBoneIdx = idx;
        darkRunStart = -1;
      } else if (intensities[idx] < darkThreshold) {
        if (darkRunStart === -1) darkRunStart = idx;
        if ((idx - darkRunStart) * step >= MIN_DARK_LUMEN_GAP_MM) {
          stopIdx = darkRunStart;
          stoppedAtDark = true;
          break;
        }
      } else {
        // Intermediate intensity (possible low-density cancellous marrow)
        darkRunStart = -1;
      }
    }

    // Check whether bone resumes further apically past the dark run (indicating an interior lumen)
    if (stoppedAtDark) {
      for (let j = stopIdx + 1; j < nSteps; j++) {
        if (inBone[j]) {
          stoppedAtInteriorLumen = true;
          break;
        }
      }
    }

    // Compute end of available bone before stopIdx
    const boneProximitySteps = Math.round(1.0 / step);
    let sEnd = sVals[lastBoneIdx];
    const hasTrailingMarrow = stoppedAtDark && stopIdx - lastBoneIdx > boneProximitySteps && stopIdx > 0;
    let marrowEnclosed = false;
    if (hasTrailingMarrow) {
      const probeS = sVals[stopIdx - 1];
      const probePt = add3(crestMm, scale3(implantAxis, probeS));
      const probeSpan = measureBoneSpanAlongLine(volume, probePt, frame.buccalDir, boneThreshold);
      marrowEnclosed = probeSpan.valid && probeSpan.lingualEdgeMm < 0 && probeSpan.buccalEdgeMm > 0;
    }

    if (hasTrailingMarrow && marrowEnclosed) {
      // Enclosed cancellous marrow reached an interior dark lumen without a thick superior roof
      sEnd = sVals[stopIdx];
      const vIn = intensities[stopIdx - 1];
      const vOut = intensities[stopIdx];
      if (Math.abs(vIn - vOut) > 1e-6) {
        const frac = Math.max(0, Math.min(1, (vIn - darkThreshold) / (vIn - vOut)));
        sEnd = sVals[stopIdx - 1] + frac * step;
      }
    } else if (lastBoneIdx < nSteps - 1) {
      const vIn = intensities[lastBoneIdx];
      const vOut = intensities[lastBoneIdx + 1];
      if (Math.abs(vIn - vOut) > 1e-6) {
        const frac = Math.max(0, Math.min(1, (vIn - boneThreshold) / (vIn - vOut)));
        sEnd = sVals[lastBoneIdx] + frac * step;
      }
    }

    ridgeHeightMm = Math.max(0, sEnd - sStart);
  }

  return {
    width1Mm: widthProfiles[0].widthMm,
    width3Mm: widthProfiles[1].widthMm,
    width5Mm: widthProfiles[2].widthMm,
    ridgeHeightMm,
    stoppedAtInteriorLumen,
    profiles: widthProfiles,
  };
}

/**
 * Compute minimum buccal and lingual residual bone wall thickness around the virtual implant,
 * measured from the implant outer surface to the outermost buccal and lingual cortical borders.
 */
export function measureResidualBoneWalls(volume, pose, boneThreshold = 250) {
  const stationCount = Math.max(8, Math.round(pose.lengthMm / 0.5) + 1);
  let minBuccalWallMm = Infinity;
  let minLingualWallMm = Infinity;
  let minBuccalDepthMm = 0;
  let minLingualDepthMm = 0;
  const stations = [];

  for (let i = 0; i < stationCount; i++) {
    const frac = i / (stationCount - 1);
    const s = frac * pose.lengthMm;
    const center = add3(pose.platformMm, scale3(pose.implantAxis, s));
    const rImpl = pose.coronalRadiusMm + (pose.apicalRadiusMm - pose.coronalRadiusMm) * frac;
    const span = measureBoneSpanAlongLine(volume, center, pose.buccalPerp, boneThreshold);
    const buccalWallMm = span.valid ? span.buccalEdgeMm - rImpl : -rImpl;
    const lingualWallMm = span.valid ? -span.lingualEdgeMm - rImpl : -rImpl;

    stations.push({
      depthFromPlatformMm: s,
      implantRadiusMm: rImpl,
      buccalWallMm,
      lingualWallMm,
    });

    if (buccalWallMm < minBuccalWallMm) {
      minBuccalWallMm = buccalWallMm;
      minBuccalDepthMm = s;
    }
    if (lingualWallMm < minLingualWallMm) {
      minLingualWallMm = lingualWallMm;
      minLingualDepthMm = s;
    }
  }

  const buccalStatus =
    minBuccalWallMm < MIN_LINGUAL_WALL_MM
      ? "violation"
      : minBuccalWallMm < MIN_BUCCAL_WALL_MM
        ? "caution"
        : "adequate";
  const lingualStatus =
    minLingualWallMm < MIN_LINGUAL_WALL_MM
      ? "violation"
      : "adequate";

  return {
    minBuccalWallMm,
    minLingualWallMm,
    minBuccalDepthMm,
    minLingualDepthMm,
    buccalStatus,
    lingualStatus,
    buccalWarning: minBuccalWallMm < MIN_BUCCAL_WALL_MM,
    lingualWarning: minLingualWallMm < MIN_LINGUAL_WALL_MM,
    stations,
  };
}

/**
 * Sample relative CBCT grey values within the virtual implant envelope and summarize distribution.
 */
export function samplePeriImplantGreyValues(volume, pose) {
  const stepMm = 0.5;
  const samples = [];
  const axialSteps = Math.max(4, Math.round(pose.lengthMm / stepMm));

  for (let a = 0; a <= axialSteps; a++) {
    const frac = a / axialSteps;
    const s = frac * pose.lengthMm;
    const rMax = pose.coronalRadiusMm + (pose.apicalRadiusMm - pose.coronalRadiusMm) * frac;
    const c = add3(pose.platformMm, scale3(pose.implantAxis, s));
    const rSteps = Math.ceil(rMax / stepMm);
    for (let iu = -rSteps; iu <= rSteps; iu++) {
      const du = iu * stepMm;
      for (let iv = -rSteps; iv <= rSteps; iv++) {
        const dv = iv * stepMm;
        if (du * du + dv * dv > rMax * rMax + 1e-6) continue;
        const px = c[0] + pose.buccalPerp[0] * du + pose.mesialPerp[0] * dv;
        const py = c[1] + pose.buccalPerp[1] * du + pose.mesialPerp[1] * dv;
        const pz = c[2] + pose.buccalPerp[2] * du + pose.mesialPerp[2] * dv;
        const v = sampleVolumeWorld(volume, px, py, pz, Number.NaN);
        if (Number.isFinite(v)) {
          samples.push(v);
        }
      }
    }
  }

  samples.sort((a, b) => a - b);
  const n = samples.length;
  let mean = 0;
  let sd = 0;
  if (n > 0) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += samples[i];
    mean = sum / n;
    let varSum = 0;
    for (let i = 0; i < n; i++) {
      const d = samples[i] - mean;
      varSum += d * d;
    }
    sd = Math.sqrt(varSum / n);
  }

  // Build fixed clinical CBCT grey-value histogram bins
  const binCounts = new Int32Array(HISTOGRAM_EDGES.length + 1);
  for (let i = 0; i < n; i++) {
    const v = samples[i];
    let bin = HISTOGRAM_EDGES.length;
    for (let e = 0; e < HISTOGRAM_EDGES.length; e++) {
      if (v < HISTOGRAM_EDGES[e]) {
        bin = e;
        break;
      }
    }
    binCounts[bin]++;
  }

  const histogram = [];
  for (let b = 0; b < binCounts.length; b++) {
    const lo = b === 0 ? null : HISTOGRAM_EDGES[b - 1];
    const hi = b === HISTOGRAM_EDGES.length ? null : HISTOGRAM_EDGES[b];
    const label =
      lo === null ? `< ${hi}` : hi === null ? `≥ ${lo}` : `${lo} to ${hi}`;
    histogram.push({
      min: lo,
      max: hi,
      label,
      count: binCounts[b],
      fraction: n > 0 ? Number((binCounts[b] / n).toFixed(4)) : 0,
    });
  }

  return {
    sampleCount: n,
    mean,
    sd,
    min: n > 0 ? samples[0] : null,
    max: n > 0 ? samples[n - 1] : null,
    p10: quantileSorted(samples, 0.1),
    p50: quantileSorted(samples, 0.5),
    p90: quantileSorted(samples, 0.9),
    histogram,
    calibratedHu: false,
    note: CBCT_GREY_VALUE_NOTE,
  };
}

/**
 * Build a closed, capped, outward-wound binary STL mesh of the tapered/cylindrical
 * virtual implant in scanner RAS millimetres (mm).
 */
export function buildImplantMeshStl(pose, { toothFdi = "46", radialSegments = 24 } = {}) {
  const ringCount = 12;
  const pointsMm = [];
  const radiiMm = [];
  for (let i = 0; i < ringCount; i++) {
    const frac = i / (ringCount - 1);
    pointsMm.push(add3(pose.platformMm, scale3(pose.implantAxis, frac * pose.lengthMm)));
    radiiMm.push(pose.coronalRadiusMm + (pose.apicalRadiusMm - pose.coronalRadiusMm) * frac);
  }
  const headerText = `Neurodesk Virtual Implant FDI ${toothFdi} ${pose.diameterMm.toFixed(1)}x${pose.lengthMm.toFixed(1)}mm (RAS mm)`;
  return tubeToBinaryStl(pointsMm, radiiMm, { radialSegments, headerText });
}

/**
 * Extract the perpendicular buccal-lingual cross-section and axial slice for display & export.
 */
export function extractPlanningSlices(volume, crestMm, frame, pose, {
  crossSectionSizeMm = 40,
  stepMm = 0.25,
  axialIndex = null,
} = {}) {
  const widthPx = Math.max(64, Math.round(crossSectionSizeMm / stepMm));
  const heightPx = widthPx;
  const centerMm = add3(crestMm, scale3(frame.apicalBase, Math.min(8.0, pose.lengthMm * 0.65)));

  // Superior (+z) at top of cross-section -> vAxisMm = [0, 0, -1], Buccal (+buccalDir) at right.
  const crossSection = extractObliqueSlice(volume, {
    centerMm,
    uAxisMm: frame.buccalDir,
    vAxisMm: [0, 0, -1],
    nAxisMm: frame.mesialDir,
    widthPx,
    heightPx,
    stepMm,
    slabThicknessMm: 0,
    fillValue: -1000,
  });

  const crestVox = worldToVoxel(volume.invAffine, crestMm[0], crestMm[1], crestMm[2]);
  const zIdx =
    axialIndex !== null && Number.isFinite(axialIndex)
      ? Math.max(0, Math.min(volume.dims[2] - 1, Math.round(axialIndex)))
      : Math.max(0, Math.min(volume.dims[2] - 1, Math.round(crestVox[2])));
  const axial = extractOrthoSlice(volume, "axial", zIdx);

  return { crossSection, axial };
}

/**
 * Build a flat, CSV-ready measures list for reporting and export.
 */
function buildMeasuresList({
  toothInfo,
  pose,
  ridge,
  walls,
  clearance,
  greyValues,
}) {
  const fdiCode = String(toothInfo.fdi);
  const minWidthRefMm = pose.diameterMm + RIDGE_WIDTH_MARGIN_MM;
  const requiredDepthMm = pose.lengthMm + pose.subcrestalDepthMm;
  const widthCitation = `App-defined width margin (diameter + ${RIDGE_WIDTH_MARGIN_MM.toFixed(1)} mm: >= 2.0 mm buccal + >= 1.0 mm lingual)`;
  const measures = [
    {
      id: "implant_diameter",
      label: `Virtual Implant Diameter (FDI #${fdiCode})`,
      group: "Implant Geometry",
      value: pose.diameterMm,
      unit: "mm",
      status: "planned",
      citation: "",
    },
    {
      id: "implant_length",
      label: `Virtual Implant Length (FDI #${fdiCode})`,
      group: "Implant Geometry",
      value: pose.lengthMm,
      unit: "mm",
      status: "planned",
      citation: "",
    },
    {
      id: "apical_taper_ratio",
      label: "Apical Taper Ratio",
      group: "Implant Geometry",
      value: pose.taperRatio,
      unit: "ratio",
      status: "planned",
      citation: "",
    },
    {
      id: "buccolingual_tilt",
      label: "Buccolingual Angulation (relative to scanner ±Z)",
      group: "Implant Geometry",
      value: pose.buccolingualTiltDeg,
      unit: "deg",
      status: "planned",
      citation: "",
    },
    {
      id: "mesiodistal_tilt",
      label: "Mesiodistal Angulation (relative to scanner ±Z)",
      group: "Implant Geometry",
      value: pose.mesiodistalTiltDeg,
      unit: "deg",
      status: "planned",
      citation: "",
    },
    {
      id: "subcrestal_depth",
      label: "Subcrestal Platform Offset",
      group: "Implant Geometry",
      value: pose.subcrestalDepthMm,
      unit: "mm",
      status: "planned",
      citation: "",
    },
    {
      id: "ridge_width_1mm",
      label: "Alveolar Ridge Width (1 mm apical to crest)",
      group: "Alveolar Ridge",
      value: ridge.width1Mm,
      unit: "mm",
      norm: minWidthRefMm,
      status: ridge.width1Mm >= minWidthRefMm ? "adequate" : "narrow",
      citation: widthCitation,
    },
    {
      id: "ridge_width_3mm",
      label: "Alveolar Ridge Width (3 mm apical to crest)",
      group: "Alveolar Ridge",
      value: ridge.width3Mm,
      unit: "mm",
      norm: minWidthRefMm,
      status: ridge.width3Mm >= minWidthRefMm ? "adequate" : "narrow",
      citation: widthCitation,
    },
    {
      id: "ridge_width_5mm",
      label: "Alveolar Ridge Width (5 mm apical to crest)",
      group: "Alveolar Ridge",
      value: ridge.width5Mm,
      unit: "mm",
      norm: minWidthRefMm,
      status: ridge.width5Mm >= minWidthRefMm ? "adequate" : "narrow",
      citation: widthCitation,
    },
    {
      id: "ridge_height",
      label: "Available Alveolar Bone Height (along implant axis)",
      group: "Alveolar Ridge",
      value: ridge.ridgeHeightMm,
      unit: "mm",
      norm: requiredDepthMm,
      status: ridge.ridgeHeightMm >= requiredDepthMm ? "adequate" : "insufficient",
      citation: "App-defined geometric check (available height >= length + subcrestal depth; stops at dark lumen >= 1.5 mm)",
    },
    {
      id: "height_to_hazard",
      label: "Crest to Superior Canal Wall / Sinus Floor Axial Height",
      group: "Alveolar Ridge",
      value: clearance ? clearance.heightToHazardMm : null,
      unit: "mm",
      status: clearance ? clearance.statusLabel : "Wall point not marked",
      citation: "Greenstein & Tarnow (2006)",
    },
    {
      id: "min_buccal_wall",
      label: "Minimum Buccal Residual Bone Wall",
      group: "Residual Cortical Walls",
      value: walls.minBuccalWallMm,
      unit: "mm",
      norm: MIN_BUCCAL_WALL_MM,
      status: walls.buccalStatus,
      citation: "Spray et al. (2000) Ann Periodontol 5(1):119-128 (doi:10.1902/annals.2000.5.1.119)",
    },
    {
      id: "min_lingual_wall",
      label: "Minimum Lingual Residual Bone Wall",
      group: "Residual Cortical Walls",
      value: walls.minLingualWallMm,
      unit: "mm",
      norm: MIN_LINGUAL_WALL_MM,
      status: walls.lingualStatus,
      citation: "App-defined geometric reference (>= 1.0 mm lingual wall)",
    },
    {
      id: "hazard_clearance_3d",
      label: "3D Clearance to Superior Canal Wall / Sinus Floor",
      group: "Wall Clearance (Geometric CBCT Distance)",
      value: clearance ? clearance.clearanceMm : null,
      unit: "mm",
      norm: SAFETY_MARGIN_ADEQUATE_MM,
      status: clearance ? clearance.statusLabel : "Wall point not marked",
      citation: "Greenstein & Tarnow (2006)",
    },
    {
      id: "apex_to_hazard_3d",
      label: "Implant Apex Center to Superior Canal Wall / Sinus Floor",
      group: "Wall Clearance (Geometric CBCT Distance)",
      value: clearance ? clearance.apexToWallMm : null,
      unit: "mm",
      status: clearance ? clearance.statusLabel : "Wall point not marked",
      citation: "Greenstein & Tarnow (2006)",
    },
    {
      id: "cbct_grey_mean",
      label: "Per-Implant CBCT Grey Value (Mean, relative)",
      group: "Relative CBCT Intensity",
      value: greyValues.mean,
      unit: "GV (non-calibrated)",
      status: "relative-non-hu",
      citation: "Tyndall et al. (2012); Benavides et al. (2012)",
    },
    {
      id: "cbct_grey_sd",
      label: "Per-Implant CBCT Grey Value (SD, relative)",
      group: "Relative CBCT Intensity",
      value: greyValues.sd,
      unit: "GV (non-calibrated)",
      status: "relative-non-hu",
      citation: "Tyndall et al. (2012); Benavides et al. (2012)",
    },
    {
      id: "cbct_grey_p10",
      label: "Per-Implant CBCT Grey Value (P10, relative)",
      group: "Relative CBCT Intensity",
      value: greyValues.p10,
      unit: "GV (non-calibrated)",
      status: "relative-non-hu",
      citation: "Tyndall et al. (2012); Benavides et al. (2012)",
    },
    {
      id: "cbct_grey_p50",
      label: "Per-Implant CBCT Grey Value (P50 / Median, relative)",
      group: "Relative CBCT Intensity",
      value: greyValues.p50,
      unit: "GV (non-calibrated)",
      status: "relative-non-hu",
      citation: "Tyndall et al. (2012); Benavides et al. (2012)",
    },
    {
      id: "cbct_grey_p90",
      label: "Per-Implant CBCT Grey Value (P90, relative)",
      group: "Relative CBCT Intensity",
      value: greyValues.p90,
      unit: "GV (non-calibrated)",
      status: "relative-non-hu",
      citation: "Tyndall et al. (2012); Benavides et al. (2012)",
    },
  ];
  return measures;
}

/**
 * Full deterministic implant plan evaluation on a decoded 3D CBCT volume.
 */
export function evaluateImplantPlan(volume, options = {}) {
  if (!volume || !volume.data || !volume.dims || !volume.affine || !volume.invAffine) {
    throw new Error("A decoded 3D CBCT volume is required for implant planning.");
  }
  const crestMm = options.crestMm;
  if (!isFinitePoint3(crestMm)) {
    throw new Error(
      "Alveolar crest entry landmark is required. Click the CBCT viewer to place the crest entry point (or supply crestMmJson).",
    );
  }
  const hazardMm = isFinitePoint3(options.hazardMm) ? [...options.hazardMm] : null;

  const toothFdi = String(options.toothFdi ?? "46");
  const toothInfo = describeTooth(Number.parseInt(toothFdi, 10));
  const diameterMm = Number(options.diameterMm ?? 4.1);
  const lengthMm = Number(options.lengthMm ?? 8.0);
  const taperRatio = Number(options.taperRatio ?? 0.85);
  const buccolingualTiltDeg = Number(options.buccolingualTiltDeg ?? 0);
  const mesiodistalTiltDeg = Number(options.mesiodistalTiltDeg ?? 0);
  const subcrestalDepthMm = Number(options.subcrestalDepthMm ?? 0.5);
  const boneThreshold = Number(options.boneThreshold ?? 250);
  const hazardRadiusRaw = Number(options.hazardRadiusMm ?? 0);
  const hazardRadiusMm = Number.isFinite(hazardRadiusRaw) && hazardRadiusRaw > 0 ? hazardRadiusRaw : 0;

  const frame = estimateLocalRidgeFrame(volume, crestMm, toothInfo, boneThreshold);
  const pose = computeImplantPose({
    crestMm,
    frame,
    diameterMm,
    lengthMm,
    taperRatio,
    buccolingualTiltDeg,
    mesiodistalTiltDeg,
    subcrestalDepthMm,
  });

  const ridge = measureRidgeDimensions(volume, crestMm, frame, pose.implantAxis, boneThreshold);
  const walls = measureResidualBoneWalls(volume, pose, boneThreshold);
  const greyValues = samplePeriImplantGreyValues(volume, pose);
  const requiredDepthMm = pose.lengthMm + pose.subcrestalDepthMm;
  const heightInsufficient = ridge.ridgeHeightMm < requiredDepthMm;

  let clearance = null;
  if (hazardMm) {
    const geom = pointToFrustumDistance(
      hazardMm,
      pose.platformMm,
      pose.apexMm,
      pose.coronalRadiusMm,
      pose.apicalRadiusMm,
    );
    const signedClearanceMm = geom.signedClearanceMm - hazardRadiusMm;
    const intersects = geom.intersects || signedClearanceMm <= 0;
    const clearanceMm = intersects ? 0 : signedClearanceMm;
    const status = classifySafetyMargin(clearanceMm);
    const statusLabel = formatClearanceStatusLabel(status);
    const crestToHazardAxialMm = dot3(sub3(hazardMm, crestMm), pose.implantAxis);
    const heightToHazardMm = crestToHazardAxialMm - hazardRadiusMm;
    const apexToWallMm = Math.max(0, geom.apexToHazardMm - hazardRadiusMm);
    clearance = {
      hazardMm,
      hazardRadiusMm,
      centerlineMode: hazardRadiusMm > 0,
      rawPointClearanceMm: geom.clearanceMm,
      clearanceMm,
      signedClearanceMm,
      intersects,
      closestRegion: geom.intersects ? "interior" : intersects ? "wall-contact" : geom.closestRegion,
      closestImplantPointMm: geom.closestImplantPointMm,
      apexToHazardMm: geom.apexToHazardMm,
      apexToWallMm,
      crestToHazardAxialMm,
      heightToHazardMm,
      status,
      statusLabel,
      safetyMarginMet: clearanceMm >= SAFETY_MARGIN_ADEQUATE_MM,
      note: CLINICAL_CLEARANCE_NOTE,
    };
  }

  ridge.heightToHazardMm = clearance ? clearance.heightToHazardMm : null;
  ridge.requiredDepthMm = requiredDepthMm;
  ridge.heightInsufficient = heightInsufficient;

  const warnings = [...(volume.warnings || [])];
  if (heightInsufficient) {
    warnings.push(
      `Available bone height along implant axis (${ridge.ridgeHeightMm.toFixed(2)} mm) is less than implant length + subcrestal depth (${requiredDepthMm.toFixed(2)} mm).`,
    );
  }
  if (clearance) {
    const modeTag = clearance.centerlineMode
      ? ` (canal centerline mode: −${clearance.hazardRadiusMm.toFixed(1)} mm radius)`
      : "";
    if (clearance.status === "violation") {
      warnings.push(
        `${clearance.statusLabel}: 3D distance to marked superior canal wall / sinus floor${modeTag} is ${clearance.clearanceMm.toFixed(2)} mm (${CLINICAL_CLEARANCE_NOTE})`,
      );
    } else if (clearance.status === "caution") {
      warnings.push(
        `${clearance.statusLabel}: 3D distance to marked superior canal wall / sinus floor${modeTag} is ${clearance.clearanceMm.toFixed(2)} mm (< ${SAFETY_MARGIN_ADEQUATE_MM.toFixed(1)} mm Greenstein & Tarnow 2006 reference).`,
      );
    }
  } else {
    warnings.push(
      "No superior canal wall / sinus floor point marked; 3D wall clearance not evaluated.",
    );
  }
  if (walls.minBuccalWallMm < MIN_BUCCAL_WALL_MM) {
    warnings.push(
      `Thin buccal residual bone wall (${walls.minBuccalWallMm.toFixed(2)} mm < ${MIN_BUCCAL_WALL_MM.toFixed(1)} mm Spray et al. 2000 reference).`,
    );
  }
  if (walls.minLingualWallMm < MIN_LINGUAL_WALL_MM) {
    warnings.push(
      `Thin lingual residual bone wall (${walls.minLingualWallMm.toFixed(2)} mm < ${MIN_LINGUAL_WALL_MM.toFixed(1)} mm app-defined reference).`,
    );
  }

  const slices = extractPlanningSlices(volume, crestMm, frame, pose, {
    axialIndex: options.axialIndex ?? null,
  });
  const stl = buildImplantMeshStl(pose, { toothFdi });
  const measures = buildMeasuresList({ toothInfo, pose, ridge, walls, clearance, greyValues });

  return {
    disclaimer: DENTAL_DISCLAIMER,
    coordinateFrameNote: COORDINATE_FRAME_NOTE,
    tooth: {
      fdi: toothFdi,
      universal: formatTooth(toothInfo.fdi, "universal"),
      palmer: formatTooth(toothInfo.fdi, "palmer"),
      arch: toothInfo.arch,
      side: toothInfo.side,
      name: toothInfo.name,
    },
    volumeMeta: {
      dims: [...volume.dims],
      spacing: [...volume.spacing],
      affine: [...volume.affine],
      invAffine: [...volume.invAffine],
      affineSource: volume.affineSource,
      datatype: volume.datatype,
      minVal: volume.minVal,
      maxVal: volume.maxVal,
    },
    frame,
    pose,
    ridge,
    walls,
    clearance,
    greyValues,
    slices,
    stl,
    measures,
    warnings,
    summary: {
      toothFdi,
      toothName: toothInfo.name,
      diameterMm: roundVal(pose.diameterMm, 2),
      lengthMm: roundVal(pose.lengthMm, 2),
      width1Mm: roundVal(ridge.width1Mm, 2),
      width3Mm: roundVal(ridge.width3Mm, 2),
      width5Mm: roundVal(ridge.width5Mm, 2),
      ridgeHeightMm: roundVal(ridge.ridgeHeightMm, 2),
      heightToHazardMm: clearance ? roundVal(clearance.heightToHazardMm, 2) : null,
      heightInsufficient,
      minBuccalWallMm: roundVal(walls.minBuccalWallMm, 2),
      minLingualWallMm: roundVal(walls.minLingualWallMm, 2),
      buccalStatus: walls.buccalStatus,
      lingualStatus: walls.lingualStatus,
      clearanceMm: clearance ? roundVal(clearance.clearanceMm, 2) : null,
      signedClearanceMm: clearance ? roundVal(clearance.signedClearanceMm, 2) : null,
      hazardRadiusMm: roundVal(hazardRadiusMm, 2),
      clearanceStatus: clearance ? clearance.status : "not-marked",
      clearanceLabel: clearance ? clearance.statusLabel : formatClearanceStatusLabel("not-marked"),
      safetyMarginMet: clearance ? clearance.safetyMarginMet : null,
      greyMean: roundVal(greyValues.mean, 1),
      greySd: roundVal(greyValues.sd, 1),
      greyP50: roundVal(greyValues.p50, 1),
      stlTriangleCount: stl.triangleCount,
      stlByteLength: stl.stlBytes.byteLength,
    },
  };
}

/**
 * Derive an editable starter mandibular alveolar-crest guide point [x, y, z] in mm
 * directly from a CBCT volume's lower-mid bone ridge geometry.
 */
export function estimateStarterCrestMm(volume, boneThreshold = 250) {
  const [nx, ny, nz] = volume.dims;
  const xy = nx * ny;
  const kLo = Math.max(0, Math.floor(nz * 0.22));
  const kHi = Math.min(nz - 1, Math.floor(nz * 0.56));
  const kSpan = Math.max(1, kHi - kLo + 1);
  const step = Math.max(1, Math.floor(Math.max(nx, ny) / 80));

  const cols = [];
  for (let j = 0; j < ny; j += step) {
    for (let i = 0; i < nx; i += step) {
      let count = 0;
      let topK = -1;
      for (let k = kLo; k <= kHi; k++) {
        if (volume.data[k * xy + j * nx + i] >= boneThreshold) {
          count++;
          topK = k;
        }
      }
      if (count >= Math.max(3, Math.floor(kSpan * 0.45)) && topK >= kLo) {
        const [wx, wy, wz] = voxelToWorld(volume.affine, i, j, topK);
        cols.push({ wx, wy, wz, count });
      }
    }
  }

  if (!cols.length) {
    const mid = voxelToWorld(volume.affine, (nx - 1) * 0.5, (ny - 1) * 0.5, Math.floor(nz * 0.5));
    return mid.map((v) => Number(v.toFixed(2)));
  }

  let mx = 0;
  let my = 0;
  for (const c of cols) {
    mx += c.wx;
    my += c.wy;
  }
  mx /= cols.length;
  my /= cols.length;

  let best = cols[0];
  let bestScore = Infinity;
  for (const c of cols) {
    const score = Math.hypot(c.wx - mx, c.wy - my) - c.count * 0.08;
    if (score < bestScore) {
      bestScore = score;
      best = c;
    }
  }

  const x = best.wx;
  const y = best.wy;
  let z = best.wz;
  const zCap = voxelToWorld(volume.affine, 0, 0, Math.min(nz - 1, Math.floor(nz * 0.58)))[2];
  while (z + 0.5 <= zCap && sampleVolumeWorld(volume, x, y, z + 0.5, -1000) >= boneThreshold) {
    z += 0.5;
  }
  return [Number(x.toFixed(2)), Number(y.toFixed(2)), Number(z.toFixed(2))];
}
