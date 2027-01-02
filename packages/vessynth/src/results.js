// Vessel volume/fraction metrics, NIfTI writers (probability + binary mask), CSV/JSON export,
// shared-parser NIfTI spacing helpers, and quantitative parity metrics for VesSynth.
import {
  createFloat32Nifti,
  createUint8Nifti,
  parseNiftiHeader,
} from '@neurodesk/webapp-components/file-io/nifti';

const NIFTI_INTENT_ESTIMATE = 1001;
const NIFTI_INTENT_LABEL = 1002;
const SPATIAL_UNIT_MM = Object.freeze({ 1: 1000, 2: 1, 3: 0.001 });

function setDescrip(out, text) {
  out.fill(0, 148, 228);
  for (let i = 0; i < text.length && i < 79; i++) {
    out[148 + i] = text.charCodeAt(i);
  }
}

/**
 * Extract 3D voxel spacing in millimetres from raw NIfTI-1 header bytes using the shared
 * `parseNiftiHeader`, honouring byte order and spatial unit encoding (`xyzt_units & 0x07`).
 */
export function spacingMmFromHeader(headerBytes) {
  if (!headerBytes || headerBytes.byteLength < 348) {
    return [1, 1, 1];
  }
  const { voxelSize, xyztUnits } = parseNiftiHeader(headerBytes);
  const scale = SPATIAL_UNIT_MM[xyztUnits & 0x07] || 1;
  return voxelSize.map((v) => (Math.abs(v) || 1) * scale);
}

/**
 * Build a float32 NIfTI-1 vessel probability map preserving the input sform/qform geometry
 * and byte order, with display range calibrated to [0, 1].
 */
export function writeProbabilityNifti(probabilities, dimsXYZ, headerBytes, modality = 'TOF') {
  if (!headerBytes) {
    throw new Error('Source NIfTI headerBytes are required to write a probability map.');
  }
  const out = new Uint8Array(createFloat32Nifti(probabilities, headerBytes, dimsXYZ));
  const { littleEndian: le } = parseNiftiHeader(out);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  dv.setInt16(68, NIFTI_INTENT_ESTIMATE, le);
  dv.setFloat32(124, 1, le); // cal_max
  dv.setFloat32(128, 0, le); // cal_min
  setDescrip(out, `VesSynth ${modality} vessel probability`);
  return out;
}

/**
 * Build a uint8 binary vessel mask NIfTI-1 preserving the input sform/qform geometry
 * and byte order.
 */
export function writeBinaryMaskNifti(binaryMask, dimsXYZ, headerBytes, modality = 'TOF', threshold = 0.3) {
  if (!headerBytes) {
    throw new Error('Source NIfTI headerBytes are required to write a binary vessel mask.');
  }
  const out = new Uint8Array(createUint8Nifti(binaryMask, headerBytes, dimsXYZ));
  const { littleEndian: le } = parseNiftiHeader(out);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  dv.setInt16(68, NIFTI_INTENT_LABEL, le);
  dv.setFloat32(124, 1, le); // cal_max
  dv.setFloat32(128, 0, le); // cal_min
  setDescrip(out, `VesSynth ${modality} vessels (th=${threshold})`);
  return out;
}

/**
 * Compute vessel volume (mm^3 and mL), voxel count, volume fraction, and probability statistics.
 * When `roiVoxels` is supplied (an ROI mask was applied), `vesselFraction` and `vesselPercent`
 * use `roiVoxels` as the denominator instead of the whole bounding box. Retains full float
 * precision so mesoscopic and micron-scale (HiPCT/OCT) volumes are not truncated to zero.
 */
export function measureVessels(probabilities, binaryMask, spacingMm = [1, 1, 1], threshold = 0.3, { roiVoxels = null } = {}) {
  const totalVoxels = probabilities.length;
  const masked = roiVoxels != null;
  const evaluatedVoxels = masked ? Math.max(0, Math.min(totalVoxels, Number(roiVoxels) || 0)) : totalVoxels;
  const voxelMm3 = (spacingMm[0] || 1) * (spacingMm[1] || 1) * (spacingMm[2] || 1);
  let vesselVoxels = 0;
  let probSumVessel = 0;
  let maxProb = 0;

  for (let i = 0; i < totalVoxels; i++) {
    const p = probabilities[i];
    if (p > maxProb) maxProb = p;
    if (binaryMask[i] > 0) {
      vesselVoxels++;
      probSumVessel += p;
    }
  }

  const vesselVolumeMm3 = vesselVoxels * voxelMm3;
  const vesselVolumeMl = vesselVolumeMm3 / 1000;
  const evaluatedVolumeMm3 = evaluatedVoxels * voxelMm3;
  const totalVolumeMm3 = totalVoxels * voxelMm3;
  const vesselFraction = evaluatedVoxels > 0 ? vesselVoxels / evaluatedVoxels : 0;
  const meanVesselProbability = vesselVoxels > 0 ? probSumVessel / vesselVoxels : 0;

  return {
    totalVoxels,
    evaluatedVoxels,
    masked,
    vesselVoxels,
    voxelMm3,
    vesselVolumeMm3,
    vesselVolumeMl,
    evaluatedVolumeMm3,
    totalVolumeMm3,
    vesselFraction,
    vesselPercent: vesselFraction * 100,
    meanVesselProbability,
    maxProbability: maxProb,
    threshold,
  };
}

