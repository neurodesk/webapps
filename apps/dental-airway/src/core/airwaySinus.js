// Pure 3D CBCT pharyngeal airway (MCA & volume) and maxillary sinus (+ virtual graft fill)
// volumetry engine. Safe in Node unit tests and browser Web Workers (no DOM access).
import {
  cross3,
  regionGrow3d,
  voxelToWorld,
  worldToVoxel,
} from "@neurodesk/dental-core/volume3d";
import { APP, readSettings } from "../config.js";

function roundTo(value, decimals = 3) {
  if (!Number.isFinite(value)) return null;
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}

/**
 * Exact physical area (mm²) of one axial (i, j) pixel from the 4×4 NIfTI affine.
 */
export function axialPixelAreaMm2(affine) {
  const col0 = [affine[0], affine[4], affine[8]];
  const col1 = [affine[1], affine[5], affine[9]];
  const c = cross3(col0, col1);
  return Math.hypot(c[0], c[1], c[2]);
}

/**
 * Compute the world-space Z range [zMinMm, zMaxMm] along the volume center column.
 */
export function volumeZRangeMm(vol) {
  const [nx, ny, nz] = vol.dims;
  const ci = (nx - 1) * 0.5;
  const cj = (ny - 1) * 0.5;
  const zFirst = voxelToWorld(vol.affine, ci, cj, 0)[2];
  const zLast = voxelToWorld(vol.affine, ci, cj, nz - 1)[2];
  return [Math.min(zFirst, zLast), Math.max(zFirst, zLast)];
}

/**
 * Convert optional patient-space [zMinMm, zMaxMm] bounds into axial slice indices [z0, z1].
 */
export function zBoundsMmToSliceRange(vol, zMinMm, zMaxMm, refIJ = null) {
  const [nx, ny, nz] = vol.dims;
  if (zMinMm === null && zMaxMm === null) {
    const [lo, hi] = volumeZRangeMm(vol);
    return { z0: 0, z1: nz - 1, zMinActualMm: lo, zMaxActualMm: hi };
  }
  const ri = refIJ ? refIJ[0] : (nx - 1) * 0.5;
  const rj = refIJ ? refIJ[1] : (ny - 1) * 0.5;
  const loBound = zMinMm !== null ? zMinMm : -Infinity;
  const hiBound = zMaxMm !== null ? zMaxMm : Infinity;

  let z0 = nz;
  let z1 = -1;
  let zMinActual = Infinity;
  let zMaxActual = -Infinity;
  for (let k = 0; k < nz; k++) {
    const zMm = voxelToWorld(vol.affine, ri, rj, k)[2];
    if (zMm >= loBound - 1e-6 && zMm <= hiBound + 1e-6) {
      if (k < z0) z0 = k;
      if (k > z1) z1 = k;
      if (zMm < zMinActual) zMinActual = zMm;
      if (zMm > zMaxActual) zMaxActual = zMm;
    }
  }
  if (z1 < z0) {
    throw new Error(
      `No axial slices fall inside Z range [${zMinMm ?? "−∞"}, ${zMaxMm ?? "+∞"}] mm.`,
    );
  }
  return { z0, z1, zMinActualMm: zMinActual, zMaxActualMm: zMaxActual };
}

/**
 * Extract an axis-aligned 2D slice from a 3D Uint8Array mask with the exact orientation
 * used by `extractOrthoSlice` in `@neurodesk/dental-core/volume3d`.
 */
export function extractOrthoMaskSlice(mask, dims, plane, index) {
  if (!mask || mask.length === 0) return null;
  const [nx, ny, nz] = dims;
  const xy = nx * ny;
  if (plane === "axial") {
    const k = Math.max(0, Math.min(nz - 1, Math.round(index)));
    const out = new Uint8Array(nx * ny);
    const base = k * xy;
    for (let j = 0; j < ny; j++) {
      const srcRow = (ny - 1 - j) * nx;
      const dstRow = j * nx;
      for (let i = 0; i < nx; i++) {
        out[dstRow + i] = mask[base + srcRow + i];
      }
    }
    return out;
  }
  if (plane === "coronal") {
    const j = Math.max(0, Math.min(ny - 1, Math.round(index)));
    const out = new Uint8Array(nx * nz);
    for (let k = 0; k < nz; k++) {
      const srcZ = (nz - 1 - k) * xy + j * nx;
      const dstRow = k * nx;
      for (let i = 0; i < nx; i++) {
        out[dstRow + i] = mask[srcZ + i];
      }
    }
    return out;
  }
  const i = Math.max(0, Math.min(nx - 1, Math.round(index)));
  const out = new Uint8Array(ny * nz);
  for (let k = 0; k < nz; k++) {
    const srcZ = (nz - 1 - k) * xy;
    const dstRow = k * ny;
    for (let j = 0; j < ny; j++) {
      out[dstRow + j] = mask[srcZ + j * nx + i];
    }
  }
  return out;
}

