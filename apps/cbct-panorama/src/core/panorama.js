// Pure, DOM-independent CBCT curved panoramic MPR and perpendicular buccal-lingual
// cross-section reconstruction engine, metrics, and export serializers.
import {
  buildCurvedMpr,
  deriveOrthoOrientationLabels,
  encodeNiftiGz,
  extractObliqueSlice,
  norm3,
  resampleArchSpline3d,
  sampleVolumeWorld,
  voxelToWorld,
  worldToVoxel,
} from "@neurodesk/dental-core/volume3d";
import { encodeRgbaToPng, sliceToRgba } from "@neurodesk/dental-core/mprViewer";
import { buildCsv, buildProvenanceReport, DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";
import {
  APP,
  LIMITS,
  PHANTOM_FILENAME,
  PHANTOM_SHA256,
  REFERENCE_MANDIBLE_ARCH_MM,
  validateArchControlPoints,
} from "../config.js";

const DEFAULT_FILL_HU = -1000;
const BONE_THRESHOLD_HU = 300;
const MAX_CROSS_SECTIONS = 80;
const MAX_PANORAMA_AXIS_PX = LIMITS.maxArchSamples - 1;

function checkAbort(signal) {
  if (signal?.aborted) {
    const err = new Error("Operation cancelled");
    err.name = "AbortError";
    throw err;
  }
}

export function isReferenceMandiblePhantom(filename, sha256) {
  return filename === PHANTOM_FILENAME && sha256 === PHANTOM_SHA256;
}

export function cloneArchPoints(points) {
  return points.map(([x, y, z]) => [Number(x), Number(y), Number(z)]);
}

export function getReferenceMandibleArchMm() {
  return cloneArchPoints(REFERENCE_MANDIBLE_ARCH_MM);
}

/**
 * Compute world-space bounding box [minX..maxX, minY..maxY, minZ..maxZ] in mm
 * across all 8 voxel corners so rotated or flipped affines are handled accurately.
 */
export function volumeWorldBounds(vol) {
  const [nx, ny, nz] = vol.dims;
  const xs = [0, Math.max(0, nx - 1)];
  const ys = [0, Math.max(0, ny - 1)];
  const zs = [0, Math.max(0, nz - 1)];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const i of xs) {
    for (const j of ys) {
      for (const k of zs) {
        const [x, y, z] = voxelToWorld(vol.affine, i, j, k);
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
    }
  }
  return {
    minX,
    maxX,
    minY,
    maxY,
    minZ,
    maxZ,
    centerX: 0.5 * (minX + maxX),
    centerY: 0.5 * (minY + maxY),
    centerZ: 0.5 * (minZ + maxZ),
    extentX: Math.max(1e-3, maxX - minX),
    extentY: Math.max(1e-3, maxY - minY),
    extentZ: Math.max(1e-3, maxZ - minZ),
  };
}

function buildCenteredFallbackArch(vol) {
  const bounds = volumeWorldBounds(vol);
  const midK = Math.floor((vol.dims[2] - 1) / 2);
  const midWorld = voxelToWorld(
    vol.affine,
    (vol.dims[0] - 1) * 0.5,
    (vol.dims[1] - 1) * 0.5,
    midK,
  );
  const rx = Math.max(4, bounds.extentX * 0.28);
  const ry = Math.max(4, bounds.extentY * 0.26);
  const cy = bounds.centerY - ry * 0.25;
  const angles = [0.25, 0.62, 1.04, Math.PI * 0.5, Math.PI - 1.04, Math.PI - 0.62, Math.PI - 0.25];
  return angles.map((theta) => [
    Number((bounds.centerX + rx * Math.cos(theta)).toFixed(2)),
    Number((cy + ry * Math.sin(theta)).toFixed(2)),
    Number(midWorld[2].toFixed(2)),
  ]);
}

function resamplePolyline2d(pts, count) {
  if (pts.length === count) return pts;
  const cum = [0];
  for (let i = 1; i < pts.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  }
  const total = cum[cum.length - 1];
  if (total < 1e-6) return pts.slice(0, count);
  const out = [];
  for (let k = 0; k < count; k++) {
    const target = (total * k) / (count - 1);
    let idx = 0;
    while (idx < cum.length - 2 && cum[idx + 1] < target) idx++;
    const span = Math.max(1e-9, cum[idx + 1] - cum[idx]);
    const frac = Math.max(0, Math.min(1, (target - cum[idx]) / span));
    out.push([
      pts[idx][0] + frac * (pts[idx + 1][0] - pts[idx][0]),
      pts[idx][1] + frac * (pts[idx + 1][1] - pts[idx][1]),
    ]);
  }
  return out;
}

function estimateIntensityQuantiles(vol) {
  const data = vol.data;
  const n = data.length;
  const dims = vol.dims;
  const sample = [];
  if (
    Array.isArray(dims)
    && dims.length >= 3
    && dims[0] > 0
    && dims[1] > 0
    && dims[2] > 0
    && dims[0] * dims[1] * dims[2] === n
  ) {
    const [nx, ny, nz] = dims;
    const plane = nx * ny;
    if (n <= 32768) {
      for (let i = 0; i < n; i++) {
        const v = data[i];
        if (Number.isFinite(v)) sample.push(v);
      }
    } else {
      // Sample on a 3D lattice so power-of-two widths (256^3, 512^3, 512x512x320)
      // never alias onto a single exterior column.
      const rawStep = Math.cbrt(n / 32768);
      const stepX = Math.max(1, Math.min(nx, Math.round(rawStep)));
      const stepY = Math.max(1, Math.min(ny, Math.round(rawStep)));
      const stepZ = Math.max(1, Math.min(nz, Math.round(rawStep)));
      const offX = Math.floor(stepX / 2);
      const offY = Math.floor(stepY / 2);
      const offZ = Math.floor(stepZ / 2);
      for (let k = offZ; k < nz; k += stepZ) {
        const kOff = k * plane;
        for (let j = offY; j < ny; j += stepY) {
          const rowOff = kOff + j * nx;
          for (let i = offX; i < nx; i += stepX) {
            const v = data[rowOff + i];
            if (Number.isFinite(v)) sample.push(v);
          }
        }
      }
    }
  } else {
    const stride = Math.max(1, Math.floor(n / 32768));
    for (let i = 0; i < n; i += stride) {
      const v = data[i];
      if (Number.isFinite(v)) sample.push(v);
    }
  }
  if (sample.length === 0) return { bg: -1000, p99: -1000, p998: -1000, range: 0 };
  sample.sort((a, b) => a - b);

  // Exclude constant minimum exterior padding (e.g. -3024 / -2000 outside a cylindrical CBCT FOV)
  // before estimating background air intensity so padding never drags down thresholds.
  let startIdx = 0;
  const minVal = sample[0];
  let firstNonMin = 0;
  while (firstNonMin < sample.length && sample[firstNonMin] <= minVal + 1e-3) {
    firstNonMin++;
  }
  const padFrac = firstNonMin / sample.length;
  if (padFrac >= 0.02 && padFrac < 0.85) {
    const rem = sample.length - firstNonMin;
    const interiorLow = sample[firstNonMin + Math.floor(rem * 0.02)];
    if (interiorLow - minVal >= 200) {
      startIdx = firstNonMin;
    }
  }

  const count = sample.length - startIdx;
  const bg = sample[startIdx + Math.floor(count * 0.05)];
  const p998 = sample[startIdx + Math.min(count - 1, Math.floor(count * 0.998))];
  // Cap effective range at 2800 HU so bright metal crowns do not inflate bone/enamel thresholds
  // while still distinguishing tooth enamel from cranial bone on full-head scans.
  const range = Math.max(0, Math.min(p998 - bg, 2800));
  return { bg, p998, range };
}

function findConnectedComponents2d(mask, nx, ny) {
  const visited = new Uint8Array(nx * ny);
  const comps = [];
  const queue = new Int32Array(nx * ny);
  for (let idx = 0; idx < nx * ny; idx++) {
    if (!mask[idx] || visited[idx]) continue;
    let head = 0;
    let tail = 0;
    visited[idx] = 1;
    queue[tail++] = idx;
    const pixels = [];
    while (head < tail) {
      const cur = queue[head++];
      pixels.push(cur);
      const cx = cur % nx;
      const cy = Math.floor(cur / nx);
      for (let dy = -1; dy <= 1; dy++) {
        const nyi = cy + dy;
        if (nyi < 0 || nyi >= ny) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nxi = cx + dx;
          if (nxi < 0 || nxi >= nx) continue;
          const nIdx = nyi * nx + nxi;
          if (mask[nIdx] && !visited[nIdx]) {
            visited[nIdx] = 1;
            queue[tail++] = nIdx;
          }
        }
      }
    }
    comps.push(pixels);
  }
  return comps;
}

