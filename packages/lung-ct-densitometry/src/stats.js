/**
 * Exact statistical, QIBA/CIP densitometry, Schneider mass, Gattinoni aeration,
 * and HU histogram primitives for @neurodesk/lung-ct-densitometry.
 */

// Exact integer HU frequency table bounds (80 KB Uint32Array -> zero-sort exact linear percentiles).
const HIST_INT_MIN = -4096;
const HIST_INT_MAX = 16384;
const HIST_INT_LEN = HIST_INT_MAX - HIST_INT_MIN + 1;

// Schneider et al. (2000, Phys Med Biol 45:459-478) / CIP ParenchymaPhenotypes low-HU slope & intercept.
const SCHNEIDER_LOW_M = (1.21e-3 - 0.93) / (-1000 + 98);
const SCHNEIDER_LOW_B = 1.21e-3 + 1000 * SCHNEIDER_LOW_M;

// Default 10-HU histogram covering [-1020, +200] HU (122 equal 10-HU bins) plus explicit underflow/overflow.
export const HU_HIST_MIN = -1020;
export const HU_HIST_MAX = 200;
export const HU_HIST_STEP = 10;
export const HU_HIST_BINS = (HU_HIST_MAX - HU_HIST_MIN) / HU_HIST_STEP; // 122

/**
 * Schneider et al. (2000) piecewise-linear CT number to mass density (g/cm^3),
 * matching Harvard/BWH Chest Imaging Platform parenchyma_phenotypes.py verbatim
 * (including the -1000 HU lower clamp and exact branch boundaries at -98, 18, 100 HU).
 *
 * @param {number} hu
 * @returns {number} mass density in g/cm^3
 */
export function schneiderDensityGPerCm3(hu) {
  if (hu < -98) {
    const clamped = hu < -1000 ? -1000 : hu;
    return SCHNEIDER_LOW_M * clamped + SCHNEIDER_LOW_B;
  }
  if (hu <= 18) {
    return 1.018 + (0.893 * hu) / 1000;
  }
  if (hu <= 100) {
    return 1.003 + (1.169 * hu) / 1000;
  }
  return 1.017 + (0.592 * hu) / 1000;
}

/**
 * Gattinoni et al. (2001) linear two-compartment gas fraction in [0, 1].
 * Air = -1000 HU -> 1.0; water/tissue >= 0 HU -> 0.0.
 *
 * @param {number} hu
 * @returns {number}
 */
export function voxelAirFraction(hu) {
  if (hu <= -1000) return 1;
  if (hu >= 0) return 0;
  return -hu / 1000;
}

/**
 * Exact linear-interpolated percentile (matching numpy.percentile(..., method="linear"))
 * from a sorted Float64Array of length n >= 1.
 *
 * @param {Float64Array} sorted
 * @param {number} p Percentile in [0, 100]
 * @returns {number}
 */
export function percentileFromSorted(sorted, p) {
  const n = sorted.length;
  if (n === 0) return Number.NaN;
  if (n === 1) return sorted[0];
  const pos = (p / 100) * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  const frac = pos - lo;
  return sorted[lo] + frac * (sorted[hi] - sorted[lo]);
}

/**
 * Exact linear-interpolated percentile from an integer frequency table covering
 * [HIST_INT_MIN, HIST_INT_MAX] with total count n >= 1.
 * Mathematically identical to numpy.percentile(..., method="linear") with O(1) memory.
 *
 * @param {Uint32Array} counts
 * @param {number} n
 * @param {number[]} percentiles
 * @returns {number[]}
 */
