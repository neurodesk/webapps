// Registration quality metrics, independent SRI24 anatomical brain-mask checks,
// and calibrated error vs warning classification.
//
// Calibration summary (derived from real BraTS/UPENN/SRI24 volumes + pathology stress tests
// vs deliberate shifts 5..30 mm, rotations 10..180 deg, H-F/L-R flips, unrelated anatomy,
// constant images, and unaligned/constant secondary sequences):
//   - Hard ERRORS (no segmentation delivered; throws PreprocessingAlignmentError):
//     * Brain volume < 100 mL or > 3500 mL
//     * SRI24 anatomical prior overlap Dice < 0.72, > 10% outside +8 mm dilated SRI24 brain
//       envelope, centroid offset > 18 mm, or X/Y/Z extent ratio outside [0.45, 1.35]
//     * Brain-union robust 32-bin NMI < 1.0060 (catches 20 deg pitch, 45 deg pitch/yaw,
//       180 deg flips, H-F flips, and constant images while keeping T1c/FLAIR/T2w/resection/
//       thick-slice green)
//     * Full-head atlas NMI < 1.02 or head-template containment < 50%
//     * Any secondary sequence that is constant inside the brain mask, has < 30% brain coverage,
//       or has robust co-registration NMI < 1.0060 (refused by sequence name on both native and
//       atlas-bypass paths)
//   - WARNINGS (delivered with plain warnings in qc-report.json and UI):
//     * Brain volume outside 800..2200 mL
//     * Borderline SRI24 prior Dice < 0.85, outside +8 mm > 3%, centroid offset > 6 mm,
//       brain-union NMI < 1.0085, head NMI < 1.05, or containment < 85%
//     * Borderline secondary sequence coverage < 75% or robust NMI < 1.012
//     * Secondary sequence left–right mirror check: mirrored NMI exceeds unmirrored NMI by
//       > 0.005 (warns naming the sequence on both native and atlas-bypass paths)
//
// Note on single-sequence L-R flips: a single human brain is nearly bilaterally symmetric so
// intensity/mask QC cannot detect a mirrored single T1c from the image alone; L-R integrity for
// single inputs relies on the NIfTI header (refusing conflicting sform/qform handedness) and
// proper rigid matrices (det(R) = +1).
//
// Calibration note: these thresholds were calibrated on a small set of adult heads and no
// paediatric scans.
import { estimateVolumeBackground, voxelVolumeMl } from './detect.js';
import { rigidRotationDegrees } from './matrix.js';
import { compareMaskToSri24Prior, getSri24BrainPrior } from './sri24-prior.js';
import { SRI24_BRAIN_CENTROID_VOX } from './template.js';

export const QC_THRESHOLDS = Object.freeze({
  minBrainMlError: 100,
  maxBrainMlError: 3500,
  minBrainMlWarn: 800,
  maxBrainMlWarn: 2200,
  minAtlasNmiError: 1.02,
  minAtlasNmiWarn: 1.05,
  minBrainUnionNmiError: 1.006,
  minBrainUnionNmiWarn: 1.0085,
  minContainmentError: 0.5,
  minContainmentWarn: 0.85,
  minSri24DiceError: 0.72,
  minSri24DiceWarn: 0.85,
  maxOutsideSri24Error: 0.1,
  maxOutsideSri24Warn: 0.03,
  maxCentroidOffsetErrorMm: 18,
  maxCentroidOffsetWarnMm: 6,
  minExtentRatioError: 0.45,
  maxExtentRatioError: 1.35,
  minCoregCoverageError: 0.3,
  minCoregCoverageWarn: 0.75,
  minCoregNmiError: 1.006,
  minCoregNmiWarn: 1.012,
  minCoregMirrorMarginWarn: 0.005,
});

export const BRAIN_EXTRACTION_NOTICE =
  'Only tissue inside the extracted brain is analysed. Tumours at the skull base or outside the brain, and very small tumours, can be missed. Check the brain mask. An empty result does not exclude disease. Research use only, not for diagnosis.';