function weightedMedian(items) {
  if (items.length === 0) return 0;
  items.sort((a, b) => a.v - b.v);
  let totalW = 0;
  for (const it of items) totalW += it.w;
  const half = totalW * 0.5;
  let acc = 0;
  for (const it of items) {
    acc += it.w;
    if (acc >= half) return it.v;
  }
  return items[items.length - 1].v;
}

/**
 * Dynamically detect high-intensity dental/jawbone voxels in world RAS space (invariant to
 * voxel storage order and additive grey-value offsets) and fit 7 smooth editable arch control
 * points. Excludes posterior non-dental structures (e.g., cervical spine in full-head CBCTs)
 * and returns null if no anatomically plausible dental arch can be fitted.
 */
export function fitArchControlPointsFromVolume(vol) {
  if (!vol?.data || !Array.isArray(vol.dims) || vol.dims.length !== 3 || !vol.invAffine) {
    return null;
  }
  const bounds = volumeWorldBounds(vol);
  if (bounds.extentX < 10 || bounds.extentY < 10 || bounds.extentZ < 5) {
    return null;
  }

  const { bg, range } = estimateIntensityQuantiles(vol);
  if (range < 300) return null;

  const isLargeHeadFov = bounds.extentY > 110;
  // Relative thresholds above background (p05) keep fitting invariant to +1024 uint16 shifts.
  const boneRelThresh = Math.min(1400, Math.max(300, range * 0.45));
  const toothRelThresh = Math.max(boneRelThresh + 200, Math.min(2200, range * 0.62));

  // Build fixed world-RAS XY grid so sampling is identical across RAS / LAS / LPS / sagittal / oblique.
  const stepXY = Math.max(1.25, Math.min(2.2, Math.max(bounds.extentX, bounds.extentY) / 76));
  const nxG = Math.max(8, Math.floor(bounds.extentX / stepXY) + 1);
  const nyG = Math.max(8, Math.floor(bounds.extentY / stepXY) + 1);
  const gxCoord = (ix) => bounds.minX + ix * stepXY;
  const gyCoord = (iy) => bounds.minY + iy * stepXY;

  // For full-head CBCTs, restrict occlusal-plane Z search to the anterior 65% of FOV to avoid spine/occiput.
  const zSearchLo = bounds.minZ + bounds.extentZ * 0.25;
  const zSearchHi = bounds.maxZ - bounds.extentZ * 0.25;
  const zSteps = Math.max(7, Math.min(27, Math.round((zSearchHi - zSearchLo) / 2.5) + 1));
  const scoreYMin = isLargeHeadFov ? bounds.minY + bounds.extentY * 0.35 : bounds.minY;

  let bestZ = bounds.centerZ;
  let bestScore = -1;
  for (let iz = 0; iz < zSteps; iz++) {
    const z = zSteps > 1 ? zSearchLo + ((zSearchHi - zSearchLo) * iz) / (zSteps - 1) : bounds.centerZ;
    let score = 0;
    for (let iy = 0; iy < nyG; iy += 2) {
      const y = gyCoord(iy);
      if (y < scoreYMin) continue;
      for (let ix = 0; ix < nxG; ix += 2) {
        const x = gxCoord(ix);
        const vRel = sampleVolumeWorld(vol, x, y, z, bg) - bg;
        if (vRel >= toothRelThresh) score += 3;
        else if (vRel >= boneRelThresh) score += 1;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestZ = z;
    }
  }
  if (bestScore < 18) return null;

  // Build 2D world-space MIP slab around bestZ.
  const slabHalfMm = Math.max(2.0, Math.min(7.0, bounds.extentZ * 0.06));
  const slabZs = [-1, -0.5, 0, 0.5, 1].map((f) =>
    Math.max(bounds.minZ, Math.min(bounds.maxZ, bestZ + f * slabHalfMm)),
  );
  const mipRel = new Float32Array(nxG * nyG);
  for (let iy = 0; iy < nyG; iy++) {
    const y = gyCoord(iy);
    for (let ix = 0; ix < nxG; ix++) {
      const x = gxCoord(ix);
      let maxV = -Infinity;
      for (let sz = 0; sz < slabZs.length; sz++) {
        const v = sampleVolumeWorld(vol, x, y, slabZs[sz], bg);
        if (v > maxV) maxV = v;
      }
      mipRel[iy * nxG + ix] = maxV - bg;
    }
  }

  // Select dense dental/cortical threshold; cropped jaw FOVs use a bone/dentin threshold directly
  // so metal molars cannot exclude anterior incisors, while full-head FOVs prefer enamel peaks first.
  const candidateThresholds = isLargeHeadFov
    ? [
      Math.min(2000, Math.max(1500, range * 0.58)),
      Math.min(1400, Math.max(300, range * 0.45)),
    ]
    : [Math.min(1350, Math.max(300, range * 0.42))];
  let activeThresh = candidateThresholds[candidateThresholds.length - 1];
  const mask = new Uint8Array(nxG * nyG);
  for (const th of candidateThresholds) {
    mask.fill(0);
    let count = 0;
    for (let idx = 0; idx < mipRel.length; idx++) {
      if (mipRel[idx] >= th) {
        mask[idx] = 1;
        count++;
      }
    }
    if (count >= 35) {
      activeThresh = th;
      break;
    }
  }

  // Dilate mask by 1 cell (~1.5-2 mm) for component grouping so adjacent teeth unite while
  // posterior cervical spine behind the pharyngeal airway remains separate.
  const dilated = new Uint8Array(nxG * nyG);
  for (let iy = 0; iy < nyG; iy++) {
    for (let ix = 0; ix < nxG; ix++) {
      if (!mask[iy * nxG + ix]) continue;
      for (let dy = -1; dy <= 1; dy++) {
        const nyi = iy + dy;
        if (nyi < 0 || nyi >= nyG) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nxi = ix + dx;
          if (nxi < 0 || nxi >= nxG) continue;
          dilated[nyi * nxG + nxi] = 1;
        }
      }
    }
  }

  const comps = findConnectedComponents2d(dilated, nxG, nyG);
  const compStats = comps
    .map((pixels) => {
      const origPixels = pixels.filter((p) => mask[p]);
      let maxY = -Infinity;
      let sumY = 0;
      let wSum = 0;
      for (const p of origPixels) {
        const y = gyCoord(Math.floor(p / nxG));
        const w = Math.min(1200, mipRel[p] - activeThresh + 100);
        if (y > maxY) maxY = y;
        sumY += y * w;
        wSum += w;
      }
      return {
        pixels: origPixels,
        count: origPixels.length,
        maxY,
        meanY: wSum > 0 ? sumY / wSum : -Infinity,
      };
    })
    .filter((c) => c.count >= 4);

  if (compStats.length === 0) return null;

  let keptPixels = [];
  if (isLargeHeadFov) {
    // Identify anterior jaw front from components in the anterior 65% of the head, then drop
    // cervical spine / occipital components posterior to the dental arch.
    const anteriorYs = [];
    for (const c of compStats) {
      if (c.count < 10) continue;
      for (const p of c.pixels) {
        const y = gyCoord(Math.floor(p / nxG));
        if (y >= scoreYMin) anteriorYs.push(y);
      }
    }
    if (anteriorYs.length < 25) return null;
    anteriorYs.sort((a, b) => a - b);
    const yArchFront = anteriorYs[Math.floor(anteriorYs.length * 0.96)];
    const yArchBackLimit = yArchFront - 66;

    for (const c of compStats) {
      if (c.maxY < yArchFront - 45) continue;
      if (c.meanY < yArchFront - 62) continue;
      for (const p of c.pixels) {
        const y = gyCoord(Math.floor(p / nxG));
        if (y >= yArchBackLimit) keptPixels.push(p);
      }
    }
  } else {
    for (const c of compStats) {
      for (const p of c.pixels) keptPixels.push(p);
    }
  }

  if (keptPixels.length < 25) return null;

  const pts = keptPixels.map((p) => {
    const ix = p % nxG;
    const iy = Math.floor(p / nxG);
    const x = gxCoord(ix);
    const y = gyCoord(iy);
    const w = Math.min(1200, mipRel[p] - activeThresh + 100);
    return { x, y, w };
  });

  const xsSorted = pts.map((p) => p.x).sort((a, b) => a - b);
  const ysSorted = pts.map((p) => p.y).sort((a, b) => a - b);
  const xLo = xsSorted[Math.floor(xsSorted.length * 0.03)];
  const xHi = xsSorted[Math.floor(xsSorted.length * 0.97)];
  const yLo = ysSorted[Math.floor(ysSorted.length * 0.03)];
  const yHi = ysSorted[Math.floor(ysSorted.length * 0.97)];
  const xSpan = xHi - xLo;
  const ySpan = yHi - yLo;
  if (Math.hypot(xSpan, ySpan) < 12) return null;

  // Test whether the kept points form an anterior-curving bilateral horseshoe arch in RAS (+Y anterior).
  let endY = 0;
  let endW = 0;
  let midY = 0;
  let midW = 0;
  for (const p of pts) {
    const fxFrac = xSpan > 1e-3 ? (p.x - xLo) / xSpan : 0.5;
    if (fxFrac < 0.22 || fxFrac > 0.78) {
      endY += p.y * p.w;
      endW += p.w;
    } else if (fxFrac > 0.35 && fxFrac < 0.65) {
      midY += p.y * p.w;
      midW += p.w;
    }
  }
  const yCurve = endW > 0 && midW > 0 ? midY / midW - endY / endW : 0;
  const isBilateralArch = xSpan >= 25 && ySpan >= 12 && yCurve > xSpan * 0.12;

  const rawCtrl = [];
  if (isBilateralArch) {
    // Polar sweep around posterior midline focus in known RAS orientation (+X right -> +Y anterior -> -X left).
    const fx = 0.5 * (xLo + xHi);
    const fy = yLo - Math.max(4, ySpan * 0.1);
    const angPts = pts.map((p) => ({
      ...p,
      ang: Math.atan2(p.y - fy, p.x - fx),
      r: Math.hypot(p.x - fx, p.y - fy),
    }));
    angPts.sort((a, b) => a.ang - b.ang);
    const aLo = Math.max(-0.2, angPts[Math.floor(angPts.length * 0.03)].ang);
    const aHi = Math.min(Math.PI + 0.2, angPts[Math.floor(angPts.length * 0.97)].ang);
    if (aHi - aLo < 0.6) return null;
    const nBins = 7;
    const binHalf = (aHi - aLo) / (nBins * 1.35);
    for (let b = 0; b < nBins; b++) {
      const target = aLo + ((aHi - aLo) * b) / (nBins - 1);
      const radii = [];
      for (const p of angPts) {
        if (Math.abs(p.ang - target) <= binHalf) {
          radii.push({ v: p.r, w: p.w });
        }
      }
      if (radii.length > 0) {
        const rMed = weightedMedian(radii);
        rawCtrl.push([fx + rMed * Math.cos(target), fy + rMed * Math.sin(target)]);
      }
    }
  } else {
    // Unilateral hemi-jaw or narrow arch crop: bin along principal axis.
    let sw = 0;
    let mx = 0;
    let my = 0;
    for (const p of pts) {
      sw += p.w;
      mx += p.x * p.w;
      my += p.y * p.w;
    }
    mx /= sw;
    my /= sw;
    let cxx = 0;
    let cxy = 0;
    let cyy = 0;
    for (const p of pts) {
      const dx = p.x - mx;
      const dy = p.y - my;
      cxx += p.w * dx * dx;
      cxy += p.w * dx * dy;
      cyy += p.w * dy * dy;
    }
    const angle = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
    const ux = Math.cos(angle);
    const uy = Math.sin(angle);
    const proj = pts
      .map((p) => ({ ...p, t: (p.x - mx) * ux + (p.y - my) * uy }))
      .sort((a, b) => a.t - b.t);
    const tMin = proj[Math.floor(proj.length * 0.03)].t;
    const tMax = proj[Math.floor(proj.length * 0.97)].t;
    const tSpan = tMax - tMin;
    if (tSpan < 10) return null;
    const nBins = 7;
    const binHalf = tSpan / (nBins * 1.3);
    for (let b = 0; b < nBins; b++) {
      const targetT = tMin + (tSpan * b) / (nBins - 1);
      let wSum = 0;
      let xSum = 0;
      let ySum = 0;
      for (const p of proj) {
        if (Math.abs(p.t - targetT) <= binHalf) {
          wSum += p.w;
          xSum += p.x * p.w;
          ySum += p.y * p.w;
        }
      }
      if (wSum > 0) rawCtrl.push([xSum / wSum, ySum / wSum]);
    }
  }

  if (rawCtrl.length < 4) return null;
  const seven = resamplePolyline2d(rawCtrl, 7);
  // Ensure consistent patient Right (+X) -> Left (-X) ordering
  if (seven[0][0] < seven[seven.length - 1][0]) seven.reverse();

  // Plausibility checks: reject implausible straight lines, spine-spanning arcs, or empty-space fits.
  const clampedZ = Math.max(bounds.minZ, Math.min(bounds.maxZ, bestZ));
  const points3d = seven.map(([x, y]) => [
    Number(Math.max(bounds.minX, Math.min(bounds.maxX, x)).toFixed(2)),
    Number(Math.max(bounds.minY, Math.min(bounds.maxY, y)).toFixed(2)),
    Number(clampedZ.toFixed(2)),
  ]);

  let splineCheck;
  try {
    splineCheck = resampleArchSpline3d(points3d, 2.0, {
      maxLengthMm: LIMITS.maxArchLengthMm,
      maxSamples: LIMITS.maxArchSamples,
    });
  } catch {
    return null;
  }

  const lenMm = splineCheck.totalLengthMm;
  if (isLargeHeadFov) {
    if (!isBilateralArch || lenMm < 55 || lenMm > 175) return null;
    const midPt = points3d[3];
    const endMaxY = Math.max(points3d[0][1], points3d[6][1]);
    if (midPt[1] <= endMaxY + 6) return null;
    const archXSpan = Math.abs(points3d[0][0] - points3d[6][0]);
    if (archXSpan < 30 || archXSpan > 130) return null;
  } else if (lenMm < 15 || lenMm > 200) {
    return null;
  }

  // Reject sharp zig-zags (adjacent segment turning > 100 degrees).
  for (let i = 1; i < points3d.length - 1; i++) {
    const v0x = points3d[i][0] - points3d[i - 1][0];
    const v0y = points3d[i][1] - points3d[i - 1][1];
    const v1x = points3d[i + 1][0] - points3d[i][0];
    const v1y = points3d[i + 1][1] - points3d[i][1];
    const n0 = Math.hypot(v0x, v0y);
    const n1 = Math.hypot(v1x, v1y);
    if (n0 < 1e-3 || n1 < 1e-3) return null;
    const cosAng = (v0x * v1x + v0y * v1y) / (n0 * n1);
    if (cosAng < -0.17) return null;
  }

  // Verify the fitted arch actually traverses bone/teeth continuously rather than cutting across
  // empty palate, soft tissue/tongue, or airway; reject arches with a long unsupported stretch.
  const supportThresh = Math.min(1250, Math.max(250, range * 0.45));
  const samples = splineCheck.samples;
  let supported = 0;
  let curGapMm = 0;
  let maxGapMm = 0;
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i];
    const [sx, sy] = sample.point;
    const [nxVec, nyVec] = sample.normal;
    let bestV = -Infinity;
    for (const dn of [-1.5, 0, 1.5]) {
      const px = sx + nxVec * dn;
      const py = sy + nyVec * dn;
      for (let sz = 0; sz < slabZs.length; sz++) {
        const v = sampleVolumeWorld(vol, px, py, slabZs[sz], bg);
        if (v > bestV) bestV = v;
      }
    }
    if (bestV - bg >= supportThresh) {
      supported++;
      curGapMm = 0;
    } else {
      const stepMm = i > 0 ? Math.max(0, sample.arcMm - samples[i - 1].arcMm) : 2.0;
      curGapMm += stepMm;
      if (curGapMm > maxGapMm) maxGapMm = curGapMm;
    }
  }
  if (samples.length === 0 || supported / samples.length < 0.65 || maxGapMm > 16) {
    return null;
  }

  const midArch = points3d[3];
  const [, , fk] = worldToVoxel(vol.invAffine, midArch[0], midArch[1], clampedZ);
  const sliceIndex = Math.max(0, Math.min(vol.dims[2] - 1, Math.round(fk)));

  return {
    sliceIndex,
    points: points3d,
  };
}

