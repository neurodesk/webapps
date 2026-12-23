// High-level pure-JS array engine for @neurodesk/dixon-fat.
import { PHASE_SIGN_MODES, PHASE_UNIT_MODES, resolvePhaseScaling } from './phase.js';
import {
  COMPLEX_ESTIMATORS,
  FAT_DOMINANCE_MODES,
  MAX_MASK_VOXELS,
  MODES,
  buildOffResonanceGrid,
  buildR2StarGrid,
  canonicalizePeriodicPsi,
  detectPhaseSign,
  evalSharedPhaseFromDesign,
  resolveOffResonanceBound,
  solveComplexMultiEcho,
  solveDixonPair,
  solveMagnitudeMultiEcho,
} from './solver.js';
import {
  FAT_SPECTRA,
  FAT_SPECTRUM_IDS,
  GYROMAGNETIC_RATIO_MHZ_PER_T,
  MIN_MULTI_ECHO_COUNT,
  computeFatDephasing,
  parseEchoTimesMs,
  validateImagingFrequencyMHz,
} from './spectrum.js';

export const MAX_LABELS = 512;

export {
  COMPLEX_ESTIMATORS,
  FAT_DOMINANCE_MODES,
  FAT_SPECTRA,
  FAT_SPECTRUM_IDS,
  GYROMAGNETIC_RATIO_MHZ_PER_T,
  MAX_MASK_VOXELS,
  MIN_MULTI_ECHO_COUNT,
  MODES,
  PHASE_SIGN_MODES,
  PHASE_UNIT_MODES,
  buildOffResonanceGrid,
  buildR2StarGrid,
  canonicalizePeriodicPsi,
  computeFatDephasing,
  detectPhaseSign,
  evalSharedPhaseFromDesign,
  parseEchoTimesMs,
  resolveOffResonanceBound,
  resolvePhaseScaling,
  solveComplexMultiEcho,
  solveDixonPair,
  solveMagnitudeMultiEcho,
  summarizePeriodicDistribution,
  validateImagingFrequencyMHz,
};

function summarizeDistribution(values) {
  const n = values.length;
  if (!n) return { count: 0, median: null, q25: null, q75: null, iqr: null, mean: null, sd: null };
  const sorted = Float64Array.from(values);
  sorted.sort();
  const q = (p) => {
    const pos = p * (n - 1);
    const lo = Math.floor(pos);
    const hi = Math.min(n - 1, lo + 1);
    const frac = pos - lo;
    return sorted[lo] * (1 - frac) + sorted[hi] * frac;
  };
  const q25 = q(0.25);
  const median = q(0.5);
  const q75 = q(0.75);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += sorted[i];
  const mean = sum / n;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const d = sorted[i] - mean;
    sq += d * d;
  }
  return {
    count: n,
    median,
    q25,
    q75,
    iqr: q75 - q25,
    mean,
    sd: n > 1 ? Math.sqrt(sq / (n - 1)) : 0,
  };
}

/**
 * Circular-wrapped summary statistics modulo `period` for periodic off-resonance maps.
 * Centers wrapped signed offsets around the circular mean `mu_c` so values straddling
 * the ±period/2 Nyquist seam (e.g. [-250, +250] Hz modulo 500 Hz) summarize accurately
 * with median ±250 Hz and IQR/SD = 0 Hz instead of spurious linear midpoints.
 */
function summarizePeriodicDistribution(values, period) {
  const n = values.length;
  if (!n) return { count: 0, median: null, q25: null, q75: null, iqr: null, mean: null, sd: null };
  if (!(period > 0)) return summarizeDistribution(values);

  const twoPiOverP = (2 * Math.PI) / period;
  let sumCos = 0;
  let sumSin = 0;
  for (let i = 0; i < n; i++) {
    const theta = twoPiOverP * values[i];
    sumCos += Math.cos(theta);
    sumSin += Math.sin(theta);
  }
  const cMean = sumCos / n;
  const sMean = sumSin / n;
  const resultant = Math.hypot(cMean, sMean);
  const muC =
    resultant >= 1e-12
      ? canonicalizePeriodicPsi((Math.atan2(sMean, cMean) * period) / (2 * Math.PI), period)
      : 0;

  const deltas = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    deltas[i] = canonicalizePeriodicPsi(values[i] - muC, period);
  }
  const deltaSummary = summarizeDistribution(deltas);
  return {
    count: n,
    median: canonicalizePeriodicPsi(muC + deltaSummary.median, period),
    q25: canonicalizePeriodicPsi(muC + deltaSummary.q25, period),
    q75: canonicalizePeriodicPsi(muC + deltaSummary.q75, period),
    iqr: deltaSummary.iqr,
    mean: muC,
    sd: deltaSummary.sd,
  };
}