export const NO_SKULL_STRIP_NOTICE =
  'Only tissue inside the extracted brain is analysed. Tumours at the skull base or outside the brain, and very small tumours, can be missed. An empty result does not exclude disease. Research use only, not for diagnosis.';

export function noticesForRun({ skullStripped }) {
  return [skullStripped ? BRAIN_EXTRACTION_NOTICE : NO_SKULL_STRIP_NOTICE];
}

export class PreprocessingAlignmentError extends Error {
  constructor(message, qc = null) {
    super(message);
    this.name = 'PreprocessingAlignmentError';
    this.code = 'ALIGNMENT_FAILED';
    this.userFacing = true;
    this.qc = qc;
  }
}

/**
 * Studholme Normalized Mutual Information: (H(A) + H(B)) / H(A, B) in [1, 2].
 * Evaluated on voxels where mask selects them (array entry truthy or predicate returns true),
 * or on the union of non-zero finite values when mask is null.
 */
export function computeNmi(dataA, dataB, mask = null, bins = 64) {
  const n = dataA.length;
  if (dataB.length !== n) throw new Error('computeNmi requires equal-length volumes.');
  const isFn = typeof mask === 'function';
  let minA = Infinity;
  let maxA = -Infinity;
  let minB = Infinity;
  let maxB = -Infinity;
  let count = 0;

  for (let i = 0; i < n; i++) {
    if (mask ? (isFn ? !mask(i) : !mask[i]) : !(dataA[i] !== 0 || dataB[i] !== 0)) continue;
    const a = dataA[i];
    const b = dataB[i];
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    if (a < minA) minA = a;
    if (a > maxA) maxA = a;
    if (b < minB) minB = b;
    if (b > maxB) maxB = b;
    count++;
  }
  if (count < 64 || !(maxA > minA) || !(maxB > minB)) return 1.0;

  const joint = new Uint32Array(bins * bins);
  const histA = new Uint32Array(bins);
  const histB = new Uint32Array(bins);
  const scaleA = (bins - 1) / (maxA - minA);
  const scaleB = (bins - 1) / (maxB - minB);

  for (let i = 0; i < n; i++) {
    if (mask ? (isFn ? !mask(i) : !mask[i]) : !(dataA[i] !== 0 || dataB[i] !== 0)) continue;
    const a = dataA[i];
    const b = dataB[i];
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    const ba = Math.max(0, Math.min(bins - 1, Math.floor((a - minA) * scaleA)));
    const bb = Math.max(0, Math.min(bins - 1, Math.floor((b - minB) * scaleB)));
    histA[ba]++;
    histB[bb]++;
    joint[ba * bins + bb]++;
  }

  let hA = 0;
  let hB = 0;
  let hAB = 0;
  for (let i = 0; i < bins; i++) {
    if (histA[i]) {
      const p = histA[i] / count;
      hA -= p * Math.log(p);
    }
    if (histB[i]) {
      const p = histB[i] / count;
      hB -= p * Math.log(p);
    }
  }
  for (let i = 0; i < joint.length; i++) {
    if (joint[i]) {
      const p = joint[i] / count;
      hAB -= p * Math.log(p);
    }
  }
  if (!(hAB > 0)) return 1.0;
  return (hA + hB) / hAB;
}

/**
 * Robust 1st..99th-percentile clipped Studholme NMI (32 bins default) so contrast-enhanced
 * vessels or hot-pixel spikes cannot compress the tissue histogram into a few bins.
 * Accepts an optional Uint8Array mask or boolean predicate `mask(i)`.
 */