/**
 * Initialize 7 editable arch control points fitted to the occupied bone/dental arc
 * in the mid-axial slab (or centered mid-axial horseshoe if bone is absent).
 */
export function buildDefaultArchControlPoints(vol) {
  const fitted = fitArchControlPointsFromVolume(vol);
  return fitted ? fitted.points : buildCenteredFallbackArch(vol);
}

export function describeArchOrigin(origin) {
  switch (origin) {
    case "reference-phantom":
      return "Reference mandible phantom arch spline (auto-applied after filename and SHA-256 verification).";
    case "example-preset":
      return "Pre-placed dental arch spline for this example (editable on the axial CBCT plane).";
    case "auto-fitted":
      return "Auto-fitted mid-axial bone/dental arch spline (editable on the axial CBCT plane).";
    case "user-edited":
      return "User-edited arch spline on the axial CBCT plane.";
    case "parameter-supplied":
      return "Arch spline supplied via archPointsJson automation parameter.";
    default:
      return "Default centered mid-axial arch spline (not manually edited).";
  }
}

/**
 * Derive anatomical orientation labels for the axial display panel (where +col = +i
 * and upward = +j) from the volume's RAS+ affine matrix.
 */
export function deriveAxialOrientationLabels(affine) {
  return deriveOrthoOrientationLabels(affine, "axial");
}

