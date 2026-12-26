// Pure-geometry 4-ellipsoid anatomical brain prior in canonical LPS SRI24 voxel coordinates
// (240 x 240 x 155, 1 mm isotropic). Provides a fast (~15 ms), zero-external-asset, Apache-2.0
// anatomical reference for both auto-mode skull detection and independent post-strip alignment QC.
//
// Calibrated geometry (cerebrum + temporal/lower cerebrum + cerebellum + brainstem):
//   - Dice vs SRI24 skull-stripped brain: 0.947
//   - Outside +8 mm dilated envelope on genuine BraTS/UPENN/SRI24 brains: <= 0.0001
import { SRI24_BRAIN_CENTROID_VOX, SRI24_DIMS } from './template.js';

export const SRI24_BRAIN_ELLIPSOIDS = Object.freeze([
  Object.freeze([118.7, 130, 82, 65, 86, 54]), // cerebrum superior/main
  Object.freeze([118.7, 141, 59, 68, 76, 36]), // cerebrum inferior/temporal
  Object.freeze([117.7, 165, 35, 56, 34, 28]), // cerebellum
  Object.freeze([117.7, 150, 34, 23, 25, 30]), // brainstem
]);

const priorCache = new Map();

/**
 * Build (and cache) a binary Uint8Array brain mask on the 240 x 240 x 155 LPS SRI24 grid,
 * optionally expanded isotropically by `marginMm` (in mm / voxels).
 */
export function getSri24BrainPrior(marginMm = 0) {
  const key = Number(marginMm);
  const cached = priorCache.get(key);
  if (cached) return cached;

  const [nx, ny, nz] = SRI24_DIMS;
  const mask = new Uint8Array(nx * ny * nz);
  let minX = nx; let maxX = -1;
  let minY = ny; let maxY = -1;
  let minZ = nz; let maxZ = -1;
  let count = 0;

  let idx = 0;
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++, idx++) {
        for (let e = 0; e < SRI24_BRAIN_ELLIPSOIDS.length; e++) {
          const [cx, cy, cz, rx, ry, rz] = SRI24_BRAIN_ELLIPSOIDS[e];
          const dx = (x - cx) / (rx + key);
          const dy = (y - cy) / (ry + key);
          const dz = (z - cz) / (rz + key);
          if (dx * dx + dy * dy + dz * dz <= 1) {
            mask[idx] = 1;
            count++;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
            if (z < minZ) minZ = z;
            if (z > maxZ) maxZ = z;
            break;
          }
        }
      }
    }
  }

  const entry = Object.freeze({
    mask,
    count,
    extentsMm: Object.freeze([maxX - minX + 1, maxY - minY + 1, maxZ - minZ + 1]),
  });
  priorCache.set(key, entry);
  return entry;
}

/**
 * Compare a 240 x 240 x 155 binary mask (or numeric foreground array) against the anatomical
 * SRI24 brain prior and its +8 mm dilated envelope. Set `flipXY: true` for BraTS-MET RAS-stored
 * volumes whose X and Y voxel axes are reversed relative to canonical LPS SRI24.
 */
export function compareMaskToSri24Prior(maskOrData, dims = SRI24_DIMS, { flipXY = false, threshold = 0 } = {}) {
  const [nx, ny, nz] = dims;
  if (nx !== SRI24_DIMS[0] || ny !== SRI24_DIMS[1] || nz !== SRI24_DIMS[2]) {
    return null;
  }
  const prior0 = getSri24BrainPrior(0);
  const prior8 = getSri24BrainPrior(8);
  const m0 = prior0.mask;
  const m8 = prior8.mask;
  const plane = nx * ny;

  let fgCount = 0;
  let inter0 = 0;
  let outside8 = 0;
  let sx = 0; let sy = 0; let sz = 0;
  let minX = nx; let maxX = -1;
  let minY = ny; let maxY = -1;
  let minZ = nz; let maxZ = -1;
  // Track superior vs inferior mass to catch head-foot flips even when bounding box looks symmetric.
  let superiorCount = 0;
  let inferiorCount = 0;

  for (let z = 0; z < nz; z++) {
    const zOff = z * plane;
    for (let y = 0; y < ny; y++) {
      const sySrc = flipXY ? ny - 1 - y : y;
      const dstRow = zOff + y * nx;
      const srcRow = zOff + sySrc * nx;
      for (let x = 0; x < nx; x++) {
        const sxSrc = flipXY ? nx - 1 - x : x;
        const active = maskOrData[srcRow + sxSrc] > threshold;
        if (!active) continue;
        const idx = dstRow + x;
        fgCount++;
        sx += x;
        sy += y;
        sz += z;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
        if (m0[idx]) inter0++;
        if (!m8[idx]) outside8++;
        if (z >= 78) superiorCount++;
        else inferiorCount++;
      }
    }
  }

  if (fgCount === 0) {
    return {
      voxelCount: 0,
      dice: 0,
      outsideDilated8mmFraction: 1,
      centroidVox: [0, 0, 0],
      centroidOffsetMm: Infinity,
      extentsMm: [0, 0, 0],
      extentRatio: [0, 0, 0],
      superiorFraction: 0,
    };
  }

  const cx = sx / fgCount;
  const cy = sy / fgCount;
  const cz = sz / fgCount;
  const centroidOffsetMm = Math.hypot(
    cx - SRI24_BRAIN_CENTROID_VOX[0],
    cy - SRI24_BRAIN_CENTROID_VOX[1],
    cz - SRI24_BRAIN_CENTROID_VOX[2],
  );
  const extentsMm = [maxX - minX + 1, maxY - minY + 1, maxZ - minZ + 1];
  const extentRatio = extentsMm.map((e, axis) => Number((e / prior0.extentsMm[axis]).toFixed(3)));
  const dice = (2 * inter0) / (fgCount + prior0.count);
  const outsideDilated8mmFraction = outside8 / fgCount;

  return {
    voxelCount: fgCount,
    dice: Number(dice.toFixed(4)),
    outsideDilated8mmFraction: Number(outsideDilated8mmFraction.toFixed(4)),
    centroidVox: [Number(cx.toFixed(2)), Number(cy.toFixed(2)), Number(cz.toFixed(2))],
    centroidOffsetMm: Number(centroidOffsetMm.toFixed(2)),
    extentsMm,
    extentRatio,
    superiorFraction: Number((superiorCount / fgCount).toFixed(4)),
  };
}