export function computeRobustNmi(dataA, dataB, mask = null, bins = 32) {
  const n = dataA.length;
  if (dataB.length !== n) throw new Error('computeRobustNmi requires equal-length volumes.');
  const isFn = typeof mask === 'function';
  const step = Math.max(1, Math.floor(n / 200000));
  const valsA = [];
  const valsB = [];
  for (let i = 0; i < n; i += step) {
    if (mask ? (isFn ? !mask(i) : !mask[i]) : !(dataA[i] !== 0 || dataB[i] !== 0)) continue;
    const a = dataA[i];
    const b = dataB[i];
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    valsA.push(a);
    valsB.push(b);
  }
  if (valsA.length < 64) return 1.0;
  valsA.sort((x, y) => x - y);
  valsB.sort((x, y) => x - y);
  const loA = valsA[Math.floor(valsA.length * 0.01)];
  const hiA = valsA[Math.floor(valsA.length * 0.99)];
  const loB = valsB[Math.floor(valsB.length * 0.01)];
  const hiB = valsB[Math.floor(valsB.length * 0.99)];
  if (!(hiA > loA) || !(hiB > loB)) return 1.0;

  const joint = new Uint32Array(bins * bins);
  const histA = new Uint32Array(bins);
  const histB = new Uint32Array(bins);
  const scaleA = (bins - 1) / (hiA - loA);
  const scaleB = (bins - 1) / (hiB - loB);
  let count = 0;
  for (let i = 0; i < n; i++) {
    if (mask ? (isFn ? !mask(i) : !mask[i]) : !(dataA[i] !== 0 || dataB[i] !== 0)) continue;
    const a = dataA[i];
    const b = dataB[i];
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    const ba = Math.max(0, Math.min(bins - 1, Math.floor((a - loA) * scaleA)));
    const bb = Math.max(0, Math.min(bins - 1, Math.floor((b - loB) * scaleB)));
    histA[ba]++;
    histB[bb]++;
    joint[ba * bins + bb]++;
    count++;
  }
  if (count < 64) return 1.0;

  let hA = 0;
  let hB = 0;
  let hAB = 0;
  for (let i = 0; i < bins; i++) {
    if (histA[i]) {
      const p = histA[i] / count;
      hA -= p * Math.log(p);
    }
    if (histB[i]) {
      const p = histB[i] / count;
      hB -= p * Math.log(p);
    }
  }
  for (let i = 0; i < joint.length; i++) {
    if (joint[i]) {
      const p = joint[i] / count;
      hAB -= p * Math.log(p);
    }
  }
  if (!(hAB > 0)) return 1.0;
  return (hA + hB) / hAB;
}

/**
 * Zero-allocation reflected-index variant of computeRobustNmi: compares `dataA` at `(x, y, z)`
 * against `dataB` reflected along X around `cx` (`mx = Math.round(2 * cx - x)`) without copying
 * a full 3D Float32 volume.
 */
export function computeRobustNmiMirroredX(dataA, dataB, dims, mask = null, cx = null, bgB = 0, bins = 32) {
  const n = dataA.length;
  if (dataB.length !== n) throw new Error('computeRobustNmiMirroredX requires equal-length volumes.');
  const [nx] = dims;
  const centerX = Number.isFinite(cx) ? cx : (nx - 1) / 2;
  const twoCx = 2 * centerX;
  const isFn = typeof mask === 'function';
  const step = Math.max(1, Math.floor(n / 200000));
  const valsA = [];
  const valsB = [];

  for (let i = 0; i < n; i += step) {
    if (mask && (isFn ? !mask(i) : !mask[i])) continue;
    const x = i % nx;
    const mx = Math.round(twoCx - x);
    const a = dataA[i];
    const b = mx >= 0 && mx < nx ? dataB[i - x + mx] : bgB;
    if (!mask && !(a !== 0 || b !== 0)) continue;
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    valsA.push(a);
    valsB.push(b);
  }
  if (valsA.length < 64) return 1.0;
  valsA.sort((u, v) => u - v);
  valsB.sort((u, v) => u - v);
  const loA = valsA[Math.floor(valsA.length * 0.01)];
  const hiA = valsA[Math.floor(valsA.length * 0.99)];
  const loB = valsB[Math.floor(valsB.length * 0.01)];
  const hiB = valsB[Math.floor(valsB.length * 0.99)];
  if (!(hiA > loA) || !(hiB > loB)) return 1.0;

  const joint = new Uint32Array(bins * bins);
  const histA = new Uint32Array(bins);
  const histB = new Uint32Array(bins);
  const scaleA = (bins - 1) / (hiA - loA);
  const scaleB = (bins - 1) / (hiB - loB);
  let count = 0;
  for (let i = 0; i < n; i++) {
    if (mask && (isFn ? !mask(i) : !mask[i])) continue;
    const x = i % nx;
    const mx = Math.round(twoCx - x);
    const a = dataA[i];
    const b = mx >= 0 && mx < nx ? dataB[i - x + mx] : bgB;
    if (!mask && !(a !== 0 || b !== 0)) continue;
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    const ba = Math.max(0, Math.min(bins - 1, Math.floor((a - loA) * scaleA)));
    const bb = Math.max(0, Math.min(bins - 1, Math.floor((b - loB) * scaleB)));
    histA[ba]++;
    histB[bb]++;
    joint[ba * bins + bb]++;
    count++;
  }
  if (count < 64) return 1.0;

  let hA = 0;
  let hB = 0;
  let hAB = 0;
  for (let i = 0; i < bins; i++) {
    if (histA[i]) {
      const p = histA[i] / count;
      hA -= p * Math.log(p);
    }
    if (histB[i]) {
      const p = histB[i] / count;
      hB -= p * Math.log(p);
    }
  }
  for (let i = 0; i < joint.length; i++) {
    if (joint[i]) {
      const p = joint[i] / count;
      hAB -= p * Math.log(p);
    }
  }
  if (!(hAB > 0)) return 1.0;
  return (hA + hB) / hAB;
}