/**
 * Derive left/right patient orientation labels for the curved panoramic panel
 * from the arch start and end points in RAS+ patient space (+X = Right, -X = Left).
 */
export function derivePanoramaEndLabels(samples) {
  if (!Array.isArray(samples) || samples.length < 2) {
    return { left: "R", right: "L" };
  }
  const first = samples[0].point;
  const last = samples[samples.length - 1].point;
  return last[0] - first[0] <= 0 ? { left: "R", right: "L" } : { left: "L", right: "R" };
}

/**
 * Select a bounded physical resampling step (mm) respecting anisotropic voxel
 * spacing while keeping panoramic output dimensions interactive.
 */
export function resolveResampleStepMm(vol, controlPointsMm, requestedStepMm = null) {
  const validated = validateArchControlPoints(controlPointsMm);
  const { totalLengthMm } = resampleArchSpline3d(validated, 1.0, {
    maxLengthMm: LIMITS.maxArchLengthMm,
    maxSamples: LIMITS.maxArchSamples,
  });
  if (Number.isFinite(requestedStepMm) && requestedStepMm > 0) {
    const step = Math.max(0.1, Number(requestedStepMm));
    const expectedSamples = Math.max(2, Math.round(totalLengthMm / step) + 1);
    if (expectedSamples > LIMITS.maxArchSamples) {
      throw new Error(
        `Arch sample count (${expectedSamples}) exceeds the ${LIMITS.maxArchSamples} sample safety limit.`,
      );
    }
    return step;
  }
  const minSpacing = Math.min(...vol.spacing.filter((s) => Number.isFinite(s) && s > 0));
  let stepMm = Math.max(0.25, Math.min(0.6, Number((minSpacing * 0.625).toFixed(2))));
  const bounds = volumeWorldBounds(vol);
  const maxSpan = Math.max(totalLengthMm, bounds.extentZ);
  const maxIntervals = Math.min(MAX_PANORAMA_AXIS_PX, LIMITS.maxArchSamples - 1);
  if (Math.round(maxSpan / stepMm) > maxIntervals) {
    // Round UP to 3 decimal places so Math.round(totalLengthMm / stepMm) + 1 never exceeds maxArchSamples
    stepMm = Math.ceil((maxSpan / maxIntervals) * 1000) / 1000;
  }
  return stepMm;
}

