// High-level pure-JS 3D Micro-CT Trabecular & Cortical Bone Morphometry engine.
import { computeConnectivity, computeRawEuler26, countComponentsAndCavities } from './connectivity.js';
import { SLICE_AXES, analyzeCortical } from './cortical.js';
import {
  THRESHOLD_MODES,
  checkGridAlignment,
  computeOtsuThreshold,
  extractSpacingMm,
  removeFloatingIslands26,
  segmentBone,
} from './segmentation.js';
import { computeBoneSurfaceAreaMm2 } from './surface.js';
import { DEFAULT_MAX_PAINT_VISITS, computeLocalThicknessMm, edt3dSquaredMm } from './thickness.js';

export const ANALYSIS_MODES = Object.freeze(['trabecular', 'cortical']);
export const MAX_VOXELS = 8_000_000;

export {
  DEFAULT_MAX_PAINT_VISITS,
  SLICE_AXES,
  THRESHOLD_MODES,
  analyzeCortical,
  checkGridAlignment,
  computeBoneSurfaceAreaMm2,
  computeConnectivity,
  computeLocalThicknessMm,
  computeOtsuThreshold,
  computeRawEuler26,
  countComponentsAndCavities,
  edt3dSquaredMm,
  extractSpacingMm,
  removeFloatingIslands26,
  segmentBone,
};

function summarizeValues(values) {
  const n = values.length;
  if (!n) return { count: 0, mean: null, sd: null, median: null, q25: null, q75: null, iqr: null, min: null, max: null };
  const sorted = Float64Array.from(values);
  sorted.sort();
  const q = (p) => {
    const pos = p * (n - 1);
    const lo = Math.floor(pos);
    const hi = Math.min(n - 1, lo + 1);
    const frac = pos - lo;
    return sorted[lo] * (1 - frac) + sorted[hi] * frac;
  };
  let sum = 0;
  for (let i = 0; i < n; i++) sum += sorted[i];
  const mean = sum / n;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const d = sorted[i] - mean;
    sq += d * d;
  }
  const q25 = q(0.25);
  const q75 = q(0.75);
  return {
    count: n,
    mean,
    sd: n > 1 ? Math.sqrt(sq / (n - 1)) : 0,
    median: q(0.5),
    q25,
    q75,
    iqr: q75 - q25,
    min: sorted[0],
    max: sorted[n - 1],
  };
}

function buildPositiveHistogram(mapMm, mask, voiMask, bins = 16) {
  const vals = [];
  let maxV = 0;
  for (let i = 0; i < mapMm.length; i++) {
    if (!mask[i]) continue;
    if (voiMask && !voiMask[i]) continue;
    const v = mapMm[i];
    if (v > 0 && Number.isFinite(v)) {
      vals.push(v);
      if (v > maxV) maxV = v;
    }
  }
  if (!vals.length || !(maxV > 0)) return null;
  const counts = new Float64Array(bins);
  const step = maxV / bins;
  for (let i = 0; i < vals.length; i++) {
    let b = Math.floor(vals[i] / step);
    if (b >= bins) b = bins - 1;
    counts[b]++;
  }
  const labels = [];
  const pct = [];
  for (let b = 0; b < bins; b++) {
    const a = b * step;
    const c = (b + 1) * step;
    labels.push(maxV < 2 ? `${(a * 1000).toFixed(0)}–${(c * 1000).toFixed(0)} µm` : `${a.toFixed(2)}–${c.toFixed(2)} mm`);
    pct.push(Number(((100 * counts[b]) / vals.length).toFixed(2)));
  }
  return { labels, pct, counts: Array.from(counts), maxMm: maxV };
}

/**
 * Determine whether a supplied VOI mask is a solid axis-aligned box (eligible for exact Odgaard-Gundersen
 * rectangular face/edge/corner Euler correction).
 */
function checkRectangularBoxVoi(voiMask, dims) {
  if (!voiMask) return { isBox: true, bbox: [0, 0, 0, dims[0] - 1, dims[1] - 1, dims[2] - 1] };
  const [nx, ny, nz] = dims;
  const xy = nx * ny;
  let minX = nx;
  let minY = ny;
  let minZ = nz;
  let maxX = -1;
  let maxY = -1;
  let maxZ = -1;
  let count = 0;
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        if (voiMask[z * xy + y * nx + x]) {
          count++;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
          if (z < minZ) minZ = z;
          if (z > maxZ) maxZ = z;
        }
      }
    }
  }
  const boxVol = (maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1);
  return { isBox: count === boxVol && count > 0, bbox: [minX, minY, minZ, maxX, maxY, maxZ] };
}

/**
 * Extract a sub-box from `seg` for exact Odgaard-Gundersen box connectivity.
 */