/** Mask centroid in voxel coordinates and voxel count. */
export function maskCentroidAndCount(mask, dims) {
  const [nx, ny, nz] = dims;
  const plane = nx * ny;
  let sx = 0;
  let sy = 0;
  let sz = 0;
  let count = 0;
  for (let z = 0; z < nz; z++) {
    const zOff = z * plane;
    for (let y = 0; y < ny; y++) {
      const yOff = zOff + y * nx;
      for (let x = 0; x < nx; x++) {
        if (mask[yOff + x]) {
          sx += x;
          sy += y;
          sz += z;
          count++;
        }
      }
    }
  }
  if (!count) return { count: 0, centroid: [0, 0, 0] };
  return { count, centroid: [sx / count, sy / count, sz / count] };
}

/**
 * Mirror a 3D volume along its first (left-right) axis around the brain mask X centroid
 * (or volume midpoint when mask is omitted) for inter-sequence left-right flip detection.
 */
export function mirrorVolumeX(data, dims, mask = null) {
  const [nx, ny, nz] = dims;
  const plane = nx * ny;
  let cx = (nx - 1) / 2;
  if (mask) {
    const stats = maskCentroidAndCount(mask, dims);
    if (stats.count > 0) cx = stats.centroid[0];
  }
  const bg = estimateVolumeBackground({ data, dims });
  const out = new Float32Array(data.length);
  if (bg.known && bg.value !== 0) out.fill(bg.value);
  for (let z = 0; z < nz; z++) {
    const zOff = z * plane;
    for (let y = 0; y < ny; y++) {
      const yOff = zOff + y * nx;
      for (let x = 0; x < nx; x++) {
        const mx = Math.round(2 * cx - x);
        if (mx >= 0 && mx < nx) out[yOff + x] = data[yOff + mx];
      }
    }
  }
  return out;
}

/**
 * Compute secondary-sequence alignment, geometric + background-relative coverage, and
 * zero-allocation left-right consistency metrics against the centre sequence inside the brain mask.
 * `brainMask` may be a Uint8Array or a boolean predicate `(index) => boolean`.
 * On the native path, pass `fovMask` (resliced all-ones secondary FOV mask, nearest-neighbour,
 * zero fill) so coverage is measured geometrically even on noisy clinical scans with unknown
 * background; where background is also known, voxels must additionally differ from background.
 */