/**
 * Compute display Window Width / Window Center for the panoramic MPR slice.
 * Ray-sum mode integrates max(0, HU - fillValue) * stepMm across the slab thickness,
 * so the display window scales proportionally by effective slab thickness.
 */
export function computePanoramaDisplayWindow({
  windowWidth = 2500,
  windowLevel = 500,
  slabMode = "raysum",
  slabThicknessMm = 8,
  stepMm = 0.5,
  fillValue = DEFAULT_FILL_HU,
}) {
  const slabSteps =
    slabThicknessMm > stepMm * 0.5 ? Math.max(1, Math.round(slabThicknessMm / stepMm)) : 1;
  if (slabMode === "raysum" && slabSteps > 1) {
    const effThickness = slabSteps * stepMm;
    return {
      windowWidth: Math.max(1, windowWidth * effThickness),
      windowCenter: Math.max(0, windowLevel - fillValue) * effThickness,
    };
  }
  return {
    windowWidth: Math.max(1, windowWidth),
    windowCenter: windowLevel,
  };
}

function interpolateArchSample(samples, targetArcMm) {
  if (samples.length === 1 || targetArcMm <= samples[0].arcMm) {
    return samples[0];
  }
  const last = samples[samples.length - 1];
  if (targetArcMm >= last.arcMm) {
    return last;
  }
  let lo = 0;
  let hi = samples.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].arcMm <= targetArcMm) lo = mid;
    else hi = mid;
  }
  const a = samples[lo];
  const b = samples[hi];
  const span = Math.max(1e-9, b.arcMm - a.arcMm);
  const frac = Math.max(0, Math.min(1, (targetArcMm - a.arcMm) / span));
  const lerp3 = (u, v) => [
    u[0] + (v[0] - u[0]) * frac,
    u[1] + (v[1] - u[1]) * frac,
    u[2] + (v[2] - u[2]) * frac,
  ];
  const tangent = norm3(lerp3(a.tangent, b.tangent));
  // Preserve resampleArchSpline3d's centroid-oriented outward buccal normal while
  // keeping the normal orthogonal to the interpolated tangent in XY.
  const interpNormal = norm3(lerp3(a.normal, b.normal));
  const refNormal =
    interpNormal[0] === 0 && interpNormal[1] === 0 ? a.normal : interpNormal;
  const baseNormal = norm3([tangent[1], -tangent[0], 0]);
  let normal;
  if (baseNormal[0] === 0 && baseNormal[1] === 0) {
    normal = refNormal;
  } else {
    const sign = baseNormal[0] * refNormal[0] + baseNormal[1] * refNormal[1] < 0 ? -1 : 1;
    normal = [baseNormal[0] * sign, baseNormal[1] * sign, 0];
  }
  return {
    point: lerp3(a.point, b.point),
    tangent,
    normal,
    arcMm: targetArcMm,
  };
}

