/**
 * Per-vial ROI statistics matching PhantomKit's mrstats + mrdump outputs:
 * count, mean, std (sample ddof=1 matching MRtrix3 mrstats), median, min, max,
 * p25, p75, mean_mad, median_mad, and SNR (when a Noise vial is present).
 */

export function percentileLinear(sorted, p) {
  const n = sorted.length;
  if (n === 0) {
    return NaN;
  }
  if (n === 1) {
    return sorted[0];
  }
  const idx = (p / 100) * (n - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

export function computeDistributionStats(values) {
  const n = values.length;
  if (n === 0) {
    return {
      count: 0,
      mean: NaN,
      std: NaN,
      median: NaN,
      min: NaN,
      max: NaN,
      p25: NaN,
      p75: NaN,
      mean_mad: NaN,
      median_mad: NaN,
    };
  }

  let sum = 0;
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < n; i += 1) {
    const v = values[i];
    sum += v;
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }
  const mean = sum / n;

  let sumSq = 0;
  let sumAbsMean = 0;
  for (let i = 0; i < n; i += 1) {
    const diff = values[i] - mean;
    sumSq += diff * diff;
    sumAbsMean += Math.abs(diff);
  }
  // Sample standard deviation (ddof=1): undefined (NaN) for singleton ROIs, matching MRtrix3 mrstats.
  const std = n > 1 ? Math.sqrt(sumSq / (n - 1)) : NaN;
  const meanMad = sumAbsMean / n;

  const sorted = Float64Array.from(values);
  sorted.sort();
  const median = percentileLinear(sorted, 50);
  const p25 = percentileLinear(sorted, 25);
  const p75 = percentileLinear(sorted, 75);

  const absDevs = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    absDevs[i] = Math.abs(sorted[i] - median);
  }
  absDevs.sort();
  const medianMad = percentileLinear(absDevs, 50);

  return {
    count: n,
    mean,
    std,
    median,
    min: minVal,
    max: maxVal,
    p25,
    p75,
    mean_mad: meanMad,
    median_mad: medianMad,
  };
}

/**
 * Extract per-vial ROI statistics from a 3D or 4D decoded NIfTI volume using
 * a matching-grid integer label volume (0 = background, 1..N = vialNames[0..N-1]).
 */
export function extractVialStats(volume, labelData, vialNames, options = {}) {
  const { volumeIndex = 0 } = options;
  const nvox = volume.dims[0] * volume.dims[1] * volume.dims[2];
  if (labelData.length !== nvox) {
    throw new Error(`Label volume length (${labelData.length}) does not match image voxels (${nvox}).`);
  }
  const nVols = Math.max(1, volume.dims[3] || 1);
  if (volumeIndex < 0 || volumeIndex >= nVols) {
    throw new Error(`volumeIndex ${volumeIndex} out of bounds for ${nVols} volumes.`);
  }
  const offset = volumeIndex * nvox;

  // Bucket voxel values by label 1..vialNames.length in a single pass.
  const buckets = Array.from({ length: vialNames.length }, () => []);
  for (let i = 0; i < nvox; i += 1) {
    const label = labelData[i];
    if (label >= 1 && label <= vialNames.length) {
      const val = volume.data[offset + i];
      if (Number.isFinite(val)) {
        buckets[label - 1].push(val);
      }
    }
  }

  const rows = vialNames.map((vial, idx) => ({
    vial,
    ...computeDistributionStats(buckets[idx]),
  }));

  const noiseRow = rows.find((row) => row.vial.toLowerCase() === 'noise');
  const noiseStd = noiseRow && Number.isFinite(noiseRow.std) && noiseRow.std > 0 ? noiseRow.std : null;
  for (const row of rows) {
    const isNoise = row.vial.toLowerCase() === 'noise';
    row.snr = !isNoise && noiseStd && Number.isFinite(row.mean) ? row.mean / noiseStd : null;
  }

  return rows;
}