export function computeSecondaryMetrics({ centreData, secondaryData, dims, brainMask, fovMask = null }) {
  const [nx] = dims;
  const n = centreData.length;
  const isFn = typeof brainMask === 'function';
  const secBg = estimateVolumeBackground({ data: secondaryData, dims });
  const hasFov = fovMask !== null && fovMask !== undefined;
  let brainVoxelCount = 0;
  let sumX = 0;
  let covered = 0;
  let secMin = Infinity;
  let secMax = -Infinity;

  for (let i = 0; i < n; i++) {
    if (isFn ? !brainMask(i) : !brainMask[i]) continue;
    brainVoxelCount++;
    sumX += i % nx;
    const v = secondaryData[i];
    if (!Number.isFinite(v)) continue;
    if (v < secMin) secMin = v;
    if (v > secMax) secMax = v;
    if (hasFov) {
      if (fovMask[i] && (!secBg.known || Math.abs(v - secBg.value) > secBg.eps)) covered++;
    } else if (secBg.known && Math.abs(v - secBg.value) > secBg.eps) {
      covered++;
    }
  }
  const isConstant = brainVoxelCount === 0 || !(secMax > secMin);
  const cx = brainVoxelCount > 0 ? sumX / brainVoxelCount : (nx - 1) / 2;
  const nmi = isConstant ? 1.0 : computeRobustNmi(centreData, secondaryData, brainMask, 32);
  const mirroredNmi = isConstant
    ? 1.0
    : computeRobustNmiMirroredX(centreData, secondaryData, dims, brainMask, cx, secBg.known ? secBg.value : 0, 32);
  const canMeasureCoverage = hasFov || secBg.known;
  const brainCoverage = canMeasureCoverage
    ? Number((brainVoxelCount > 0 ? covered / brainVoxelCount : 0).toFixed(4))
    : null;
  return {
    nmi: Number(nmi.toFixed(4)),
    mirroredNmi: Number(mirroredNmi.toFixed(4)),
    brainCoverage,
    backgroundKnown: secBg.known,
    isConstant,
  };
}

/** Evaluate hard-error and warning checks for co-registered or pre-aligned secondary sequences. */
export function evaluateSecondarySequences({ centreSequence, coregMetrics = {} }) {
  const errors = [];
  const warnings = [];
  for (const [role, m] of Object.entries(coregMetrics)) {
    const label = role.toUpperCase();
    const hasCoverage = m.brainCoverage !== null && Number.isFinite(m.brainCoverage);
    if (m.isConstant) {
      errors.push(
        `${label} sequence is constant or empty inside the brain mask and cannot be co-registered.`,
      );
    } else if (hasCoverage && m.brainCoverage < QC_THRESHOLDS.minCoregCoverageError) {
      errors.push(
        `Co-registration failed for ${label} (only ${(m.brainCoverage * 100).toFixed(1)}% coverage inside the brain mask).`,
      );
    } else if (m.nmi < QC_THRESHOLDS.minCoregNmiError) {
      errors.push(
        `Co-registration failed for ${label} (no reliable mutual information with ${centreSequence.toUpperCase()}: NMI ${m.nmi.toFixed(4)} < ${QC_THRESHOLDS.minCoregNmiError}).`,
      );
    }

    if (!m.isConstant) {
      if (!hasCoverage) {
        warnings.push(
          `${label} background could not be determined; brain coverage could not be checked. Visually verify coverage and alignment.`,
        );
      } else if (m.brainCoverage < QC_THRESHOLDS.minCoregCoverageWarn) {
        warnings.push(
          `${label} covers only ${(m.brainCoverage * 100).toFixed(1)}% of the brain mask (partial FOV or suboptimal co-registration).`,
        );
      }
      if (m.nmi < QC_THRESHOLDS.minCoregNmiWarn) {
        warnings.push(
          `Borderline co-registration quality for ${label} (NMI ${m.nmi.toFixed(4)}). Visually verify sequence alignment.`,
        );
      }
      if (Number.isFinite(m.mirroredNmi) && m.mirroredNmi - m.nmi > QC_THRESHOLDS.minCoregMirrorMarginWarn) {
        warnings.push(
          `Secondary sequence ${label} aligns substantially better with ${centreSequence.toUpperCase()} when left–right mirrored (NMI ${m.mirroredNmi.toFixed(4)} vs ${m.nmi.toFixed(4)}); check for a left–right orientation flip.`,
        );
      }
    }
  }
  return { errors, warnings };
}