function summarizeSliceStats(data) {
  let minHu = Infinity;
  let maxHu = -Infinity;
  let sum = 0;
  let boneCount = 0;
  const n = data.length;
  for (let i = 0; i < n; i++) {
    const v = data[i];
    if (v < minHu) minHu = v;
    if (v > maxHu) maxHu = v;
    sum += v;
    if (v >= BONE_THRESHOLD_HU) boneCount++;
  }
  return {
    minHu: Number.isFinite(minHu) ? Number(minHu.toFixed(1)) : 0,
    meanHu: n > 0 ? Number((sum / n).toFixed(1)) : 0,
    maxHu: Number.isFinite(maxHu) ? Number(maxHu.toFixed(1)) : 0,
    boneFraction: n > 0 ? Number((boneCount / n).toFixed(4)) : 0,
  };
}

/**
 * Reconstruct the curved panoramic MPR and perpendicular buccal-lingual
 * cross-sections along `controlPointsMm` in patient-space millimetres.
 */
export function reconstructCbctPanorama(
  vol,
  controlPointsMm,
  {
    slabThicknessMm = 8,
    slabMode = "raysum",
    crossSectionSpacingMm = 4,
    crossSectionWidthMm = 24,
    crossSectionHeightMm = 28,
    stepMm = null,
    fillValue = DEFAULT_FILL_HU,
    archOrigin = "default-centered",
    signal = null,
    onProgress = null,
  } = {},
) {
  checkAbort(signal);
  const validatedControlPoints = validateArchControlPoints(controlPointsMm);

  const resolvedStepMm = resolveResampleStepMm(vol, validatedControlPoints, stepMm);
  onProgress?.(0.1, "Resampling arch spline and building curved panoramic MPR…");

  const panorama = buildCurvedMpr(vol, validatedControlPoints, {
    stepMm: resolvedStepMm,
    slabThicknessMm,
    slabMode,
    fillValue,
    signal,
  });
  checkAbort(signal);

  const totalArchLengthMm = Number(panorama.totalLengthMm.toFixed(2));
  const rawCount =
    Math.floor((panorama.totalLengthMm + 1e-6) / Math.max(0.5, crossSectionSpacingMm)) + 1;
  const sectionCount = Math.max(2, Math.min(MAX_CROSS_SECTIONS, rawCount));
  const effectiveSpacingMm =
    rawCount > MAX_CROSS_SECTIONS
      ? panorama.totalLengthMm / (sectionCount - 1)
      : crossSectionSpacingMm;

  const widthPx = Math.max(4, Math.round(crossSectionWidthMm / resolvedStepMm) + 1);
  const heightPx = Math.max(4, Math.round(crossSectionHeightMm / resolvedStepMm) + 1);
  const crossSections = [];

  for (let idx = 0; idx < sectionCount; idx++) {
    checkAbort(signal);
    const arcMm =
      idx === sectionCount - 1 && rawCount > MAX_CROSS_SECTIONS
        ? panorama.totalLengthMm
        : Math.min(panorama.totalLengthMm, idx * effectiveSpacingMm);
    const sample = interpolateArchSample(panorama.samples, arcMm);

    // +u = buccal (+normal), +v = inferior ([0, 0, -1]) so superior (+z) is at top.
    const oblique = extractObliqueSlice(vol, {
      centerMm: sample.point,
      uAxisMm: sample.normal,
      vAxisMm: [0, 0, -1],
      nAxisMm: sample.tangent,
      widthPx,
      heightPx,
      stepMm: resolvedStepMm,
      slabThicknessMm: 0,
      slabMode: "mean",
      fillValue,
    });
    const stats = summarizeSliceStats(oblique.data);
    crossSections.push({
      index: idx,
      arcMm: Number(arcMm.toFixed(2)),
      centerMm: sample.point.map((c) => Number(c.toFixed(2))),
      tangent: sample.tangent.map((c) => Number(c.toFixed(4))),
      normal: sample.normal.map((c) => Number(c.toFixed(4))),
      widthPx: oblique.width,
      heightPx: oblique.height,
      stepMm: resolvedStepMm,
      widthMm: Number(crossSectionWidthMm),
      heightMm: Number(crossSectionHeightMm),
      data: oblique.data,
      stats,
    });

    if (idx % 4 === 0 || idx === sectionCount - 1) {
      const frac = 0.55 + 0.35 * ((idx + 1) / sectionCount);
      onProgress?.(
        frac,
        `Extracting perpendicular cross-section ${idx + 1} / ${sectionCount}…`,
      );
    }
  }

  const activeCrossSectionIndex = Math.floor(crossSections.length / 2);
  const activeSection = crossSections[activeCrossSectionIndex];

  const metrics = {
    totalArchLengthMm,
    crossSectionCount: crossSections.length,
    effectiveCrossSectionSpacingMm: Number(effectiveSpacingMm.toFixed(2)),
    activeCrossSectionIndex,
    activeArcMm: activeSection.arcMm,
    crossSectionWidthMm: Number(crossSectionWidthMm),
    crossSectionHeightMm: Number(crossSectionHeightMm),
    slabThicknessMm: Number(slabThicknessMm),
    slabMode,
    resampleStepMm: resolvedStepMm,
    panoramaDims: [panorama.width, panorama.height],
    panoramaZRangeMm: [Number(panorama.zMinMm.toFixed(2)), Number(panorama.zMaxMm.toFixed(2))],
    volumeDims: [...vol.dims],
    volumeSpacingMm: vol.spacing.map((s) => Number(s.toFixed(4))),
    affineSource: vol.affineSource,
    archControlPointCount: controlPointsMm.length,
    archOrigin,
    archProvenanceNote: describeArchOrigin(archOrigin),
  };

  return {
    panorama,
    crossSections,
    controlPointsMm: cloneArchPoints(controlPointsMm),
    metrics,
  };
}