/**
 * Verify two 3D grids share identical dimensions and 8-corner world coordinates within `tolMm`.
 */
export function checkGridAlignment(gridA, gridB, name = 'secondary volume', tolMm = 0.5) {
  for (let d = 0; d < 3; d++) {
    if (gridA.dims[d] !== gridB.dims[d]) {
      throw new Error(
        `${name} dimensions (${gridB.dims.slice(0, 3).join('×')}) do not match primary volume (${gridA.dims.slice(0, 3).join('×')}).`,
      );
    }
  }
  const affA = gridA.affine;
  const affB = gridB.affine;
  if (!affA || !affB) return { maxCornerMm: 0 };

  const [nx, ny, nz] = gridA.dims;
  const xs = [0, Math.max(0, nx - 1)];
  const ys = [0, Math.max(0, ny - 1)];
  const zs = [0, Math.max(0, nz - 1)];
  let maxCornerMm = 0;
  for (const x of xs) {
    for (const y of ys) {
      for (const z of zs) {
        const ax = affA[0][0] * x + affA[0][1] * y + affA[0][2] * z + affA[0][3];
        const ay = affA[1][0] * x + affA[1][1] * y + affA[1][2] * z + affA[1][3];
        const az = affA[2][0] * x + affA[2][1] * y + affA[2][2] * z + affA[2][3];
        const bx = affB[0][0] * x + affB[0][1] * y + affB[0][2] * z + affB[0][3];
        const by = affB[1][0] * x + affB[1][1] * y + affB[1][2] * z + affB[1][3];
        const bz = affB[2][0] * x + affB[2][1] * y + affB[2][2] * z + affB[2][3];
        const dist = Math.hypot(ax - bx, ay - by, az - bz);
        if (dist > maxCornerMm) maxCornerMm = dist;
      }
    }
  }
  if (!Number.isFinite(maxCornerMm) || maxCornerMm > tolMm) {
    throw new Error(
      `${name} is not spatially aligned with primary volume (max 8-corner displacement = ${maxCornerMm.toFixed(2)} mm > ${tolMm} mm).`,
    );
  }
  return { maxCornerMm };
}

/**
 * Compute root-sum-of-squares (RSS) across echoes and build the auto tissue mask
 * (`rss > (maskThresholdPct / 100) * p99(positive RSS)`), unioned with any supplied ROI mask.
 */
function buildMultiEchoTissueMask(magData, N, E, maskThresholdPct, labels) {
  const rss = new Float64Array(N);
  const posRss = [];
  for (let i = 0; i < N; i++) {
    // Overflow-safe RSS using per-voxel max scaling
    let sMax = 0;
    let nonFinite = false;
    for (let e = 0; e < E; e++) {
      const m = magData[e * N + i];
      if (!Number.isFinite(m)) {
        nonFinite = true;
        break;
      }
      const am = Math.abs(m);
      if (am > sMax) sMax = am;
    }
    if (nonFinite) {
      throw new Error(`Magnitude volume contains non-finite (NaN/Inf) intensity at voxel ${i}.`);
    }
    if (sMax > 0) {
      const inv = 1 / sMax;
      let sumSq = 0;
      for (let e = 0; e < E; e++) {
        const s = magData[e * N + i] * inv;
        sumSq += s * s;
      }
      const r = sMax * Math.sqrt(sumSq);
      rss[i] = r;
      posRss.push(r);
    }
  }
  if (!posRss.length) {
    throw new Error('Magnitude volume contains no positive signal.');
  }
  posRss.sort((a, b) => a - b);
  const p99 = posRss[Math.min(posRss.length - 1, Math.floor(posRss.length * 0.99))];
  const threshold = (maskThresholdPct / 100) * p99;
  const tissueMask = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    if (rss[i] > threshold || (labels && labels[i] !== 0 && rss[i] > 0)) {
      tissueMask[i] = 1;
    }
  }
  return { rss, p99, threshold, tissueMask };
}