function extractBox(seg, dims, bbox) {
  const [nx, ny] = dims;
  const xy = nx * ny;
  const [x0, y0, z0, x1, y1, z1] = bbox;
  const bnx = x1 - x0 + 1;
  const bny = y1 - y0 + 1;
  const bnz = z1 - z0 + 1;
  const out = new Uint8Array(bnx * bny * bnz);
  const bxy = bnx * bny;
  for (let z = 0; z < bnz; z++) {
    for (let y = 0; y < bny; y++) {
      for (let x = 0; x < bnx; x++) {
        out[z * bxy + y * bnx + x] = seg[(z0 + z) * xy + (y0 + y) * nx + (x0 + x)];
      }
    }
  }
  return { data: out, dims: [bnx, bny, bnz] };
}

/**
 * Run 3D Micro-CT Trabecular or Cortical Bone Morphometry.
 * `affine` must be in millimeters (as returned by @neurodesk/webapp-components/file-io/nifti-volume).
 */
export function analyzeMicroCtBone({
  data,
  dims,
  affine,
  voiMask = null,
  analysisMode = 'trabecular',
  thresholdMode = 'auto',
  thresholdValue = 0,
  removeFloatingIslands = 'off',
  sliceAxis = 'z',
  maxPaintVisits = DEFAULT_MAX_PAINT_VISITS,
}) {
  if (!ANALYSIS_MODES.includes(analysisMode)) {
    throw new Error(`Unsupported analysisMode "${analysisMode}". Choose: ${ANALYSIS_MODES.join(', ')}.`);
  }
  if (!Array.isArray(dims) || dims.length < 3) {
    throw new Error('dims must be [nx, ny, nz].');
  }
  const [nx, ny, nz] = dims;
  const N = nx * ny * nz;
  if (!(N > 0)) {
    throw new Error(`Invalid volume dimensions (${dims.join('×')}).`);
  }
  if (N > MAX_VOXELS) {
    throw new Error(
      `Volume has ${N.toLocaleString()} voxels, exceeding the ${MAX_VOXELS.toLocaleString()} interactive browser limit. Crop the VOI or downsample.`,
    );
  }
  if (voiMask && voiMask.length !== N) {
    throw new Error(`VOI mask voxel count (${voiMask.length}) does not match image (${N}).`);
  }

  const spacing = extractSpacingMm(affine);
  const voiBin = voiMask ? Uint8Array.from(voiMask, (v) => (v ? 1 : 0)) : null;

  const segRes = segmentBone({
    data,
    dims: [nx, ny, nz],
    voiMask: voiBin,
    thresholdMode,
    thresholdValue,
    removeFloatingIslands,
  });

  if (segRes.boneInVoi === 0) {
    throw new Error(
      `No bone foreground voxels found inside the VOI (method=${segRes.resolvedMethod}, threshold=${segRes.appliedThreshold}). Check the threshold or VOI mask.`,
    );
  }

  const tvMm3 = segRes.voiVoxels * spacing.voxelVolMm3;
  const bvMm3 = segRes.boneInVoi * spacing.voxelVolMm3;
  const bvTvRatio = segRes.boneInVoi / segRes.voiVoxels;
  const bvTvPct = 100 * bvTvRatio;

  const boneInVoiMask = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    if (segRes.seg[i] && (!voiBin || voiBin[i])) boneInVoiMask[i] = 1;
  }

  const warnings = [];

  if (analysisMode === 'cortical') {
    const cort = analyzeCortical({
      seg: segRes.seg,
      dims: [nx, ny, nz],
      spacingMm: spacing,
      voiMask: voiBin,
      sliceAxis,
      maxPaintVisits,
    });
    const ctThVals = [];
    for (let i = 0; i < N; i++) {
      if (cort.poreFilledMask[i] && cort.ctThMapMm[i] > 0) ctThVals.push(cort.ctThMapMm[i]);
    }
    const ctThStats = summarizeValues(ctThVals);
    const meanSpacingMm = (spacing.dx + spacing.dy + spacing.dz) / 3;
    const ctThMeanVox = ctThStats.mean !== null ? ctThStats.mean / meanSpacingMm : null;
    if (ctThMeanVox !== null && ctThMeanVox < 3) {
      warnings.push(
        `Mean Ct.Th is ${ctThMeanVox.toFixed(2)} voxels (< 3 voxels); partial-volume discretization bias may be substantial (Bouxsein et al. 2010).`,
      );
    }
    warnings.push(...cort.warnings);

    return {
      analysisMode: 'cortical',
      dims: [nx, ny, nz],
      spacing,
      segmentation: {
        resolvedMethod: segRes.resolvedMethod,
        appliedThreshold: segRes.appliedThreshold,
        otsuEta: segRes.otsuEta,
        voiVoxels: segRes.voiVoxels,
        boneInVoi: segRes.boneInVoi,
        marrowInVoi: segRes.marrowInVoi,
        isPreMaskedVoi: segRes.isPreMaskedVoi,
        purification: segRes.purification,
      },
      summary: {
        tvMm3,
        bvMm3,
        bvTvPct,
        ctThMm: ctThStats,
        ctThMeanVox,
        ...cort.summary,
        totalBoneSlices: cort.totalBoneSlices,
        intactRingSlices: cort.intactRingSlices,
        openRingSlices: cort.openRingSlices,
        multiBoneSlices: cort.multiBoneSlices,
        sliceAxis: cort.sliceAxis,
      },
      sliceRecords: cort.sliceRecords,
      histograms: {
        ctTh: buildPositiveHistogram(cort.ctThMapMm, cort.poreFilledMask, null, 16),
      },
      maps: {
        boneMask: boneInVoiMask,
        ctThMm: cort.ctThMapMm,
      },
      diagnostics: {
        ctTh: cort.ctThDiagnostics,
        warnings,
      },
    };
  }

  // Trabecular 3D Morphometry mode
  if (segRes.isPreMaskedVoi) {
    warnings.push(
      'No bone detected outside the VOI (pre-masked volume): VOI-boundary Marching Cubes cells were excluded from BS, and marrow space/sphere centers were restricted to the VOI (local thickness near cut faces may still be biased).',
    );
  } else if (!voiBin) {
    // Detect scans that appear pre-masked inside an empty zero-padded box without a VOI mask
    let touchesOuterFace = false;
    const xy = nx * ny;
    for (let z = 0; z < nz && !touchesOuterFace; z++) {
      for (let y = 0; y < ny && !touchesOuterFace; y++) {
        for (let x = 0; x < nx; x++) {
          if (x !== 0 && x !== nx - 1 && y !== 0 && y !== ny - 1 && z !== 0 && z !== nz - 1) continue;
          if (segRes.seg[z * xy + y * nx + x]) {
            touchesOuterFace = true;
            break;
          }
        }
      }
    }
    if (!touchesOuterFace && bvTvRatio < 0.3) {
      warnings.push(
        'Bone touches none of the six outer volume faces and occupies <30% of the grid; if this volume was pre-masked inside zero padding, supply a VOI mask so exterior padding is not counted as TV and marrow.',
      );
    }
  }
  if (segRes.marrowInVoi === 0) {
    warnings.push('VOI is 100% bone (0 marrow voxels); Tb.Sp and surface-dependent metrics may be undefined or zero.');
  }

  // Compute surface area on unmasked segmentation weighted by in-VOI corner fraction
  // (or strictly interior VOI cells when exterior is zero-padded/pre-masked)
  const bsMm2 = computeBoneSurfaceAreaMm2(segRes.seg, [nx, ny, nz], spacing, voiBin, {
    preMaskedVoi: segRes.isPreMaskedVoi,
  });
  const bsBvMmInv = bvMm3 > 0 ? bsMm2 / bvMm3 : null;
  const bsTvMmInv = tvMm3 > 0 ? bsMm2 / tvMm3 : null;

  // Center restriction for pre-masked VOIs prevents unbounded exterior sphere growth into empty exterior
  const centerMask = segRes.isPreMaskedVoi ? voiBin : null;

  // Tb.Th on observed bone foreground
  const tbThRes = computeLocalThicknessMm(segRes.seg, [nx, ny, nz], spacing, {
    centerMask,
    maxPaintVisits,
    phaseLabel: 'trabecular thickness (Tb.Th)',
  });

  // Tb.Sp on marrow phase: if the scan is pre-masked to the VOI, restrict marrow to the VOI so
  // zero-padded exterior voxels are not mistaken for infinite marrow space.
  const marrowFull = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    marrowFull[i] = segRes.seg[i] ? 0 : segRes.isPreMaskedVoi && voiBin && !voiBin[i] ? 0 : 1;
  }
  const tbSpRes = computeLocalThicknessMm(marrowFull, [nx, ny, nz], spacing, {
    centerMask,
    maxPaintVisits,
    phaseLabel: 'trabecular separation (Tb.Sp)',
  });

  // Restrict exported maps cleanly to VOI while preserving exact values inside VOI
  const tbThMapMm = tbThRes.mapMm;
  const tbSpMapMm = tbSpRes.mapMm;
  if (voiBin) {
    for (let i = 0; i < N; i++) {
      if (!voiBin[i]) {
        tbThMapMm[i] = 0;
        tbSpMapMm[i] = 0;
      }
    }
  }

  const thVals = [];
  const spVals = [];
  for (let i = 0; i < N; i++) {
    if (voiBin && !voiBin[i]) continue;
    if (segRes.seg[i] && tbThRes.defined && tbThMapMm[i] > 0) thVals.push(tbThMapMm[i]);
    if (!segRes.seg[i] && tbSpRes.defined && tbSpMapMm[i] > 0) spVals.push(tbSpMapMm[i]);
  }
  const tbThStats = summarizeValues(thVals);
  const tbSpStats = summarizeValues(spVals);
  const meanSpacingMm = (spacing.dx + spacing.dy + spacing.dz) / 3;
  const tbThMeanVox = tbThStats.mean !== null ? tbThStats.mean / meanSpacingMm : null;
  const tbSpMeanVox = tbSpStats.mean !== null ? tbSpStats.mean / meanSpacingMm : null;

  if (tbThMeanVox !== null && tbThMeanVox < 3) {
    warnings.push(
      `Mean Tb.Th is ${tbThMeanVox.toFixed(2)} voxels (< 3 voxels); voxel discretization may bias thickness and surface area (Bouxsein et al. 2010).`,
    );
  }

  // Spacing-derived Tb.N = 1 / (Tb.Th + Tb.Sp) and plate-model Tb.N* = (BV/TV) / Tb.Th
  const tbNSpacingMmInv =
    tbThStats.mean !== null && tbSpStats.mean !== null && tbThStats.mean + tbSpStats.mean > 0
      ? 1 / (tbThStats.mean + tbSpStats.mean)
      : null;
  const tbNPlateMmInv = tbThStats.mean !== null && tbThStats.mean > 0 ? bvTvRatio / tbThStats.mean : null;

  // Connectivity & Odgaard-Gundersen edge correction
  const boxInfo = checkRectangularBoxVoi(voiBin, [nx, ny, nz]);
  let connRes;
  if (boxInfo.isBox) {
    const box = voiBin ? extractBox(segRes.seg, [nx, ny, nz], boxInfo.bbox) : { data: segRes.seg, dims: [nx, ny, nz] };
    connRes = computeConnectivity(box.data, box.dims, tvMm3, { isRectangularBox: true });
  } else {
    connRes = computeConnectivity(boneInVoiMask, [nx, ny, nz], tvMm3, { isRectangularBox: false });
    warnings.push(
      'Irregular non-box VOI mask: Odgaard-Gundersen rectangular face edge correction was omitted; raw Betti numbers (beta0, beta1, beta2) are reported.',
    );
  }
  if (connRes.beta0 > 1 || connRes.beta2 > 0) {
    warnings.push(
      `Bone mask inside VOI has ${connRes.beta0} connected components and ${connRes.beta2} enclosed cavities; BoneJ Conn.D assumes a single cavity-free trabecular network.`,
    );
  }

  return {
    analysisMode: 'trabecular',
    dims: [nx, ny, nz],
    spacing,
    segmentation: {
      resolvedMethod: segRes.resolvedMethod,
      appliedThreshold: segRes.appliedThreshold,
      otsuEta: segRes.otsuEta,
      voiVoxels: segRes.voiVoxels,
      boneInVoi: segRes.boneInVoi,
      marrowInVoi: segRes.marrowInVoi,
      isPreMaskedVoi: segRes.isPreMaskedVoi,
      purification: segRes.purification,
    },
    summary: {
      tvMm3,
      bvMm3,
      bvTvRatio,
      bvTvPct,
      bsMm2,
      bsBvMmInv,
      bsTvMmInv,
      tbThMm: tbThStats,
      tbSpMm: tbSpStats,
      tbThMeanVox,
      tbSpMeanVox,
      tbNSpacingMmInv,
      tbNPlateMmInv,
      connectivity: connRes,
    },
    histograms: {
      tbTh: buildPositiveHistogram(tbThMapMm, boneInVoiMask, voiBin, 16),
      tbSp: buildPositiveHistogram(tbSpMapMm, marrowFull, voiBin, 16),
    },
    maps: {
      boneMask: boneInVoiMask,
      tbThMm: tbThMapMm,
      tbSpMm: tbSpMapMm,
    },
    diagnostics: {
      tbTh: {
        defined: tbThRes.defined,
        survivingCenters: tbThRes.survivingCenters,
        estimatedVisits: tbThRes.estimatedVisits,
        maxRadiusMm: tbThRes.maxRadiusMm,
      },
      tbSp: {
        defined: tbSpRes.defined,
        survivingCenters: tbSpRes.survivingCenters,
        estimatedVisits: tbSpRes.estimatedVisits,
        maxRadiusMm: tbSpRes.maxRadiusMm,
      },
      warnings,
    },
  };
}