/**
 * Encode the curved panoramic MPR as a compressed 3D NIfTI-1 (.nii.gz) volume
 * with physical arch-length (X), superior-inferior (Y), and slab-thickness (Z) spacing.
 */
export async function encodePanoramaNiftiGz(reconstruction) {
  const { panorama, metrics } = reconstruction;
  const { width, height, stepMm, zMinMm, data } = panorama;
  // Flip rows so NIfTI j=0 is inferior (zMinMm) and j=height-1 is superior (zMaxMm).
  const oriented = new Float32Array(width * height);
  for (let row = 0; row < height; row++) {
    const srcRow = (height - 1 - row) * width;
    const dstRow = row * width;
    for (let col = 0; col < width; col++) {
      oriented[dstRow + col] = data[srcRow + col];
    }
  }
  const slabZ = Math.max(0.5, Number(metrics.slabThicknessMm) || 1);
  const affine = [
    stepMm, 0, 0, 0,
    0, stepMm, 0, zMinMm,
    0, 0, slabZ, 0,
    0, 0, 0, 1,
  ];
  return encodeNiftiGz({
    dims: [width, height, 1],
    affine,
    data: oriented,
    datatype: "FLOAT32",
    descrip: `CBCT Panorama ${metrics.slabMode} ${metrics.slabThicknessMm}mm`,
    sformCode: 0,
  });
}

/**
 * Build arch geometry and per-cross-section metrics CSV text.
 */
export function buildPanoramaMetricsCsv(reconstruction, { inputName = "" } = {}) {
  const { crossSections, metrics } = reconstruction;
  const headers = [
    "input_name",
    "section_number",
    "arc_mm",
    "center_x_mm",
    "center_y_mm",
    "center_z_mm",
    "buccal_normal_x",
    "buccal_normal_y",
    "buccal_lingual_extent_mm",
    "superior_inferior_extent_mm",
    "min_hu",
    "mean_hu",
    "max_hu",
    "bone_fraction",
    "total_arch_length_mm",
    "cross_section_count",
    "slab_thickness_mm",
    "slab_mode",
    "volume_spacing_mm",
    "affine_source",
    "arch_origin",
  ];
  const spacingStr = metrics.volumeSpacingMm.map((v) => v.toFixed(3)).join("x");
  const rows = crossSections.map((sec) => [
    inputName,
    sec.index + 1,
    sec.arcMm.toFixed(2),
    sec.centerMm[0].toFixed(2),
    sec.centerMm[1].toFixed(2),
    sec.centerMm[2].toFixed(2),
    sec.normal[0].toFixed(4),
    sec.normal[1].toFixed(4),
    sec.widthMm.toFixed(1),
    sec.heightMm.toFixed(1),
    sec.stats.minHu.toFixed(1),
    sec.stats.meanHu.toFixed(1),
    sec.stats.maxHu.toFixed(1),
    sec.stats.boneFraction.toFixed(4),
    metrics.totalArchLengthMm.toFixed(2),
    metrics.crossSectionCount,
    metrics.slabThicknessMm.toFixed(1),
    metrics.slabMode,
    spacingStr,
    metrics.affineSource,
    metrics.archOrigin,
  ]);
  return buildCsv(headers, rows);
}

/**
 * Build structured JSON provenance and arch geometry report.
 */
export function buildPanoramaProvenanceJson(
  reconstruction,
  {
    inputName = "",
    inputSha256 = "",
    isReferencePhantom = false,
    activeIndex = null,
    warnings = [],
  } = {},
) {
  const { metrics, controlPointsMm, crossSections } = reconstruction;
  const resolvedActive =
    activeIndex !== null && activeIndex >= 0 && activeIndex < crossSections.length
      ? activeIndex
      : metrics.activeCrossSectionIndex;
  const activeSection = crossSections[resolvedActive] ?? crossSections[0];

  const base = buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputName,
    imageWidth: metrics.panoramaDims[0],
    imageHeight: metrics.panoramaDims[1],
    calibration: {
      kind: metrics.affineSource,
      spacingMm: metrics.volumeSpacingMm,
      resampleStepMm: metrics.resampleStepMm,
    },
    notation: "patient-mm",
    parameters: {
      slabThicknessMm: metrics.slabThicknessMm,
      slabMode: metrics.slabMode,
      crossSectionSpacingMm: metrics.effectiveCrossSectionSpacingMm,
      crossSectionWidthMm: metrics.crossSectionWidthMm,
      crossSectionHeightMm: metrics.crossSectionHeightMm,
    },
    landmarks: {
      archControlPointsMm: controlPointsMm,
    },
    results: {
      totalArchLengthMm: metrics.totalArchLengthMm,
      crossSectionCount: metrics.crossSectionCount,
      activeCrossSectionIndex: resolvedActive,
      activeArcMm: activeSection ? activeSection.arcMm : 0,
      crossSectionWidthMm: metrics.crossSectionWidthMm,
      crossSectionHeightMm: metrics.crossSectionHeightMm,
      panoramaDims: metrics.panoramaDims,
      panoramaZRangeMm: metrics.panoramaZRangeMm,
      volumeDims: metrics.volumeDims,
      volumeSpacingMm: metrics.volumeSpacingMm,
      affineSource: metrics.affineSource,
      archOrigin: metrics.archOrigin,
      archProvenanceNote: metrics.archProvenanceNote,
      isReferencePhantom: Boolean(isReferencePhantom),
      inputSha256,
      crossSections: crossSections.map((sec) => ({
        index: sec.index,
        arcMm: sec.arcMm,
        centerMm: sec.centerMm,
        tangent: sec.tangent,
        normal: sec.normal,
        widthMm: sec.widthMm,
        heightMm: sec.heightMm,
        stats: sec.stats,
      })),
    },
    warnings,
  });

  return {
    ...base,
    disclaimer: DENTAL_DISCLAIMER,
  };
}