/**
 * Compute slice-by-slice axial cross-sectional area profile, MCA, AP/lateral diameters,
 * and 3D bounding extents from a binary segmentation mask.
 */
export function computeAxialAreaProfile(mask, vol) {
  const [nx, ny, nz] = vol.dims;
  const [sx, sy, sz] = vol.spacing;
  const xy = nx * ny;
  const pixelArea = axialPixelAreaMm2(vol.affine);

  const occupied = [];
  let totalVoxels = 0;
  let gMinI = nx;
  let gMaxI = -1;
  let gMinJ = ny;
  let gMaxJ = -1;
  let gMinK = nz;
  let gMaxK = -1;

  for (let k = 0; k < nz; k++) {
    const base = k * xy;
    let count = 0;
    let minI = nx;
    let maxI = -1;
    let minJ = ny;
    let maxJ = -1;
    let sumI = 0;
    let sumJ = 0;

    for (let j = 0; j < ny; j++) {
      const row = base + j * nx;
      for (let i = 0; i < nx; i++) {
        if (!mask[row + i]) continue;
        count++;
        sumI += i;
        sumJ += j;
        if (i < minI) minI = i;
        if (i > maxI) maxI = i;
        if (j < minJ) minJ = j;
        if (j > maxJ) maxJ = j;
      }
    }

    if (count > 0) {
      totalVoxels += count;
      if (minI < gMinI) gMinI = minI;
      if (maxI > gMaxI) gMaxI = maxI;
      if (minJ < gMinJ) gMinJ = minJ;
      if (maxJ > gMaxJ) gMaxJ = maxJ;
      if (k < gMinK) gMinK = k;
      if (k > gMaxK) gMaxK = k;

      const cx = sumI / count;
      const cy = sumJ / count;
      const centroidMm = voxelToWorld(vol.affine, cx, cy, k);
      occupied.push({
        sliceIndex: k,
        zMm: roundTo(centroidMm[2], 3),
        voxelCount: count,
        areaMm2: roundTo(count * pixelArea, 3),
        lateralMm: roundTo((maxI - minI + 1) * sx, 3),
        apMm: roundTo((maxJ - minJ + 1) * sy, 3),
        centroidMm: centroidMm.map((v) => roundTo(v, 2)),
      });
    }
  }

  occupied.sort((a, b) => a.zMm - b.zMm);

  if (occupied.length === 0) {
    return {
      slices: [],
      voxelCount: 0,
      volumeMm3: 0,
      volumeCm3: 0,
      heightMm: 0,
      meanAreaMm2: 0,
      maxAreaMm2: 0,
      zMinOccupiedMm: null,
      zMaxOccupiedMm: null,
      extentsMm: { ml: 0, ap: 0, si: 0 },
      mca: null,
    };
  }

  const volumeMm3 = totalVoxels * vol.voxelVolumeMm3;
  const volumeCm3 = volumeMm3 / 1000;
  const zMinOccupiedMm = occupied[0].zMm;
  const zMaxOccupiedMm = occupied[occupied.length - 1].zMm;
  const heightMm = zMaxOccupiedMm - zMinOccupiedMm + sz;

  let sumArea = 0;
  let minArea = Infinity;
  let maxArea = -Infinity;
  for (const s of occupied) {
    sumArea += s.areaMm2;
    if (s.areaMm2 < minArea) minArea = s.areaMm2;
    if (s.areaMm2 > maxArea) maxArea = s.areaMm2;
  }
  const meanAreaMm2 = sumArea / occupied.length;

  // Break exact area ties by selecting the center slice of the minimum-area plateau.
  const tiedMca = occupied.filter((s) => Math.abs(s.areaMm2 - minArea) <= 1e-6);
  const mcaSlice = tiedMca[Math.floor(tiedMca.length / 2)];

  return {
    slices: occupied,
    voxelCount: totalVoxels,
    volumeMm3: roundTo(volumeMm3, 2),
    volumeCm3: roundTo(volumeCm3, 4),
    heightMm: roundTo(heightMm, 2),
    meanAreaMm2: roundTo(meanAreaMm2, 2),
    maxAreaMm2: roundTo(maxArea, 2),
    zMinOccupiedMm: roundTo(zMinOccupiedMm, 2),
    zMaxOccupiedMm: roundTo(zMaxOccupiedMm, 2),
    extentsMm: {
      ml: roundTo((gMaxI - gMinI + 1) * sx, 2),
      ap: roundTo((gMaxJ - gMinJ + 1) * sy, 2),
      si: roundTo(heightMm, 2),
    },
    mca: {
      areaMm2: roundTo(mcaSlice.areaMm2, 2),
      zMm: roundTo(mcaSlice.zMm, 2),
      sliceIndex: mcaSlice.sliceIndex,
      apMm: roundTo(mcaSlice.apMm, 2),
      lateralMm: roundTo(mcaSlice.lateralMm, 2),
      voxelCount: mcaSlice.voxelCount,
      centroidMm: mcaSlice.centroidMm,
    },
  };
}