/**
 * Validate secondary sequences on the atlas-bypass path before running model inference.
 * Uses background-relative foreground support without allocating a full brain-mask copy,
 * refuses constant/empty or severely misaligned secondary sequences by name, and warns on
 * borderline similarity, partial coverage, or left–right reflections without modifying the
 * input buffers (keeping valid atlas-space outputs byte-identical).
 */
export function evaluateBypassSecondaryQc({ centreSequence, centreVol, secondaryVolumes = {} }) {
  const roles = Object.keys(secondaryVolumes);
  if (!roles.length) {
    return { coregMetrics: {}, warnings: [] };
  }
  const centreData = centreVol.data;
  const centreBg = estimateVolumeBackground(centreVol);
  const isBrain = centreBg.known
    ? (i) => {
      const v = centreData[i];
      return Number.isFinite(v) && Math.abs(v - centreBg.value) > centreBg.eps;
    }
    : (i) => Number.isFinite(centreData[i]);
  const coregMetrics = {};
  for (const role of roles) {
    const sec = secondaryVolumes[role];
    if (!sec || sec.data.length !== centreData.length) continue;
    coregMetrics[role] = computeSecondaryMetrics({
      centreData,
      secondaryData: sec.data,
      dims: centreVol.dims,
      brainMask: isBrain,
    });
  }
  const { errors, warnings } = evaluateSecondarySequences({ centreSequence, coregMetrics });
  if (errors.length) {
    throw new PreprocessingAlignmentError(errors.join(' '), {
      preprocessed: false,
      centre_sequence: centreSequence,
      skull_strip_method: 'none',
      output_grid: 'atlas',
      registration: { coregistration: coregMetrics },
      warnings,
      notices: noticesForRun({ skullStripped: false }),
    });
  }
  return { coregMetrics, warnings };
}

/**
 * Evaluate preprocessing QC metrics and enforce calibrated hard-error vs warning gates.
 */