/**
 * Pure RGBA panoramic PNG encoder (works in both Node and browser).
 * Draws a subtle vertical indicator for the active cross-section column.
 */
export function renderPanoramaPngBytes(
  reconstruction,
  { windowWidth = 2500, windowLevel = 500, activeIndex = null } = {},
) {
  const { panorama, crossSections, metrics } = reconstruction;
  const wl = computePanoramaDisplayWindow({
    windowWidth,
    windowLevel,
    slabMode: metrics.slabMode,
    slabThicknessMm: metrics.slabThicknessMm,
    stepMm: panorama.stepMm,
  });
  const rgba = sliceToRgba(panorama.data, panorama.width, panorama.height, {
    windowWidth: wl.windowWidth,
    windowCenter: wl.windowCenter,
  });

  const idx =
    activeIndex !== null && activeIndex >= 0 && activeIndex < crossSections.length
      ? activeIndex
      : metrics.activeCrossSectionIndex;
  const activeSec = crossSections[idx];
  if (activeSec && panorama.totalLengthMm > 0) {
    const col = Math.max(
      0,
      Math.min(
        panorama.width - 1,
        Math.round((activeSec.arcMm / panorama.totalLengthMm) * (panorama.width - 1)),
      ),
    );
    for (let row = 0; row < panorama.height; row += 2) {
      const o = (row * panorama.width + col) * 4;
      rgba[o] = 34;
      rgba[o + 1] = 197;
      rgba[o + 2] = 94;
      rgba[o + 3] = 255;
    }
  }

  return encodeRgbaToPng(rgba, panorama.width, panorama.height);
}

/**
 * Pure RGBA cross-section montage PNG encoder (works in both Node and browser).
 * Tiles cross-sections into a compact grid with borders and active highlight.
 */
export function renderCrossSectionMontagePngBytes(
  reconstruction,
  { windowWidth = 2500, windowLevel = 500, activeIndex = null, maxTiles = 24 } = {},
) {
  const { crossSections, metrics } = reconstruction;
  const total = crossSections.length;
  if (total === 0) {
    return encodeRgbaToPng(new Uint8ClampedArray(4), 1, 1);
  }
  const activeIdx =
    activeIndex !== null && activeIndex >= 0 && activeIndex < total
      ? activeIndex
      : metrics.activeCrossSectionIndex;

  const selected = [];
  if (total <= maxTiles) {
    for (let i = 0; i < total; i++) selected.push(crossSections[i]);
  } else {
    for (let k = 0; k < maxTiles; k++) {
      const idx = Math.round((k / (maxTiles - 1)) * (total - 1));
      selected.push(crossSections[idx]);
    }
  }

  const tileW = selected[0].widthPx;
  const tileH = selected[0].heightPx;
  const cols = Math.min(selected.length, Math.max(2, Math.ceil(Math.sqrt(selected.length))));
  const rows = Math.ceil(selected.length / cols);
  const pad = 6;
  const outW = cols * tileW + (cols + 1) * pad;
  const outH = rows * tileH + (rows + 1) * pad;
  const out = new Uint8ClampedArray(outW * outH * 4);

  // Dark neutral background
  for (let i = 0; i < outW * outH; i++) {
    const o = i * 4;
    out[o] = 18;
    out[o + 1] = 22;
    out[o + 2] = 28;
    out[o + 3] = 255;
  }

  for (let t = 0; t < selected.length; t++) {
    const sec = selected[t];
    const c = t % cols;
    const r = Math.floor(t / cols);
    const ox = pad + c * (tileW + pad);
    const oy = pad + r * (tileH + pad);
    const tileRgba = sliceToRgba(sec.data, sec.widthPx, sec.heightPx, {
      windowWidth,
      windowCenter: windowLevel,
    });
    for (let y = 0; y < sec.heightPx; y++) {
      const srcOff = y * sec.widthPx * 4;
      const dstOff = ((oy + y) * outW + ox) * 4;
      out.set(tileRgba.subarray(srcOff, srcOff + sec.widthPx * 4), dstOff);
    }
    const isActive = sec.index === activeIdx;
    const border = isActive ? [34, 197, 94] : [71, 85, 105];
    for (let x = ox - 1; x <= ox + tileW; x++) {
      for (const y of [oy - 1, oy + tileH]) {
        if (x >= 0 && x < outW && y >= 0 && y < outH) {
          const o = (y * outW + x) * 4;
          out[o] = border[0];
          out[o + 1] = border[1];
          out[o + 2] = border[2];
          out[o + 3] = 255;
        }
      }
    }
    for (let y = oy - 1; y <= oy + tileH; y++) {
      for (const x of [ox - 1, ox + tileW]) {
        if (x >= 0 && x < outW && y >= 0 && y < outH) {
          const o = (y * outW + x) * 4;
          out[o] = border[0];
          out[o + 1] = border[1];
          out[o + 2] = border[2];
          out[o + 3] = 255;
        }
      }
    }
  }

  return encodeRgbaToPng(out, outW, outH);
}
