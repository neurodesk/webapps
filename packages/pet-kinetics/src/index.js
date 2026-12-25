// High-level pure-JS array engine for @neurodesk/pet-kinetics.
// Takes typed arrays (4D PET frames, 3D integer labels, parsed frame timing) and returns
// regional kinetic tables, TAC curves, voxelwise parametric arrays, and provenance details.
import {
  DEFAULT_BASIS_COUNT,
  DEFAULT_THETA3_MAX,
  DEFAULT_THETA3_MIN,
  K2PRIME_MODES,
  MAX_ABS_BPND,
  MODELS,
  WEIGHTINGS,
  buildLoganRefContext,
  buildPatlakRefContext,
  buildSrtm2Basis,
  buildSrtmBasis,
  fitLoganRefOne,
  fitPatlakRefOne,
  fitSrtm2One,
  fitSrtmOne,
  makeLogGrid,
} from './models.js';
import {
  computeFrameWeights,
  convolveExpLinear,
  integrateFramedTac,
  parseFrameTiming,
  phi1Phi2,
} from './timing.js';

export const MAX_LABELS = 512;

export {
  DEFAULT_BASIS_COUNT,
  DEFAULT_THETA3_MAX,
  DEFAULT_THETA3_MIN,
  K2PRIME_MODES,
  MAX_ABS_BPND,
  MODELS,
  WEIGHTINGS,
  buildLoganRefContext,
  buildPatlakRefContext,
  buildSrtm2Basis,
  buildSrtmBasis,
  computeFrameWeights,
  convolveExpLinear,
  fitLoganRefOne,
  fitPatlakRefOne,
  fitSrtm2One,
  fitSrtmOne,
  integrateFramedTac,
  makeLogGrid,
  parseFrameTiming,
  phi1Phi2,
};