export function evaluatePreprocessingQc({
  centreSequence,
  skullStripMethod,
  warpedCenterUnmasked,
  templateVol,
  atlasBrainMask,
  nativeBrainMask,
  nativeAffine,
  atlasToCenterMatrix,
  coregMetrics = {},
}) {
  const atlasStats = maskCentroidAndCount(atlasBrainMask, templateVol.dims);
  const atlasBrainVolumeMl = atlasStats.count * voxelVolumeMl(templateVol.affine);
  let nativeMaskVoxels = 0;
  for (let i = 0; i < nativeBrainMask.length; i++) {
    if (nativeBrainMask[i]) nativeMaskVoxels++;
  }
  const brainVolumeMl = nativeMaskVoxels * voxelVolumeMl(nativeAffine);

  let insideTemplate = 0;
  for (let i = 0; i < atlasBrainMask.length; i++) {
    if (atlasBrainMask[i] && templateVol.data[i] > 0) insideTemplate++;
  }
  const atlasBrainContainment = atlasStats.count > 0 ? insideTemplate / atlasStats.count : 0;

  const prior = compareMaskToSri24Prior(atlasBrainMask, templateVol.dims);
  const atlasBrainCentroidOffsetMm = prior
    ? prior.centroidOffsetMm
    : (atlasStats.count > 0
      ? Math.hypot(
        atlasStats.centroid[0] - SRI24_BRAIN_CENTROID_VOX[0],
        atlasStats.centroid[1] - SRI24_BRAIN_CENTROID_VOX[1],
        atlasStats.centroid[2] - SRI24_BRAIN_CENTROID_VOX[2],
      )
      : Infinity);

  const warpedBg = estimateVolumeBackground(warpedCenterUnmasked);
  const headMask = warpedBg.known && warpedBg.value !== 0
    ? (i) => {
      const v = warpedCenterUnmasked.data[i];
      return (Number.isFinite(v) && Math.abs(v - warpedBg.value) > warpedBg.eps) || templateVol.data[i] > 0;
    }
    : null;
  const atlasNmiHead = computeNmi(warpedCenterUnmasked.data, templateVol.data, headMask);
  const atlasNmiBrain = computeRobustNmi(warpedCenterUnmasked.data, templateVol.data, atlasBrainMask, 32);
  const atlasNmi = Math.max(atlasNmiHead, atlasNmiBrain);

  let atlasBrainUnionNmi = atlasNmiBrain;
  if (prior) {
    const priorMask = getSri24BrainPrior(0).mask;
    const union = new Uint8Array(atlasBrainMask.length);
    for (let i = 0; i < union.length; i++) {
      if (atlasBrainMask[i] || priorMask[i]) union[i] = 1;
    }
    atlasBrainUnionNmi = computeRobustNmi(warpedCenterUnmasked.data, templateVol.data, union, 32);
  }

  const rotationDegrees = rigidRotationDegrees(atlasToCenterMatrix);

  const errors = [];
  const warnings = [];

  if (atlasBrainVolumeMl < QC_THRESHOLDS.minBrainMlError || brainVolumeMl < QC_THRESHOLDS.minBrainMlError) {
    errors.push(
      `Brain extraction produced an implausibly small mask (${brainVolumeMl.toFixed(1)} mL; minimum ${QC_THRESHOLDS.minBrainMlError} mL).`,
    );
  } else if (atlasBrainVolumeMl > QC_THRESHOLDS.maxBrainMlError || brainVolumeMl > QC_THRESHOLDS.maxBrainMlError) {
    errors.push(
      `Brain extraction mask (${brainVolumeMl.toFixed(1)} mL) exceeds ${QC_THRESHOLDS.maxBrainMlError} mL; skull stripping failed to isolate the brain.`,
    );
  }

  if (atlasNmi < QC_THRESHOLDS.minAtlasNmiError) {
    errors.push(
      `SRI24 atlas registration failed (NMI ${atlasNmi.toFixed(3)} < ${QC_THRESHOLDS.minAtlasNmiError}). Check input orientation and modality.`,
    );
  }
  if (atlasBrainContainment < QC_THRESHOLDS.minContainmentError) {
    errors.push(
      `SRI24 atlas registration failed (only ${(atlasBrainContainment * 100).toFixed(1)}% of extracted brain overlaps the SRI24 head template).`,
    );
  }
  if (prior) {
    if (prior.dice < QC_THRESHOLDS.minSri24DiceError) {
      errors.push(
        `SRI24 anatomical alignment failed (brain mask Dice ${prior.dice.toFixed(3)} < ${QC_THRESHOLDS.minSri24DiceError} against SRI24 brain envelope).`,
      );
    }
    if (prior.outsideDilated8mmFraction > QC_THRESHOLDS.maxOutsideSri24Error) {
      errors.push(
        `SRI24 anatomical alignment failed (${(prior.outsideDilated8mmFraction * 100).toFixed(1)}% of extracted brain lies outside the dilated SRI24 brain envelope; limit ${(QC_THRESHOLDS.maxOutsideSri24Error * 100).toFixed(0)}%).`,
      );
    }
    const minExt = Math.min(...prior.extentRatio);
    const maxExt = Math.max(...prior.extentRatio);
    if (minExt < QC_THRESHOLDS.minExtentRatioError || maxExt > QC_THRESHOLDS.maxExtentRatioError) {
      errors.push(
        `SRI24 anatomical alignment failed (brain extent ratio [${prior.extentRatio.join(', ')}] outside [${QC_THRESHOLDS.minExtentRatioError}, ${QC_THRESHOLDS.maxExtentRatioError}]).`,
      );
    }
    if (atlasBrainUnionNmi < QC_THRESHOLDS.minBrainUnionNmiError) {
      errors.push(
        `SRI24 brain-interior alignment failed (brain-union NMI ${atlasBrainUnionNmi.toFixed(4)} < ${QC_THRESHOLDS.minBrainUnionNmiError}; possible severe rotation, head-foot flip, or unrelated anatomy).`,
      );
    }
  }
  if (atlasBrainCentroidOffsetMm > QC_THRESHOLDS.maxCentroidOffsetErrorMm) {
    errors.push(
      `SRI24 atlas registration failed (brain centroid is ${atlasBrainCentroidOffsetMm.toFixed(1)} mm from the SRI24 brain centre; limit ${QC_THRESHOLDS.maxCentroidOffsetErrorMm} mm).`,
    );
  }

  const secEval = evaluateSecondarySequences({ centreSequence, coregMetrics });
  errors.push(...secEval.errors);

  // Borderline warnings (when hard-error checks pass)
  if (brainVolumeMl < QC_THRESHOLDS.minBrainMlWarn) {
    warnings.push(
      `Brain volume is low (${brainVolumeMl.toFixed(0)} mL; typical adult 800–2200 mL). Scan may be cropped or brain extraction may have clipped tissue.`,
    );
  } else if (brainVolumeMl > QC_THRESHOLDS.maxBrainMlWarn) {
    warnings.push(
      `Brain volume is high (${brainVolumeMl.toFixed(0)} mL; typical adult 800–2200 mL). Non-brain tissue may remain in the mask.`,
    );
  }
  if (atlasNmi < QC_THRESHOLDS.minAtlasNmiWarn) {
    warnings.push(
      `Borderline SRI24 registration quality (NMI ${atlasNmi.toFixed(3)}). Visually verify alignment against the native scan.`,
    );
  }
  if (atlasBrainContainment < QC_THRESHOLDS.minContainmentWarn) {
    warnings.push(
      `Partial brain overlap with SRI24 atlas (${(atlasBrainContainment * 100).toFixed(1)}%). Visually verify alignment or field of view.`,
    );
  }
  if (prior) {
    if (prior.dice < QC_THRESHOLDS.minSri24DiceWarn) {
      warnings.push(
        `Borderline SRI24 brain overlap (Dice ${prior.dice.toFixed(3)} < ${QC_THRESHOLDS.minSri24DiceWarn}). Visually verify alignment.`,
      );
    }
    if (prior.outsideDilated8mmFraction > QC_THRESHOLDS.maxOutsideSri24Warn) {
      warnings.push(
        `${(prior.outsideDilated8mmFraction * 100).toFixed(1)}% of extracted brain lies outside the dilated SRI24 envelope. Visually verify alignment.`,
      );
    }
    if (atlasBrainUnionNmi < QC_THRESHOLDS.minBrainUnionNmiWarn) {
      warnings.push(
        `Borderline SRI24 brain-interior similarity (NMI ${atlasBrainUnionNmi.toFixed(4)}). Visually verify orientation and alignment.`,
      );
    }
  }
  if (atlasBrainCentroidOffsetMm > QC_THRESHOLDS.maxCentroidOffsetWarnMm) {
    warnings.push(
      `Brain centre is offset ${atlasBrainCentroidOffsetMm.toFixed(1)} mm from SRI24 centre. Visually verify alignment.`,
    );
  }
  warnings.push(...secEval.warnings);

  const qc = {
    preprocessed: true,
    centre_sequence: centreSequence,
    skull_strip_method: skullStripMethod,
    output_grid: 'native',
    brain_volume_ml: Number(brainVolumeMl.toFixed(1)),
    atlas_brain_volume_ml: Number(atlasBrainVolumeMl.toFixed(1)),
    registration: {
      atlas_nmi: Number(atlasNmi.toFixed(4)),
      atlas_brain_union_nmi: Number(atlasBrainUnionNmi.toFixed(4)),
      atlas_brain_containment: Number(atlasBrainContainment.toFixed(4)),
      ...(prior
        ? {
          sri24_brain_dice: prior.dice,
          outside_sri24_brain_fraction: prior.outsideDilated8mmFraction,
          sri24_extent_ratio: prior.extentRatio,
        }
        : {}),
      atlas_brain_centroid_offset_mm: Number(atlasBrainCentroidOffsetMm.toFixed(2)),
      rotation_degrees: Number(rotationDegrees.toFixed(2)),
      ...(Object.keys(coregMetrics).length ? { coregistration: coregMetrics } : {}),
    },
    warnings,
    notices: noticesForRun({ skullStripped: skullStripMethod !== 'none' }),
  };

  if (errors.length) {
    throw new PreprocessingAlignmentError(errors.join(' '), qc);
  }
  return qc;
}
