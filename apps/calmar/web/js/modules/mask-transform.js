import { resampleAffine } from './resample.js';
import { writeNifti1 } from './nifti-writer.js';

export function flattenAffine3Rows(affine) {
  return [
    affine[0][0], affine[0][1], affine[0][2], affine[0][3],
    affine[1][0], affine[1][1], affine[1][2], affine[1][3],
    affine[2][0], affine[2][1], affine[2][2], affine[2][3]
  ];
}

export const DEFAULT_MASK_THRESHOLD = 0.5;

export function binarizeMaskData(data, threshold = DEFAULT_MASK_THRESHOLD) {
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    out[i] = Number.isFinite(v) && v >= threshold ? 1 : 0;
  }
  return out;
}

export function countMaskVoxels(mask) {
  if (!mask) return 0;
  let count = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i]) count += 1;
  }
  return count;
}

export function inspectAndBinarizeMask(data, { threshold = null } = {}) {
  const distinctPositive = new Set();
  let allIntegers = true;
  let positiveAboveZero = 0;
  let nanCount = 0;
  let minFinite = Infinity;
  let minPositive = Infinity;
  let maxPositive = -Infinity;
  let prevPositiveInt = null;
  let positivePairs = 0;
  let samePositivePairs = 0;

  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (!Number.isFinite(v)) {
      nanCount += 1;
      prevPositiveInt = null;
      continue;
    }
    if (v < minFinite) minFinite = v;
    if (v > 1e-4) {
      positiveAboveZero += 1;
      if (v < minPositive) minPositive = v;
      if (v > maxPositive) maxPositive = v;
      const rounded = Math.round(v);
      if (Math.abs(v - rounded) >= 1e-4) allIntegers = false;
      if (distinctPositive.size < 128) {
        distinctPositive.add(allIntegers ? rounded : v);
      }
      if (prevPositiveInt !== null) {
        positivePairs += 1;
        if (rounded === prevPositiveInt) samePositivePairs += 1;
      }
      prevPositiveInt = rounded;
    } else {
      prevPositiveInt = null;
    }
  }

  const explicitThreshold = typeof threshold === 'number' && Number.isFinite(threshold);
  const isBinary = positiveAboveZero === 0 || (allIntegers && distinctPositive.size === 1 && minFinite >= -1e-4);
  const labels = allIntegers ? [...distinctPositive].sort((a, b) => a - b) : [];

  let appliedThreshold = explicitThreshold ? threshold : DEFAULT_MASK_THRESHOLD;
  let probScale = null;
  if (!explicitThreshold && !isBinary && positiveAboveZero > 0) {
    // Contiguous 1..N integer instance masks with N < 100 whose labels form compact regions
    // (>= 90% equal adjacent positive voxels, or isolated single-voxel labels) are combined
    // as discrete labels rather than misclassified as a 0-100 probability map.
    const equalNeighborRatio = positivePairs > 0 ? samePositivePairs / positivePairs : 1;
    const isCompactRegions = equalNeighborRatio >= 0.9;
    const isContiguousInstances = allIntegers
      && maxPositive < 100
      && Math.round(minPositive) === 1
      && distinctPositive.size === Math.round(maxPositive)
      && isCompactRegions;
    const looksSmoothScaledProb = !isContiguousInstances && (!allIntegers || (distinctPositive.size >= 8 && !isCompactRegions));
    if (looksSmoothScaledProb && maxPositive > 1.5 && maxPositive <= 100.5) {
      appliedThreshold = 50;
      probScale = '0–100';
    } else if (looksSmoothScaledProb && maxPositive > 100.5 && maxPositive <= 255.5) {
      appliedThreshold = 127.5;
      probScale = '0–255';
    } else if (!allIntegers && maxPositive > 255.5) {
      appliedThreshold = maxPositive * 0.5;
      probScale = `0–${Math.round(maxPositive)}`;
    }
  }

  const mask = new Uint8Array(data.length);
  let keptCount = 0;
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (Number.isFinite(v) && v >= appliedThreshold) {
      mask[i] = 1;
      keptCount += 1;
    }
  }

  const warnings = [];
  if (!isBinary && positiveAboveZero > 0) {
    if (probScale) {
      warnings.push(
        `Uploaded lesion mask appears to be a ${probScale} probability map (${minFinite.toFixed(0)} to ${maxPositive.toFixed(0)}); thresholded at >= ${appliedThreshold} (${keptCount.toLocaleString()} of ${positiveAboveZero.toLocaleString()} positive voxels kept).`
      );
    } else if (!allIntegers) {
      warnings.push(
        `Uploaded lesion mask is not binary (${minFinite.toFixed(2)} to ${maxPositive.toFixed(2)}); thresholded at >= ${appliedThreshold} (${keptCount.toLocaleString()} of ${positiveAboveZero.toLocaleString()} positive voxels kept).`
      );
    } else if (labels.length > 1) {
      const labelSummary = labels.length <= 16
        ? `${labels.length} labels (${labels.join(', ')})`
        : `${labels.length} labels (${labels[0]}..${labels[labels.length - 1]})`;
      const pctHint = maxPositive <= 100.5
        ? '; threshold the map first if these are percentages'
        : '';
      warnings.push(
        `Lesion mask holds ${labelSummary}, all counted as lesion${pctHint}.`
      );
    } else if (minFinite < -1e-4) {
      warnings.push(
        `Lesion mask contains negative values (min ${minFinite.toFixed(2)}); thresholded at >= ${appliedThreshold}.`
      );
    }
  }
  if (nanCount > 0) {
    warnings.push(`Ignored ${nanCount.toLocaleString()} non-finite (NaN/Inf) voxels in lesion mask.`);
  }

  return {
    mask,
    keptCount,
    positiveAboveZero,
    appliedThreshold,
    probScale,
    isBinary,
    labels,
    nanCount,
    minFinite: Number.isFinite(minFinite) ? minFinite : 0,
    maxPositive: Number.isFinite(maxPositive) ? maxPositive : 0,
    warning: warnings.length ? warnings.join(' ') : null
  };
}

export function resampleBinaryMask({ data, srcDims, srcAffine, dstDims, dstAffine, threshold = DEFAULT_MASK_THRESHOLD }) {
  if (!data || !srcDims || !srcAffine || !dstDims || !dstAffine) {
    throw new Error('resampleBinaryMask: data, dims, and affines are required');
  }
  const binary = binarizeMaskData(data, threshold);
  const resampled = resampleAffine(
    binary,
    srcDims,
    srcAffine,
    dstDims,
    dstAffine,
    'nearest'
  );
  return binarizeMaskData(resampled, threshold);
}

export function writeBinaryMaskNifti(mask, {
  dims,
  affine,
  spacing = [1, 1, 1],
  description = 'binary mask'
}) {
  return writeNifti1(binarizeMaskData(mask), {
    dims,
    spacing,
    affine: flattenAffine3Rows(affine),
    description
  });
}