function buildDixonPairTissueMask(waterData, fatData, N, maskThresholdPct, labels) {
  const magPos = [];
  for (let i = 0; i < N; i++) {
    const w = waterData[i];
    const f = fatData[i];
    if (Number.isFinite(w) && Number.isFinite(f)) {
      const mag = Math.abs(w) + Math.abs(f);
      if (mag > 0) magPos.push(mag);
    }
  }
  if (!magPos.length) {
    throw new Error('Water + Fat signal contains no positive voxels.');
  }
  magPos.sort((a, b) => a - b);
  const p99 = magPos[Math.min(magPos.length - 1, Math.floor(magPos.length * 0.99))];
  const threshold = (maskThresholdPct / 100) * p99;
  const tissueMask = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    const mag = Math.abs(waterData[i]) + Math.abs(fatData[i]);
    if ((Number.isFinite(mag) && mag > threshold) || (labels && labels[i] !== 0)) {
      tissueMask[i] = 1;
    }
  }
  return { p99, threshold, tissueMask };
}

/**
 * Compute histogram of valid fat fraction values across 20 bins from 0% to 100% (with out-of-range clamped to end bins).
 */
function buildFatFractionHistogram(fatFractionMap, validMask, N, includeSignedTails = false) {
  const bins = 20;
  const counts = new Float64Array(bins);
  const centers = new Float64Array(bins);
  const labels = [];
  for (let b = 0; b < bins; b++) {
    centers[b] = b * 5 + 2.5;
    if (includeSignedTails && b === 0) labels.push('≤5%');
    else if (includeSignedTails && b === bins - 1) labels.push('≥95%');
    else labels.push(`${b * 5}–${(b + 1) * 5}%`);
  }
  let total = 0;
  for (let i = 0; i < N; i++) {
    if (!validMask[i]) continue;
    const v = fatFractionMap[i];
    let idx = Math.floor(v / 5);
    if (idx < 0) idx = 0;
    if (idx >= bins) idx = bins - 1;
    counts[idx]++;
    total++;
  }
  const pct = Array.from(counts, (c) => (total > 0 ? (100 * c) / total : 0));
  return { centers: Array.from(centers), labels, pct, counts: Array.from(counts) };
}

/**
 * Compute median normalized echo magnitude curves for water-dominant (FF < 30%) and fat-dominant (FF > 70%)
 * valid voxels, plus the corresponding model prediction curves for visual quality inspection.
 */
function buildEchoCurveSummary({ magData, fatFractionMap, r2StarMap, validMask, N, teMs, teSec, cRe, cIm }) {
  const E = teSec.length;
  const waterSamples = Array.from({ length: E }, () => []);
  const fatSamples = Array.from({ length: E }, () => []);
  const waterFf = [];
  const waterR2 = [];
  const fatFf = [];
  const fatR2 = [];

  const stride = Math.max(1, Math.floor(N / 20000));
  for (let i = 0; i < N; i += stride) {
    if (!validMask[i]) continue;
    const ff = fatFractionMap[i];
    const r2 = r2StarMap[i];
    let maxM = 0;
    for (let e = 0; e < E; e++) {
      const m = magData[e * N + i];
      if (m > maxM) maxM = m;
    }
    if (maxM <= 0) continue;
    if (ff < 30) {
      waterFf.push(ff);
      waterR2.push(r2);
      for (let e = 0; e < E; e++) waterSamples[e].push(magData[e * N + i] / maxM);
    } else if (ff > 70) {
      fatFf.push(ff);
      fatR2.push(r2);
      for (let e = 0; e < E; e++) fatSamples[e].push(magData[e * N + i] / maxM);
    }
  }

  function medArr(arr) {
    if (!arr.length) return null;
    arr.sort((a, b) => a - b);
    return arr[arr.length >> 1];
  }

  function buildCurve(samples, ffs, r2s) {
    if (!ffs.length) return null;
    const obs = samples.map((arr) => medArr(arr));
    const medFf = Math.max(0, Math.min(100, medArr(ffs))) / 100;
    const medR2 = medArr(r2s);
    const predRaw = [];
    for (let e = 0; e < E; e++) {
      const dec = Math.exp(-medR2 * teSec[e]);
      predRaw.push(dec * Math.hypot(1 - medFf + medFf * cRe[e], medFf * cIm[e]));
    }
    // Scale predicted curve by LS to match observed normalized curve
    let dot = 0;
    let pp = 0;
    for (let e = 0; e < E; e++) {
      dot += obs[e] * predRaw[e];
      pp += predRaw[e] * predRaw[e];
    }
    const scale = pp > 1e-30 ? dot / pp : 1;
    const pred = predRaw.map((v) => v * scale);
    return { count: ffs.length, medianFf: medFf * 100, medianR2Star: medR2, observed: obs, predicted: pred };
  }

  return {
    teMs: Array.from(teMs),
    waterDominant: buildCurve(waterSamples, waterFf, waterR2),
    fatDominant: buildCurve(fatSamples, fatFf, fatR2),
  };
}