/**
 * Compute virtual maxillary sinus-floor elevation graft fill volume from a segmented sinus mask:
 * volume of all segmented sinus voxels whose world Z lies in [floorZ, floorZ + liftHeightMm].
 */
export function computeVirtualSinusGraft(mask, vol, liftHeightMm) {
  const [nx, ny, nz] = vol.dims;
  const xy = nx * ny;
  const a8 = vol.affine[8];
  const a9 = vol.affine[9];
  const a10 = vol.affine[10];
  const a11 = vol.affine[11];

  let floorZ = Infinity;
  let roofZ = -Infinity;
  let totalSinusVoxels = 0;

  for (let k = 0; k < nz; k++) {
    const base = k * xy;
    for (let j = 0; j < ny; j++) {
      const row = base + j * nx;
      for (let i = 0; i < nx; i++) {
        if (!mask[row + i]) continue;
        totalSinusVoxels++;
        const z = a8 * i + a9 * j + a10 * k + a11;
        if (z < floorZ) floorZ = z;
        if (z > roofZ) roofZ = z;
      }
    }
  }

  const graftMask = new Uint8Array(nx * ny * nz);
  if (totalSinusVoxels === 0 || !Number.isFinite(floorZ)) {
    return {
      graftMask,
      liftHeightMm: roundTo(liftHeightMm, 2),
      floorZMm: null,
      roofZMm: null,
      graftTopZMm: null,
      graftVoxelCount: 0,
      graftVolumeMm3: 0,
      graftVolumeCm3: 0,
      graftFractionPct: 0,
    };
  }

  const topZ = floorZ + liftHeightMm;
  let graftVoxels = 0;
  if (liftHeightMm > 0) {
    for (let k = 0; k < nz; k++) {
      const base = k * xy;
      for (let j = 0; j < ny; j++) {
        const row = base + j * nx;
        for (let i = 0; i < nx; i++) {
          const idx = row + i;
          if (!mask[idx]) continue;
          const z = a8 * i + a9 * j + a10 * k + a11;
          if (z >= floorZ - 1e-6 && z <= topZ + 1e-6) {
            graftMask[idx] = 1;
            graftVoxels++;
          }
        }
      }
    }
  }

  const graftVolumeMm3 = graftVoxels * vol.voxelVolumeMm3;
  const graftVolumeCm3 = graftVolumeMm3 / 1000;
  const graftFractionPct = (graftVoxels / totalSinusVoxels) * 100;

  return {
    graftMask,
    liftHeightMm: roundTo(liftHeightMm, 2),
    floorZMm: roundTo(floorZ, 2),
    roofZMm: roundTo(roofZ, 2),
    graftTopZMm: roundTo(topZ, 2),
    graftVoxelCount: graftVoxels,
    graftVolumeMm3: roundTo(graftVolumeMm3, 2),
    graftVolumeCm3: roundTo(graftVolumeCm3, 4),
    graftFractionPct: roundTo(graftFractionPct, 2),
  };
}

/**
 * Full leak-guarded segmentation and morphometric measurement for pharyngeal airway
 * or maxillary sinus (+ virtual sinus-floor graft fill).
 */