export function percentilesFromIntHist(counts, n, percentiles) {
  if (n === 0) return percentiles.map(() => Number.NaN);
  const targets = percentiles.map((p) => {
    const pos = n === 1 ? 0 : (p / 100) * (n - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return { lo, hi, frac: pos - lo, loVal: 0, hiVal: 0, loSet: false, hiSet: false };
  });

  let remaining = targets.length * 2;
  let cum = 0;
  for (let b = 0; b < HIST_INT_LEN && remaining > 0; b++) {
    const c = counts[b];
    if (c === 0) continue;
    const prevCum = cum;
    cum += c;
    const val = b + HIST_INT_MIN;
    for (let t = 0; t < targets.length; t++) {
      const tg = targets[t];
      if (!tg.loSet && tg.lo >= prevCum && tg.lo < cum) {
        tg.loVal = val;
        tg.loSet = true;
        remaining--;
      }
      if (!tg.hiSet && tg.hi >= prevCum && tg.hi < cum) {
        tg.hiVal = val;
        tg.hiSet = true;
        remaining--;
      }
    }
  }

  return targets.map((tg) => (tg.lo === tg.hi ? tg.loVal : tg.loVal + tg.frac * (tg.hiVal - tg.loVal)));
}

/**
 * Compute SciPy-compatible unbiased skewness (skew(x, bias=False)) and unbiased
 * excess Fisher kurtosis (kurtosis(x, bias=False, fisher=True)) from centered sums.
 *
 * Matches scipy.stats v1.18.1 exact rules, including:
 * - near-zero variance guard: m2 <= (1e-14 * |mean|)^2 -> NaN
 * - n = 2 -> skew = 0, kurtosis = -2
 * - n = 3 -> unbiased skew, kurtosis = -1.5 (SciPy falls back to biased kurtosis for n <= 3)
 *
 * @param {number} n
 * @param {number} mean
 * @param {number} s2 sum((x - mean)^2)
 * @param {number} s3 sum((x - mean)^3)
 * @param {number} s4 sum((x - mean)^4)
 * @returns {{ skewness: number, kurtosis: number }}
 */
export function computeSciPySkewKurtosis(n, mean, s2, s3, s4) {
  if (n < 2) return { skewness: Number.NaN, kurtosis: Number.NaN };
  const m2 = s2 / n;
  const m3 = s3 / n;
  const m4 = s4 / n;
  // SciPy 1.18.1 _moment_is_precision_loss / _chk_asarray zero-variance guard: m2 <= (finfo.eps * |mean|)^2
  const scaleTol = Number.EPSILON * Math.abs(mean);
  if (!(m2 > 0) || m2 <= scaleTol * scaleTol) {
    return { skewness: Number.NaN, kurtosis: Number.NaN };
  }

  const g1Biased = m3 / (m2 * Math.sqrt(m2));
  const skewness = n > 2 ? (Math.sqrt(n * (n - 1)) / (n - 2)) * g1Biased : g1Biased;

  const g2Biased = m4 / (m2 * m2) - 3;
  const kurtosis =
    n > 3
      ? ((n - 1) / ((n - 2) * (n - 3))) * ((n + 1) * g2Biased + 6)
      : g2Biased;

  return { skewness, kurtosis };
}

/**
 * Compute all QIBA/CIP lung densitometry phenotypes, Schneider lung mass,
 * Gattinoni two-compartment air/tissue volumes, 4-compartment aeration metrics,
 * and optional 10-HU histogram for a single ROI specified by an index list.
 *
 * Uses the zero-sort integer-HU frequency table fast path when all finite values
 * are exact integers in [-4096, +16384], and falls back to exact Float64 sorting
 * otherwise.
 *
 * @param {ArrayLike<number>} huData Full 3D CT volume in HU
 * @param {Int32Array | number[]} indices Voxel indices belonging to this ROI
 * @param {number} voxelVolumeMm3 Exact physical voxel volume |det(A_3x3)| in mm^3
 * @param {{ hyperHu: number, normUpperHu: number, nonAeratedHu: number }} thresholds
 * @param {{ includeHistogram?: boolean }} [opts]
 */
export function computeRegionDensitometry(huData, indices, voxelVolumeMm3, thresholds, opts = {}) {
  const includeHistogram = Boolean(opts.includeHistogram);
  const { hyperHu, normUpperHu, nonAeratedHu } = thresholds;
  const nTotal = indices.length;

  let n = 0;
  let nonFinite = 0;
  let sum = 0;
  let minHu = Infinity;
  let maxHu = -Infinity;
  let allIntInRange = true;

  // First pass: mean, min, max, exact integer-range detection, thresholds, mass, air fraction, histogram
  let laa950 = 0;
  let laa925 = 0;
  let laa910 = 0;
  let laa905 = 0;
  let laa900 = 0;
  let laa875 = 0;
  let laa856 = 0;
  let haa700 = 0;
  let haa600 = 0;
  let haa500 = 0;
  let haa250 = 0;

  let hyperCount = 0;
  let normCount = 0;
  let poorCount = 0;
  let nonAerCount = 0;
  let belowNeg1000 = 0;
  let abovePos100 = 0;

  let airFracSum = 0;
  let massDensitySum = 0;

  const intHist = new Uint32Array(HIST_INT_LEN);
  const histCounts = includeHistogram ? new Uint32Array(HU_HIST_BINS) : null;
  let histUnderflow = 0;
  let histOverflow = 0;

  for (let i = 0; i < nTotal; i++) {
    const h = huData[indices[i]];
    if (!Number.isFinite(h)) {
      nonFinite++;
      continue;
    }
    n++;
    sum += h;
    if (h < minHu) minHu = h;
    if (h > maxHu) maxHu = h;

    if (allIntInRange) {
      if (Number.isInteger(h) && h >= HIST_INT_MIN && h <= HIST_INT_MAX) {
        intHist[h - HIST_INT_MIN]++;
      } else {
        allIntInRange = false;
      }
    }

    // Exact CIP strict inequalities (< for LAA, > for HAA)
    if (h < -950) laa950++;
    if (h < -925) laa925++;
    if (h < -910) laa910++;
    if (h < -905) laa905++;
    if (h < -900) laa900++;
    if (h < -875) laa875++;
    if (h < -856) laa856++;

    if (h > -700) haa700++;
    if (h > -600) haa600++;
    if (h > -500) haa500++;
    if (h > -250) haa250++;

    // 4-compartment mutually exclusive aeration partition
    if (h < hyperHu) hyperCount++;
    else if (h < normUpperHu) normCount++;
    else if (h < nonAeratedHu) poorCount++;
    else nonAerCount++;

    if (h < -1000) belowNeg1000++;
    if (h > 100) abovePos100++;

    airFracSum += voxelAirFraction(h);
    massDensitySum += schneiderDensityGPerCm3(h);

    if (histCounts) {
      if (h < HU_HIST_MIN) {
        histUnderflow++;
      } else if (h > HU_HIST_MAX) {
        histOverflow++;
      } else {
        const bin = Math.min(HU_HIST_BINS - 1, Math.max(0, Math.floor((h - HU_HIST_MIN) / HU_HIST_STEP)));
        histCounts[bin]++;
      }
    }
  }

  if (n === 0) {
    return {
      voxelCount: 0,
      nonFiniteVoxels: nonFinite,
      volumeMl: 0,
      volumeL: 0,
      massG: 0,
      airVolumeMl: 0,
      tissueVolumeMl: 0,
      gasFractionPct: Number.NaN,
      meanHu: Number.NaN,
      sdHu: Number.NaN,
      skewness: Number.NaN,
      kurtosis: Number.NaN,
      minHu: Number.NaN,
      maxHu: Number.NaN,
      perc10Hu: Number.NaN,
      perc15Hu: Number.NaN,
      pd15UnadjGL: Number.NaN,
      p25Hu: Number.NaN,
      medianHu: Number.NaN,
      p75Hu: Number.NaN,
      p85Hu: Number.NaN,
      iqrHu: Number.NaN,
      laa950Pct: Number.NaN,
      laa925Pct: Number.NaN,
      laa910Pct: Number.NaN,
      laa905Pct: Number.NaN,
      laa900Pct: Number.NaN,
      laa875Pct: Number.NaN,
      laa856Pct: Number.NaN,
      haa700Pct: Number.NaN,
      haa600Pct: Number.NaN,
      haa500Pct: Number.NaN,
      haa250Pct: Number.NaN,
      hyperinflatedPct: Number.NaN,
      normallyAeratedPct: Number.NaN,
      poorlyAeratedPct: Number.NaN,
      nonAeratedPct: Number.NaN,
      hyperinflatedMl: 0,
      normallyAeratedMl: 0,
      poorlyAeratedMl: 0,
      nonAeratedMl: 0,
      belowNeg1000Count: 0,
      abovePos100Count: 0,
      histogram: null,
    };
  }

  const meanHu = sum / n;

  // Second pass: centered moments in Float64 (and collect Float64Array only if non-integer fallback needed)
  let s2 = 0;
  let s3 = 0;
  let s4 = 0;
  const sortedBuf = allIntInRange ? null : new Float64Array(n);
  let k = 0;

  for (let i = 0; i < nTotal; i++) {
    const h = huData[indices[i]];
    if (!Number.isFinite(h)) continue;
    const d = h - meanHu;
    const d2 = d * d;
    s2 += d2;
    s3 += d2 * d;
    s4 += d2 * d2;
    if (sortedBuf) sortedBuf[k++] = h;
  }

  const sdHu = Math.sqrt(s2 / n); // Population SD (ddof=0) matching CIP np.std
  const { skewness, kurtosis } = computeSciPySkewKurtosis(n, meanHu, s2, s3, s4);

  const pctTargets = [10, 15, 25, 50, 75, 85];
  let pctVals;
  if (allIntInRange) {
    pctVals = percentilesFromIntHist(intHist, n, pctTargets);
  } else {
    sortedBuf.sort();
    pctVals = pctTargets.map((p) => percentileFromSorted(sortedBuf, p));
  }

  const [perc10Hu, perc15Hu, p25Hu, medianHu, p75Hu, p85Hu] = pctVals;
  const voxMl = voxelVolumeMm3 * 1e-3;
  const volumeMl = n * voxMl;
  const volumeL = volumeMl * 1e-3;
  const massG = massDensitySum * voxMl;
  const airVolumeMl = airFracSum * voxMl;
  const tissueVolumeMl = volumeMl - airVolumeMl;
  const gasFractionPct = (100 * airVolumeMl) / volumeMl;
  const invN100 = 100 / n;

  let histogram = null;
  if (histCounts) {
    const bins = [];
    let cumCount = 0;

    // Underflow row: < -1020 HU
    cumCount += histUnderflow;
    bins.push({
      label: `< ${HU_HIST_MIN}`,
      huStart: -Infinity,
      huEnd: HU_HIST_MIN,
      huCenter: HU_HIST_MIN - HU_HIST_STEP / 2,
      voxelCount: histUnderflow,
      volumeMl: histUnderflow * voxMl,
      fractionPct: histUnderflow * invN100,
      cumulativePct: cumCount * invN100,
      isUnderflow: true,
      isOverflow: false,
    });

    for (let b = 0; b < HU_HIST_BINS; b++) {
      const c = histCounts[b];
      cumCount += c;
      const start = HU_HIST_MIN + b * HU_HIST_STEP;
      const end = start + HU_HIST_STEP;
      bins.push({
        label: `${start}..${end}`,
        huStart: start,
        huEnd: end,
        huCenter: start + HU_HIST_STEP / 2,
        voxelCount: c,
        volumeMl: c * voxMl,
        fractionPct: c * invN100,
        cumulativePct: cumCount * invN100,
        isUnderflow: false,
        isOverflow: false,
      });
    }

    // Overflow row: > +200 HU
    cumCount += histOverflow;
    bins.push({
      label: `> ${HU_HIST_MAX}`,
      huStart: HU_HIST_MAX,
      huEnd: Infinity,
      huCenter: HU_HIST_MAX + HU_HIST_STEP / 2,
      voxelCount: histOverflow,
      volumeMl: histOverflow * voxMl,
      fractionPct: histOverflow * invN100,
      cumulativePct: cumCount * invN100,
      isUnderflow: false,
      isOverflow: true,
    });

    histogram = {
      huMin: HU_HIST_MIN,
      huMax: HU_HIST_MAX,
      huStep: HU_HIST_STEP,
      underflowCount: histUnderflow,
      overflowCount: histOverflow,
      totalCount: n,
      bins,
    };
  }

  return {
    voxelCount: n,
    nonFiniteVoxels: nonFinite,
    volumeMl,
    volumeL,
    massG,
    airVolumeMl,
    tissueVolumeMl,
    gasFractionPct,
    meanHu,
    sdHu,
    skewness,
    kurtosis,
    minHu,
    maxHu,
    perc10Hu,
    perc15Hu,
    pd15UnadjGL: perc15Hu + 1000,
    p25Hu,
    medianHu,
    p75Hu,
    p85Hu,
    iqrHu: p75Hu - p25Hu,
    laa950Pct: laa950 * invN100,
    laa925Pct: laa925 * invN100,
    laa910Pct: laa910 * invN100,
    laa905Pct: laa905 * invN100,
    laa900Pct: laa900 * invN100,
    laa875Pct: laa875 * invN100,
    laa856Pct: laa856 * invN100,
    haa700Pct: haa700 * invN100,
    haa600Pct: haa600 * invN100,
    haa500Pct: haa500 * invN100,
    haa250Pct: haa250 * invN100,
    hyperinflatedPct: hyperCount * invN100,
    normallyAeratedPct: normCount * invN100,
    poorlyAeratedPct: poorCount * invN100,
    nonAeratedPct: nonAerCount * invN100,
    hyperinflatedMl: hyperCount * voxMl,
    normallyAeratedMl: normCount * voxMl,
    poorlyAeratedMl: poorCount * voxMl,
    nonAeratedMl: nonAerCount * voxMl,
    belowNeg1000Count: belowNeg1000,
    abovePos100Count: abovePos100,
    histogram,
  };
}
