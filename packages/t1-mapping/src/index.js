// Public entry point for @neurodesk/t1-mapping:
// Quantitative T1 & R1 relaxometry via Variable Flip Angle (VFA / DESPOT1),
// Inversion Recovery (Barral et al. 2010 RD-NLS), and Look-Locker / MOLLI.

import { buildAbsSignalMask, checkGridAlignment } from './mask.js';
import { B1_UNITS, VFA_ESTIMATORS, fitVfaVoxel, normalizeB1Map, parseFlipAngles } from './vfa.js';
import { IR_DATA_TYPES, fitIrVoxel, parseInversionTimes, prepareIrAcquisition } from './ir.js';

export {
  B1_UNITS,
  IR_DATA_TYPES,
  VFA_ESTIMATORS,
  buildAbsSignalMask,
  checkGridAlignment,
  fitIrVoxel,
  fitVfaVoxel,
  normalizeB1Map,
  parseFlipAngles,
  parseInversionTimes,
  prepareIrAcquisition,
};

export const T1_MODES = Object.freeze(['vfa', 'ir', 'molli']);

function medianOf(sorted) {
  if (!sorted.length) return null;
  const mid = sorted.length >> 1;
  return sorted.length & 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function quantileOf(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function summarize(values) {
  if (!values.length) return { median: null, iqr: null, p25: null, p75: null, mean: null };
  const s = Float64Array.from(values).sort();
  let sum = 0;
  for (let i = 0; i < s.length; i++) sum += s[i];
  const p25 = quantileOf(s, 0.25);
  const p75 = quantileOf(s, 0.75);
  return { median: medianOf(s), iqr: p75 - p25, p25, p75, mean: sum / s.length };
}

function buildHistogram(values, lo, hi, bins = 24) {
  if (!values.length) return null;
  const counts = new Uint32Array(bins);
  const span = Math.max(1e-6, hi - lo);
  let overflow = 0;
  for (let i = 0; i < values.length; i++) {
    if (values[i] > hi) overflow++;
    const idx = Math.max(0, Math.min(bins - 1, Math.floor(((values[i] - lo) / span) * bins)));
    counts[idx]++;
  }
  const labels = [];
  const pct = [];
  for (let b = 0; b < bins; b++) {
    const center = lo + ((b + 0.5) / bins) * span;
    if (b === bins - 1 && overflow > 0) {
      const binLo = lo + ((bins - 1) / bins) * span;
      labels.push(`${Math.round(binLo)}+`);
    } else {
      labels.push(center.toFixed(0));
    }
    pct.push(Number(((100 * counts[b]) / values.length).toFixed(2)));
  }
  return { labels, pct };
}

/**
 * Run voxelwise T1 mapping in VFA, IR, or MOLLI mode.
 */
export function analyzeT1Mapping({
  mode = 'vfa',
  data,
  dims,
  frames,
  voxelVolumeMm3 = 1,
  b1Data = null,
  b1Units = 'relative',
  labels = null,
  vfaEstimator = 'nlls',
  trMs = 15,
  flipAnglesDeg = null,
  inversionTimesMs = null,
  irDataType = 'magnitude',
  t1MinMs = 50,
  t1MaxMs = 6000,
  t1StarMinMs = 50,
  t1StarMaxMs = 6000,
  maskThresholdPct = 10,
  minR2 = 0,
}) {
  if (!T1_MODES.includes(mode)) {
    throw new Error(`Unsupported mode "${mode}". Choose: ${T1_MODES.join(', ')}.`);
  }
  if (!data || !dims || dims.length !== 3 || !Number.isInteger(frames) || frames < 2) {
    throw new Error('4D MRI image series with at least 2 frames is required.');
  }
  if (!(t1MinMs > 0) || !(t1MaxMs > t1MinMs)) {
    throw new Error(`Invalid T1 bounds [${t1MinMs}, ${t1MaxMs}] ms (require 0 < t1MinMs < t1MaxMs).`);
  }

  const nVoxels = dims[0] * dims[1] * dims[2];
  if (data.length < nVoxels * frames) {
    throw new Error(`Image payload length (${data.length}) is smaller than dims × frames (${nVoxels * frames}).`);
  }
  if (labels && labels.length !== nVoxels) {
    throw new Error(`ROI mask length (${labels.length}) does not match spatial voxel count (${nVoxels}).`);
  }

  const voxelVolMl = voxelVolumeMm3 / 1000;
  const maskRes = labels
    ? { mask: Uint8Array.from(labels, (v) => (v > 0 ? 1 : 0)), threshold: null, p99: null }
    : buildAbsSignalMask(data, nVoxels, frames, maskThresholdPct);

  const uniqueLabels = labels
    ? Array.from(new Set(labels)).filter((v) => v > 0).sort((a, b) => a - b)
    : [];

  if (mode === 'vfa') {
    if (!VFA_ESTIMATORS.includes(vfaEstimator)) {
      throw new Error(`Unsupported vfaEstimator "${vfaEstimator}". Choose: ${VFA_ESTIMATORS.join(', ')}.`);
    }
    if (!Number.isFinite(trMs) || !(trMs > 0)) {
      throw new Error(`Invalid repetition time TR = ${trMs} ms (must be > 0).`);
    }
    const alphas = parseFlipAngles(flipAnglesDeg, frames);
    const b1Norm = b1Data ? normalizeB1Map(b1Data, maskRes.mask, b1Units) : null;

    const t1Map = new Float32Array(nVoxels);
    const r1Map = new Float32Array(nVoxels);
    const m0Map = new Float32Array(nVoxels);
    const fitR2Map = new Float32Array(nVoxels);
    const validMask = new Uint8Array(nVoxels);
    const fittedMask = new Uint8Array(nVoxels);
    const sigBuf = new Float64Array(frames);

    let eligibleVoxels = 0;
    let fittedVoxels = 0;
    let validVoxels = 0;
    const rejectCounts = {};

    for (let v = 0; v < nVoxels; v++) {
      if (!maskRes.mask[v]) continue;
      eligibleVoxels++;
      for (let f = 0; f < frames; f++) sigBuf[f] = data[f * nVoxels + v];
      const fit = fitVfaVoxel(sigBuf, alphas, trMs, {
        estimator: vfaEstimator,
        b1Factor: b1Norm ? b1Norm.factors[v] : 1.0,
        t1MinMs,
        t1MaxMs,
      });
      if (!fit.ok) {
        rejectCounts[fit.reason] = (rejectCounts[fit.reason] || 0) + 1;
        continue;
      }
      fittedVoxels++;
      fittedMask[v] = 1;
      if (minR2 <= 0 || fit.r2 >= minR2) {
        validVoxels++;
        validMask[v] = 1;
        t1Map[v] = fit.t1Ms;
        r1Map[v] = fit.r1S1;
        m0Map[v] = fit.m0;
        fitR2Map[v] = fit.r2;
      } else {
        rejectCounts.below_min_r2 = (rejectCounts.below_min_r2 || 0) + 1;
      }
    }

    if (validVoxels === 0) {
      throw new Error(
        `No voxels passed VFA T1 fitting (${eligibleVoxels} masked, ${fittedVoxels} fitted, minR2=${minR2}).`,
      );
    }

    const summarizeRegion = (predicate) => {
      let elig = 0;
      let fitN = 0;
      const t1s = [];
      const r1s = [];
      const m0s = [];
      const r2s = [];
      for (let v = 0; v < nVoxels; v++) {
        if (!predicate(v)) continue;
        elig++;
        if (fittedMask[v]) fitN++;
        if (!validMask[v]) continue;
        t1s.push(t1Map[v]);
        r1s.push(r1Map[v]);
        m0s.push(m0Map[v]);
        r2s.push(fitR2Map[v]);
      }
      return {
        eligibleVoxels: elig,
        fittedVoxels: fitN,
        validVoxels: t1s.length,
        validVolumeMl: t1s.length * voxelVolMl,
        t1Ms: summarize(t1s),
        r1S1: summarize(r1s),
        m0: summarize(m0s),
        fitR2: summarize(r2s),
      };
    };

    const wholeSummary = summarizeRegion((v) => Boolean(maskRes.mask[v]));
    const roiSummaries = uniqueLabels.map((lbl) => ({
      label: lbl,
      ...summarizeRegion((v) => labels[v] === lbl),
    }));

    // Curves: median observed vs median per-voxel SPGR prediction across flip angles
    const validIdx = [];
    for (let v = 0; v < nVoxels; v++) if (validMask[v]) validIdx.push(v);
    const stride = Math.max(1, Math.floor(validIdx.length / 2000));
    const sampled = [];
    for (let i = 0; i < validIdx.length; i += stride) sampled.push(validIdx[i]);

    const sortedAlphaOrder = Array.from({ length: frames }, (_, i) => i).sort((a, b) => alphas[a] - alphas[b]);
    const curves = sortedAlphaOrder.map((fIdx) => {
      const aDeg = alphas[fIdx];
      const obs = [];
      const pred = [];
      for (const v of sampled) {
        obs.push(data[fIdx * nVoxels + v]);
        const b1 = b1Norm ? b1Norm.factors[v] : 1.0;
        const rad = (aDeg * b1 * Math.PI) / 180;
        const e1 = Math.exp(-trMs / t1Map[v]);
        pred.push((m0Map[v] * (1 - e1) * Math.sin(rad)) / (1 - e1 * Math.cos(rad)));
      }
      obs.sort((x, y) => x - y);
      pred.sort((x, y) => x - y);
      return { xValue: aDeg, observed: medianOf(obs), predicted: medianOf(pred) };
    });

    const t1Vals = [];
    for (let v = 0; v < nVoxels; v++) if (validMask[v]) t1Vals.push(t1Map[v]);
    const histHi = Math.min(t1MaxMs, Math.max(2500, (wholeSummary.t1Ms.p75 ?? 1500) * 2));
    const warnings = [];
    if (frames === 2) {
      warnings.push('Two flip angles determine (T1, M0) exactly (0 residual degrees of freedom; no independent fit check).');
    }
    if (!b1Norm) {
      warnings.push('No B1+ map supplied; transmit flip-angle inhomogeneity (B1+) can bias VFA T1 estimates.');
    }

    return {
      mode: 'vfa',
      estimator: vfaEstimator,
      acquisition: {
        frames,
        trMs,
        flipAnglesDeg: Array.from(alphas),
        b1Corrected: Boolean(b1Norm),
        b1Units: b1Norm ? b1Units : null,
        b1ForegroundMedian: b1Norm ? b1Norm.foregroundMedian : null,
      },
      wholeSummary,
      roiSummaries,
      curves,
      histogram: buildHistogram(t1Vals, t1MinMs, histHi, 24),
      maps: { t1Ms: t1Map, r1S1: r1Map, m0: m0Map, fitR2: fitR2Map, validMask },
      diagnostics: {
        eligibleVoxels,
        fittedVoxels,
        validVoxels,
        maskThreshold: maskRes.threshold,
        rejectCounts,
        warnings,
      },
    };
  }

  // IR or MOLLI mode
  if (!IR_DATA_TYPES.includes(irDataType)) {
    throw new Error(`Unsupported irDataType "${irDataType}". Choose: ${IR_DATA_TYPES.join(', ')}.`);
  }
  const tis = parseInversionTimes(inversionTimesMs, frames);
  const searchMin = mode === 'molli' ? t1StarMinMs : t1MinMs;
  const searchMax = mode === 'molli' ? t1StarMaxMs : t1MaxMs;
  if (!(searchMin > 0) || !(searchMax > searchMin)) {
    throw new Error(`Invalid apparent T1* search bounds [${searchMin}, ${searchMax}] ms.`);
  }
  const acq = prepareIrAcquisition(tis, { searchMinMs: searchMin, searchMaxMs: searchMax });

  const t1Map = new Float32Array(nVoxels);
  const r1Map = new Float32Array(nVoxels);
  const ampMap = new Float32Array(nVoxels);
  const bCoeffMap = new Float32Array(nVoxels);
  const invRatioMap = new Float32Array(nVoxels);
  const t1StarMap = mode === 'molli' ? new Float32Array(nVoxels) : null;
  const fitR2Map = new Float32Array(nVoxels);
  const validMask = new Uint8Array(nVoxels);
  const fittedMask = new Uint8Array(nVoxels);
  const sigBuf = new Float64Array(frames);

  let eligibleVoxels = 0;
  let fittedVoxels = 0;
  let validVoxels = 0;
  let flippedPolarityVoxels = 0;
  let lowInvFactorLt2Voxels = 0;
  const rejectCounts = {};

  for (let v = 0; v < nVoxels; v++) {
    if (!maskRes.mask[v]) continue;
    eligibleVoxels++;
    for (let f = 0; f < frames; f++) sigBuf[f] = data[f * nVoxels + v];
    const fit = fitIrVoxel(sigBuf, acq, { dataType: irDataType, mode, t1MinMs, t1MaxMs });
    if (!fit.ok) {
      rejectCounts[fit.reason] = (rejectCounts[fit.reason] || 0) + 1;
      if (fit.flippedPolarity) flippedPolarityVoxels++;
      continue;
    }
    fittedVoxels++;
    fittedMask[v] = 1;
    if (fit.lowInvFactorLt2) lowInvFactorLt2Voxels++;

    if (minR2 <= 0 || fit.r2 >= minR2) {
      validVoxels++;
      validMask[v] = 1;
      t1Map[v] = fit.t1Ms;
      r1Map[v] = fit.r1S1;
      ampMap[v] = fit.amplitude;
      bCoeffMap[v] = fit.bCoeff;
      invRatioMap[v] = fit.invRatio;
      if (t1StarMap) t1StarMap[v] = fit.t1StarMs;
      fitR2Map[v] = fit.r2;
    } else {
      rejectCounts.below_min_r2 = (rejectCounts.below_min_r2 || 0) + 1;
    }
  }

  if (validVoxels === 0) {
    const flipHint =
      irDataType === 'signed' && flippedPolarityVoxels > eligibleVoxels * 0.5
        ? ' Most masked voxels had inverted polarity (a < 0, b > 0); negate the signed input or use magnitude data.'
        : '';
    throw new Error(
      `No voxels passed ${mode.toUpperCase()} T1 fitting (${eligibleVoxels} masked, ${fittedVoxels} fitted, minR2=${minR2}).${flipHint}`,
    );
  }

  const summarizeRegion = (predicate) => {
    let elig = 0;
    let fitN = 0;
    const t1s = [];
    const r1s = [];
    const amps = [];
    const ratios = [];
    const t1Stars = [];
    const r2s = [];
    for (let v = 0; v < nVoxels; v++) {
      if (!predicate(v)) continue;
      elig++;
      if (fittedMask[v]) fitN++;
      if (!validMask[v]) continue;
      t1s.push(t1Map[v]);
      r1s.push(r1Map[v]);
      amps.push(ampMap[v]);
      ratios.push(invRatioMap[v]);
      if (t1StarMap) t1Stars.push(t1StarMap[v]);
      r2s.push(fitR2Map[v]);
    }
    return {
      eligibleVoxels: elig,
      fittedVoxels: fitN,
      validVoxels: t1s.length,
      validVolumeMl: t1s.length * voxelVolMl,
      t1Ms: summarize(t1s),
      r1S1: summarize(r1s),
      amplitude: summarize(amps),
      invRatio: summarize(ratios),
      t1StarMs: t1StarMap ? summarize(t1Stars) : null,
      fitR2: summarize(r2s),
    };
  };

  const wholeSummary = summarizeRegion((v) => Boolean(maskRes.mask[v]));
  const roiSummaries = uniqueLabels.map((lbl) => ({
    label: lbl,
    ...summarizeRegion((v) => labels[v] === lbl),
  }));

  // Curves: median observed vs median per-voxel model fit across sorted inversion times
  const validIdx = [];
  for (let v = 0; v < nVoxels; v++) if (validMask[v]) validIdx.push(v);
  const stride = Math.max(1, Math.floor(validIdx.length / 2000));
  const sampled = [];
  for (let i = 0; i < validIdx.length; i += stride) sampled.push(validIdx[i]);

  const isMag = irDataType === 'magnitude';
  const curves = acq.order.map((fIdx, sortedPos) => {
    const ti = acq.sortedTIs[sortedPos];
    const obs = [];
    const pred = [];
    for (const v of sampled) {
      obs.push(data[fIdx * nVoxels + v]);
      const tCurve = t1StarMap ? t1StarMap[v] : t1Map[v];
      const f = ampMap[v] + bCoeffMap[v] * Math.exp(-ti / tCurve);
      pred.push(isMag ? Math.abs(f) : f);
    }
    obs.sort((x, y) => x - y);
    pred.sort((x, y) => x - y);
    return { xValue: ti, observed: medianOf(obs), predicted: medianOf(pred) };
  });

  const t1Vals = [];
  for (let v = 0; v < nVoxels; v++) if (validMask[v]) t1Vals.push(t1Map[v]);
  const histHi = Math.min(t1MaxMs, Math.max(2500, (wholeSummary.t1Ms.p75 ?? 1500) * 2));
  const warnings = [];
  if (mode === 'molli' && lowInvFactorLt2Voxels > 0) {
    warnings.push(
      `${lowInvFactorLt2Voxels} voxels had B/A < 2 (corrected T1 < T1*), which can indicate incomplete inversion or noise.`,
    );
  }

  return {
    mode,
    estimator: mode === 'molli' ? 'rd-nls-molli' : 'rd-nls',
    acquisition: {
      frames,
      inversionTimesMs: Array.from(tis),
      irDataType,
      t1SearchBoundsMs: [searchMin, searchMax],
      t1OutputBoundsMs: [t1MinMs, t1MaxMs],
    },
    wholeSummary,
    roiSummaries,
    curves,
    histogram: buildHistogram(t1Vals, t1MinMs, histHi, 24),
    maps: {
      t1Ms: t1Map,
      r1S1: r1Map,
      amplitude: ampMap,
      invRatio: invRatioMap,
      ...(t1StarMap ? { t1StarMs: t1StarMap } : {}),
      fitR2: fitR2Map,
      validMask,
    },
    diagnostics: {
      eligibleVoxels,
      fittedVoxels,
      validVoxels,
      lowInvFactorLt2Voxels,
      maskThreshold: maskRes.threshold,
      rejectCounts,
      warnings,
    },
  };
}