export function segmentAirwayOrSinus(vol, rawSettings = {}, { signal = null } = {}) {
  if (!vol || !vol.dims || !vol.data || !vol.affine || !vol.invAffine) {
    throw new Error("A decoded 3D CBCT NIfTI volume is required.");
  }
  const settings = readSettings(rawSettings);
  if (!settings.seedMm) {
    throw new Error(
      "Place a seed point inside the target cavity (or pass seedMmJson) before running segmentation.",
    );
  }

  const [nx, ny, nz] = vol.dims;
  const [fi, fj, fk] = worldToVoxel(
    vol.invAffine,
    settings.seedMm[0],
    settings.seedMm[1],
    settings.seedMm[2],
  );
  const si = Math.round(fi);
  const sj = Math.round(fj);
  const sk = Math.round(fk);
  if (si < 0 || si >= nx || sj < 0 || sj >= ny || sk < 0 || sk >= nz) {
    throw new Error(
      `Seed point (${settings.seedMm.map((v) => v.toFixed(1)).join(", ")} mm) lies outside the CBCT volume bounds.`,
    );
  }

  const zRange = zBoundsMmToSliceRange(vol, settings.zMinMm, settings.zMaxMm, [si, sj]);
  if (sk < zRange.z0 || sk > zRange.z1) {
    throw new Error(
      `Seed Z (${settings.seedMm[2].toFixed(1)} mm) lies outside the active Z bounds [${zRange.zMinActualMm.toFixed(1)}, ${zRange.zMaxActualMm.toFixed(1)}] mm.`,
    );
  }

  const minVal = Math.min(-4000, (vol.minVal ?? -1000) - 1);
  const region = regionGrow3d(vol, [si, sj, sk], {
    minVal,
    maxVal: settings.maxIntensity,
    boundsVox: { z0: zRange.z0, z1: zRange.z1 },
    maxVoxels: 2_000_000,
    signal,
  });

  if (region.voxelCount === 0) {
    throw new Error(
      `Seed voxel intensity (${region.seedIntensity.toFixed(0)}) exceeds the upper air threshold (${settings.maxIntensity}). Place the seed inside the dark air cavity or raise the threshold.`,
    );
  }

  const profile = computeAxialAreaProfile(region.mask, vol);
  const graftInfo =
    settings.mode === "sinus"
      ? computeVirtualSinusGraft(region.mask, vol, settings.graftLiftMm)
      : null;

  const warnings = [...(vol.warnings || [])];
  if (region.touchedBoundary) {
    warnings.push(
      "Leak guard triggered: segmented cavity reached the volume exterior boundary. Lower the upper threshold or narrow the Z bounds.",
    );
  }
  if (region.truncatedByBudget) {
    warnings.push(
      "Leak guard triggered: segmented region hit the 2,000,000-voxel safety limit and was truncated.",
    );
  }

  const seedWorldActual = voxelToWorld(vol.affine, si, sj, sk).map((v) => roundTo(v, 2));

  const analysis = {
    mode: settings.mode,
    disclaimer: APP.disclaimer,
    parameters: {
      mode: settings.mode,
      maxIntensity: settings.maxIntensity,
      minIntensity: minVal,
      zMinMm: settings.zMinMm,
      zMaxMm: settings.zMaxMm,
      activeZMinMm: roundTo(zRange.zMinActualMm, 2),
      activeZMaxMm: roundTo(zRange.zMaxActualMm, 2),
      activeSliceRange: [zRange.z0, zRange.z1],
      graftLiftMm: settings.mode === "sinus" ? settings.graftLiftMm : null,
      seedMm: settings.seedMm.map((v) => roundTo(v, 2)),
      seedVoxel: [si, sj, sk],
      seedWorldMm: seedWorldActual,
      seedIntensity: roundTo(region.seedIntensity, 1),
    },
    volume: {
      dims: [...vol.dims],
      spacingMm: vol.spacing.map((v) => roundTo(v, 4)),
      voxelVolumeMm3: roundTo(vol.voxelVolumeMm3, 4),
      affineSource: vol.affineSource,
      datatype: vol.datatype,
    },
    leakGuard: {
      touchedBoundary: region.touchedBoundary,
      truncatedByBudget: region.truncatedByBudget,
      passed: !region.touchedBoundary && !region.truncatedByBudget,
    },
    metrics: {
      voxelCount: profile.voxelCount,
      volumeMm3: profile.volumeMm3,
      volumeCm3: profile.volumeCm3,
      heightMm: profile.heightMm,
      meanAreaMm2: profile.meanAreaMm2,
      maxAreaMm2: profile.maxAreaMm2,
      zMinOccupiedMm: profile.zMinOccupiedMm,
      zMaxOccupiedMm: profile.zMaxOccupiedMm,
      extentsMm: profile.extentsMm,
      mca: profile.mca,
      sinus: graftInfo
        ? {
            volumeMm3: profile.volumeMm3,
            volumeCm3: profile.volumeCm3,
            floorZMm: graftInfo.floorZMm,
            roofZMm: graftInfo.roofZMm,
            superiorExtentMm: profile.extentsMm.si,
            apExtentMm: profile.extentsMm.ap,
            mlExtentMm: profile.extentsMm.ml,
            graftLiftMm: graftInfo.liftHeightMm,
            graftTopZMm: graftInfo.graftTopZMm,
            graftVoxelCount: graftInfo.graftVoxelCount,
            graftVolumeMm3: graftInfo.graftVolumeMm3,
            graftVolumeCm3: graftInfo.graftVolumeCm3,
            graftFractionPct: graftInfo.graftFractionPct,
          }
        : null,
    },
    profile: profile.slices,
    warnings,
  };

  return {
    analysis,
    mask: region.mask,
    graftMask: graftInfo ? graftInfo.graftMask : new Uint8Array(0),
  };
}
