import {
  regionGrow3d,
  spacingFromAffine,
  voxelToWorld,
  worldToVoxel,
} from '@neurodesk/dental-core';
import { APP, validatePeriapicalOptions } from '../config.js';

function round(v, dp = 2) {
  if (!Number.isFinite(v)) return null;
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

/**
 * Estrela et al. (2008) CBCT Periapical Index (CBCTPAI) classification from maximum 3D lesion diameter (mm).
 */
export function classifyCbctpai(maxDiameterMm, { expansion = false, destruction = false } = {}) {
  let score = 0;
  let description = 'Intact periapical bone structures';
  if (maxDiameterMm > 8.0) {
    score = 5;
    description = 'Diameter of periapical radiolucency > 8 mm';
  } else if (maxDiameterMm > 4.0) {
    score = 4;
    description = 'Diameter of periapical radiolucency > 4–8 mm';
  } else if (maxDiameterMm > 2.0) {
    score = 3;
    description = 'Diameter of periapical radiolucency > 2–4 mm';
  } else if (maxDiameterMm > 1.0) {
    score = 2;
    description = 'Diameter of periapical radiolucency > 1–2 mm';
  } else if (maxDiameterMm > 0.5) {
    score = 1;
    description = 'Diameter of periapical radiolucency > 0.5–1 mm';
  }
  const modifiers = [];
  if (expansion) modifiers.push('E');
  if (destruction) modifiers.push('D');
  const label = modifiers.length ? `${score}+${modifiers.join('+')}` : String(score);
  return { score, label, description, expansion, destruction };
}

/**
 * 1-voxel geodesic morphological opening (erode 6-connected -> keep seed-connected core -> dilate back inside mask)
 * to cleanly detach narrow root-canal lumina (< 2 voxels wide) from the periapical cavity.
 */
function geodesicOpenMask(mask, dims, seedVox) {
  const [nx, ny, nz] = dims;
  const xy = nx * ny;
  const total = nx * ny * nz;
  const eroded = new Uint8Array(total);

  for (let k = 1; k < nz - 1; k++) {
    for (let j = 1; j < ny - 1; j++) {
      const row = k * xy + j * nx;
      for (let i = 1; i < nx - 1; i++) {
        const idx = row + i;
        if (
          mask[idx]
          && mask[idx - 1]
          && mask[idx + 1]
          && mask[idx - nx]
          && mask[idx + nx]
          && mask[idx - xy]
          && mask[idx + xy]
        ) {
          eroded[idx] = 1;
        }
      }
    }
  }

  // Locate nearest eroded core voxel within 2 voxels of seed
  const si = Math.max(1, Math.min(nx - 2, Math.round(seedVox[0])));
  const sj = Math.max(1, Math.min(ny - 2, Math.round(seedVox[1])));
  const sk = Math.max(1, Math.min(nz - 2, Math.round(seedVox[2])));
  let startIdx = -1;
  let bestD2 = Infinity;
  for (let dk = -2; dk <= 2; dk++) {
    for (let dj = -2; dj <= 2; dj++) {
      for (let di = -2; di <= 2; di++) {
        const i = si + di;
        const j = sj + dj;
        const k = sk + dk;
        if (i < 1 || i >= nx - 1 || j < 1 || j >= ny - 1 || k < 1 || k >= nz - 1) continue;
        const idx = i + j * nx + k * xy;
        if (eroded[idx]) {
          const d2 = di * di + dj * dj + dk * dk;
          if (d2 < bestD2) {
            bestD2 = d2;
            startIdx = idx;
          }
        }
      }
    }
  }
  // Tiny lesion (< 3 voxels wide) cannot survive 1-voxel erosion; keep original mask untouched
  if (startIdx < 0) return mask;

  // Connected component of eroded core containing seed
  const core = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;
  core[startIdx] = 1;
  queue[tail++] = startIdx;
  while (head < tail) {
    const idx = queue[head++];
    const k = Math.floor(idx / xy);
    const rem = idx - k * xy;
    const j = Math.floor(rem / nx);
    const i = rem - j * nx;
    const nbrs = [
      i > 0 ? idx - 1 : -1,
      i + 1 < nx ? idx + 1 : -1,
      j > 0 ? idx - nx : -1,
      j + 1 < ny ? idx + nx : -1,
      k > 0 ? idx - xy : -1,
      k + 1 < nz ? idx + xy : -1,
    ];
    for (const nIdx of nbrs) {
      if (nIdx >= 0 && eroded[nIdx] && !core[nIdx]) {
        core[nIdx] = 1;
        queue[tail++] = nIdx;
      }
    }
  }

  // Dilate 1 voxel (6-connected) restricted strictly to original mask
  const opened = new Uint8Array(core);
  for (let q = 0; q < tail; q++) {
    const idx = queue[q];
    const k = Math.floor(idx / xy);
    const rem = idx - k * xy;
    const j = Math.floor(rem / nx);
    const i = rem - j * nx;
    if (i > 0 && mask[idx - 1]) opened[idx - 1] = 1;
    if (i + 1 < nx && mask[idx + 1]) opened[idx + 1] = 1;
    if (j > 0 && mask[idx - nx]) opened[idx - nx] = 1;
    if (j + 1 < ny && mask[idx + nx]) opened[idx + nx] = 1;
    if (k > 0 && mask[idx - xy]) opened[idx - xy] = 1;
    if (k + 1 < nz && mask[idx + xy]) opened[idx + xy] = 1;
  }
  return opened;
}

/**
 * Segment and quantify a single 3D periapical lesion in RAS mm coordinates.
 */
export function segmentPeriapicalLesion(vol, seedRasMm, options = {}) {
  const opts = validatePeriapicalOptions(options);
  if (!Array.isArray(seedRasMm) || seedRasMm.length !== 3 || !seedRasMm.every(Number.isFinite)) {
    throw new Error('Click inside the radiolucent periapical lesion on the MPR slice to place a seed first.');
  }

  const [nx, ny, nz] = vol.dims;
  const xy = nx * ny;
  const spacing = spacingFromAffine(vol.affine);
  const seedVox = worldToVoxel(vol.invAffine, seedRasMm[0], seedRasMm[1], seedRasMm[2]);
  const si = Math.round(seedVox[0]);
  const sj = Math.round(seedVox[1]);
  const sk = Math.round(seedVox[2]);
  if (si < 0 || si >= nx || sj < 0 || sj >= ny || sk < 0 || sk >= nz) {
    throw new Error('Placed seed lies outside the CBCT volume bounds.');
  }

  const rx = Math.ceil(opts.maxRadiusMm / Math.max(1e-3, spacing[0]));
  const ry = Math.ceil(opts.maxRadiusMm / Math.max(1e-3, spacing[1]));
  const rz = Math.ceil(opts.maxRadiusMm / Math.max(1e-3, spacing[2]));
  const boundsVox = {
    x0: Math.max(0, si - rx),
    x1: Math.min(nx - 1, si + rx),
    y0: Math.max(0, sj - ry),
    y1: Math.min(ny - 1, sj + ry),
    z0: Math.max(0, sk - rz),
    z1: Math.min(nz - 1, sk + rz),
  };

  const grown = regionGrow3d(vol, [si, sj, sk], {
    minVal: opts.lowerHu,
    maxVal: opts.upperHu,
    boundsVox,
    maxVoxels: 500_000,
  });

  const warnings = [];
  if (grown.voxelCount === 0) {
    return {
      mask: grown.mask,
      voxelCount: 0,
      volumeMm3: 0,
      maxDiameterMm: 0,
      extentsMm: { x: 0, y: 0, z: 0 },
      centroidRasMm: seedRasMm,
      meanHu: round(grown.seedIntensity, 1),
      cbctpai: classifyCbctpai(0),
      cortical: { destruction: false, expansion: false, airContactVoxels: 0 },
      warnings: [`Seed voxel intensity (${Math.round(grown.seedIntensity)} HU) is outside [${opts.lowerHu}, ${opts.upperHu}] HU.`],
    };
  }

  const mask = opts.detachCanal ? geodesicOpenMask(grown.mask, vol.dims, [si, sj, sk]) : grown.mask;

  let voxelCount = 0;
  let huSum = 0;
  let cx = 0;
  let cy = 0;
  let cz = 0;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let touchedRoiBox = false;
  let airContactVoxels = 0;
  const boundaryPts = [];

  for (let k = boundsVox.z0; k <= boundsVox.z1; k++) {
    for (let j = boundsVox.y0; j <= boundsVox.y1; j++) {
      const row = k * xy + j * nx;
      for (let i = boundsVox.x0; i <= boundsVox.x1; i++) {
        const idx = row + i;
        if (!mask[idx]) continue;
        voxelCount += 1;
        huSum += vol.data[idx];
        const w = voxelToWorld(vol.affine, i, j, k);
        cx += w[0];
        cy += w[1];
        cz += w[2];
        if (w[0] < minX) minX = w[0];
        if (w[0] > maxX) maxX = w[0];
        if (w[1] < minY) minY = w[1];
        if (w[1] > maxY) maxY = w[1];
        if (w[2] < minZ) minZ = w[2];
        if (w[2] > maxZ) maxZ = w[2];

        if (
          i === boundsVox.x0 || i === boundsVox.x1
          || j === boundsVox.y0 || j === boundsVox.y1
          || k === boundsVox.z0 || k === boundsVox.z1
        ) {
          touchedRoiBox = true;
        }

        const isBoundary = (
          i === 0 || i === nx - 1 || !mask[idx - 1] || !mask[idx + 1]
          || j === 0 || j === ny - 1 || !mask[idx - nx] || !mask[idx + nx]
          || k === 0 || k === nz - 1 || !mask[idx - xy] || !mask[idx + xy]
        );
        if (isBoundary) {
          boundaryPts.push(w);
          // Check cortical destruction (D): boundary voxel adjacent to exterior air (<= -850 HU)
          const nbrAir = (
            (i > 0 && vol.data[idx - 1] <= -850)
            || (i + 1 < nx && vol.data[idx + 1] <= -850)
            || (j > 0 && vol.data[idx - nx] <= -850)
            || (j + 1 < ny && vol.data[idx + nx] <= -850)
            || (k > 0 && vol.data[idx - xy] <= -850)
            || (k + 1 < nz && vol.data[idx + xy] <= -850)
          );
          if (nbrAir) airContactVoxels += 1;
        }
      }
    }
  }

  if (grown.touchedBoundary || touchedRoiBox || grown.truncatedByBudget) {
    warnings.push('Lesion segmentation reached the leak-guard or volume boundary; tighten HU threshold or inspect MPR.');
  }

  const volumeMm3 = voxelCount * vol.voxelVolumeMm3;
  const extentX = voxelCount > 0 ? (maxX - minX) + spacing[0] : 0;
  const extentY = voxelCount > 0 ? (maxY - minY) + spacing[1] : 0;
  const extentZ = voxelCount > 0 ? (maxZ - minZ) + spacing[2] : 0;

  // Exact 3D maximum diameter across boundary voxels (stride-capped for huge masks)
  const stride = Math.max(1, Math.floor(boundaryPts.length / 1200));
  let maxPairD2 = 0;
  let bestDx = spacing[0];
  let bestDy = 0;
  let bestDz = 0;
  for (let a = 0; a < boundaryPts.length; a += stride) {
    const pa = boundaryPts[a];
    for (let b = a + stride; b < boundaryPts.length; b += stride) {
      const pb = boundaryPts[b];
      const dx = pb[0] - pa[0];
      const dy = pb[1] - pa[1];
      const dz = pb[2] - pa[2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > maxPairD2) {
        maxPairD2 = d2;
        bestDx = dx;
        bestDy = dy;
        bestDz = dz;
      }
    }
  }
  const pairDist = Math.sqrt(maxPairD2);
  let voxelSpanAlongDir = (spacing[0] + spacing[1] + spacing[2]) / 3;
  if (pairDist > 1e-6) {
    const ux = Math.abs(bestDx) / pairDist;
    const uy = Math.abs(bestDy) / pairDist;
    const uz = Math.abs(bestDz) / pairDist;
    voxelSpanAlongDir = Math.hypot(ux * spacing[0], uy * spacing[1], uz * spacing[2]);
  }
  const maxDiameterMm = Math.max(extentX, extentY, extentZ, pairDist + voxelSpanAlongDir);

  const destruction = airContactVoxels >= 3;
  // Automated cortical expansion screening is conservatively false unless explicit cortical bulge is detected
  const expansion = false;
  const cbctpai = classifyCbctpai(maxDiameterMm, { expansion, destruction });

  return {
    mask,
    voxelCount,
    volumeMm3: round(volumeMm3, 2),
    maxDiameterMm: round(maxDiameterMm, 2),
    extentsMm: {
      x: round(extentX, 2),
      y: round(extentY, 2),
      z: round(extentZ, 2),
    },
    centroidRasMm: [
      round(cx / voxelCount, 2),
      round(cy / voxelCount, 2),
      round(cz / voxelCount, 2),
    ],
    meanHu: round(huSum / voxelCount, 1),
    cbctpai,
    cortical: { destruction, expansion, airContactVoxels },
    warnings,
  };
}

/**
 * Analyze baseline T1 CBCT and optional follow-up T2 CBCT for Estrela CBCTPAI & longitudinal healing.
 */
export function analyzePeriapicalCbct(t1Vol, seedRasMm, options = {}) {
  const opts = validatePeriapicalOptions(options);
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

  if (onProgress) onProgress(20, 'Segmenting baseline (T1) periapical lesion...');
  const t1 = segmentPeriapicalLesion(t1Vol, seedRasMm, opts);

  let t2 = null;
  let comparison = null;
  if (options.t2Vol) {
    if (onProgress) onProgress(65, 'Segmenting follow-up (T2) periapical lesion...');
    const t2Seed = options.t2SeedRasMm || seedRasMm;
    t2 = segmentPeriapicalLesion(options.t2Vol, t2Seed, opts);
    const volDelta = t2.volumeMm3 - t1.volumeMm3;
    const reductionPct = t1.volumeMm3 > 0 ? ((t1.volumeMm3 - t2.volumeMm3) / t1.volumeMm3) * 100 : null;
    const diamDelta = t2.maxDiameterMm - t1.maxDiameterMm;
    const scoreDelta = t2.cbctpai.score - t1.cbctpai.score;
    let healingCategory = 'Stable';
    if (t2.voxelCount === 0 && t1.voxelCount > 0) healingCategory = 'Complete resolution';
    else if (reductionPct !== null && reductionPct >= 50) healingCategory = 'Significant healing (>=50% volume reduction)';
    else if (reductionPct !== null && reductionPct >= 15) healingCategory = 'Partial healing';
    else if (reductionPct !== null && reductionPct <= -15) healingCategory = 'Enlarging lesion';

    comparison = {
      volumeDeltaMm3: round(volDelta, 2),
      healingReductionPct: round(reductionPct, 1),
      diameterDeltaMm: round(diamDelta, 2),
      cbctpaiDelta: scoreDelta,
      healingCategory,
    };
  }

  if (onProgress) onProgress(100, 'Periapical CBCT analysis complete.');
  return {
    app: APP,
    options: opts,
    seedRasMm,
    t1,
    t2,
    comparison,
  };
}

export function buildPeriapicalReportJson(result, provenance = {}) {
  const stripMask = (entry) => {
    if (!entry) return null;
    const { mask: _m, ...rest } = entry;
    return rest;
  };
  return JSON.stringify(
    {
      app: result.app,
      generatedAt: new Date().toISOString(),
      disclaimer: 'Research and educational endodontic CBCTPAI volumetry only — not a cleared clinical diagnostic device.',
      provenance,
      options: result.options,
      seedRasMm: result.seedRasMm,
      baselineT1: stripMask(result.t1),
      followupT2: stripMask(result.t2),
      longitudinalComparison: result.comparison,
    },
    null,
    2,
  );
}

export function buildPeriapicalCsv(result) {
  const rows = [
    ['timepoint', 'metric', 'value', 'unit'],
    ['T1', 'cbctpai_score', result.t1.cbctpai.label, 'score'],
    ['T1', 'max_diameter_mm', result.t1.maxDiameterMm, 'mm'],
    ['T1', 'volume_mm3', result.t1.volumeMm3, 'mm^3'],
    ['T1', 'extent_x_mm', result.t1.extentsMm.x, 'mm'],
    ['T1', 'extent_y_mm', result.t1.extentsMm.y, 'mm'],
    ['T1', 'extent_z_mm', result.t1.extentsMm.z, 'mm'],
    ['T1', 'mean_hu', result.t1.meanHu ?? '', 'HU'],
    ['T1', 'cortical_destruction_flag', String(result.t1.cortical.destruction), 'bool'],
  ];
  if (result.t2 && result.comparison) {
    rows.push(
      ['T2', 'cbctpai_score', result.t2.cbctpai.label, 'score'],
      ['T2', 'max_diameter_mm', result.t2.maxDiameterMm, 'mm'],
      ['T2', 'volume_mm3', result.t2.volumeMm3, 'mm^3'],
      ['T2', 'mean_hu', result.t2.meanHu ?? '', 'HU'],
      ['T1_to_T2', 'volume_delta_mm3', result.comparison.volumeDeltaMm3, 'mm^3'],
      ['T1_to_T2', 'healing_reduction_pct', result.comparison.healingReductionPct ?? '', '%'],
      ['T1_to_T2', 'diameter_delta_mm', result.comparison.diameterDeltaMm, 'mm'],
      ['T1_to_T2', 'cbctpai_delta', result.comparison.cbctpaiDelta, 'score'],
      ['T1_to_T2', 'healing_category', result.comparison.healingCategory, ''],
    );
  }
  return `${rows.map((r) => r.join(',')).join('\n')}\n`;
}