/**
 * Run Dixon / multi-echo GRE fat fraction and R2* quantification.
 */
export function analyzeDixonFat({
  mode = 'multi-echo-complex',
  primaryData,
  secondaryData = null,
  dims,
  expectedFrames = null,
  voxelVolumeMm3 = 1,
  labels = null,
  echoTimesMs = '',
  imagingFrequencyMHz = 123.251,
  fatSpectrum = 'ismrm-6peak',
  phaseSign = 'auto',
  phaseUnits = 'auto',
  complexEstimator = 'signed-unbiased',
  fatDominance = 'water-dominant',
  maxOffResonanceHz = 300,
  maxR2Star = 300,
  spatialSmoothness = 0.005,
  maskThresholdPct = 5,
  minExplainedEnergy = 0.9,
  minSnr = 5.0,
}) {
  if (!MODES.includes(mode)) {
    throw new Error(`Unsupported mode "${mode}". Choose: ${MODES.join(', ')}.`);
  }
  if (!Array.isArray(dims) || dims.length < 3) {
    throw new Error('dims must be [nx, ny, nz].');
  }
  const [nx, ny, nz] = dims;
  const N = nx * ny * nz;
  if (!(N > 0)) {
    throw new Error(`Invalid volume dimensions (${dims.join('×')}).`);
  }
  if (!Number.isFinite(maskThresholdPct) || maskThresholdPct < 0 || maskThresholdPct >= 100) {
    throw new Error(`maskThresholdPct must lie in [0, 100) (got ${maskThresholdPct}).`);
  }
  if (labels && labels.length !== N) {
    throw new Error(`ROI label mask voxel count (${labels.length}) does not match volume (${N}).`);
  }

  // Validate optional ROI label set
  let labelIds = null;
  if (labels) {
    const idSet = new Set();
    for (let i = 0; i < N; i++) {
      if (labels[i] !== 0) idSet.add(labels[i]);
    }
    labelIds = [...idSet].sort((a, b) => a - b);
    if (!labelIds.length) {
      throw new Error('ROI label mask contains no non-zero voxels.');
    }
    if (labelIds.length > MAX_LABELS) {
      throw new Error(`ROI mask has ${labelIds.length} regions, exceeding the limit of ${MAX_LABELS}.`);
    }
  }

  let maps;
  let diagnostics;
  let phaseScalingInfo = null;
  let phaseSignInfo = null;
  let timingInfo = null;
  let echoCurves = null;
  let tissueMaskInfo = null;

  if (mode === 'dixon-pair') {
    if (expectedFrames !== null && expectedFrames > 1) {
      throw new Error(
        `Dixon Water/Fat Pair mode expects 3D volumes, but primary input has ${expectedFrames} frames. Switch to Multi-Echo Complex or Multi-Echo Magnitude mode for 4D volumes.`,
      );
    }
    if (!secondaryData) {
      throw new Error('Dixon Water/Fat Pair mode requires both a 3D Water image and a 3D Fat image.');
    }
    if (primaryData.length !== N) {
      throw new Error(`Primary Water volume length (${primaryData.length}) does not match 3D grid (${N}).`);
    }
    if (secondaryData.length !== N) {
      throw new Error(`Secondary Fat volume length (${secondaryData.length}) does not match 3D grid (${N}).`);
    }
    tissueMaskInfo = buildDixonPairTissueMask(primaryData, secondaryData, N, maskThresholdPct, labels);
    const res = solveDixonPair({
      waterData: primaryData,
      fatData: secondaryData,
      dims: [nx, ny, nz],
      tissueMask: tissueMaskInfo.tissueMask,
    });
    maps = res.maps;
    diagnostics = res.diagnostics;
  } else {
    timingInfo = parseEchoTimesMs(echoTimesMs, { expectedFrames });
    const E = timingInfo.count;
    if (primaryData.length !== N * E) {
      throw new Error(`4D magnitude sample count (${primaryData.length}) does not match ${N} voxels × ${E} echoes.`);
    }
    tissueMaskInfo = buildMultiEchoTissueMask(primaryData, N, E, maskThresholdPct, labels);

    if (mode === 'multi-echo-complex') {
      if (!secondaryData) {
        throw new Error(
          'Multi-Echo Complex mode requires a 4D Phase volume aligned with the 4D Magnitude volume. Switch to Multi-Echo Magnitude mode if phase is unavailable.',
        );
      }
      if (secondaryData.length !== N * E) {
        throw new Error(`4D phase sample count (${secondaryData.length}) does not match ${N} voxels × ${E} echoes.`);
      }
      if (!PHASE_SIGN_MODES.includes(String(phaseSign))) {
        throw new Error(`Unsupported phaseSign "${phaseSign}". Choose: ${PHASE_SIGN_MODES.join(', ')}.`);
      }

      phaseScalingInfo = resolvePhaseScaling(secondaryData, tissueMaskInfo.tissueMask, E, phaseUnits);
      let resolvedSign;
      if (String(phaseSign) === 'auto') {
        phaseSignInfo = detectPhaseSign({
          magData: primaryData,
          phaseData: secondaryData,
          phaseScale: phaseScalingInfo.scale,
          phaseOffset: phaseScalingInfo.offset,
          tissueMask: tissueMaskInfo.tissueMask,
          rssValues: tissueMaskInfo.rss,
          teSec: timingInfo.teSec,
          timingMeta: timingInfo,
          imagingFrequencyMHz,
          maxOffResonanceHz,
          maxR2Star,
        });
        resolvedSign = phaseSignInfo.detectedSign;
      } else {
        resolvedSign = String(phaseSign) === '-1' ? -1 : 1;
        phaseSignInfo = { detectedSign: resolvedSign, requestedSign: String(phaseSign) };
      }

      const res = solveComplexMultiEcho({
        magData: primaryData,
        phaseData: secondaryData,
        phaseScale: phaseScalingInfo.scale,
        phaseOffset: phaseScalingInfo.offset,
        dims: [nx, ny, nz],
        tissueMask: tissueMaskInfo.tissueMask,
        rssValues: tissueMaskInfo.rss,
        teSec: timingInfo.teSec,
        timingMeta: timingInfo,
        imagingFrequencyMHz,
        spectrumId: fatSpectrum,
        phaseSign: resolvedSign,
        estimator: complexEstimator,
        maxOffResonanceHz,
        maxR2Star,
        spatialSmoothness,
        minExplainedEnergy,
        minSnr,
      });
      maps = res.maps;
      diagnostics = res.diagnostics;
      echoCurves = buildEchoCurveSummary({
        magData: primaryData,
        fatFractionMap: maps.fatFractionMap,
        r2StarMap: maps.r2StarMap,
        validMask: maps.validMask,
        N,
        teMs: timingInfo.teMs,
        teSec: timingInfo.teSec,
        cRe: diagnostics.dephasing.cRe,
        cIm: diagnostics.dephasing.cIm,
      });
    } else {
      const res = solveMagnitudeMultiEcho({
        magData: primaryData,
        dims: [nx, ny, nz],
        tissueMask: tissueMaskInfo.tissueMask,
        teSec: timingInfo.teSec,
        imagingFrequencyMHz,
        spectrumId: fatSpectrum,
        fatDominance,
        maxR2Star,
        minExplainedEnergy,
        minSnr,
      });
      maps = res.maps;
      diagnostics = res.diagnostics;
      echoCurves = buildEchoCurveSummary({
        magData: primaryData,
        fatFractionMap: maps.fatFractionMap,
        r2StarMap: maps.r2StarMap,
        validMask: maps.validMask,
        N,
        teMs: timingInfo.teMs,
        teSec: timingInfo.teSec,
        cRe: diagnostics.dephasing.cRe,
        cIm: diagnostics.dephasing.cIm,
      });
    }
  }

  // Whole-mask and tissue-compartment summaries
  const allFf = [];
  const allR2 = [];
  const allB0 = [];
  const allEn = [];
  let waterDomVoxels = 0;
  let mixedVoxels = 0;
  let fatDomVoxels = 0;

  for (let i = 0; i < N; i++) {
    if (!maps.validMask[i]) continue;
    const ff = maps.fatFractionMap[i];
    allFf.push(ff);
    if (ff < 30) waterDomVoxels++;
    else if (ff > 70) fatDomVoxels++;
    else mixedVoxels++;
    if (maps.r2StarMap) allR2.push(maps.r2StarMap[i]);
    if (maps.offResonanceMap) allB0.push(maps.offResonanceMap[i]);
    if (maps.explainedEnergyMap) allEn.push(maps.explainedEnergyMap[i]);
  }

  const offResWrapPeriodHz =
    diagnostics.periodicOffResonanceWrap && diagnostics.aliasPeriodHz > 0
      ? diagnostics.aliasPeriodHz
      : 0;
  const summarizeOffResonance = (vals) =>
    offResWrapPeriodHz > 0
      ? summarizePeriodicDistribution(vals, offResWrapPeriodHz)
      : summarizeDistribution(vals);

  const voxelMl = voxelVolumeMm3 / 1000;
  const wholeSummary = {
    maskedVoxels: diagnostics.maskedVoxels,
    validVoxels: diagnostics.validVoxels,
    validFractionPct: diagnostics.maskedVoxels > 0 ? (100 * diagnostics.validVoxels) / diagnostics.maskedVoxels : 0,
    validVolumeMl: diagnostics.validVoxels * voxelMl,
    fatFraction: summarizeDistribution(allFf),
    r2Star: summarizeDistribution(allR2),
    offResonanceHz: summarizeOffResonance(allB0),
    explainedEnergy: summarizeDistribution(allEn),
    compartments: {
      waterDominantUnder30Pct: {
        voxels: waterDomVoxels,
        volumeMl: waterDomVoxels * voxelMl,
        fractionPct: diagnostics.validVoxels > 0 ? (100 * waterDomVoxels) / diagnostics.validVoxels : 0,
      },
      mixed30To70Pct: {
        voxels: mixedVoxels,
        volumeMl: mixedVoxels * voxelMl,
        fractionPct: diagnostics.validVoxels > 0 ? (100 * mixedVoxels) / diagnostics.validVoxels : 0,
      },
      fatDominantOver70Pct: {
        voxels: fatDomVoxels,
        volumeMl: fatDomVoxels * voxelMl,
        fractionPct: diagnostics.validVoxels > 0 ? (100 * fatDomVoxels) / diagnostics.validVoxels : 0,
      },
    },
  };

  // Optional per-ROI summary table
  const roiSummaries = [];
  if (labelIds) {
    const buckets = new Map(labelIds.map((id) => [id, { total: 0, valid: 0, ff: [], r2: [], b0: [], en: [] }]));
    for (let i = 0; i < N; i++) {
      const id = labels[i];
      if (id === 0) continue;
      const b = buckets.get(id);
      if (!b) continue;
      b.total++;
      if (!maps.validMask[i]) continue;
      b.valid++;
      b.ff.push(maps.fatFractionMap[i]);
      if (maps.r2StarMap) b.r2.push(maps.r2StarMap[i]);
      if (maps.offResonanceMap) b.b0.push(maps.offResonanceMap[i]);
      if (maps.explainedEnergyMap) b.en.push(maps.explainedEnergyMap[i]);
    }
    for (const id of labelIds) {
      const b = buckets.get(id);
      roiSummaries.push({
        label: id,
        totalVoxels: b.total,
        validVoxels: b.valid,
        volumeMl: b.valid * voxelMl,
        validFractionPct: b.total > 0 ? (100 * b.valid) / b.total : 0,
        fatFraction: summarizeDistribution(b.ff),
        r2Star: summarizeDistribution(b.r2),
        offResonanceHz: summarizeOffResonance(b.b0),
        explainedEnergy: summarizeDistribution(b.en),
      });
    }
  }

  const histogram = buildFatFractionHistogram(
    maps.fatFractionMap,
    maps.validMask,
    N,
    mode === 'multi-echo-complex' && complexEstimator === 'signed-unbiased',
  );

  return {
    mode,
    dims: [nx, ny, nz],
    maps,
    wholeSummary,
    roiSummaries,
    histogram,
    echoCurves,
    diagnostics,
    phaseScaling: phaseScalingInfo,
    phaseSign: phaseSignInfo,
    timing: timingInfo
      ? {
          count: timingInfo.count,
          teMs: Array.from(timingInfo.teMs),
          minDeltaMs: timingInfo.minDeltaMs,
          maxDeltaMs: timingInfo.maxDeltaMs,
          isUniform: timingInfo.isUniform,
        }
      : null,
    tissueMask: {
      threshold: tissueMaskInfo.threshold,
      p99: tissueMaskInfo.p99,
      thresholdPct: maskThresholdPct,
    },
  };
}
