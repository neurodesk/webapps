// Registration quality metrics, brain-volume checks, and error vs warning classification.
//
// Design rationale (errors vs warnings):
// - Hard ERRORS refuse to deliver a misleading confident segmentation when preprocessing
//   clearly failed: empty/degenerate brain mask (< 100 mL or > 3500 mL), collapsed atlas
//   registration (NMI < 1.02, < 50% of extracted brain inside SRI24 head support, or brain
//   centroid > 45 mm from SRI24 brain centre), or disjoint secondary sequence (< 30% overlap
//   with the brain mask).
// - WARNINGS allow delivery while flagging atypical cases in qc-report.json and the UI:
//   low brain volume (< 800 mL, e.g. cropped clinical slab or pediatric/atrophic brain),
//   high brain volume (> 2200 mL, possible residual dura/scalp), borderline atlas NMI
//   (< 1.06), centroid offset (> 20 mm), partial atlas overlap (< 85%), or borderline
//   inter-sequence co-registration.
import { voxelVolumeMl } from './detect.js';
import { rigidRotationDegrees } from './matrix.js';
import { SRI24_BRAIN_CENTROID_VOX } from './template.js';

export const QC_THRESHOLDS = Object.freeze({
  minBrainMlError: 100,
  maxBrainMlError: 3500,
  minBrainMlWarn: 800,
  maxBrainMlWarn: 2200,
  minAtlasNmiError: 1.02,
  minAtlasNmiWarn: 1.06,
  minContainmentError: 0.5,
  minContainmentWarn: 0.85,
  maxCentroidOffsetErrorMm: 45,
  maxCentroidOffsetWarnMm: 20,
  minCoregCoverageError: 0.3,
  minCoregCoverageWarn: 0.75,
  minCoregNmiWarn: 1.04,
});

export class PreprocessingAlignmentError extends Error {
  constructor(message, qc = null) {
    super(message);
    this.name = 'PreprocessingAlignmentError';
    this.code = 'ALIGNMENT_FAILED';
    this.qc = qc;
  }
}

/**
 * Studholme Normalized Mutual Information: (H(A) + H(B)) / H(A, B) in [1, 2].
 * Evaluated on voxels where mask[i] is non-zero (or union of positive values if mask is null).
 */
export function computeNmi(dataA, dataB, mask = null, bins = 64) {
  const n = dataA.length;
  if (dataB.length !== n) throw new Error('computeNmi requires equal-length volumes.');
  let minA = Infinity;
  let maxA = -Infinity;
  let minB = Infinity;
  let maxB = -Infinity;
  let count = 0;

  for (let i = 0; i < n; i++) {
    if (mask ? !mask[i] : !(dataA[i] > 0 || dataB[i] > 0)) continue;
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
    if (mask ? !mask[i] : !(dataA[i] > 0 || dataB[i] > 0)) continue;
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
 * Evaluate preprocessing QC metrics and enforce hard-error vs warning gates.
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

  // Voxel size on SRI24 is 1 mm isotropic, so voxel distance equals mm distance.
  const atlasBrainCentroidOffsetMm = atlasStats.count > 0
    ? Math.hypot(
      atlasStats.centroid[0] - SRI24_BRAIN_CENTROID_VOX[0],
      atlasStats.centroid[1] - SRI24_BRAIN_CENTROID_VOX[1],
      atlasStats.centroid[2] - SRI24_BRAIN_CENTROID_VOX[2],
    )
    : Infinity;

  const atlasNmiHead = computeNmi(warpedCenterUnmasked.data, templateVol.data, null);
  const atlasNmiBrain = computeNmi(warpedCenterUnmasked.data, templateVol.data, atlasBrainMask);
  const atlasNmi = Math.max(atlasNmiHead, atlasNmiBrain);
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
  if (atlasBrainCentroidOffsetMm > QC_THRESHOLDS.maxCentroidOffsetErrorMm) {
    errors.push(
      `SRI24 atlas registration failed (brain centroid is ${atlasBrainCentroidOffsetMm.toFixed(1)} mm from the SRI24 brain centre; limit ${QC_THRESHOLDS.maxCentroidOffsetErrorMm} mm).`,
    );
  }

  for (const [role, m] of Object.entries(coregMetrics)) {
    if (m.brainCoverage < QC_THRESHOLDS.minCoregCoverageError) {
      errors.push(
        `Co-registration failed for ${role.toUpperCase()} (only ${(m.brainCoverage * 100).toFixed(1)}% coverage inside the brain mask).`,
      );
    }
  }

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
  if (atlasBrainCentroidOffsetMm > QC_THRESHOLDS.maxCentroidOffsetWarnMm) {
    warnings.push(
      `Brain centre is offset ${atlasBrainCentroidOffsetMm.toFixed(1)} mm from SRI24 centre. Visually verify alignment.`,
    );
  }

  for (const [role, m] of Object.entries(coregMetrics)) {
    if (m.brainCoverage < QC_THRESHOLDS.minCoregCoverageWarn) {
      warnings.push(
        `${role.toUpperCase()} covers only ${(m.brainCoverage * 100).toFixed(1)}% of the brain mask (partial FOV or suboptimal co-registration).`,
      );
    }
    if (m.nmi < QC_THRESHOLDS.minCoregNmiWarn) {
      warnings.push(
        `Borderline co-registration quality for ${role.toUpperCase()} (NMI ${m.nmi.toFixed(3)}). Visually verify sequence alignment.`,
      );
    }
  }

  const qc = {
    preprocessed: true,
    centre_sequence: centreSequence,
    skull_strip_method: skullStripMethod,
    output_grid: 'native',
    brain_volume_ml: Number(brainVolumeMl.toFixed(1)),
    atlas_brain_volume_ml: Number(atlasBrainVolumeMl.toFixed(1)),
    registration: {
      atlas_nmi: Number(atlasNmi.toFixed(4)),
      atlas_brain_containment: Number(atlasBrainContainment.toFixed(4)),
      atlas_brain_centroid_offset_mm: Number(atlasBrainCentroidOffsetMm.toFixed(2)),
      rotation_degrees: Number(rotationDegrees.toFixed(2)),
      ...(Object.keys(coregMetrics).length ? { coregistration: coregMetrics } : {}),
    },
    warnings,
  };

  if (errors.length) {
    throw new PreprocessingAlignmentError(errors.join(' '), qc);
  }
  return qc;
}
