/**
 * Per-vial ROI statistics matching PhantomKit's mrstats + mrdump outputs:
 * count, mean, std (sample ddof=1 matching MRtrix3 mrstats), median, min, max,
 * p25, p75, mean_mad, median_mad, SNR (with optional Rayleigh 0.655 magnitude
 * MRI correction), pairwise CNR, and upstream error-bar bounds.
 */

export const RAYLEIGH_CORRECTION_FACTOR = 0.655; // sqrt((4 - pi) / 2)

// Thresholds calibrated against the 120E, SPIRIT and PET phantom templates across
// SNR 6-50, inverted/nulled contrasts, coil bias, crops, misaligned shifts/rotations,
// and mismatched objects (ACR phantom, brain T1w): noisy valid scans can lose
// silhouette Dice (e.g. 0.24-0.36 at SNR 10-20) while retaining high linear
// correlation (r >= 0.97), whereas wrong objects or misaligned scans fail both.
export const TEMPLATE_FIT_THRESHOLDS = Object.freeze({
  minForegroundDice: 0.55,
  minNmi: 1.08,
  minAbsR: 0.45,
});

function gcd(a, b) {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function chooseCoprimeStep(n, targetSamples, width) {
  if (n <= targetSamples) return 1;
  let step = Math.max(1, Math.floor(n / targetSamples));
  const avoid = [2, 3, 5, 7];
  if (Number.isInteger(width) && width > 1) avoid.push(width);
  while (avoid.some((d) => gcd(step, d) !== 1)) {
    step += 1;
  }
  return step;
}

function positivePercentile(data, step, p) {
  const pos = [];
  for (let i = 0; i < data.length; i += step) {
    const v = data[i];
    if (Number.isFinite(v) && v > 0) pos.push(v);
  }
  if (!pos.length) return 0;
  pos.sort((a, b) => a - b);
  return percentileLinear(pos, p);
}

/**
 * Compute alignment similarity between a reference 3D scan and the aligned
 * phantom template on the same voxel grid:
 * - foregroundDice & overlapVoxels: exact full-voxel geometric overlap between
 *   object silhouettes (> 10% of P99), contrast-invariant across MRI weightings and PET;
 * - pearsonR: linear intensity correlation over the union foreground (coprime-stepped);
 * - nmi: normalized mutual information (H(R) + H(T)) / H(R, T) over the union
 *   foreground (32 histogram bins, range [1, 2], contrast-invariant, coprime-stepped).
 * Flags `lowFit` when geometric overlap is poor or both NMI and |r| are low.
 */
export function computeTemplateSimilarity(referenceData, templateData, options = {}) {
  const {
    minForegroundDice = TEMPLATE_FIT_THRESHOLDS.minForegroundDice,
    minNmi = TEMPLATE_FIT_THRESHOLDS.minNmi,
    minAbsR = TEMPLATE_FIT_THRESHOLDS.minAbsR,
    bins = 32,
    width = null,
  } = options;
  const n = Math.min(referenceData?.length ?? 0, templateData?.length ?? 0);
  if (n === 0) {
    return {
      foregroundDice: 0,
      pearsonR: 0,
      nmi: 1,
      overlapVoxels: 0,
      lowFit: true,
      thresholds: { minForegroundDice, minNmi, minAbsR },
    };
  }
  const sampleStep = chooseCoprimeStep(n, 200000, width);
  const refP99 = positivePercentile(referenceData, sampleStep, 99);
  const tplP99 = positivePercentile(templateData, sampleStep, 99);
  const refThr = 0.1 * refP99;
  const tplThr = 0.1 * tplP99;

  // Exact full-voxel foreground silhouette Dice and overlap count so no column
  // aliasing can ever mask a displaced phantom or corrupt overlapVoxels.
  let refFgCount = 0;
  let tplFgCount = 0;
  let bothFgCount = 0;
  const hasRef = refP99 > 0;
  const hasTpl = tplP99 > 0;
  for (let i = 0; i < n; i += 1) {
    const r = referenceData[i];
    const t = templateData[i];
    if (!Number.isFinite(r) || !Number.isFinite(t)) continue;
    const rFg = hasRef && r > refThr;
    const tFg = hasTpl && t > tplThr;
    if (rFg) refFgCount += 1;
    if (tFg) tplFgCount += 1;
    if (rFg && tFg) bothFgCount += 1;
  }

  let unionCount = 0;
  let sumR = 0;
  let sumT = 0;
  const histR = new Uint32Array(bins);
  const histT = new Uint32Array(bins);
  const joint = new Uint32Array(bins * bins);
  const rScale = refP99 > 0 ? (bins - 1) / refP99 : 0;
  const tScale = tplP99 > 0 ? (bins - 1) / tplP99 : 0;

  for (let i = 0; i < n; i += sampleStep) {
    const r = referenceData[i];
    const t = templateData[i];
    if (!Number.isFinite(r) || !Number.isFinite(t)) continue;
    const rFg = hasRef && r > refThr;
    const tFg = hasTpl && t > tplThr;
    if (rFg || tFg) {
      unionCount += 1;
      sumR += r;
      sumT += t;
      const br = Math.max(0, Math.min(bins - 1, Math.floor(Math.max(0, r) * rScale)));
      const bt = Math.max(0, Math.min(bins - 1, Math.floor(Math.max(0, t) * tScale)));
      histR[br] += 1;
      histT[bt] += 1;
      joint[br * bins + bt] += 1;
    }
  }

  const foregroundDice = refFgCount + tplFgCount > 0 ? (2 * bothFgCount) / (refFgCount + tplFgCount) : 0;
  let pearsonR = 0;
  let nmi = 1;
  if (unionCount > 1) {
    const meanR = sumR / unionCount;
    const meanT = sumT / unionCount;
    let cov = 0;
    let varR = 0;
    let varT = 0;
    for (let i = 0; i < n; i += sampleStep) {
      const r = referenceData[i];
      const t = templateData[i];
      if (!Number.isFinite(r) || !Number.isFinite(t)) continue;
      const rFg = hasRef && r > refThr;
      const tFg = hasTpl && t > tplThr;
      if (rFg || tFg) {
        const dr = r - meanR;
        const dt = t - meanT;
        cov += dr * dt;
        varR += dr * dr;
        varT += dt * dt;
      }
    }
    if (varR > 0 && varT > 0) {
      pearsonR = Math.max(-1, Math.min(1, cov / Math.sqrt(varR * varT)));
    }
    let hR = 0;
    let hT = 0;
    let hRT = 0;
    for (let b = 0; b < bins; b += 1) {
      if (histR[b] > 0) {
        const p = histR[b] / unionCount;
        hR -= p * Math.log(p);
      }
      if (histT[b] > 0) {
        const p = histT[b] / unionCount;
        hT -= p * Math.log(p);
      }
    }
    for (let idx = 0; idx < joint.length; idx += 1) {
      if (joint[idx] > 0) {
        const p = joint[idx] / unionCount;
        hRT -= p * Math.log(p);
      }
    }
    if (hRT > 0) {
      nmi = (hR + hT) / hRT;
    }
  }

  const lowFit = (foregroundDice < minForegroundDice && pearsonR < minAbsR)
    || (nmi < minNmi && Math.abs(pearsonR) < minAbsR);
  return {
    foregroundDice,
    pearsonR,
    nmi,
    overlapVoxels: bothFgCount,
    lowFit,
    thresholds: { minForegroundDice, minNmi, minAbsR },
  };
}

export const MEASURE_MODES = ['mean', 'median', 'max'];
export const ERROR_BAR_MODES = ['sd', 'se', '2se', 'mad', 'iqr', 'minmax', 'none'];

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
 * Compute y-value and error-bar bounds [yMin, yMax] for a per-vial row,
 * matching upstream PhantomKit's _compute_pk_err_bounds and pet_html.py.
 */
export function computeErrorBounds(row, measure = 'mean', errMode = 'sd', scale = 1) {
  const s = Number.isFinite(scale) ? scale : 1;
  const centerRaw =
    measure === 'median'
      ? Number.isFinite(row.median)
        ? row.median
        : row.mean
      : measure === 'max'
        ? Number.isFinite(row.max)
          ? row.max
          : row.mean
        : row.mean;
  const y = Number.isFinite(centerRaw) ? centerRaw * s : NaN;
  if (!Number.isFinite(y) || errMode === 'none' || measure === 'max') {
    return { y, yMin: null, yMax: null };
  }

  const std = Number.isFinite(row.std) ? Math.abs(row.std * s) : null;
  const count = Number.isFinite(row.count) && row.count > 0 ? row.count : null;
  const se = std !== null && count !== null ? std / Math.sqrt(count) : null;

  if (errMode === 'sd') {
    return std !== null ? { y, yMin: y - std, yMax: y + std } : { y, yMin: null, yMax: null };
  }
  if (errMode === 'se') {
    return se !== null ? { y, yMin: y - se, yMax: y + se } : { y, yMin: null, yMax: null };
  }
  if (errMode === '2se') {
    return se !== null ? { y, yMin: y - 2 * se, yMax: y + 2 * se } : { y, yMin: null, yMax: null };
  }
  if (errMode === 'mad') {
    const madRaw = measure === 'median' ? row.median_mad : row.mean_mad;
    const mad = Number.isFinite(madRaw) ? Math.abs(madRaw * s) : std;
    return mad !== null ? { y, yMin: y - mad, yMax: y + mad } : { y, yMin: null, yMax: null };
  }
  if (errMode === 'iqr') {
    const lo = Number.isFinite(row.p25) ? row.p25 * s : null;
    const hi = Number.isFinite(row.p75) ? row.p75 * s : null;
    return lo !== null && hi !== null ? { y, yMin: lo, yMax: hi } : { y, yMin: null, yMax: null };
  }
  if (errMode === 'minmax') {
    const lo = Number.isFinite(row.min) ? row.min * s : null;
    const hi = Number.isFinite(row.max) ? row.max * s : null;
    return lo !== null && hi !== null ? { y, yMin: lo, yMax: hi } : { y, yMin: null, yMax: null };
  }
  return { y, yMin: null, yMax: null };
}

/**
 * Extract per-vial ROI statistics from a 3D or 4D decoded NIfTI volume using
 * a matching-grid integer label volume (0 = background, 1..N = vialNames[0..N-1]).
 */
export function extractVialStats(volume, labelData, vialNames, options = {}) {
  const { volumeIndex = 0, rayleighCorrection = false } = options;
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
  const factor = rayleighCorrection ? RAYLEIGH_CORRECTION_FACTOR : 1.0;
  for (const row of rows) {
    const isNoise = row.vial.toLowerCase() === 'noise';
    row.snr = !isNoise && noiseStd && Number.isFinite(row.mean) ? (row.mean / noiseStd) * factor : null;
  }

  return rows;
}

/**
 * Compute per-contrast/volume SNR and full upper-triangle pairwise CNR matching
 * upstream phantom_processor.py:_compute_snr_cnr.
 * When a Noise vial is present: SNR = factor * mean / std(Noise), CNR = |mean_i - mean_j| / std(Noise).
 */
export function computeSnrCnr(seriesStatsList, options = {}) {
  const { rayleighCorrection = false } = options;
  if (!Array.isArray(seriesStatsList) || seriesStatsList.length === 0) {
    return null;
  }

  const firstRows = seriesStatsList[0]?.rows || [];
  const hasNoise = firstRows.some((r) => r.vial.toLowerCase() === 'noise');
  if (!hasNoise) {
    return null;
  }

  const vials = firstRows.filter((r) => r.vial.toLowerCase() !== 'noise').map((r) => r.vial);
  const contrasts = seriesStatsList.map((entry) =>
    entry.totalVolumes > 1 ? `${entry.name} [vol ${entry.volumeIndex}]` : entry.name,
  );
  const seriesKeys = seriesStatsList.map((entry, idx) =>
    entry.id != null ? `${entry.id}:${entry.volumeIndex ?? 0}` : `${entry.name}:${entry.volumeIndex ?? idx}`,
  );
  const factor = rayleighCorrection ? RAYLEIGH_CORRECTION_FACTOR : 1.0;

  const snr = seriesStatsList.map((entry) => {
    const byVial = new Map(entry.rows.map((r) => [r.vial.toUpperCase(), r]));
    const noiseRow = byVial.get('NOISE');
    const noiseStd = noiseRow && Number.isFinite(noiseRow.std) && noiseRow.std > 0 ? noiseRow.std : null;
    return vials.map((vial) => {
      const row = byVial.get(vial.toUpperCase());
      if (!noiseStd || !row || !Number.isFinite(row.mean)) {
        return null;
      }
      const val = (row.mean / noiseStd) * factor;
      return Number.isFinite(val) ? val : null;
    });
  });

  const cnr = {};
  for (let i = 0; i < vials.length; i += 1) {
    const vi = vials[i];
    cnr[vi] = {};
    for (let j = i + 1; j < vials.length; j += 1) {
      const vj = vials[j];
      cnr[vi][vj] = seriesStatsList.map((entry) => {
        const byVial = new Map(entry.rows.map((r) => [r.vial.toUpperCase(), r]));
        const noiseRow = byVial.get('NOISE');
        const noiseStd = noiseRow && Number.isFinite(noiseRow.std) && noiseRow.std > 0 ? noiseRow.std : null;
        const ri = byVial.get(vi.toUpperCase());
        const rj = byVial.get(vj.toUpperCase());
        if (!noiseStd || !ri || !rj || !Number.isFinite(ri.mean) || !Number.isFinite(rj.mean)) {
          return null;
        }
        const val = Math.abs(ri.mean - rj.mean) / noiseStd;
        return Number.isFinite(val) ? val : null;
      });
    }
  }

  return {
    vials,
    contrasts,
    seriesKeys,
    rayleighCorrection: Boolean(rayleighCorrection),
    rayleighFactor: factor,
    snr,
    cnr,
  };
}