function medianOf(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

/**
 * Extract mean time-activity curves for every non-zero integer label in `labels` (length `N`)
 * from 4D PET `petData` (length `T * N`, indexed `petData[frame * N + voxel]`).
 */
export function extractRegionalTacs(petData, labels, frames) {
  const N = labels.length;
  if (petData.length !== frames * N) {
    throw new Error(`Expected ${frames * N} PET samples (${frames} frames × ${N} voxels), got ${petData.length}.`);
  }
  const counts = new Map();
  for (let i = 0; i < N; i++) {
    const id = labels[i];
    if (id !== 0) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const labelIds = [...counts.keys()].sort((a, b) => a - b);
  if (labelIds.length < 2) {
    throw new Error('Label map must contain at least 2 non-zero regions (a reference region and at least one target region).');
  }
  if (labelIds.length > MAX_LABELS) {
    throw new Error(`Label map has ${labelIds.length} regions, exceeding the limit of ${MAX_LABELS} regions.`);
  }

  const indexById = new Map(labelIds.map((id, idx) => [id, idx]));
  const R = labelIds.length;
  const sums = Array.from({ length: R }, () => new Float64Array(frames));

  for (let t = 0; t < frames; t++) {
    const base = t * N;
    for (let i = 0; i < N; i++) {
      const id = labels[i];
      if (id === 0) continue;
      const r = indexById.get(id);
      sums[r][t] += petData[base + i];
    }
  }

  const regions = labelIds.map((id, r) => {
    const voxels = counts.get(id);
    const tac = new Float64Array(frames);
    for (let t = 0; t < frames; t++) tac[t] = sums[r][t] / voxels;
    return { id, voxels, tac };
  });
  return { regions, labelIds, indexById };
}

/**
 * Estimate global reference efflux `k2'` (min^-1) from ROI-level SRTM fits across non-reference regions.
 * Prefers non-boundary valid ROIs with `BP_ND > 0.5 && R^2 >= 0.8 && k2' > 0`; falls back to all
 * non-boundary valid ROIs with `k2' > 0`.
 */
function estimateAutoK2prime(regions, referenceId, srtmBasis, minR2) {
  const primary = [];
  const fallback = [];
  const candidates = [];

  for (const reg of regions) {
    if (reg.id === referenceId) continue;
    const fit = fitSrtmOne(reg.tac, srtmBasis, { minR2 });
    const k2p = fit.k2prime;
    if (
      fit.valid &&
      fit.rateIdentifiable &&
      !fit.boundaryHit &&
      fit.r1 > 0 &&
      fit.k2 > 0 &&
      Math.abs(fit.bpNd) <= MAX_ABS_BPND &&
      Number.isFinite(k2p) &&
      k2p > 0
    ) {
      candidates.push({ label: reg.id, bpNd: fit.bpNd, r2: fit.r2, k2prime: k2p });
      if (fit.bpNd > 0.5 && fit.r2 >= Math.max(0.8, minR2)) {
        primary.push({ label: reg.id, k2prime: k2p });
      }
      fallback.push({ label: reg.id, k2prime: k2p });
    }
  }

  if (primary.length > 0) {
    return {
      k2prime: medianOf(primary.map((c) => c.k2prime)),
      usedFallback: false,
      usedLabels: primary.map((c) => c.label),
      candidates,
    };
  }
  if (fallback.length > 0) {
    return {
      k2prime: medianOf(fallback.map((c) => c.k2prime)),
      usedFallback: true,
      usedLabels: fallback.map((c) => c.label),
      candidates,
    };
  }
  throw new Error(
    "Could not auto-estimate reference efflux k2' from ROI SRTM fits (no non-reference ROI passed physiological, non-boundary, and R² criteria). Switch k2' mode to Fixed and provide a literature k2' value.",
  );
}

/**
 * Run reference-tissue PET kinetic modeling across all ROIs and all non-zero atlas voxels.
 */
export function analyzePetKinetics({
  petData,
  labels,
  timingRows,
  voxelVolumeMm3 = 1,
  model = 'SRTM',
  reference = 6,
  weighting = 'duration-decay',
  halfLifeMin = 20.38,
  tStarMin = 30,
  k2primeMode = 'auto',
  k2prime = 0.06,
  theta3Min = DEFAULT_THETA3_MIN,
  theta3Max = DEFAULT_THETA3_MAX,
  minR2 = 0.5,
  basisCount = DEFAULT_BASIS_COUNT,
}) {
  if (!MODELS.includes(model)) {
    throw new Error(`Unsupported PET kinetic model "${model}". Choose one of: ${MODELS.join(', ')}.`);
  }
  if (!WEIGHTINGS.includes(weighting)) {
    throw new Error(`Unsupported weighting "${weighting}". Choose one of: ${WEIGHTINGS.join(', ')}.`);
  }
  if (!K2PRIME_MODES.includes(k2primeMode)) {
    throw new Error(`Unsupported k2' mode "${k2primeMode}". Choose one of: ${K2PRIME_MODES.join(', ')}.`);
  }
  if (!Number.isFinite(minR2) || minR2 < 0 || minR2 > 1) {
    throw new Error(`minR2 must lie in [0, 1] (got ${minR2}).`);
  }
  if (model === 'SRTM2' && k2primeMode === 'none') {
    throw new Error("SRTM2 requires a positive reference efflux k2'. Choose k2' mode Auto or Fixed.");
  }

  const N = labels.length;
  const frames = Math.round(petData.length / N);
  if (frames * N !== petData.length) {
    throw new Error('4D PET sample count is not an integer multiple of the 3D atlas voxel count.');
  }
  const timing = parseFrameTiming(timingRows, frames);
  const warnings = [];
  if (timing.totalDurationMin < 5) {
    warnings.push(
      `Total dynamic PET scan duration is ${timing.totalDurationMin.toFixed(2)} min (${(timing.totalDurationMin * 60).toFixed(1)} s, < 5 min); verify that start_s and duration_s are in seconds and not minutes.`,
    );
  }
  const weights = computeFrameWeights(timing, { weighting, halfLifeMin });
  const { regions } = extractRegionalTacs(petData, labels, frames);

  const refRegion = regions.find((r) => r.id === reference);
  if (!refRegion) {
    throw new Error(`Reference label ${reference} is absent from the atlas (available labels: ${regions.map((r) => r.id).join(', ')}).`);
  }
  const refIntegral = integrateFramedTac(refRegion.tac, timing.durationMin)[frames - 1];
  if (!(refIntegral > 0)) {
    throw new Error(`Reference label ${reference} has non-positive cumulative activity.`);
  }

  // Build model basis / context & resolve k2' when needed
  let srtmBasis = null;
  let srtm2Basis = null;
  let loganCtx = null;
  let patlakCtx = null;
  let resolvedK2prime = null;
  let k2primeCalibration = null;

  if (model === 'SRTM' || (model === 'SRTM2' && k2primeMode === 'auto') || (model === 'LoganRef' && k2primeMode === 'auto')) {
    srtmBasis = buildSrtmBasis(refRegion.tac, timing, weights, { theta3Min, theta3Max, basisCount });
  }

  if (model === 'SRTM2' || model === 'LoganRef') {
    if (k2primeMode === 'fixed') {
      if (!Number.isFinite(k2prime) || !(k2prime > 0)) {
        throw new Error(`Fixed k2' must be a positive number in min^-1 (got ${k2prime}).`);
      }
      resolvedK2prime = k2prime;
    } else if (k2primeMode === 'auto') {
      k2primeCalibration = estimateAutoK2prime(regions, reference, srtmBasis, minR2);
      resolvedK2prime = k2primeCalibration.k2prime;
    } else {
      resolvedK2prime = null; // LoganRef without efflux term
    }
  }

  if (model === 'SRTM2') {
    srtm2Basis = buildSrtm2Basis(refRegion.tac, timing, weights, resolvedK2prime, { theta3Min, theta3Max, basisCount });
  } else if (model === 'LoganRef') {
    // Activity floor relative to reference peak guards noisy near-zero voxels in Logan division
    let refPeak = 0;
    for (let t = 0; t < frames; t++) if (refRegion.tac[t] > refPeak) refPeak = refRegion.tac[t];
    const activityFloor = Math.max(1e-6, refPeak * 1e-4);
    loganCtx = buildLoganRefContext(refRegion.tac, timing, { tStarMin, k2prime: resolvedK2prime, activityFloor });
  } else if (model === 'PatlakRef') {
    patlakCtx = buildPatlakRefContext(refRegion.tac, timing, { tStarMin });
  }

  // 1. Fit every ROI
  const roiResults = [];
  const tacRows = [];

  for (const reg of regions) {
    const isRef = reg.id === reference;
    const mm3 = reg.voxels * voxelVolumeMm3;

    if (isRef) {
      // Reference ROI: BP_ND = 0, R1 = 1, DVR = 1, Ki_ref = 0; kinetic rates are unidentifiable (null).
      const loganRefIntercept =
        model === 'LoganRef' ? (resolvedK2prime != null ? -1.0 / resolvedK2prime : 0.0) : null;
      roiResults.push({
        label: reg.id,
        isReference: true,
        voxels: reg.voxels,
        mm3,
        valid: true,
        reason: null,
        bpNd: model === 'PatlakRef' ? null : 0.0,
        r1: model === 'SRTM' || model === 'SRTM2' ? 1.0 : null,
        k2: null,
        k2prime: null,
        theta3: null,
        dvr: model === 'LoganRef' ? 1.0 : null,
        kiRef: model === 'PatlakRef' ? 0.0 : null,
        v0: model === 'PatlakRef' ? 1.0 : null,
        intercept: loganRefIntercept,
        r2: 1.0,
        boundaryHit: false,
      });
      if (model === 'SRTM' || model === 'SRTM2') {
        for (let t = 0; t < frames; t++) {
          tacRows.push({ label: reg.id, frame: t + 1, midMin: timing.midMin[t], measured: reg.tac[t], fitted: reg.tac[t] });
        }
      } else {
        const ctx = model === 'LoganRef' ? loganCtx : patlakCtx;
        const refCum = model === 'LoganRef' ? loganCtx.intRef : null;
        for (let k = 0; k < ctx.startIdx.length; k++) {
          const i = ctx.startIdx[k];
          const x = model === 'LoganRef' ? ctx.numRef[k] / reg.tac[i] : ctx.xs[k];
          const y = model === 'LoganRef' ? refCum[i] / reg.tac[i] : 1.0;
          const yFit = model === 'LoganRef' ? x + loganRefIntercept : 1.0;
          tacRows.push({ label: reg.id, frame: i + 1, midMin: timing.midMin[i], x, y, yFit });
        }
      }
      continue;
    }

    if (model === 'SRTM') {
      const fit = fitSrtmOne(reg.tac, srtmBasis, { minR2, computeFitted: true });
      roiResults.push({
        label: reg.id,
        isReference: false,
        voxels: reg.voxels,
        mm3,
        valid: fit.valid,
        reason: fit.reason,
        bpNd: fit.bpNd,
        r1: fit.r1,
        k2: fit.k2,
        k2prime: fit.k2prime,
        theta3: fit.theta3,
        dvr: null,
        kiRef: null,
        v0: null,
        intercept: null,
        r2: fit.r2,
        boundaryHit: fit.boundaryHit,
      });
      for (let t = 0; t < frames; t++) {
        tacRows.push({
          label: reg.id,
          frame: t + 1,
          midMin: timing.midMin[t],
          measured: reg.tac[t],
          fitted: fit.fitted ? fit.fitted[t] : null,
        });
      }
    } else if (model === 'SRTM2') {
      const fit = fitSrtm2One(reg.tac, srtm2Basis, { minR2, computeFitted: true });
      roiResults.push({
        label: reg.id,
        isReference: false,
        voxels: reg.voxels,
        mm3,
        valid: fit.valid,
        reason: fit.reason,
        bpNd: fit.bpNd,
        r1: fit.r1,
        k2: fit.k2,
        k2prime: resolvedK2prime,
        theta3: fit.theta3,
        dvr: null,
        kiRef: null,
        v0: null,
        intercept: null,
        r2: fit.r2,
        boundaryHit: fit.boundaryHit,
      });
      for (let t = 0; t < frames; t++) {
        tacRows.push({
          label: reg.id,
          frame: t + 1,
          midMin: timing.midMin[t],
          measured: reg.tac[t],
          fitted: fit.fitted ? fit.fitted[t] : null,
        });
      }
    } else if (model === 'LoganRef') {
      const fit = fitLoganRefOne(reg.tac, loganCtx, { minR2, computeGraphical: true });
      roiResults.push({
        label: reg.id,
        isReference: false,
        voxels: reg.voxels,
        mm3,
        valid: fit.valid,
        reason: fit.reason,
        bpNd: fit.bpNd,
        r1: null,
        k2: null,
        k2prime: resolvedK2prime,
        theta3: null,
        dvr: fit.dvr,
        kiRef: null,
        v0: null,
        intercept: fit.intercept,
        r2: fit.r2,
        boundaryHit: false,
      });
      if (fit.graphical) {
        for (const pt of fit.graphical) {
          tacRows.push({ label: reg.id, frame: pt.frame, midMin: pt.midMin, x: pt.x, y: pt.y, yFit: pt.yFit });
        }
      }
    } else {
      const fit = fitPatlakRefOne(reg.tac, patlakCtx, { minR2, computeGraphical: true });
      roiResults.push({
        label: reg.id,
        isReference: false,
        voxels: reg.voxels,
        mm3,
        valid: fit.valid,
        reason: fit.reason,
        bpNd: null,
        r1: null,
        k2: null,
        k2prime: null,
        theta3: null,
        dvr: null,
        kiRef: fit.kiRef,
        v0: fit.v0,
        intercept: null,
        r2: fit.r2,
        boundaryHit: false,
      });
      if (fit.graphical) {
        for (const pt of fit.graphical) {
          tacRows.push({ label: reg.id, frame: pt.frame, midMin: pt.midMin, x: pt.x, y: pt.y, yFit: pt.yFit });
        }
      }
    }
  }

  // 2. Voxelwise parametric mapping over all non-zero atlas voxels (excluding background = 0)
  const fitR2Map = new Float32Array(N);
  const validMap = new Uint8Array(N);
  const bpNdMap = model === 'SRTM' || model === 'SRTM2' || model === 'LoganRef' ? new Float32Array(N) : null;
  const r1Map = model === 'SRTM' || model === 'SRTM2' ? new Float32Array(N) : null;
  const dvrMap = model === 'LoganRef' ? new Float32Array(N) : null;
  const kiRefMap = model === 'PatlakRef' ? new Float32Array(N) : null;
  const v0Map = model === 'PatlakRef' ? new Float32Array(N) : null;

  const voxelTac = new Float64Array(frames);
  const scratchW = new Float64Array(frames);
  const scratchX = new Float64Array(frames);
  const scratchY = new Float64Array(frames);

  let inMaskVoxels = 0;
  let validVoxels = 0;
  let boundaryHitVoxels = 0;
  const exclusionCounts = {
    infeasible: 0,
    range: 0,
    low_r2: 0,
    low_activity: 0,
    degenerate: 0,
  };

  for (let v = 0; v < N; v++) {
    if (labels[v] === 0) continue;
    inMaskVoxels++;
    for (let t = 0; t < frames; t++) voxelTac[t] = petData[t * N + v];

    if (model === 'SRTM') {
      const fit = fitSrtmOne(voxelTac, srtmBasis, { minR2, yWeightedScratch: scratchW });
      if (
        fit.valid &&
        Number.isFinite(Math.fround(fit.bpNd)) &&
        Number.isFinite(Math.fround(fit.r1)) &&
        Number.isFinite(Math.fround(fit.r2))
      ) {
        bpNdMap[v] = fit.bpNd;
        r1Map[v] = fit.r1;
        fitR2Map[v] = fit.r2;
        validMap[v] = 1;
        validVoxels++;
        if (fit.boundaryHit) boundaryHitVoxels++;
      } else {
        exclusionCounts[fit.reason ?? 'degenerate']++;
      }
    } else if (model === 'SRTM2') {
      const fit = fitSrtm2One(voxelTac, srtm2Basis, { minR2, yWeightedScratch: scratchW });
      if (
        fit.valid &&
        Number.isFinite(Math.fround(fit.bpNd)) &&
        Number.isFinite(Math.fround(fit.r1)) &&
        Number.isFinite(Math.fround(fit.r2))
      ) {
        bpNdMap[v] = fit.bpNd;
        r1Map[v] = fit.r1;
        fitR2Map[v] = fit.r2;
        validMap[v] = 1;
        validVoxels++;
        if (fit.boundaryHit) boundaryHitVoxels++;
      } else {
        exclusionCounts[fit.reason ?? 'degenerate']++;
      }
    } else if (model === 'LoganRef') {
      const fit = fitLoganRefOne(voxelTac, loganCtx, { minR2, xScratch: scratchX, yScratch: scratchY });
      if (
        fit.valid &&
        Number.isFinite(Math.fround(fit.bpNd)) &&
        Number.isFinite(Math.fround(fit.dvr)) &&
        Number.isFinite(Math.fround(fit.r2))
      ) {
        bpNdMap[v] = fit.bpNd;
        dvrMap[v] = fit.dvr;
        fitR2Map[v] = fit.r2;
        validMap[v] = 1;
        validVoxels++;
      } else {
        exclusionCounts[fit.reason ?? 'degenerate']++;
      }
    } else {
      const fit = fitPatlakRefOne(voxelTac, patlakCtx, { minR2, yScratch: scratchY });
      if (
        fit.valid &&
        Number.isFinite(Math.fround(fit.kiRef)) &&
        Number.isFinite(Math.fround(fit.v0)) &&
        Number.isFinite(Math.fround(fit.r2))
      ) {
        kiRefMap[v] = fit.kiRef;
        v0Map[v] = fit.v0;
        fitR2Map[v] = fit.r2;
        validMap[v] = 1;
        validVoxels++;
      } else {
        exclusionCounts[fit.reason ?? 'degenerate']++;
      }
    }
  }

  return {
    model,
    reference,
    weighting: model === 'SRTM' || model === 'SRTM2' ? weighting : 'ols',
    halfLifeMin: (model === 'SRTM' || model === 'SRTM2') && weighting === 'duration-decay' ? halfLifeMin : null,
    tStarMin: model === 'LoganRef' || model === 'PatlakRef' ? tStarMin : null,
    includedGraphicalFrames: loganCtx ? loganCtx.startIdx.length : patlakCtx ? patlakCtx.startIdx.length : null,
    k2primeMode: model === 'SRTM2' || model === 'LoganRef' ? k2primeMode : null,
    resolvedK2prime,
    k2primeCalibration,
    timing,
    regions,
    refRegion,
    roiResults,
    tacRows,
    maps: {
      bp_nd: bpNdMap,
      r1: r1Map,
      dvr: dvrMap,
      ki_ref: kiRefMap,
      v0: v0Map,
      fit_r2: fitR2Map,
      valid: validMap,
    },
    voxelSummary: {
      inMaskVoxels,
      validVoxels,
      excludedVoxels: inMaskVoxels - validVoxels,
      boundaryHitVoxels,
      exclusionCounts,
    },
    warnings,
  };
}