/** Format a numeric measurement preserving significant digits across MRI (mL) and microscopy (um^3). */
export function formatMetricNumber(value, fixedDecimals = 4, sigFigs = 5) {
  if (!Number.isFinite(value) || value === 0) return '0';
  const abs = Math.abs(value);
  if (abs >= 0.01) return Number(value.toFixed(fixedDecimals)).toString();
  return Number(value.toPrecision(sigFigs)).toString();
}

/** Format an RFC 4180 CSV summary of vessel segmentation metrics. */
export function vesselsCsv(summary, { scanName = 'scan', modality = 'TOF', patchSize = 64, stepSize = 32, masked = summary.masked } = {}) {
  const safeScan = `"${String(scanName).replace(/"/g, '""')}"`;
  const evaluatedVoxels = summary.evaluatedVoxels ?? summary.totalVoxels;
  const lines = [
    'scan,modality,threshold,patch_size,step_size,masked,vessel_voxels,evaluated_voxels,total_voxels,vessel_fraction_pct,vessel_volume_mm3,vessel_volume_ml,mean_vessel_prob,max_prob',
    [
      safeScan,
      modality,
      summary.threshold,
      patchSize,
      stepSize,
      Boolean(masked),
      summary.vesselVoxels,
      evaluatedVoxels,
      summary.totalVoxels,
      formatMetricNumber(summary.vesselPercent, 4, 5),
      formatMetricNumber(summary.vesselVolumeMm3, 4, 6),
      formatMetricNumber(summary.vesselVolumeMl, 6, 6),
      summary.meanVesselProbability.toFixed(4),
      summary.maxProbability.toFixed(4),
    ].join(','),
  ];
  return `${lines.join('\n')}\n`;
}

/** Format a machine-readable JSON run summary combining full-precision metrics and provenance. */
export function vesselsJson(summary, { scanName = 'scan', modality = 'TOF', patchSize = 64, stepSize = 32, dims = null, spacingMm = null } = {}, provenance = null) {
  return `${JSON.stringify(
    {
      scan: scanName,
      modality,
      threshold: summary.threshold,
      patchSize,
      stepSize,
      dims,
      spacingMm,
      masked: Boolean(summary.masked),
      metrics: {
        vesselVoxels: summary.vesselVoxels,
        evaluatedVoxels: summary.evaluatedVoxels ?? summary.totalVoxels,
        totalVoxels: summary.totalVoxels,
        voxelMm3: summary.voxelMm3,
        vesselVolumeMm3: summary.vesselVolumeMm3,
        vesselVolumeMl: summary.vesselVolumeMl,
        evaluatedVolumeMm3: summary.evaluatedVolumeMm3 ?? summary.totalVolumeMm3,
        totalVolumeMm3: summary.totalVolumeMm3,
        vesselFraction: summary.vesselFraction,
        vesselPercent: summary.vesselPercent,
        meanVesselProbability: summary.meanVesselProbability,
        maxProbability: summary.maxProbability,
      },
      provenance: provenance ? { ...provenance, threshold: summary.threshold } : null,
    },
    null,
    2,
  )}\n`;
}

/**
 * Quantitatively compare predicted vs reference vessel probability maps and binary masks:
 * Dice coefficient, probability MAE, max abs diff, Pearson correlation, and volume ratio.
 */
export function compareVesselPredictions(predProb, refProb, threshold = 0.3) {
  if (predProb.length !== refProb.length) {
    throw new Error(`Volume length mismatch: ${predProb.length} vs ${refProb.length}`);
  }
  const n = predProb.length;
  let absErrSum = 0;
  let maxAbsDiff = 0;
  let sumP = 0;
  let sumR = 0;
  let tp = 0;
  let predCount = 0;
  let refCount = 0;

  for (let i = 0; i < n; i++) {
    const p = predProb[i];
    const r = refProb[i];
    const diff = Math.abs(p - r);
    absErrSum += diff;
    if (diff > maxAbsDiff) maxAbsDiff = diff;
    sumP += p;
    sumR += r;
    const pb = p > threshold;
    const rb = r > threshold;
    if (pb) predCount++;
    if (rb) refCount++;
    if (pb && rb) tp++;
  }

  const meanP = n > 0 ? sumP / n : 0;
  const meanR = n > 0 ? sumR / n : 0;
  let cov = 0;
  let varP = 0;
  let varR = 0;
  for (let i = 0; i < n; i++) {
    const dp = predProb[i] - meanP;
    const dr = refProb[i] - meanR;
    cov += dp * dr;
    varP += dp * dp;
    varR += dr * dr;
  }

  const denom = predCount + refCount;
  const dice = denom > 0 ? (2 * tp) / denom : 1;
  const pearsonR = varP > 0 && varR > 0 ? cov / Math.sqrt(varP * varR) : 1;
  const volumeRatio = refCount > 0 ? predCount / refCount : predCount === 0 ? 1 : Infinity;

  return {
    voxels: n,
    threshold,
    predVoxels: predCount,
    refVoxels: refCount,
    dice: Number(dice.toFixed(6)),
    mae: Number((n > 0 ? absErrSum / n : 0).toFixed(6)),
    maxAbsDiff: Number(maxAbsDiff.toFixed(6)),
    pearsonR: Number(pearsonR.toFixed(6)),
    volumeRatio: Number.isFinite(volumeRatio) ? Number(volumeRatio.toFixed(6)) : volumeRatio,
  };
}
