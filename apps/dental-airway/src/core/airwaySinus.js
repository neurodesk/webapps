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
 * Compute the full world-space Z range [zMinMm, zMaxMm] across all 8 volume corners
 * (required for oblique or rotated CBCT volumes).
 */
export function volumeZRangeMm(vol) {
  const [nx, ny, nz] = vol.dims;
  let zMin = Infinity;
  let zMax = -Infinity;
  const xs = [0, nx - 1];
  const ys = [0, ny - 1];
  const zs = [0, nz - 1];
  for (const ci of xs) {
    for (const cj of ys) {
      for (const ck of zs) {
        const zCorner = voxelToWorld(vol.affine, ci, cj, ck)[2];
        if (zCorner < zMin) zMin = zCorner;
        if (zCorner > zMax) zMax = zCorner;
      }
    }
  }
  return [zMin, zMax];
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
 * Compute slice-by-slice axial cross-sectional area profile, axial-plane MCA,
 * affine-aware AP (world Y) and lateral (world X) diameters, and 3D bounding extents
 * in patient-space millimetres from a binary segmentation mask.
 */
export function computeAxialAreaProfile(mask, vol) {
  const [nx, ny, nz] = vol.dims;
  const xy = nx * ny;
  const pixelArea = axialPixelAreaMm2(vol.affine);
  const voxSpanX = Math.max(1e-6, Math.hypot(vol.affine[0], vol.affine[1], vol.affine[2]));
  const voxSpanY = Math.max(1e-6, Math.hypot(vol.affine[4], vol.affine[5], vol.affine[6]));
  const voxSpanZ = Math.max(1e-6, Math.hypot(vol.affine[8], vol.affine[9], vol.affine[10]));

  const occupied = [];
  let totalVoxels = 0;
  let gMinK = nz;
  let gMaxK = -1;
  let gMinWx = Infinity;
  let gMaxWx = -Infinity;
  let gMinWy = Infinity;
  let gMaxWy = -Infinity;
  let gMinWz = Infinity;
  let gMaxWz = -Infinity;

  for (let k = 0; k < nz; k++) {
    const base = k * xy;
    let count = 0;
    let minWx = Infinity;
    let maxWx = -Infinity;
    let minWy = Infinity;
    let maxWy = -Infinity;
    let sumI = 0;
    let sumJ = 0;

    for (let j = 0; j < ny; j++) {
      const row = base + j * nx;
      for (let i = 0; i < nx; i++) {
        if (!mask[row + i]) continue;
        count++;
        sumI += i;
        sumJ += j;
        const [wx, wy, wz] = voxelToWorld(vol.affine, i, j, k);
        if (wx < minWx) minWx = wx;
        if (wx > maxWx) maxWx = wx;
        if (wy < minWy) minWy = wy;
        if (wy > maxWy) maxWy = wy;
        if (wx < gMinWx) gMinWx = wx;
        if (wx > gMaxWx) gMaxWx = wx;
        if (wy < gMinWy) gMinWy = wy;
        if (wy > gMaxWy) gMaxWy = wy;
        if (wz < gMinWz) gMinWz = wz;
        if (wz > gMaxWz) gMaxWz = wz;
      }
    }

    if (count > 0) {
      totalVoxels += count;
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
        lateralMm: roundTo(maxWx - minWx + voxSpanX, 3),
        apMm: roundTo(maxWy - minWy + voxSpanY, 3),
        centroidMm: centroidMm.map((v) => roundTo(v, 2)),
      });
    }
  }

  occupied.sort((a, b) => a.zMm - b.zMm);

  if (occupied.length === 0) {
    return {
      slices: [],
      sliceIndexRange: null,
      voxelCount: 0,
      volumeMm3: 0,
      volumeCm3: 0,
      heightMm: 0,
      meanAreaMm2: 0,
      maxAreaMm2: 0,
      zMinOccupiedMm: null,
      zMaxOccupiedMm: null,
      worldBoundsMm: null,
      extentsMm: { ml: 0, ap: 0, si: 0 },
      mca: null,
    };
  }

  const volumeMm3 = totalVoxels * vol.voxelVolumeMm3;
  const volumeCm3 = volumeMm3 / 1000;
  const zMinOccupiedMm = gMinWz;
  const zMaxOccupiedMm = gMaxWz;
  const heightMm = gMaxWz - gMinWz + voxSpanZ;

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
    sliceIndexRange: [gMinK, gMaxK],
    voxelCount: totalVoxels,
    volumeMm3: roundTo(volumeMm3, 2),
    volumeCm3: roundTo(volumeCm3, 4),
    heightMm: roundTo(heightMm, 2),
    meanAreaMm2: roundTo(meanAreaMm2, 2),
    maxAreaMm2: roundTo(maxArea, 2),
    zMinOccupiedMm: roundTo(zMinOccupiedMm, 2),
    zMaxOccupiedMm: roundTo(zMaxOccupiedMm, 2),
    worldBoundsMm: {
      xMin: roundTo(gMinWx, 2),
      xMax: roundTo(gMaxWx, 2),
      yMin: roundTo(gMinWy, 2),
      yMax: roundTo(gMaxWy, 2),
      zMin: roundTo(gMinWz, 2),
      zMax: roundTo(gMaxWz, 2),
    },
    extentsMm: {
      ml: roundTo(gMaxWx - gMinWx + voxSpanX, 2),
      ap: roundTo(gMaxWy - gMinWy + voxSpanY, 2),
      si: roundTo(heightMm, 2),
    },
    mca: {
      plane: "axial",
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
 * Compute virtual maxillary sinus-floor elevation graft fill volume using a
 * full-sinus-width planar horizontal lift model (Uchida et al., 1998):
 * defines `floorZ = minVoxelCenterZ - 0.5 * sliceThicknessMm` (the physical bottom
 * surface of the lowest segmented sinus voxel) and integrates exact fractional
 * vertical voxel overlap with `[floorZ, floorZ + liftHeightMm]`.
 */
export function computeVirtualSinusGraft(mask, vol, liftHeightMm) {
  const [nx, ny, nz] = vol.dims;
  const xy = nx * ny;
  const a8 = vol.affine[8];
  const a9 = vol.affine[9];
  const a10 = vol.affine[10];
  const a11 = vol.affine[11];
  const sliceThicknessMm = Math.max(1e-6, Math.hypot(a8, a9, a10));
  const halfDz = 0.5 * sliceThicknessMm;

  let minVoxelCenterZ = Infinity;
  let maxVoxelCenterZ = -Infinity;
  let totalSinusVoxels = 0;
  const sliceAreaMm2 = vol.spacing[0] * vol.spacing[1];
  let minSubstantialCenterZ = Infinity;

  for (let k = 0; k < nz; k++) {
    const base = k * xy;
    let sliceCount = 0;
    let sliceMinZ = Infinity;
    for (let j = 0; j < ny; j++) {
      const row = base + j * nx;
      for (let i = 0; i < nx; i++) {
        if (!mask[row + i]) continue;
        totalSinusVoxels++;
        sliceCount++;
        const wz = a8 * i + a9 * j + a10 * k + a11;
        if (wz < minVoxelCenterZ) minVoxelCenterZ = wz;
        if (wz > maxVoxelCenterZ) maxVoxelCenterZ = wz;
        if (wz < sliceMinZ) sliceMinZ = wz;
      }
    }
    // Require >= 4 mm^2 slice cross-section to anchor the floor so one stray voxel cannot shift floorZ
    if (sliceCount * sliceAreaMm2 >= 4.0 && sliceMinZ < minSubstantialCenterZ) {
      minSubstantialCenterZ = sliceMinZ;
    }
  }
  const anchorCenterZ = Number.isFinite(minSubstantialCenterZ) ? minSubstantialCenterZ : minVoxelCenterZ;

  const graftMask = new Uint8Array(nx * ny * nz);
  if (totalSinusVoxels === 0 || !Number.isFinite(minVoxelCenterZ)) {
    return {
      graftMask,
      liftHeightMm: roundTo(liftHeightMm, 2),
      sliceThicknessMm: roundTo(sliceThicknessMm, 4),
      floorZMm: null,
      roofZMm: null,
      graftTopZMm: null,
      graftVoxelCount: 0,
      graftVolumeMm3: 0,
      graftVolumeCm3: 0,
      graftFractionPct: 0,
      model: "full-sinus-width planar horizontal lift (Uchida et al., 1998)",
    };
  }

  const floorZ = anchorCenterZ - halfDz;
  const roofZ = maxVoxelCenterZ + halfDz;
  const topZ = floorZ + liftHeightMm;
  let graftVoxelWeight = 0;
  if (liftHeightMm > 0) {
    for (let k = 0; k < nz; k++) {
      const base = k * xy;
      for (let j = 0; j < ny; j++) {
        const row = base + j * nx;
        for (let i = 0; i < nx; i++) {
          const idx = row + i;
          if (!mask[idx]) continue;
          const wz = a8 * i + a9 * j + a10 * k + a11;
          const overlap =
            Math.max(0, Math.min(wz + halfDz, topZ) - Math.max(wz - halfDz, floorZ)) /
            sliceThicknessMm;
          if (overlap > 1e-9) {
            graftVoxelWeight += overlap;
            graftMask[idx] = 1;
          }
        }
      }
    }
  }

  const graftVolumeMm3 = graftVoxelWeight * vol.voxelVolumeMm3;
  const graftVolumeCm3 = graftVolumeMm3 / 1000;
  const graftFractionPct = (graftVoxelWeight / totalSinusVoxels) * 100;

  return {
    graftMask,
    liftHeightMm: roundTo(liftHeightMm, 2),
    sliceThicknessMm: roundTo(sliceThicknessMm, 4),
    floorZMm: roundTo(floorZ, 2),
    roofZMm: roundTo(roofZ, 2),
    graftTopZMm: roundTo(topZ, 2),
    graftVoxelCount: roundTo(graftVoxelWeight, 2),
    graftVolumeMm3: roundTo(graftVolumeMm3, 2),
    graftVolumeCm3: roundTo(graftVolumeCm3, 4),
    graftFractionPct: roundTo(graftFractionPct, 2),
    model: "full-sinus-width planar horizontal lift (Uchida et al., 1998)",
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

  const [volZMin, volZMax] = volumeZRangeMm(vol);
  const hasWorldZBounds = settings.zMinMm !== null || settings.zMaxMm !== null;
  const activeZMinMm = settings.zMinMm !== null ? settings.zMinMm : volZMin;
  const activeZMaxMm = settings.zMaxMm !== null ? settings.zMaxMm : volZMax;
  const seedWorldRaw = voxelToWorld(vol.affine, si, sj, sk);

  if (hasWorldZBounds) {
    if (
      activeZMinMm > activeZMaxMm + 1e-6 ||
      activeZMinMm > volZMax + 1e-6 ||
      activeZMaxMm < volZMin - 1e-6
    ) {
      throw new Error(
        `No volume voxels fall inside Z range [${settings.zMinMm ?? "−∞"}, ${settings.zMaxMm ?? "+∞"}] mm.`,
      );
    }
    if (seedWorldRaw[2] < activeZMinMm - 1e-6 || seedWorldRaw[2] > activeZMaxMm + 1e-6) {
      throw new Error(
        `Seed Z (${seedWorldRaw[2].toFixed(1)} mm) lies outside the active Z bounds [${activeZMinMm.toFixed(1)}, ${activeZMaxMm.toFixed(1)}] mm.`,
      );
    }
  }

  const minVal = Math.min(-4000, (vol.minVal ?? -1000) - 1);
  const region = regionGrow3d(vol, [si, sj, sk], {
    minVal,
    maxVal: settings.maxIntensity,
    worldZBounds: hasWorldZBounds ? [activeZMinMm, activeZMaxMm] : null,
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
      "Warning: segmented cavity touched volume exterior face (leak guard triggered). Lower the CBCT grey-value threshold or narrow the Z bounds.",
    );
  }
  if (region.truncatedByBudget) {
    warnings.push(
      "Warning: segmented region hit the 2,000,000-voxel safety limit and was truncated.",
    );
  }

  const sinusVolumeLeak = settings.mode === "sinus" && profile.volumeCm3 > 35;
  const sinusMidlineLeak =
    settings.mode === "sinus" &&
    profile.worldBoundsMm !== null &&
    profile.worldBoundsMm.xMin < -5 &&
    profile.worldBoundsMm.xMax > 5;
  const ostiumLeakSuspected = sinusVolumeLeak;
  if (sinusVolumeLeak) {
    warnings.push(
      `Warning: possible ostium / nasal-cavity leak detected (volume ${profile.volumeCm3.toFixed(1)} cm³ exceeds 35 cm³). Open maxillary ostia may require threshold adjustment or manual bounding.`,
    );
  }
  if (sinusMidlineLeak) {
    warnings.push(
      `Heuristic notice: segmented cavity spans scanner X = ${profile.worldBoundsMm.xMin.toFixed(1)} to ${profile.worldBoundsMm.xMax.toFixed(1)} mm (assuming scanner X = 0 approximates patient midline; verify visually for nasal-cavity / ostium extension).`,
    );
  }

  const seedWorldActual = seedWorldRaw.map((v) => roundTo(v, 2));

  const analysis = {
    mode: settings.mode,
    disclaimer: APP.disclaimer,
    parameters: {
      mode: settings.mode,
      maxIntensity: settings.maxIntensity,
      minIntensity: minVal,
      zMinMm: settings.zMinMm,
      zMaxMm: settings.zMaxMm,
      activeZMinMm: roundTo(activeZMinMm, 2),
      activeZMaxMm: roundTo(activeZMaxMm, 2),
      activeSliceRange: profile.sliceIndexRange ?? [0, nz - 1],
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
      ostiumLeakSuspected,
      passed: !region.touchedBoundary && !region.truncatedByBudget && !ostiumLeakSuspected,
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
      worldBoundsMm: profile.worldBoundsMm,
      extentsMm: profile.extentsMm,
      mca: profile.mca,
      sinus: graftInfo
        ? {
            volumeMm3: profile.volumeMm3,
            volumeCm3: profile.volumeCm3,
            floorZMm: graftInfo.floorZMm,
            roofZMm: graftInfo.roofZMm,
            sliceThicknessMm: graftInfo.sliceThicknessMm,
            superiorExtentMm: profile.extentsMm.si,
            apExtentMm: profile.extentsMm.ap,
            mlExtentMm: profile.extentsMm.ml,
            graftLiftMm: graftInfo.liftHeightMm,
            graftTopZMm: graftInfo.graftTopZMm,
            graftVoxelCount: graftInfo.graftVoxelCount,
            graftVolumeMm3: graftInfo.graftVolumeMm3,
            graftVolumeCm3: graftInfo.graftVolumeCm3,
            graftFractionPct: graftInfo.graftFractionPct,
            graftModel: graftInfo.model,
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
